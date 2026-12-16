import { safeMyWaschenQuery } from "../../../db/pool.js";

/**
 * DEFINISI REVENUE (seragam POS & SuperApp, keputusan user 2026-11-24) — sama dengan
 * my-waschen-new/api/utils/revenue.js:
 *   Revenue = uang yang MASUK dari pembayaran nota, diakui pada jam pembayaran.
 *   - Sumber: tr_payment_log log_type DP / Lunas / Pelunasan (DP ikut dihitung saat dibayar).
 *   - Nota outstanding (belum ada pembayaran) BUKAN revenue.
 *   - Revenue Tunai = metode Tunai/Cash; Revenue Non Tunai = lainnya (termasuk Potong Saldo Member).
 *   - Nota lama tanpa log pembayaran (migrasi Smartlink) = satu pembayaran pada paid_at
 *     sebesar paid_amount (fallback grand_total). Top-up saldo member bukan revenue.
 *   - Potong Saldo Kompensasi / Partnership / KOL bukan revenue (lihat NON_REVENUE_SQL).
 */
export const REVENUE_LOG_TYPES = "('DP','Lunas','Pelunasan')";

export const isTunaiMethod = (method) => /tunai|cash/i.test(String(method || ""));

/** Ekspresi SQL: 1 bila kolom metode termasuk tunai. */
export const TUNAI_SQL = (col) => `(LOWER(COALESCE(${col}, '')) REGEXP 'tunai|cash')`;

/**
 * BUKAN REVENUE (keputusan user 2026-12-03): pembayaran "Potong Saldo Kompensasi / Partnership / KOL"
 * (saldo gratis) tidak dihitung revenue, tetapi tetap tanggung jawab shift yang menerimanya
 * (nota tetap masuk daftar nota shift & dicatat terpisah sebagai "bukan revenue").
 * Potong Saldo Member & Potong Saldo Deposit tetap revenue Non Tunai.
 */
export const NON_REVENUE_METHOD_RE = /potong\s*saldo\s*(kompensasi|partnership|kol)\b/i;
export const isNonRevenueMethod = (method) => NON_REVENUE_METHOD_RE.test(String(method || ''));
/** Ekspresi SQL: 1 bila kolom metode = Potong Saldo Kompensasi/Partnership/KOL. */
export const NON_REVENUE_SQL = (col) => `(LOWER(COALESCE(${col}, '')) REGEXP 'potong saldo (kompensasi|partnership|kol)')`;

/**
 * Subquery baris pembayaran revenue di rentang [from, to]:
 * kolom transaction_id, amount, method, paid_at. Params: revenuePaymentParams(from, to).
 */
export const REVENUE_PAYMENTS_SQL = `
  SELECT pl.transaction_id, pl.amount, pl.payment_method AS method, pl.created_at AS paid_at
  FROM tr_payment_log pl
  WHERE pl.log_type IN ${REVENUE_LOG_TYPES} AND pl.amount > 0
    AND pl.created_at >= ? AND pl.created_at <= ?
    AND NOT ${NON_REVENUE_SQL('pl.payment_method')}
  UNION ALL
  SELECT t0.id, COALESCE(NULLIF(t0.paid_amount, 0), t0.grand_total), t0.payment_method, t0.paid_at
  FROM tr_transaction t0
  WHERE t0.payment_status <> 'Outstanding' AND t0.paid_at IS NOT NULL
    AND t0.paid_at >= ? AND t0.paid_at <= ?
    AND NOT ${NON_REVENUE_SQL('t0.payment_method')}
    AND NOT EXISTS (
      SELECT 1 FROM tr_payment_log p0
      WHERE p0.transaction_id = t0.id AND p0.log_type IN ${REVENUE_LOG_TYPES} AND p0.amount > 0
    )`;

export const revenuePaymentParams = (from, to) => [from, to, from, to];

/**
 * Bagi hasil Cleanox: nota yang punya item Cleanox (tr_transaction_detail.is_cleanox = 1) hanya 30% yang
 * menjadi revenue Waschen (70% milik Cleanox). Per nota, sama seperti rumus Alsa
 * (`getAdjustedSales`: (actual − cleanox) + 0,30 × cleanox). Nota lain 100%.
 */
