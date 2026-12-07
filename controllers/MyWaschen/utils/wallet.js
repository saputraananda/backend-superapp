// Salinan my-waschen-new/api/utils/wallet.js (POS) — jaga tetap sama.
/**
 * Saldo per kategori (keputusan user 2026-12-02): Member · Deposit · Kompensasi · Partnership · KOL.
 * - Tiap mutasi tr_customer_deposit punya kolom `wallet`.
 * - Saldo kategori non-Member = Σ mutasi kategori itu (masuk: Topup/Bonus/Refund, keluar: Payment_Debit).
 * - Saldo Member = deposit_balance − Σ kategori lain (riwayat saldo lama Smartlink tidak lengkap, jadi
 *   tidak dihitung dari mutasi) → total saldo pelanggan selalu = mst_customer.deposit_balance.
 * - Metode bayar: "Potong Saldo Member" / "Potong Saldo Deposit" / "Potong Saldo Kompensasi" /
 *   "Potong Saldo Partnership" / "Potong Saldo KOL" — tanpa bukti bayar, memotong saldo kategorinya.
 */
export const WALLETS = ['Member', 'Deposit', 'Kompensasi', 'Partnership', 'KOL'];
const OTHER_WALLETS = WALLETS.filter((w) => w !== 'Member');

/** Kategori saldo dari metode bayar; null bila bukan metode potong saldo. */
export function walletFromMethod(method) {
  const m = String(method || '');
  if (/saldo\s*member/i.test(m)) return 'Member';
  const hit = m.match(/potong\s*saldo\s*(deposit|kompensasi|partnership|kol)\b/i);
  if (!hit) return null;
  return OTHER_WALLETS.find((w) => w.toLowerCase() === hit[1].toLowerCase()) || null;
}

/** Metode bayar memotong saldo (kategori mana pun)? */
export const isWalletMethod = (method) => walletFromMethod(method) !== null;

/** Nama metode bayar untuk kategori saldo. */
export const walletMethodName = (wallet) => `Potong Saldo ${wallet}`;

/** Kategori saldo dari nama paket deposit (Kompensasi / Partnership / KOL / Deposit). */
export function walletFromCategory(name, { paid = false } = {}) {
  const n = String(name || '');
  if (/kompensasi/i.test(n)) return 'Kompensasi';
  if (/partnership/i.test(n)) return 'Partnership';
  if (/\bkol\b/i.test(n)) return 'KOL';
  return paid || /deposit/i.test(n) ? 'Deposit' : 'Member';
}

/**
 * Saldo per kategori untuk beberapa pelanggan.
 * @returns {Promise<Map<number, Record<string, number>>>}
 */
export async function getWalletBalances(conn, customerIds) {
  const ids = [...new Set((customerIds || []).map(Number).filter((n) => n > 0))];
  const out = new Map();
  if (!ids.length) return out;
  const [cust] = await conn.query('SELECT id, deposit_balance FROM mst_customer WHERE id IN (?)', [ids]);
  let rows = [];
  try {
    [rows] = await conn.query(
      `SELECT customer_id, wallet,
              COALESCE(SUM(CASE WHEN type = 'Payment_Debit' THEN -amount ELSE amount END), 0) AS bal
       FROM tr_customer_deposit
       WHERE customer_id IN (?) AND wallet <> 'Member'
       GROUP BY customer_id, wallet`,
      [ids]
    );
  } catch (err) {
    if (err?.code !== 'ER_BAD_FIELD_ERROR') throw err; // kolom wallet belum dimigrasi → semua saldo Member
  }
  for (const c of cust) {
    const total = Math.max(0, Number(c.deposit_balance) || 0);
    const wallets = Object.fromEntries(WALLETS.map((w) => [w, 0]));
    let others = 0;
    for (const r of rows) {
      if (Number(r.customer_id) !== Number(c.id) || !OTHER_WALLETS.includes(r.wallet)) continue;
      const v = Math.max(0, Math.round(Number(r.bal) || 0));
      wallets[r.wallet] = v;
      others += v;
    }
    // Data tidak konsisten (kategori > total): potong kategori lain proporsional ke total
    if (others > total && others > 0) {
      const ratio = total / others;
      for (const w of OTHER_WALLETS) wallets[w] = Math.floor(wallets[w] * ratio);
      others = OTHER_WALLETS.reduce((s, w) => s + wallets[w], 0);
    }
    wallets.Member = Math.max(0, Math.round(total - others));
    out.set(Number(c.id), wallets);
  }
  return out;
}

/** Tambahkan `wallet_balances` ke baris (punya kolom id pelanggan `idKey`). */
export async function attachWalletBalances(conn, rows, idKey = 'customer_id') {
  const list = Array.isArray(rows) ? rows : [rows];
  const map = await getWalletBalances(conn, list.map((r) => r?.[idKey]));
  for (const r of list) {
    if (r) r.wallet_balances = map.get(Number(r[idKey])) || null;
  }
  return rows;
}

/**
 * Kolom `wallet` sudah ada di tr_customer_deposit? (aman bila kode dideploy sebelum migrasi DB).
 * Hanya hasil "ada" yang di-cache, supaya setelah migrasi langsung terpakai tanpa restart.
 */
let walletColumnReady = false;
export async function hasWalletColumn(conn) {
  if (walletColumnReady) return true;
  const [r] = await conn.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_customer_deposit' AND COLUMN_NAME = 'wallet'`
  );
  walletColumnReady = Number(r[0]?.n) > 0;
  return walletColumnReady;
}

/**
 * INSERT mutasi saldo dengan kategori (kolom wallet ikut bila sudah dimigrasi).
 * @param {object} row kolom → nilai (tanpa wallet)
 */
export async function insertDepositMutation(conn, row, wallet) {
  const data = { ...row };
  if (wallet && WALLETS.includes(wallet) && (await hasWalletColumn(conn))) data.wallet = wallet;
  const cols = Object.keys(data);
  const [res] = await conn.query(
    `INSERT INTO tr_customer_deposit (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    cols.map((c) => data[c])
  );
  return res;
}
