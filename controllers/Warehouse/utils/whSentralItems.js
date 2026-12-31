// Master item Gudang Sentral (DB utama: mst_wh_item) — terpisah dari item unit bisnis.
// Tiap unit bisnis punya master item sendiri (Waschen: my_waschen.mst_inventory_item). Pasangan item
// gudang ↔ item unit ada di mst_wh_item_link (1 item gudang = maks 1 item per unit, dan sebaliknya).

import { safeQuery } from "../../../db/pool.js";
import { getItemMap } from "./whItems.js";
import { COMPANY } from "./whSchema.js";
import { myWaschenDbName } from "../../../utils/outletSource.js";

/** Item gudang + item Waschen pasangannya. ids = null → semua. */
export async function getWhItems(ids = null, { includeInactive = false } = {}) {
    if (Array.isArray(ids) && !ids.length) return [];
    const where = [];
    const params = [COMPANY.WASCHEN];
    if (Array.isArray(ids)) { where.push("i.id IN (?)"); params.push(ids); }
    if (!includeInactive) where.push("i.is_active = 1");
    const [rows] = await safeQuery(
        `SELECT i.id, i.code, i.name, i.unit, i.description, i.is_active, l.item_id AS waschen_item_id
         FROM mst_wh_item i
         LEFT JOIN mst_wh_item_link l ON l.wh_item_id = i.id AND l.company_id = ?
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY i.name`,
        params
    );
    return rows;
}

/** Map<wh_item_id, item> (termasuk nonaktif, untuk riwayat). */
export async function getWhItemMap(ids) {
    const rows = await getWhItems([...new Set((ids || []).map(Number))], { includeInactive: true });
    return new Map(rows.map((r) => [Number(r.id), r]));
}

const slug = (s) => String(s).toUpperCase().replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

/** Tambah item gudang; kode dari nama, diberi akhiran id bila sudah dipakai. */
export async function insertWhItem(conn, { name, unit, description = null }) {
    const base = `GS-${slug(name)}`;
    const [same] = await conn.query(`SELECT 1 FROM mst_wh_item WHERE code = ? LIMIT 1`, [base]);
    const [ins] = await conn.query(
        `INSERT INTO mst_wh_item (code, name, unit, description, is_active) VALUES (?, ?, ?, ?, 1)`,
        [same.length ? `TMP-${Date.now()}-${Math.round(Math.random() * 1e6)}` : base, name, unit, description]
    );
    if (same.length) await conn.query(`UPDATE mst_wh_item SET code = ? WHERE id = ?`, [`${base}-${ins.insertId}`, ins.insertId]);
    return ins.insertId;
}

/**
 * Kebalikan resolveWhItemId: item outlet Waschen untuk item gudang yang belum punya pasangan (saat distribusi).
 * Nama sudah ada di item outlet → dihubungkan; belum ada → dibuatkan dengan nama & satuan yang sama.
 * Item baru hanya muncul di outlet yang menerima kiriman (tr_inventory_stock dibuat saat Approve di POS).
 * Dipanggil di dalam transaksi `conn` (DB utama; lintas DB, server & user sama).
 * @returns {Promise<{ itemId: number, created: boolean }>} error.userMessage bila tidak bisa dihubungkan
 */
export async function ensureWaschenItem(conn, whItem) {
    const db = `\`${myWaschenDbName().replace(/`/g, "")}\``;
    const fail = (m) => Object.assign(new Error(m), { userMessage: m });
    await conn.query(`SELECT id FROM mst_wh_item WHERE id = ? FOR UPDATE`, [whItem.id]);
    const [linked] = await conn.query(
        `SELECT item_id FROM mst_wh_item_link WHERE company_id = ? AND wh_item_id = ? LIMIT 1`, [COMPANY.WASCHEN, whItem.id]
    );
    if (linked.length) return { itemId: Number(linked[0].item_id), created: false };

    const unit = String(whItem.unit || "Pcs").trim();
    const [same] = await conn.query(
        `SELECT i.id, i.name, i.is_active, u.name AS unit_name, u.symbol AS unit_symbol, l.wh_item_id
         FROM ${db}.mst_inventory_item i
         LEFT JOIN ${db}.mst_unit u ON u.id = i.unit_id
         LEFT JOIN mst_wh_item_link l ON l.company_id = ? AND l.item_id = i.id
         WHERE i.name = ? LIMIT 1`, [COMPANY.WASCHEN, whItem.name]
    );
    let itemId;
    if (same.length) {
        const it = same[0];
        if (it.wh_item_id) throw fail(`${whItem.name}: nama ini di outlet sudah dihubungkan ke item gudang lain. Cek di Gudang Sentral → Master Item`);
        if (![it.unit_name, it.unit_symbol].some((u) => String(u || "").toLowerCase() === unit.toLowerCase()))
            throw fail(`${whItem.name}: satuan di outlet ${it.unit_symbol || it.unit_name || "-"}, di gudang ${unit}. Samakan satuannya dulu`);
        itemId = it.id;
        if (Number(it.is_active) !== 1) await conn.query(`UPDATE ${db}.mst_inventory_item SET is_active = 1 WHERE id = ?`, [itemId]);
    } else {
        const [units] = await conn.query(
            `SELECT id FROM ${db}.mst_unit WHERE name = ? OR symbol = ? ORDER BY (name = ?) DESC, is_active DESC LIMIT 1`, [unit, unit, unit]
        );
        let unitId = units[0]?.id;
        if (!unitId) {
            const [u] = await conn.query(
                `INSERT INTO ${db}.mst_unit (code, name, symbol) VALUES (?, ?, ?)`, [slug(unit).slice(0, 20) || `U${Date.now()}`, unit, unit.slice(0, 20)]
            );
            unitId = u.insertId;
        }
        const [ins] = await conn.query(
            `INSERT INTO ${db}.mst_inventory_item (code, name, unit_id, description, is_active) VALUES (?, ?, ?, ?, 1)`,
            [`GS${whItem.id}-${slug(whItem.name)}`.slice(0, 50), whItem.name, unitId, whItem.description || null]
        );
        itemId = ins.insertId;
    }
    await conn.query(
        `INSERT INTO mst_wh_item_link (wh_item_id, company_id, item_id) VALUES (?, ?, ?)`, [whItem.id, COMPANY.WASCHEN, itemId]
    );
    return { itemId: Number(itemId), created: !same.length };
}

/**
 * Item gudang untuk item sebuah unit bisnis (barang dari pengajuan).
 * Belum punya pasangan → dibuatkan otomatis dengan nama & satuan yang sama.
 * Dipanggil di dalam transaksi `conn` (DB utama).
 */
export async function resolveWhItemId(conn, companyId, itemId) {
    const [rows] = await conn.query(
        `SELECT wh_item_id FROM mst_wh_item_link WHERE company_id = ? AND item_id = ? LIMIT 1`, [companyId, itemId]
    );
    if (rows.length) return Number(rows[0].wh_item_id);
    const item = (await getItemMap(companyId, [itemId])).get(Number(itemId));
    if (!item) throw new Error(`Item unit bisnis #${itemId} tidak ditemukan`);
    const whItemId = await insertWhItem(conn, { name: item.name, unit: item.unit || "Pcs" });
    await conn.query(
        `INSERT INTO mst_wh_item_link (wh_item_id, company_id, item_id) VALUES (?, ?, ?)`, [whItemId, companyId, itemId]
    );
    return whItemId;
}
