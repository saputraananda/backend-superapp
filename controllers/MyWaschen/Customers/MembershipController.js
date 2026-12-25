import { safeMyWaschenQuery } from "../../../db/pool.js";
import { posFileUrl } from "../utils/waschenPosUpload.js";
import { loadTopupDetail } from "../utils/topupRevenue.js";

/** Membership terbaru (non-Cancelled) per customer — definisi "member" sama dengan Data Customer. */
const LATEST_MEMBERSHIP = `
  (SELECT m.*
   FROM tr_membership m
   INNER JOIN (
     SELECT customer_id, MAX(id) AS id
     FROM tr_membership
     WHERE status <> 'Cancelled'
     GROUP BY customer_id
   ) latest ON latest.id = m.id) tm
`;

const EXPIRED_EXPR = "(tm.status <> 'Active' OR tm.end_date < CURDATE())";

/**
 * Total top-up saldo per customer. Tidak difilter membership_id: top-up hasil migrasi Smartlink
 * ("Pembelian e-money Smartlink | MEMBER DIAMOND") tidak terhubung ke tr_membership.
 */
const topupTotal = (outletId) => `(SELECT COALESCE(SUM(d.amount), 0) FROM tr_customer_deposit d
   WHERE d.customer_id = tm.customer_id AND d.type = 'Topup'${outletId ? ` AND d.outlet_id = ${Number(outletId)}` : ""})`;
const TOPUP_TOTAL = topupTotal(null);

/** Outlet membership = outlet tempat membership dibuat (bukan outlet utama customer). */
const MEMBER_OUTLET = "COALESCE(tm.outlet_id, c.preferred_outlet_id)";

const FROM_SQL = `
  FROM ${LATEST_MEMBERSHIP}
  JOIN mst_customer c ON c.id = tm.customer_id
  LEFT JOIN mst_membership_package mp ON mp.id = tm.package_id
  LEFT JOIN mst_outlet o ON o.id = COALESCE(tm.outlet_id, c.preferred_outlet_id)
`;

const SORT_EXPR = {
  name: "c.name",
  customer_code: "c.customer_code",
  start_date: "tm.start_date",
  end_date: "tm.end_date",
  total_topup: TOPUP_TOTAL,
  deposit_balance: "c.deposit_balance",
  tier: "mp.tier",
};

