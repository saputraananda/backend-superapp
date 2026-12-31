// Mutasi stok Warehouse (DB utama: tr_wh_stock + tr_wh_log); itemId = mst_wh_item.id.
// Semua perubahan stok gudang WAJIB lewat applyWhMovement agar buku mutasi lengkap.

import { nowWIB } from "../../../utils/timeWIB.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function lockStockRow(conn, warehouseId, itemId) {
    await conn.query(
        `INSERT IGNORE INTO tr_wh_stock (warehouse_id, item_id, qty_current) VALUES (?, ?, 0)`,
        [warehouseId, itemId]
    );
    const [rows] = await conn.query(
        `SELECT id, qty_current FROM tr_wh_stock WHERE warehouse_id = ? AND item_id = ? FOR UPDATE`,
        [warehouseId, itemId]
    );
    return rows[0];
}

/**
 * movement: IN (+qty) | OUT (−qty) | SO (set absolut ke qty) | SELISIH_KIRIM (catatan, stok tetap)
 * Dipanggil di dalam transaksi `conn` (DB utama).
 * @returns {{ qtyBefore, qtyAfter, logId }}
 */
export async function applyWhMovement(conn, {
    warehouseId, itemId, movement, qty, unitPrice = null,
    referenceType = null, referenceId = null, employeeId = null, notes = null, at = null,
}) {
    const stock = await lockStockRow(conn, warehouseId, itemId);
    const before = r2(stock.qty_current);
    const amount = r2(qty);
    let after = before;
    let logQty = Math.abs(amount);
    if (movement === "IN") after = r2(before + amount);
    else if (movement === "OUT") after = r2(before - amount);
    else if (movement === "SO") { after = amount; logQty = r2(Math.abs(after - before)); }
    else if (movement !== "SELISIH_KIRIM") throw new Error(`movement tidak valid: ${movement}`);

    if (after !== before) {
        await conn.query(`UPDATE tr_wh_stock SET qty_current = ? WHERE id = ?`, [after, stock.id]);
    }
    const [log] = await conn.query(
        `INSERT INTO tr_wh_log
            (warehouse_id, item_id, movement, qty, qty_before, qty_after, unit_price,
             reference_type, reference_id, employee_id, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [warehouseId, itemId, movement, logQty, before, after, unitPrice,
         referenceType, referenceId, employeeId, notes, at || nowWIB()]
    );
    return { qtyBefore: before, qtyAfter: after, logId: log.insertId };
}
