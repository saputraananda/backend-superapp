// ════════════════════════════════════════════════════════════════════════════
// WAREHOUSE ALORA (gudang pusat) — rancangan: agent/WarehouseWaschen.md
//   Barang Masuk : tr_purchase_request_item (DB utama) dari pembayaran pengajuan
//   Stok / Log   : my_waschen.tr_wh_stock / tr_wh_log
//   SO Gudang    : my_waschen.tr_stock_count (location warehouse, source management)
// ════════════════════════════════════════════════════════════════════════════

import { safeQuery, safeMyWaschenQuery, myWaschenPool } from "../../db/pool.js";
import { nowWIB } from "../../utils/timeWIB.js";
import { whSchemaReady, getWarehouseAloraId, COMPANY } from "./utils/whSchema.js";
import { getWaschenItems, getItemMap } from "./utils/whItems.js";
import { applyWhMovement } from "./utils/whStock.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const employeeIdOf = (req) => req.session?.employeeId ?? req.session?.employee_id ?? null;
const clean = (v, max = 500) => {
    const s = String(v ?? "").replace(/<[^>]*>/g, "").trim();
    return s ? s.slice(0, max) : null;
};
const photoPathOf = (req) => (req.file ? `warehouse/${req.file.filename}` : null);

async function employeeNames(ids) {
    const uniq = [...new Set((ids || []).filter(Boolean).map(Number))];
    if (!uniq.length) return new Map();
    const [rows] = await safeQuery(`SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (?)`, [uniq]);
    return new Map(rows.map((r) => [Number(r.employee_id), r.full_name]));
}

// ── GET /warehouse/alora/summary ────────────────────────────────────────────
export const getSummary = async (_req, res) => {
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const [[[pending]], [[stock]], [[transit]]] = await Promise.all([
            safeQuery(
                `SELECT COUNT(*) AS n FROM tr_purchase_request_item i
                 JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id AND pr.is_deleted = 0
                 WHERE i.wh_status = 'Menunggu'`
            ),
            safeMyWaschenQuery(
                `SELECT COUNT(*) AS items, COALESCE(SUM(qty_current > 0), 0) AS in_stock
                 FROM tr_wh_stock WHERE warehouse_id = ?`, [whId]
            ),
            safeMyWaschenQuery(
                `SELECT COUNT(*) AS n FROM tr_outlet_incoming
                 WHERE source = 'transfer' AND warehouse_id = ? AND status = 'Dikirim'`, [whId]
            ),
        ]);
        res.json({
            success: true,
            data: {
                pending_incoming: Number(pending.n) || 0,
                stock_items: Number(stock.in_stock) || 0,
                in_transit: Number(transit.n) || 0,
            },
        });
    } catch (err) {
        console.error("[warehouse.getSummary]", err);
        res.status(500).json({ success: false, message: "Gagal memuat ringkasan Warehouse" });
    }
};

export const RECEIPT_SOURCE_LABEL = {
    saldo_awal: "Saldo Awal",
    pembelian: "Pembelian Langsung",
    hibah: "Hibah / Sampel",
    lainnya: "Lainnya",
};

