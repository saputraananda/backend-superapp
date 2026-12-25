import { myWaschenPool, safeMyWaschenQuery } from "../../../db/pool.js";
import { defaultCutoffDateRange } from "../utils/cutoffHelpers.js";
import {
  getEmployeeNameMap,
  toISODate,
  resolveMstRoleEmployeeIds,
  appendEmployeeIdInClause,
} from "./hrisHelpers.js";
import { notifyWaschenRealtime } from "../../../utils/notifyWaschenRealtime.js";

/**
 * =============================================================================
 * MEMORY — LEMBUR Alsa HRIS (pantau + ACC/reject + detail pengerjaan)
 * =============================================================================
 * - Karyawan Start/Close di mobile → status 'berlangsung' lalu 'pengajuan'
 * - ACC 2 tahap: leader (Mobile) → 'disetujui_leader' (kolom leader_*),
 *   Alsa → 'disetujui' (kolom reviewed_*). Alsa boleh ACC/Tolak dari
 *   'pengajuan' maupun 'disetujui_leader'. Payroll hanya hitung 'disetujui'.
 * - Hapus hanya untuk 'pengajuan' (bukan saat masih berlangsung)
 * - Filter style sama Perizinan/Kasbon (cutoff 26–25, outlet, role, status, search)
 * - Detail: item/nota di jendela start_at–end_at
 * =============================================================================
 */

const REVIEWABLE = ["pengajuan", "disetujui_leader"];

/** Penyetuju Alsa dari sesi login (employeeId → nama lengkap, cadangan username). */
const getReviewer = async (req) => {
  const s = req.session || {};
  const employeeId = Number(s.employeeId) || null;
  let name = null;
  if (employeeId) {
    const map = await getEmployeeNameMap([employeeId]);
    name = map.get(employeeId)?.full_name || null;
  }
  return { employeeId, name: name || s.userName || s.userEmail || "Admin Alsa" };
};

const toTime = (v) => (v ? String(v).slice(0, 8) : null);
const toDateTime = (v) => {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString();
  return String(v).replace("T", " ").slice(0, 19);
};

const mapOt = (r, empMap) => ({
  ...r,
  overtime_date: toISODate(r.overtime_date),
  start_time: toTime(r.start_time),
  end_time: toTime(r.end_time),
  start_at: toDateTime(r.start_at),
  leader_reviewed_at: toDateTime(r.leader_reviewed_at),
  reviewed_at: toDateTime(r.reviewed_at),
  end_at: toDateTime(r.end_at),
  is_active: r.status === "berlangsung",
  employee_name: empMap.get(Number(r.employee_id))?.full_name || r.employee_name || `#${r.employee_id}`,
  employee_code: empMap.get(Number(r.employee_id))?.employee_code || null,
});

// Hitungan pcs/kg satu baris tr_item_progress (dipakai daftar & detail)
const measureWork = (r) => {
  const unit = String(r.unit || "").toLowerCase();
  const isKg = r.category_code === "KILOAN" || unit === "kg";
  return {
    is_kg: isKg,
    pcs_worked: Number(r.bag_qty_pcs) || Number(r.packing_qty_pcs) || (isKg ? 0 : Number(r.qty) || 0),
    kg_worked: isKg ? Number(r.qty) || 0 : 0,
  };
};

const STAGE_ORDER = ["frontliner", "washing", "ironing", "packing", "delivery", "handover"];

