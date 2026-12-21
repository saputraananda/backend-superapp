import { academyPool, safeAcademyQuery, safeMyWaschenQuery, safeQuery } from "../../db/pool.js";
import { validateSkillStructure } from "./utils/academySkill.js";
import { validateLoAssignment } from "./utils/academyLo.js";
import { WASCHEN_COMPANY_ID, CLEANOX_COMPANY_ID, IKM_COMPANY_ID, companyUnit, validatePositionCompany } from "./utils/academyCompany.js";
import { getAcademyEmployees } from "./batchController.js";

import { mstOutlet } from "../../utils/outletSource.js";
const LO_COMPANY_ID = 1;

/** Bagian karyawan yang ada saat ini, langsung dari mst_role (DB my_waschen). */
async function getRoles() {
  const [rows] = await safeMyWaschenQuery(
    `SELECT DISTINCT role FROM mst_role WHERE role IS NOT NULL AND role <> '' ORDER BY role`
  );
  return rows.map((r) => r.role);
}

/** role_key kosong = posisi tidak terhubung ke bagian. Selain itu harus ada di mst_role. */
async function resolveRoleKey(value) {
  const key = String(value ?? "").trim();
  if (!key) return { key: null };
  return (await getRoles()).includes(key) ? { key } : { error: "Bagian tidak ditemukan di data karyawan" };
}

const duplicateRoleMessage = (err) =>
  err.code === "ER_DUP_ENTRY" ? "Bagian ini sudah terhubung ke posisi lain" : null;

export const getRoleOptions = async (_req, res) => {
  try {
    res.json({ data: await getRoles() });
  } catch (err) {
    console.error("getRoleOptions error:", err);
    res.status(500).json({ message: "Gagal memuat daftar bagian" });
  }
};

export const getPositions = async (_req, res) => {
  try {
    const [positions] = await safeAcademyQuery(
      `SELECT p.id, p.name, p.company_id, p.role_key, p.is_active,
              (SELECT COUNT(*) FROM mst_sm_position_employee e WHERE e.position_id = p.id) AS member_count
       FROM mst_sm_position p ORDER BY p.is_active DESC, p.sort_order, p.name`
    );
    const [categories] = await safeAcademyQuery(
      `SELECT id, position_id, kind, topic_id, sikap_criterion_id, name, weight FROM mst_sm_category WHERE is_active = 1 ORDER BY sort_order, id`
    );
    const [indicators] = await safeAcademyQuery(
      `SELECT id, category_id, topic_indicator_id, sikap_indicator_id, name FROM mst_sm_indicator WHERE is_active = 1 ORDER BY sort_order, id`
    );

    res.json({
      data: positions.map((position) => ({
        ...position,
        categories: categories
          .filter((c) => c.position_id === position.id)
          .map((c) => ({ ...c, indicators: indicators.filter((i) => i.category_id === c.id) })),
      })),
    });
  } catch (err) {
    console.error("getPositions error:", err);
    res.status(500).json({ message: "Gagal memuat posisi" });
  }
};

/** Pilihan kategori: topik (Master Topik, per master dan jenis) dan kriteria sikap (Master Sikap). Yang nonaktif ikut dikirim agar kategori lama tetap terbaca. */
export const getSkillSources = async (_req, res) => {
  try {
    const [topics] = await safeAcademyQuery(
      `SELECT tp.id, tp.name, tp.is_active, t.name AS jenis_name, m.name AS master_name
       FROM mst_training_topic tp
       JOIN mst_training t ON t.id = tp.training_id
       JOIN mst_training_master m ON m.id = t.master_id
       ORDER BY m.name, t.name, tp.is_active DESC, tp.name`
    );
    const [criteria] = await safeAcademyQuery(`SELECT id, name, is_active FROM mst_sikap_criterion ORDER BY is_active DESC, id`);
    // Indikator aktif dari master: kategori memilih indikatornya dari sini.
    const [topicIndicators] = await safeAcademyQuery(
      `SELECT id, topic_id, indicator_text FROM mst_topic_indicator WHERE is_active = 1 ORDER BY topic_id, sort_order, id`
    );
    const [sikapIndicators] = await safeAcademyQuery(
      `SELECT id, criterion_id, indicator_text FROM mst_sikap_indicator WHERE is_active = 1 ORDER BY criterion_id, sort_order, id`
    );
    res.json({
      topics: topics.map((t) => ({ ...t, is_active: Boolean(t.is_active) })),
      criteria: criteria.map((c) => ({ ...c, is_active: Boolean(c.is_active) })),
      topic_indicators: topicIndicators,
      sikap_indicators: sikapIndicators,
    });
  } catch (err) {
    console.error("getSkillSources error:", err);
    res.status(500).json({ message: "Gagal memuat pilihan kategori" });
  }
};

