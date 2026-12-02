import { safeMyWaschenQuery, safeQuery } from "../../../db/pool.js";
import { notifyPosPettyCashUpdated } from "../utils/notifyPosPettyCash.js";
import { posFileUrl } from "../utils/waschenPosUpload.js";

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function parseIsPettyCash(value, fallback = 1) {
  if (value === undefined || value === null || value === "") return fallback;
  if (value === false || value === "false" || value === "0" || value === 0) return 0;
  return 1;
}

async function assertEmployee(employeeId) {
  const id = Number(employeeId);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error("employeeId wajib diisi");
    err.status = 400;
    throw err;
  }
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name, employee_code
     FROM mst_employee
     WHERE employee_id = ? AND is_deleted = 0 AND exit_date IS NULL
     LIMIT 1`,
    [id]
  );
  if (!rows.length) {
    const err = new Error("Karyawan tidak ditemukan");
    err.status = 404;
    throw err;
  }
  return rows[0];
}

function mapPettyCashRow(row, empMap = {}) {
  return {
    id: row.id,
    outletId: row.outlet_id,
    outletCode: row.outlet_code,
    outletName: row.outlet_name,
    outletFullName: row.outlet_full_name,
    shiftId: row.shift_id,
    cashierEmployeeId: row.cashier_employee_id,
    cashierName: row.cashier_employee_id ? empMap[row.cashier_employee_id] || null : null,
    type: row.type,
    category: row.category,
    isPettyCash: parseIsPettyCash(row.is_petty_cash, 1) === 1,
    amount: num(row.amount),
    // Uang Keluar: qty × harga satuan = amount (data lama / Uang Masuk: qty 1)
    qty: row.qty != null ? num(row.qty, 1) : 1,
    unitPrice: row.unit_price != null ? num(row.unit_price) : num(row.amount),
    balanceBefore: num(row.balance_before),
    balanceAfter: num(row.balance_after),
    description: row.description,
    // Foto bukti disimpan di server POS (/uploads/evidence-petty-cash/...) → URL absolut POS
    receiptPhotoUrl: posFileUrl(row.receipt_photo_url),
    status: row.status || "Pengajuan",
    approvedByEmployeeId: row.approved_by_employee_id,
    approvedByName: row.approved_by_employee_id ? empMap[row.approved_by_employee_id] || null : null,
    approvedAt: row.approved_at,
    approvalNotes: row.approval_notes || null,
    rejectedReason: row.rejected_reason,
    transactionDate: row.transaction_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const PETTY_SELECT = `
  SELECT p.*,
         o.outlet_code, o.name AS outlet_name, o.full_name AS outlet_full_name
  FROM tr_petty_cash p
  LEFT JOIN mst_outlet o ON o.id = p.outlet_id
