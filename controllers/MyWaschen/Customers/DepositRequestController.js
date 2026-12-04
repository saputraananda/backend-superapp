import { myWaschenPool, safeMyWaschenQuery, safeQuery } from "../../../db/pool.js";
import { insertDepositMutation, walletFromCategory, getWalletBalances } from "../utils/wallet.js";

/**
 * Deposit Kompensasi / Partnership (keputusan user 2026-12-02):
 * - Hanya saldo (tanpa tier/masa berlaku/promo member), tidak bisa dicairkan, tidak hangus.
 * - Diajukan Frontliner di POS → saldo bertambah SETELAH disetujui admin di sini.
 * - Admin Alsa bisa membuat langsung → langsung disetujui.
 * - Saat disetujui tercatat di tr_customer_deposit type 'Bonus' (bukan 'Topup' = penjualan paket),
 *   payment_method = nama paket (mis. "Kompensasi"). Revenue tetap terhitung saat saldo dipakai bayar nota.
 */

const num = (v, f = 0) => (Number.isFinite(Number(v)) ? Number(v) : f);

const parseRefs = (value) => {
  let list = value;
  if (typeof list === "string") {
    try { list = JSON.parse(list); } catch { list = []; }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  return list
    .map((r) => ({ id: Number(r?.id) || null, order_no: String(r?.order_no || r?.orderNo || "").trim().slice(0, 40) }))
    .filter((r) => r.order_no && !seen.has(r.order_no) && seen.add(r.order_no))
    .slice(0, 20);
};

async function sessionUser(req) {
  const userId = Number(req.session?.userId) || null;
  if (!userId) return { userId: null, name: null };
  const [rows] = await safeQuery("SELECT name FROM users WHERE id = ? LIMIT 1", [userId]);
  return { userId, name: rows[0]?.name || null };
}

async function employeeNames(ids) {
  const unique = [...new Set(ids.filter(Boolean).map(Number))];
  if (!unique.length) return {};
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${unique.map(() => "?").join(",")})`,
    unique
  );
  return Object.fromEntries(rows.map((r) => [r.employee_id, r.full_name]));
}

function mapRow(r, empMap = {}) {
  return {
    id: r.id,
    customerId: r.customer_id,
    customerName: r.customer_name,
    customerPhone: r.customer_phone,
    customerCode: r.customer_code,
    depositBalance: num(r.deposit_balance),
    outletId: r.outlet_id,
    outletName: r.outlet_name,
    packageId: r.package_id,
    category: r.category,
    amount: num(r.amount),
    reason: r.reason,
    refTransactions: parseRefs(r.ref_transactions),
    status: r.status,
    source: r.source,
    requestedByName: r.requested_by_name || (r.requested_by_employee_id ? empMap[r.requested_by_employee_id] || `Karyawan #${r.requested_by_employee_id}` : null),
    reviewedByName: r.reviewed_by_name,
    reviewedAt: r.reviewed_at,
    rejectedReason: r.rejected_reason,
    createdAt: r.created_at,
  };
}

const LIST_SQL = `
  SELECT r.*, c.name AS customer_name, c.phone AS customer_phone, c.customer_code, c.deposit_balance,
         o.name AS outlet_name
  FROM tr_deposit_request r
  LEFT JOIN mst_customer c ON c.id = r.customer_id
  LEFT JOIN mst_outlet o ON o.id = r.outlet_id`;

