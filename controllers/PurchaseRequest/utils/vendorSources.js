/**
 * Vendor Pengajuan Alora bisa dipilih dari master vendor tiap unit bisnis (2026-12-23):
 *   alora   → DB utama mst_vendor (Warehouse Alora) — default untuk data lama (vendor_source NULL)
 *   waschen → myWaschen.mst_vendor
 *   ikm     → ikm.mst_vendor_ikm
 *   cleanox → cleanox mst_vendor (bila tabel belum ada → dilewati)
 * ID antar tabel bisa sama, jadi tr_purchase_request menyimpan vendor_id + vendor_source.
 */
import { safeQuery, safeMyWaschenQuery, safeIKMQuery, safeCleanoxQuery } from "../../../db/pool.js";

const ACTIVE = "(status IS NULL OR UPPER(status) IN ('AKTIF','ACTIVE','1'))";

export const VENDOR_SOURCES = {
  alora: { label: "Warehouse Alora", q: safeQuery, table: "mst_vendor" },
  waschen: { label: "Waschen Laundry", q: safeMyWaschenQuery, table: "mst_vendor" },
  ikm: { label: "PT Intersolusi Karya Mandiri", q: safeIKMQuery, table: "mst_vendor_ikm" },
  cleanox: { label: "PT Cleanox Alora Indonesia", q: safeCleanoxQuery, table: "mst_vendor" },
};

export const normalizeVendorSource = (v) => (VENDOR_SOURCES[v] ? v : "alora");

/** Semua vendor aktif dari semua unit: [{ key, vendor_id, vendor_source, unit_label, nama_vendor, kategori }] */
export async function listAllVendors() {
  const out = [];
  for (const [source, s] of Object.entries(VENDOR_SOURCES)) {
    try {
      const [rows] = await s.q(`SELECT id, nama_vendor, kategori FROM ${s.table} WHERE ${ACTIVE} ORDER BY nama_vendor`);
      for (const r of rows) {
        out.push({ key: `${source}:${r.id}`, vendor_id: r.id, vendor_source: source, unit_label: s.label, nama_vendor: r.nama_vendor, kategori: r.kategori });
      }
    } catch (err) {
      if (err?.code !== "ER_NO_SUCH_TABLE") console.error(`[vendorSources] ${source}:`, err.message);
    }
  }
  return out;
}

/** Detail vendor (nama, alamat, telepon) dari unit asalnya; null bila tidak ada. */
export async function getVendor(source, id) {
  if (!id) return null;
  const s = VENDOR_SOURCES[normalizeVendorSource(source)];
  try {
    const [rows] = await s.q(`SELECT id, nama_vendor, alamat, no_telepon_1 FROM ${s.table} WHERE id = ?`, [id]);
    return rows[0] || null;
  } catch {
    return null;
  }
}
