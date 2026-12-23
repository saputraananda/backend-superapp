// Item pembelian per pengajuan (tr_purchase_request_item) — dipilih Finance saat bayar.
// Setiap baris otomatis menjadi "Menunggu Diterima" di Warehouse Alora (wh_status = Menunggu).
// Alora Finance punya salinan logika ini di api/utils/prItems.js — ubah keduanya bersamaan.

import { safeQuery } from "../../../db/pool.js";
import { whSchemaReady, COMPANY } from "./whSchema.js";
import { getItemMap } from "./whItems.js";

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

/**
 * Validasi input item dari form bayar.
 * raw: JSON string / array [{classification_id, item_id, qty, unit_price}]
 * Wajib ≥1 item bila salah satu klasifikasi terpilih punya item turunan.
 * @returns {{ rows: Array|null, error: string|null }}  rows null = field tidak dikirim (klien lama)
 */
export async function parsePrItemsInput(raw, classificationIds) {
    if (raw === undefined || raw === null || raw === "") return { rows: null, error: null };
    let list = raw;
    if (typeof raw === "string") {
        try { list = JSON.parse(raw); } catch { return { rows: null, error: "Format item pembelian tidak valid" }; }
    }
    if (!Array.isArray(list)) return { rows: null, error: "Format item pembelian tidak valid" };

    const options = await getClassificationItemOptions(classificationIds);
    const anyHasItems = [...options.values()].some((l) => l.length);

    const rows = [];
    const seen = new Set();
    for (const r of list) {
        const cid = Number(r?.classification_id);
        const iid = Number(r?.item_id);
        const opt = options.get(cid)?.find((o) => o.item_id === iid);
        if (!opt) return { rows: null, error: "Item pembelian tidak termasuk turunan klasifikasi yang dipilih" };
        const key = `${cid}:${iid}`;
        if (seen.has(key)) return { rows: null, error: `Item "${opt.name}" dipilih dua kali` };
        seen.add(key);
        const qty = r2(r?.qty);
        if (!(qty > 0)) return { rows: null, error: `Qty "${opt.name}" wajib lebih dari 0` };
        const price = r?.unit_price === "" || r?.unit_price == null ? null : r2(r.unit_price);
        if (price != null && !(price >= 0)) return { rows: null, error: `Harga satuan "${opt.name}" tidak valid` };
        rows.push({
            classification_id: cid, company_id: opt.company_id, item_id: iid,
            item_name: opt.name, unit: opt.unit || null, qty, unit_price: price,
        });
    }
    if (anyHasItems && !rows.length) {
        return { rows: null, error: "Klasifikasi ini punya item turunan — pilih minimal 1 item beserta qty-nya" };
    }
    return { rows, error: null };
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