`;

async function attachEmployeeNames(rows) {
  const ids = [
    ...new Set(
      rows.flatMap((r) => [r.cashier_employee_id, r.approved_by_employee_id].filter(Boolean))
    ),
  ];
  let empMap = {};
  if (ids.length) {
    const [emps] = await safeQuery(
      `SELECT employee_id, full_name FROM mst_employee
       WHERE employee_id IN (${ids.map(() => "?").join(",")})`,
      ids
    );
    empMap = Object.fromEntries(emps.map((e) => [e.employee_id, e.full_name]));
  }
  return rows.map((r) => mapPettyCashRow(r, empMap));
}

function toDateInput(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Periode cutoff aktif: 26 (bulan sebelumnya) s/d 25 (bulan cutoff). */
function currentCutoffRange(now = new Date()) {
  const day = now.getDate();
  let year = now.getFullYear();
  let month = now.getMonth() + 1;
  if (day >= 26) {
    if (month === 12) {
      year += 1;
      month = 1;
    } else {
      month += 1;
    }
  }
  const fromDate = new Date(year, month - 2, 26);
  const toDate = new Date(year, month - 1, 25);
  return { dateFrom: toDateInput(fromDate), dateTo: toDateInput(toDate) };
}

/**
 * Saldo laci petty cash — SAMA dengan POS (my-waschen-new/api/utils/pettyDrawer.js):
 * - Masuk (Disetujui) selalu menambah laci; Keluar Petty Cash dihitung sejak Pengajuan; Central Cash tidak.
 * - Mutasi shift = transaksi dengan TANGGAL di rentang shift (bukan shift_id), jadi input tanggal
 *   mundur tidak memotong laci shift yang sedang buka.
 * - Saldo boleh minus. Closing lama memaksa minus jadi 0: bila modal shift = carry 0 dari closing
 *   sebelumnya dan hitungan sistem shift sebelumnya minus, angka minus itu yang dipakai.
 */
const PETTY_ROW_SQL = "(type = 'Masuk' OR COALESCE(is_petty_cash, 1) = 1)";

async function sumPettyWindow(outletId, from, to = null) {
  const params = [outletId, from];
  let range = "transaction_date >= ?";
  if (to) {
    range += " AND transaction_date < ?";
    params.push(to);
  }
  const [rows] = await safeMyWaschenQuery(
    `SELECT
       COALESCE(SUM(CASE WHEN type = 'Masuk' AND status = 'Disetujui' THEN amount ELSE 0 END), 0) AS masuk,
       COALESCE(SUM(CASE WHEN type = 'Keluar' AND status IN ('Disetujui', 'Pengajuan') THEN amount ELSE 0 END), 0) AS keluar
     FROM tr_petty_cash
     WHERE outlet_id = ? AND ${PETTY_ROW_SQL} AND ${range}`,
    params
  );
  return { masuk: num(rows[0]?.masuk), keluar: num(rows[0]?.keluar) };
}

async function getEffectiveOpening(shift, outletId) {
  const initial = num(shift.initial_petty_cash);
  if (num(shift.previous_petty_cash) !== initial || initial !== 0) return initial;
  const [prevRows] = await safeMyWaschenQuery(
    `SELECT id, opened_at, initial_petty_cash, actual_petty_cash
     FROM tr_cashier_shift
     WHERE outlet_id = ? AND status = 'Closed' AND opened_at < ?
     ORDER BY opened_at DESC, id DESC LIMIT 1`,
    [outletId, shift.opened_at]
  );
  const prev = prevRows[0];
  if (!prev || num(prev.actual_petty_cash) !== 0) return initial;
  const m = await sumPettyWindow(outletId, prev.opened_at, shift.opened_at);
  const prevEnding = num(prev.initial_petty_cash) + m.masuk - m.keluar;
  return prevEnding < 0 ? prevEnding : initial;
}

async function getOutletPettyBalance(outletId) {
  const [shiftRows] = await safeMyWaschenQuery(
    `SELECT id, opened_at, initial_petty_cash, previous_petty_cash
     FROM tr_cashier_shift
     WHERE outlet_id = ? AND status = 'Open'
     ORDER BY id DESC LIMIT 1`,
    [outletId]
  );
  const shift = shiftRows[0] || null;

  if (!shift) {
    // Outlet tanpa shift terbuka: mutasi tanpa shift (perilaku lama)
    const [moves] = await safeMyWaschenQuery(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'Masuk' AND status = 'Disetujui' THEN amount ELSE 0 END), 0) AS masuk,
         COALESCE(SUM(CASE WHEN type = 'Keluar' AND status IN ('Disetujui', 'Pengajuan') THEN amount ELSE 0 END), 0) AS keluar
       FROM tr_petty_cash
       WHERE outlet_id = ? AND ${PETTY_ROW_SQL} AND shift_id IS NULL`,
      [outletId]
    );
    return {
      currentBalance: num(moves[0]?.masuk) - num(moves[0]?.keluar),
      initialPettyCash: 0,
      hasOpenShift: false,
    };
  }

  const initialPettyCash = await getEffectiveOpening(shift, outletId);
  const m = await sumPettyWindow(outletId, shift.opened_at);
  return {
    currentBalance: initialPettyCash + m.masuk - m.keluar,
    initialPettyCash,
    hasOpenShift: true,
  };
}