export const WASCHEN_SHARE = (alias = "t") =>
  `(CASE WHEN EXISTS (SELECT 1 FROM tr_transaction_detail cx WHERE cx.transaction_id = ${alias}.id AND cx.is_cleanox = 1) THEN 0.30 ELSE 1 END)`;

/**
 * Awal rentang pembayaran shift = tepat setelah closing shift sebelumnya di outlet itu (fallback
 * opened_at). Sama dengan POS: selain Frontliner boleh menerima pembayaran saat tidak ada shift
 * terbuka, dan uang di sela antar-shift jadi tanggung jawab shift berikutnya.
 */
export async function getShiftPaymentFrom(shift) {
  if (!shift?.opened_at) return shift?.opened_at || null;
  const [rows] = await safeMyWaschenQuery(
    `SELECT DATE_ADD(MAX(closed_at), INTERVAL 1 SECOND) AS from_at
     FROM tr_cashier_shift
     WHERE outlet_id = ? AND id <> ? AND status = 'Closed'
       AND closed_at IS NOT NULL AND closed_at <= ?`,
    [shift.outlet_id, shift.id || 0, shift.opened_at]
  );
  return rows?.[0]?.from_at || shift.opened_at;
}

/** Revenue shift: pembayaran outlet itu sejak closing shift sebelumnya sampai closed_at (atau sekarang). */
export async function getShiftRevenue(shift) {
  const until = shift.closed_at || "9999-12-31 23:59:59";
  const from = await getShiftPaymentFrom(shift);
  const [rows] = await safeMyWaschenQuery(
    `SELECT rp.method, SUM(rp.amount) AS amount
     FROM (${REVENUE_PAYMENTS_SQL}) rp
     JOIN tr_transaction t ON t.id = rp.transaction_id
     WHERE t.outlet_id = ? AND t.is_delete_requested = 0
     GROUP BY rp.method`,
    [...revenuePaymentParams(from, until), shift.outlet_id]
  );
  let tunai = 0;
  let nonTunai = 0;
  for (const r of rows) {
    const amount = Number(r.amount) || 0;
    if (isTunaiMethod(r.method)) tunai += amount;
    else nonTunai += amount;
  }
  // Bukan revenue (Potong Saldo Kompensasi/Partnership/KOL) — tetap tanggung jawab shift
  const [nr] = await safeMyWaschenQuery(
    `SELECT COALESCE(SUM(pl.amount), 0) AS amount
     FROM tr_payment_log pl
     JOIN tr_transaction t ON t.id = pl.transaction_id
     WHERE pl.log_type IN ${REVENUE_LOG_TYPES} AND pl.amount > 0
       AND pl.created_at >= ? AND pl.created_at <= ?
       AND ${NON_REVENUE_SQL("pl.payment_method")}
       AND t.outlet_id = ? AND t.is_delete_requested = 0`,
    [from, until, shift.outlet_id]
  );
  const adj = await getBackdateCashAdjust({ outletId: shift.outlet_id, from, to: until });
  return {
    tunai,
    nonTunai,
    total: tunai + nonTunai,
    nonRevenue: Number(nr?.[0]?.amount) || 0,
    // Uang tunai fisik (laci / setoran) — beda dari revenue tunai hanya bila ada pelunasan tunai backdate
    cashTunai: tunai + adj.cashIn - adj.cashOut,
    backdateCashIn: adj.cashIn,
    backdateCashOut: adj.cashOut,
  };
}

/**
 * Waktu uang benar-benar diterima/diinput (sama dengan POS utils/revenue.js). Pelunasan backdate:
 * created_at = tanggal bayar (revenue), waktu input asli ada di catatan "[Backdate: dibayar …, diinput …]".
 */
