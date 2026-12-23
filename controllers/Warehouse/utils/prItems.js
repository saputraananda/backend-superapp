// Item pembelian per pengajuan (tr_purchase_request_item) — final dipilih Finance saat bayar.
// Item rencana GA (tr_purchase_request_item_plan) — dipilih GA saat mengajukan / ACC GA, belum masuk
// Warehouse; dipakai sebagai isian awal form bayar (klasifikasi terpilih otomatis dari induk item).
// Setiap baris otomatis menjadi "Menunggu Diterima" di Gudang Sentral (wh_status = Menunggu).
// Alora Finance punya salinan logika ini di api/utils/prItems.js — ubah keduanya bersamaan.

import { safeQuery } from "../../../db/pool.js";
import { whSchemaReady, COMPANY } from "./whSchema.js";
import { getItemMap, getWaschenItems } from "./whItems.js";

const r2 = (n) => Math.round(Number(n) * 100) / 100;

/** Item turunan aktif per klasifikasi: Map<classification_id, [{item_id, code, name, unit, company_id}]> */
export async function getClassificationItemOptions(classIds) {
    await whSchemaReady;
    const ids = [...new Set((classIds || []).map(Number).filter((n) => n > 0))];
    const out = new Map(ids.map((id) => [id, []]));
    if (!ids.length) return out;
    const [links] = await safeQuery(
        `SELECT classification_id, company_id, item_id FROM mst_purchase_classification_item
         WHERE classification_id IN (?) AND is_active = 1`,
        [ids]
    );
    const waschen = await getItemMap(COMPANY.WASCHEN,
        links.filter((l) => Number(l.company_id) === COMPANY.WASCHEN).map((l) => Number(l.item_id)));
    for (const l of links) {
        const it = Number(l.company_id) === COMPANY.WASCHEN ? waschen.get(Number(l.item_id)) : null;
        if (!it || Number(it.is_active) !== 1) continue;
        out.get(Number(l.classification_id)).push({
            item_id: Number(l.item_id), company_id: Number(l.company_id),
            code: it.code, name: it.name, unit: it.unit,
        });
    }
    for (const list of out.values()) list.sort((a, b) => a.name.localeCompare(b.name, "id"));
    return out;
}

/** Parse JSON string / array. @returns {{ list: Array|null, error: string|null }} */
function parseList(raw, label) {
    let list = raw;
    if (typeof raw === "string") {
        try { list = JSON.parse(raw); } catch { return { list: null, error: `Format ${label} tidak valid` }; }
    }
    if (!Array.isArray(list)) return { list: null, error: `Format ${label} tidak valid` };
    return { list, error: null };
}

/**
 * Validasi input item dari form bayar.
 * raw: JSON string / array [{classification_id, item_id, qty, unit_price}]
 * Item boleh di luar turunan klasifikasinya (hanya peringatan di UI), tapi klasifikasinya
 * wajib salah satu yang dipilih. Wajib ≥1 item bila salah satu klasifikasi terpilih punya item turunan.
 * @returns {{ rows: Array|null, error: string|null }}  rows null = field tidak dikirim (klien lama)
 */
export async function parsePrItemsInput(raw, classificationIds) {
    if (raw === undefined || raw === null || raw === "") return { rows: null, error: null };
    const { list, error } = parseList(raw, "item pembelian");
    if (error) return { rows: null, error };

    const classSet = new Set((classificationIds || []).map(Number));
    const options = await getClassificationItemOptions(classificationIds);
    const anyHasItems = [...options.values()].some((l) => l.length);
    const itemMap = await getItemMap(COMPANY.WASCHEN, [...new Set(list.map((r) => Number(r?.item_id)).filter((n) => n > 0))]);

    const rows = [];
    const seen = new Set();
    for (const r of list) {
        const cid = Number(r?.classification_id);
        const iid = Number(r?.item_id);
        const it = itemMap.get(iid);
        if (!it || Number(it.is_active) !== 1) return { rows: null, error: "Item pembelian tidak ditemukan / nonaktif" };
        if (!classSet.has(cid)) return { rows: null, error: `Klasifikasi item "${it.name}" harus salah satu klasifikasi yang dipilih` };
        const key = `${cid}:${iid}`;
        if (seen.has(key)) return { rows: null, error: `Item "${it.name}" dipilih dua kali` };
        seen.add(key);
        const qty = r2(r?.qty);
        if (!(qty > 0)) return { rows: null, error: `Qty "${it.name}" wajib lebih dari 0` };
        const price = r?.unit_price === "" || r?.unit_price == null ? null : r2(r.unit_price);
        if (price != null && !(price >= 0)) return { rows: null, error: `Harga satuan "${it.name}" tidak valid` };
        rows.push({
            classification_id: cid, company_id: COMPANY.WASCHEN, item_id: iid,
            item_name: it.name, unit: it.unit || null, qty, unit_price: price,
        });
    }
    if (anyHasItems && !rows.length) {
        return { rows: null, error: "Klasifikasi ini punya item turunan — pilih minimal 1 item beserta qty-nya" };
    }
    return { rows, error: null };
}

/** Semua item aktif + induk klasifikasinya: [{item_id, company_id, code, name, unit, classification_ids}] */
export async function getPurchaseItemOptions() {
    await whSchemaReady;
    const items = await getWaschenItems();
    const [links] = await safeQuery(
        `SELECT ci.item_id, ci.classification_id
         FROM mst_purchase_classification_item ci
         JOIN mst_purchase_classification c ON c.id = ci.classification_id
         WHERE ci.company_id = ? AND ci.is_active = 1`,
        [COMPANY.WASCHEN]
    );
    const parents = new Map();
    for (const l of links) {
        const k = Number(l.item_id);
        parents.set(k, [...(parents.get(k) || []), Number(l.classification_id)]);
    }
    return items.map((i) => ({
        item_id: Number(i.id), company_id: COMPANY.WASCHEN, code: i.code, name: i.name, unit: i.unit,
        classification_ids: parents.get(Number(i.id)) || [],
    }));
}

