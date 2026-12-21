import { safeAcademyQuery as query, safeQuery } from "../../db/pool.js";
import { mstOutlet } from "../../utils/outletSource.js";
import { averageScore } from "./utils/academyScoring.js";
import { groupSikap, isAdditional, ojtProgress, pickGapAndBest } from "./utils/academyRapor.js";
import { academyOutletName, getAcademyEmployees } from "./batchController.js";

// Aturan rapor sama dengan waschen-mobile/api/controllers/academy/rapor.controller.js. Ubah keduanya bersamaan.
const round1 = (value) => Math.round((Number(value) + Number.EPSILON) * 10) / 10;

const LATEST_ASSESSMENT = `(SELECT MAX(id) AS id FROM tr_sm_assessment GROUP BY employee_id, position_id)`;

/** Nama posisi Skill Matrix aktif per bagian (role_key); posisi pertama yang terhubung ke bagian itu. */
async function positionNames() {
  const [rows] = await query(`SELECT name, role_key FROM mst_sm_position WHERE is_active = 1 AND role_key IS NOT NULL ORDER BY id`);
  const names = new Map();
  for (const r of rows) if (!names.has(r.role_key)) names.set(r.role_key, r.name);
  return names;
}

/** Karyawan Cleanox dan IKM tidak punya Bagian: nama posisi aktif pertama (sort_order, nama) yang mereka ikuti dari penugasan admin. */
async function assignedPositionNames(employeeIds) {
  if (!employeeIds.length) return new Map();
  const [rows] = await query(
    `SELECT pe.employee_id, sp.name
     FROM mst_sm_position_employee pe JOIN mst_sm_position sp ON sp.id = pe.position_id AND sp.is_active = 1
     WHERE pe.employee_id IN (?) ORDER BY sp.sort_order, sp.name`,
    [employeeIds]
  );
  const names = new Map();
  for (const r of rows) if (!names.has(r.employee_id)) names.set(r.employee_id, r.name);
  return names;
}

async function outletNames() {
  const [outlets] = await safeQuery(`SELECT id, name FROM ${mstOutlet()}`);
  return new Map(outlets.map((o) => [o.id, o.name]));
}

/** Riwayat training yang rapornya siap, beserta skor mentor per indikator (Praktik dari topik peserta, Sikap untuk semua). */
async function loadTraining(employeeId) {
  const [rows] = await query(
    `SELECT p.id, p.pre_score, p.post_score, p.mentor_score, p.final_score, p.result_status, b.start_at, t.name AS program
     FROM tr_participant p
     JOIN tr_training_batch b ON b.id = p.batch_id
     JOIN mst_training t ON t.id = b.training_id
     WHERE p.employee_id = ? AND p.status = 'FEEDBACK_DONE' AND p.final_score IS NOT NULL AND b.status = 'SCHEDULED'
     ORDER BY b.start_at DESC, p.id DESC`,
    [employeeId]
  );
  const [scores] = rows.length
    ? await query(
        `SELECT s.participant_id, s.score, i.category, i.indicator_text, c.name AS criterion_name
         FROM tr_mentor_score s
         JOIN mst_mentor_indicator i ON i.id = s.indicator_id
         LEFT JOIN mst_sikap_criterion c ON c.id = i.sikap_criterion_id
         WHERE s.participant_id IN (?)
           AND (i.category = 'SIKAP' OR i.topic_id IN (SELECT topic_id FROM tr_participant_topic WHERE participant_id = s.participant_id))`,
        [rows.map((r) => r.id)]
      )
    : [[]];
  const programOf = new Map(rows.map((r) => [r.id, r.program]));
  return {
    history: rows.map((r) => ({
      program: r.program,
      start_at: r.start_at,
      pre: r.pre_score,
      post: r.post_score,
      mentor: r.mentor_score,
      final: r.final_score,
      result_status: r.result_status,
    })),
    mentorItems: scores.map((s) => ({
      name: `${s.indicator_text} (${programOf.get(s.participant_id)})`,
      source: "Penilaian mentor",
      score: Number(s.score),
    })),
    sikapEntries: scores
      .filter((s) => s.category === "SIKAP")
      .map((s) => ({ name: s.criterion_name ?? `Sikap saat ${programOf.get(s.participant_id)}`, score: Number(s.score) })),
  };
}