export const RECEIVED_AT_SQL = (a = "pl") => `(CASE WHEN ${a}.notes LIKE '%[Backdate:%diinput %' THEN COALESCE(
    STR_TO_DATE(SUBSTRING(${a}.notes, LOCATE('diinput ', ${a}.notes) + 8, 19), '%Y-%m-%d %H:%i:%s'),
    STR_TO_DATE(SUBSTRING(${a}.notes, LOCATE('diinput ', ${a}.notes) + 8, 16), '%Y-%m-%d %H:%i')
  ) ELSE ${a}.created_at END)`;

/**
 * Pelunasan TUNAI backdate (keputusan user 2026-12-08): revenue ikut tanggal bayar, uangnya tetap kas
 * laci & wajib setor di shift saat diinput.
 * cashIn  = tunai backdate yang DIINPUT di rentang ini tapi revenue-nya di tanggal lain.
 * cashOut = tunai backdate yang revenue-nya di rentang ini tapi diinput di luar rentang.
 */
export async function getBackdateCashAdjust({ outletId, from, to = null }) {
  const until = to || "9999-12-31 23:59:59";
  const [rows] = await safeMyWaschenQuery(
    `SELECT
       COALESCE(SUM(CASE WHEN x.recv BETWEEN ? AND ? AND NOT (x.created_at BETWEEN ? AND ?) THEN x.amount END), 0) AS cash_in,
       COALESCE(SUM(CASE WHEN x.created_at BETWEEN ? AND ? AND NOT (x.recv BETWEEN ? AND ?) THEN x.amount END), 0) AS cash_out
     FROM (
       SELECT pl.amount, pl.created_at, ${RECEIVED_AT_SQL("pl")} AS recv
       FROM tr_payment_log pl
       JOIN tr_transaction t ON t.id = pl.transaction_id
       WHERE pl.notes LIKE '%[Backdate:%' AND pl.log_type IN ${REVENUE_LOG_TYPES} AND pl.amount > 0
         AND ${TUNAI_SQL("pl.payment_method")}
         AND t.outlet_id = ? AND t.is_delete_requested = 0
     ) x`,
    [from, until, from, until, from, until, from, until, outletId]
  );
  return { cashIn: Number(rows?.[0]?.cash_in) || 0, cashOut: Number(rows?.[0]?.cash_out) || 0 };
}

/**
 * Versi massal getBackdateCashAdjust: SATU query untuk banyak outlet, lalu hitung per rentang shift
 * di JS (backdateAdjustFromRows). Hasil sama dengan getBackdateCashAdjust per shift.
 * Waktu dari DB berupa teks WIB "YYYY-MM-DD HH:MM:SS" (dateStrings) → dibandingkan sebagai teks.
 */
export async function loadBackdateCashRows(outletIds = []) {
  if (!outletIds.length) return [];
  const [rows] = await safeMyWaschenQuery(
    `SELECT t.outlet_id, pl.amount, pl.created_at, ${RECEIVED_AT_SQL("pl")} AS recv
     FROM tr_payment_log pl
     JOIN tr_transaction t ON t.id = pl.transaction_id
     WHERE pl.notes LIKE '%[Backdate:%' AND pl.log_type IN ${REVENUE_LOG_TYPES} AND pl.amount > 0
       AND ${TUNAI_SQL("pl.payment_method")}
       AND t.outlet_id IN (${outletIds.map(() => "?").join(",")}) AND t.is_delete_requested = 0`,
    outletIds
  );
  return rows;
}

export function backdateAdjustFromRows(rows, outletId, from, to = null) {
  const until = to || "9999-12-31 23:59:59";
  const inRange = (v) => v != null && String(v) >= String(from) && String(v) <= until;
  let cashIn = 0;
  let cashOut = 0;
  for (const r of rows) {
    // recv NULL → di SQL BETWEEN bernilai NULL → tidak dihitung di kedua sisi
    if (Number(r.outlet_id) !== Number(outletId) || r.recv == null) continue;
    const amount = Number(r.amount) || 0;
    const recvIn = inRange(r.recv);
    const createdIn = inRange(r.created_at);
    if (recvIn && !createdIn) cashIn += amount;
    if (createdIn && !recvIn) cashOut += amount;
  }
  return { cashIn, cashOut };
}
