import { academyPool, safeAcademyQuery, safeQuery } from "../../db/pool.js";
import { getWaschenEmployees } from "./batchController.js";
import { buildAttendancePhotoUrl } from "../MyWaschen/HRIS/hrisAssetHelpers.js";
import {
  addDays,
  buildSubskillProgress,
  dayAverage,
  ojtPhase,
  scorableDates,
  summarizeCriterion,
  validateSubskillOrder,
  validateSubskillTopic,
} from "./utils/academyOjt.js";

const MAX_NAME_LENGTH = 200;

export const endDateOf = (ojt) => addDays(ojt.start_date, ojt.days - 1);

export async function getToday() {
  const [[row]] = await safeAcademyQuery(`SELECT CURDATE() AS today`);
  return row.today;
}

export async function getNames(employeeIds) {
  if (!employeeIds.length) return new Map();
  const [rows] = await safeQuery(`SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (?)`, [
    [...new Set(employeeIds)],
  ]);
  return new Map(rows.map((r) => [r.employee_id, r.full_name]));
}

/** Sub-skill OJT dikelompokkan per kriteria: Map criterion_id ke id sub-skill. */
export function subskillIdsByCriterion(subskills) {
  const byCriterion = new Map();
  for (const s of subskills) {
    if (!byCriterion.has(s.criterion_id)) byCriterion.set(s.criterion_id, []);
    byCriterion.get(s.criterion_id).push(s.id);
  }
  return byCriterion;
}

/**
 * Jumlah penilaian yang sudah masuk dan totalnya (2 untuk tiap kriteria: hari pertama dan hari terakhir).
 * ojt = { start_date, days }; subskills = baris tr_ojt_subskill OJT itu; scoreRows = baris tr_ojt_score OJT itu.
 */
export function assessmentCounts(ojt, subskills, scoreRows) {
  const byCriterion = subskillIdsByCriterion(subskills);
  const dates = scorableDates(ojt.start_date, ojt.days);
  let scored = 0;
  for (const ids of byCriterion.values()) scored += summarizeCriterion(ids, scoreRows, ...dates).scored_days;
  return { scored_count: scored, total_count: byCriterion.size * 2 };
}

// ─── Master kriteria dan sub-skill ────────────────────────────────────────

export const getOjtCriteria = async (req, res) => {
  try {
    const masterId = Number(req.query.master_id);
    const [rows] = await safeAcademyQuery(
      `SELECT c.id, c.master_id, m.name AS master_name, c.name, c.is_active, c.training_id, t.name AS training_name,
              (SELECT COUNT(*) FROM tr_ojt_batch b WHERE b.criterion_id = c.id) AS batch_count
       FROM mst_ojt_criterion c JOIN mst_ojt_master m ON m.id = c.master_id
       LEFT JOIN mst_training t ON t.id = c.training_id
       ${masterId ? "WHERE c.master_id = ?" : ""} ORDER BY c.is_active DESC, c.name`,
      masterId ? [masterId] : []
    );
    const [subskills] = await safeAcademyQuery(
      `SELECT s.id, s.criterion_id, s.name, s.is_active, s.topic_id, tp.name AS topic_name
       FROM mst_ojt_subskill s LEFT JOIN mst_training_topic tp ON tp.id = s.topic_id
       ORDER BY s.sort_order, s.id`
    );
    res.json({
      data: rows.map((r) => ({
        ...r,
        is_active: Boolean(r.is_active),
        subskills: subskills
          .filter((s) => s.criterion_id === r.id)
          .map((s) => ({ id: s.id, name: s.name, is_active: Boolean(s.is_active), topic_id: s.topic_id, topic_name: s.topic_name })),
      })),
    });
  } catch (err) {
    console.error("getOjtCriteria error:", err);
    res.status(500).json({ message: "Gagal memuat kriteria OJT" });
  }
};

