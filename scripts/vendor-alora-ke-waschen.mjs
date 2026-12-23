/**
 * Vendor di DB utama (mst_vendor) sebenarnya milik Waschen Laundry → pindah ke myWaschen, DB utama dikosongkan
 * (DB utama = vendor Warehouse Alora, mulai kosong). 2026-12-23.
 *   1. Vendor DB utama yang belum ada / beda di myWaschen.mst_vendor → disalin (id sama)
 *   2. tr_purchase_request yang memakai vendor tsb (vendor_source NULL/'alora') → vendor_source = 'waschen'
 *   3. Backup mst_vendor DB utama (JSON + SQL rollback) lalu DELETE semua baris
 *   node scripts/vendor-alora-ke-waschen.mjs                   → dry run
 *   node scripts/vendor-alora-ke-waschen.mjs --apply [--backup-dir=<folder>]
 * Kolom tr_purchase_request.vendor_source dibuat otomatis saat SuperApp start — jalankan SETELAH deploy + restart.
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { safeQuery, safeMyWaschenQuery } from "../db/pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apply = process.argv.includes("--apply");
const stamp = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, "");
const argDir = process.argv.find((a) => a.startsWith("--backup-dir="))?.split("=").slice(1).join("=");
const BACKUP = path.resolve(argDir || path.join(__dirname, "..", "..", `backup_vendor_alora_${stamp}`));
const COLS = ["id", "nama_vendor", "kategori", "alamat", "kontak_person", "no_telepon_1", "no_telepon_2", "email", "status", "catatan_tambahan", "pengiriman"];
const key = (r) => COLS.map((c) => r[c] ?? "").join("|");
const sqlVal = (v) => (v == null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`);

const [[col]] = await safeQuery("SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_purchase_request' AND COLUMN_NAME = 'vendor_source'");
if (!col.n) { console.error("Kolom tr_purchase_request.vendor_source belum ada — deploy + restart SuperApp dulu."); process.exit(1); }

const [main] = await safeQuery(`SELECT ${COLS.join(",")} FROM mst_vendor ORDER BY id`);
const [mw] = await safeMyWaschenQuery(`SELECT ${COLS.join(",")} FROM mst_vendor ORDER BY id`);
const mwById = new Map(mw.map((r) => [r.id, r]));
const toCopy = main.filter((r) => !mwById.has(r.id) || key(mwById.get(r.id)) !== key(r));
const conflict = toCopy.filter((r) => mwById.has(r.id));
const [[pr]] = await safeQuery("SELECT COUNT(*) n FROM tr_purchase_request WHERE vendor_id IS NOT NULL AND (vendor_source IS NULL OR vendor_source = 'alora')");

console.log(`Mode ${apply ? "APPLY" : "dry run"} · backup: ${BACKUP}`);
console.log(`1. Vendor DB utama ${main.length}, myWaschen ${mw.length}; disalin ke myWaschen: ${toCopy.length}`, toCopy.map((r) => `${r.id} ${r.nama_vendor}`));
if (conflict.length) console.log(`   PERHATIAN: ${conflict.length} id sama tapi isi beda — isi myWaschen ditimpa dari DB utama`, conflict.map((r) => r.id));
console.log(`2. Pengajuan dengan vendor lama → vendor_source 'waschen': ${pr.n}`);
console.log(`3. Baris mst_vendor DB utama yang dihapus: ${main.length}`);
if (!apply) { console.log("\nDry run. Tambah --apply untuk menjalankan."); process.exit(0); }

fs.mkdirSync(BACKUP, { recursive: true });
fs.writeFileSync(path.join(BACKUP, "main_mst_vendor.json"), JSON.stringify(main, null, 1));
fs.writeFileSync(path.join(BACKUP, "mywaschen_mst_vendor_sebelum.json"), JSON.stringify(mw, null, 1));
const [prIds] = await safeQuery("SELECT pr_id FROM tr_purchase_request WHERE vendor_id IS NOT NULL AND (vendor_source IS NULL OR vendor_source = 'alora')");
fs.writeFileSync(path.join(BACKUP, "rollback.sql"), [
  "-- DB utama: kembalikan vendor",
  ...main.map((r) => `INSERT INTO mst_vendor (${COLS.join(", ")}) VALUES (${COLS.map((c) => sqlVal(r[c])).join(", ")});`),
  "-- DB utama: kembalikan vendor_source pengajuan",
  prIds.length ? `UPDATE tr_purchase_request SET vendor_source = NULL WHERE pr_id IN (${prIds.map((r) => r.pr_id).join(",")});` : "-- (tidak ada)",
  "-- myWaschen: baris yang disalin bisa dikembalikan dari mywaschen_mst_vendor_sebelum.json",
].join("\n") + "\n");

if (toCopy.length) {
  await safeMyWaschenQuery(
    `INSERT INTO mst_vendor (${COLS.join(",")}) VALUES ${toCopy.map(() => `(${COLS.map(() => "?").join(",")})`).join(",")}
     ON DUPLICATE KEY UPDATE ${COLS.slice(1).map((c) => `${c} = VALUES(${c})`).join(", ")}`,
    toCopy.flatMap((r) => COLS.map((c) => r[c] ?? null)));
}
if (prIds.length) await safeQuery(`UPDATE tr_purchase_request SET vendor_source = 'waschen' WHERE pr_id IN (${prIds.map((r) => r.pr_id).join(",")})`);
await safeQuery("DELETE FROM mst_vendor");
console.log(`Selesai: ${toCopy.length} disalin, ${prIds.length} pengajuan → waschen, ${main.length} vendor DB utama dihapus. Backup + rollback.sql di ${BACKUP}`);
process.exit(0);