/**
 * Validasi item rencana GA. raw: JSON string / array [{item_id, qty, unit_price}].
 * @returns {{ rows: Array|null, error: string|null }}  rows null = field tidak dikirim
 */
export async function parseGaItemsInput(raw) {
    if (raw === undefined || raw === null || raw === "") return { rows: null, error: null };
    const { list, error } = parseList(raw, "item inventori");
    if (error) return { rows: null, error };
    const itemMap = await getItemMap(COMPANY.WASCHEN, [...new Set(list.map((r) => Number(r?.item_id)).filter((n) => n > 0))]);
    const rows = [];
    const seen = new Set();
    for (const r of list) {
        const iid = Number(r?.item_id);
        const it = itemMap.get(iid);
        if (!it || Number(it.is_active) !== 1) return { rows: null, error: "Item inventori tidak ditemukan / nonaktif" };
        if (seen.has(iid)) return { rows: null, error: `Item "${it.name}" dipilih dua kali` };
        seen.add(iid);
        const qty = r2(r?.qty);
        if (!(qty > 0)) return { rows: null, error: `Qty "${it.name}" wajib lebih dari 0` };
        const price = r?.unit_price === "" || r?.unit_price == null ? null : r2(r.unit_price);
        if (price != null && !(price >= 0)) return { rows: null, error: `Perkiraan harga "${it.name}" tidak valid` };
        rows.push({ company_id: COMPANY.WASCHEN, item_id: iid, item_name: it.name, unit: it.unit || null, qty, unit_price: price });
    }
    return { rows, error: null };
}

/** Ganti seluruh item rencana GA sebuah pengajuan. */
export async function syncGaItems(prId, rows, employeeId) {
    if (!Array.isArray(rows)) return 0;
    await whSchemaReady;
    await safeQuery(`DELETE FROM tr_purchase_request_item_plan WHERE pr_id = ?`, [prId]);
    if (rows.length) {
        await safeQuery(
            `INSERT INTO tr_purchase_request_item_plan
                (pr_id, company_id, item_id, item_name, unit, qty, unit_price, created_by)
             VALUES ?`,
            [rows.map((r) => [prId, r.company_id, r.item_id, r.item_name, r.unit, r.qty, r.unit_price, employeeId || null])]
        );
    }
    return rows.length;
}

/** Item rencana GA + induk klasifikasinya (classification_ids). */
export async function getGaItems(prId) {
    await whSchemaReady;
    const [rows] = await safeQuery(
        `SELECT p.id, p.company_id, p.item_id, p.item_name, p.unit, p.qty, p.unit_price,
                (SELECT GROUP_CONCAT(ci.classification_id ORDER BY ci.classification_id)
                 FROM mst_purchase_classification_item ci
                 WHERE ci.company_id = p.company_id AND ci.item_id = p.item_id AND ci.is_active = 1) AS parent_ids
         FROM tr_purchase_request_item_plan p WHERE p.pr_id = ? ORDER BY p.id`,
        [prId]
    );
    return rows.map(({ parent_ids, ...r }) => ({
        ...r, classification_ids: parent_ids ? String(parent_ids).split(",").map(Number) : [],
    }));
}

/**
 * Simpan item pengajuan. Bila sudah ada item yang Diterima/Ditolak gudang, daftar dikunci.
 * @returns {{ locked: boolean, count: number }}
 */
export async function syncPrItems(prId, rows, employeeId) {
    if (!Array.isArray(rows)) return { locked: false, count: 0 };
    await whSchemaReady;
    const [done] = await safeQuery(
        `SELECT COUNT(*) AS n FROM tr_purchase_request_item WHERE pr_id = ? AND wh_status <> 'Menunggu'`,
        [prId]
    );
    if (Number(done[0].n) > 0) return { locked: true, count: 0 };

    await safeQuery(`DELETE FROM tr_purchase_request_item WHERE pr_id = ? AND wh_status = 'Menunggu'`, [prId]);
    if (rows.length) {
        await safeQuery(
            `INSERT INTO tr_purchase_request_item
                (pr_id, classification_id, company_id, item_id, item_name, unit, qty, unit_price, created_by)
             VALUES ?`,
            [rows.map((r) => [prId, r.classification_id, r.company_id, r.item_id, r.item_name, r.unit, r.qty, r.unit_price, employeeId || null])]
        );
    }
    return { locked: false, count: rows.length };
}

export async function getPrItems(prId) {
    await whSchemaReady;
    const [rows] = await safeQuery(
        `SELECT i.*, c.classification_name, e.full_name AS received_by_name
         FROM tr_purchase_request_item i
         LEFT JOIN mst_purchase_classification c ON c.id = i.classification_id
         LEFT JOIN mst_employee e ON e.employee_id = i.received_by
         WHERE i.pr_id = ? ORDER BY i.id`,
        [prId]
    );
    return rows;
}

/** Label singkat untuk log pengajuan. */
export const formatPrItemsLabel = (rows) =>
    (rows || []).map((r) => `${r.item_name} ${Number(r.qty)}${r.unit ? ` ${r.unit}` : ""}`).join(", ");
