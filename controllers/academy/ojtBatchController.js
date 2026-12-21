import { academyPool, safeAcademyQuery } from "../../db/pool.js";
import { getAcademyEmployees } from "./batchController.js";
import {
  assessmentCounts,
  checkCriteria,
  checkObservers,
  endDateOf,
  getNames,
  getToday,
  insertRows,
  snapshotSubskills,
} from "./ojtController.js";
import { ojtPhase, scorableDates } from "./utils/academyOjt.js";
import { validateOjtBatchPayload } from "./utils/academyOjtBatch.js";

const TRAINING_BATCH_LABEL = `CONCAT(tm.name, ' · ', tt.name, ' · Batch ', tb.batch_no)`;
const TRAINING_BATCH_JOIN = `LEFT JOIN tr_training_batch tb ON tb.id = ob.training_batch_id
       LEFT JOIN mst_training tt ON tt.id = tb.training_id
       LEFT JOIN mst_training_master tm ON tm.id = tt.master_id`;

/** Peserta training yang cocok dengan karyawan di batch training terikat. NULL bila batch tidak terikat atau karyawan bukan peserta. */
async function findParticipantId(conn, trainingBatchId, employeeId) {
  if (!trainingBatchId) return null;
  const [[row]] = await conn.query(`SELECT id FROM tr_participant WHERE batch_id = ? AND employee_id = ? AND status <> 'ABSENT'`, [
    trainingBatchId,
    employeeId,
  ]);
  return row?.id ?? null;
}

/** Menambah satu karyawan ke batch OJT: baris OJT, pemantau batch, dan salinan sub-skill jenis batch. */
async function addPerson(conn, batch, employeeId, observerIds, userId) {
  const participantId = await findParticipantId(conn, batch.training_batch_id, employeeId);
  const [ojt] = await conn.query(
    `INSERT INTO tr_ojt (ojt_batch_id, participant_id, employee_id, start_date, days, created_by) VALUES (?, ?, ?, ?, ?, ?)`,
    [batch.id, participantId, employeeId, batch.start_date, batch.days, userId]
  );
  if (observerIds.length) await insertRows(conn, "tr_ojt_observer", "employee_id", ojt.insertId, observerIds, userId);
  await snapshotSubskills(conn, ojt.insertId, [batch.criterion_id], userId);
}

async function rewriteObservers(conn, batchId, ojtIds, observerIds, userId) {
  await conn.query(`DELETE FROM tr_ojt_batch_observer WHERE ojt_batch_id = ?`, [batchId]);
  for (const employeeId of observerIds) {
    await conn.query(`INSERT INTO tr_ojt_batch_observer (ojt_batch_id, employee_id, created_by) VALUES (?, ?, ?)`, [batchId, employeeId, userId]);
  }
  if (ojtIds.length) await conn.query(`DELETE FROM tr_ojt_observer WHERE ojt_id IN (?)`, [ojtIds]);
  for (const ojtId of ojtIds) await insertRows(conn, "tr_ojt_observer", "employee_id", ojtId, observerIds, userId);
}

async function checkTrainingBatch(trainingBatchId) {
  if (!trainingBatchId) return null;
  const [[row]] = await safeAcademyQuery(`SELECT id FROM tr_training_batch WHERE id = ?`, [trainingBatchId]);
  return row ? null : "Batch training tidak ditemukan";
}

// ─── Pilihan untuk form ───────────────────────────────────────────────────

/** Karyawan aktif Waschen, Cleanox, dan IKM (peserta dan pemantau) dan batch training yang bisa dikaitkan. */
export const getOjtBatchOptions = async (_req, res) => {
  try {
    const employees = await getAcademyEmployees();
    const [trainingBatches] = await safeAcademyQuery(
      `SELECT tb.id, tb.start_at, ${TRAINING_BATCH_LABEL} AS label
       FROM tr_training_batch tb
       JOIN mst_training tt ON tt.id = tb.training_id
       JOIN mst_training_master tm ON tm.id = tt.master_id
       WHERE tb.status = 'SCHEDULED'
       ORDER BY tm.name, tt.name, tb.batch_no`
    );

    res.json({
      employees: employees.map((e) => ({ employee_id: e.employee_id, full_name: e.full_name, position_name: e.position_name, unit: e.unit })),
      training_batches: trainingBatches,
    });
  } catch (err) {
    console.error("getOjtBatchOptions error:", err);
    res.status(500).json({ message: "Gagal memuat pilihan batch OJT" });
  }
};

