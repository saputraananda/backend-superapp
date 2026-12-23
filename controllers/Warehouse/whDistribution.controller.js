// ════════════════════════════════════════════════════════════════════════════
// DISTRIBUSI Warehouse Alora → outlet Waschen (Tahap 3, agent/WarehouseWaschen.md)
//   Header : my_waschen.tr_wh_transfer
//   Baris  : my_waschen.tr_outlet_incoming (source = 'transfer'), status Dikirim
//   Stok WH belum berkurang saat Dikirim (hanya terkunci sebagai "Dalam Pengiriman");
//   berkurang saat outlet Approve di POS /inventory (lihat my-waschen-new warehouseIncoming).
// ════════════════════════════════════════════════════════════════════════════

import { safeQuery, safeMyWaschenQuery, myWaschenPool } from "../../db/pool.js";
import { nowWIB } from "../../utils/timeWIB.js";
import { whSchemaReady, getWarehouseAloraId, COMPANY } from "./utils/whSchema.js";
import { getItemMap } from "./utils/whItems.js";
import { notifyStockChanged } from "./utils/notifyStock.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const employeeIdOf = (req) => req.session?.employeeId ?? req.session?.employee_id ?? null;
const clean = (v, max = 500) => {
    const s = String(v ?? "").replace(/<[^>]*>/g, "").trim();
    return s ? s.slice(0, max) : null;
};
const STATUSES = ["Dikirim", "Diterima", "Ditolak", "Dibatalkan"];

async function employeeNames(ids) {
    const uniq = [...new Set((ids || []).filter(Boolean).map(Number))];
    if (!uniq.length) return new Map();
    const [rows] = await safeQuery(`SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (?)`, [uniq]);
    return new Map(rows.map((r) => [Number(r.employee_id), r.full_name]));
}

// ── GET /warehouse/alora/outlets — outlet tujuan distribusi ────────────────
export const listOutlets = async (_req, res) => {
    try {
        const [rows] = await safeMyWaschenQuery(
            `SELECT id, name, full_name, is_drop_point, is_event
             FROM mst_outlet WHERE is_active = 1
             ORDER BY is_event, is_drop_point, name`
        );
        res.json({ success: true, data: rows });
    } catch (err) {
        console.error("[warehouse.listOutlets]", err);
        res.status(500).json({ success: false, message: "Gagal memuat outlet" });
    }
};