/** GET /waschen/petty-cash/summary */
export const getPettyCashSummary = async (req, res) => {
  try {
    const outletId = req.query.outletId ? Number(req.query.outletId) : null;
    const dateFrom = String(req.query.dateFrom || "").slice(0, 10);
    const dateTo = String(req.query.dateTo || "").slice(0, 10);
    const cutoff = dateFrom && dateTo ? { dateFrom, dateTo } : currentCutoffRange();

    const where = [];
    const params = [];
    if (outletId) {
      where.push("outlet_id = ?");
      params.push(outletId);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows] = await safeMyWaschenQuery(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN status = 'Pengajuan' THEN 1 ELSE 0 END) AS pending_count,
         SUM(CASE WHEN status = 'Disetujui' THEN 1 ELSE 0 END) AS approved_count,
         SUM(CASE WHEN status = 'Ditolak' THEN 1 ELSE 0 END) AS rejected_count,
         COALESCE(SUM(CASE WHEN status = 'Pengajuan' THEN amount ELSE 0 END), 0) AS pending_amount
       FROM tr_petty_cash ${whereSql}`,
      params
    );

    const cutoffWhere = ["status = 'Disetujui'", "DATE(transaction_date) BETWEEN ? AND ?"];
    const cutoffParams = [cutoff.dateFrom, cutoff.dateTo];
    if (outletId) {
      cutoffWhere.push("outlet_id = ?");
      cutoffParams.push(outletId);
    }

    const [cutoffRows] = await safeMyWaschenQuery(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'Keluar' AND COALESCE(is_petty_cash, 1) = 1 THEN amount ELSE 0 END), 0) AS cutoff_out,
         COALESCE(SUM(CASE WHEN type = 'Masuk' THEN amount ELSE 0 END), 0) AS cutoff_in,
         COALESCE(SUM(CASE WHEN type = 'Keluar' AND COALESCE(is_petty_cash, 1) = 0 THEN amount ELSE 0 END), 0) AS cutoff_central_out
       FROM tr_petty_cash
       WHERE ${cutoffWhere.join(" AND ")}`,
      cutoffParams
    );

    let balance = {
      currentBalance: null,
      initialPettyCash: null,
      hasOpenShift: false,
    };
    if (outletId) {
      balance = await getOutletPettyBalance(outletId);
    }

    res.json({
      success: true,
      data: {
        total: num(rows[0]?.total),
        pendingCount: num(rows[0]?.pending_count),
        approvedCount: num(rows[0]?.approved_count),
        rejectedCount: num(rows[0]?.rejected_count),
        pendingAmount: num(rows[0]?.pending_amount),
        currentBalance: balance.currentBalance,
        initialPettyCash: balance.initialPettyCash,
        hasOpenShift: balance.hasOpenShift,
        cutoffFrom: cutoff.dateFrom,
        cutoffTo: cutoff.dateTo,
        cutoffOut: num(cutoffRows[0]?.cutoff_out),
        cutoffIn: num(cutoffRows[0]?.cutoff_in),
        cutoffCentralOut: num(cutoffRows[0]?.cutoff_central_out),
      },
    });
  } catch (err) {
    console.error("getPettyCashSummary error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/petty-cash */
export const getPettyCashList = async (req, res) => {
  try {
    const outletId = req.query.outletId ? Number(req.query.outletId) : null;
    const status = String(req.query.status || "").trim();
    const type = String(req.query.type || "").trim();
    const search = String(req.query.search || "").trim();
    const dateFrom = String(req.query.dateFrom || "").slice(0, 10);
    const dateTo = String(req.query.dateTo || "").slice(0, 10);
    // all=1 → untuk download Excel sesuai filter (tanpa batas tampilan 200 baris)
    const limit = req.query.all === "1"
      ? 10000
      : Math.min(200, Math.max(1, Number(req.query.limit) || 100));

    const where = [];
    const params = [];

    if (outletId) {
      where.push("p.outlet_id = ?");
      params.push(outletId);
    }
    if (status && ["Pengajuan", "Disetujui", "Ditolak"].includes(status)) {
      where.push("p.status = ?");
      params.push(status);
    }
    if (type && ["Masuk", "Keluar"].includes(type)) {
      where.push("p.type = ?");
      params.push(type);
    }
    if (dateFrom) {
      where.push("DATE(p.transaction_date) >= ?");
      params.push(dateFrom);
    }
    if (dateTo) {
      where.push("DATE(p.transaction_date) <= ?");
      params.push(dateTo);
    }
    if (search) {
      where.push("(p.category LIKE ? OR p.description LIKE ? OR o.name LIKE ? OR o.outlet_code LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const [rows] = await safeMyWaschenQuery(
      `${PETTY_SELECT} ${whereSql}
       ORDER BY p.transaction_date DESC, p.id DESC
       LIMIT ${limit}`,
      params
    );

    const data = await attachEmployeeNames(rows);
    res.json({ success: true, data });
  } catch (err) {
    console.error("getPettyCashList error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/petty-cash/:id */
export const getPettyCashById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(`${PETTY_SELECT} WHERE p.id = ? LIMIT 1`, [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pengajuan petty cash tidak ditemukan" });
    }
    const [data] = await attachEmployeeNames(rows);
    res.json({ success: true, data });
  } catch (err) {
    console.error("getPettyCashById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PUT /waschen/petty-cash/:id — admin koreksi isi pengajuan.
 * Boleh untuk semua status (Pengajuan / Disetujui / Ditolak); status tidak berubah.
 * Saldo petty cash dihitung ulang dari baris Disetujui, jadi koreksi baris Disetujui langsung
 * mengubah saldo outlet. Closing shift yang sudah tersimpan tidak ikut berubah.
 */
export const updatePettyCash = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_petty_cash WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pengajuan petty cash tidak ditemukan" });
    }
    const row = rows[0];

    const type = String(req.body?.type || row.type).trim();
    const category = String(req.body?.category || row.category).trim();
    // Uang Keluar: total = qty × harga satuan (qty boleh koma). Uang Masuk: nominal saja (qty 1).
    let amount = num(req.body?.amount, NaN);
    let qty = 1;
    let unitPrice = null;
    const hasUnit = req.body?.unitPrice !== undefined && req.body?.unitPrice !== null && String(req.body.unitPrice) !== "";
    const bodyType = String(req.body?.type || row.type).trim();
    if (bodyType === "Keluar" && hasUnit) {
      qty = Math.round(Number(String(req.body?.qty ?? 1).replace(",", ".")) * 100) / 100;
      unitPrice = num(req.body.unitPrice, NaN);
      if (!Number.isFinite(qty) || qty <= 0) {
        return res.status(400).json({ success: false, message: "Qty harus lebih dari 0" });
      }
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return res.status(400).json({ success: false, message: "Harga satuan wajib angka > 0" });
      }
      amount = Math.round(qty * unitPrice);
    } else if (Number.isFinite(amount)) {
      unitPrice = amount;
    }
    const description =
      req.body?.description !== undefined
        ? String(req.body.description || "").trim() || null
        : row.description;
    const outletId = req.body?.outletId !== undefined ? Number(req.body.outletId) : Number(row.outlet_id);
    const isPettyCash = parseIsPettyCash(
      req.body?.isPettyCash !== undefined ? req.body.isPettyCash : row.is_petty_cash,
      1
    );

    if (!["Masuk", "Keluar"].includes(type)) {
      return res.status(400).json({ success: false, message: "type harus Masuk atau Keluar" });
    }
    if (!category) {
      return res.status(400).json({ success: false, message: "Kategori wajib diisi" });
    }
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ success: false, message: "Nominal wajib angka > 0" });
    }
    if (!outletId) {
      return res.status(400).json({ success: false, message: "outletId wajib" });
    }

    const [outlet] = await safeMyWaschenQuery("SELECT id FROM mst_outlet WHERE id = ? LIMIT 1", [outletId]);
    if (!outlet.length) {
      return res.status(404).json({ success: false, message: "Outlet tidak ditemukan" });
    }

    await safeMyWaschenQuery(
      `UPDATE tr_petty_cash
       SET outlet_id = ?,
           type = ?,
           category = ?,
           is_petty_cash = ?,
           amount = ?,
           qty = ?,
           unit_price = ?,
           description = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [outletId, type, category, isPettyCash, amount, qty, unitPrice, description, id]
    );

    notifyPosPettyCashUpdated({ id, outletId });
    if (Number(row.outlet_id) !== Number(outletId)) notifyPosPettyCashUpdated({ outletId: row.outlet_id });
    res.json({ success: true, message: "Pengajuan petty cash diperbarui" });
  } catch (err) {
    console.error("updatePettyCash error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** PATCH /waschen/petty-cash/:id/approve */
export const approvePettyCash = async (req, res) => {
  try {
    const { id } = req.params;
    const employeeId = Number(req.body?.employeeId);
    // Catatan persetujuan: opsional
    const approvalNotes = String(req.body?.approvalNotes || "").trim().slice(0, 255) || null;

    await assertEmployee(employeeId);

    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_petty_cash WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pengajuan petty cash tidak ditemukan" });
    }
    const row = rows[0];
    if (row.status !== "Pengajuan") {
      return res.status(400).json({ success: false, message: `Status sudah ${row.status}, tidak bisa disetujui` });
    }

    await safeMyWaschenQuery(
      `UPDATE tr_petty_cash
       SET status = 'Disetujui',
           approved_by_employee_id = ?,
           approved_at = NOW(),
           approval_notes = ?,
           rejected_reason = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [employeeId, approvalNotes, id]
    );

    notifyPosPettyCashUpdated({ id, outletId: row.outlet_id });
    res.json({ success: true, message: "Pengajuan petty cash disetujui" });
  } catch (err) {
    console.error("approvePettyCash error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
};

/** PATCH /waschen/petty-cash/:id/reject */
export const rejectPettyCash = async (req, res) => {
  try {
    const { id } = req.params;
    const employeeId = Number(req.body?.employeeId);
    const rejectedReason = String(req.body?.rejectedReason || req.body?.notes || "").trim();

    if (!rejectedReason) {
      return res.status(400).json({ success: false, message: "Catatan penolakan wajib diisi" });
    }

    await assertEmployee(employeeId);

    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_petty_cash WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pengajuan petty cash tidak ditemukan" });
    }
    const row = rows[0];
    if (row.status !== "Pengajuan") {
      return res.status(400).json({ success: false, message: `Status sudah ${row.status}, tidak bisa ditolak` });
    }

    await safeMyWaschenQuery(
      `UPDATE tr_petty_cash
       SET status = 'Ditolak',
           approved_by_employee_id = ?,
           approved_at = NOW(),
           rejected_reason = ?,
           approval_notes = NULL,
           updated_at = NOW()
       WHERE id = ?`,
      [employeeId, rejectedReason.slice(0, 255), id]
    );

    notifyPosPettyCashUpdated({ id, outletId: row.outlet_id });
    res.json({ success: true, message: "Pengajuan petty cash ditolak" });
  } catch (err) {
    console.error("rejectPettyCash error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  }
};

/** DELETE /waschen/petty-cash/:id — hapus pengajuan (semua status; yang sudah disetujui = gajadi, saldo ikut dihitung ulang) */
export const deletePettyCash = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || req.query?.reason || "").trim();
    if (!reason) {
      return res.status(400).json({ success: false, message: "Alasan penghapusan wajib diisi" });
    }
    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_petty_cash WHERE id = ? LIMIT 1", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Pengajuan petty cash tidak ditemukan" });
    }
    const row = rows[0];

    // Penghapus = akun Alora SuperApp yang sedang login
    const userId = Number(req.session?.userId) || null;
    let userName = null;
    if (userId) {
      const [u] = await safeQuery("SELECT name FROM users WHERE id = ? LIMIT 1", [userId]);
      userName = u[0]?.name || null;
    }

    // Catat dulu (salinan lengkap baris), baru hapus. Hapus yang sudah Disetujui = saldo dihitung ulang.
    await safeMyWaschenQuery(
      `INSERT INTO tr_petty_cash_delete_log
         (petty_cash_id, outlet_id, type, is_petty_cash, category, amount, status_before,
          transaction_date, reason, deleted_by_user_id, deleted_by_name, snapshot)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [row.id, row.outlet_id, row.type, row.is_petty_cash ?? 1, row.category, row.amount, row.status,
        row.transaction_date, reason.slice(0, 500), userId, userName, JSON.stringify(row)]
    );
    await safeMyWaschenQuery("DELETE FROM tr_petty_cash WHERE id = ?", [id]);
    notifyPosPettyCashUpdated({ id: Number(id), outletId: rows[0].outlet_id });
    res.json({ success: true, message: "Pengajuan petty cash dihapus" });
  } catch (err) {
    console.error("deletePettyCash error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/petty-cash/delete-log — riwayat penghapusan (siapa, kapan, alasan) */
export const getPettyCashDeleteLog = async (req, res) => {
  try {
    const outletId = req.query.outletId ? Number(req.query.outletId) : null;
    const dateFrom = String(req.query.dateFrom || "").slice(0, 10);
    const dateTo = String(req.query.dateTo || "").slice(0, 10);
    const where = ["1=1"];
    const params = [];
    if (outletId) { where.push("l.outlet_id = ?"); params.push(outletId); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) { where.push("l.deleted_at >= ?"); params.push(`${dateFrom} 00:00:00`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(dateTo)) { where.push("l.deleted_at < DATE_ADD(?, INTERVAL 1 DAY)"); params.push(`${dateTo} 00:00:00`); }
    const [rows] = await safeMyWaschenQuery(
      `SELECT l.id, l.petty_cash_id, l.outlet_id, o.name AS outlet_name, l.type, l.is_petty_cash, l.category,
              l.amount, l.status_before, l.transaction_date, l.reason, l.deleted_by_user_id, l.deleted_by_name,
              l.deleted_at
       FROM tr_petty_cash_delete_log l
       LEFT JOIN mst_outlet o ON o.id = l.outlet_id
       WHERE ${where.join(" AND ")}
       ORDER BY l.deleted_at DESC, l.id DESC
       LIMIT 500`,
      params
    );
    res.json({
      success: true,
      data: rows.map((r) => ({
        id: r.id,
        pettyCashId: r.petty_cash_id,
        outletId: r.outlet_id,
        outletName: r.outlet_name,
        type: r.type,
        isPettyCash: parseIsPettyCash(r.is_petty_cash, 1) === 1,
        category: r.category,
        amount: num(r.amount),
        statusBefore: r.status_before,
        transactionDate: r.transaction_date,
        reason: r.reason,
        deletedByName: r.deleted_by_name,
        deletedAt: r.deleted_at,
      })),
    });
  } catch (err) {
    console.error("getPettyCashDeleteLog error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