/** Satu jenis OJT. 404 bila tidak ada. */
export const getOjtCriterionById = async (req, res) => {
  try {
    const [[row]] = await safeAcademyQuery(
      `SELECT c.id, c.master_id, m.name AS master_name, c.name, c.is_active, c.training_id, t.name AS training_name,
              (SELECT COUNT(*) FROM tr_ojt_batch b WHERE b.criterion_id = c.id) AS batch_count,
              (SELECT COUNT(*) FROM mst_ojt_subskill s WHERE s.criterion_id = c.id) AS subskill_count
       FROM mst_ojt_criterion c JOIN mst_ojt_master m ON m.id = c.master_id
       LEFT JOIN mst_training t ON t.id = c.training_id WHERE c.id = ?`,
      [req.params.id]
    );
    if (!row) return res.status(404).json({ message: "Jenis tidak ditemukan" });
    res.json({ data: { ...row, is_active: Boolean(row.is_active) } });
  } catch (err) {
    console.error("getOjtCriterionById error:", err);
    res.status(500).json({ message: "Gagal memuat jenis OJT" });
  }
};

/** Nama jenis: wajib, maksimal 200 karakter, tidak boleh kembar di master yang sama (huruf besar kecil dianggap sama). */
async function checkCriterionName(name, masterId, exceptId = 0) {
  if (!name) return "Nama jenis wajib diisi";
  if (name.length > MAX_NAME_LENGTH) return `Nama jenis maksimal ${MAX_NAME_LENGTH} karakter`;
  const [same] = await safeAcademyQuery(
    `SELECT id FROM mst_ojt_criterion WHERE master_id = ? AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
    [masterId, name, exceptId]
  );
  return same.length ? "Jenis dengan nama itu sudah ada di master ini" : null;
}

/** Jenis training yang ditautkan ke jenis OJT: wajib dan harus ada. */
async function checkTrainingId(trainingId) {
  if (!Number.isInteger(trainingId)) return "Jenis training wajib dipilih";
  const [[training]] = await safeAcademyQuery(`SELECT id FROM mst_training WHERE id = ?`, [trainingId]);
  return training ? null : "Jenis training wajib dipilih";
}

export const createOjtCriterion = async (req, res) => {
  try {
    const [[master]] = await safeAcademyQuery(`SELECT id FROM mst_ojt_master WHERE id = ?`, [req.body.master_id]);
    if (!master) return res.status(400).json({ message: "Master wajib dipilih" });

    const name = String(req.body.name ?? "").trim();
    const problem = (await checkCriterionName(name, master.id)) ?? (await checkTrainingId(req.body.training_id));
    if (problem) return res.status(400).json({ message: problem });

    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_ojt_criterion (master_id, training_id, name, created_by) VALUES (?, ?, ?, ?)`,
      [master.id, req.body.training_id, name, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId, message: "Jenis ditambahkan" });
  } catch (err) {
    console.error("createOjtCriterion error:", err);
    res.status(500).json({ message: "Gagal menambah jenis" });
  }
};

export const updateOjtCriterion = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(`SELECT id, master_id, training_id, name, is_active FROM mst_ojt_criterion WHERE id = ?`, [
      req.params.id,
    ]);
    if (!current) return res.status(404).json({ message: "Jenis tidak ditemukan" });

    const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
    let problem = await checkCriterionName(name, current.master_id, current.id);
    const trainingId = req.body.training_id === undefined ? current.training_id : req.body.training_id;
    if (!problem && trainingId !== current.training_id) {
      problem = await checkTrainingId(trainingId);
      if (!problem) {
        const [[{ withTopic }]] = await safeAcademyQuery(
          `SELECT COUNT(*) AS withTopic FROM mst_ojt_subskill WHERE criterion_id = ? AND topic_id IS NOT NULL`,
          [current.id]
        );
        if (withTopic) problem = "Training tidak bisa diganti karena sub-skill sudah punya topik";
      }
    }
    if (problem) return res.status(400).json({ message: problem });
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;

    await safeAcademyQuery(`UPDATE mst_ojt_criterion SET name = ?, is_active = ?, training_id = ? WHERE id = ?`, [
      name,
      isActive,
      trainingId,
      current.id,
    ]);
    res.json({ message: "Jenis diperbarui" });
  } catch (err) {
    console.error("updateOjtCriterion error:", err);
    res.status(500).json({ message: "Gagal memperbarui jenis" });
  }
};