// ── GET /warehouse/alora/distributions ─────────────────────────────────────
export const listDistributions = async (req, res) => {
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const status = STATUSES.includes(req.query.status) ? req.query.status : null;
        const outletId = Number(req.query.outlet_id) || null;
        const search = String(req.query.search || "").trim().toLowerCase();
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));

        const where = ["oi.source = 'transfer'", "oi.warehouse_id = ?"];
        const params = [whId];
        if (status) { where.push("oi.status = ?"); params.push(status); }
        if (outletId) { where.push("oi.outlet_id = ?"); params.push(outletId); }
        if (search) {
            where.push("(LOWER(t.transfer_no) LIKE ? OR LOWER(i.name) LIKE ? OR LOWER(o.full_name) LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        const fromSql = `
            FROM tr_outlet_incoming oi
            JOIN tr_wh_transfer t ON t.id = oi.source_id
            JOIN mst_inventory_item i ON i.id = oi.item_id
            LEFT JOIN mst_unit u ON u.id = i.unit_id
            LEFT JOIN mst_outlet o ON o.id = oi.outlet_id
            WHERE ${where.join(" AND ")}`;

        const [[cnt]] = await safeMyWaschenQuery(`SELECT COUNT(*) AS total ${fromSql}`, params);
        const [rows] = await safeMyWaschenQuery(
            `SELECT oi.id, oi.outlet_id, oi.item_id, oi.qty_expected, oi.qty_received, oi.unit_price,
                    oi.status, oi.received_by, oi.received_at, oi.photo_url, oi.notes,
                    oi.cancelled_by, oi.cancelled_at, oi.cancel_reason,
                    t.id AS transfer_id, t.transfer_no, t.notes AS transfer_notes, t.created_by, t.created_at,
                    i.name AS item_name, COALESCE(u.symbol, u.name) AS unit,
                    COALESCE(NULLIF(o.name, ''), o.full_name) AS outlet_name
             ${fromSql}
             ORDER BY (oi.status = 'Dikirim') DESC, t.created_at DESC, t.id DESC, o.full_name, i.name
             LIMIT ? OFFSET ?`,
            [...params, limit, (page - 1) * limit]
        );
        const names = await employeeNames(rows.flatMap((r) => [r.created_by, r.received_by, r.cancelled_by]));
        const [counts] = await safeMyWaschenQuery(
            `SELECT status, COUNT(*) AS n FROM tr_outlet_incoming
             WHERE source = 'transfer' AND warehouse_id = ? GROUP BY status`, [whId]
        );
        res.json({
            success: true,
            total: Number(cnt.total) || 0,
            counts: Object.fromEntries(counts.map((c) => [c.status, Number(c.n)])),
            data: rows.map((r) => ({
                ...r,
                qty_expected: r2(r.qty_expected),
                qty_received: r.qty_received == null ? null : r2(r.qty_received),
                created_by_name: names.get(Number(r.created_by)) || null,
                received_by_name: names.get(Number(r.received_by)) || null,
                cancelled_by_name: names.get(Number(r.cancelled_by)) || null,
            })),
        });
    } catch (err) {
        console.error("[warehouse.listDistributions]", err);
        res.status(500).json({ success: false, message: "Gagal memuat distribusi" });
    }
};

/**
 * POST /warehouse/alora/distributions
 * body: { notes, lines: [{ item_id, outlet_id, qty }] }
 * Total per item tidak boleh melebihi stok Tersedia (stok − dalam pengiriman).
 */
export const createDistribution = async (req, res) => {
    const employeeId = employeeIdOf(req);
    const notes = clean(req.body?.notes);
    const rawLines = Array.isArray(req.body?.lines) ? req.body.lines : [];

    // Gabung baris dobel (item+outlet sama)
    const merged = new Map();
    for (const l of rawLines) {
        const itemId = Number(l?.item_id);
        const outletId = Number(l?.outlet_id);
        const qty = r2(String(l?.qty ?? "").replace(",", "."));
        if (!itemId || !outletId) return res.status(400).json({ success: false, message: "Item dan outlet wajib dipilih" });
        if (!(qty > 0)) continue;
        const key = `${itemId}:${outletId}`;
        merged.set(key, { itemId, outletId, qty: r2((merged.get(key)?.qty || 0) + qty) });
    }
    const lines = [...merged.values()];
    if (!lines.length) return res.status(400).json({ success: false, message: "Isi qty minimal 1 outlet" });

    const conn = await myWaschenPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const itemIds = [...new Set(lines.map((l) => l.itemId))];
        const outletIds = [...new Set(lines.map((l) => l.outletId))];
        const items = await getItemMap(COMPANY.WASCHEN, itemIds);
        const missing = itemIds.find((id) => !items.has(id));
        if (missing) return res.status(404).json({ success: false, message: `Item #${missing} tidak ditemukan` });
        const [outlets] = await safeMyWaschenQuery(
            `SELECT id, full_name FROM mst_outlet WHERE id IN (?) AND is_active = 1`, [outletIds]
        );
        if (outlets.length !== outletIds.length) {
            return res.status(400).json({ success: false, message: "Ada outlet yang tidak aktif / tidak ditemukan" });
        }

        await conn.beginTransaction();
        // Kunci baris stok gudang agar dua distribusi bersamaan tidak melebihi stok
        const [stocks] = await conn.query(
            `SELECT item_id, qty_current FROM tr_wh_stock WHERE warehouse_id = ? AND item_id IN (?) FOR UPDATE`,
            [whId, itemIds]
        );
        const [transit] = await conn.query(
            `SELECT item_id, SUM(qty_expected) AS qty FROM tr_outlet_incoming
             WHERE source = 'transfer' AND warehouse_id = ? AND status = 'Dikirim' AND item_id IN (?)
             GROUP BY item_id`,
            [whId, itemIds]
        );
        const stockMap = new Map(stocks.map((s) => [Number(s.item_id), r2(s.qty_current)]));
        const transitMap = new Map(transit.map((t) => [Number(t.item_id), r2(t.qty)]));
        for (const itemId of itemIds) {
            const need = r2(lines.filter((l) => l.itemId === itemId).reduce((a, l) => a + l.qty, 0));
            const available = r2((stockMap.get(itemId) || 0) - (transitMap.get(itemId) || 0));
            if (need > available) {
                await conn.rollback();
                const it = items.get(itemId);
                return res.status(400).json({
                    success: false,
                    message: `${it.name}: tersedia ${available} ${it.unit || ""}, diminta ${need}`.trim(),
                });
            }
        }

        // Harga = harga masuk terakhir per item (untuk nilai barang di outlet)
        const [prices] = await conn.query(
            `SELECT l.item_id, l.unit_price FROM tr_wh_log l
             JOIN (SELECT item_id, MAX(id) AS id FROM tr_wh_log
                   WHERE warehouse_id = ? AND movement = 'IN' AND unit_price IS NOT NULL AND item_id IN (?)
                   GROUP BY item_id) x ON x.id = l.id`,
            [whId, itemIds]
        );
        const priceMap = new Map(prices.map((p) => [Number(p.item_id), p.unit_price]));

        const at = nowWIB();
        const tmpNo = `TMP-${Date.now()}-${Math.round(Math.random() * 1e6)}`;
        const [hdr] = await conn.query(
            `INSERT INTO tr_wh_transfer (transfer_no, warehouse_id, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?)`,
            [tmpNo, whId, notes, employeeId, at]
        );
        const transferNo = `DW-${at.slice(2, 10).replace(/-/g, "")}-${String(hdr.insertId).padStart(4, "0")}`;
        await conn.query(`UPDATE tr_wh_transfer SET transfer_no = ? WHERE id = ?`, [transferNo, hdr.insertId]);

        for (const l of lines) {
            await conn.query(
                `INSERT INTO tr_outlet_incoming
                    (outlet_id, item_id, source, source_id, warehouse_id, qty_expected, unit_price, status, created_at)
                 VALUES (?, ?, 'transfer', ?, ?, ?, ?, 'Dikirim', ?)`,
                [l.outletId, l.itemId, hdr.insertId, whId, l.qty, priceMap.get(l.itemId) ?? null, at]
            );
        }
        await conn.commit();
        notifyStockChanged(outletIds, "incoming");
        res.status(201).json({
            success: true,
            message: `Distribusi ${transferNo} dibuat — ${lines.length} kiriman menunggu diterima outlet`,
            data: { id: hdr.insertId, transfer_no: transferNo },
        });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error("[warehouse.createDistribution]", err);
        res.status(500).json({ success: false, message: "Gagal membuat distribusi" });
    } finally {
        conn.release();
    }
};

