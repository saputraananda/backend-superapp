import { safeMyWaschenQuery, safeQuery } from "../../../db/pool.js";
import { posFileUrl } from "../utils/waschenPosUpload.js";
import { backdateAdjustFromRows, getShiftPaymentFrom, getShiftRevenue, isTunaiMethod, isNonRevenueMethod, loadBackdateCashRows, REVENUE_LOG_TYPES } from "../utils/revenue.js";

/** Batas upload bukti setoran tunai: H+1 dari tanggal closing (sama dengan POS). */
const DEPOSIT_DUE_DAYS = 1;

/**
 * YYYY-MM-DD menurut kalender WIB.
 * Pool memakai dateStrings: DATETIME dari DB sudah berupa teks WIB ("2026-11-26 23:59:59") →
 * ambil tanggalnya langsung. Jangan di-parse new Date(): di server prod (UTC) teks itu dibaca
 * sebagai jam UTC lalu bergeser +7 jam ke hari berikutnya.
 */
function wibDateKey(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Jakarta",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function dayDiff(laterKey, earlierKey) {
  if (!laterKey || !earlierKey) return 0;
  return Math.round((Date.parse(`${laterKey}T00:00:00Z`) - Date.parse(`${earlierKey}T00:00:00Z`)) / 86400000);
}

