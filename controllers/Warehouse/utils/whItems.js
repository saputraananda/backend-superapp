// Katalog item per unit bisnis. Baru Waschen Laundry (my_waschen.mst_inventory_item);
// IKM & Cleanox menyusul (master item sendiri).

import { safeMyWaschenQuery } from "../../../db/pool.js";
import { COMPANY } from "./whSchema.js";

export const SUPPORTED_ITEM_COMPANIES = [COMPANY.WASCHEN];

/**
 * Item inventory Waschen (+ satuan). ids = null → semua item aktif.
 * @returns {Promise<Array<{id, code, name, unit, is_active}>>}
 */
export async function getWaschenItems(ids = null, { includeInactive = false } = {}) {
    if (Array.isArray(ids) && !ids.length) return [];
    const where = [];
    const params = [];
    if (Array.isArray(ids)) { where.push("i.id IN (?)"); params.push(ids); }
    if (!includeInactive) where.push("i.is_active = 1");
    const [rows] = await safeMyWaschenQuery(
        `SELECT i.id, i.code, i.name, i.is_active,
                COALESCE(u.symbol, u.name) AS unit
         FROM mst_inventory_item i
         LEFT JOIN mst_unit u ON u.id = i.unit_id
         ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
         ORDER BY i.name`,
        params
    );
    return rows;
}

/** Map<item_id, item> untuk company tertentu. */
export async function getItemMap(companyId, ids) {
    if (Number(companyId) !== COMPANY.WASCHEN) return new Map();
    const rows = await getWaschenItems(ids, { includeInactive: true });
    return new Map(rows.map((r) => [Number(r.id), r]));
}
