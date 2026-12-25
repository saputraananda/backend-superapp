// Stok outlet Waschen — model WMS (agent/WarehouseWaschen.md bagian B, Tahap 5).
//   tr_inventory_stock.qty_current = stok terkini (qty_opening / period_start tidak dipakai lagi)
//   Set / SO  : tr_stock_count (location outlet) + tr_inventory_log Adjust
//   Masuk     : tr_inventory_log In (barang diterima / koreksi)
// Logika yang sama ada di POS (api/utils/outletStock.js) dan Mobile (api/utils/outletStock.js).

import { nowWIB } from "../../../utils/timeWIB.js";

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/** Kunci baris stok outlet (dibuat bila belum ada). */
export async function lockOutletStock(conn, outletId, itemId) {
    await conn.query(
        `INSERT IGNORE INTO tr_inventory_stock (outlet_id, item_id, qty_opening, qty_current, min_stock, par_stock, is_active)
         VALUES (?, ?, 0, 0, 0, 0, 1)`,
        [outletId, itemId]
    );
    const [rows] = await conn.query(
        `SELECT id, qty_current FROM tr_inventory_stock WHERE outlet_id = ? AND item_id = ? FOR UPDATE`,
        [outletId, itemId]
    );
    return rows[0];
}

/**
 * Set stok outlet ke angka hitung fisik.
 * source: 'outlet' (Set POS/Mobile) | 'management' (SO Management) | 'migrasi' (saldo awal sistem baru)
 */
export async function setOutletStock(conn, {
    outletId, itemId, qty, employeeId = null, source = "management", notes = null, photoUrl = null, at = null,
}) {
    const when = at || nowWIB();
    const stock = await lockOutletStock(conn, outletId, itemId);
    const before = r2(stock.qty_current);
    const after = r2(qty);
    const [count] = await conn.query(
        `INSERT INTO tr_stock_count
            (location_type, location_id, item_id, qty_counted, qty_system_before, source, employee_id, counted_at, notes, photo_url)
         VALUES ('outlet', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [outletId, itemId, after, before, source, employeeId, when, notes, photoUrl]
    );
    await conn.query(
        `UPDATE tr_inventory_stock SET qty_current = ?, updated_at = NOW() WHERE id = ?`,
        [after, stock.id]
    );
    const refType = source === "management" ? "so_management" : source === "migrasi" ? "migrasi" : "set";
    await conn.query(
        `INSERT INTO tr_inventory_log
            (outlet_id, item_id, stock_id, movement_type, qty, qty_before, qty_after, employee_id, reference_type, reference_id, notes, created_at)
         VALUES (?, ?, ?, 'Adjust', ?, ?, ?, ?, ?, ?, ?, ?)`,
        [outletId, itemId, stock.id, r2(Math.abs(after - before)), before, after, employeeId, refType, count.insertId, notes, when]
    );
    return { qtyBefore: before, qtyAfter: after, countId: count.insertId };
}

/**
 * Tambah / kurangi stok outlet (barang masuk, koreksi manual).
 * direction 'In' menambah, 'Out' mengurangi. Masuk ke kolom Stock In laporan periode.
 */
export async function moveOutletStock(conn, {
    outletId, itemId, qty, direction = "In", employeeId = null, referenceType = "koreksi", referenceId = null, notes = null, at = null,
}) {
    const when = at || nowWIB();
    const stock = await lockOutletStock(conn, outletId, itemId);
    const before = r2(stock.qty_current);
    const amount = r2(Math.abs(qty));
    const after = r2(direction === "Out" ? before - amount : before + amount);
    await conn.query(
        `UPDATE tr_inventory_stock SET qty_current = ?, updated_at = NOW() WHERE id = ?`,
        [after, stock.id]
    );
    await conn.query(
        `INSERT INTO tr_inventory_log
            (outlet_id, item_id, stock_id, movement_type, qty, qty_before, qty_after, employee_id, reference_type, reference_id, notes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [outletId, itemId, stock.id, direction === "Out" ? "Out" : "In", amount, before, after, employeeId, referenceType, referenceId, notes, when]
    );
    return { qtyBefore: before, qtyAfter: after };
}
