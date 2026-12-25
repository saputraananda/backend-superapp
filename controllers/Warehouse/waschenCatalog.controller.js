/**
 * WMS → Waschen Laundry → Master Item (katalog sederhana).
 * Katalog global mst_inventory_item + pemasangan per outlet (tr_inventory_stock: aktif & min stock).
 * Pasang / lepas / ubah min TIDAK pernah mengubah qty_current — angka stok hanya lewat Set / SO / barang masuk.
 */
import { safeMyWaschenQuery, myWaschenPool } from "../../db/pool.js";

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
};

/** GET /warehouse/waschen/catalog — semua item + outlet yang memakainya */
export const listCatalog = async (req, res) => {
  try {
    const [items] = await safeMyWaschenQuery(
      `SELECT i.id, i.code, i.name, i.unit_id, i.description, i.owner_role, i.is_active,
              u.symbol AS unit, u.name AS unit_name
       FROM mst_inventory_item i
       LEFT JOIN mst_unit u ON u.id = i.unit_id
       ORDER BY i.is_active DESC, i.name ASC`
    );
    const [stocks] = await safeMyWaschenQuery(
      `SELECT s.item_id, s.outlet_id, s.min_stock, s.is_active
       FROM tr_inventory_stock s
       JOIN mst_outlet o ON o.id = s.outlet_id AND o.is_active = 1`
    );
    const byItem = new Map();
    for (const s of stocks) {
      if (!byItem.has(s.item_id)) byItem.set(s.item_id, []);
      byItem.get(s.item_id).push({ outlet_id: s.outlet_id, min_stock: Number(s.min_stock) || 0, active: Number(s.is_active) === 1 });
    }
    res.json({
      success: true,
      data: items.map((i) => ({ ...i, is_active: Number(i.is_active), outlets: byItem.get(i.id) || [] })),
    });
  } catch (err) {
    console.error("listCatalog error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PUT /warehouse/waschen/catalog/:itemId/outlets
 * body { outlets: [{ outlet_id, active, min_stock }] } — hanya outlet yang dikirim yang diubah.
 */
export const saveCatalogOutlets = async (req, res) => {
  const itemId = Number(req.params.itemId);
  const list = Array.isArray(req.body?.outlets) ? req.body.outlets : [];
  if (!itemId || !list.length) {
    return res.status(400).json({ success: false, message: "Item dan daftar outlet wajib" });
  }
  const conn = await myWaschenPool.getConnection();
  try {
    const [item] = await conn.query("SELECT id, is_active FROM mst_inventory_item WHERE id = ?", [itemId]);
    if (!item.length) return res.status(404).json({ success: false, message: "Item tidak ditemukan" });
    await conn.beginTransaction();
    for (const o of list) {
      const outletId = Number(o.outlet_id);
      if (!outletId) continue;
      const active = o.active ? 1 : 0;
      const minStock = num(o.min_stock);
      const [exist] = await conn.query(
        "SELECT id FROM tr_inventory_stock WHERE outlet_id = ? AND item_id = ? FOR UPDATE",
        [outletId, itemId]
      );
      if (exist.length) {
        await conn.query(
          "UPDATE tr_inventory_stock SET is_active = ?, min_stock = ?, updated_at = NOW() WHERE id = ?",
          [active, minStock, exist[0].id]
        );
      } else if (active) {
        await conn.query(
          `INSERT INTO tr_inventory_stock (outlet_id, item_id, qty_opening, qty_current, min_stock, par_stock, is_active)
           VALUES (?, ?, 0, 0, ?, 0, 1)`,
          [outletId, itemId, minStock]
        );
      }
    }
    await conn.commit();
    res.json({ success: true, message: "Outlet & min stock disimpan" });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("saveCatalogOutlets error:", err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
};