/** Barang masuk di luar pengajuan, dibentuk sama dengan baris Barang Masuk pengajuan. */
async function listManualReceipts({ search = "", limit = 200 }) {
    const whId = await getWarehouseAloraId();
    const where = ["r.warehouse_id = ?"];
    const params = [whId];
    if (search) {
        where.push("(i.name LIKE ? OR r.receipt_no LIKE ? OR r.notes LIKE ?)");
        const like = `%${search}%`;
        params.push(like, like, like);
    }
    const [[cnt]] = await safeMyWaschenQuery(
        `SELECT COUNT(*) AS n FROM tr_wh_receipt r JOIN mst_inventory_item i ON i.id = r.item_id WHERE ${where.join(" AND ")}`, params
    );
    const [rows] = await safeMyWaschenQuery(
        `SELECT r.id, r.receipt_no, r.source, r.item_id, r.qty, r.unit_price, r.notes, r.photo_url,
                r.employee_id, r.created_at, i.name AS item_name, COALESCE(u.symbol, u.name) AS unit
         FROM tr_wh_receipt r
         JOIN mst_inventory_item i ON i.id = r.item_id
         LEFT JOIN mst_unit u ON u.id = i.unit_id
         WHERE ${where.join(" AND ")}
         ORDER BY r.created_at DESC, r.id DESC LIMIT ?`,
        [...params, limit]
    );
    const names = await employeeNames(rows.map((r) => r.employee_id));
    return {
        total: Number(cnt.n) || 0,
        rows: rows.map((r) => ({
            id: `m${r.id}`, kind: "manual", item_id: r.item_id, item_name: r.item_name, unit: r.unit,
            qty: r2(r.qty), qty_received: r2(r.qty), unit_price: r.unit_price, wh_status: "Diterima",
            pr_code: r.receipt_no, nama_barang: r.notes, source: r.source,
            source_label: RECEIPT_SOURCE_LABEL[r.source] || r.source,
            classification_name: RECEIPT_SOURCE_LABEL[r.source] || r.source,
            received_at: r.created_at, received_by_name: names.get(Number(r.employee_id)) || null,
            photo_url: r.photo_url, notes: r.notes,
        })),
    };
}

/**
 * POST /warehouse/alora/receipts (multipart: source, notes, lines=[{item_id, qty, unit_price}], photo)
 * Barang masuk di luar pengajuan → stok Warehouse langsung bertambah.
 */
