import { safeAcademyQuery, safeQuery } from "../../db/pool.js";
import { indicatorAverages } from "./utils/academyDashboard.js";
import { averageScore } from "./utils/academyScoring.js";
import { scorableDates } from "./utils/academyOjt.js";
import { academyOutletName, getAcademyEmployees } from "./batchController.js";

import { mstOutlet } from "../../utils/outletSource.js";
const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const round1 = (value) => Math.round((value + Number.EPSILON) * 10) / 10;
const NOT_FOUND = "Karyawan tidak ditemukan";

async function getNames(employeeIds) {
  if (!employeeIds.length) return new Map();
  const [rows] = await safeQuery(`SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (?)`, [employeeIds]);
  return new Map(rows.map((r) => [r.employee_id, r.full_name]));
}

/** Nama, cabang, dan bagian karyawan Waschen dan Cleanox. Karyawan yang sudah keluar tidak ada di hasil, namanya "Karyawan tidak ditemukan". */
export async function employeeInfo(employeeIds) {
  const ids = [...new Set(employeeIds)];
  if (!ids.length) return new Map();
  const [employees, [outlets]] = await Promise.all([getAcademyEmployees(ids), safeQuery(`SELECT id, name FROM ${mstOutlet()}`)]);
  const outletName = new Map(outlets.map((o) => [o.id, o.name]));
  const info = new Map(employees.map((e) => [e.employee_id, { full_name: e.full_name, outlet_name: academyOutletName(e, outletName), role: e.role }]));
  return new Map(ids.map((id) => [id, info.get(id) ?? { full_name: NOT_FOUND, outlet_name: null, role: null }]));
}

/** Bulan dari ?month=YYYY-MM; tidak valid berarti bulan berjalan. */
async function monthOf(req) {
  if (MONTH.test(String(req.query.month))) return req.query.month;
  const [[{ current }]] = await safeAcademyQuery(`SELECT DATE_FORMAT(NOW(), '%Y-%m') AS current`);
  return current;
}

// Rentang tanggal mulai batch (training tidak batal, dan OJT) untuk pilihan bulan dan tahun dashboard.
export const getDashboardPeriods = async (req, res) => {
  try {
    const [[row]] = await safeAcademyQuery(
      `SELECT DATE_FORMAT(MIN(d), '%Y-%m-%d') AS first, DATE_FORMAT(MAX(d), '%Y-%m-%d') AS last
       FROM (
         SELECT start_at AS d FROM tr_training_batch WHERE status <> 'CANCELLED'
         UNION ALL
         SELECT start_date AS d FROM tr_ojt_batch
       ) t`
    );
    res.json({ data: { first: row.first, last: row.last } });
  } catch (err) {
    res.status(500).json({ message: err.message });
  }
};

// Baris peserta training pada batch yang mulai di bulan itu; angka dihitung di frontend.
export const getTrainingDashboard = async (req, res) => {
  try {
    const month = await monthOf(req);
    const [rows] = await safeAcademyQuery(
      `SELECT p.employee_id, m.id AS master_id, m.name AS master_name, t.id AS jenis_id, t.name AS jenis_name,
              p.status, p.pre_score, p.post_score, p.mentor_score, p.feedback_score, p.final_score, p.result_status
       FROM tr_participant p
       JOIN tr_training_batch b ON b.id = p.batch_id
       JOIN mst_training t ON t.id = b.training_id
       JOIN mst_training_master m ON m.id = t.master_id
       WHERE b.status = 'SCHEDULED' AND DATE_FORMAT(b.start_at, '%Y-%m') = ?`,
      [month]
    );
    const info = await employeeInfo(rows.map((r) => r.employee_id));
    res.json({
      month,
      rows: rows.map((r) => ({ ...r, full_name: info.get(r.employee_id).full_name, outlet_name: info.get(r.employee_id).outlet_name })),
    });
  } catch (err) {
    console.error("getTrainingDashboard error:", err);
    res.status(500).json({ message: "Gagal memuat dashboard training" });
  }
};