/** Jenis hanya boleh dihapus bila kosong: tanpa sub-skill, tanpa salinan di OJT, tanpa foto, dan tanpa batch OJT. */
export const deleteOjtCriterion = async (req, res) => {
  try {
    const [[criterion]] = await safeAcademyQuery(`SELECT id FROM mst_ojt_criterion WHERE id = ?`, [req.params.id]);
    if (!criterion) return res.status(404).json({ message: "Kriteria tidak ditemukan" });

    const [[{ used }]] = await safeAcademyQuery(
      `SELECT (SELECT COUNT(*) FROM mst_ojt_subskill WHERE criterion_id = ?)
            + (SELECT COUNT(*) FROM tr_ojt_subskill WHERE criterion_id = ?)
            + (SELECT COUNT(*) FROM tr_ojt_photo WHERE criterion_id = ?)
            + (SELECT COUNT(*) FROM tr_ojt_batch WHERE criterion_id = ?) AS used`,
      [criterion.id, criterion.id, criterion.id, criterion.id]
    );
    if (used) return res.status(400).json({ message: "Jenis sudah punya isi, nonaktifkan saja" });

    await safeAcademyQuery(`DELETE FROM mst_ojt_criterion WHERE id = ?`, [criterion.id]);
    res.json({ message: "Jenis dihapus" });
  } catch (err) {
    console.error("deleteOjtCriterion error:", err);
    res.status(500).json({ message: "Gagal menghapus jenis" });
  }
};

/** Nama sub-skill: wajib, maksimal 200 karakter, tidak boleh kembar dalam satu kriteria. */
async function checkSubskillName(criterionId, name, exceptId = 0) {
  if (!name) return "Nama sub-skill wajib diisi";
  if (name.length > MAX_NAME_LENGTH) return `Nama sub-skill maksimal ${MAX_NAME_LENGTH} karakter`;
  const [same] = await safeAcademyQuery(
    `SELECT id FROM mst_ojt_subskill WHERE criterion_id = ? AND LOWER(name) = LOWER(?) AND id <> ? LIMIT 1`,
    [criterionId, name, exceptId]
  );
  return same.length ? "Sub-skill dengan nama itu sudah ada di kriteria ini" : null;
}

/** Topik sub-skill harus topik aktif milik jenis training jenis OJT-nya (allowInactive: topik lama yang tidak berubah). */
async function checkSubskillTopic(trainingId, topicId, allowInactive = false) {
  const [[topic]] = Number.isInteger(topicId)
    ? await safeAcademyQuery(`SELECT training_id, is_active FROM mst_training_topic WHERE id = ?`, [topicId])
    : [[undefined]];
  return validateSubskillTopic(trainingId, topic, topicId, { allowInactive });
}

export const createOjtSubskill = async (req, res) => {
  try {
    const [[criterion]] = await safeAcademyQuery(`SELECT id, training_id FROM mst_ojt_criterion WHERE id = ?`, [req.params.id]);
    if (!criterion) return res.status(404).json({ message: "Kriteria tidak ditemukan" });

    const name = String(req.body.name ?? "").trim();
    const problem = (await checkSubskillName(criterion.id, name)) ?? (await checkSubskillTopic(criterion.training_id, req.body.topic_id));
    if (problem) return res.status(400).json({ message: problem });

    const [[{ next }]] = await safeAcademyQuery(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next FROM mst_ojt_subskill WHERE criterion_id = ?`,
      [criterion.id]
    );
    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_ojt_subskill (criterion_id, topic_id, name, sort_order, created_by) VALUES (?, ?, ?, ?, ?)`,
      [criterion.id, req.body.topic_id, name, next, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId, message: "Sub-skill ditambahkan" });
  } catch (err) {
    console.error("createOjtSubskill error:", err);
    res.status(500).json({ message: "Gagal menambah sub-skill" });
  }
};

/** Urutan sub-skill satu kriteria: body { subskill_ids } berisi semua id kriteria itu menurut urutan baru. */
export const reorderOjtSubskills = async (req, res) => {
  const conn = await academyPool.getConnection();
  try {
    const [[criterion]] = await conn.query(`SELECT id FROM mst_ojt_criterion WHERE id = ?`, [req.params.id]);
    if (!criterion) return res.status(404).json({ message: "Kriteria tidak ditemukan" });

    const [current] = await conn.query(`SELECT id FROM mst_ojt_subskill WHERE criterion_id = ?`, [criterion.id]);
    const problem = validateSubskillOrder(
      current.map((s) => s.id),
      req.body.subskill_ids
    );
    if (problem) return res.status(400).json({ message: problem });

    await conn.beginTransaction();
    for (const [index, subskillId] of req.body.subskill_ids.entries()) {
      await conn.query(`UPDATE mst_ojt_subskill SET sort_order = ? WHERE id = ? AND criterion_id = ?`, [
        index + 1,
        subskillId,
        criterion.id,
      ]);
    }
    await conn.commit();
    res.json({ message: "Urutan disimpan" });
  } catch (err) {
    await conn.rollback();
    console.error("reorderOjtSubskills error:", err);
    res.status(500).json({ message: "Gagal menyimpan urutan" });
  } finally {
    conn.release();
  }
};

