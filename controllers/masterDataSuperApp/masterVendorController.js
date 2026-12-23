import { safeQuery, safeMyWaschenQuery, safeCleanoxQuery } from "../../db/pool.js";

/**
 * CRUD master vendor — satu logika untuk tiap unit bisnis (tabel `mst_vendor`, kolom sama):
 *   Warehouse Alora → DB utama (waschen) — juga dipakai Pengajuan Alora & Training
 *   Waschen Laundry → DB myWaschen
 *   PT Cleanox Alora Indonesia → DB cleanox
 * IKM punya ikm.mst_vendor_ikm sendiri (controller IKM).
 */
function generateId() {
  // tabel mst_vendor tidak pakai AUTO_INCREMENT
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return Number(ts.slice(-4) + rand.charCodeAt(0).toString().padStart(3, "0"));
}

export function makeVendorController(q) {
  const getAll = async (req, res) => {
    try {
      const [rows] = await q(`SELECT * FROM mst_vendor ORDER BY nama_vendor ASC`);
      res.json({ vendors: rows });
    } catch (err) { res.status(500).json({ message: err.message }); }
  };

  const getById = async (req, res) => {
    try {
      const [rows] = await q(`SELECT * FROM mst_vendor WHERE id = ?`, [req.params.id]);
      if (!rows.length) return res.status(404).json({ message: "Vendor tidak ditemukan" });
      res.json({ vendor: rows[0] });
    } catch (err) { res.status(500).json({ message: err.message }); }
  };

  const create = async (req, res) => {
    const { nama_vendor, kategori, alamat, kontak_person, no_telepon_1, no_telepon_2, email, status, catatan_tambahan, pengiriman } = req.body;
    if (!nama_vendor?.trim()) return res.status(400).json({ message: "Nama vendor wajib diisi" });
    if (!kategori?.trim()) return res.status(400).json({ message: "Kategori wajib diisi" });
    try {
      const id = generateId();
      await q(
        `INSERT INTO mst_vendor (id, nama_vendor, kategori, alamat, kontak_person, no_telepon_1, no_telepon_2, email, status, catatan_tambahan, pengiriman)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, nama_vendor.trim(), kategori.trim(), alamat || null, kontak_person || null, no_telepon_1 || null, no_telepon_2 || null, email || null, status || "AKTIF", catatan_tambahan || null, pengiriman || null]
      );
      res.status(201).json({ message: "Vendor berhasil ditambahkan", id });
    } catch (err) { res.status(500).json({ message: err.message }); }
  };

  const update = async (req, res) => {
    const { nama_vendor, kategori, alamat, kontak_person, no_telepon_1, no_telepon_2, email, status, catatan_tambahan, pengiriman } = req.body;
    if (!nama_vendor?.trim()) return res.status(400).json({ message: "Nama vendor wajib diisi" });
    if (!kategori?.trim()) return res.status(400).json({ message: "Kategori wajib diisi" });
    try {
      await q(
        `UPDATE mst_vendor SET nama_vendor = ?, kategori = ?, alamat = ?, kontak_person = ?, no_telepon_1 = ?, no_telepon_2 = ?, email = ?, status = ?, catatan_tambahan = ?, pengiriman = ? WHERE id = ?`,
        [nama_vendor.trim(), kategori.trim(), alamat || null, kontak_person || null, no_telepon_1 || null, no_telepon_2 || null, email || null, status || "AKTIF", catatan_tambahan || null, pengiriman || null, req.params.id]
      );
      res.json({ message: "Vendor berhasil diperbarui" });
    } catch (err) { res.status(500).json({ message: err.message }); }
  };

  const remove = async (req, res) => {
    try {
      await q(`DELETE FROM mst_vendor WHERE id = ?`, [req.params.id]);
      res.json({ message: "Vendor berhasil dihapus" });
    } catch (err) { res.status(500).json({ message: err.message }); }
  };

  return { getAll, getById, create, update, remove };
}

// Warehouse Alora (DB utama) — route /vendors
export const { getAll, getById, create, update, remove } = makeVendorController(safeQuery);
// Waschen Laundry (myWaschen) — route /warehouse/waschen/vendors
export const waschenVendor = makeVendorController(safeMyWaschenQuery);
// PT Cleanox Alora Indonesia (DB cleanox) — route /warehouse/cleanox/vendors
export const cleanoxVendor = makeVendorController(safeCleanoxQuery);