export const createReceipt = async (req, res) => {
    const employeeId = employeeIdOf(req);
    if (!employeeId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const source = String(req.body?.source || "");
    const notes = clean(req.body?.notes);
    const photo = photoPathOf(req);
    if (!RECEIPT_SOURCE_LABEL[source]) return res.status(400).json({ success: false, message: "Pilih sumber barang" });
    if (source === "lainnya" && !notes) return res.status(400).json({ success: false, message: "Sumber Lainnya wajib isi keterangan" });
    if (!photo) return res.status(400).json({ success: false, message: "Foto barang wajib dilampirkan" });

    let raw;
    try { raw = JSON.parse(req.body?.lines || "[]"); } catch { raw = null; }
    if (!Array.isArray(raw) || !raw.length) return res.status(400).json({ success: false, message: "Isi minimal 1 item" });
    const lines = [];
    const seen = new Set();
    for (const l of raw) {
        const itemId = Number(l?.item_id);
        const qty = r2(String(l?.qty ?? "").replace(",", "."));
        const priceRaw = String(l?.unit_price ?? "").trim();
        const price = priceRaw === "" ? null : r2(priceRaw.replace(/[^\d.]/g, ""));
        if (!itemId) return res.status(400).json({ success: false, message: "Item wajib dipilih" });
        if (seen.has(itemId)) return res.status(400).json({ success: false, message: "Item yang sama dipilih lebih dari sekali" });
        seen.add(itemId);
        if (!(qty > 0)) return res.status(400).json({ success: false, message: "Qty harus lebih dari 0" });
        if (source === "pembelian" && !(price > 0)) {
            return res.status(400).json({ success: false, message: "Pembelian Langsung wajib isi harga satuan" });
        }
        lines.push({ itemId, qty, price: price > 0 ? price : null });
    }

    const conn = await myWaschenPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const items = await getItemMap(COMPANY.WASCHEN, lines.map((l) => l.itemId));
        const missing = lines.find((l) => !items.has(l.itemId));
        if (missing) return res.status(404).json({ success: false, message: `Item #${missing.itemId} tidak ditemukan` });

        const at = nowWIB();
        const label = RECEIPT_SOURCE_LABEL[source];
        await conn.beginTransaction();
        let receiptNo = null;
        for (const l of lines) {
            const [ins] = await conn.query(
                `INSERT INTO tr_wh_receipt
                    (receipt_no, warehouse_id, source, item_id, qty, unit_price, notes, photo_url, employee_id, created_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [receiptNo || "TMP", whId, source, l.itemId, l.qty, l.price, notes, photo, employeeId, at]
            );
            if (!receiptNo) {
                receiptNo = `BM-${at.slice(2, 10).replace(/-/g, "")}-${String(ins.insertId).padStart(4, "0")}`;
                await conn.query(`UPDATE tr_wh_receipt SET receipt_no = ? WHERE id = ?`, [receiptNo, ins.insertId]);
            }
            await applyWhMovement(conn, {
                warehouseId: whId, itemId: l.itemId, movement: "IN", qty: l.qty, unitPrice: l.price,
                referenceType: "wh_receipt", referenceId: ins.insertId, employeeId, at,
                notes: `${label} ${receiptNo}${notes ? ` — ${notes}` : ""}`,
            });
        }
        await conn.commit();
        res.status(201).json({
            success: true,
            message: `${receiptNo} tersimpan — ${lines.length} item masuk stok Warehouse`,
            data: { receipt_no: receiptNo },
        });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error("[warehouse.createReceipt]", err);
        res.status(500).json({ success: false, message: "Gagal menyimpan barang masuk" });
    } finally {
        conn.release();
    }
};

// ── GET /warehouse/alora/incoming?status=Menunggu&search=&page=&limit= ──────
export const listIncoming = async (req, res) => {
    try {
        await whSchemaReady;
        const status = ["Menunggu", "Diterima", "Ditolak"].includes(req.query.status) ? req.query.status : "Menunggu";
        const search = String(req.query.search || "").trim();
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        const page = Math.max(1, Number(req.query.page) || 1);

        const where = ["i.wh_status = ?", "pr.is_deleted = 0"];
        const params = [status];
        if (search) {
            where.push("(i.item_name LIKE ? OR pr.pr_code LIKE ? OR pr.nama_barang LIKE ?)");
            const like = `%${search}%`;
            params.push(like, like, like);
        }
        const whereSql = where.join(" AND ");
        const [[countRow]] = await safeQuery(
            `SELECT COUNT(*) AS total FROM tr_purchase_request_item i
             JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id WHERE ${whereSql}`, params
        );
        const [rows] = await safeQuery(
            `SELECT i.id, i.pr_id, i.item_id, i.company_id, i.item_name, i.unit, i.qty, i.unit_price,
                    i.wh_status, i.qty_received, i.received_at, i.photo_url, i.notes, i.reject_reason,
                    i.created_at,
                    pr.pr_code, pr.type, pr.nama_barang, pr.paid_at, pr.payment_method,
                    c.classification_name,
                    pe.full_name AS requester_name,
                    pb.full_name AS paid_by_name,
                    re.full_name AS received_by_name
             FROM tr_purchase_request_item i
             JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id
             LEFT JOIN mst_purchase_classification c ON c.id = i.classification_id
             LEFT JOIN mst_employee pe ON pe.employee_id = pr.employee_id
             LEFT JOIN mst_employee pb ON pb.employee_id = COALESCE(pr.paid_by, i.created_by)
             LEFT JOIN mst_employee re ON re.employee_id = i.received_by
             WHERE ${whereSql}
             ORDER BY ${status === "Menunggu" ? "COALESCE(pr.paid_at, i.created_at) ASC" : "i.received_at DESC"}, i.id
             LIMIT ? OFFSET ?`,
            [...params, limit, (page - 1) * limit]
        );
        let data = rows.map((r) => ({ ...r, kind: "pengajuan" }));
        let total = Number(countRow.total) || 0;

        // Tab Diterima: ikut tampilkan barang masuk di luar pengajuan (tr_wh_receipt)
        if (status === "Diterima") {
            const manual = await listManualReceipts({ search, limit: page * limit });
            total += manual.total;
            data = [...data, ...manual.rows]
                .sort((a, b) => String(b.received_at || "").localeCompare(String(a.received_at || "")))
                .slice(0, limit);
        }
        res.json({ success: true, data, total, page, limit });
    } catch (err) {
        console.error("[warehouse.listIncoming]", err);
        res.status(500).json({ success: false, message: "Gagal memuat barang masuk" });
    }
};

// ── POST /warehouse/alora/incoming/:id/receive (multipart: qty_received, notes, photo) ──
export const receiveIncoming = async (req, res) => {
    const employeeId = employeeIdOf(req);
    if (!employeeId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const id = Number(req.params.id);
    const qtyReceived = r2(String(req.body?.qty_received ?? "").replace(",", "."));
    const notes = clean(req.body?.notes);
    const photo = photoPathOf(req);
    if (!(qtyReceived > 0)) return res.status(400).json({ success: false, message: "Qty diterima wajib lebih dari 0" });
    if (!photo) return res.status(400).json({ success: false, message: "Foto barang diterima wajib dilampirkan" });

    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const [[item]] = await safeQuery(
            `SELECT i.*, pr.pr_code FROM tr_purchase_request_item i
             JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id
             WHERE i.id = ? AND pr.is_deleted = 0`, [id]
        );
        if (!item) return res.status(404).json({ success: false, message: "Barang masuk tidak ditemukan" });
        if (Number(item.company_id) !== COMPANY.WASCHEN) {
            return res.status(400).json({ success: false, message: "Item unit bisnis ini belum didukung Warehouse" });
        }
        const at = nowWIB();

        // 1) Klaim baris (cegah dobel terima) di DB utama
        const [claim] = await safeQuery(
            `UPDATE tr_purchase_request_item
             SET wh_status = 'Diterima', qty_received = ?, received_by = ?, received_at = ?, photo_url = ?, notes = ?
             WHERE id = ? AND wh_status = 'Menunggu'`,
            [qtyReceived, employeeId, at, photo, notes, id]
        );
        if (!claim.affectedRows) {
            return res.status(409).json({ success: false, message: "Barang ini sudah diproses sebelumnya" });
        }

        // 2) Tambah stok Warehouse (my_waschen). Gagal → klaim dibatalkan.
        const conn = await myWaschenPool.getConnection();
        try {
            await conn.beginTransaction();
            const diff = r2(qtyReceived - Number(item.qty));
            const moved = await applyWhMovement(conn, {
                warehouseId: whId, itemId: item.item_id, movement: "IN", qty: qtyReceived,
                unitPrice: item.unit_price, referenceType: "purchase_request", referenceId: item.id,
                employeeId, at,
                notes: `Terima pengajuan ${item.pr_code}${diff ? ` (dibeli ${Number(item.qty)}, diterima ${qtyReceived})` : ""}${notes ? ` — ${notes}` : ""}`,
            });
            await conn.commit();
            res.json({ success: true, message: "Barang diterima — stok Warehouse bertambah", data: moved });
        } catch (e) {
            await conn.rollback().catch(() => {});
            await safeQuery(
                `UPDATE tr_purchase_request_item
                 SET wh_status = 'Menunggu', qty_received = NULL, received_by = NULL, received_at = NULL, photo_url = NULL, notes = NULL
                 WHERE id = ?`, [id]
            ).catch((e2) => console.error("[warehouse.receiveIncoming] revert", e2));
            throw e;
        } finally {
            conn.release();
        }
    } catch (err) {
        console.error("[warehouse.receiveIncoming]", err);
        res.status(500).json({ success: false, message: "Gagal menerima barang" });
    }
};

// ── POST /warehouse/alora/incoming/:id/reject { reason } ────────────────────
export const rejectIncoming = async (req, res) => {
    try {
        const employeeId = employeeIdOf(req);
        if (!employeeId) return res.status(401).json({ success: false, message: "Unauthorized" });
        const reason = clean(req.body?.reason, 255);
        if (!reason) return res.status(400).json({ success: false, message: "Alasan penolakan wajib diisi" });
        await whSchemaReady;
        const [r] = await safeQuery(
            `UPDATE tr_purchase_request_item
             SET wh_status = 'Ditolak', reject_reason = ?, received_by = ?, received_at = ?
             WHERE id = ? AND wh_status = 'Menunggu'`,
            [reason, employeeId, nowWIB(), Number(req.params.id)]
        );
        if (!r.affectedRows) return res.status(409).json({ success: false, message: "Barang ini sudah diproses sebelumnya" });
        res.json({ success: true, message: "Barang ditolak — stok tidak berubah" });
    } catch (err) {
        console.error("[warehouse.rejectIncoming]", err);
        res.status(500).json({ success: false, message: "Gagal menolak barang" });
    }
};

// ── GET /warehouse/alora/stock?search=&only_stock=1 ─────────────────────────
// Stok, Dalam Pengiriman (distribusi belum di-Approve outlet), Tersedia = Stok − Dalam Pengiriman.
export const listStock = async (req, res) => {
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const search = String(req.query.search || "").trim().toLowerCase();
        const onlyStock = String(req.query.only_stock || "") === "1";

        const [items, [stock], [transit], [prices]] = await Promise.all([
            getWaschenItems(),
            safeMyWaschenQuery(`SELECT item_id, qty_current, min_stock, updated_at FROM tr_wh_stock WHERE warehouse_id = ?`, [whId]),
            safeMyWaschenQuery(
                `SELECT item_id, SUM(qty_expected) AS qty FROM tr_outlet_incoming
                 WHERE source = 'transfer' AND warehouse_id = ? AND status = 'Dikirim' GROUP BY item_id`, [whId]
            ),
            safeMyWaschenQuery(
                `SELECT l.item_id, l.unit_price FROM tr_wh_log l
                 JOIN (SELECT item_id, MAX(id) AS id FROM tr_wh_log
                       WHERE warehouse_id = ? AND movement = 'IN' AND unit_price IS NOT NULL GROUP BY item_id) x
                   ON x.id = l.id`, [whId]
            ),
        ]);
        // Periode (opsional): Stok Awal = stok akhir sebelum date_from, Stock In = masuk di periode, SO = SO terakhir di periode
        const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
        const dateFrom = isDate(req.query.date_from) ? req.query.date_from : null;
        const dateTo = isDate(req.query.date_to) ? req.query.date_to : null;
        const awalMap = new Map(), inMap = new Map(), soMap = new Map();
        if (dateFrom && dateTo) {
            const from = `${dateFrom} 00:00:00`, to = `${dateTo} 23:59:59`;
            const [[awal], [ins], [sos]] = await Promise.all([
                safeMyWaschenQuery(
                    `SELECT l.item_id, l.qty_after FROM tr_wh_log l
                     JOIN (SELECT item_id, MAX(id) AS id FROM tr_wh_log
                           WHERE warehouse_id = ? AND created_at < ? GROUP BY item_id) x ON x.id = l.id`, [whId, from]
                ),
                safeMyWaschenQuery(
                    `SELECT item_id, SUM(qty) AS qty FROM tr_wh_log
                     WHERE warehouse_id = ? AND movement = 'IN' AND created_at BETWEEN ? AND ? GROUP BY item_id`, [whId, from, to]
                ),
                safeMyWaschenQuery(
                    `SELECT c.item_id, c.qty_counted, c.qty_system_before, c.employee_id, c.counted_at FROM tr_stock_count c
                     JOIN (SELECT item_id, MAX(id) AS id FROM tr_stock_count
                           WHERE location_type = 'warehouse' AND location_id = ? AND counted_at BETWEEN ? AND ? GROUP BY item_id) x
                       ON x.id = c.id`, [whId, from, to]
                ),
            ]);
            awal.forEach((a) => awalMap.set(Number(a.item_id), r2(a.qty_after)));
            ins.forEach((a) => inMap.set(Number(a.item_id), r2(a.qty)));
            const names = await employeeNames(sos.map((x) => x.employee_id));
            sos.forEach((x) => soMap.set(Number(x.item_id), {
                qty: r2(x.qty_counted), diff: r2(x.qty_counted - x.qty_system_before),
                at: x.counted_at, by: names.get(Number(x.employee_id)) || null,
            }));
        }
        const stockMap = new Map(stock.map((s) => [Number(s.item_id), s]));
        const transitMap = new Map(transit.map((t) => [Number(t.item_id), r2(t.qty)]));
        const priceMap = new Map(prices.map((p) => [Number(p.item_id), Number(p.unit_price)]));

        const data = items
            .map((i) => {
                const s = stockMap.get(Number(i.id));
                const qty = r2(s?.qty_current);
                const inTransit = transitMap.get(Number(i.id)) || 0;
                return {
                    item_id: Number(i.id), code: i.code, name: i.name, unit: i.unit,
                    qty_current: qty, in_transit: inTransit, available: r2(qty - inTransit),
                    min_stock: r2(s?.min_stock), last_price: priceMap.get(Number(i.id)) ?? null,
                    updated_at: s?.updated_at || null, has_row: !!s,
                    stok_awal: awalMap.get(Number(i.id)) || 0, stock_in: inMap.get(Number(i.id)) || 0,
                    so: soMap.get(Number(i.id)) || null,
                };
            })
            .filter((r) => (!onlyStock || r.has_row) && (!search || `${r.name} ${r.code || ""}`.toLowerCase().includes(search)));
        res.json({ success: true, data });
    } catch (err) {
        console.error("[warehouse.listStock]", err);
        res.status(500).json({ success: false, message: "Gagal memuat stok Warehouse" });
    }
};

// ── POST /warehouse/alora/stock-count (multipart: item_id, qty_counted, notes, photo?) ──
// SO Gudang: hitung fisik barang di gudang. Barang "Dalam Pengiriman" sudah keluar fisik
// tapi stok belum berkurang (menunggu Approve outlet), jadi:
//   pembanding (sistem) = stok − dalam pengiriman;  stok baru = hasil hitung + dalam pengiriman.
export const createStockCount = async (req, res) => {
    const employeeId = employeeIdOf(req);
    if (!employeeId) return res.status(401).json({ success: false, message: "Unauthorized" });
    const itemId = Number(req.body?.item_id);
    const raw = String(req.body?.qty_counted ?? "").replace(",", ".");
    const qtyCounted = r2(raw);
    const notes = clean(req.body?.notes);
    if (!itemId) return res.status(400).json({ success: false, message: "Item wajib dipilih" });
    if (raw === "" || !(qtyCounted >= 0)) return res.status(400).json({ success: false, message: "Hasil hitung tidak valid" });

    const conn = await myWaschenPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const map = await getItemMap(COMPANY.WASCHEN, [itemId]);
        if (!map.has(itemId)) return res.status(404).json({ success: false, message: "Item tidak ditemukan" });
        const at = nowWIB();
        await conn.beginTransaction();
        const [[tr]] = await conn.query(
            `SELECT COALESCE(SUM(qty_expected), 0) AS qty FROM tr_outlet_incoming
             WHERE source = 'transfer' AND warehouse_id = ? AND item_id = ? AND status = 'Dikirim'`,
            [whId, itemId]
        );
        const inTransit = r2(tr.qty);
        const moved = await applyWhMovement(conn, {
            warehouseId: whId, itemId, movement: "SO", qty: r2(qtyCounted + inTransit),
            referenceType: "stock_count", employeeId, at,
            notes: `SO Gudang${notes ? ` — ${notes}` : ""}${photoPathOf(req) ? ` [foto: ${photoPathOf(req)}]` : ""}`,
        });
        const [ins] = await conn.query(
            `INSERT INTO tr_stock_count
                (location_type, location_id, item_id, qty_counted, qty_system_before, source, employee_id, counted_at, notes, photo_url)
             VALUES ('warehouse', ?, ?, ?, ?, 'management', ?, ?, ?, ?)`,
            [whId, itemId, qtyCounted, r2(moved.qtyBefore - inTransit), employeeId, at, notes, photoPathOf(req)]
        );
        await conn.query(`UPDATE tr_wh_log SET reference_id = ? WHERE id = ?`, [ins.insertId, moved.logId]);
        await conn.commit();
        const diff = r2(qtyCounted - (moved.qtyBefore - inTransit));
        res.json({
            success: true,
            message: diff ? `SO tersimpan — selisih ${diff > 0 ? "+" : ""}${diff}` : "SO tersimpan — sesuai sistem",
            data: { ...moved, diff },
        });
    } catch (err) {
        await conn.rollback().catch(() => {});
        console.error("[warehouse.createStockCount]", err);
        res.status(500).json({ success: false, message: "Gagal menyimpan SO Gudang" });
    } finally {
        conn.release();
    }
};

// ── GET /warehouse/alora/logs?item_id=&movement=&date_from=&date_to=&page=&limit= ──
export const listLogs = async (req, res) => {
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
        const page = Math.max(1, Number(req.query.page) || 1);
        const where = ["warehouse_id = ?"];
        const params = [whId];
        if (Number(req.query.item_id)) { where.push("item_id = ?"); params.push(Number(req.query.item_id)); }
        if (["IN", "OUT", "SO", "SELISIH_KIRIM"].includes(req.query.movement)) { where.push("movement = ?"); params.push(req.query.movement); }
        if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.date_from || "")) { where.push("created_at >= ?"); params.push(`${req.query.date_from} 00:00:00`); }
        if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.date_to || "")) { where.push("created_at <= ?"); params.push(`${req.query.date_to} 23:59:59`); }
        const whereSql = where.join(" AND ");

        const [[[count]], [rows]] = await Promise.all([
            safeMyWaschenQuery(`SELECT COUNT(*) AS total FROM tr_wh_log WHERE ${whereSql}`, params),
            safeMyWaschenQuery(
                `SELECT * FROM tr_wh_log WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
                [...params, limit, (page - 1) * limit]
            ),
        ]);
        const [items, names] = await Promise.all([
            getItemMap(COMPANY.WASCHEN, rows.map((r) => Number(r.item_id))),
            employeeNames(rows.map((r) => r.employee_id)),
        ]);
        const data = rows.map((r) => ({
            ...r,
            item_name: items.get(Number(r.item_id))?.name || `Item #${r.item_id}`,
            unit: items.get(Number(r.item_id))?.unit || null,
            employee_name: names.get(Number(r.employee_id)) || null,
        }));
        res.json({ success: true, data, total: Number(count.total) || 0, page, limit });
    } catch (err) {
        console.error("[warehouse.listLogs]", err);
        res.status(500).json({ success: false, message: "Gagal memuat riwayat Warehouse" });
    }
};

