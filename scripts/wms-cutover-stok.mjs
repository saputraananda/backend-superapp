// Cutover stok outlet Waschen ke model WMS (Tahap 5, agent/WarehouseWaschen.md bagian F.4).
// Mencatat qty_current setiap baris stok aktif sebagai tr_stock_count source 'migrasi'
// = Stok Awal pertama. Angka stok TIDAK diubah, tidak ada data yang dihapus. Aman diulang
// (baris yang sudah punya hitung stok dilewati).
//
//   node scripts/wms-cutover-stok.mjs            → simulasi + CSV selisih (tanpa menulis)
//   node scripts/wms-cutover-stok.mjs --apply    → tulis
//
// CSV membandingkan qty_current (yang dipakai) dengan "Sisa" hitungan lama POS
// (qty_opening − pemakaian sejak period_start), supaya selisih lama bisa dicek.

import "dotenv/config";
import fs from "fs";
import os from "os";
import path from "path";
import { myWaschenPool } from "../db/pool.js";
import { whSchemaReady } from "../controllers/Warehouse/utils/whSchema.js";
import { nowWIB } from "../utils/timeWIB.js";

const APPLY = process.argv.includes("--apply");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

await whSchemaReady;
const [rows] = await myWaschenPool.query(
    `SELECT s.outlet_id, o.name AS outlet, s.item_id, i.name AS item, s.qty_current, s.qty_opening, s.period_start,
            s.qty_opening - COALESCE((
              SELECT SUM(x.qty_used) FROM tr_stock_opname x
              WHERE x.outlet_id = s.outlet_id AND x.item_id = s.item_id
                AND x.usage_date >= COALESCE(s.period_start, DATE_FORMAT(CURDATE(), '%Y-%m-01'))
            ), 0) AS sisa_lama,
            EXISTS(SELECT 1 FROM tr_stock_count c
                   WHERE c.location_type = 'outlet' AND c.location_id = s.outlet_id AND c.item_id = s.item_id) AS has_count
     FROM tr_inventory_stock s
     JOIN mst_inventory_item i ON i.id = s.item_id
     LEFT JOIN mst_outlet o ON o.id = s.outlet_id
     WHERE s.is_active = 1
     ORDER BY s.outlet_id, i.name`
);

const todo = rows.filter((r) => !Number(r.has_count));
const diff = rows.filter((r) => Math.abs(r2(r.qty_current) - r2(r.sisa_lama)) > 0.001);
const csv = ["outlet,item,qty_current (dipakai),sisa_lama_pos,selisih"]
    .concat(diff.map((r) => [r.outlet, `"${String(r.item).replace(/"/g, '""')}"`, r2(r.qty_current), r2(r.sisa_lama),
        r2(r.qty_current - r.sisa_lama)].join(",")))
    .join("\n");
const csvPath = path.join(os.tmpdir(), `wms-cutover-selisih-${nowWIB().slice(0, 10)}.csv`);
fs.writeFileSync(csvPath, csv);

console.log(`Baris stok aktif      : ${rows.length}`);
console.log(`Belum punya hitung    : ${todo.length} (akan dicatat sebagai saldo awal)`);
console.log(`Beda dgn Sisa lama POS: ${diff.length} → ${csvPath}`);

if (!APPLY) {
    console.log("\nSimulasi saja. Jalankan dengan --apply untuk menulis.");
    process.exit(0);
}

const at = nowWIB();
const NOTE = "Saldo awal sistem baru (WMS)";
const conn = await myWaschenPool.getConnection();
try {
    await conn.beginTransaction();
    // Massal (2 query) — sama dengan setOutletStock source 'migrasi' per baris, tanpa mengubah qty_current
    const [ins] = await conn.query(
        `INSERT INTO tr_stock_count
            (location_type, location_id, item_id, qty_counted, qty_system_before, source, employee_id, counted_at, notes)
         SELECT 'outlet', s.outlet_id, s.item_id, s.qty_current, s.qty_current, 'migrasi', NULL, ?, ?
         FROM tr_inventory_stock s
         WHERE s.is_active = 1
           AND NOT EXISTS (SELECT 1 FROM tr_stock_count c
                           WHERE c.location_type = 'outlet' AND c.location_id = s.outlet_id AND c.item_id = s.item_id)`,
        [at, NOTE]
    );
    await conn.query(
        `INSERT INTO tr_inventory_log
            (outlet_id, item_id, stock_id, movement_type, qty, qty_before, qty_after, employee_id, reference_type, reference_id, notes, created_at)
         SELECT c.location_id, c.item_id, s.id, 'Adjust', 0, c.qty_counted, c.qty_counted, NULL, 'migrasi', c.id, ?, ?
         FROM tr_stock_count c
         JOIN tr_inventory_stock s ON s.outlet_id = c.location_id AND s.item_id = c.item_id
         WHERE c.location_type = 'outlet' AND c.source = 'migrasi' AND c.counted_at = ?`,
        [NOTE, at, at]
    );
    await conn.commit();
    console.log(`Selesai: ${ins.affectedRows} saldo awal dicatat (${at} WIB).`);
    console.log(`Rollback: DELETE FROM tr_inventory_log WHERE reference_type='migrasi' AND created_at='${at}';`);
    console.log(`          DELETE FROM tr_stock_count WHERE source='migrasi' AND counted_at='${at}';`);
} catch (err) {
    await conn.rollback().catch(() => {});
    console.error("Gagal, tidak ada yang ditulis:", err.message);
    process.exitCode = 1;
} finally {
    conn.release();
    process.exit();
}