/** GET /waschen/memberships — daftar member (satu baris per customer). */
export const getMemberships = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const outletId = req.query.outletId;
    const packageId = req.query.packageId;
    const status = String(req.query.status || "").trim(); // aktif | berakhir
    const dateFrom = String(req.query.dateFrom || "").trim().slice(0, 10);
    const dateTo = String(req.query.dateTo || "").trim().slice(0, 10);
    // Filter outlet: total top up hanya yang terjadi di outlet itu
    const topupSql = outletId ? topupTotal(outletId) : TOPUP_TOTAL;
    const sortKey = String(req.query.sortBy || "");
    const sortExpr = sortKey === "total_topup" ? topupSql : SORT_EXPR[sortKey] || "tm.start_date";
    const sortDir = String(req.query.sortDir || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";
    // limit=all → semua baris (satu halaman); selain itu maks 200 per halaman
    const all = String(req.query.limit || "").toLowerCase() === "all";
    const limit = all ? 100000 : Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const page = all ? 1 : Math.max(1, parseInt(req.query.page, 10) || 1);

    const where = [];
    const params = [];

    if (search) {
      where.push("(c.customer_code LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ? OR c.address LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like, like, like);
    }
    if (outletId) {
      // Member outlet ini = membership dibuat di sini ATAU pernah top up di sini
      where.push(`(${MEMBER_OUTLET} = ? OR EXISTS (SELECT 1 FROM tr_customer_deposit dx
        WHERE dx.customer_id = tm.customer_id AND dx.type = 'Topup' AND dx.amount > 0 AND dx.outlet_id = ?))`);
      params.push(Number(outletId), Number(outletId));
    }
    if (packageId) {
      where.push("tm.package_id = ?");
      params.push(Number(packageId));
    }
    if (status === "aktif") where.push(`NOT ${EXPIRED_EXPR}`);
    if (status === "berakhir") where.push(EXPIRED_EXPR);
    if (dateFrom) {
      where.push("DATE(tm.start_date) >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push("DATE(tm.start_date) <= ?");
      params.push(dateTo);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [[stats]] = await safeMyWaschenQuery(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(NOT ${EXPIRED_EXPR}), 0) AS active,
              COALESCE(SUM(${EXPIRED_EXPR}), 0) AS expired,
              COALESCE(SUM(${topupSql}), 0) AS top_up_total
       ${FROM_SQL} ${whereSql}`,
      params
    );

    const [tierRows] = await safeMyWaschenQuery(
      `SELECT COALESCE(mp.tier, 'Tanpa Paket') AS tier, COUNT(*) AS n
       ${FROM_SQL} ${whereSql}
       GROUP BY 1 ORDER BY n DESC`,
      params
    );

    const [rows] = await safeMyWaschenQuery(
      `SELECT tm.id AS membership_id, tm.customer_id, tm.status, tm.start_date, tm.end_date, ${topupSql} AS total_topup,
              ${EXPIRED_EXPR} AS expired,
              DATEDIFF(tm.end_date, CURDATE()) AS days_left,
              c.customer_code, c.name, c.phone, c.deposit_balance, c.address, c.full_address, c.city,
              o.name AS outlet_name,
              mp.id AS package_id, mp.name AS package_name, mp.tier AS package_tier
       ${FROM_SQL} ${whereSql}
       ORDER BY ${sortExpr} ${sortDir}, tm.id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit]
    );

    res.json({
      success: true,
      data: rows,
      meta: {
        total: Number(stats.total) || 0,
        page,
        limit,
        active: Number(stats.active) || 0,
        expired: Number(stats.expired) || 0,
        topUpTotal: Number(stats.top_up_total) || 0,
        tiers: tierRows.map((r) => ({ tier: r.tier, count: Number(r.n) || 0 })),
      },
    });
  } catch (err) {
    console.error("getMemberships error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/memberships/:customerId/payments — riwayat top-up/aktivasi + bukti pembayaran. */
export const getMembershipPayments = async (req, res) => {
  try {
    const { customerId } = req.params;
    const [rows] = await safeMyWaschenQuery(
      `SELECT d.id, d.amount, d.payment_method, d.payment_proof_url, d.notes, d.created_at,
              mp.name AS package_name, mp.tier AS package_tier, o.name AS outlet_name
       FROM tr_customer_deposit d
       LEFT JOIN mst_outlet o ON o.id = d.outlet_id
       LEFT JOIN tr_membership m ON m.id = d.membership_id
       LEFT JOIN mst_membership_package mp ON mp.id = m.package_id
       WHERE d.customer_id = ? AND d.type = 'Topup' AND d.amount > 0
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT 100`,
      [customerId]
    );
    res.json({
      success: true,
      data: rows.map((r) => ({ ...r, payment_proof_url: posFileUrl(r.payment_proof_url) })),
    });
  } catch (err) {
    console.error("getMembershipPayments error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /waschen/memberships/topups?dateFrom=&dateTo=&outletId= — siapa saja yang top up Membership / Deposit
 * pada periode (tanggal top up, outlet tempat top up) + total uang masuk. Tanpa tanggal = semua periode.
 * Aturan sama dengan sales "Dengan Deposit": bonus saldo, KOL, Kompensasi, Partnership tidak dihitung.
 */
export const getMembershipTopups = async (req, res) => {
  try {
    const dateFrom = String(req.query.dateFrom || "").trim().slice(0, 10);
    const dateTo = String(req.query.dateTo || "").trim().slice(0, 10);
    const outletIds = String(req.query.outletId || "").split(",").map(Number).filter((n) => n > 0);
    const rows = await loadTopupDetail(
      dateFrom ? `${dateFrom} 00:00:00` : null,
      dateTo ? `${dateTo} 23:59:59` : null,
      outletIds
    );
    const sum = (list) => list.reduce((a, r) => a + r.amount, 0);
    const member = rows.filter((r) => r.wallet === "Member");
    const deposit = rows.filter((r) => r.wallet === "Deposit");
    res.json({
      success: true,
      data: rows,
      meta: {
        total: sum(rows),
        count: rows.length,
        customers: new Set(rows.map((r) => r.customer_id)).size,
        member: { total: sum(member), count: member.length },
        deposit: { total: sum(deposit), count: deposit.length },
      },
    });
  } catch (err) {
    console.error("getMembershipTopups error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