// Satu baris per peserta OJT; awal = rata-rata nilai hari pertama, akhir = hari terakhir (null bila belum dinilai).
export const getOjtDashboard = async (req, res) => {
  try {
    const month = await monthOf(req);
    const [ojts] = await safeAcademyQuery(
      `SELECT o.id AS ojt_id, o.employee_id, o.start_date, o.days, c.id AS criterion_id, c.name AS criterion_name
       FROM tr_ojt o
       JOIN tr_ojt_batch ob ON ob.id = o.ojt_batch_id
       JOIN mst_ojt_criterion c ON c.id = ob.criterion_id
       WHERE ob.is_active = 1 AND DATE_FORMAT(ob.start_date, '%Y-%m') = ?`,
      [month]
    );
    const [scores] = ojts.length
      ? await safeAcademyQuery(`SELECT ojt_id, score_date, score FROM tr_ojt_score WHERE ojt_id IN (?)`, [ojts.map((o) => o.ojt_id)])
      : [[]];
    const info = await employeeInfo(ojts.map((o) => o.employee_id));
    const rows = ojts.map(({ ojt_id, ...o }) => {
      const [first, last] = scorableDates(o.start_date, o.days);
      const on = (date) => averageScore(scores.filter((s) => s.ojt_id === ojt_id && s.score_date === date).map((s) => s.score));
      const person = info.get(o.employee_id);
      return { ...o, full_name: person.full_name, outlet_name: person.outlet_name, role: person.role, awal: on(first), akhir: on(last) };
    });
    res.json({ month, rows });
  } catch (err) {
    console.error("getOjtDashboard error:", err);
    res.status(500).json({ message: "Gagal memuat dashboard OJT" });
  }
};

// Jawaban feedback peserta pada batch yang mulai di bulan itu. Saran terbuka tanpa nama peserta.
export const getFeedbackDashboard = async (req, res) => {
  try {
    const month = await monthOf(req);
    const scope = `JOIN tr_participant p ON p.id = a.participant_id
       JOIN tr_training_batch b ON b.id = p.batch_id
       JOIN mst_training t ON t.id = b.training_id
       JOIN mst_feedback_question q ON q.id = a.feedback_question_id
       WHERE b.status = 'SCHEDULED' AND DATE_FORMAT(b.start_at, '%Y-%m') = ?`;
    const [[participants], [scale], [open]] = await Promise.all([
      safeAcademyQuery(
        `SELECT p.id AS participant_id, t.id AS jenis_id, t.name AS jenis_name, p.status, p.feedback_score
         FROM tr_participant p
         JOIN tr_training_batch b ON b.id = p.batch_id
         JOIN mst_training t ON t.id = b.training_id
         WHERE b.status = 'SCHEDULED' AND DATE_FORMAT(b.start_at, '%Y-%m') = ?`,
        [month]
      ),
      safeAcademyQuery(
        `SELECT a.participant_id, t.id AS jenis_id, t.name AS jenis_name, q.question_text AS question, a.score
         FROM tr_feedback_answer a ${scope} AND q.type = 'SCALE' AND a.score IS NOT NULL`,
        [month]
      ),
      safeAcademyQuery(
        `SELECT t.id AS jenis_id, t.name AS jenis_name, a.answer_text AS text
         FROM tr_feedback_answer a ${scope} AND q.type = 'OPEN' AND TRIM(COALESCE(a.answer_text, '')) <> ''
         ORDER BY a.id DESC`,
        [month]
      ),
    ]);
    res.json({ month, participants, scale, open });
  } catch (err) {
    console.error("getFeedbackDashboard error:", err);
    res.status(500).json({ message: "Gagal memuat dashboard feedback" });
  }
};

// Rata-rata nilai per indikator dari tiga sumber, skala 1–4; frontend menyaring dan mengurutkan.
export const getSkillGapDashboard = async (_req, res) => {
  try {
    const [[training], [ojt], [matrix]] = await Promise.all([
      safeAcademyQuery(
        `SELECT 'Training' AS source, i.indicator_text AS name, t.name AS \`group\`, ROUND(AVG(s.score), 1) AS average, COUNT(*) AS count
         FROM tr_mentor_score s
         JOIN mst_mentor_indicator i ON i.id = s.indicator_id
         JOIN tr_participant p ON p.id = s.participant_id
         JOIN tr_training_batch b ON b.id = p.batch_id
         JOIN mst_training t ON t.id = b.training_id
         WHERE p.status = 'FEEDBACK_DONE' AND b.status = 'SCHEDULED'
           AND (i.category = 'SIKAP' OR i.topic_id IN (SELECT pt.topic_id FROM tr_participant_topic pt WHERE pt.participant_id = p.id))
         GROUP BY i.indicator_text, t.id, t.name`
      ),
      safeAcademyQuery(
        `SELECT 'OJT' AS source, st.name AS name, c.name AS \`group\`, ROUND(AVG(sc.score), 1) AS average, COUNT(*) AS count
         FROM tr_ojt_score sc
         JOIN (SELECT ojt_id, ojt_subskill_id, MAX(score_date) AS d FROM tr_ojt_score GROUP BY ojt_id, ojt_subskill_id) l
           ON l.ojt_id = sc.ojt_id AND l.ojt_subskill_id = sc.ojt_subskill_id AND l.d = sc.score_date
         JOIN tr_ojt_subskill st ON st.id = sc.ojt_subskill_id
         JOIN tr_ojt o ON o.id = sc.ojt_id
         JOIN tr_ojt_batch ob ON ob.id = o.ojt_batch_id
         JOIN mst_ojt_criterion c ON c.id = ob.criterion_id
         GROUP BY st.name, c.id, c.name`
      ),
      safeAcademyQuery(
        `SELECT 'Skill Matrix' AS source, i.name AS name, sp.name AS \`group\`, ROUND(AVG(d.score), 1) AS average, COUNT(*) AS count
         FROM tr_sm_assessment a
         JOIN (SELECT MAX(id) AS id FROM tr_sm_assessment GROUP BY employee_id, position_id) l ON l.id = a.id
         JOIN tr_sm_assessment_detail d ON d.assessment_id = a.id
         JOIN mst_sm_indicator i ON i.id = d.indicator_id
         JOIN mst_sm_position sp ON sp.id = a.position_id
         GROUP BY i.name, sp.id, sp.name`
      ),
    ]);
    res.json({ items: [...training, ...ojt, ...matrix].map((r) => ({ ...r, average: Number(r.average) })) });
  } catch (err) {
    console.error("getSkillGapDashboard error:", err);
    res.status(500).json({ message: "Gagal memuat skill gap" });
  }
};

