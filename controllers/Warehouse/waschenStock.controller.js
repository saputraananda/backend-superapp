// ════════════════════════════════════════════════════════════════════════════
// WASCHEN LAUNDRY — stok outlet model WMS (Tahap 5, agent/WarehouseWaschen.md)
//   Stok terkini   : my_waschen.tr_inventory_stock.qty_current
//   Set / SO       : my_waschen.tr_stock_count (location outlet; source outlet | management | migrasi)
//   Stock In       : tr_outlet_incoming Diterima (distribusi + petty cash) + koreksi manual (tr_inventory_log)
// ════════════════════════════════════════════════════════════════════════════

import { mainTable } from "../../utils/outletSource.js";
import { safeQuery, safeMyWaschenQuery, myWaschenPool } from "../../db/pool.js";
import { whSchemaReady } from "./utils/whSchema.js";
import { todayWIB } from "../../utils/timeWIB.js";
import { setOutletStock } from "./utils/outletStock.js";
import { notifyStockChanged } from "./utils/notifyStock.js";
import { buildPeriodReport, currentPeriod, isValidPeriod, periodBounds } from "./utils/stockReport.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const employeeIdOf = (req) => req.session?.employeeId ?? req.session?.employee_id ?? null;
const clean = (v, max = 500) => {
    const s = String(v ?? "").replace(/<[^>]*>/g, "").trim();
    return s ? s.slice(0, max) : null;
};
const FMT = "%Y-%m-%d %H:%i:%s";

async function employeeNames(ids) {
    const uniq = [...new Set((ids || []).filter(Boolean).map(Number))];
    if (!uniq.length) return new Map();
    const [rows] = await safeQuery(`SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (?)`, [uniq]);
    return new Map(rows.map((r) => [Number(r.employee_id), r.full_name]));
}

async function outletOr404(res, outletId) {
    if (!outletId) {
        res.status(400).json({ success: false, message: "Pilih outlet" });
        return null;
    }
    const [[o]] = await safeMyWaschenQuery(`SELECT id, name, full_name FROM mst_outlet WHERE id = ? LIMIT 1`, [outletId]);
    if (!o) res.status(404).json({ success: false, message: "Outlet tidak ditemukan" });
    return o || null;
}

// ── GET /warehouse/waschen/stock?outlet_id= ─────────────────────────────────
export const listOutletStock = async (req, res) => {
    try {
        await whSchemaReady;
        const outletId = Number(req.query.outlet_id);
        const outlet = await outletOr404(res, outletId);
        if (!outlet) return;
        const [rows] = await safeMyWaschenQuery(
            `SELECT s.id AS stock_id, s.item_id, s.qty_current, s.min_stock,
                    DATE_FORMAT(s.updated_at, '${FMT}') AS updated_at,
                    i.code AS item_code, i.name AS item_name, i.owner_role, u.symbol AS unit
             FROM tr_inventory_stock s
             JOIN mst_inventory_item i ON i.id = s.item_id AND i.is_active = 1
             LEFT JOIN mst_unit u ON u.id = i.unit_id
             WHERE s.outlet_id = ? AND s.is_active = 1
             ORDER BY i.name ASC`,
            [outletId]
        );
        // Hitung terakhir per item & sumber (Set outlet / SO Management)
        const [counts] = await safeMyWaschenQuery(
            `SELECT c.item_id, c.source, c.qty_counted, c.employee_id, DATE_FORMAT(c.counted_at, '${FMT}') AS at
             FROM tr_stock_count c
             JOIN (SELECT item_id, IF(source = 'management', 'management', 'outlet') AS grp, MAX(id) AS id
                   FROM tr_stock_count WHERE location_type = 'outlet' AND location_id = ?
                   GROUP BY item_id, grp) x ON x.id = c.id`,
            [outletId]
        );
        const [transit] = await safeMyWaschenQuery(
            `SELECT item_id, SUM(qty_expected) AS qty FROM tr_outlet_incoming
             WHERE outlet_id = ? AND status = 'Dikirim' GROUP BY item_id`,
            [outletId]
        );
        const names = await employeeNames(counts.map((c) => c.employee_id));
        const lastMap = new Map();
        for (const c of counts) {
            const k = `${c.item_id}:${c.source === "management" ? "management" : "outlet"}`;
            lastMap.set(k, { qty: r2(c.qty_counted), at: c.at, by: names.get(Number(c.employee_id)) || null, source: c.source });
        }
        const transitMap = new Map(transit.map((t) => [Number(t.item_id), r2(t.qty)]));
        const data = rows.map((r) => ({
            ...r,
            qty_current: r2(r.qty_current),
            min_stock: r2(r.min_stock),
            is_low: r2(r.min_stock) > 0 && r2(r.qty_current) < r2(r.min_stock),
            in_transit: transitMap.get(Number(r.item_id)) || 0,
            last_outlet: lastMap.get(`${r.item_id}:outlet`) || null,
            last_management: lastMap.get(`${r.item_id}:management`) || null,
        }));
        res.json({
            success: true,
            outlet: { id: outlet.id, name: outlet.name || outlet.full_name },
            data,
            summary: {
                items: data.length,
                low: data.filter((r) => r.is_low).length,
                in_transit: data.filter((r) => r.in_transit > 0).length,
            },
        });
    } catch (err) {
        console.error("[waschen.listOutletStock]", err);
        res.status(500).json({ success: false, message: "Gagal memuat stok outlet" });
    }
};

