import { safeAcademyQuery } from "../../db/pool.js";
import { checkIndicatorText } from "./utils/academyIndicator.js";
import { parseSikapIndicatorInput } from "./utils/academySikap.js";

const MAX_NAME_LENGTH = 200;

/** Nama kriteria: wajib, maksimal 200 karakter, tidak boleh kembar (huruf besar kecil dianggap sama). Mengembalikan pesan error atau null. */
async function checkName(name, exceptId = 0) {
  if (!name) return "Nama kriteria wajib diisi";
  if (name.length > MAX_NAME_LENGTH) return `Nama kriteria maksimal ${MAX_NAME_LENGTH} karakter`;
  const [same] = await safeAcademyQuery(`SELECT id FROM mst_sikap_criterion WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`, [name, exceptId]);
  return same.length ? "Kriteria dengan nama itu sudah ada" : null;
}

export const getSikapCriteria = async (_req, res) => {
  try {
    const [rows] = await safeAcademyQuery(`SELECT id, name, is_active FROM mst_sikap_criterion ORDER BY is_active DESC, id ASC`);
    const [indicators] = await safeAcademyQuery(
      `SELECT id, criterion_id, indicator_text, level_1, level_2, level_3, level_4, is_active FROM mst_sikap_indicator ORDER BY sort_order, id`
    );
    res.json({
      data: rows.map((r) => ({
        ...r,
        is_active: Boolean(r.is_active),
        indicators: indicators
          .filter((i) => i.criterion_id === r.id)
          .map((i) => ({
            id: i.id,
            indicator_text: i.indicator_text,
            levels: i.level_1 ? [i.level_1, i.level_2, i.level_3, i.level_4] : null,
            is_active: Boolean(i.is_active),
          })),
      })),
    });
  } catch (err) {
    console.error("getSikapCriteria error:", err);
    res.status(500).json({ message: "Gagal memuat kriteria sikap" });
  }
};

export const createSikapCriterion = async (req, res) => {
  try {
    const name = String(req.body.name ?? "").trim();
    const problem = await checkName(name);
    if (problem) return res.status(400).json({ message: problem });

    const [result] = await safeAcademyQuery(`INSERT INTO mst_sikap_criterion (name, created_by) VALUES (?, ?)`, [
      name,
      req.session.employeeId,
    ]);
    res.status(201).json({ id: result.insertId, message: "Kriteria sikap ditambahkan" });
  } catch (err) {
    console.error("createSikapCriterion error:", err);
    res.status(500).json({ message: "Gagal menambah kriteria sikap" });
  }
};

export const updateSikapCriterion = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(`SELECT id, name, is_active FROM mst_sikap_criterion WHERE id = ?`, [req.params.id]);
    if (!current) return res.status(404).json({ message: "Kriteria sikap tidak ditemukan" });

    const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
    const problem = await checkName(name, current.id);
    if (problem) return res.status(400).json({ message: problem });
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;

    await safeAcademyQuery(`UPDATE mst_sikap_criterion SET name = ?, is_active = ? WHERE id = ?`, [name, isActive, current.id]);
    res.json({ message: "Kriteria sikap diperbarui" });
  } catch (err) {
    console.error("updateSikapCriterion error:", err);
    res.status(500).json({ message: "Gagal memperbarui kriteria sikap" });
  }
};