// ─── Daftar dan detail ────────────────────────────────────────────────────

export const getOjtBatches = async (req, res) => {
  try {
    const criterionId = Number(req.query.criterion_id);
    const [batches] = await safeAcademyQuery(
      `SELECT ob.id, ob.criterion_id, ob.batch_no, ob.start_date, ob.days, ob.is_active, ob.observer_scope, ob.training_batch_id,
              ${TRAINING_BATCH_LABEL} AS training_batch_label
       FROM tr_ojt_batch ob
       ${TRAINING_BATCH_JOIN}
       ${criterionId ? "WHERE ob.criterion_id = ?" : ""}
       ORDER BY ob.batch_no ASC`,
      criterionId ? [criterionId] : []
    );
    if (!batches.length) return res.json({ data: [] });

    const [ojts] = await safeAcademyQuery(`SELECT id, ojt_batch_id, start_date, days FROM tr_ojt WHERE ojt_batch_id IN (?)`, [
      batches.map((b) => b.id),
    ]);
    const ojtIds = ojts.map((o) => o.id);
    const [subskills] = ojtIds.length
      ? await safeAcademyQuery(`SELECT id, ojt_id, criterion_id FROM tr_ojt_subskill WHERE ojt_id IN (?)`, [ojtIds])
      : [[]];
    const [scores] = ojtIds.length
      ? await safeAcademyQuery(`SELECT ojt_id, score_date, ojt_subskill_id, score FROM tr_ojt_score WHERE ojt_id IN (?)`, [ojtIds])
      : [[]];
    const today = await getToday();

    res.json({
      data: batches.map((b) => {
        const mine = ojts.filter((o) => o.ojt_batch_id === b.id);
        let scored = 0;
        let total = 0;
        for (const o of mine) {
          const counts = assessmentCounts(o, subskills.filter((s) => s.ojt_id === o.id), scores.filter((s) => s.ojt_id === o.id));
          scored += counts.scored_count;
          total += counts.total_count;
        }
        const end = endDateOf(b);
        return {
          ...b,
          end_date: end,
          phase: ojtPhase(b.start_date, end, today),
          participant_count: mine.length,
          scored_count: scored,
          total_count: total,
        };
      }),
    });
  } catch (err) {
    console.error("getOjtBatches error:", err);
    res.status(500).json({ message: "Gagal memuat daftar batch OJT" });
  }
};

