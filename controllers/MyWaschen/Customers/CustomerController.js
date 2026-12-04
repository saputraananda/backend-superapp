import { safeMyWaschenQuery, safeQuery } from "../../../db/pool.js";
import { posFileUrl } from "../utils/waschenPosUpload.js";

const SORT_COLUMNS = [
  "id", "customer_code", "name", "phone", "email", "city",
  "total_orders", "total_spent", "deposit_balance", "monthly_spending", "spending_value_year", "created_at",
  "last_transaction_at",
];

const MEMBERSHIP_JOIN = `
  LEFT JOIN (
    SELECT m.customer_id, m.id, m.package_id, m.status, m.start_date, m.end_date, m.top_up_amount
    FROM tr_membership m
    INNER JOIN (
      SELECT customer_id, MAX(id) AS id
      FROM tr_membership
      WHERE status <> 'Cancelled'
      GROUP BY customer_id
    ) latest ON latest.id = m.id
  ) tm ON tm.customer_id = c.id
  LEFT JOIN mst_membership_package mp ON mp.id = tm.package_id
`;

const CUSTOMER_SELECT = `
  SELECT c.*,
         o.outlet_code AS preferred_outlet_code,
         o.name AS preferred_outlet_name,
         o.full_name AS preferred_outlet_full_name,
         ct.code AS spending_tier_code,
         ct.name AS spending_tier_name,
         ct.label AS spending_tier_label,
         cs.code AS customer_source_code,
         cs.name AS customer_source_name,
         cs.label AS customer_source_label,
         mp.id AS membership_package_id,
         mp.tier AS membership_tier,
         mp.name AS membership_name,
         tm.status AS membership_status,
         tm.start_date AS membership_start,
         tm.end_date AS membership_end,
         (tm.id IS NOT NULL AND (tm.status <> 'Active' OR tm.end_date < CURDATE())) AS membership_expired
  FROM mst_customer c
  LEFT JOIN mst_outlet o ON o.id = c.preferred_outlet_id
  LEFT JOIN mst_customer_tier ct ON ct.id = c.spending_tier_id
  LEFT JOIN mst_customer_source cs ON cs.id = c.customer_source_id
  ${MEMBERSHIP_JOIN}
`;

/** Format: CUS{outlet_code}{YYMM}{sequence 4 digit} — contoh CUSCG26080001 */
async function generateCustomerCode(outletId) {
  let outletCode = "XX";
  if (outletId) {
    const [outlets] = await safeMyWaschenQuery(
      "SELECT outlet_code FROM mst_outlet WHERE id = ? LIMIT 1",
      [outletId]
    );
    if (outlets.length && outlets[0].outlet_code) {
      outletCode = String(outlets[0].outlet_code).toUpperCase();
    }
  }

  const now = new Date();
  const yy = String(now.getFullYear()).slice(-2);
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const prefix = `CUS${outletCode}${yy}${mm}`;

  const [rows] = await safeMyWaschenQuery(
    "SELECT customer_code FROM mst_customer WHERE customer_code LIKE ? ORDER BY customer_code DESC LIMIT 1",
    [`${prefix}%`]
  );

  let nextSeq = 1;
  if (rows.length && rows[0].customer_code) {
    const last = String(rows[0].customer_code);
    const seqPart = last.slice(prefix.length);
    const parsed = parseInt(seqPart, 10);
    if (Number.isFinite(parsed)) nextSeq = parsed + 1;
  }

  return `${prefix}${String(nextSeq).padStart(4, "0")}`;
}