// ── POST /warehouse/waschen/stock-count  (multipart: outlet_id, lines JSON [{item_id, qty}], notes, photo?) ──
export const createManagementCount = async (req, res) => {
    const outletId = Number(req.body?.outlet_id);
    const employeeId = employeeIdOf(req);
    const notes = clean(req.body?.notes);
    let lines = [];
    try { lines = JSON.parse(req.body?.lines || "[]"); } catch { lines = []; }
    const seen = new Set();
    lines = (Array.isArray(lines) ? lines : [])
        .map((l) => ({ itemId: Number(l.item_id), qty: Number(l.qty) }))
        .filter((l) => l.itemId && Number.isFinite(l.qty) && l.qty >= 0 && !seen.has(l.itemId) && seen.add(l.itemId));
    if (!employeeId) return res.status(401).json({ success: false, message: "Sesi berakhir, login ulang" });
    if (!lines.length) return res.status(400).json({ success: false, message: "Isi hasil hitung minimal 1 item" });

    const conn = await myWaschenPool.getConnection();
    try {
        await whSchemaReady;
        const outlet = await outletOr404(res, outletId);
        if (!outlet) return;
        const photoUrl = req.file ? `warehouse/${req.file.filename}` : null;
        await conn.beginTransaction();
        const results = [];
        for (const l of lines) {
            const r = await setOutletStock(conn, {
                outletId, itemId: l.itemId, qty: l.qty, employeeId, source: "management", notes, photoUrl,
            });
            results.push({ item_id: l.itemId, ...r });
        }
        await conn.commit();
        notifyStockChanged([outletId], "stock");
        res.status(201).json({ success: true, message: `SO Management tersimpan (${results.length} item)`, data: results });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error("[waschen.createManagementCount]", err);
        res.status(500).json({ success: false, message: "Gagal menyimpan SO Management" });
    } finally {
        conn.release();
    }
};

// ── GET /warehouse/waschen/stock/:outletId/:itemId/history ──────────────────
export const getOutletItemHistory = async (req, res) => {
    try {
        await whSchemaReady;
        const outletId = Number(req.params.outletId);
        const itemId = Number(req.params.itemId);
        const [counts] = await safeMyWaschenQuery(
            `SELECT id, source, qty_counted, qty_system_before, employee_id, notes, photo_url,
                    DATE_FORMAT(counted_at, '${FMT}') AS at
             FROM tr_stock_count WHERE location_type = 'outlet' AND location_id = ? AND item_id = ?
             ORDER BY counted_at DESC, id DESC LIMIT 100`,
            [outletId, itemId]
        );
        const [incoming] = await safeMyWaschenQuery(
            `SELECT n.id, n.source, n.source_id, n.status, n.qty_expected, n.qty_received, n.unit_price,
                    n.received_by, n.notes, n.photo_url, t.transfer_no,
                    DATE_FORMAT(COALESCE(n.received_at, n.cancelled_at, n.created_at), '${FMT}') AS at
             FROM tr_outlet_incoming n
             LEFT JOIN ${mainTable("tr_wh_transfer")} t ON n.source = 'transfer' AND t.id = n.source_id
             WHERE n.outlet_id = ? AND n.item_id = ?
             ORDER BY n.id DESC LIMIT 100`,
            [outletId, itemId]
        );
        const names = await employeeNames([...counts.map((c) => c.employee_id), ...incoming.map((i) => i.received_by)]);
        res.json({
            success: true,
            data: {
                counts: counts.map((c) => ({
                    ...c,
                    qty_counted: r2(c.qty_counted),
                    qty_system_before: c.qty_system_before == null ? null : r2(c.qty_system_before),
                    diff: c.qty_system_before == null ? null : r2(Number(c.qty_counted) - Number(c.qty_system_before)),
                    employee_name: names.get(Number(c.employee_id)) || null,
                })),
                incoming: incoming.map((i) => ({
                    ...i,
                    reference: i.source === "transfer" ? i.transfer_no : `Petty Cash #${i.source_id}`,
                    received_by_name: names.get(Number(i.received_by)) || null,
                })),
            },
        });
    } catch (err) {
        console.error("[waschen.getOutletItemHistory]", err);
        res.status(500).json({ success: false, message: "Gagal memuat riwayat" });
    }
};