/** Riwayat OJT, termasuk OJT yang tidak terikat peserta training. Nilai sub-skill di pool memakai hari terakhir yang sudah dinilai. */
async function loadOjt(employeeId) {
  const [ojts] = await query(
    `SELECT o.id, o.start_date, o.days, COALESCE(c.name, 'OJT') AS program
     FROM tr_ojt o
     LEFT JOIN tr_ojt_batch ob ON ob.id = o.ojt_batch_id
     LEFT JOIN mst_ojt_criterion c ON c.id = ob.criterion_id
     WHERE o.employee_id = ?
     ORDER BY o.start_date DESC, o.id DESC`,
    [employeeId]
  );
  if (!ojts.length) return { history: [], items: [] };

  const ids = ojts.map((o) => o.id);
  const [scores] = await query("SELECT ojt_id, score_date, ojt_subskill_id, score FROM tr_ojt_score WHERE ojt_id IN (?)", [ids]);
  const [subskills] = await query("SELECT id, ojt_id, name FROM tr_ojt_subskill WHERE ojt_id IN (?)", [ids]);

  const items = [];
  const history = ojts.map((o) => {
    const own = scores.filter((s) => s.ojt_id === o.id);
    const progress = ojtProgress(own, o.start_date, o.days);
    for (const sub of subskills.filter((s) => s.ojt_id === o.id)) {
      const last = own.filter((s) => s.ojt_subskill_id === sub.id).sort((a, b) => String(b.score_date).localeCompare(String(a.score_date)))[0];
      if (last) items.push({ name: `${sub.name} (${o.program})`, source: "Penilaian OJT", score: Number(last.score) });
    }
    return { program: o.program, start_date: o.start_date, end_date: progress.lastDate, awal: progress.awal, akhir: progress.akhir, peningkatan: progress.peningkatan };
  });
  return { history, items };
}

async function loadMentor(employeeId) {
  const [rows] = await query(
    `SELECT t.name AS program, b.start_at,
            (SELECT COUNT(*) FROM tr_participant p WHERE p.batch_id = b.id) AS peserta,
            (SELECT AVG(p.feedback_score) FROM tr_participant p WHERE p.batch_id = b.id AND p.feedback_score IS NOT NULL) AS rating
     FROM tr_batch_mentor m
     JOIN tr_training_batch b ON b.id = m.batch_id
     JOIN mst_training t ON t.id = b.training_id
     WHERE m.employee_id = ? AND b.status = 'SCHEDULED'
     ORDER BY b.start_at DESC, b.id DESC`,
    [employeeId]
  );
  return rows.map((r) => ({ program: r.program, start_at: r.start_at, peserta: r.peserta, rating: r.rating === null ? null : round1(r.rating) }));
}

/** Penilaian Skill Matrix terbaru tiap posisi, beserta nilai tiap indikator. */
async function loadPositions(employeeId, employeeRole) {
  const [assessments] = await query(
    `SELECT a.id, sp.name AS position_name, sp.role_key, a.score, a.star
     FROM tr_sm_assessment a
     JOIN (SELECT position_id, MAX(id) AS id FROM tr_sm_assessment WHERE employee_id = ? GROUP BY position_id) last ON last.id = a.id
     JOIN mst_sm_position sp ON sp.id = a.position_id
     ORDER BY sp.sort_order, sp.name`,
    [employeeId]
  );
  if (!assessments.length) return { positions: [], items: [], sikapEntries: [] };

  const [details] = await query(
    `SELECT d.assessment_id, d.score, d.category_weight, i.name AS indicator_name, c.id AS category_id, c.name AS category_name, c.kind
     FROM tr_sm_assessment_detail d
     JOIN mst_sm_indicator i ON i.id = d.indicator_id
     JOIN mst_sm_category c ON c.id = i.category_id
     WHERE d.assessment_id IN (?)
     ORDER BY c.sort_order, c.id, i.sort_order, i.id`,
    [assessments.map((a) => a.id)]
  );

  const items = [];
  const sikapEntries = [];
  const positions = assessments.map((a) => {
    const own = details.filter((d) => d.assessment_id === a.id);
    for (const d of own) {
      items.push({ name: `${d.indicator_name} (${a.position_name})`, source: "Skill matrix", score: Number(d.score) });
      if (d.kind === "SIKAP") sikapEntries.push({ name: d.category_name, score: Number(d.score) });
    }
    const categories = [...new Map(own.map((d) => [d.category_id, d])).values()].map((c) => {
      const rows = own.filter((d) => d.category_id === c.category_id);
      return {
        name: c.category_name,
        kind: c.kind,
        weight: Number(c.category_weight),
        average: averageScore(rows.map((r) => r.score)),
        items: rows.map((r) => ({ name: r.indicator_name, score: Number(r.score) })),
      };
    });
    return { id: a.id, position_name: a.position_name, score: a.score, star: a.star, additional: isAdditional(a.role_key, employeeRole), categories };
  });
  return { positions, items, sikapEntries };
}

