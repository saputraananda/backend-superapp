/**
 * Hapus sisa menu "Operational Control" (2026-12-23). Kode frontend/backend sudah dihapus.
 *   1. Kartu Portal: mst_apps href /operational-alora-group
 *   2. Tabel tr_report_leader_waschen (laporan Chemical Leader) → backup JSON + SQL, lalu DROP
 *   3. Foto <UPLOAD BASE>/buktiLO → dipindah ke folder backup (tidak dihapus permanen)
 *
 *   node scripts/hapus-operational-control.mjs                      → dry run (hanya menampilkan)
 *   node scripts/hapus-operational-control.mjs --apply              → jalankan
 *   --backup-dir=<folder>  lokasi backup (default: <storage>/backup_hapus_operational_control_<tgl>,
 *                          di luar folder assets publik)
 * Aman dijalankan ulang: langkah yang sudah selesai dilewati.
 */
import "dotenv/config";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { safeQuery } from "../db/pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const apply = process.argv.includes("--apply");
const isProd = process.env.NODE_ENV === "production";
const ASSETS = isProd
  ? process.env.UPLOAD_BASE_DIR || "/home/u420573163/domains/api.waschenalora.com/storage/assets/"
  : path.join(__dirname, "..", "assets");
const stamp = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10).replace(/-/g, "");
const argDir = process.argv.find((a) => a.startsWith("--backup-dir="))?.split("=").slice(1).join("=");
const BACKUP = path.resolve(argDir || path.join(ASSETS, "..", `backup_hapus_operational_control_${stamp}`));
const TABLE = "tr_report_leader_waschen";
const PHOTO_DIR = path.join(ASSETS, "buktiLO");

const sqlVal = (v) => (v == null ? "NULL" : typeof v === "number" ? String(v)
  : `'${String(v instanceof Date ? v.toISOString().slice(0, 19).replace("T", " ") : typeof v === "object" ? JSON.stringify(v) : v).replace(/\\/g, "\\\\").replace(/'/g, "''")}'`);

console.log(`Mode: ${apply ? "APPLY" : "dry run"} · env ${isProd ? "production" : "dev"}`);
console.log(`Backup ke: ${BACKUP}\n`);
if (apply) fs.mkdirSync(BACKUP, { recursive: true });

// 1. Kartu Portal
const [apps] = await safeQuery("SELECT * FROM mst_apps WHERE href = '/operational-alora-group'");
console.log(`1. mst_apps: ${apps.length} baris`);
if (apps.length && apply) {
  const cols = Object.keys(apps[0]);
  fs.writeFileSync(path.join(BACKUP, "rollback_mst_apps.sql"),
    apps.map((r) => `INSERT INTO mst_apps (${cols.join(", ")}) VALUES (${cols.map((c) => sqlVal(r[c])).join(", ")});`).join("\n") + "\n");
  await safeQuery("DELETE FROM mst_apps WHERE href = '/operational-alora-group'");
  console.log("   dihapus (rollback_mst_apps.sql)");
}

// 2. Tabel
const [[exists]] = await safeQuery(
  "SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [TABLE]);
let photoPaths = [];
if (!exists.n) {
  console.log(`2. ${TABLE}: sudah tidak ada`);
} else {
  const [rows] = await safeQuery(`SELECT * FROM ${TABLE} ORDER BY report_id`);
  const [[agg]] = await safeQuery(`SELECT MIN(visit_date) a, MAX(visit_date) b, MAX(created_at) c FROM ${TABLE}`);
  for (const r of rows) {
    let p = r.photo_paths_json;
    if (typeof p === "string") { try { p = JSON.parse(p); } catch { p = []; } }
    if (Array.isArray(p)) photoPaths.push(...p);
  }
  console.log(`2. ${TABLE}: ${rows.length} laporan, kunjungan ${agg.a} s/d ${agg.b}, terakhir diisi ${agg.c}, ${photoPaths.length} path foto`);
  if (apply) {
    const [[ddl]] = await safeQuery(`SHOW CREATE TABLE ${TABLE}`);
    fs.writeFileSync(path.join(BACKUP, `${TABLE}.json`), JSON.stringify(rows, null, 1));
    const cols = rows.length ? Object.keys(rows[0]) : [];
    fs.writeFileSync(path.join(BACKUP, `rollback_${TABLE}.sql`),
      `${ddl["Create Table"]};\n` + rows.map((r) => `INSERT INTO ${TABLE} (${cols.join(", ")}) VALUES (${cols.map((c) => sqlVal(r[c])).join(", ")});`).join("\n") + "\n");
    await safeQuery(`DROP TABLE ${TABLE}`);
    console.log(`   backup ${TABLE}.json + rollback_${TABLE}.sql, tabel di-DROP`);
  }
}

// 3. Foto
if (!fs.existsSync(PHOTO_DIR)) {
  console.log(`3. Foto: folder ${PHOTO_DIR} sudah tidak ada`);
} else {
  const files = fs.readdirSync(PHOTO_DIR);
  console.log(`3. Foto: ${files.length} file di ${PHOTO_DIR}`);
  if (apply) {
    const dest = path.join(BACKUP, "buktiLO");
    try {
      fs.renameSync(PHOTO_DIR, dest);
    } catch {
      fs.cpSync(PHOTO_DIR, dest, { recursive: true });
      fs.rmSync(PHOTO_DIR, { recursive: true, force: true });
    }
    console.log(`   dipindah ke ${dest}`);
  }
}

if (!apply) console.log("\nDry run. Tambah --apply untuk menjalankan.");
process.exit(0);