// ── GET /warehouse/alora/stock/:itemId/history — riwayat SO Gudang & harga masuk ──
export const getStockHistory = async (req, res) => {
    const itemId = Number(req.params.itemId);
    if (!itemId) return res.status(400).json({ success: false, message: "Item tidak valid" });
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const map = await getItemMap(COMPANY.WASCHEN, [itemId]);
        const item = map.get(itemId);
        if (!item) return res.status(404).json({ success: false, message: "Item tidak ditemukan" });

        const [[soRows], [priceRows]] = await Promise.all([
            safeMyWaschenQuery(
                `SELECT id, qty_counted, qty_system_before, employee_id, counted_at, notes, photo_url
                 FROM tr_stock_count
                 WHERE location_type = 'warehouse' AND location_id = ? AND item_id = ?
                 ORDER BY counted_at DESC, id DESC LIMIT 100`,
                [whId, itemId]
            ),
            safeMyWaschenQuery(
                `SELECT id, qty, unit_price, reference_type, reference_id, employee_id, created_at
                 FROM tr_wh_log
                 WHERE warehouse_id = ? AND item_id = ? AND movement = 'IN' AND unit_price IS NOT NULL
                 ORDER BY created_at DESC, id DESC LIMIT 100`,
                [whId, itemId]
            ),
        ]);

        // Kode pengajuan untuk harga yang berasal dari pembayaran pengajuan
        const prItemIds = priceRows.filter((r) => r.reference_type === "purchase_request" && r.reference_id).map((r) => r.reference_id);
        const prMap = new Map();
        if (prItemIds.length) {
            const [prs] = await safeQuery(
                `SELECT i.id, pr.pr_code, pr.payment_method, pr.paid_at
                 FROM tr_purchase_request_item i JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id
                 WHERE i.id IN (?)`, [prItemIds]
            );
            prs.forEach((p) => prMap.set(Number(p.id), p));
        }
        const receiptIds = priceRows.filter((r) => r.reference_type === "wh_receipt" && r.reference_id).map((r) => r.reference_id);
        const receiptMap = new Map();
        if (receiptIds.length) {
            const [rcs] = await safeMyWaschenQuery(`SELECT id, receipt_no, source FROM tr_wh_receipt WHERE id IN (?)`, [receiptIds]);
            rcs.forEach((r) => receiptMap.set(Number(r.id), r));
        }
        const names = await employeeNames([...soRows, ...priceRows].map((r) => r.employee_id));

        // Perubahan harga dibanding pembelian sebelumnya (data urut terbaru dulu)
        const prices = priceRows.map((r, i) => {
            const prev = priceRows[i + 1];
            const price = r2(r.unit_price);
            const prevPrice = prev ? r2(prev.unit_price) : null;
            const pr = r.reference_type === "purchase_request" ? prMap.get(Number(r.reference_id)) : null;
            const rc = r.reference_type === "wh_receipt" ? receiptMap.get(Number(r.reference_id)) : null;
            return {
                id: r.id, qty: r2(r.qty), unit_price: price, created_at: r.created_at,
                change_pct: prevPrice ? r2(((price - prevPrice) / prevPrice) * 100) : null,
                pr_code: pr?.pr_code || rc?.receipt_no || null, payment_method: pr?.payment_method || null,
                source_label: rc ? (RECEIPT_SOURCE_LABEL[rc.source] || rc.source) : (pr ? "Pengajuan" : null),
                employee_name: names.get(Number(r.employee_id)) || null,
            };
        });
        const so = soRows.map((r) => ({
            id: r.id, counted_at: r.counted_at, notes: r.notes, photo_url: r.photo_url,
            qty_system: r2(r.qty_system_before), qty_counted: r2(r.qty_counted),
            diff: r2(Number(r.qty_counted) - Number(r.qty_system_before)),
            employee_name: names.get(Number(r.employee_id)) || null,
        }));
        const vals = prices.map((p) => p.unit_price);
        res.json({
            success: true,
            data: {
                item: { id: item.id, name: item.name, unit: item.unit },
                so,
                prices,
                price_stats: vals.length ? {
                    last: vals[0], min: Math.min(...vals), max: Math.max(...vals),
                    avg: r2(vals.reduce((a, v) => a + v, 0) / vals.length),
                } : null,
            },
        });
    } catch (err) {
        console.error("[warehouse.getStockHistory]", err);
        res.status(500).json({ success: false, message: "Gagal memuat riwayat" });
    }
};