export const getOjtBatchById = async (req, res) => {
  try {
    const [[batch]] = await safeAcademyQuery(
      `SELECT ob.id, ob.criterion_id, ob.batch_no, ob.start_date, ob.days, ob.is_active, ob.observer_scope, ob.training_batch_id,
              c.name AS type_name, c.master_id, m.name AS master_name, ${TRAINING_BATCH_LABEL} AS training_batch_label
       FROM tr_ojt_batch ob
       JOIN mst_ojt_criterion c ON c.id = ob.criterion_id
       JOIN mst_ojt_master m ON m.id = c.master_id
       ${TRAINING_BATCH_JOIN}
       WHERE ob.id = ?`,
      [req.params.id]
    );
    if (!batch) return res.status(404).json({ message: "Batch OJT tidak ditemukan" });

    const [batchObservers] = await safeAcademyQuery(`SELECT employee_id FROM tr_ojt_batch_observer WHERE ojt_batch_id = ? ORDER BY id`, [batch.id]);
    const [ojts] = await safeAcademyQuery(`SELECT id, employee_id, start_date, days FROM tr_ojt WHERE ojt_batch_id = ? ORDER BY id`, [batch.id]);
    const ojtIds = ojts.map((o) => o.id);
    const [subskills] = ojtIds.length
      ? await safeAcademyQuery(`SELECT id, ojt_id, criterion_id FROM tr_ojt_subskill WHERE ojt_id IN (?)`, [ojtIds])
      : [[]];
    const [scores] = ojtIds.length
      ? await safeAcademyQuery(`SELECT ojt_id, score_date, ojt_subskill_id, score FROM tr_ojt_score WHERE ojt_id IN (?)`, [ojtIds])
      : [[]];
    const [[{ photoCount }]] = ojtIds.length
      ? await safeAcademyQuery(`SELECT COUNT(*) AS photoCount FROM tr_ojt_photo WHERE ojt_id IN (?)`, [ojtIds])
      : [[{ photoCount: 0 }]];
    const [personObservers] = ojtIds.length
      ? await safeAcademyQuery(`SELECT ojt_id, employee_id FROM tr_ojt_observer WHERE ojt_id IN (?)`, [ojtIds])
      : [[]];

    const names = await getNames([
      ...batchObservers.map((o) => o.employee_id),
      ...ojts.map((o) => o.employee_id),
      ...personObservers.map((o) => o.employee_id),
    ]);
    const nameOf = (id) => names.get(id) ?? "Karyawan tidak ditemukan";
    const today = await getToday();
    const end = endDateOf(batch);

    res.json({
      data: {
        ...batch,
        end_date: end,
        phase: ojtPhase(batch.start_date, end, today),
        has_assessment: scores.length > 0 || photoCount > 0,
        observers: batchObservers.map((o) => ({ employee_id: o.employee_id, full_name: nameOf(o.employee_id) })),
        participants: ojts.map((o) => ({
          ojt_id: o.id,
          employee_id: o.employee_id,
          full_name: nameOf(o.employee_id),
          phase: ojtPhase(o.start_date, endDateOf(o), today),
          observers: personObservers.filter((p) => p.ojt_id === o.id).map((p) => nameOf(p.employee_id)),
          ...assessmentCounts(o, subskills.filter((s) => s.ojt_id === o.id), scores.filter((s) => s.ojt_id === o.id)),
        })),
      },
    });
  } catch (err) {
    console.error("getOjtBatchById error:", err);
    res.status(500).json({ message: "Gagal memuat batch OJT" });
  }
};

// ─── Buat, ubah, aktif, hapus ─────────────────────────────────────────────

