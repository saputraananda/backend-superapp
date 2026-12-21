import { academyPool, safeAcademyQuery } from "../../db/pool.js";
import { embedUrl, parseDriveLink, validateVideoInput } from "./utils/academyLibrary.js";

const toVideo = (row) => ({ ...row, is_active: Boolean(row.is_active), embed_url: embedUrl(row.drive_file_id) });

export const getLibraryVideos = async (_req, res) => {
  try {
    const [rows] = await safeAcademyQuery(
      `SELECT v.id, v.title, v.drive_url, v.drive_file_id, v.duration_seconds, v.is_active,
              (SELECT COUNT(*) FROM mst_training_video tv WHERE tv.video_id = v.id) AS training_count
       FROM mst_library_video v ORDER BY v.is_active DESC, v.title, v.id`
    );
    res.json({ data: rows.map(toVideo) });
  } catch (err) {
    console.error("getLibraryVideos error:", err);
    res.status(500).json({ message: "Gagal memuat library" });
  }
};

export const createLibraryVideo = async (req, res) => {
  const problem = validateVideoInput(req.body);
  if (problem) return res.status(400).json({ message: problem });
  try {
    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_library_video (title, drive_url, drive_file_id, duration_seconds, created_by) VALUES (?, ?, ?, ?, ?)`,
      [req.body.title.trim(), req.body.drive_url.trim(), parseDriveLink(req.body.drive_url).fileId, Number(req.body.duration_seconds), req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    console.error("createLibraryVideo error:", err);
    res.status(500).json({ message: "Gagal menambah video" });
  }
};

export const updateLibraryVideo = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(
      `SELECT id, title, drive_url, duration_seconds, is_active FROM mst_library_video WHERE id = ?`,
      [req.params.id]
    );
    if (!current) return res.status(404).json({ message: "Video tidak ditemukan" });

    const next = {
      title: req.body.title ?? current.title,
      drive_url: req.body.drive_url ?? current.drive_url,
      duration_seconds: req.body.duration_seconds ?? current.duration_seconds,
    };
    const problem = validateVideoInput(next);
    if (problem) return res.status(400).json({ message: problem });
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;

    await safeAcademyQuery(
      `UPDATE mst_library_video SET title = ?, drive_url = ?, drive_file_id = ?, duration_seconds = ?, is_active = ? WHERE id = ?`,
      [next.title.trim(), next.drive_url.trim(), parseDriveLink(next.drive_url).fileId, Number(next.duration_seconds), isActive, current.id]
    );
    res.json({ message: "Video diperbarui" });
  } catch (err) {
    console.error("updateLibraryVideo error:", err);
    res.status(500).json({ message: "Gagal memperbarui video" });
  }
};

/** Hanya video yang belum pernah dipakai training, batch, atau peserta yang boleh dihapus. */
export const deleteLibraryVideo = async (req, res) => {
  try {
    const [[usage]] = await safeAcademyQuery(
      `SELECT (SELECT COUNT(*) FROM mst_training_video WHERE video_id = ?)
            + (SELECT COUNT(*) FROM tr_batch_video WHERE video_id = ?)
            + (SELECT COUNT(*) FROM tr_participant_video WHERE video_id = ?) AS used`,
      [req.params.id, req.params.id, req.params.id]
    );
    if (usage.used > 0) return res.status(400).json({ message: "Video sudah dipakai, nonaktifkan saja" });

    const [result] = await safeAcademyQuery(`DELETE FROM mst_library_video WHERE id = ?`, [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Video tidak ditemukan" });
    res.json({ message: "Video dihapus" });
  } catch (err) {
    console.error("deleteLibraryVideo error:", err);
    res.status(500).json({ message: "Gagal menghapus video" });
  }
};

export const getTrainingVideos = async (req, res) => {
  try {
    const [rows] = await safeAcademyQuery(
      `SELECT v.id, v.title, v.duration_seconds, v.is_active FROM mst_training_video tv
       JOIN mst_library_video v ON v.id = tv.video_id WHERE tv.training_id = ? ORDER BY tv.sort_order, tv.id`,
      [req.params.id]
    );
    res.json({ data: rows.map((r) => ({ ...r, is_active: Boolean(r.is_active) })) });
  } catch (err) {
    console.error("getTrainingVideos error:", err);
    res.status(500).json({ message: "Gagal memuat video training" });
  }
};

/** Body { video_ids }: video aktif, tanpa duplikat. Hanya batch yang dibuat sesudahnya yang memakai daftar ini. */
export const setTrainingVideos = async (req, res) => {
  const ids = req.body.video_ids;
  if (!Array.isArray(ids) || !ids.every(Number.isInteger) || new Set(ids).size !== ids.length) {
    return res.status(400).json({ message: "Video tidak valid" });
  }
  const conn = await academyPool.getConnection();
  try {
    const [[training]] = await conn.query(`SELECT id FROM mst_training WHERE id = ?`, [req.params.id]);
    if (!training) return res.status(404).json({ message: "Training tidak ditemukan" });
    if (ids.length) {
      const [valid] = await conn.query(`SELECT id FROM mst_library_video WHERE id IN (?) AND is_active = 1`, [ids]);
      if (valid.length !== ids.length) return res.status(400).json({ message: "Video harus aktif dan ada di library" });
    }

    await conn.beginTransaction();
    await conn.query(`DELETE FROM mst_training_video WHERE training_id = ?`, [training.id]);
    for (const [order, videoId] of ids.entries()) {
      await conn.query(`INSERT INTO mst_training_video (training_id, video_id, sort_order, created_by) VALUES (?, ?, ?, ?)`, [
        training.id,
        videoId,
        order,
        req.session.employeeId,
      ]);
    }
    await conn.commit();
    res.json({ message: "Video training tersimpan" });
  } catch (err) {
    await conn.rollback();
    console.error("setTrainingVideos error:", err);
    res.status(500).json({ message: "Gagal menyimpan video training" });
  } finally {
    conn.release();
  }
};
