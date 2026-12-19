import { safeMyWaschenQuery } from "../../../db/pool.js";

/**
 * UANG MASUK TOP UP (keputusan user 2026-12-18): Total Sales Portal & Dashboard Revenue ("Dengan Deposit")
 * ikut menghitung uang yang dibayar customer untuk top up Membership atau Deposit pada periode itu.
 *
 * Sumber: tr_customer_deposit type 'Topup', wallet Member / Deposit, diakui pada created_at (WIB).
 *   - Membership dari POS: amount = setoran paket + bonus saldo (+ kelebihan bayar yang dimasukkan
 *     saldo). Bonus bukan uang masuk → dikurangi (nominal bonus dibaca dari notes "Bonus Rp …").
 *   - Paket tier KOL tidak dihitung (saldo gratis), begitu juga wallet Kompensasi / Partnership / KOL
 *     dan type Bonus / Refund.
 *   - Data lama Smartlink (payment_method 'Lunas' / '-') = harga paket, tanpa bonus.
 */
const BONUS_RE = /Bonus\s*Rp\s*([\d.]+)/i;

export const topupBonusOf = (notes) => {
  const m = BONUS_RE.exec(String(notes || ""));
  return m ? Number(m[1].replace(/\./g, "")) || 0 : 0;
};

export const isTunaiTopup = (method) => /tunai|cash/i.test(String(method || ""));

/**
 * Baris top up uang masuk di rentang [from, to] (datetime WIB). outletIds opsional.
 * Hasil: [{ outlet_id, day: 'YYYY-MM-DD', amount, method, wallet }]
 */
export async function loadTopupRows(from, to, outletIds = []) {
  const params = [from, to];
  let outletSql = "";
  if (outletIds.length) {
    outletSql = "AND d.outlet_id IN (?)";
    params.push(outletIds);
  }
  const [rows] = await safeMyWaschenQuery(
    `SELECT d.outlet_id, DATE_FORMAT(d.created_at, '%Y-%m-%d') AS day, d.amount, d.payment_method AS method,
            d.wallet, d.notes
     FROM tr_customer_deposit d
     LEFT JOIN tr_membership m ON m.id = d.membership_id
     LEFT JOIN mst_membership_package p ON p.id = m.package_id
     WHERE d.type = 'Topup'
       AND COALESCE(d.wallet, 'Member') IN ('Member', 'Deposit')
       AND d.amount > 0
       AND d.created_at >= ? AND d.created_at <= ?
       AND COALESCE(p.tier, '') <> 'KOL'
       ${outletSql}`,
    params
  );
  return rows
    .filter((r) => !/\bKOL\b/.test(String(r.notes || "")))
    .map((r) => ({
      outlet_id: Number(r.outlet_id) || 0,
      day: r.day,
      amount: Math.max(0, (Number(r.amount) || 0) - topupBonusOf(r.notes)),
      method: r.method,
      wallet: r.wallet || "Member",
    }))
    .filter((r) => r.amount > 0);
}

/**
 * Saat top up dihitung sebagai sales, pembayaran nota memakai saldo (Potong Saldo Member / Deposit)
 * dikeluarkan dari revenue supaya uang yang sama tidak terhitung dua kali (keputusan user 2026-12-18).
 * Ekspresi SQL: 1 bila kolom metode = Potong Saldo Member / Deposit.
 */
export const WALLET_PAY_SQL = (col) => `(LOWER(COALESCE(${col}, '')) REGEXP 'potong saldo (member|deposit)')`;

/** Nominal pembayaran revenue: 0 untuk Potong Saldo Member/Deposit bila top up ikut dihitung. */
export const revenueAmountSql = (withDeposit, amountCol = "rp.amount", methodCol = "rp.method") =>
  withDeposit ? `(CASE WHEN ${WALLET_PAY_SQL(methodCol)} THEN 0 ELSE ${amountCol} END)` : amountCol;

/**
 * Rincian top up uang masuk (aturan sama dengan loadTopupRows) untuk halaman Data Membership:
 * "Bulan ini siapa saja yang top up & berapa pemasukannya". from/to opsional (kosong = semua periode).
 */
export async function loadTopupDetail(from, to, outletIds = []) {
  const where = [
    "d.type = 'Topup'",
    "COALESCE(d.wallet, 'Member') IN ('Member', 'Deposit')",
    "d.amount > 0",
    "COALESCE(p.tier, '') <> 'KOL'",
  ];
  const params = [];
  if (from) { where.push("d.created_at >= ?"); params.push(from); }
  if (to) { where.push("d.created_at <= ?"); params.push(to); }
  if (outletIds.length) { where.push("d.outlet_id IN (?)"); params.push(outletIds); }
  const [rows] = await safeMyWaschenQuery(
    `SELECT d.id, d.customer_id, d.outlet_id, d.created_at, d.amount, d.payment_method AS method,
            COALESCE(d.wallet, 'Member') AS wallet, d.notes,
            c.customer_code, c.name AS customer_name, c.phone,
            o.name AS outlet_name, p.name AS package_name, p.tier AS package_tier
     FROM tr_customer_deposit d
     LEFT JOIN tr_membership m ON m.id = d.membership_id
     LEFT JOIN mst_membership_package p ON p.id = m.package_id
     LEFT JOIN mst_customer c ON c.id = d.customer_id
     LEFT JOIN mst_outlet o ON o.id = d.outlet_id
     WHERE ${where.join(" AND ")}
     ORDER BY d.created_at DESC, d.id DESC`,
    params
  );
  return rows
    .filter((r) => !/\bKOL\b/.test(String(r.notes || "")))
    .map((r) => {
      const bonus = topupBonusOf(r.notes);
      return {
        id: r.id,
        customer_id: r.customer_id,
        customer_code: r.customer_code,
        customer_name: r.customer_name,
        phone: r.phone,
        outlet_id: r.outlet_id,
        outlet_name: r.outlet_name,
        created_at: r.created_at,
        wallet: r.wallet,
        package_name: r.package_name,
        package_tier: r.package_tier,
        method: r.method,
        saldo: Number(r.amount) || 0,
        bonus,
        amount: Math.max(0, (Number(r.amount) || 0) - bonus),
      };
    })
    .filter((r) => r.amount > 0);
}