/** GET /waschen/deposit-requests?status=&outletId=&search=&dateFrom=&dateTo= */
export const getDepositRequests = async (req, res) => {
  try {
    const where = ["1=1"];
    const params = [];
    const status = String(req.query.status || "").trim();
    if (["Pengajuan", "Disetujui", "Ditolak"].includes(status)) { where.push("r.status = ?"); params.push(status); }
    const outletId = Number(req.query.outletId) || null;
    if (outletId) { where.push("r.outlet_id = ?"); params.push(outletId); }
    const search = String(req.query.search || "").trim();
    if (search) {
      where.push("(c.name LIKE ? OR c.phone LIKE ? OR r.category LIKE ? OR r.reason LIKE ?)");
      params.push(...Array(4).fill(`%${search}%`));
    }
    const dateFrom = String(req.query.dateFrom || "").slice(0, 10);
    const dateTo = String(req.query.dateTo || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) { where.push("r.created_at >= ?"); params.push(`${dateFrom} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) { where.push("r.created_at < DATE_ADD(?, INTERVAL 1 DAY)"); params.push(`${dateTo} 00:00:00`); }

    const [rows] = await safeMyWaschenQuery(`${LIST_SQL} WHERE ${where.join(" AND ")} ORDER BY r.id DESC LIMIT 500`, params);
    const [[pending]] = await safeMyWaschenQuery("SELECT COUNT(*) AS n FROM tr_deposit_request WHERE status = 'Pengajuan'");
    const empMap = await employeeNames(rows.map((r) => r.requested_by_employee_id));
    res.json({ success: true, data: rows.map((r) => mapRow(r, empMap)), pendingCount: num(pending?.n) });
  } catch (err) {
    console.error("getDepositRequests error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/deposit-requests/packages — paket jenis Deposit yang aktif. */
export const getDepositPackages = async (_req, res) => {
  try {
    const [rows] = await safeMyWaschenQuery(
      `SELECT p.id, p.code, p.name, p.outlet_id, p.is_paid_deposit, o.name AS outlet_name
       FROM mst_membership_package p LEFT JOIN mst_outlet o ON o.id = p.outlet_id
       WHERE p.is_active = 1 AND p.package_kind = 'Deposit' ORDER BY p.name`
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("getDepositPackages error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/deposit-requests/nota-search?q= — nota referensi (nomor, nama & alamat customer). */
export const searchNotaForDeposit = async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 3) return res.json({ success: true, data: [] });
    const like = `%${q}%`;
    const [rows] = await safeMyWaschenQuery(
      `SELECT t.id, t.order_no, t.order_date, t.grand_total, c.name AS customer_name,
              COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address
       FROM tr_transaction t
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       WHERE t.order_no LIKE ? OR c.name LIKE ? OR c.phone LIKE ?
       ORDER BY t.id DESC LIMIT 15`,
      [like, like, like]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("searchNotaForDeposit error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Setujui dalam satu transaksi DB: kunci pengajuan & customer, tambah saldo, catat mutasi 'Bonus'.
 * Dipakai tombol Setujui dan pembuatan langsung oleh admin.
 */
async function approveInTx(conn, requestId, reviewer) {
  const [[r]] = await conn.query("SELECT * FROM tr_deposit_request WHERE id = ? FOR UPDATE", [requestId]);
  if (!r) { const e = new Error("Pengajuan deposit tidak ditemukan"); e.status = 404; throw e; }
  if (r.status !== "Pengajuan") { const e = new Error(`Status sudah ${r.status}`); e.status = 400; throw e; }
  const [[cust]] = await conn.query("SELECT id, deposit_balance FROM mst_customer WHERE id = ? FOR UPDATE", [r.customer_id]);
  if (!cust) { const e = new Error("Pelanggan tidak ditemukan"); e.status = 404; throw e; }

  const amount = num(r.amount);
  const before = num(cust.deposit_balance);
  const after = before + amount;
  const refs = parseRefs(r.ref_transactions);
  const notes = `Deposit ${r.category} — ${String(r.reason || "").slice(0, 300)}${refs.length ? ` | Nota: ${refs.map((x) => x.order_no).join(", ")}` : ""} | bukan penjualan, tidak bisa dicairkan`;

  await conn.query("UPDATE mst_customer SET deposit_balance = ?, updated_at = NOW() WHERE id = ?", [after, cust.id]);
  // Saldo masuk ke kategorinya sendiri (Kompensasi / Partnership / KOL) → dibayar lewat "Potong Saldo {kategori}"
  const dep = await insertDepositMutation(conn, {
    customer_id: cust.id,
    order_id: null,
    outlet_id: r.outlet_id,
    cashier_employee_id: r.requested_by_employee_id,
    type: "Bonus",
    amount,
    balance_before: before,
    balance_after: after,
    payment_method: r.category,
    notes: notes.slice(0, 2000),
  }, walletFromCategory(r.category));
  await conn.query(
    `UPDATE tr_deposit_request
     SET status = 'Disetujui', reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = NOW(), deposit_id = ?
     WHERE id = ?`,
    [reviewer.userId, reviewer.name, dep.insertId, r.id]
  );
  return { amount, balanceAfter: after };
}

/** PATCH /waschen/deposit-requests/:id/approve */
export const approveDepositRequest = async (req, res) => {
  const conn = await myWaschenPool.getConnection();
  try {
    const reviewer = await sessionUser(req);
    await conn.beginTransaction();
    const out = await approveInTx(conn, Number(req.params.id), reviewer);
    await conn.commit();
    res.json({ success: true, message: `Deposit disetujui — saldo bertambah Rp ${out.amount.toLocaleString("id-ID")}`, data: out });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("approveDepositRequest error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
};

/** PATCH /waschen/deposit-requests/:id/reject  Body: { reason } — saldo tidak berubah. */
export const rejectDepositRequest = async (req, res) => {
  try {
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ success: false, message: "Alasan penolakan wajib diisi" });
    const reviewer = await sessionUser(req);
    const [u] = await safeMyWaschenQuery(
      `UPDATE tr_deposit_request
       SET status = 'Ditolak', rejected_reason = ?, reviewed_by_user_id = ?, reviewed_by_name = ?, reviewed_at = NOW()
       WHERE id = ? AND status = 'Pengajuan'`,
      [reason.slice(0, 500), reviewer.userId, reviewer.name, Number(req.params.id)]
    );
    if (!u.affectedRows) return res.status(400).json({ success: false, message: "Pengajuan tidak ditemukan atau sudah diproses" });
    res.json({ success: true, message: "Pengajuan deposit ditolak" });
  } catch (err) {
    console.error("rejectDepositRequest error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * POST /waschen/deposit-requests — dibuat langsung admin Alsa → langsung disetujui (saldo bertambah).
 * Body: { customerId, packageId, outletId?, amount, reason, refTransactions? }
 */
export const createDepositDirect = async (req, res) => {
  const conn = await myWaschenPool.getConnection();
  try {
    const { customerId, packageId, outletId, amount, reason } = req.body || {};
    const amt = Math.round(num(amount));
    const why = String(reason || "").trim();
    if (!customerId || !packageId) return res.status(400).json({ success: false, message: "Customer dan paket deposit wajib dipilih" });
    if (amt <= 0) return res.status(400).json({ success: false, message: "Nominal deposit harus lebih dari 0" });
    if (!why) return res.status(400).json({ success: false, message: "Alasan wajib diisi" });

    const [[pkg]] = await conn.query("SELECT * FROM mst_membership_package WHERE id = ? AND is_active = 1 AND package_kind = 'Deposit'", [packageId]);
    if (!pkg) return res.status(400).json({ success: false, message: "Paket deposit tidak ditemukan" });
    if (Number(pkg.is_paid_deposit) === 1) return res.status(400).json({ success: false, message: "Deposit berbayar wajib metode & bukti bayar" });
    const [[cust]] = await conn.query("SELECT id, preferred_outlet_id FROM mst_customer WHERE id = ?", [customerId]);
    if (!cust) return res.status(404).json({ success: false, message: "Pelanggan tidak ditemukan" });

    const reviewer = await sessionUser(req);
    const refs = parseRefs(req.body?.refTransactions);
    await conn.beginTransaction();
    const [ins] = await conn.query(
      `INSERT INTO tr_deposit_request
         (customer_id, outlet_id, package_id, category, amount, reason, ref_transactions, status, source, requested_by_user_id, requested_by_name)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Pengajuan', 'SuperApp', ?, ?)`,
      [cust.id, Number(outletId) || pkg.outlet_id || cust.preferred_outlet_id || null, pkg.id, pkg.name, amt, why.slice(0, 2000),
        refs.length ? JSON.stringify(refs) : null, reviewer.userId, reviewer.name]
    );
    const out = await approveInTx(conn, ins.insertId, reviewer);
    await conn.commit();
    res.status(201).json({ success: true, message: `Deposit ${pkg.name} Rp ${amt.toLocaleString("id-ID")} masuk ke saldo customer`, data: { id: ins.insertId, ...out } });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("createDepositDirect error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
};

/* ───────────── Data Deposit: customer yang punya saldo deposit tapi BUKAN member ───────────── */

const DEPOSIT_CUSTOMER_WHERE = `
  NOT EXISTS (SELECT 1 FROM tr_membership m WHERE m.customer_id = c.id)
  AND (COALESCE(c.deposit_balance, 0) <> 0 OR EXISTS (SELECT 1 FROM tr_customer_deposit d0 WHERE d0.customer_id = c.id))`;

/** GET /waschen/deposit-requests/customers?search=&outletId=&page=&pageSize=&sortBy=&sortDir= */
export const getDepositCustomers = async (req, res) => {
  try {
    const where = [DEPOSIT_CUSTOMER_WHERE];
    const params = [];
    const search = String(req.query.search || "").trim();
    if (search) {
      where.push("(c.name LIKE ? OR c.phone LIKE ? OR c.customer_code LIKE ?)");
      params.push(...Array(3).fill(`%${search}%`));
    }
    const outletId = Number(req.query.outletId) || null;
    if (outletId) { where.push("c.preferred_outlet_id = ?"); params.push(outletId); }
    const category = String(req.query.category || "").trim();
    if (category) {
      where.push("EXISTS (SELECT 1 FROM tr_customer_deposit dc WHERE dc.customer_id = c.id AND dc.payment_method = ?)");
      params.push(category);
    }
    const SORTS = { name: "c.name", customer_code: "c.customer_code", balance: "c.deposit_balance", deposit_balance: "c.deposit_balance", last_at: "last_at", total_in: "total_in", outlet: "o.name" };
    const sortBy = SORTS[req.query.sortBy] || "last_at";
    const sortDir = String(req.query.sortDir || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    const pageSize = req.query.pageSize === "all" ? 100000 : Math.min(500, Math.max(1, Number(req.query.pageSize) || 50));
    const page = Math.max(1, Number(req.query.page) || 1);
    const whereSql = where.join(" AND ");

    const [rows] = await safeMyWaschenQuery(
      `SELECT c.id, c.customer_code, c.name, c.phone, COALESCE(NULLIF(TRIM(c.full_address), ''), c.address) AS address,
              c.deposit_balance, o.name AS outlet_name,
              (SELECT COALESCE(SUM(d.amount), 0) FROM tr_customer_deposit d WHERE d.customer_id = c.id AND d.type <> 'Payment_Debit') AS total_in,
              (SELECT COALESCE(SUM(d.amount), 0) FROM tr_customer_deposit d WHERE d.customer_id = c.id AND d.type = 'Payment_Debit') AS total_used,
              (SELECT MAX(d.created_at) FROM tr_customer_deposit d WHERE d.customer_id = c.id AND d.type <> 'Payment_Debit') AS last_at,
              -- Kategori = deposit Kompensasi/Partnership/KOL (mutasi 'Bonus'); saldo lain = saldo lama (e-money Smartlink)
              (SELECT CASE WHEN d.type = 'Bonus' THEN d.payment_method ELSE 'Deposit' END FROM tr_customer_deposit d
                WHERE d.customer_id = c.id AND ((d.type = 'Bonus' AND d.payment_method IS NOT NULL) OR (d.type = 'Topup' AND d.notes LIKE 'Deposit%(non member)%'))
                ORDER BY d.id DESC LIMIT 1) AS last_category
       FROM mst_customer c
       LEFT JOIN mst_outlet o ON o.id = c.preferred_outlet_id
       WHERE ${whereSql}
       ORDER BY ${sortBy} ${sortDir}, c.id DESC
       LIMIT ? OFFSET ?`,
      [...params, pageSize, (page - 1) * pageSize]
    );
    const [[sum]] = await safeMyWaschenQuery(
      `SELECT COUNT(*) AS total, COALESCE(SUM(c.deposit_balance), 0) AS balance
       FROM mst_customer c WHERE ${whereSql}`,
      params
    );
    const [cats] = await safeMyWaschenQuery(
      `SELECT CASE WHEN d.type = 'Bonus' THEN d.payment_method ELSE 'Deposit' END AS category,
              COUNT(DISTINCT d.customer_id) AS customers, COALESCE(SUM(d.amount), 0) AS amount
       FROM tr_customer_deposit d JOIN mst_customer c ON c.id = d.customer_id
       WHERE ((d.type = 'Bonus' AND d.payment_method IS NOT NULL) OR (d.type = 'Topup' AND d.notes LIKE 'Deposit%(non member)%'))
         AND ${DEPOSIT_CUSTOMER_WHERE}
       GROUP BY category ORDER BY amount DESC`
    );
    const [[pending]] = await safeMyWaschenQuery("SELECT COUNT(*) AS n FROM tr_deposit_request WHERE status = 'Pengajuan'");
    // Saldo per kategori (Member / Deposit / Kompensasi / Partnership / KOL)
    const wallets = await getWalletBalances(myWaschenPool, rows.map((r) => r.id));
    res.json({
      success: true,
      data: rows.map((r) => ({
        ...r,
        wallet_balances: wallets.get(Number(r.id)) || null,
        deposit_balance: num(r.deposit_balance),
        total_in: num(r.total_in),
        // Pemakaian saldo lama di Smartlink tidak tercatat per transaksi → terpakai = masuk − saldo
        total_used: Math.max(num(r.total_used), num(r.total_in) - num(r.deposit_balance)),
        last_category: r.last_category || "Saldo lama",
      })),
      meta: {
        total: num(sum?.total),
        balance: num(sum?.balance),
        categories: cats.map((c) => ({ category: c.category, customers: num(c.customers), amount: num(c.amount) })),
        pendingCount: num(pending?.n),
      },
    });
  } catch (err) {
    console.error("getDepositCustomers error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/deposit-requests/customers/:id/mutations — riwayat saldo deposit customer. */
export const getDepositMutations = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await safeMyWaschenQuery(
      `SELECT d.id, d.type, d.amount, d.balance_before, d.balance_after, d.payment_method, d.notes, d.created_at,
              t.order_no, o.name AS outlet_name
       FROM tr_customer_deposit d
       LEFT JOIN tr_transaction t ON t.id = d.order_id
       LEFT JOIN mst_outlet o ON o.id = d.outlet_id
       WHERE d.customer_id = ?
       ORDER BY d.id DESC LIMIT 300`,
      [id]
    );
    const [requests] = await safeMyWaschenQuery(
      `SELECT r.*, o.name AS outlet_name FROM tr_deposit_request r LEFT JOIN mst_outlet o ON o.id = r.outlet_id
       WHERE r.customer_id = ? ORDER BY r.id DESC LIMIT 100`,
      [id]
    );
    const empMap = await employeeNames(requests.map((r) => r.requested_by_employee_id));
    res.json({
      success: true,
      data: rows.map((r) => ({ ...r, amount: num(r.amount), balance_before: num(r.balance_before), balance_after: num(r.balance_after) })),
      requests: requests.map((r) => mapRow(r, empMap)),
    });
  } catch (err) {
    console.error("getDepositMutations error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