function normalizeOptionalId(value) {
  if (value === undefined || value === null || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

export const getCustomers = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const isActive = req.query.isActive;
    const spendingTierId = req.query.spendingTierId;
    const customerSourceId = req.query.customerSourceId;
    const preferredOutletId = req.query.preferredOutletId;
    const membershipPackageId = req.query.membershipPackageId;
    const hasMembership = req.query.hasMembership === "1";
    const dateFrom = String(req.query.dateFrom || "").trim().slice(0, 10);
    const dateTo = String(req.query.dateTo || "").trim().slice(0, 10);
    const sortByRaw = String(req.query.sortBy || "id");
    const sortBy = SORT_COLUMNS.includes(sortByRaw) ? sortByRaw : "id";
    const sortDir = String(req.query.sortDir || "desc").toLowerCase() === "asc" ? "ASC" : "DESC";

    const where = [];
    const params = [];

    if (search) {
      where.push(
        `(c.customer_code LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR c.email LIKE ?
          OR c.address LIKE ? OR c.city LIKE ? OR c.landmark LIKE ? OR c.home_branch LIKE ?)`
      );
      const like = `%${search}%`;
      params.push(like, like, like, like, like, like, like, like);
    }

    if (isActive !== undefined && isActive !== "") {
      where.push("c.is_active = ?");
      params.push(Number(isActive));
    }

    if (spendingTierId) {
      where.push("c.spending_tier_id = ?");
      params.push(Number(spendingTierId));
    }

    if (customerSourceId) {
      where.push("c.customer_source_id = ?");
      params.push(Number(customerSourceId));
    }

    if (preferredOutletId) {
      where.push("c.preferred_outlet_id = ?");
      params.push(Number(preferredOutletId));
    }

    if (membershipPackageId) {
      where.push("tm.package_id = ?");
      params.push(Number(membershipPackageId));
    } else if (hasMembership) {
      where.push("tm.id IS NOT NULL");
    }

    // Filter tanggal = tanggal terdaftar (created_at). Kosong = tampilkan semua.
    if (dateFrom) {
      where.push("DATE(c.created_at) >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push("DATE(c.created_at) <= ?");
      params.push(dateTo);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const orderExpr = `c.${sortBy}`;
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);

    const [[stats]] = await safeMyWaschenQuery(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(c.is_active = 1), 0) AS active,
              COALESCE(SUM(tm.id IS NOT NULL), 0) AS members,
              COALESCE(SUM(ct.code = 'VIP'), 0) AS vip,
              COALESCE(SUM(ct.code = 'GOLD'), 0) AS gold,
              COALESCE(SUM(ct.code = 'REGULER'), 0) AS reguler,
              COALESCE(SUM(ct.code = 'ONE_TIME'), 0) AS one_time
       FROM mst_customer c
       LEFT JOIN mst_customer_tier ct ON ct.id = c.spending_tier_id
       ${MEMBERSHIP_JOIN}
       ${whereSql}`,
      params
    );

    const [rows] = await safeMyWaschenQuery(
      `${CUSTOMER_SELECT} ${whereSql} ORDER BY ${orderExpr} ${sortDir}, c.id ${sortDir} LIMIT ? OFFSET ?`,
      [...params, limit, (page - 1) * limit]
    );

    const [yearRows] = await safeMyWaschenQuery(
      `SELECT DISTINCT YEAR(created_at) AS year
       FROM mst_customer
       WHERE created_at IS NOT NULL
       ORDER BY year DESC`
    );
    const years = yearRows
      .map((r) => Number(r.year))
      .filter((y) => Number.isFinite(y) && y > 0);

    res.json({
      success: true,
      data: rows,
      meta: {
        total: Number(stats.total) || 0,
        page,
        limit,
        active: Number(stats.active) || 0,
        members: Number(stats.members) || 0,
        vip: Number(stats.vip) || 0,
        gold: Number(stats.gold) || 0,
        reguler: Number(stats.reguler) || 0,
        oneTime: Number(stats.one_time) || 0,
        dateFrom: dateFrom || null,
        dateTo: dateTo || null,
        years,
      },
    });
  } catch (err) {
    console.error("getCustomers error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getCustomerById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(`${CUSTOMER_SELECT} WHERE c.id = ?`, [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pelanggan tidak ditemukan" });
    }
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error("getCustomerById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};


/** Riwayat top-up / aktivasi membership + bukti pembayaran. */
export const getCustomerMembershipPayments = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(
      `SELECT d.id, d.amount, d.payment_method, d.payment_proof_url, d.notes, d.created_at,
              mp.name AS package_name, mp.tier AS package_tier
       FROM tr_customer_deposit d
       LEFT JOIN tr_membership m ON m.id = d.membership_id
       LEFT JOIN mst_membership_package mp ON mp.id = m.package_id
       WHERE d.customer_id = ? AND d.type = 'Topup' AND d.membership_id IS NOT NULL
         AND d.amount > 0 -- baris Rp 0 = pengakuan saldo sistem (bukan top-up sungguhan)
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT 50`,
      [id]
    );
    res.json({
      success: true,
      data: rows.map((r) => ({ ...r, payment_proof_url: posFileUrl(r.payment_proof_url) })),
    });
  } catch (err) {
    console.error("getCustomerMembershipPayments error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/customers/:id/transactions — riwayat nota satu customer (terbaru dulu, maks 200). */
export const getCustomerTransactions = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(
      `SELECT t.id, t.order_no, t.order_date, t.grand_total, t.paid_amount, t.payment_status, t.payment_method,
              t.cashier_employee_id, t.settled_by_employee_id,
              t.work_status, t.settled_at, t.paid_at, t.is_delete_requested, t.source,
              o.name AS outlet_name,
              -- Pelunas cadangan bila settled_by kosong: kasir di log pembayaran Lunas/Pelunasan terakhir
              (SELECT l.cashier_employee_id FROM tr_payment_log l
                WHERE l.transaction_id = t.id AND l.log_type IN ('Lunas', 'Pelunasan') AND l.cashier_employee_id IS NOT NULL
                ORDER BY l.id DESC LIMIT 1) AS last_payer_id,
              -- Lunas langsung saat nota dibuat → yang melunasi = pembuat nota
              EXISTS (SELECT 1 FROM tr_payment_log l2
                WHERE l2.transaction_id = t.id AND l2.log_type = 'Lunas'
                  AND l2.created_at <= DATE_ADD(t.created_at, INTERVAL 2 MINUTE)) AS paid_at_create
       FROM tr_transaction t
       LEFT JOIN mst_outlet o ON o.id = t.outlet_id
       WHERE t.customer_id = ?
       ORDER BY t.order_date DESC, t.id DESC
       LIMIT 200`,
      [id]
    );
    const [[{ total }]] = await safeMyWaschenQuery(
      "SELECT COUNT(*) AS total FROM tr_transaction WHERE customer_id = ?",
      [id]
    );
    // Nama kasir pembuat & pelunas (kata pertama saja), best-effort dari DB utama.
    rows.forEach((r) => {
      if (!r.settled_by_employee_id && r.payment_status === "Lunas") {
        r.settled_by_employee_id = r.last_payer_id || (Number(r.paid_at_create) === 1 ? r.cashier_employee_id : null);
      }
    });
    const empIds = [...new Set(rows.flatMap((r) => [r.cashier_employee_id, r.settled_by_employee_id]).filter(Boolean))];
    let empMap = {};
    if (empIds.length) {
      try {
        const [emps] = await safeQuery(
          `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${empIds.map(() => "?").join(",")})`,
          empIds
        );
        empMap = Object.fromEntries(emps.map((e) => [e.employee_id, String(e.full_name || "").trim().split(/\s+/)[0] || null]));
      } catch (e) {
        console.error("getCustomerTransactions employee names:", e.message);
      }
    }
    const data = rows.map(({ cashier_employee_id, settled_by_employee_id, last_payer_id, paid_at_create, ...r }) => ({
      ...r,
      created_by_name: empMap[cashier_employee_id] || null,
      settled_by_name: empMap[settled_by_employee_id] || null,
    }));
    res.json({ success: true, data, meta: { total: Number(total) || 0, limit: 200 } });
  } catch (err) {
    console.error("getCustomerTransactions error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * GET /waschen/customers/:id/complaints — komplain (tr_complaint) atas nota customer.
 * tr_complaint hanya menyimpan nomor nota (teks), jadi dihubungkan lewat tr_transaction.order_no.
 */
export const getCustomerComplaints = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(
      `SELECT c.complaint_id, c.nota_number, c.complaint_name, c.qty, c.description, c.deduction,
              c.pic_name, c.progress, c.submitted_at,
              ct.type_name, cc.category_name, cp.topic_name, o.name AS outlet_name
       FROM tr_complaint c
       JOIN tr_transaction t ON t.order_no COLLATE utf8mb4_unicode_ci = c.nota_number COLLATE utf8mb4_unicode_ci AND t.customer_id = ?
       LEFT JOIN mst_outlet o ON o.id = c.outlet_id
       LEFT JOIN mst_complaint_type ct ON ct.type_id = c.type_id
       LEFT JOIN mst_complaint_category cc ON cc.category_id = c.category_id
       LEFT JOIN mst_complaint_topic cp ON cp.topic_id = c.topic_id
       ORDER BY c.submitted_at DESC
       LIMIT 200`,
      [id]
    );
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("getCustomerComplaints error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createCustomer = async (req, res) => {
  try {
    const {
      customer_code, name, phone, email, address, city, postal_code, landmark, home_branch,
      preferred_outlet_id, spending_tier_id, customer_source_id,
      notes, is_active,
    } = req.body;

    if (!name?.trim() || !phone?.trim()) {
      return res.status(400).json({ success: false, message: "Nama dan Nomor Telepon wajib diisi" });
    }

    const preferredOutletId = normalizeOptionalId(preferred_outlet_id);
    const code = customer_code?.trim() || (await generateCustomerCode(preferredOutletId));

    const [existCode] = await safeMyWaschenQuery("SELECT id FROM mst_customer WHERE customer_code = ?", [code]);
    if (existCode.length) {
      return res.status(400).json({ success: false, message: `Kode pelanggan "${code}" sudah digunakan` });
    }

    const [existPhone] = await safeMyWaschenQuery("SELECT id FROM mst_customer WHERE phone = ?", [phone.trim()]);
    if (existPhone.length) {
      return res.status(400).json({ success: false, message: "Nomor telepon sudah terdaftar" });
    }

    const [result] = await safeMyWaschenQuery(
      `INSERT INTO mst_customer (
        customer_code, name, phone, email, address, city, postal_code, landmark, home_branch,
        preferred_outlet_id, spending_tier_id, customer_source_id, notes, is_active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        code,
        name.trim(),
        phone.trim(),
        email?.trim() || null,
        address?.trim() || null,
        city?.trim() || null,
        postal_code?.trim() || null,
        landmark?.trim() || null,
        home_branch?.trim() || null,
        preferredOutletId,
        normalizeOptionalId(spending_tier_id),
        normalizeOptionalId(customer_source_id),
        notes?.trim() || null,
        is_active !== undefined ? Number(is_active) : 1,
      ]
    );

    res.status(201).json({
      success: true,
      message: "Pelanggan berhasil ditambahkan",
      id: result.insertId,
      customer_code: code,
    });
  } catch (err) {
    console.error("createCustomer error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateCustomer = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      customer_code, name, phone, email, address, city, postal_code, landmark, home_branch,
      preferred_outlet_id, spending_tier_id, customer_source_id,
      notes, is_active,
    } = req.body;

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_customer WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Pelanggan tidak ditemukan" });
    }

    if (!name?.trim() || !phone?.trim()) {
      return res.status(400).json({ success: false, message: "Nama dan Nomor Telepon wajib diisi" });
    }

    if (customer_code?.trim()) {
      const [dupCode] = await safeMyWaschenQuery(
        "SELECT id FROM mst_customer WHERE customer_code = ? AND id != ?",
        [customer_code.trim(), id]
      );
      if (dupCode.length) {
        return res.status(400).json({ success: false, message: `Kode pelanggan "${customer_code.trim()}" sudah digunakan` });
      }
    }

    const [dupPhone] = await safeMyWaschenQuery(
      "SELECT id FROM mst_customer WHERE phone = ? AND id != ?",
      [phone.trim(), id]
    );
    if (dupPhone.length) {
      return res.status(400).json({ success: false, message: "Nomor telepon sudah digunakan pelanggan lain" });
    }

    await safeMyWaschenQuery(
      `UPDATE mst_customer SET
        customer_code = COALESCE(?, customer_code),
        name = ?,
        phone = ?,
        email = ?,
        address = ?,
        city = ?,
        postal_code = ?,
        landmark = ?,
        home_branch = ?,
        preferred_outlet_id = ?,
        spending_tier_id = ?,
        customer_source_id = ?,
        notes = ?,
        is_active = ?,
        updated_at = NOW()
       WHERE id = ?`,
      [
        customer_code?.trim() || null,
        name.trim(),
        phone.trim(),
        email?.trim() || null,
        address?.trim() || null,
        city?.trim() || null,
        postal_code?.trim() || null,
        landmark?.trim() || null,
        home_branch?.trim() || null,
        normalizeOptionalId(preferred_outlet_id),
        normalizeOptionalId(spending_tier_id),
        normalizeOptionalId(customer_source_id),
        notes?.trim() || null,
        is_active !== undefined ? Number(is_active) : 1,
        id,
      ]
    );

    res.json({ success: true, message: "Pelanggan berhasil diperbarui" });
  } catch (err) {
    console.error("updateCustomer error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteCustomer = async (req, res) => {
  try {
    const { id } = req.params;
    const [exist] = await safeMyWaschenQuery("SELECT id, name FROM mst_customer WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Pelanggan tidak ditemukan" });
    }

    const [used] = await safeMyWaschenQuery("SELECT id FROM tr_transaction WHERE customer_id = ? LIMIT 1", [id]);
    if (used.length) {
      return res.status(400).json({
        success: false,
        message: "Pelanggan tidak dapat dihapus karena sudah memiliki riwayat transaksi",
      });
    }

    await safeMyWaschenQuery("DELETE FROM mst_customer WHERE id = ?", [id]);
    res.json({ success: true, message: "Pelanggan berhasil dihapus" });
  } catch (err) {
    console.error("deleteCustomer error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