export const updateOjtSubskill = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(`SELECT id, criterion_id, topic_id, name, is_active FROM mst_ojt_subskill WHERE id = ?`, [
      req.params.id,
    ]);
    if (!current) return res.status(404).json({ message: "Sub-skill tidak ditemukan" });

    const name = req.body.name === undefined ? current.name : String(req.body.name).trim();
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;
    const topicId = req.body.topic_id === undefined ? current.topic_id : req.body.topic_id;
    let problem = await checkSubskillName(current.criterion_id, name, current.id);
    // Sub-skill nonaktif boleh tanpa topik; yang aktif wajib bertopik.
    if (!problem && isActive) {
      const [[criterion]] = await safeAcademyQuery(`SELECT training_id FROM mst_ojt_criterion WHERE id = ?`, [current.criterion_id]);
      problem = await checkSubskillTopic(criterion.training_id, topicId, topicId === current.topic_id);
    }
    if (problem) return res.status(400).json({ message: problem });

    await safeAcademyQuery(`UPDATE mst_ojt_subskill SET name = ?, is_active = ?, topic_id = ? WHERE id = ?`, [
      name,
      isActive,
      topicId ?? null,
      current.id,
    ]);
    res.json({ message: "Sub-skill diperbarui" });
  } catch (err) {
    console.error("updateOjtSubskill error:", err);
    res.status(500).json({ message: "Gagal memperbarui sub-skill" });
  }
};

// ─── OJT per orang ────────────────────────────────────────────────────────

export const getOjtById = async (req, res) => {
  try {
    const [[ojt]] = await safeAcademyQuery(
      `SELECT o.id, o.ojt_batch_id, o.participant_id, o.employee_id, o.start_date, o.days, p.result_status,
              CONCAT(m.name, ' · ', c.name, ' · Batch ', ob.batch_no) AS batch_label
       FROM tr_ojt o
       JOIN tr_ojt_batch ob ON ob.id = o.ojt_batch_id
       JOIN mst_ojt_criterion c ON c.id = ob.criterion_id
       JOIN mst_ojt_master m ON m.id = c.master_id
       LEFT JOIN tr_participant p ON p.id = o.participant_id
       WHERE o.id = ?`,
      [req.params.id]
    );
    if (!ojt) return res.status(404).json({ message: "OJT tidak ditemukan" });

    const [observers] = await safeAcademyQuery(`SELECT employee_id FROM tr_ojt_observer WHERE ojt_id = ? ORDER BY id`, [ojt.id]);
    const [subskills] = await safeAcademyQuery(
      `SELECT id, criterion_id, criterion_name, name FROM tr_ojt_subskill WHERE ojt_id = ? ORDER BY criterion_name, sort_order, id`,
      [ojt.id]
    );
    const [scores] = await safeAcademyQuery(
      `SELECT score_date, ojt_subskill_id, score, assessor_id FROM tr_ojt_score WHERE ojt_id = ?`,
      [ojt.id]
    );
    const [photos] = await safeAcademyQuery(
      `SELECT id, criterion_id, photo_date, photo_path, photo_name, taken_by, created_at FROM tr_ojt_photo WHERE ojt_id = ? ORDER BY id`,
      [ojt.id]
    );
    const names = await getNames([
      ojt.employee_id,
      ...observers.map((o) => o.employee_id),
      ...scores.map((s) => s.assessor_id),
      ...photos.map((p) => p.taken_by),
    ]);
    const end = endDateOf(ojt);
    const today = await getToday();

    const [firstDate, lastDate] = scorableDates(ojt.start_date, ojt.days);
    const subskillProgress = new Map(buildSubskillProgress(subskills, scores, firstDate, lastDate).map((c) => [c.id, c.subskills]));
    const idsByCriterion = subskillIdsByCriterion(subskills);
    const criteria = [...idsByCriterion.entries()].map(([criterionId, ids]) => {
      const mine = scores.filter((r) => ids.includes(r.ojt_subskill_id));
      const items = subskills.filter((s) => s.criterion_id === criterionId);
      return {
        id: criterionId,
        name: items[0].criterion_name,
        ...summarizeCriterion(ids, scores, firstDate, lastDate),
        subskills: subskillProgress.get(criterionId),
        days_detail: [firstDate, lastDate].map((date, index) => {
          const rows = mine.filter((r) => r.score_date === date);
          return {
            date,
            kind: index === 0 ? "FIRST" : "LAST",
            scored: rows.length > 0,
            average: rows.length ? dayAverage(rows.map((r) => r.score)) : null,
            assessor_name: rows.length ? names.get(rows[0].assessor_id) ?? null : null,
            photos: photos
              .filter((p) => p.criterion_id === criterionId && p.photo_date === date)
              .map((p) => ({
                id: p.id,
                url: buildAttendancePhotoUrl(req, p.photo_path, p.photo_name),
                taken_by_name: names.get(p.taken_by) ?? null,
                taken_at: p.created_at,
              })),
            scores: items
              .filter((s) => rows.some((r) => r.ojt_subskill_id === s.id))
              .map((s) => ({
                subskill_id: s.id,
                name: s.name,
                criterion_id: s.criterion_id,
                criterion_name: s.criterion_name,
                score: rows.find((r) => r.ojt_subskill_id === s.id).score,
              })),
          };
        }),
      };
    });

    res.json({
      data: {
        id: ojt.id,
        participant_id: ojt.participant_id,
        employee_id: ojt.employee_id,
        full_name: names.get(ojt.employee_id) ?? "Karyawan tidak ditemukan",
        ojt_batch_id: ojt.ojt_batch_id,
        batch_label: ojt.batch_label,
        result_status: ojt.result_status,
        start_date: ojt.start_date,
        end_date: end,
        days: ojt.days,
        phase: ojtPhase(ojt.start_date, end, today),
        observers: observers.map((o) => ({ employee_id: o.employee_id, full_name: names.get(o.employee_id) ?? "Karyawan tidak ditemukan" })),
        criteria,
      },
    });
  } catch (err) {
    console.error("getOjtById error:", err);
    res.status(500).json({ message: "Gagal memuat OJT" });
  }
};