export const createPosition = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama posisi wajib diisi" });

  // Klien lama tanpa company_id dianggap Waschen.
  const companyId = req.body.company_id === undefined ? WASCHEN_COMPANY_ID : Number(req.body.company_id);
  const companyProblem = validatePositionCompany({ company_id: companyId, role_key: req.body.role_key });
  if (companyProblem) return res.status(400).json({ message: companyProblem });

  try {
    const role = await resolveRoleKey(req.body.role_key);
    if (role.error) return res.status(400).json({ message: role.error });

    const [result] = await safeAcademyQuery(`INSERT INTO mst_sm_position (name, company_id, role_key, created_by) VALUES (?, ?, ?, ?)`, [
      name,
      companyId,
      role.key,
      req.session.employeeId,
    ]);
    res.status(201).json({ id: result.insertId });
  } catch (err) {
    if (duplicateRoleMessage(err)) return res.status(400).json({ message: duplicateRoleMessage(err) });
    console.error("createPosition error:", err);
    res.status(500).json({ message: "Gagal menambah posisi" });
  }
};

export const updatePosition = async (req, res) => {
  const name = String(req.body.name ?? "").trim();
  if (!name) return res.status(400).json({ message: "Nama posisi wajib diisi" });

  try {
    // Perusahaan posisi tidak bisa diubah; Bagian hanya untuk posisi Waschen (mengosongkan Bagian selalu boleh).
    if (String(req.body.role_key ?? "").trim()) {
      const [[current]] = await safeAcademyQuery(`SELECT company_id FROM mst_sm_position WHERE id = ?`, [req.params.id]);
      const problem = current && validatePositionCompany({ company_id: current.company_id, role_key: req.body.role_key });
      if (problem) return res.status(400).json({ message: problem });
    }
    const [result] = await safeAcademyQuery(`UPDATE mst_sm_position SET name = ?, is_active = ? WHERE id = ?`, [
      name,
      req.body.is_active ? 1 : 0,
      req.params.id,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Posisi tidak ditemukan" });

    // role_key hanya diubah kalau dikirim, supaya tombol aktif/nonaktif tidak memutus hubungannya.
    if ("role_key" in req.body) {
      const role = await resolveRoleKey(req.body.role_key);
      if (role.error) return res.status(400).json({ message: role.error });
      await safeAcademyQuery(`UPDATE mst_sm_position SET role_key = ? WHERE id = ?`, [role.key, req.params.id]);
    }
    res.json({ message: "Posisi diperbarui" });
  } catch (err) {
    if (duplicateRoleMessage(err)) return res.status(400).json({ message: duplicateRoleMessage(err) });
    console.error("updatePosition error:", err);
    res.status(500).json({ message: "Gagal memperbarui posisi" });
  }
};

// --- Karyawan posisi Cleanox dan IKM (posisi Waschen mengikuti Bagian dan cabang LO). Penilai ada di Manajemen LO. ---

/** Posisi yang anggotanya dipilih admin. Mengembalikan { position } atau { status, message }. */
async function loadPeoplePosition(id) {
  const [[position]] = await safeAcademyQuery(`SELECT id, name, company_id FROM mst_sm_position WHERE id = ?`, [id]);
  if (!position) return { status: 404, message: "Posisi tidak ditemukan" };
  if (position.company_id === WASCHEN_COMPANY_ID) return { status: 400, message: "Anggota posisi Waschen mengikuti Bagian dan cabang LO" };
  return { position };
}

export const getPositionPeople = async (req, res) => {
  try {
    const loaded = await loadPeoplePosition(req.params.id);
    if (!loaded.position) return res.status(loaded.status).json({ message: loaded.message });
    const { position } = loaded;

    const [members] = await safeAcademyQuery(`SELECT employee_id FROM mst_sm_position_employee WHERE position_id = ?`, [position.id]);
    const candidates = (await getAcademyEmployees())
      .filter((e) => e.company_id === position.company_id)
      .map((e) => ({ employee_id: e.employee_id, full_name: e.full_name, position_name: e.position_name }));

    // Yang sudah keluar tidak ikut terpilih, supaya menyimpan ulang tidak gagal karena id lama.
    const inCandidates = new Set(candidates.map((c) => c.employee_id));
    res.json({ member_ids: members.map((m) => m.employee_id).filter((id) => inCandidates.has(id)), candidates });
  } catch (err) {
    console.error("getPositionPeople error:", err);
    res.status(500).json({ message: "Gagal memuat karyawan posisi" });
  }
};

/** Ganti seluruh daftar anggota satu posisi dalam satu transaksi. */
export const setPositionMembers = async (req, res) => {
  const raw = req.body.employee_ids;
  if (!Array.isArray(raw) || raw.length > 500 || raw.some((id) => !Number.isInteger(Number(id)) || Number(id) <= 0)) {
    return res.status(400).json({ message: "Daftar karyawan tidak valid" });
  }
  const ids = [...new Set(raw.map(Number))];

  try {
    const loaded = await loadPeoplePosition(req.params.id);
    if (!loaded.position) return res.status(loaded.status).json({ message: loaded.message });
    const { position } = loaded;

    if (ids.length) {
      const found = await getAcademyEmployees(ids);
      if (found.length !== ids.length || found.some((e) => e.company_id !== position.company_id)) {
        return res.status(400).json({ message: "Anggota harus karyawan aktif perusahaan posisi ini" });
      }
    }

    const conn = await academyPool.getConnection();
    try {
      await conn.beginTransaction();
      if (ids.length) await conn.query(`DELETE FROM mst_sm_position_employee WHERE position_id = ? AND employee_id NOT IN (?)`, [position.id, ids]);
      else await conn.query(`DELETE FROM mst_sm_position_employee WHERE position_id = ?`, [position.id]);
      if (ids.length) {
        await conn.query(`INSERT IGNORE INTO mst_sm_position_employee (position_id, employee_id, created_by) VALUES ?`, [
          ids.map((id) => [position.id, id, req.session.employeeId]),
        ]);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
    res.json({ message: "Karyawan posisi tersimpan" });
  } catch (err) {
    console.error("setPositionMembers error:", err);
    res.status(500).json({ message: "Gagal menyimpan karyawan posisi" });
  }
};

/**
 * Indikator kategori dipilih dari master: picked = [{ id, text }] (id indikator master Topik atau Sikap, text disalin saat disimpan).
 * Baris yang sudah ada dipertahankan (id tetap, penilaian lama aman); yang tidak dipilih lagi dinonaktifkan.
 */
async function saveIndicators(conn, categoryId, kind, picked, userId) {
  const column = kind === "TOPIK" ? "topic_indicator_id" : "sikap_indicator_id";
  const [existing] = await conn.query(`SELECT id, ${column} AS master_id FROM mst_sm_indicator WHERE category_id = ? AND is_active = 1`, [
    categoryId,
  ]);
  const smIdOf = new Map(existing.filter((row) => row.master_id).map((row) => [row.master_id, row.id]));
  const pickedIds = new Set(picked.map((p) => p.id));

  for (const row of existing) {
    if (!pickedIds.has(row.master_id)) await conn.query(`UPDATE mst_sm_indicator SET is_active = 0 WHERE id = ?`, [row.id]);
  }
  for (const [order, indicator] of picked.entries()) {
    if (smIdOf.has(indicator.id)) {
      await conn.query(`UPDATE mst_sm_indicator SET sort_order = ? WHERE id = ?`, [order, smIdOf.get(indicator.id)]);
    } else {
      await conn.query(`INSERT INTO mst_sm_indicator (category_id, ${column}, name, sort_order, created_by) VALUES (?, ?, ?, ?, ?)`, [
        categoryId,
        indicator.id,
        indicator.text,
        order,
        userId,
      ]);
    }
  }
}

export const saveStructure = async (req, res) => {
  const requested = req.body.categories ?? [];

  let categories;
  try {
    const [topics] = await safeAcademyQuery(`SELECT id, name FROM mst_training_topic`);
    const [criteria] = await safeAcademyQuery(`SELECT id, name FROM mst_sikap_criterion`);
    const [topicIndicators] = await safeAcademyQuery(`SELECT id, topic_id, indicator_text FROM mst_topic_indicator WHERE is_active = 1`);
    const [sikapIndicators] = await safeAcademyQuery(`SELECT id, criterion_id, indicator_text FROM mst_sikap_indicator WHERE is_active = 1`);
    const groupIds = (rows, key) => {
      const map = new Map();
      for (const r of rows) map.set(r[key], (map.get(r[key]) ?? new Set()).add(r.id));
      return map;
    };
    const validationError = validateSkillStructure(requested, {
      topicIds: topics.map((t) => t.id),
      criterionIds: criteria.map((c) => c.id),
      topicIndicators: groupIds(topicIndicators, "topic_id"),
      sikapIndicators: groupIds(sikapIndicators, "criterion_id"),
    });
    if (validationError) return res.status(400).json({ message: validationError });

    // Nama kategori disalin dari master saat disimpan, bukan dari kiriman klien.
    const topicName = new Map(topics.map((t) => [t.id, t.name]));
    const criterionName = new Map(criteria.map((c) => [c.id, c.name]));
    categories = requested.map((c) => ({
      ...c,
      topic_id: c.kind === "TOPIK" ? Number(c.topic_id) : null,
      sikap_criterion_id: c.kind === "SIKAP" ? Number(c.sikap_criterion_id) : null,
      name: c.kind === "TOPIK" ? topicName.get(Number(c.topic_id)) : criterionName.get(Number(c.sikap_criterion_id)),
      // Nama indikator disalin dari master saat disimpan, bukan dari kiriman klien.
      picked: c.indicators.map((i) => {
        const row = (c.kind === "TOPIK" ? topicIndicators : sikapIndicators).find((m) => m.id === i.indicator_id);
        return { id: row.id, text: row.indicator_text };
      }),
    }));
  } catch (err) {
    console.error("saveStructure sources error:", err);
    return res.status(500).json({ message: "Gagal menyimpan skill matrix" });
  }

  const conn = await academyPool.getConnection();
  const abort = async (status, message) => {
    await conn.rollback();
    res.status(status).json({ message });
  };

  try {
    await conn.beginTransaction();
    const userId = req.session.employeeId;
    const positionId = req.params.id;

    const [[position]] = await conn.query(`SELECT id FROM mst_sm_position WHERE id = ? FOR UPDATE`, [positionId]);
    if (!position) return await abort(404, "Posisi tidak ditemukan");

    const [existing] = await conn.query(
      `SELECT id FROM mst_sm_category WHERE position_id = ? AND is_active = 1`,
      [positionId]
    );
    const currentIds = new Set(existing.map((row) => row.id));
    const keptIds = new Set(categories.filter((c) => c.id).map((c) => Number(c.id)));

    for (const id of currentIds) {
      if (!keptIds.has(id)) {
        await conn.query(`UPDATE mst_sm_category SET is_active = 0 WHERE id = ?`, [id]);
        await conn.query(`UPDATE mst_sm_indicator SET is_active = 0 WHERE category_id = ?`, [id]);
      }
    }

    for (const [order, category] of categories.entries()) {
      let categoryId = category.id ? Number(category.id) : null;

      if (categoryId) {
        if (!currentIds.has(categoryId)) return await abort(400, "Kategori tidak termasuk posisi ini");
        await conn.query(
          `UPDATE mst_sm_category SET kind = ?, topic_id = ?, sikap_criterion_id = ?, name = ?, weight = ?, sort_order = ? WHERE id = ?`,
          [category.kind, category.topic_id, category.sikap_criterion_id, category.name, category.weight, order, categoryId]
        );
      } else {
        const [inserted] = await conn.query(
          `INSERT INTO mst_sm_category (position_id, kind, topic_id, sikap_criterion_id, name, weight, sort_order, created_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [positionId, category.kind, category.topic_id, category.sikap_criterion_id, category.name, category.weight, order, userId]
        );
        categoryId = inserted.insertId;
      }

      await saveIndicators(conn, categoryId, category.kind, category.picked, userId);
    }

    await conn.commit();
    res.json({ message: "Skill matrix tersimpan" });
  } catch (err) {
    await conn.rollback();
    console.error("saveStructure error:", err);
    res.status(500).json({ message: "Gagal menyimpan skill matrix" });
  } finally {
    conn.release();
  }
};

export const getLoOptions = async (_req, res) => {
  try {
    const [employees] = await safeQuery(
      `SELECT employee_id, full_name, employee_code FROM mst_employee
       WHERE company_id = ? AND is_deleted = 0 AND exit_date IS NULL
       ORDER BY full_name ASC`,
      [LO_COMPANY_ID]
    );
    const [outlets] = await safeQuery(`SELECT id, name FROM ${mstOutlet()} ORDER BY name ASC`);
    // Cleanox dan IKM tanpa cabang: ditugaskan per perusahaan.
    const units = [CLEANOX_COMPANY_ID, IKM_COMPANY_ID].map((id) => ({ id, name: companyUnit(id) }));
    res.json({ employees, outlets, units });
  } catch (err) {
    console.error("getLoOptions error:", err);
    res.status(500).json({ message: "Gagal memuat pilihan LO" });
  }
};

export const getLoAssignments = async (_req, res) => {
  try {
    const [assignments] = await safeAcademyQuery(
      `SELECT id, employee_id, outlet_id, company_id, is_active FROM mst_lo_assignment ORDER BY is_active DESC, company_id IS NULL, company_id, outlet_id, id`
    );
    if (!assignments.length) return res.json({ data: [] });

    const [employees] = await safeQuery(
      `SELECT employee_id, full_name, exit_date, is_deleted FROM mst_employee WHERE employee_id IN (?)`,
      [[...new Set(assignments.map((a) => a.employee_id))]]
    );
    const [outlets] = await safeQuery(`SELECT id, name FROM ${mstOutlet()}`);
    const employeeById = new Map(employees.map((e) => [e.employee_id, e]));
    const outletById = new Map(outlets.map((o) => [o.id, o.name]));

    res.json({
      data: assignments.map((a) => {
        const employee = employeeById.get(a.employee_id);
        return {
          ...a,
          full_name: employee?.full_name ?? "Karyawan tidak ditemukan",
          employee_inactive: !employee || Boolean(employee.exit_date) || Boolean(employee.is_deleted),
          outlet_name: a.company_id ? companyUnit(a.company_id) : outletById.get(a.outlet_id) ?? "Cabang tidak ditemukan",
        };
      }),
    });
  } catch (err) {
    console.error("getLoAssignments error:", err);
    res.status(500).json({ message: "Gagal memuat daftar LO" });
  }
};

export const createLoAssignment = async (req, res) => {
  const { employee_id } = req.body;
  const outlet_ids = req.body.outlet_ids ?? [];
  const company_ids = req.body.company_ids ?? [];
  const invalid = validateLoAssignment(req.body);
  if (invalid) return res.status(400).json({ message: invalid });

  try {
    const [employees] = await safeQuery(
      `SELECT employee_id FROM mst_employee
       WHERE employee_id = ? AND company_id = ? AND is_deleted = 0 AND exit_date IS NULL LIMIT 1`,
      [employee_id, LO_COMPANY_ID]
    );
    if (!employees.length) return res.status(400).json({ message: "LO harus karyawan aktif PT Waschen Alora Indonesia" });

    if (outlet_ids.length) {
      const [outlets] = await safeQuery(`SELECT id FROM ${mstOutlet()} WHERE id IN (?)`, [outlet_ids]);
      if (outlets.length !== outlet_ids.length) return res.status(400).json({ message: "Ada cabang yang tidak ditemukan" });
      await safeAcademyQuery(
        `INSERT INTO mst_lo_assignment (employee_id, outlet_id, created_by) VALUES ?
         ON DUPLICATE KEY UPDATE is_active = 1`,
        [outlet_ids.map((outletId) => [employee_id, outletId, req.session.employeeId])]
      );
    }
    if (company_ids.length) {
      await safeAcademyQuery(
        `INSERT INTO mst_lo_assignment (employee_id, company_id, created_by) VALUES ?
         ON DUPLICATE KEY UPDATE is_active = 1`,
        [company_ids.map((companyId) => [employee_id, companyId, req.session.employeeId])]
      );
    }
    res.status(201).json({ message: `LO ditugaskan di ${outlet_ids.length + company_ids.length} cabang/unit` });
  } catch (err) {
    console.error("createLoAssignment error:", err);
    res.status(500).json({ message: "Gagal menugaskan LO" });
  }
};

export const updateLoAssignment = async (req, res) => {
  try {
    const [result] = await safeAcademyQuery(`UPDATE mst_lo_assignment SET is_active = ? WHERE id = ?`, [
      req.body.is_active ? 1 : 0,
      req.params.id,
    ]);
    if (!result.affectedRows) return res.status(404).json({ message: "Penugasan LO tidak ditemukan" });
    res.json({ message: "Penugasan LO diperbarui" });
  } catch (err) {
    console.error("updateLoAssignment error:", err);
    res.status(500).json({ message: "Gagal memperbarui penugasan LO" });
  }
};
