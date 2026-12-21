import { academyPool, safeAcademyQuery } from "../../db/pool.js";
import { saveVersionContent } from "./utils/academyVersion.js";
import { checkIndicatorText } from "./utils/academyIndicator.js";
import { parseSikapIndicatorInput } from "./utils/academySikap.js";

const groupBy = (rows, key) => {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row[key])) groups.set(row[key], []);
    groups.get(row[key]).push(row);
  }
  return groups;
};

const validName = (value, label) => {
  const name = String(value ?? "").trim();
  if (!name) return { error: `Nama ${label} wajib diisi` };
  if (name.length > 150) return { error: `Nama ${label} maksimal 150 karakter` };
  return { name };
};

export const getMasters = async (_req, res) => {
  try {
    const [rows] = await safeAcademyQuery(
      `SELECT m.id, m.name, m.is_active,
              (SELECT COUNT(*) FROM mst_training t WHERE t.master_id = m.id) AS training_count,
              (SELECT COUNT(*) FROM tr_training_batch b JOIN mst_training t ON t.id = b.training_id WHERE t.master_id = m.id) AS batch_count
       FROM mst_training_master m
       ORDER BY m.is_active DESC, m.name ASC`
    );
    res.json({ data: rows });
  } catch (err) {
    console.error("getMasters error:", err);
    res.status(500).json({ message: "Gagal memuat master training" });
  }
};

export const createMaster = async (req, res) => {
  const { name, error } = validName(req.body.name, "master");
  if (error) return res.status(400).json({ message: error });

  try {
    const [[duplicate]] = await safeAcademyQuery(`SELECT id FROM mst_training_master WHERE name = ?`, [name]);
    if (duplicate) return res.status(400).json({ message: "Nama master sudah dipakai" });

    const [result] = await safeAcademyQuery(`INSERT INTO mst_training_master (name, created_by) VALUES (?, ?)`, [
      name,
      req.session.employeeId,
    ]);
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    console.error("createMaster error:", err);
    res.status(500).json({ message: "Gagal membuat master training" });
  }
};