// ── GET /warehouse/waschen/report?outlet_id=&period=YYYY-MM ─────────────────
export const getPeriodReport = async (req, res) => {
    try {
        await whSchemaReady;
        const outletId = Number(req.query.outlet_id);
        const period = isValidPeriod(req.query.period) ? req.query.period : currentPeriod();
        const outlet = await outletOr404(res, outletId);
        if (!outlet) return;
        // Custom Tanggal (date_from & date_to) — selain itu periode cutoff 26–25
        const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
        const custom = isDate(req.query.date_from) && isDate(req.query.date_to) && req.query.date_from <= req.query.date_to
            ? { start: `${req.query.date_from} 00:00:00`, end: `${req.query.date_to} 23:59:59`,
                startDate: req.query.date_from, endDate: req.query.date_to }
            : null;
        const P = custom || periodBounds(period);

        const [items] = await safeMyWaschenQuery(
            `SELECT s.item_id, s.qty_current, i.code AS item_code, i.name AS item_name, u.symbol AS unit
             FROM tr_inventory_stock s
             JOIN mst_inventory_item i ON i.id = s.item_id AND i.is_active = 1
             LEFT JOIN mst_unit u ON u.id = i.unit_id
             WHERE s.outlet_id = ? AND s.is_active = 1
             ORDER BY i.name ASC`,
            [outletId]
        );
        const [counts] = await safeMyWaschenQuery(
            `SELECT item_id, qty_counted, qty_system_before, source, employee_id, DATE_FORMAT(counted_at, '${FMT}') AS at
             FROM tr_stock_count
             WHERE location_type = 'outlet' AND location_id = ? AND counted_at <= ?
             ORDER BY counted_at ASC, id ASC`,
            [outletId, P.end]
        );
        const [incoming] = await safeMyWaschenQuery(
            `SELECT item_id, qty_received AS qty, DATE_FORMAT(received_at, '${FMT}') AS at
             FROM tr_outlet_incoming
             WHERE outlet_id = ? AND status = 'Diterima' AND received_at <= ?`,
            [outletId, P.end]
        );
        const [koreksi] = await safeMyWaschenQuery(
            `SELECT item_id, IF(movement_type = 'Out', -qty, qty) AS qty, DATE_FORMAT(created_at, '${FMT}') AS at
             FROM tr_inventory_log
             WHERE outlet_id = ? AND reference_type = 'koreksi' AND movement_type IN ('In', 'Out') AND created_at <= ?`,
            [outletId, P.end]
        );
        const moves = [...incoming, ...koreksi].sort((a, b) => (a.at < b.at ? -1 : 1));
        const report = buildPeriodReport(items.map((i) => Number(i.item_id)), counts, moves, period, custom);
        const names = await employeeNames(counts.map((c) => c.employee_id));
        const withName = (x) => (x ? { ...x, by: names.get(Number(x.employee_id)) || null } : null);

        const data = items.map((i) => {
            const r = report.get(Number(i.item_id));
            return {
                item_id: i.item_id, item_code: i.item_code, item_name: i.item_name, unit: i.unit,
                ...r,
                so_outlet: withName(r.so_outlet),
                so_management: withName(r.so_management),
            };
        });
        res.json({
            success: true,
            outlet: { id: outlet.id, name: outlet.name || outlet.full_name },
            period: { value: custom ? null : period, start: P.startDate, end: P.endDate, is_custom: !!custom,
                is_current: custom ? P.endDate >= todayWIB() : period === currentPeriod() },
            data,
        });
    } catch (err) {
        console.error("[waschen.getPeriodReport]", err);
        res.status(500).json({ success: false, message: "Gagal memuat laporan periode" });
    }
};