/** Map overtime_id → [{ stage, count, pcs, kg }] */
const getTeamsByOvertime = async (overtimeIds) => {
  const result = new Map();
  if (!overtimeIds.length) return result;
  const [rows] = await safeMyWaschenQuery(
    `SELECT p.overtime_id, p.stage, d.qty, d.unit, cat.code AS category_code,
       COALESCE((SELECT SUM(b.qty_pcs) FROM tr_item_bag_detail b WHERE b.progress_id = p.id), 0) AS bag_qty_pcs,
       COALESCE((SELECT SUM(pk.qty_pcs) FROM tr_item_packing pk WHERE pk.progress_id = p.id), 0) AS packing_qty_pcs
     FROM tr_item_progress p
     LEFT JOIN tr_transaction_detail d ON d.id = p.transaction_detail_id
     LEFT JOIN mst_service s ON s.id = d.service_id
     LEFT JOIN mst_service_category cat ON cat.id = s.category_id
     WHERE p.overtime_id IN (${overtimeIds.map(() => "?").join(",")})`,
    overtimeIds,
  );
  for (const r of rows) {
    const teams = result.get(r.overtime_id) || [];
    let team = teams.find((t) => t.stage === r.stage);
    if (!team) {
      team = { stage: r.stage, count: 0, pcs: 0, kg: 0 };
      teams.push(team);
    }
    const work = measureWork(r);
    team.count += 1;
    team.pcs += work.pcs_worked;
    team.kg = Math.round((team.kg + work.kg_worked) * 100) / 100;
    result.set(r.overtime_id, teams);
  }
  for (const teams of result.values()) {
    teams.sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage));
  }
  return result;
};

const reconcileOnApprove = async (overtimeId) => {
  await safeMyWaschenQuery(
    `UPDATE tr_item_progress
     SET work_time_flag = 'overtime'
     WHERE overtime_id = ? AND work_time_flag IN ('overtime_pending','overtime')`,
    [overtimeId],
  );
};

const reconcileOnReject = async (overtimeId) => {
  await safeMyWaschenQuery(
    `UPDATE tr_item_progress
     SET work_time_flag = 'outside_hours'
     WHERE overtime_id = ? AND work_time_flag IN ('overtime_pending','overtime')`,
    [overtimeId],
  );
};

export const getOvertimeList = async (req, res) => {
  try {
    const defaults = defaultCutoffDateRange();
    const startDate = toISODate(req.query.startDate) || defaults.dateFrom;
    const endDate = toISODate(req.query.endDate) || defaults.dateTo;
    const status = req.query.status ? String(req.query.status) : "";
    const employeeId = req.query.employeeId ? Number(req.query.employeeId) : null;
    // Multi-pilih: outletId=1,2 & role=Frontliner,Produksi (diurai resolveMstRoleEmployeeIds)
    const outletId = req.query.outletId || null;
    const role = req.query.role || "";
    const search = String(req.query.search || "").trim();

    const roleEmployeeIds = await resolveMstRoleEmployeeIds(outletId, role);
    if (roleEmployeeIds && roleEmployeeIds.length === 0) {
      return res.json({
        success: true,
        data: [],
        summary: { total: 0, berlangsung: 0, pengajuan: 0, disetujui_leader: 0, disetujui: 0, ditolak: 0, dibatalkan: 0 },
      });
    }

    const cond = ["1=1"];
    const params = [];

    if (startDate) {
      cond.push("o.overtime_date >= ?");
      params.push(startDate);
    }
    if (endDate) {
      cond.push("o.overtime_date <= ?");
      params.push(endDate);
    }
    if (status && status !== "Semua") {
      cond.push("o.status = ?");
      params.push(status.toLowerCase());
    }
    if (employeeId) {
      cond.push("o.employee_id = ?");
      params.push(employeeId);
    }
    appendEmployeeIdInClause(cond, params, roleEmployeeIds, "o.employee_id");

    const [rows] = await safeMyWaschenQuery(
      `SELECT o.* FROM tr_overtime o
       WHERE ${cond.join(" AND ")}
       ORDER BY o.created_at DESC
       LIMIT 1000`,
      params,
    );

    const empMap = await getEmployeeNameMap(rows.map((r) => r.employee_id));
    let items = rows.map((r) => mapOt(r, empMap));

    if (search) {
      const kw = search.toLowerCase();
      items = items.filter(
        (r) =>
          r.employee_name?.toLowerCase().includes(kw) ||
          r.reason?.toLowerCase().includes(kw) ||
          r.employee_code?.toLowerCase().includes(kw) ||
          String(r.id).includes(kw),
      );
    }

    const summary = {
      total: items.length,
      berlangsung: items.filter((r) => r.status === "berlangsung").length,
      pengajuan: items.filter((r) => r.status === "pengajuan").length,
      disetujui_leader: items.filter((r) => r.status === "disetujui_leader").length,
      disetujui: items.filter((r) => r.status === "disetujui").length,
      ditolak: items.filter((r) => r.status === "ditolak").length,
      dibatalkan: items.filter((r) => r.status === "dibatalkan").length,
    };

    const teamMap = await getTeamsByOvertime(items.map((r) => r.id));
    items = items.map((r) => ({ ...r, teams: teamMap.get(r.id) || [] }));

    return res.json({ success: true, data: items, summary });
  } catch (err) {
    console.error("getOvertimeList:", err);
    return res.status(500).json({ success: false, message: err.message || "Gagal memuat lembur" });
  }
};

