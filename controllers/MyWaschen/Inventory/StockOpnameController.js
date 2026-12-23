import { safeMyWaschenQuery, safeQuery, myWaschenPool } from "../../../db/pool.js";
import { setOutletStock } from "../../Warehouse/utils/outletStock.js";
import { notifyStockChanged } from "../../Warehouse/utils/notifyStock.js";
import { todayWIB } from "../../../utils/timeWIB.js";

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

async function assertEmployee(employeeId) {
  const id = Number(employeeId);
  if (!Number.isFinite(id) || id <= 0) return null;
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee
     WHERE employee_id = ? AND is_deleted = 0 LIMIT 1`,
    [id]
  );
  return rows[0] || null;
}

/**
 * Model stok WMS (Tahap 5): tidak ada lagi stok awal periode / pemakaian harian.
 * Semua angka yang diisi di halaman ini dicatat sebagai SO Management (set stok terkini).
 */
async function soManagement({ outletId, itemId, qty, employeeId, notes }) {
  const conn = await myWaschenPool.getConnection();
  try {
    await conn.beginTransaction();
    const r = await setOutletStock(conn, { outletId, itemId, qty, employeeId, source: "management", notes });
    await conn.commit();
    notifyStockChanged([outletId], "stock");
    return r;
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  } finally {
    conn.release();
  }
}

const employeeOf = (req) =>
  req.body?.employeeId ? Number(req.body.employeeId) : req.session?.employeeId ? Number(req.session.employeeId) : null;

/** PUT /waschen/inventory/stock/:id/opening — sekarang = SO Management (set stok terkini) */
export const setOpeningStock = async (req, res) => {
  try {
    const qty = num(req.body?.qty_opening, NaN);
    const employeeId = employeeOf(req);
    if (!Number.isFinite(qty) || qty < 0) {
      return res.status(400).json({ success: false, message: "Stok wajib angka ≥ 0" });
    }
    if (!employeeId || !(await assertEmployee(employeeId))) {
      return res.status(400).json({ success: false, message: "Petugas wajib dipilih" });
    }
    const [rows] = await safeMyWaschenQuery("SELECT * FROM tr_inventory_stock WHERE id = ?", [req.params.id]);
    if (!rows.length) return res.status(404).json({ success: false, message: "Stok outlet tidak ditemukan" });
    if (req.body?.min_stock !== undefined) {
      await safeMyWaschenQuery("UPDATE tr_inventory_stock SET min_stock = ? WHERE id = ?", [num(req.body.min_stock), req.params.id]);
    }
    const r = await soManagement({
      outletId: rows[0].outlet_id, itemId: rows[0].item_id, qty, employeeId, notes: "SO Management (Master Item)",
    });
    res.json({ success: true, message: "SO Management disimpan", data: { qty_current: r.qtyAfter } });
  } catch (err) {
    console.error("setOpeningStock error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/inventory/opname/daily?outletId=&usageDate= */
export const getDailyOpname = async (req, res) => {
  try {
    const outletId = Number(req.query.outletId);
    const usageDate = String(req.query.usageDate || todayWIB()).slice(0, 10);

    if (!outletId) {
      return res.status(400).json({ success: false, message: "outletId wajib" });
    }

    const [rows] = await safeMyWaschenQuery(
      `SELECT o.*, i.code AS item_code, i.name AS item_name, u.symbol AS item_unit
       FROM tr_stock_opname o
       JOIN mst_inventory_item i ON i.id = o.item_id
       LEFT JOIN mst_unit u ON u.id = i.unit_id
       WHERE o.outlet_id = ? AND o.usage_date = ?
       ORDER BY i.name ASC`,
      [outletId, usageDate]
    );

    res.json({ success: true, data: rows, usageDate });
  } catch (err) {
    console.error("getDailyOpname error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** POST /waschen/inventory/opname/daily — pemakaian harian sudah tidak dipakai (model Set) */
export const postDailyOpname = async (_req, res) =>
  res.status(410).json({ success: false, message: "Input pemakaian sudah tidak dipakai. Gunakan SO Management di Warehouse Management System." });

/** POST /waschen/inventory/opname/item — hanya mode 'set' (dicatat sebagai SO Management) */
export const postItemMove = async (req, res) => {
  try {
    const outletId = Number(req.body?.outletId);
    const itemId = Number(req.body?.itemId);
    const qty = num(req.body?.qty, NaN);
    const employeeId = employeeOf(req);
    if (req.body?.mode !== "set") {
      return res.status(410).json({ success: false, message: "Input pemakaian sudah tidak dipakai. Gunakan Set sisa stok." });
    }
    if (!outletId || !itemId) return res.status(400).json({ success: false, message: "Item dan outlet wajib" });
    if (!Number.isFinite(qty) || qty < 0) return res.status(400).json({ success: false, message: "Sisa stok tidak valid" });
    if (!employeeId || !(await assertEmployee(employeeId))) {
      return res.status(400).json({ success: false, message: "Petugas wajib dipilih" });
    }
    const r = await soManagement({ outletId, itemId, qty, employeeId, notes: "SO Management" });
    return res.json({ success: true, message: "Sisa stok diset", data: { qty_today: 0, qty_current: r.qtyAfter } });
  } catch (err) {
    console.error("postItemMove error:", err);
    return res.status(500).json({ success: false, message: "Gagal menyimpan stok" });
  }
};