export const getSkillDashboard = async (req, res) => {
  try {
    const { position_id, outlet_id, from, to } = req.query;
    const filters = [];
    const params = [];
    if (Number(outlet_id)) {
      filters.push("outlet_id = ?");
      params.push(Number(outlet_id));
    }
    if (DATE.test(String(from))) {
      filters.push("assessed_at >= ?");
      params.push(from);
    }
    if (DATE.test(String(to))) {
      filters.push("assessed_at < DATE_ADD(?, INTERVAL 1 DAY)");
      params.push(to);
    }
    if (Number(position_id)) {
      filters.push("position_id = ?");
      params.push(Number(position_id));
    }

    // Penilaian terbaru per karyawan per posisi di dalam filter.
    const [assessments] = await safeAcademyQuery(
      `SELECT a.id, a.employee_id, a.position_id, a.score, a.star, sp.name AS position_name
       FROM tr_sm_assessment a
       JOIN (SELECT MAX(id) AS id FROM tr_sm_assessment
             ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
             GROUP BY employee_id, position_id) last ON last.id = a.id
       JOIN mst_sm_position sp ON sp.id = a.position_id
       ORDER BY sp.sort_order, sp.name`,
      params
    );
    const [positions] = await safeAcademyQuery(`SELECT id, name FROM mst_sm_position WHERE is_active = 1 ORDER BY sort_order, name`);
    const [outlets] = await safeQuery(`SELECT id, name FROM ${mstOutlet()} ORDER BY name`);
    const names = await getNames([...new Set(assessments.map((a) => a.employee_id))]);

    const byPosition = new Map();
    for (const a of assessments) {
      if (!byPosition.has(a.position_id)) byPosition.set(a.position_id, { position_id: a.position_id, name: a.position_name, rows: [] });
      byPosition.get(a.position_id).rows.push({ ...a, full_name: names.get(a.employee_id) ?? "Karyawan tidak ditemukan" });
    }
    const groups = [...byPosition.values()];
    const people = (rows) => rows.map((r) => ({ employee_id: r.employee_id, full_name: r.full_name, star: r.star, score: r.score }));

    const gapPositionId = Number(position_id) || groups[0]?.position_id;
    const gapIds = assessments.filter((a) => a.position_id === gapPositionId).map((a) => a.id);
    const [details] = gapIds.length
      ? await safeAcademyQuery(
          `SELECT d.indicator_id, i.name AS indicator_name, d.score
           FROM tr_sm_assessment_detail d JOIN mst_sm_indicator i ON i.id = d.indicator_id
           WHERE d.assessment_id IN (?)`,
          [gapIds]
        )
      : [[]];

    res.json({
      positions,
      outlets,
      averages: groups.map((g) => ({
        position_id: g.position_id,
        name: g.name,
        count: g.rows.length,
        average: round1(g.rows.reduce((sum, r) => sum + Number(r.score), 0) / g.rows.length),
      })),
      masters: groups
        .map((g) => ({ position_id: g.position_id, name: g.name, people: people(g.rows.filter((r) => r.star === 4)) }))
        .filter((g) => g.people.length),
      needs_training: groups
        .map((g) => ({ position_id: g.position_id, name: g.name, people: people(g.rows.filter((r) => r.star <= 2)) }))
        .filter((g) => g.people.length),
      gap: {
        position_id: gapPositionId ?? null,
        position_name: groups.find((g) => g.position_id === gapPositionId)?.name ?? null,
        indicators: indicatorAverages(details),
      },
    });
  } catch (err) {
    console.error("getSkillDashboard error:", err);
    res.status(500).json({ message: "Gagal memuat dashboard skill matrix" });
  }
};