// Kriteria yang sudah dipakai indikator mentor tidak boleh dihapus, cukup dinonaktifkan.
export const deleteSikapCriterion = async (req, res) => {
  try {
    const [[usage]] = await safeAcademyQuery(
      `SELECT (SELECT COUNT(*) FROM mst_mentor_indicator WHERE sikap_criterion_id = ?)
            + (SELECT COUNT(*) FROM mst_sikap_indicator WHERE criterion_id = ?) AS n`,
      [req.params.id, req.params.id]
    );
    if (usage.n > 0) return res.status(400).json({ message: "Kriteria sudah dipakai, nonaktifkan saja" });

    const [result] = await safeAcademyQuery(`DELETE FROM mst_sikap_criterion WHERE id = ?`, [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Kriteria sikap tidak ditemukan" });
    res.json({ message: "Kriteria sikap dihapus" });
  } catch (err) {
    console.error("deleteSikapCriterion error:", err);
    res.status(500).json({ message: "Gagal menghapus kriteria sikap" });
  }
};

export const createSikapIndicator = async (req, res) => {
  try {
    const [[criterion]] = await safeAcademyQuery(`SELECT id FROM mst_sikap_criterion WHERE id = ?`, [req.params.id]);
    if (!criterion) return res.status(404).json({ message: "Kriteria sikap tidak ditemukan" });

    const parsed = parseSikapIndicatorInput(req.body.indicator_text);
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const { text, levels } = parsed;
    const problem = await checkIndicatorText("mst_sikap_indicator", "criterion_id", criterion.id, text);
    if (problem) return res.status(400).json({ message: problem });

    const [[{ next }]] = await safeAcademyQuery(
      `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM mst_sikap_indicator WHERE criterion_id = ?`,
      [criterion.id]
    );
    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_sikap_indicator (criterion_id, indicator_text, level_1, level_2, level_3, level_4, sort_order, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [criterion.id, text, ...levels, next, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId, message: "Indikator ditambahkan" });
  } catch (err) {
    console.error("createSikapIndicator error:", err);
    res.status(500).json({ message: "Gagal menambah indikator" });
  }
};

export const updateSikapIndicator = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(`SELECT id, criterion_id, indicator_text, level_1, level_2, level_3, level_4, is_active FROM mst_sikap_indicator WHERE id = ?`, [
      req.params.id,
    ]);
    if (!current) return res.status(404).json({ message: "Indikator tidak ditemukan" });

    // Hanya is_active yang dikirim: teks dan uraian tidak disentuh.
    let text = current.indicator_text;
    let levels = [current.level_1, current.level_2, current.level_3, current.level_4];
    if (req.body.indicator_text !== undefined) {
      const parsed = parseSikapIndicatorInput(req.body.indicator_text);
      if (parsed.error) return res.status(400).json({ message: parsed.error });
      ({ text, levels } = parsed);
    }
    const problem = await checkIndicatorText("mst_sikap_indicator", "criterion_id", current.criterion_id, text, current.id);
    if (problem) return res.status(400).json({ message: problem });
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;

    await safeAcademyQuery(`UPDATE mst_sikap_indicator SET indicator_text = ?, level_1 = ?, level_2 = ?, level_3 = ?, level_4 = ?, is_active = ? WHERE id = ?`, [text, ...levels, isActive, current.id]);
    res.json({ message: "Indikator diperbarui" });
  } catch (err) {
    console.error("updateSikapIndicator error:", err);
    res.status(500).json({ message: "Gagal memperbarui indikator" });
  }
};

// Indikator yang sudah disalin ke training tidak boleh dihapus, cukup dinonaktifkan.
export const deleteSikapIndicator = async (req, res) => {
  try {
    const [[usage]] = await safeAcademyQuery(`SELECT (SELECT COUNT(*) FROM mst_mentor_indicator WHERE sikap_indicator_id = ?) + (SELECT COUNT(*) FROM mst_sm_indicator WHERE sikap_indicator_id = ?) AS n`, [req.params.id, req.params.id]);
    if (usage.n > 0) return res.status(400).json({ message: "Indikator sudah dipakai, nonaktifkan saja" });

    const [result] = await safeAcademyQuery(`DELETE FROM mst_sikap_indicator WHERE id = ?`, [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Indikator tidak ditemukan" });
    res.json({ message: "Indikator dihapus" });
  } catch (err) {
    console.error("deleteSikapIndicator error:", err);
    res.status(500).json({ message: "Gagal menghapus indikator" });
  }
};
