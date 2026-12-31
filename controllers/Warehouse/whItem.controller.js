/** WMS → Gudang Sentral → Master Item (mst_wh_item) + pasangan item outlet Waschen (mst_wh_item_link). */
import { safeQuery, mainPool } from "../../db/pool.js";
import { whSchemaReady, getWarehouseAloraId, COMPANY } from "./utils/whSchema.js";
import { getWhItems, insertWhItem } from "./utils/whSentralItems.js";
import { getWaschenItems, getItemMap } from "./utils/whItems.js";

const clean = (v, max) => String(v ?? "").replace(/<[^>]*>/g, "").trim().slice(0, max);

// ── GET /warehouse/alora/items ──────────────────────────────────────────────
export const listWhItems = async (_req, res) => {
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const [items, waschen, [stock]] = await Promise.all([
            getWhItems(null, { includeInactive: true }),
            getWaschenItems(null, { includeInactive: true }),
            safeQuery(`SELECT item_id, qty_current FROM tr_wh_stock WHERE warehouse_id = ?`, [whId]),
        ]);
        const wMap = new Map(waschen.map((w) => [Number(w.id), w]));
        const sMap = new Map(stock.map((x) => [Number(x.item_id), Number(x.qty_current)]));
        res.json({
            success: true,
            data: items.map((i) => {
                const w = i.waschen_item_id == null ? null : wMap.get(Number(i.waschen_item_id));
                return {
                    ...i, qty_current: sMap.get(Number(i.id)) || 0,
                    waschen_item_name: w?.name || null, waschen_item_unit: w?.unit || null,
                };
            }),
            waschen_items: waschen.filter((w) => Number(w.is_active) === 1).map((w) => ({ id: Number(w.id), name: w.name, unit: w.unit })),
        });
    } catch (err) {
        console.error("[warehouse.listWhItems]", err);
        res.status(500).json({ success: false, message: "Gagal memuat master item" });
    }
};

/** POST /warehouse/alora/items · PUT /warehouse/alora/items/:id  { name, unit, description, is_active, waschen_item_id } */
export const saveWhItem = async (req, res) => {
    const id = Number(req.params.id) || null;
    const name = clean(req.body?.name, 150);
    const unit = clean(req.body?.unit, 30);
    const description = clean(req.body?.description, 255) || null;
    const isActive = req.body?.is_active === undefined || Number(req.body.is_active) === 1 ? 1 : 0;
    const linkId = Number(req.body?.waschen_item_id) || null;
    const fail = (code, message) => res.status(code).json({ success: false, message });
    if (!name) return fail(400, "Nama item wajib diisi");
    if (!unit) return fail(400, "Satuan wajib diisi");

    const conn = await mainPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        if (linkId && !(await getItemMap(COMPANY.WASCHEN, [linkId])).has(linkId)) return fail(404, "Item outlet tidak ditemukan");
        const [dup] = await conn.query(
            `SELECT 1 FROM mst_wh_item WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`, [name, id || 0]
        );
        if (dup.length) return fail(409, `Item "${name}" sudah ada`);
        if (linkId) {
            const [used] = await conn.query(
                `SELECT i.name FROM mst_wh_item_link l JOIN mst_wh_item i ON i.id = l.wh_item_id
                 WHERE l.company_id = ? AND l.item_id = ? AND l.wh_item_id <> ? LIMIT 1`,
                [COMPANY.WASCHEN, linkId, id || 0]
            );
            if (used.length) return fail(409, `Item outlet itu sudah dihubungkan ke "${used[0].name}"`);
        }

        await conn.beginTransaction();
        let itemId = id;
        if (id) {
            const [[cur]] = await conn.query(`SELECT id, is_active FROM mst_wh_item WHERE id = ? FOR UPDATE`, [id]);
            if (!cur) { await conn.rollback(); return fail(404, "Item tidak ditemukan"); }
            if (!isActive && Number(cur.is_active) === 1) {
                const [[st]] = await conn.query(
                    `SELECT COALESCE(SUM(qty_current), 0) AS q FROM tr_wh_stock WHERE warehouse_id = ? AND item_id = ?`, [whId, id]
                );
                if (Number(st.q) !== 0) { await conn.rollback(); return fail(400, "Stok item ini masih ada. Kosongkan stoknya dulu sebelum dinonaktifkan"); }
            }
            await conn.query(
                `UPDATE mst_wh_item SET name = ?, unit = ?, description = ?, is_active = ? WHERE id = ?`,
                [name, unit, description, isActive, id]
            );
        } else {
            itemId = await insertWhItem(conn, { name, unit, description });
            await conn.query(`INSERT IGNORE INTO tr_wh_stock (warehouse_id, item_id, qty_current) VALUES (?, ?, 0)`, [whId, itemId]);
        }
        await conn.query(`DELETE FROM mst_wh_item_link WHERE wh_item_id = ? AND company_id = ?`, [itemId, COMPANY.WASCHEN]);
        if (linkId) {
            await conn.query(
                `INSERT INTO mst_wh_item_link (wh_item_id, company_id, item_id) VALUES (?, ?, ?)`, [itemId, COMPANY.WASCHEN, linkId]
            );
        }
        await conn.commit();
        res.status(id ? 200 : 201).json({ success: true, message: id ? "Item diperbarui" : "Item ditambahkan", data: { id: itemId } });
    } catch (err) {
        await conn.rollback().catch(() => {});
        if (err?.code === "ER_DUP_ENTRY") return fail(409, "Item sudah ada atau sudah dihubungkan");
        console.error("[warehouse.saveWhItem]", err);
        fail(500, "Gagal menyimpan item");
    } finally {
        conn.release();
    }
};
