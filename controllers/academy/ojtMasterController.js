import { safeAcademyQuery } from "../../db/pool.js";

const MAX_NAME_LENGTH = 150;

const validName = (value, label) => {
  const name = String(value ?? "").trim();
  if (!name) return { error: `Nama ${label} wajib diisi` };
  if (name.length > MAX_NAME_LENGTH) return { error: `Nama ${label} maksimal ${MAX_NAME_LENGTH} karakter` };
  return { name };
};

// ─── Master OJT ───────────────────────────────────────────────────────────

export const getOjtMasters = async (_req, res) => {
  try {
    const [rows] = await safeAcademyQuery(
      `SELECT m.id, m.name, m.is_active,
              (SELECT COUNT(*) FROM mst_ojt_criterion c WHERE c.master_id = m.id) AS type_count,
              (SELECT COUNT(*) FROM tr_ojt_batch b JOIN mst_ojt_criterion c ON c.id = b.criterion_id WHERE c.master_id = m.id) AS batch_count
       FROM mst_ojt_master m
       ORDER BY m.is_active DESC, m.name ASC`
    );
    res.json({ data: rows });
  } catch (err) {
    console.error("getOjtMasters error:", err);
    res.status(500).json({ message: "Gagal memuat master OJT" });
  }
};

export const createOjtMaster = async (req, res) => {
  const { name, error } = validName(req.body.name, "master");
  if (error) return res.status(400).json({ message: error });

  try {
    const [[duplicate]] = await safeAcademyQuery(`SELECT id FROM mst_ojt_master WHERE name = ?`, [name]);
    if (duplicate) return res.status(400).json({ message: "Nama master sudah dipakai" });

    const [result] = await safeAcademyQuery(`INSERT INTO mst_ojt_master (name, created_by) VALUES (?, ?)`, [
      name,
      req.session.employeeId,
    ]);
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    console.error("createOjtMaster error:", err);
    res.status(500).json({ message: "Gagal membuat master OJT" });
  }
};

export const updateOjtMaster = async (req, res) => {
  const { name, error } = validName(req.body.name, "master");
  if (error) return res.status(400).json({ message: error });

  try {
    const [[duplicate]] = await safeAcademyQuery(`SELECT id FROM mst_ojt_master WHERE name = ? AND id <> ?`, [name, req.params.id]);
    if (duplicate) return res.status(400).json({ message: "Nama master sudah dipakai" });

    const [result] = await safeAcademyQuery(`UPDATE mst_ojt_master SET name = ?, is_active = ? WHERE id = ?`, [
      name,
      req.body.is_active ? 1 : 0,
      req.params.id,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Master tidak ditemukan" });
    res.json({ message: "Master diperbarui" });
  } catch (err) {
    console.error("updateOjtMaster error:", err);
    res.status(500).json({ message: "Gagal memperbarui master OJT" });
  }
};

export const deleteOjtMaster = async (req, res) => {
  try {
    const [[master]] = await safeAcademyQuery(`SELECT id FROM mst_ojt_master WHERE id = ?`, [req.params.id]);
    if (!master) return res.status(404).json({ message: "Master tidak ditemukan" });

    const [[{ n }]] = await safeAcademyQuery(`SELECT COUNT(*) AS n FROM mst_ojt_criterion WHERE master_id = ?`, [master.id]);
    if (n) return res.status(400).json({ message: "Master sudah punya jenis, nonaktifkan saja" });

    await safeAcademyQuery(`DELETE FROM mst_ojt_master WHERE id = ?`, [master.id]);
    res.json({ message: "Master dihapus" });
  } catch (err) {
    console.error("deleteOjtMaster error:", err);
    res.status(500).json({ message: "Gagal menghapus master OJT" });
  }
};
