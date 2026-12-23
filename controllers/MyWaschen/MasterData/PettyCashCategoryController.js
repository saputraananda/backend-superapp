import { safeMyWaschenQuery, myWaschenPool } from "../../../db/pool.js";
import { whSchemaReady, COMPANY } from "../../Warehouse/utils/whSchema.js";
import { getWaschenItems, getItemMap } from "../../Warehouse/utils/whItems.js";

const SORT_COLUMNS = ["id", "code", "name", "label", "flow_type", "created_at"];
const FLOW_TYPES = ["Masuk", "Keluar", "Both"];

export const getPettyCashCategories = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const isActive = req.query.isActive;
    const flowType = req.query.flowType;
    const sortBy = SORT_COLUMNS.includes(req.query.sortBy) ? req.query.sortBy : "name";
    const sortDir = String(req.query.sortDir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";

    const where = [];
    const params = [];

    if (search) {
      where.push("(code LIKE ? OR name LIKE ? OR label LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    if (isActive !== undefined && isActive !== "") {
      where.push("is_active = ?");
      params.push(Number(isActive));
    }

    if (flowType && FLOW_TYPES.includes(flowType)) {
      where.push("flow_type = ?");
      params.push(flowType);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    await whSchemaReady;
    const [rows] = await safeMyWaschenQuery(
      `SELECT c.*,
              (SELECT COUNT(*) FROM mst_petty_cash_category_item ci
               WHERE ci.category_id = c.id AND ci.is_active = 1) AS item_count
       FROM mst_petty_cash_category c ${whereSql} ORDER BY ${sortBy} ${sortDir}, id ASC`,
      params
    );

    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("getPettyCashCategories error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getPettyCashCategoryById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery("SELECT * FROM mst_petty_cash_category WHERE id = ?", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Kategori petty cash tidak ditemukan" });
    }
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error("getPettyCashCategoryById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createPettyCashCategory = async (req, res) => {
  try {
    const { code, name, label, flow_type, is_active } = req.body;

    if (!code?.trim() || !name?.trim() || !label?.trim()) {
      return res.status(400).json({ success: false, message: "Kode, Nama, dan Label wajib diisi" });
    }

    const formattedCode = code.trim().toUpperCase().replace(/\s+/g, "_");
    const flowType = FLOW_TYPES.includes(flow_type) ? flow_type : "Keluar";

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_petty_cash_category WHERE code = ?", [formattedCode]);
    if (exist.length) {
      return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
    }

    const [result] = await safeMyWaschenQuery(
      `INSERT INTO mst_petty_cash_category (code, name, label, flow_type, is_active)
       VALUES (?, ?, ?, ?, ?)`,
      [
        formattedCode,
        name.trim(),
        label.trim(),
        flowType,
        is_active !== undefined ? Number(is_active) : 1,
      ]
    );

    res.status(201).json({ success: true, message: "Kategori petty cash berhasil ditambahkan", id: result.insertId });
  } catch (err) {
    console.error("createPettyCashCategory error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updatePettyCashCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const { code, name, label, flow_type, is_active } = req.body;

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_petty_cash_category WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Kategori petty cash tidak ditemukan" });
    }

    if (!name?.trim() || !label?.trim()) {
      return res.status(400).json({ success: false, message: "Nama dan Label wajib diisi" });
    }

    const formattedCode = code?.trim() ? code.trim().toUpperCase().replace(/\s+/g, "_") : null;
    if (formattedCode) {
      const [dup] = await safeMyWaschenQuery(
        "SELECT id FROM mst_petty_cash_category WHERE code = ? AND id != ?",
        [formattedCode, id]
      );
      if (dup.length) {
        return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
      }
    }

    const flowType = FLOW_TYPES.includes(flow_type) ? flow_type : "Keluar";

    await safeMyWaschenQuery(
      `UPDATE mst_petty_cash_category
       SET code = COALESCE(?, code),
           name = ?,
           label = ?,
           flow_type = ?,
           is_active = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        formattedCode,
        name.trim(),
        label.trim(),
        flowType,
        is_active !== undefined ? Number(is_active) : 1,
        id,
      ]
    );

    res.json({ success: true, message: "Kategori petty cash berhasil diperbarui" });
  } catch (err) {
    console.error("updatePettyCashCategory error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deletePettyCashCategory = async (req, res) => {
  try {
    const { id } = req.params;
    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_petty_cash_category WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Kategori petty cash tidak ditemukan" });
    }

    await safeMyWaschenQuery("DELETE FROM mst_petty_cash_category WHERE id = ?", [id]);
    await safeMyWaschenQuery("DELETE FROM mst_petty_cash_category_item WHERE category_id = ?", [id]);
    res.json({ success: true, message: "Kategori petty cash berhasil dihapus" });
  } catch (err) {
    console.error("deletePettyCashCategory error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// ── ITEM TURUNAN (WMS) ──────────────────────────────────────────────────────
// Kategori petty cash bisa punya banyak item inventory. Kasir POS yang memilih kategori
// ber-turunan wajib memilih item; setelah disetujui, barang masuk "Barang Masuk" outlet.

// GET /waschen/petty-cash-categories/inventory-items
export const getPettyCashInventoryItems = async (req, res) => {
  try {
    await whSchemaReady;
    const items = await getWaschenItems();
    const [links] = await safeMyWaschenQuery(
      `SELECT ci.item_id, c.name
       FROM mst_petty_cash_category_item ci
       JOIN mst_petty_cash_category c ON c.id = ci.category_id
       WHERE ci.is_active = 1`
    );
    const usedBy = new Map();
    for (const l of links) {
      const k = Number(l.item_id);
      usedBy.set(k, [...(usedBy.get(k) || []), l.name]);
    }
    res.json({ success: true, data: items.map((i) => ({ ...i, categories: usedBy.get(Number(i.id)) || [] })) });
  } catch (err) {
    console.error("getPettyCashInventoryItems error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// GET /waschen/petty-cash-categories/:id/items
export const getPettyCashCategoryItems = async (req, res) => {
  try {
    await whSchemaReady;
    const [rows] = await safeMyWaschenQuery(
      `SELECT item_id FROM mst_petty_cash_category_item WHERE category_id = ? AND is_active = 1`,
      [req.params.id]
    );
    const map = await getItemMap(COMPANY.WASCHEN, rows.map((r) => Number(r.item_id)));
    const data = rows
      .map((r) => {
        const it = map.get(Number(r.item_id));
        return { item_id: Number(r.item_id), code: it?.code || null, name: it?.name || `Item #${r.item_id}`, unit: it?.unit || null };
      })
      .sort((a, b) => String(a.name).localeCompare(String(b.name), "id"));
    res.json({ success: true, data });
  } catch (err) {
    console.error("getPettyCashCategoryItems error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

// PUT /waschen/petty-cash-categories/:id/items   body: { item_ids: [] }
export const savePettyCashCategoryItems = async (req, res) => {
  const conn = await myWaschenPool.getConnection();
  try {
    await whSchemaReady;
    const id = Number(req.params.id);
    const [cat] = await conn.query("SELECT id, flow_type FROM mst_petty_cash_category WHERE id = ?", [id]);
    if (!cat.length) return res.status(404).json({ success: false, message: "Kategori petty cash tidak ditemukan" });

    const raw = Array.isArray(req.body?.item_ids) ? req.body.item_ids : [];
    const itemIds = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    if (itemIds.length && cat[0].flow_type === "Masuk") {
      return res.status(400).json({ success: false, message: "Kategori Uang Masuk tidak bisa punya item turunan" });
    }
    const valid = await getItemMap(COMPANY.WASCHEN, itemIds);
    const missing = itemIds.filter((i) => !valid.has(i));
    if (missing.length) return res.status(400).json({ success: false, message: `Item tidak ditemukan: ${missing.join(", ")}` });

    await conn.beginTransaction();
    await conn.query(
      `UPDATE mst_petty_cash_category_item SET is_active = 0
       WHERE category_id = ?${itemIds.length ? " AND item_id NOT IN (?)" : ""}`,
      itemIds.length ? [id, itemIds] : [id]
    );
    if (itemIds.length) {
      await conn.query(
        `INSERT INTO mst_petty_cash_category_item (category_id, item_id, is_active)
         VALUES ? ON DUPLICATE KEY UPDATE is_active = 1`,
        [itemIds.map((iid) => [id, iid, 1])]
      );
    }
    await conn.commit();
    res.json({ success: true, message: `${itemIds.length} item turunan disimpan`, count: itemIds.length });
  } catch (err) {
    await conn.rollback().catch(() => {});
    console.error("savePettyCashCategoryItems error:", err);
    res.status(500).json({ success: false, message: err.message });
  } finally {
    conn.release();
  }
};