// ── POST /warehouse/alora/distributions/:id/cancel — hanya selama Dikirim ───
export const cancelDistribution = async (req, res) => {
    const id = Number(req.params.id);
    const reason = clean(req.body?.reason, 255);
    if (!reason) return res.status(400).json({ success: false, message: "Alasan pembatalan wajib diisi" });
    try {
        await whSchemaReady;
        const [r] = await safeMyWaschenQuery(
            `UPDATE tr_outlet_incoming
             SET status = 'Dibatalkan', cancelled_by = ?, cancelled_at = ?, cancel_reason = ?
             WHERE id = ? AND source = 'transfer' AND status = 'Dikirim'`,
            [employeeIdOf(req), nowWIB(), reason, id]
        );
        if (!r.affectedRows) {
            return res.status(409).json({ success: false, message: "Kiriman sudah diproses outlet / tidak ditemukan" });
        }
        const [[row]] = await safeMyWaschenQuery(`SELECT outlet_id FROM tr_outlet_incoming WHERE id = ?`, [id]);
        notifyStockChanged([row?.outlet_id], "incoming");
        res.json({ success: true, message: "Kiriman dibatalkan — stok kembali tersedia di Warehouse" });
    } catch (err) {
        console.error("[warehouse.cancelDistribution]", err);
        res.status(500).json({ success: false, message: "Gagal membatalkan kiriman" });
    }
};