/** Rapor satu karyawan Waschen, Cleanox, atau IKM: training, OJT, peran mentor, kompetensi per posisi, dan sikap. */
export const getRaporDetail = async (req, res) => {
  try {
    const employeeId = Number(req.params.employeeId);
    if (!Number.isInteger(employeeId) || employeeId <= 0) return res.status(400).json({ message: "ID karyawan tidak valid" });
    const [employee] = await getAcademyEmployees([employeeId]);
    if (!employee) return res.status(404).json({ message: "Karyawan tidak ditemukan" });

    const [outlets, positions, assigned] = await Promise.all([outletNames(), positionNames(), assignedPositionNames([employeeId])]);
    const role = employee.role ?? null;
    const [training, ojt, mentor, skill] = await Promise.all([
      loadTraining(employeeId),
      loadOjt(employeeId),
      loadMentor(employeeId),
      loadPositions(employeeId, role),
    ]);

    const { gap, best } = pickGapAndBest([...skill.items, ...training.mentorItems, ...ojt.items]);
    const sikap = groupSikap([...skill.sikapEntries, ...training.sikapEntries]);

    res.json({
      data: {
        profile: {
          full_name: employee.full_name,
          outlet_name: academyOutletName(employee, outlets),
          role,
          position_name: employee.unit === "Waschen" ? positions.get(role) ?? role : assigned.get(employeeId) ?? null,
        },
        gap,
        best,
        training: training.history,
        ojt: ojt.history,
        mentor,
        positions: skill.positions,
        sikap: { perlu: sikap.filter((s) => !s.good), baik: sikap.filter((s) => s.good) },
      },
    });
  } catch (err) {
    console.error("getRaporDetail error:", err);
    res.status(500).json({ message: "Gagal memuat rapor" });
  }
};

/** Daftar karyawan Waschen, Cleanox, dan IKM yang punya data Academy, dengan posisi (bintang) dan nilai sikap. Query massal, bukan per karyawan. */
export const getRaporList = async (_req, res) => {
  try {
    const [[participants], [ojts], [assessed], [mentors]] = await Promise.all([
      query(`SELECT DISTINCT employee_id FROM tr_participant`),
      query(`SELECT DISTINCT employee_id FROM tr_ojt`),
      query(`SELECT DISTINCT employee_id FROM tr_sm_assessment`),
      query(
        `SELECT DISTINCT m.employee_id FROM tr_batch_mentor m JOIN tr_training_batch b ON b.id = m.batch_id
         WHERE m.employee_id IS NOT NULL AND b.status = 'SCHEDULED'`
      ),
    ]);
    const mentorIds = new Set(mentors.map((r) => r.employee_id));
    const ids = [...new Set([...participants, ...ojts, ...assessed, ...mentors].map((r) => r.employee_id))];
    if (!ids.length) return res.json({ rows: [] });

    const employees = await getAcademyEmployees(ids);
    const known = employees.map((e) => e.employee_id);
    if (!known.length) return res.json({ rows: [] });

    const [outlets, names, assigned, [positions], [matrixSikap], [trainingSikap]] = await Promise.all([
      outletNames(),
      positionNames(),
      assignedPositionNames(known),
      query(
        `SELECT a.employee_id, sp.name, sp.role_key, a.score, a.star
         FROM tr_sm_assessment a
         JOIN ${LATEST_ASSESSMENT} l ON l.id = a.id
         JOIN mst_sm_position sp ON sp.id = a.position_id
         WHERE a.employee_id IN (?)
         ORDER BY sp.sort_order, sp.name`,
        [known]
      ),
      query(
        `SELECT a.employee_id, d.score
         FROM tr_sm_assessment a
         JOIN ${LATEST_ASSESSMENT} l ON l.id = a.id
         JOIN tr_sm_assessment_detail d ON d.assessment_id = a.id
         JOIN mst_sm_indicator i ON i.id = d.indicator_id
         JOIN mst_sm_category c ON c.id = i.category_id
         WHERE c.kind = 'SIKAP' AND a.employee_id IN (?)`,
        [known]
      ),
      query(
        `SELECT p.employee_id, s.score
         FROM tr_mentor_score s
         JOIN mst_mentor_indicator i ON i.id = s.indicator_id AND i.category = 'SIKAP'
         JOIN tr_participant p ON p.id = s.participant_id
         JOIN tr_training_batch b ON b.id = p.batch_id
         WHERE p.status = 'FEEDBACK_DONE' AND b.status = 'SCHEDULED' AND p.employee_id IN (?)`,
        [known]
      ),
    ]);

    const rows = employees.map((e) => {
      const sikap = averageScore([...matrixSikap, ...trainingSikap].filter((s) => s.employee_id === e.employee_id).map((s) => s.score));
      return {
        employee_id: e.employee_id,
        full_name: e.full_name,
        outlet_name: academyOutletName(e, outlets),
        role: e.role ?? null,
        position_name: e.unit === "Waschen" ? names.get(e.role) ?? e.role ?? null : assigned.get(e.employee_id) ?? null,
        positions: positions
          .filter((p) => p.employee_id === e.employee_id)
          .map((p) => ({ name: p.name, star: p.star, score: Number(p.score), additional: isAdditional(p.role_key, e.role) })),
        sikap,
        is_mentor: mentorIds.has(e.employee_id),
      };
    });
    res.json({ rows });
  } catch (err) {
    console.error("getRaporList error:", err);
    res.status(500).json({ message: "Gagal memuat daftar rapor" });
  }
};
