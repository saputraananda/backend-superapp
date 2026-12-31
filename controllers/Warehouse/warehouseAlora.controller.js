// ════════════════════════════════════════════════════════════════════════════
// WAREHOUSE ALORA (gudang pusat) — rancangan: agent/WarehouseWaschen.md
//   Barang Masuk : tr_purchase_request_item (DB utama) dari pembayaran pengajuan
//   Stok / Log   : tr_wh_stock / tr_wh_log (DB utama), item = mst_wh_item
//   SO Gudang    : tr_wh_stock_count (DB utama)
// ════════════════════════════════════════════════════════════════════════════

import { safeQuery, mainPool } from "../../db/pool.js";
import { nowWIB } from "../../utils/timeWIB.js";
import { whSchemaReady, getWarehouseAloraId, COMPANY } from "./utils/whSchema.js";
import { getWhItems, getWhItemMap, resolveWhItemId } from "./utils/whSentralItems.js";
import { getItemMap } from "./utils/whItems.js";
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
        const [[[pending]], [[stock]], [[transit]], [[low]]] = await Promise.all([
            safeQuery(
                `SELECT COUNT(*) AS n FROM tr_purchase_request_item i
                 JOIN tr_purchase_request pr ON pr.pr_id = i.pr_id AND pr.is_deleted = 0
                 WHERE i.wh_status = 'Menunggu'`
            ),
            safeQuery(
                `SELECT COUNT(*) AS items, COALESCE(SUM(qty_current > 0), 0) AS in_stock
                 FROM tr_wh_stock WHERE warehouse_id = ?`, [whId]
            ),
            safeQuery(
                `SELECT COUNT(*) AS n FROM tr_wh_transfer_item
                 WHERE warehouse_id = ? AND status = 'Dikirim'`, [whId]
            ),
            // Di bawah minimum: Tersedia (stok − dalam pengiriman) < min — sama dengan is_low di listStock
            safeQuery(
                `SELECT COUNT(*) AS n FROM tr_wh_stock s
                 JOIN mst_wh_item i ON i.id = s.item_id AND i.is_active = 1
                 LEFT JOIN (SELECT item_id, SUM(qty_expected) AS qty FROM tr_wh_transfer_item
                            WHERE warehouse_id = ? AND status = 'Dikirim' GROUP BY item_id) t ON t.item_id = s.item_id
                 WHERE s.warehouse_id = ? AND s.min_stock > 0 AND s.qty_current - COALESCE(t.qty, 0) < s.min_stock`, [whId, whId]
            ),
        ]);
        res.json({
            success: true,
            data: {
                pending_incoming: Number(pending.n) || 0,
                stock_items: Number(stock.in_stock) || 0,
                in_transit: Number(transit.n) || 0,
                low_stock: Number(low.n) || 0,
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
    const [[cnt]] = await safeQuery(
        `SELECT COUNT(*) AS n FROM tr_wh_receipt r JOIN mst_wh_item i ON i.id = r.item_id WHERE ${where.join(" AND ")}`, params
    );
    const [rows] = await safeQuery(
        `SELECT r.id, r.receipt_no, r.source, r.item_id, r.qty, r.unit_price, r.notes, r.photo_url,
                r.employee_id, r.created_at, i.name AS item_name, i.unit
         FROM tr_wh_receipt r
         JOIN mst_wh_item i ON i.id = r.item_id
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

    const conn = await mainPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const items = await getWhItemMap(lines.map((l) => l.itemId));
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

        // 2) Tambah stok Gudang Sentral (item unit bisnis → item gudang). Gagal → klaim dibatalkan.
        const conn = await mainPool.getConnection();
        try {
            await conn.beginTransaction();
            const diff = r2(qtyReceived - Number(item.qty));
            const whItemId = await resolveWhItemId(conn, Number(item.company_id), Number(item.item_id));
            const moved = await applyWhMovement(conn, {
                warehouseId: whId, itemId: whItemId, movement: "IN", qty: qtyReceived,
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
            getWhItems(),
            safeQuery(`SELECT item_id, qty_current, min_stock, updated_at FROM tr_wh_stock WHERE warehouse_id = ?`, [whId]),
            safeQuery(
                `SELECT item_id, SUM(qty_expected) AS qty FROM tr_wh_transfer_item
                 WHERE warehouse_id = ? AND status = 'Dikirim' GROUP BY item_id`, [whId]
            ),
            safeQuery(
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
                safeQuery(
                    `SELECT l.item_id, l.qty_after FROM tr_wh_log l
                     JOIN (SELECT item_id, MAX(id) AS id FROM tr_wh_log
                           WHERE warehouse_id = ? AND created_at < ? GROUP BY item_id) x ON x.id = l.id`, [whId, from]
                ),
                safeQuery(
                    `SELECT item_id, SUM(qty) AS qty FROM tr_wh_log
                     WHERE warehouse_id = ? AND movement = 'IN' AND created_at BETWEEN ? AND ? GROUP BY item_id`, [whId, from, to]
                ),
                safeQuery(
                    `SELECT c.item_id, c.qty_counted, c.qty_system_before, c.employee_id, c.counted_at FROM tr_wh_stock_count c
                     JOIN (SELECT item_id, MAX(id) AS id FROM tr_wh_stock_count
                           WHERE warehouse_id = ? AND counted_at BETWEEN ? AND ? GROUP BY item_id) x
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
                const available = r2(qty - inTransit);
                const minStock = r2(s?.min_stock);
                return {
                    item_id: Number(i.id), code: i.code, name: i.name, unit: i.unit,
                    waschen_item_id: i.waschen_item_id == null ? null : Number(i.waschen_item_id),
                    qty_current: qty, in_transit: inTransit, available,
                    min_stock: minStock, is_low: minStock > 0 && available < minStock, last_price: priceMap.get(Number(i.id)) ?? null,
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

// ── PUT /warehouse/alora/stock/:itemId  { name, unit, qty_current, qty_before, min_stock, notes } ──
// Edit dari modal item. Perubahan stok masuk tr_wh_log (movement SO, reference_type 'edit_stok'),
// bukan SO fisik jadi tidak masuk tr_wh_stock_count. Ganti satuan TIDAK mengonversi angka stok.
export const editStockItem = async (req, res) => {
    const fail = (code, message) => res.status(code).json({ success: false, message });
    const employeeId = employeeIdOf(req);
    if (!employeeId) return fail(401, "Unauthorized");
    const itemId = Number(req.params.itemId);
    const name = clean(req.body?.name, 150);
    const unit = clean(req.body?.unit, 30);
    const notes = clean(req.body?.notes, 400);
    const numOf = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? NaN : r2(v));
    const qty = numOf(req.body?.qty_current);
    const qtyBefore = numOf(req.body?.qty_before);
    const minStock = numOf(req.body?.min_stock);
    if (!name) return fail(400, "Nama item wajib diisi");
    if (!unit) return fail(400, "Satuan wajib diisi");
    if (Number.isNaN(qtyBefore) || !(Math.abs(qty) <= 999999999)) return fail(400, "Stok tidak valid");
    if (!(minStock >= 0 && minStock <= 999999999)) return fail(400, "Stok minimum tidak valid");

    const conn = await mainPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        await conn.beginTransaction();
        const [[cur]] = await conn.query(`SELECT id, name, unit FROM mst_wh_item WHERE id = ? FOR UPDATE`, [itemId]);
        if (!cur) { await conn.rollback(); return fail(404, "Item tidak ditemukan"); }
        const [dup] = await conn.query(`SELECT 1 FROM mst_wh_item WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`, [name, itemId]);
        if (dup.length) { await conn.rollback(); return fail(409, `Item "${name}" sudah ada`); }
        if (name !== cur.name || unit !== cur.unit)
            await conn.query(`UPDATE mst_wh_item SET name = ?, unit = ? WHERE id = ?`, [name, unit, itemId]);

        if (qty !== qtyBefore) {
            const [[st]] = await conn.query(
                `SELECT qty_current FROM tr_wh_stock WHERE warehouse_id = ? AND item_id = ? FOR UPDATE`, [whId, itemId]
            );
            // Stok bergerak sejak modal dibuka (barang masuk / Approve outlet) → jangan ditimpa
            if (r2(st?.qty_current) !== qtyBefore) {
                await conn.rollback();
                return fail(409, `Stok sudah berubah jadi ${r2(st?.qty_current)}. Tutup lalu buka lagi item ini`);
            }
            const [[tr]] = await conn.query(
                `SELECT COALESCE(SUM(qty_expected), 0) AS qty FROM tr_wh_transfer_item
                 WHERE warehouse_id = ? AND item_id = ? AND status = 'Dikirim'`, [whId, itemId]
            );
            const inTransit = r2(tr.qty);
            if (qty < inTransit) {
                await conn.rollback();
                return fail(400, inTransit > 0 ? `Stok tidak boleh kurang dari ${inTransit} yang sedang dikirim` : "Stok tidak boleh minus");
            }
            await applyWhMovement(conn, {
                warehouseId: whId, itemId, movement: "SO", qty, referenceType: "edit_stok", employeeId,
                notes: `Edit stok${notes ? ` — ${notes}` : ""}`,
            });
        }
        await conn.query(
            `INSERT INTO tr_wh_stock (warehouse_id, item_id, qty_current, min_stock) VALUES (?, ?, 0, ?)
             ON DUPLICATE KEY UPDATE min_stock = VALUES(min_stock), updated_at = updated_at`, [whId, itemId, minStock]
        );
        await conn.commit();
        res.json({ success: true, message: `${name} disimpan` });
    } catch (err) {
        await conn.rollback().catch(() => {});
        if (err?.code === "ER_DUP_ENTRY") return fail(409, `Item "${name}" sudah ada`);
        console.error("[warehouse.editStockItem]", err);
        fail(500, "Gagal menyimpan item");
    } finally {
        conn.release();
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

    const conn = await mainPool.getConnection();
    try {
        await whSchemaReady;
        const whId = await getWarehouseAloraId();
        const map = await getWhItemMap([itemId]);
        if (!map.has(itemId)) return res.status(404).json({ success: false, message: "Item tidak ditemukan" });
        const at = nowWIB();
        await conn.beginTransaction();
        const [[tr]] = await conn.query(
            `SELECT COALESCE(SUM(qty_expected), 0) AS qty FROM tr_wh_transfer_item
             WHERE warehouse_id = ? AND item_id = ? AND status = 'Dikirim'`,
            [whId, itemId]
        );
        const inTransit = r2(tr.qty);
        const moved = await applyWhMovement(conn, {
            warehouseId: whId, itemId, movement: "SO", qty: r2(qtyCounted + inTransit),
            referenceType: "stock_count", employeeId, at,
            notes: `SO Gudang${notes ? ` — ${notes}` : ""}${photoPathOf(req) ? ` [foto: ${photoPathOf(req)}]` : ""}`,
        });
        const [ins] = await conn.query(
            `INSERT INTO tr_wh_stock_count
                (warehouse_id, item_id, qty_counted, qty_system_before, employee_id, counted_at, notes, photo_url)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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
            safeQuery(`SELECT COUNT(*) AS total FROM tr_wh_log WHERE ${whereSql}`, params),
            safeQuery(
                `SELECT * FROM tr_wh_log WHERE ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
                [...params, limit, (page - 1) * limit]
            ),
        ]);
        const [items, names] = await Promise.all([
            getWhItemMap(rows.map((r) => Number(r.item_id))),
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
        const map = await getWhItemMap([itemId]);
        const item = map.get(itemId);
        if (!item) return res.status(404).json({ success: false, message: "Item tidak ditemukan" });

        const [[soRows], [priceRows], outletItems, [setRows]] = await Promise.all([
            safeQuery(
                `SELECT id, qty_counted, qty_system_before, employee_id, counted_at, notes, photo_url
                 FROM tr_wh_stock_count
                 WHERE warehouse_id = ? AND item_id = ?
                 ORDER BY counted_at DESC, id DESC LIMIT 100`,
                [whId, itemId]
            ),
            safeQuery(
                `SELECT id, qty, unit_price, reference_type, reference_id, employee_id, created_at
                 FROM tr_wh_log
                 WHERE warehouse_id = ? AND item_id = ? AND movement = 'IN' AND unit_price IS NOT NULL
                 ORDER BY created_at DESC, id DESC LIMIT 100`,
                [whId, itemId]
            ),
            item.waschen_item_id == null ? new Map() : getItemMap(COMPANY.WASCHEN, [Number(item.waschen_item_id)]),
            // Stok awal sistem + edit stok: ikut tampil di Riwayat SO
            safeQuery(
                `SELECT l.id, l.reference_type, l.qty_before, l.qty_after, l.employee_id, l.created_at,
                        COALESCE(r.notes, l.notes) AS notes, r.photo_url
                 FROM tr_wh_log l
                 LEFT JOIN tr_wh_receipt r ON r.id = l.reference_id AND l.reference_type = 'wh_receipt'
                 WHERE l.warehouse_id = ? AND l.item_id = ?
                   AND (r.source = 'saldo_awal' OR l.reference_type = 'edit_stok')
                 ORDER BY l.created_at DESC, l.id DESC LIMIT 100`,
                [whId, itemId]
            ),
        ]);
        const outletItem = outletItems.get(Number(item.waschen_item_id)) || null;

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
            const [rcs] = await safeQuery(`SELECT id, receipt_no, source FROM tr_wh_receipt WHERE id IN (?)`, [receiptIds]);
            rcs.forEach((r) => receiptMap.set(Number(r.id), r));
        }
        const names = await employeeNames([...soRows, ...priceRows, ...setRows].map((r) => r.employee_id));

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
            id: `so-${r.id}`, kind: "so", counted_at: r.counted_at, notes: r.notes, photo_url: r.photo_url,
            qty_system: r2(r.qty_system_before), qty_counted: r2(r.qty_counted),
            diff: r2(Number(r.qty_counted) - Number(r.qty_system_before)),
            employee_name: names.get(Number(r.employee_id)) || null,
        }));
        setRows.forEach((r) => so.push({
            id: `log-${r.id}`, kind: r.reference_type === "edit_stok" ? "edit" : "awal",
            counted_at: r.created_at, notes: String(r.notes || "").replace(/^Edit stok( — )?/, "") || null, photo_url: r.photo_url || null,
            qty_system: r2(r.qty_before), qty_counted: r2(r.qty_after), diff: r2(r.qty_after - r.qty_before),
            employee_name: names.get(Number(r.employee_id)) || null,
        }));
        so.sort((a, b) => String(b.counted_at).localeCompare(String(a.counted_at)));
        const vals = prices.map((p) => p.unit_price);
        res.json({
            success: true,
            data: {
                item: { id: item.id, name: item.name, unit: item.unit, outlet_unit: outletItem?.unit || null },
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