export const updateMaster = async (req, res) => {
  const { name, error } = validName(req.body.name, "master");
  if (error) return res.status(400).json({ message: error });

  try {
    const [[duplicate]] = await safeAcademyQuery(`SELECT id FROM mst_training_master WHERE name = ? AND id <> ?`, [
      name,
      req.params.id,
    ]);
    if (duplicate) return res.status(400).json({ message: "Nama master sudah dipakai" });

    const [result] = await safeAcademyQuery(`UPDATE mst_training_master SET name = ?, is_active = ? WHERE id = ?`, [
      name,
      req.body.is_active ? 1 : 0,
      req.params.id,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Master tidak ditemukan" });
    res.json({ message: "Master diperbarui" });
  } catch (err) {
    console.error("updateMaster error:", err);
    res.status(500).json({ message: "Gagal memperbarui master training" });
  }
};

export const getTrainings = async (req, res) => {
  try {
    const masterId = Number(req.query.master_id);
    const [rows] = await safeAcademyQuery(
      `SELECT t.id, t.name, t.is_active, t.master_id, m.name AS master_name,
              (SELECT COUNT(*) FROM mst_training_topic tp WHERE tp.training_id = t.id AND tp.is_active = 1) AS topic_count,
              (SELECT MAX(v.version_no) FROM mst_training_version v WHERE v.training_id = t.id) AS version_no,
              (SELECT COUNT(*) FROM tr_training_batch b WHERE b.training_id = t.id) AS batch_count
       FROM mst_training t
       JOIN mst_training_master m ON m.id = t.master_id
       ${masterId ? "WHERE t.master_id = ?" : ""}
       ORDER BY t.is_active DESC, t.name ASC`,
      masterId ? [masterId] : []
    );
    res.json({ data: rows });
  } catch (err) {
    console.error("getTrainings error:", err);
    res.status(500).json({ message: "Gagal memuat training" });
  }
};

export const getTrainingById = async (req, res) => {
  try {
    const { id } = req.params;
    const [[training]] = await safeAcademyQuery(
      `SELECT t.*, m.name AS master_name FROM mst_training t JOIN mst_training_master m ON m.id = t.master_id WHERE t.id = ?`,
      [id]
    );
    if (!training) return res.status(404).json({ message: "Training tidak ditemukan" });

    const [topics] = await safeAcademyQuery(
      `SELECT id, name, is_active FROM mst_training_topic WHERE training_id = ? ORDER BY is_active DESC, id ASC`,
      [id]
    );
    const [materials] = await safeAcademyQuery(
      `SELECT id, file_name, file_path FROM mst_training_material WHERE training_id = ? AND is_active = 1 ORDER BY id DESC`,
      [id]
    );
    const [[version]] = await safeAcademyQuery(
      `SELECT id, version_no, pass_score, pass_with_fix_score, practice_weight, attitude_weight FROM mst_training_version
       WHERE training_id = ? ORDER BY version_no DESC LIMIT 1`,
      [id]
    );
    const [[usage]] = await safeAcademyQuery(`SELECT COUNT(*) AS n FROM tr_training_batch WHERE version_id = ?`, [version.id]);

    const [questions] = await safeAcademyQuery(
      `SELECT id, topic_id, phase, type, question_text, answer_guide, keywords FROM mst_question WHERE version_id = ? ORDER BY sort_order, id`,
      [version.id]
    );
    const [options] = await safeAcademyQuery(
      `SELECT o.question_id, o.option_text, o.is_correct
       FROM mst_question_option o JOIN mst_question q ON q.id = o.question_id
       WHERE q.version_id = ? ORDER BY o.sort_order, o.id`,
      [version.id]
    );
    const optionsByQuestion = groupBy(options, "question_id");

    const [feedback_questions] = await safeAcademyQuery(
      `SELECT type, question_text FROM mst_feedback_question WHERE version_id = ? ORDER BY sort_order, id`,
      [version.id]
    );
    const [indicators] = await safeAcademyQuery(
      `SELECT category, topic_id, sikap_criterion_id, indicator_text FROM mst_mentor_indicator WHERE version_id = ? ORDER BY sort_order, id`,
      [version.id]
    );
    // Indikator yang dipilih di versi terbaru; yang sudah dinonaktifkan di master tidak ditampilkan sebagai terpilih.
    const [picked] = await safeAcademyQuery(
      `SELECT m.topic_indicator_id, m.sikap_indicator_id
       FROM mst_mentor_indicator m
       LEFT JOIN mst_topic_indicator ti ON ti.id = m.topic_indicator_id
       LEFT JOIN mst_sikap_indicator si ON si.id = m.sikap_indicator_id
       WHERE m.version_id = ? AND (ti.is_active = 1 OR si.is_active = 1)`,
      [version.id]
    );

    res.json({
      data: {
        ...training,
        topics,
        materials,
        version: { ...version, in_use: usage.n > 0 },
        questions: questions.map((q) => ({
          ...q,
          options: (optionsByQuestion.get(q.id) ?? []).map((o) => ({
            option_text: o.option_text,
            is_correct: Boolean(o.is_correct),
          })),
        })),
        feedback_questions,
        indicators,
        topic_indicator_ids: picked.map((r) => r.topic_indicator_id).filter(Boolean),
        sikap_indicator_ids: picked.map((r) => r.sikap_indicator_id).filter(Boolean),
      },
    });
  } catch (err) {
    console.error("getTrainingById error:", err);
    res.status(500).json({ message: "Gagal memuat detail training" });
  }
};

export const createTraining = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama training wajib diisi" });
  if (name.length > 150) return res.status(400).json({ message: "Nama training maksimal 150 karakter" });

  const conn = await academyPool.getConnection();
  try {
    await conn.beginTransaction();
    const userId = req.session.employeeId;
    const [[master]] = await conn.query(`SELECT id FROM mst_training_master WHERE id = ?`, [req.body.master_id]);
    if (!master) {
      await conn.rollback();
      return res.status(400).json({ message: "Master wajib dipilih" });
    }
    const [[duplicate]] = await conn.query(`SELECT id FROM mst_training WHERE master_id = ? AND name = ?`, [master.id, name]);
    if (duplicate) {
      await conn.rollback();
      return res.status(400).json({ message: "Nama jenis sudah dipakai di master ini" });
    }
    const [training] = await conn.query(`INSERT INTO mst_training (master_id, name, created_by) VALUES (?, ?, ?)`, [
      master.id,
      name,
      userId,
    ]);
    await conn.query(
      `INSERT INTO mst_training_version (training_id, version_no, created_by) VALUES (?, 1, ?)`,
      [training.insertId, userId]
    );
    await conn.commit();
    res.status(201).json({ id: training.insertId });
  } catch (err) {
    await conn.rollback();
    console.error("createTraining error:", err);
    res.status(500).json({ message: "Gagal membuat training" });
  } finally {
    conn.release();
  }
};

export const updateTraining = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama training wajib diisi" });
  if (name.length > 150) return res.status(400).json({ message: "Nama training maksimal 150 karakter" });

  try {
    const [[duplicate]] = await safeAcademyQuery(
      `SELECT d.id FROM mst_training d JOIN mst_training t ON t.master_id = d.master_id
       WHERE t.id = ? AND d.name = ? AND d.id <> t.id`,
      [req.params.id, name]
    );
    if (duplicate) return res.status(400).json({ message: "Nama jenis sudah dipakai di master ini" });

    const [result] = await safeAcademyQuery(`UPDATE mst_training SET name = ?, is_active = ? WHERE id = ?`, [
      name,
      req.body.is_active ? 1 : 0,
      req.params.id,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Training tidak ditemukan" });
    res.json({ message: "Training diperbarui" });
  } catch (err) {
    console.error("updateTraining error:", err);
    res.status(500).json({ message: "Gagal memperbarui training" });
  }
};

export const createTopic = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama topik wajib diisi" });

  try {
    const [[training]] = await safeAcademyQuery(`SELECT id FROM mst_training WHERE id = ?`, [req.params.id]);
    if (!training) return res.status(404).json({ message: "Training tidak ditemukan" });

    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_training_topic (training_id, name, created_by) VALUES (?, ?, ?)`,
      [req.params.id, name, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    console.error("createTopic error:", err);
    res.status(500).json({ message: "Gagal menambah topik" });
  }
};

export const updateTopic = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama topik wajib diisi" });

  try {
    const [result] = await safeAcademyQuery(`UPDATE mst_training_topic SET name = ?, is_active = ? WHERE id = ?`, [
      name,
      req.body.is_active ? 1 : 0,
      req.params.topicId,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Topik tidak ditemukan" });
    res.json({ message: "Topik diperbarui" });
  } catch (err) {
    console.error("updateTopic error:", err);
    res.status(500).json({ message: "Gagal memperbarui topik" });
  }
};

export const getTopics = async (req, res) => {
  try {
    const trainingId = Number(req.query.training_id);
    if (!trainingId) return res.status(400).json({ message: "Jenis wajib dipilih" });

    const [rows] = await safeAcademyQuery(
      `SELECT tp.id, tp.name, tp.is_active,
              (SELECT COUNT(*) FROM mst_question q WHERE q.topic_id = tp.id) AS question_count,
              (SELECT COUNT(*) FROM mst_topic_indicator ti WHERE ti.topic_id = tp.id AND ti.is_active = 1) AS indicator_count,
              (SELECT COUNT(*) FROM tr_participant_topic pt WHERE pt.topic_id = tp.id) AS participant_count
       FROM mst_training_topic tp
       WHERE tp.training_id = ?
       ORDER BY tp.is_active DESC, tp.id ASC`,
      [trainingId]
    );
    const [indicators] = rows.length
      ? await safeAcademyQuery(
          `SELECT id, topic_id, indicator_text, level_1, level_2, level_3, level_4, is_active FROM mst_topic_indicator WHERE topic_id IN (?) ORDER BY sort_order, id`,
          [rows.map((r) => r.id)]
        )
      : [[]];
    const indicatorsByTopic = groupBy(indicators, "topic_id");
    res.json({
      data: rows.map((r) => ({
        ...r,
        is_active: Boolean(r.is_active),
        indicators: (indicatorsByTopic.get(r.id) ?? []).map((i) => ({
          id: i.id,
          indicator_text: i.indicator_text,
          levels: i.level_1 ? [i.level_1, i.level_2, i.level_3, i.level_4] : null,
          is_active: Boolean(i.is_active),
        })),
      })),
    });
  } catch (err) {
    console.error("getTopics error:", err);
    res.status(500).json({ message: "Gagal memuat topik" });
  }
};

export const createTopicIndicator = async (req, res) => {
  try {
    const [[topic]] = await safeAcademyQuery(`SELECT id FROM mst_training_topic WHERE id = ?`, [req.params.topicId]);
    if (!topic) return res.status(404).json({ message: "Topik tidak ditemukan" });

    const parsed = parseSikapIndicatorInput(req.body.indicator_text, { levelsOptional: true });
    if (parsed.error) return res.status(400).json({ message: parsed.error });
    const { text, levels } = parsed;
    const problem = await checkIndicatorText("mst_topic_indicator", "topic_id", topic.id, text);
    if (problem) return res.status(400).json({ message: problem });

    const [[{ next }]] = await safeAcademyQuery(
      `SELECT COALESCE(MAX(sort_order), -1) + 1 AS next FROM mst_topic_indicator WHERE topic_id = ?`,
      [topic.id]
    );
    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_topic_indicator (topic_id, indicator_text, level_1, level_2, level_3, level_4, sort_order, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [topic.id, text, ...(levels ?? [null, null, null, null]), next, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId, message: "Indikator ditambahkan" });
  } catch (err) {
    console.error("createTopicIndicator error:", err);
    res.status(500).json({ message: "Gagal menambah indikator" });
  }
};

export const updateTopicIndicator = async (req, res) => {
  try {
    const [[current]] = await safeAcademyQuery(`SELECT id, topic_id, indicator_text, level_1, level_2, level_3, level_4, is_active FROM mst_topic_indicator WHERE id = ?`, [req.params.id]);
    if (!current) return res.status(404).json({ message: "Indikator tidak ditemukan" });

    // Hanya is_active yang dikirim: teks dan uraian tidak disentuh.
    let text = current.indicator_text;
    let levels = [current.level_1, current.level_2, current.level_3, current.level_4];
    if (req.body.indicator_text !== undefined) {
      const parsed = parseSikapIndicatorInput(req.body.indicator_text, { levelsOptional: true });
      if (parsed.error) return res.status(400).json({ message: parsed.error });
      ({ text } = parsed);
      levels = parsed.levels ?? [null, null, null, null];
    }
    const problem = await checkIndicatorText("mst_topic_indicator", "topic_id", current.topic_id, text, current.id);
    if (problem) return res.status(400).json({ message: problem });
    const isActive = req.body.is_active === undefined ? current.is_active : req.body.is_active ? 1 : 0;

    await safeAcademyQuery(`UPDATE mst_topic_indicator SET indicator_text = ?, level_1 = ?, level_2 = ?, level_3 = ?, level_4 = ?, is_active = ? WHERE id = ?`, [text, ...levels, isActive, current.id]);
    res.json({ message: "Indikator diperbarui" });
  } catch (err) {
    console.error("updateTopicIndicator error:", err);
    res.status(500).json({ message: "Gagal memperbarui indikator" });
  }
};

// Indikator yang sudah disalin ke training atau OJT tidak boleh dihapus, cukup dinonaktifkan.
export const deleteTopicIndicator = async (req, res) => {
  try {
    const [[usage]] = await safeAcademyQuery(
      `SELECT (SELECT COUNT(*) FROM mst_mentor_indicator WHERE topic_indicator_id = ?)
            + (SELECT COUNT(*) FROM tr_ojt_subskill WHERE topic_indicator_id = ?)
            + (SELECT COUNT(*) FROM mst_ojt_criterion_indicator WHERE topic_indicator_id = ?)
            + (SELECT COUNT(*) FROM mst_sm_indicator WHERE topic_indicator_id = ?) AS used`,
      [req.params.id, req.params.id, req.params.id, req.params.id]
    );
    if (usage.used > 0) return res.status(400).json({ message: "Indikator sudah dipakai, nonaktifkan saja" });

    const [result] = await safeAcademyQuery(`DELETE FROM mst_topic_indicator WHERE id = ?`, [req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Indikator tidak ditemukan" });
    res.json({ message: "Indikator dihapus" });
  } catch (err) {
    console.error("deleteTopicIndicator error:", err);
    res.status(500).json({ message: "Gagal menghapus indikator" });
  }
};

/**
 * Topik hanya boleh dihapus bila tidak punya soal dan indikator mentor (isi yang memengaruhi tes dan nilai).
 * Pilihan peserta untuk topik itu ikut dihapus; topik tanpa soal dan indikator tidak ikut tes maupun penilaian.
 */
export const deleteTopic = async (req, res) => {
  const conn = await academyPool.getConnection();
  try {
    await conn.beginTransaction();
    const [[topic]] = await conn.query(`SELECT id FROM mst_training_topic WHERE id = ? FOR UPDATE`, [req.params.topicId]);
    if (!topic) {
      await conn.rollback();
      return res.status(404).json({ message: "Topik tidak ditemukan" });
    }

    const [[{ used }]] = await conn.query(
      `SELECT (SELECT COUNT(*) FROM mst_question WHERE topic_id = ?) + (SELECT COUNT(*) FROM mst_mentor_indicator WHERE topic_id = ?)
            + (SELECT COUNT(*) FROM mst_ojt_subskill WHERE topic_id = ?) + (SELECT COUNT(*) FROM mst_topic_indicator WHERE topic_id = ?)
            + (SELECT COUNT(*) FROM mst_ojt_criterion_topic WHERE topic_id = ?) AS used`,
      [topic.id, topic.id, topic.id, topic.id, topic.id]
    );
    if (used) {
      await conn.rollback();
      return res.status(400).json({ message: "Topik sudah dipakai soal, indikator, atau jenis OJT, nonaktifkan saja" });
    }

    await conn.query(`DELETE FROM tr_participant_topic WHERE topic_id = ?`, [topic.id]);
    await conn.query(`DELETE FROM mst_training_topic WHERE id = ?`, [topic.id]);
    await conn.commit();
    res.json({ message: "Topik dihapus" });
  } catch (err) {
    await conn.rollback();
    console.error("deleteTopic error:", err);
    res.status(500).json({ message: "Gagal menghapus topik" });
  } finally {
    conn.release();
  }
};

export const saveContent = async (req, res) => {
  const conn = await academyPool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await saveVersionContent(conn, Number(req.params.id), req.body, req.session.employeeId);

    if (result.notFound || result.error) {
      await conn.rollback();
      return result.notFound
        ? res.status(404).json({ message: "Training tidak ditemukan" })
        : res.status(400).json({ message: result.error });
    }

    await conn.commit();
    res.json({
      ...result,
      message: result.isNewVersion
        ? `Tersimpan sebagai versi ${result.versionNo}. Batch lama tetap memakai versi sebelumnya.`
        : "Isi training tersimpan",
    });
  } catch (err) {
    await conn.rollback();
    console.error("saveContent error:", err);
    res.status(500).json({ message: "Gagal menyimpan isi training" });
  } finally {
    conn.release();
  }
};

export const uploadMaterial = async (req, res) => {
  if (!req.file) return res.status(400).json({ message: "File materi wajib dipilih" });

  try {
    const [[training]] = await safeAcademyQuery(`SELECT id FROM mst_training WHERE id = ?`, [req.params.id]);
    if (!training) return res.status(404).json({ message: "Training tidak ditemukan" });

    const [result] = await safeAcademyQuery(
      `INSERT INTO mst_training_material (training_id, file_name, file_path, created_by) VALUES (?, ?, ?, ?)`,
      [req.params.id, req.file.originalname, `academy_material/${req.file.filename}`, req.session.employeeId]
    );
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    console.error("uploadMaterial error:", err);
    res.status(500).json({ message: "Gagal menyimpan materi" });
  }
};

export const deleteMaterial = async (req, res) => {
  try {
    const [result] = await safeAcademyQuery(`UPDATE mst_training_material SET is_active = 0 WHERE id = ?`, [req.params.materialId]);
    if (!result.affectedRows) return res.status(404).json({ message: "Materi tidak ditemukan" });
    res.json({ message: "Materi dihapus" });
  } catch (err) {
    console.error("deleteMaterial error:", err);
    res.status(500).json({ message: "Gagal menghapus materi" });
  }
};