/** Pemantau harus karyawan Waschen aktif. Mengembalikan pesan error atau null. */
export async function checkObservers(observerIds) {
  const found = await getWaschenEmployees(observerIds);
  return found.length === observerIds.length ? null : "Ada pemantau yang bukan karyawan Waschen aktif";
}

/** Kriteria harus ada, aktif, dan punya minimal satu sub-skill aktif. Mengembalikan pesan error atau null. */
export async function checkCriteria(criterionIds) {
  const [rows] = await safeAcademyQuery(
    `SELECT c.id FROM mst_ojt_criterion c
     WHERE c.id IN (?) AND c.is_active = 1
       AND EXISTS (SELECT 1 FROM mst_ojt_subskill s WHERE s.criterion_id = c.id AND s.is_active = 1)
       AND NOT EXISTS (SELECT 1 FROM mst_ojt_subskill s2 WHERE s2.criterion_id = c.id AND s2.is_active = 1 AND s2.topic_id IS NULL)`,
    [criterionIds]
  );
  return rows.length === criterionIds.length
    ? null
    : "Ada kriteria yang tidak ditemukan, nonaktif, belum punya sub-skill, atau ada sub-skill aktif tanpa topik";
}

export const insertRows = (conn, table, column, ojtId, values, userId) =>
  Promise.all(
    values.map((value) =>
      conn.query(`INSERT INTO ${table} (ojt_id, ${column}, created_by) VALUES (?, ?, ?)`, [ojtId, value, userId])
    )
  );

/** Menyalin sub-skill aktif dari kriteria terpilih ke OJT ini. Setelah ini daftar OJT tidak ikut berubah bila master berubah. */
export const snapshotSubskills = (conn, ojtId, criterionIds, userId) =>
  conn.query(
    `INSERT INTO tr_ojt_subskill (ojt_id, criterion_id, subskill_id, criterion_name, name, sort_order, created_by)
     SELECT ?, c.id, s.id, c.name, s.name, s.sort_order, ?
     FROM mst_ojt_subskill s JOIN mst_ojt_criterion c ON c.id = s.criterion_id
     WHERE s.is_active = 1 AND c.id IN (?)`,
    [ojtId, userId, criterionIds]
  );