export const createOjtBatch = async (req, res) => {
  const body = req.body;
  const invalid = validateOjtBatchPayload(body);
  if (invalid) return res.status(400).json({ message: invalid });

  try {
    const [[jenis]] = await safeAcademyQuery(`SELECT id, is_active FROM mst_ojt_criterion WHERE id = ?`, [body.criterion_id]);
    if (!jenis || !jenis.is_active) return res.status(400).json({ message: "Jenis tidak ditemukan atau nonaktif" });

    const found = await getAcademyEmployees(body.employee_ids);
    const problem =
      (await checkTrainingBatch(body.training_batch_id)) ??
      (await checkCriteria([jenis.id])) ??
      (await checkObservers(body.observer_ids)) ??
      (found.length === body.employee_ids.length ? null : "Ada peserta yang bukan karyawan Waschen, Cleanox, atau IKM aktif");
    if (problem) return res.status(400).json({ message: problem });

    const userId = req.session.employeeId;
    const conn = await academyPool.getConnection();
    try {
      await conn.beginTransaction();
      // Baris jenis dikunci supaya dua batch serentak tidak mendapat nomor yang sama.
      await conn.query(`SELECT id FROM mst_ojt_criterion WHERE id = ? FOR UPDATE`, [jenis.id]);
      const [[{ nextNo }]] = await conn.query(
        `SELECT COALESCE(MAX(batch_no), 0) + 1 AS nextNo FROM tr_ojt_batch WHERE criterion_id = ?`,
        [jenis.id]
      );
      const [inserted] = await conn.query(
        `INSERT INTO tr_ojt_batch (criterion_id, batch_no, training_batch_id, start_date, days, observer_scope, created_by)
         VALUES (?, ?, ?, ?, ?, 'BATCH', ?)`,
        [jenis.id, nextNo, body.training_batch_id ?? null, body.start_date, body.days, userId]
      );
      const batch = {
        id: inserted.insertId,
        criterion_id: jenis.id,
        training_batch_id: body.training_batch_id ?? null,
        start_date: body.start_date,
        days: body.days,
      };
      await rewriteObservers(conn, batch.id, [], body.observer_ids, userId);
      for (const employeeId of body.employee_ids) {
        await addPerson(conn, batch, employeeId, body.observer_ids, userId);
      }
      await conn.commit();
      res.status(201).json({ id: batch.id, message: "Batch OJT dibuat" });
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  } catch (err) {
    console.error("createOjtBatch error:", err);
    res.status(500).json({ message: "Gagal membuat batch OJT" });
  }
};

/**
 * Mengubah tanggal, jumlah hari, batch training, peserta, dan pemantau. Jenis batch tetap.
 * Peserta ber-nilai atau berfoto tidak bisa dikeluarkan.
 * Batch berpemantau per orang (data lama) tidak mengubah pemantau dan tidak menerima peserta baru.
 */
export const updateOjtBatch = async (req, res) => {
  const conn = await academyPool.getConnection();
  const fail = async (status, message) => {
    await conn.rollback();
    res.status(status).json({ message });
  };

  try {
    await conn.beginTransaction();
    const [[current]] = await conn.query(
      `SELECT id, criterion_id, training_batch_id, observer_scope FROM tr_ojt_batch WHERE id = ? FOR UPDATE`,
      [req.params.id]
    );
    if (!current) return await fail(404, "Batch OJT tidak ditemukan");

    const perBatchObservers = current.observer_scope === "BATCH";
    const body = req.body;
    const invalid = validateOjtBatchPayload(body, { isEdit: true, observersRequired: perBatchObservers });
    if (invalid) return await fail(400, invalid);

    const [persons] = await conn.query(`SELECT id, employee_id FROM tr_ojt WHERE ojt_batch_id = ?`, [current.id]);
    const personIds = persons.map((p) => p.id);
    const [scored] = personIds.length ? await conn.query(`SELECT DISTINCT ojt_id, score_date FROM tr_ojt_score WHERE ojt_id IN (?)`, [personIds]) : [[]];
    const [photos] = personIds.length ? await conn.query(`SELECT DISTINCT ojt_id, photo_date FROM tr_ojt_photo WHERE ojt_id IN (?)`, [personIds]) : [[]];

    const allowed = new Set(scorableDates(body.start_date, body.days));
    if (scored.some((s) => !allowed.has(s.score_date)) || photos.some((p) => !allowed.has(p.photo_date))) {
      return await fail(400, "Hari pertama atau hari terakhir yang sudah dinilai atau punya foto tidak boleh berubah");
    }

    const existingEmployees = persons.map((p) => p.employee_id);
    const addedEmployees = body.employee_ids.filter((id) => !existingEmployees.includes(id));
    const removed = persons.filter((p) => !body.employee_ids.includes(p.employee_id));
    if (addedEmployees.length && !perBatchObservers) {
      return await fail(400, "Batch ini memakai pemantau per orang (data lama), peserta baru tidak bisa ditambahkan");
    }
    const assessedIds = new Set([...scored.map((s) => s.ojt_id), ...photos.map((p) => p.ojt_id)]);
    if (removed.some((p) => assessedIds.has(p.id))) {
      return await fail(400, "Ada peserta yang sudah punya nilai atau foto, tidak bisa dikeluarkan");
    }

    const foundAdded = addedEmployees.length ? await getAcademyEmployees(addedEmployees) : [];
    const problem =
      (await checkTrainingBatch(body.training_batch_id)) ??
      (perBatchObservers ? await checkObservers(body.observer_ids) : null) ??
      (foundAdded.length === addedEmployees.length ? null : "Ada peserta yang bukan karyawan Waschen, Cleanox, atau IKM aktif");
    if (problem) return await fail(400, problem);

    const userId = req.session.employeeId;
    const batch = {
      id: current.id,
      criterion_id: current.criterion_id,
      training_batch_id: body.training_batch_id ?? null,
      start_date: body.start_date,
      days: body.days,
    };
    await conn.query(`UPDATE tr_ojt_batch SET training_batch_id = ?, start_date = ?, days = ? WHERE id = ?`, [
      batch.training_batch_id,
      batch.start_date,
      batch.days,
      batch.id,
    ]);
    for (const person of removed) {
      await conn.query(`DELETE FROM tr_ojt_observer WHERE ojt_id = ?`, [person.id]);
      await conn.query(`DELETE FROM tr_ojt_subskill WHERE ojt_id = ?`, [person.id]);
      await conn.query(`DELETE FROM tr_ojt WHERE id = ?`, [person.id]);
    }

    const remaining = persons.filter((p) => body.employee_ids.includes(p.employee_id));
    for (const person of remaining) {
      const participantId = await findParticipantId(conn, batch.training_batch_id, person.employee_id);
      await conn.query(`UPDATE tr_ojt SET start_date = ?, days = ?, participant_id = ? WHERE id = ?`, [
        batch.start_date,
        batch.days,
        participantId,
        person.id,
      ]);
    }

    const observerIds = perBatchObservers ? body.observer_ids : [];
    for (const employeeId of addedEmployees) {
      await addPerson(conn, batch, employeeId, observerIds, userId);
    }
    if (perBatchObservers) {
      await rewriteObservers(conn, batch.id, remaining.map((p) => p.id), body.observer_ids, userId);
    }

    await conn.commit();
    res.json({ message: "Batch OJT diperbarui" });
  } catch (err) {
    await conn.rollback();
    console.error("updateOjtBatch error:", err);
    res.status(500).json({ message: "Gagal memperbarui batch OJT" });
  } finally {
    conn.release();
  }
};

export const setOjtBatchActive = async (req, res) => {
  try {
    const [result] = await safeAcademyQuery(`UPDATE tr_ojt_batch SET is_active = ? WHERE id = ?`, [req.body.is_active ? 1 : 0, req.params.id]);
    if (!result.affectedRows) return res.status(404).json({ message: "Batch OJT tidak ditemukan" });
    res.json({ message: "Status batch OJT diperbarui" });
  } catch (err) {
    console.error("setOjtBatchActive error:", err);
    res.status(500).json({ message: "Gagal memperbarui status batch OJT" });
  }
};

export const deleteOjtBatch = async (req, res) => {
  const conn = await academyPool.getConnection();
  try {
    await conn.beginTransaction();
    const [[batch]] = await conn.query(`SELECT id FROM tr_ojt_batch WHERE id = ? FOR UPDATE`, [req.params.id]);
    if (!batch) {
      await conn.rollback();
      return res.status(404).json({ message: "Batch OJT tidak ditemukan" });
    }
    const [[{ n }]] = await conn.query(`SELECT COUNT(*) AS n FROM tr_ojt WHERE ojt_batch_id = ?`, [batch.id]);
    if (n) {
      await conn.rollback();
      return res.status(400).json({ message: "Batch sudah punya peserta, nonaktifkan saja" });
    }
    await conn.query(`DELETE FROM tr_ojt_batch_observer WHERE ojt_batch_id = ?`, [batch.id]);
    await conn.query(`DELETE FROM tr_ojt_batch WHERE id = ?`, [batch.id]);
    await conn.commit();
    res.json({ message: "Batch OJT dihapus" });
  } catch (err) {
    await conn.rollback();
    console.error("deleteOjtBatch error:", err);
    res.status(500).json({ message: "Gagal menghapus batch OJT" });
  } finally {
    conn.release();
  }
};