/**
 * GET /:id — detail + work items (nota, qty, stage, flag)
 */
export const getOvertimeDetail = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const [rows] = await safeMyWaschenQuery(`SELECT * FROM tr_overtime WHERE id = ? LIMIT 1`, [id]);
    const ot = rows?.[0];
    if (!ot) return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan" });

    const empMap = await getEmployeeNameMap([ot.employee_id]);
    const overtime = mapOt(ot, empMap);

    const [progressRows] = await safeMyWaschenQuery(
      `SELECT
         p.id AS progress_id,
         p.transaction_id,
         p.transaction_detail_id,
         p.stage,
         p.employee_id,
         p.employee_name,
         p.role_used,
         p.outlet_id,
         p.status AS progress_status,
         p.work_time_flag,
         p.overtime_id,
         DATE(p.completed_at) AS work_date,
         p.completed_at,
         p.notes,
         t.order_no,
         t.barcode,
         t.outlet_id AS source_outlet_id,
         o.name AS source_outlet_name,
         c.name AS customer_name,
         COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address,
         d.service_name,
         d.qty,
         d.unit,
         cat.code AS category_code,
         COALESCE((
           SELECT SUM(b.qty_pcs) FROM tr_item_bag_detail b WHERE b.progress_id = p.id
         ), 0) AS bag_qty_pcs,
         COALESCE((
           SELECT SUM(pk.qty_pcs) FROM tr_item_packing pk WHERE pk.progress_id = p.id
         ), 0) AS packing_qty_pcs
       FROM tr_item_progress p
       LEFT JOIN tr_transaction t ON t.id = p.transaction_id
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       LEFT JOIN mst_outlet o ON o.id = t.outlet_id
       LEFT JOIN tr_transaction_detail d ON d.id = p.transaction_detail_id
       LEFT JOIN mst_service s ON s.id = d.service_id
       LEFT JOIN mst_service_category cat ON cat.id = s.category_id
       WHERE p.overtime_id = ?
       ORDER BY p.completed_at ASC`,
      [id],
    );

    const workItems = (progressRows || []).map((r) => {
      const work = measureWork(r);
      return {
        ...r,
        qty_display: Number(r.qty) || 0,
        qty_unit: r.unit || (work.is_kg ? "kg" : "pcs"),
        ...work,
      };
    });

    const totals = workItems.reduce(
      (acc, w) => {
        acc.items += 1;
        acc.pcs += Number(w.pcs_worked) || 0;
        acc.kg += Number(w.kg_worked) || 0;
        if (w.work_time_flag === "overtime") acc.overtime += 1;
        if (w.work_time_flag === "overtime_pending") acc.pending += 1;
        if (w.work_time_flag === "outside_hours") acc.outside += 1;
        return acc;
      },
      { items: 0, pcs: 0, kg: 0, overtime: 0, pending: 0, outside: 0 },
    );

    return res.json({
      success: true,
      data: { overtime, work_items: workItems, totals },
    });
  } catch (err) {
    console.error("getOvertimeDetail:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const approveOvertime = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const note = String(req.body.approval_note || req.body.note || "").trim() || null;
    const reviewer = await getReviewer(req);

    const [rows] = await safeMyWaschenQuery(`SELECT * FROM tr_overtime WHERE id = ? LIMIT 1`, [id]);
    const ot = rows?.[0];
    if (!ot) return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan" });
    if (ot.status === "berlangsung") {
      return res.status(403).json({
        success: false,
        message: "Sesi masih berlangsung — karyawan harus close lembur dulu",
      });
    }
    if (!REVIEWABLE.includes(ot.status)) {
      return res.status(403).json({ success: false, message: "Hanya status Pengajuan / Disetujui Leader yang dapat disetujui" });
    }

    await safeMyWaschenQuery(
      `UPDATE tr_overtime SET
         status = 'disetujui',
         approval_note = ?,
         rejection_note = NULL,
         reviewed_by = ?,
         reviewed_by_name = ?,
         reviewed_at = NOW(),
         updated_at = NOW()
       WHERE id = ?`,
      [note, reviewer.employeeId, reviewer.name, id],
    );
    await reconcileOnApprove(id);
    await notifyWaschenRealtime({
      domain: "overtime",
      outletId: ot.outlet_id,
      employeeId: ot.employee_id,
      action: "approve",
    });
    return res.json({ success: true, message: "Lembur disetujui" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const rejectOvertime = async (req, res) => {
  try {
    const id = Number(req.params.id);
    const note = String(req.body.rejection_note || req.body.note || "").trim();
    if (note.length < 3) {
      return res.status(422).json({ success: false, message: "Alasan penolakan wajib diisi" });
    }
    const reviewer = await getReviewer(req);

    const [rows] = await safeMyWaschenQuery(`SELECT * FROM tr_overtime WHERE id = ? LIMIT 1`, [id]);
    const ot = rows?.[0];
    if (!ot) return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan" });
    if (ot.status === "berlangsung") {
      return res.status(403).json({
        success: false,
        message: "Sesi masih berlangsung — karyawan harus close lembur dulu",
      });
    }
    if (!REVIEWABLE.includes(ot.status)) {
      return res.status(403).json({ success: false, message: "Hanya status Pengajuan / Disetujui Leader yang dapat ditolak" });
    }

    await safeMyWaschenQuery(
      `UPDATE tr_overtime SET
         status = 'ditolak',
         rejection_note = ?,
         approval_note = NULL,
         reviewed_by = ?,
         reviewed_by_name = ?,
         reviewed_at = NOW(),
         updated_at = NOW()
       WHERE id = ?`,
      [note, reviewer.employeeId, reviewer.name, id],
    );
    await reconcileOnReject(id);
    await notifyWaschenRealtime({
      domain: "overtime",
      outletId: ot.outlet_id,
      employeeId: ot.employee_id,
      action: "reject",
    });
    return res.json({ success: true, message: "Lembur ditolak" });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteOvertime = async (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(422).json({ success: false, message: "ID tidak valid" });
  const conn = await myWaschenPool.getConnection();
  try {
    const [rows] = await conn.query(`SELECT id, status, outlet_id, employee_id FROM tr_overtime WHERE id = ? LIMIT 1`, [id]);
    const ot = rows?.[0];
    if (!ot) return res.status(404).json({ success: false, message: "Pengajuan tidak ditemukan" });
    if (ot.status !== "pengajuan") {
      return res.status(403).json({ success: false, message: "Hanya status pengajuan yang dapat dihapus" });
    }

    await conn.beginTransaction();
    await conn.query(
      `UPDATE tr_item_progress
       SET overtime_id = NULL,
           work_time_flag = IF(work_time_flag IN ('overtime_pending','overtime'), 'outside_hours', work_time_flag)
       WHERE overtime_id = ?`,
      [id],
    );
    await conn.query(`DELETE FROM tr_overtime WHERE id = ?`, [id]);
    await conn.commit();
    await notifyWaschenRealtime({
      domain: "overtime",
      outletId: ot.outlet_id,
      employeeId: ot.employee_id,
      action: "delete",
    });
    return res.json({ success: true, message: "Pengajuan lembur dihapus" });
  } catch (err) {
    try { await conn.rollback(); } catch { /* belum ada transaksi */ }
    console.error("deleteOvertime:", err);
    return res.status(500).json({ success: false, message: "Gagal menghapus pengajuan lembur" });
  } finally {
    conn.release();
  }
};