/** Baris "TUNAI : Rp ..." di report closing kasir (null bila tidak ada). */
function parseReportTunai(text) {
  const m = String(text || "").match(/^TUNAI\s*:\s*Rp\s*([\d.,]+)/m);
  if (!m) return null;
  const n = Number(m[1].replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

const isAutoClosed = (row) => !row.closed_by_employee_id && String(row.closing_notes || "").startsWith("Ditutup otomatis");

/**
 * Status setoran tunai closing Final (sama dengan POS): null jika bukan closing Final.
 * Nominal setor = tunai sistem di rentang shift; tunai 0 → "none" (Tidak Perlu Setor), tidak bisa terlambat.
 */
function buildDepositInfo(row, nameMap, cashRevenue = null) {
  if (row.status !== "Closed" || row.close_type !== "Final" || !row.closed_at) return null;
  const uploaded = Boolean(row.deposit_proof_url);
  const noCash = !uploaded && cashRevenue != null && Math.round(Number(cashRevenue)) <= 0;
  const refKey = uploaded
    ? wibDateKey(row.deposit_uploaded_at) || wibDateKey(new Date())
    : wibDateKey(new Date());
  const lateDays = noCash ? 0 : Math.max(0, dayDiff(refKey, wibDateKey(row.closed_at)) - DEPOSIT_DUE_DAYS);
  return {
    status: uploaded ? "uploaded" : (noCash ? "none" : "pending"),
    cashAmount: cashRevenue,
    cashReported: parseReportTunai(row.report_text),
    isLate: lateDays > 0,
    lateDays,
    proofUrl: posFileUrl(row.deposit_proof_url),
    notes: row.deposit_notes || null,
    uploadedAt: row.deposit_uploaded_at || null,
    uploadedBy: row.deposit_uploaded_by || null,
    uploadedByName: formatEmployeeLabel(row.deposit_uploaded_by, nameMap),
  };
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function getEmployeeNameMap(ids = []) {
  const unique = [...new Set(ids.filter(Boolean).map(Number))];
  if (!unique.length) return {};
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee
     WHERE employee_id IN (${unique.map(() => "?").join(",")})`,
    unique
  );
  return Object.fromEntries(rows.map((r) => [r.employee_id, r.full_name]));
}

function formatEmployeeLabel(employeeId, nameMap) {
  if (!employeeId) return null;
  return nameMap[employeeId] || `Karyawan #${employeeId}`;
}

async function enrichShiftRow(row, nameMap, revOverride = null) {
  if (!row) return null;
  // Revenue = uang masuk di shift (tunai / non tunai), dihitung ulang dari log pembayaran
  const rev = revOverride || await getShiftRevenue(row);
  return {
    revenueTunai: rev.tunai,
    revenueNonTunai: rev.nonTunai,
    revenueTotal: rev.total,
    revenueNonRevenue: rev.nonRevenue || 0,
    id: row.id,
    outletId: row.outlet_id,
    cashierEmployeeId: row.cashier_employee_id,
    closedByEmployeeId: row.closed_by_employee_id,
    lastActiveEmployeeId: row.last_active_employee_id,
    lastActiveAt: row.last_active_at,
    shiftNumber: row.shift_number,
    openedAt: row.opened_at,
    closedAt: row.closed_at,
    previousCash: num(row.previous_cash),
    previousPettyCash: num(row.previous_petty_cash),
    initialCash: num(row.initial_cash),
    initialPettyCash: num(row.initial_petty_cash),
    openImbalanceReason: row.open_imbalance_reason,
    systemCashRevenue: num(row.system_cash_revenue),
    systemCashExpense: num(row.system_cash_expense),
    expectedCash: num(row.expected_cash),
    actualCash: row.actual_cash != null ? num(row.actual_cash) : null,
    actualPettyCash: row.actual_petty_cash != null ? num(row.actual_petty_cash) : null,
    declaredRevenue: row.declared_revenue != null ? num(row.declared_revenue) : null,
    difference: num(row.difference),
    closeType: row.close_type,
    closingNotes: row.closing_notes,
    reportText: row.report_text,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    openerName: formatEmployeeLabel(row.cashier_employee_id, nameMap),
    closedByName: formatEmployeeLabel(row.closed_by_employee_id, nameMap)
      || (isAutoClosed(row) ? "Sistem (otomatis ganti hari)" : null),
    autoClosed: isAutoClosed(row),
    lastActiveName: formatEmployeeLabel(row.last_active_employee_id, nameMap),
    // Setoran = uang tunai fisik shift ini (termasuk pelunasan tunai backdate yang diinput di shift ini)
    deposit: buildDepositInfo(row, nameMap, rev.cashTunai ?? rev.tunai),
    cashTunai: rev.cashTunai ?? rev.tunai,
    backdateCashIn: rev.backdateCashIn || 0,
    backdateCashOut: rev.backdateCashOut || 0,
    outletCode: row.outlet_code,
    outletName: row.outlet_name,
    outletFullName: row.outlet_full_name,
  };
}

const SHIFT_SELECT = `
  SELECT s.*,
         o.outlet_code, o.name AS outlet_name, o.full_name AS outlet_full_name
  FROM tr_cashier_shift s
  LEFT JOIN mst_outlet o ON o.id = s.outlet_id
`;

/** Nota yang dibayar (DP/Lunas/Pelunasan) di rentang shift, sama dengan POS. Nota baru outstanding tidak masuk. */
async function loadShiftTransactions(shift) {
  const [rows] = await safeMyWaschenQuery(
    `SELECT t.id, t.order_no, t.payment_status, t.cashier_employee_id,
            c.name AS customer_name,
            COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address,
            p.paid_here, p.methods, p.last_paid_at,
            CASE WHEN v.id IS NOT NULL THEN 1 ELSE 0 END AS is_verified,
            v.verified_by, v.verified_at
     FROM (
       SELECT transaction_id, SUM(amount) AS paid_here,
              GROUP_CONCAT(DISTINCT payment_method SEPARATOR ', ') AS methods,
              MAX(created_at) AS last_paid_at
       FROM tr_payment_log
       WHERE log_type IN ('DP','Lunas','Pelunasan')
         AND created_at >= ? AND created_at <= COALESCE(?, NOW())
       GROUP BY transaction_id
     ) p
     JOIN tr_transaction t ON t.id = p.transaction_id
     LEFT JOIN mst_customer c ON c.id = t.customer_id
     LEFT JOIN tr_shift_txn_verify v ON v.transaction_id = t.id AND v.shift_id = ?
     WHERE t.outlet_id = ? AND t.is_delete_requested = 0
     ORDER BY p.last_paid_at ASC`,
    [await getShiftPaymentFrom(shift), shift.closed_at || null, shift.id, shift.outlet_id]
  );
  // Nama pembuat nota (untuk kolom "Pembuat Nota" di export Excel)
  const creatorNames = await getEmployeeNameMap(rows.map((r) => r.cashier_employee_id));
  return rows.map((r) => ({
    id: r.id,
    orderNo: r.order_no,
    cashierEmployeeId: r.cashier_employee_id || null,
    cashierName: r.cashier_employee_id ? (creatorNames[r.cashier_employee_id] || null) : null,
    paymentStatus: r.payment_status,
    customerName: r.customer_name,
    customerAddress: r.customer_address,
    paidHere: num(r.paid_here),
    paymentMethod: r.methods || null,
    lastPaidAt: r.last_paid_at,
    isVerified: Number(r.is_verified) === 1,
    verifiedBy: r.verified_by,
    verifiedAt: r.verified_at,
  }));
}
const FAR_FUTURE = "9999-12-31 23:59:59";
const inList = (arr) => arr.map(() => "?").join(",");

/**
 * Daftar shift dalam SATU kali muat (beberapa query besar, bukan beberapa query per shift).
 * Hasil sama dengan enrichShiftRow + loadShiftTransactions per shift:
 * - Rentang pembayaran shift = sejak closing shift sebelumnya di outlet itu (+1 detik, fallback opened_at)
 *   sampai closed_at (atau sekarang).
 * - Revenue = log DP/Lunas/Pelunasan amount > 0 + nota lama tanpa log (paid_at).
 * - Daftar nota = log DP/Lunas/Pelunasan per nota di rentang shift.
 * Waktu dari DB berupa teks WIB "YYYY-MM-DD HH:MM:SS" (dateStrings) → dibandingkan sebagai teks.
 */
async function buildShiftList(rows, nameMap, { withTransactions = true } = {}) {
  if (!rows.length) return [];
  const outletIds = [...new Set(rows.map((r) => Number(r.outlet_id)))];
  const minOpened = rows.reduce((m, r) => (r.opened_at < m ? r.opened_at : m), rows[0].opened_at);
  const maxOpened = rows.reduce((m, r) => (r.opened_at > m ? r.opened_at : m), rows[0].opened_at);

  // 1) Closing sebelumnya per shift
  const [[closedIn], [closedBefore]] = await Promise.all([
    safeMyWaschenQuery(
      `SELECT id, outlet_id, closed_at FROM tr_cashier_shift
       WHERE outlet_id IN (${inList(outletIds)}) AND status = 'Closed' AND closed_at IS NOT NULL
         AND closed_at >= ? AND closed_at <= ?`,
      [...outletIds, minOpened, maxOpened]
    ),
    safeMyWaschenQuery(
      `SELECT outlet_id, MAX(closed_at) AS closed_at FROM tr_cashier_shift
       WHERE outlet_id IN (${inList(outletIds)}) AND status = 'Closed' AND closed_at IS NOT NULL
         AND closed_at < ?
       GROUP BY outlet_id`,
      [...outletIds, minOpened]
    ),
  ]);
  const addSecond = (ts) => {
    const d = new Date(`${String(ts).replace(" ", "T")}Z`);
    d.setUTCSeconds(d.getUTCSeconds() + 1);
    return d.toISOString().slice(0, 19).replace("T", " ");
  };
  const windows = rows.map((row) => {
    let prev = null;
    for (const c of closedBefore) if (Number(c.outlet_id) === Number(row.outlet_id)) prev = c.closed_at;
    for (const c of closedIn) {
      if (Number(c.outlet_id) !== Number(row.outlet_id) || Number(c.id) === Number(row.id)) continue;
      if (c.closed_at <= row.opened_at && (!prev || c.closed_at > prev)) prev = c.closed_at;
    }
    return { from: prev ? addSecond(prev) : row.opened_at, to: row.closed_at || FAR_FUTURE };
  });
  const minFrom = windows.reduce((m, w) => (w.from < m ? w.from : m), windows[0].from);
  const maxTo = windows.reduce((m, w) => (w.to > m ? w.to : m), windows[0].to);
  const shiftIds = rows.map((r) => r.id);

  // 2) Log pembayaran, nota lama tanpa log, verifikasi kasir — sekaligus untuk semua shift
  const [[logs], [legacy], [verifies], backdateRows] = await Promise.all([
    safeMyWaschenQuery(
      `SELECT pl.transaction_id, pl.amount, pl.payment_method, pl.created_at,
              t.outlet_id, t.order_no, t.payment_status, t.cashier_employee_id,
              c.name AS customer_name,
              COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address
       FROM tr_payment_log pl
       JOIN tr_transaction t ON t.id = pl.transaction_id
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       WHERE pl.log_type IN ${REVENUE_LOG_TYPES}
         AND pl.created_at >= ? AND pl.created_at <= ?
         AND t.outlet_id IN (${inList(outletIds)}) AND t.is_delete_requested = 0`,
      [minFrom, maxTo, ...outletIds]
    ),
    safeMyWaschenQuery(
      `SELECT t0.outlet_id, COALESCE(NULLIF(t0.paid_amount, 0), t0.grand_total) AS amount,
              t0.payment_method, t0.paid_at
       FROM tr_transaction t0
       WHERE t0.outlet_id IN (${inList(outletIds)}) AND t0.is_delete_requested = 0
         AND t0.payment_status <> 'Outstanding' AND t0.paid_at IS NOT NULL
         AND t0.paid_at >= ? AND t0.paid_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM tr_payment_log p0
           WHERE p0.transaction_id = t0.id AND p0.log_type IN ${REVENUE_LOG_TYPES} AND p0.amount > 0
         )`,
      [...outletIds, minFrom, maxTo]
    ),
    safeMyWaschenQuery(
      `SELECT shift_id, transaction_id, verified_by, verified_at FROM tr_shift_txn_verify
       WHERE shift_id IN (${inList(shiftIds)})`,
      shiftIds
    ),
    // Pelunasan tunai backdate: satu query untuk semua outlet (dulu satu query per shift)
    loadBackdateCashRows(outletIds),
  ]);
  const creatorNames = withTransactions ? await getEmployeeNameMap(logs.map((l) => l.cashier_employee_id)) : {};
  const verifyMap = new Map(verifies.map((v) => [`${v.shift_id}:${v.transaction_id}`, v]));

  return Promise.all(rows.map(async (row, idx) => {
    const { from, to } = windows[idx];
    const oid = Number(row.outlet_id);
    let tunai = 0;
    let nonTunai = 0;
    let nonRevenue = 0; // Potong Saldo Kompensasi/Partnership/KOL: bukan revenue, tetap tanggung jawab shift
    const byTxn = new Map();
    for (const l of logs) {
      if (Number(l.outlet_id) !== oid || l.created_at < from || l.created_at > to) continue;
      const amount = Number(l.amount) || 0;
      if (amount > 0) {
        if (isNonRevenueMethod(l.payment_method)) nonRevenue += amount;
        else if (isTunaiMethod(l.payment_method)) tunai += amount; else nonTunai += amount;
      }
      let t = byTxn.get(l.transaction_id);
      if (!t) {
        t = { row: l, paid: 0, methods: new Set(), last: l.created_at };
        byTxn.set(l.transaction_id, t);
      }
      t.paid += amount;
      if (l.payment_method) t.methods.add(l.payment_method);
      if (l.created_at > t.last) t.last = l.created_at;
    }
    for (const g of legacy) {
      if (Number(g.outlet_id) !== oid || g.paid_at < from || g.paid_at > to) continue;
      const amount = Number(g.amount) || 0;
      if (isNonRevenueMethod(g.payment_method)) nonRevenue += amount;
      else if (isTunaiMethod(g.payment_method)) tunai += amount; else nonTunai += amount;
    }
    const transactions = !withTransactions ? [] : [...byTxn.entries()]
      .map(([txnId, t]) => {
        const v = verifyMap.get(`${row.id}:${txnId}`);
        return {
          id: Number(txnId),
          orderNo: t.row.order_no,
          cashierEmployeeId: t.row.cashier_employee_id || null,
          cashierName: t.row.cashier_employee_id ? (creatorNames[t.row.cashier_employee_id] || null) : null,
          paymentStatus: t.row.payment_status,
          customerName: t.row.customer_name,
          customerAddress: t.row.customer_address,
          paidHere: t.paid,
          paymentMethod: t.methods.size ? [...t.methods].join(", ") : null,
          lastPaidAt: t.last,
          isVerified: Boolean(v),
          verifiedBy: v?.verified_by || null,
          verifiedAt: v?.verified_at || null,
        };
      })
      .sort((a, b) => (a.lastPaidAt < b.lastPaidAt ? -1 : a.lastPaidAt > b.lastPaidAt ? 1
        : String(a.orderNo).localeCompare(String(b.orderNo))));
    const adj = backdateAdjustFromRows(backdateRows, oid, from, to === FAR_FUTURE ? null : to);
    const enriched = await enrichShiftRow(row, nameMap, {
      tunai, nonTunai, total: tunai + nonTunai, nonRevenue,
      cashTunai: tunai + adj.cashIn - adj.cashOut, backdateCashIn: adj.cashIn, backdateCashOut: adj.cashOut,
    });
    return withTransactions ? { ...enriched, transactions } : enriched;
  }));
}

/** GET /waschen/daily-report */
export async function getDailyReportList(req, res) {
  try {
    const outletIds = String(req.query.outletId || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const today = todayWIB();
    const dateFrom = String(req.query.dateFrom || req.query.date || today).slice(0, 10);
    const dateTo = String(req.query.dateTo || req.query.date || dateFrom).slice(0, 10);

    const params = [dateFrom, dateTo];
    let sql = `${SHIFT_SELECT} WHERE DATE(s.opened_at) >= ? AND DATE(s.opened_at) <= ?`;
    if (outletIds.length) {
      sql += ` AND s.outlet_id IN (${outletIds.map(() => "?").join(",")})`;
      params.push(...outletIds);
    }
    sql += " ORDER BY s.outlet_id ASC, s.shift_number ASC, s.id ASC";

    const [rows] = await safeMyWaschenQuery(sql, params);
    const empIds = rows.flatMap((r) => [
      r.cashier_employee_id,
      r.closed_by_employee_id,
      r.last_active_employee_id,
      r.deposit_uploaded_by,
    ]);
    const nameMap = await getEmployeeNameMap(empIds);

    // Semua shift dimuat sekaligus (rentang cutoff bisa puluhan shift)
    const data = await buildShiftList(rows, nameMap);

    return res.json({
      success: true,
      data,
      meta: { outletIds, dateFrom, dateTo, total: data.length },
    });
  } catch (err) {
    console.error("getDailyReportList:", err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Gagal memuat daily report",
    });
  }
}

/**
 * GET /waschen/daily-report/cash-deposits
 * Closing Final per tanggal closing (WIB) beserta status setoran tunai. Tanpa daftar nota agar ringan untuk rentang cutoff.
 */
export async function getCashDepositList(req, res) {
  try {
    const outletIds = String(req.query.outletId || "").split(",").map(Number).filter((n) => Number.isInteger(n) && n > 0);
    const today = wibDateKey(new Date());
    const dateFrom = String(req.query.dateFrom || today).slice(0, 10);
    const dateTo = String(req.query.dateTo || dateFrom).slice(0, 10);

    // Rentang closed_at tanpa DATE() supaya index closed_at bisa dipakai (teks WIB, dateStrings)
    const params = [`${dateFrom} 00:00:00`, `${dateTo} 23:59:59`];
    let sql = `${SHIFT_SELECT}
      WHERE s.status = 'Closed' AND s.close_type = 'Final' AND s.closed_at IS NOT NULL
        AND s.closed_at >= ? AND s.closed_at <= ?`;
    if (outletIds.length) {
      sql += ` AND s.outlet_id IN (${outletIds.map(() => "?").join(",")})`;
      params.push(...outletIds);
    }
    sql += " ORDER BY s.outlet_id ASC, s.closed_at ASC, s.id ASC";

    const [rows] = await safeMyWaschenQuery(sql, params);
    const nameMap = await getEmployeeNameMap(
      rows.flatMap((r) => [r.cashier_employee_id, r.closed_by_employee_id, r.deposit_uploaded_by])
    );
    // Semua shift dihitung sekaligus (beberapa query besar). Dulu 4 query PER shift secara berurutan
    // → satu cutoff (±135 shift) butuh ±150 detik.
    const list = await buildShiftList(rows, nameMap, { withTransactions: false });
    const data = list.map((item, i) => ({ ...item, closeDate: wibDateKey(rows[i].closed_at) }));

    return res.json({ success: true, data, meta: { outletIds, dateFrom, dateTo, total: data.length } });
  } catch (err) {
    console.error("getCashDepositList:", err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Gagal memuat setoran tunai",
    });
  }
}

/** GET /waschen/daily-report/:id */
export async function getDailyReportById(req, res) {
  try {
    const id = Number(req.params.id);
    const [rows] = await safeMyWaschenQuery(`${SHIFT_SELECT} WHERE s.id = ? LIMIT 1`, [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Shift tidak ditemukan" });
    }
    const row = rows[0];
    const nameMap = await getEmployeeNameMap([
      row.cashier_employee_id,
      row.closed_by_employee_id,
      row.last_active_employee_id,
      row.deposit_uploaded_by,
    ]);
    const data = await enrichShiftRow(row, nameMap);
    data.transactions = await loadShiftTransactions(row);
    return res.json({ success: true, data });
  } catch (err) {
    console.error("getDailyReportById:", err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Gagal memuat detail shift",
    });
  }
}

/** PUT /waschen/daily-report/:id — admin koreksi saldo / laporan */
export async function updateDailyReportShift(req, res) {
  try {
    const id = Number(req.params.id);
    const {
      initialCash,
      initialPettyCash,
      actualCash,
      actualPettyCash,
      declaredRevenue,
      openImbalanceReason,
      closingNotes,
      reportText,
    } = req.body;

    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_cashier_shift WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Shift tidak ditemukan" });
    }
    const shift = rows[0];

    const nextInitialCash = initialCash !== undefined ? num(initialCash) : num(shift.initial_cash);
    const nextInitialPetty = initialPettyCash !== undefined ? num(initialPettyCash) : num(shift.initial_petty_cash);
    const nextActualCash = actualCash !== undefined ? num(actualCash) : (shift.actual_cash != null ? num(shift.actual_cash) : null);
    const nextActualPetty = actualPettyCash !== undefined ? num(actualPettyCash) : (shift.actual_petty_cash != null ? num(shift.actual_petty_cash) : null);
    const nextDeclaredRevenue = declaredRevenue !== undefined ? num(declaredRevenue) : (shift.declared_revenue != null ? num(shift.declared_revenue) : null);

    const expected = num(shift.expected_cash);
    const nextDifference = nextActualCash != null && expected ? nextActualCash - expected : num(shift.difference);

    await safeMyWaschenQuery(
      `UPDATE tr_cashier_shift SET
         initial_cash = ?,
         initial_petty_cash = ?,
         actual_cash = ?,
         actual_petty_cash = ?,
         declared_revenue = ?,
         difference = ?,
         open_imbalance_reason = COALESCE(?, open_imbalance_reason),
         closing_notes = COALESCE(?, closing_notes),
         report_text = COALESCE(?, report_text),
         updated_at = NOW()
       WHERE id = ?`,
      [
        nextInitialCash,
        nextInitialPetty,
        nextActualCash,
        nextActualPetty,
        nextDeclaredRevenue,
        nextDifference,
        openImbalanceReason !== undefined ? (openImbalanceReason || null) : shift.open_imbalance_reason,
        closingNotes !== undefined ? (closingNotes || null) : shift.closing_notes,
        reportText !== undefined ? (reportText || null) : shift.report_text,
        id,
      ]
    );

    const [updated] = await safeMyWaschenQuery(`${SHIFT_SELECT} WHERE s.id = ? LIMIT 1`, [id]);
    const row = updated[0];
    const nameMap = await getEmployeeNameMap([
      row.cashier_employee_id,
      row.closed_by_employee_id,
      row.last_active_employee_id,
      row.deposit_uploaded_by,
    ]);
    const data = await enrichShiftRow(row, nameMap);
    data.transactions = await loadShiftTransactions(row);

    return res.json({
      success: true,
      message: "Laporan shift berhasil diperbarui",
      data,
    });
  } catch (err) {
    console.error("updateDailyReportShift:", err);
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Gagal memperbarui daily report",
    });
  }
}

import { todayWIB } from "../../../utils/timeWIB.js";