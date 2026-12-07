import { safeMyWaschenQuery, safeQuery } from "../../../db/pool.js";
import { REVENUE_PAYMENTS_SQL, revenuePaymentParams } from "../utils/revenue.js";

/**
 * Dashboard Operasional My Waschen (SuperApp): pengerjaan cucian.
 *   - Masuk   : nota dibuat di rentang tanggal (tr_transaction.created_at) → Kg & satuan lain per hari / outlet
 *   - Posisi  : status item (item_work_status) nota di rentang tsb + antrean belum selesai semua tanggal
 *   - Dikerjakan : QC produksi selesai (tr_item_progress status 'done', completed_at di rentang) per karyawan & tahap
 *   - Daftar item: lacak satu nota / item sedang di tahap mana & siapa terakhir mengerjakan
 *   - Ringkasan per outlet: nota (express/reguler), Kg, satuan, komplain, petty cash keluar, revenue
 * Outlet = outlet nota (t.outlet_id). Nota diajukan hapus & item Dibatalkan tidak dihitung.
 * Antrean "belum selesai" hanya nota POS (sisa status lama migrasi Smartlink diabaikan).
 */

const EXPRESS_SQL = "t.speed_id = 2"; // express = speed_id 2 (speed_surcharge lama tidak bisa diandalkan)
const POS_ONLY = "COALESCE(t.source, 'POS') <> 'SMARTLINK'";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const IS_KG = "LOWER(TRIM(d.unit)) = 'kg'";

const PROCESS_STATUSES = ["Antrean", "Pencucian", "Penyetrikaan", "Pengemasan"];
const READY_STATUSES = ["Siap Diambil", "Siap Diantar", "Sedang Diantar"];
const ALL_STATUSES = [...PROCESS_STATUSES, ...READY_STATUSES, "Selesai"];

const STAGE_LABELS = {
  frontliner: "Frontliner",
  washing: "Tim Cuci",
  ironing: "Tim Setrika",
  packing: "Tim Packing",
  delivery: "Delivery",
  handover: "Serah Terima",
};

function todayWib() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function resolveRange(q) {
  const today = todayWib();
  const a = DATE_RE.test(q.dateFrom || "") ? q.dateFrom : today;
  const b = DATE_RE.test(q.dateTo || "") ? q.dateTo : a;
  return a <= b ? { dateFrom: a, dateTo: b } : { dateFrom: b, dateTo: a };
}

function parseOutletIds(v) {
  return [...new Set(String(v || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0))];
}

/**
 * Filter layanan (Master Layanan): serviceId=1,2 dan/atau categoryId=3,4.
 * Kategori efektif = kategori khusus outlet (mst_service_outlet.category_id) bila diisi, selain itu kategori master.
 * item: kondisi untuk alias d (detail) + t (nota); nota: nota yang punya minimal satu item tsb.
 */
function serviceFilter(q) {
  const serviceIds = parseOutletIds(q.serviceId);
  const categoryIds = parseOutletIds(q.categoryId);
  if (!serviceIds.length && !categoryIds.length) return { item: "", nota: "", params: [], active: false };
  const conds = [];
  const params = [];
  if (serviceIds.length) {
    conds.push("dx.service_id IN (?)");
    params.push(serviceIds);
  }
  if (categoryIds.length) {
    conds.push(`EXISTS (
      SELECT 1 FROM mst_service sx
      LEFT JOIN mst_service_outlet sox ON sox.service_id = sx.id AND sox.outlet_id = tx.outlet_id AND sox.is_active = 1
      WHERE sx.id = dx.service_id AND COALESCE(sox.category_id, sx.category_id) IN (?))`);
    params.push(categoryIds);
  }
  const cond = conds.join(" AND ");
  return {
    item: ` AND (${cond.replaceAll("dx.", "d.").replaceAll("tx.", "t.")})`,
    nota: ` AND EXISTS (SELECT 1 FROM tr_transaction_detail dx JOIN tr_transaction tx ON tx.id = dx.transaction_id
            WHERE dx.transaction_id = t.id AND COALESCE(dx.item_work_status, '') <> 'Dibatalkan' AND ${cond})`,
    params,
    active: true,
  };
}

const num = (v) => Number(v) || 0;
const r2 = (v) => Math.round(num(v) * 100) / 100;

/**
 * GET /waschen/dashboard/operational?outletId=1,4&dateFrom=&dateTo=
 */
export const getOperationalDashboard = async (req, res) => {
  try {
    const { dateFrom, dateTo } = resolveRange(req.query);
    const outletIds = parseOutletIds(req.query.outletId);
    const from = `${dateFrom} 00:00:00`;
    const to = `${dateTo} 23:59:59`;
    const outletSql = outletIds.length ? " AND t.outlet_id IN (?)" : "";
    const outletParam = outletIds.length ? [outletIds] : [];
    const svc = serviceFilter(req.query);
    // Query berbasis item: outlet + layanan; query berbasis nota: nota yang punya item layanan tsb
    const itemSql = outletSql + svc.item;
    const itemParam = [...outletParam, ...svc.params];

    // Item nota masuk di rentang (dasar Kg masuk, posisi pengerjaan, per outlet)
    const inBase = `FROM tr_transaction_detail d
      JOIN tr_transaction t ON t.id = d.transaction_id
      WHERE t.is_delete_requested = 0
        AND COALESCE(d.item_work_status, '') <> 'Dibatalkan'
        AND t.created_at >= ? AND t.created_at <= ?${itemSql}`;
    const inParams = [from, to, ...itemParam];
    const plainParams = [from, to, ...outletParam];

    // Pekerjaan selesai (QC produksi) di rentang
    const workBase = `FROM tr_item_progress p
      JOIN tr_transaction_detail d ON d.id = p.transaction_detail_id
      JOIN tr_transaction t ON t.id = p.transaction_id
      WHERE p.status = 'done' AND t.is_delete_requested = 0
        AND p.completed_at >= ? AND p.completed_at <= ?${itemSql}`;

    const [
      [[sumRow]],
      [dailyIn],
      [dailyWork],
      [pipelineRows],
      [outletIn],
      [outletOpen],
      [workerRows],
      [openRows],
      [outletRows],
      [notaRows],
      [complaintRows],
      [pettyRows],
      [revenueRows],
    ] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT COUNT(DISTINCT t.id) AS nota_count,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty,
                COUNT(*) AS item_count,
                SUM(CASE WHEN d.item_work_status IN (?) THEN 1 ELSE 0 END) AS process_items,
                COALESCE(SUM(CASE WHEN d.item_work_status IN (?) AND ${IS_KG} THEN d.qty ELSE 0 END), 0) AS process_kg,
                SUM(CASE WHEN d.item_work_status IN (?) THEN 1 ELSE 0 END) AS ready_items,
                SUM(CASE WHEN d.item_work_status = 'Selesai' THEN 1 ELSE 0 END) AS done_items,
                SUM(CASE WHEN d.is_on_hold = 1 THEN 1 ELSE 0 END) AS hold_items
         ${inBase}`,
        [PROCESS_STATUSES, PROCESS_STATUSES, READY_STATUSES, ...inParams]
      ),
      safeMyWaschenQuery(
        `SELECT DATE_FORMAT(t.created_at, '%Y-%m-%d') AS day,
                COUNT(DISTINCT t.id) AS nota_count,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty
         ${inBase}
         GROUP BY day ORDER BY day`,
        inParams
      ),
      safeMyWaschenQuery(
        `SELECT DATE_FORMAT(p.completed_at, '%Y-%m-%d') AS day, p.stage,
                COUNT(DISTINCT p.transaction_detail_id) AS items,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg
         ${workBase}
         GROUP BY day, p.stage`,
        inParams
      ),
      safeMyWaschenQuery(
        `SELECT d.item_work_status AS status, COUNT(*) AS items, COUNT(DISTINCT t.id) AS nota_count,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty
         ${inBase}
         GROUP BY d.item_work_status`,
        inParams
      ),
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COUNT(DISTINCT t.id) AS nota_count,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty,
                SUM(CASE WHEN d.item_work_status IN (?) THEN 1 ELSE 0 END) AS process_items,
                SUM(CASE WHEN d.item_work_status IN (?) THEN 1 ELSE 0 END) AS ready_items,
                SUM(CASE WHEN d.item_work_status = 'Selesai' THEN 1 ELSE 0 END) AS done_items
         ${inBase}
         GROUP BY t.outlet_id`,
        [PROCESS_STATUSES, READY_STATUSES, ...inParams]
      ),
      // Antrean belum selesai dikerjakan, semua tanggal (backlog saat ini)
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COUNT(*) AS items,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                SUM(CASE WHEN t.estimated_finished_at IS NOT NULL AND t.estimated_finished_at < NOW() THEN 1 ELSE 0 END) AS late_items
         FROM tr_transaction_detail d
         JOIN tr_transaction t ON t.id = d.transaction_id
         WHERE t.is_delete_requested = 0 AND ${POS_ONLY} AND d.item_work_status IN (?)${itemSql}
         GROUP BY t.outlet_id`,
        [PROCESS_STATUSES, ...itemParam]
      ),
      safeMyWaschenQuery(
        `SELECT p.employee_id, MAX(p.employee_name) AS employee_name, p.stage,
                COUNT(DISTINCT p.transaction_detail_id) AS items,
                COUNT(DISTINCT p.transaction_id) AS nota_count,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty,
                SUM(CASE WHEN p.qc_status = 'temuan' THEN 1 ELSE 0 END) AS findings,
                MAX(p.completed_at) AS last_at
         ${workBase}
         GROUP BY p.employee_id, p.stage`,
        inParams
      ),
      // Antrean semua tanggal per status (posisi pengerjaan saat ini)
      safeMyWaschenQuery(
        `SELECT d.item_work_status AS status, COUNT(*) AS items,
                COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg
         FROM tr_transaction_detail d
         JOIN tr_transaction t ON t.id = d.transaction_id
         WHERE t.is_delete_requested = 0 AND ${POS_ONLY} AND d.item_work_status IN (?)${itemSql}
         GROUP BY d.item_work_status`,
        [[...PROCESS_STATUSES, ...READY_STATUSES], ...itemParam]
      ),
      safeMyWaschenQuery(
        `SELECT id, outlet_code, name, full_name FROM mst_outlet
         ${outletIds.length ? "WHERE id IN (?)" : "WHERE is_active = 1"} ORDER BY id`,
        outletParam
      ),
      // Nota per outlet: express vs reguler, antar
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COUNT(*) AS nota_count,
                SUM(CASE WHEN ${EXPRESS_SQL} THEN 1 ELSE 0 END) AS express_count,
                SUM(CASE WHEN t.is_delivery = 1 THEN 1 ELSE 0 END) AS delivery_count
         FROM tr_transaction t
         WHERE t.is_delete_requested = 0 AND t.created_at >= ? AND t.created_at <= ?${outletSql}${svc.nota}
         GROUP BY t.outlet_id`,
        [...plainParams, ...svc.params]
      ),
      // Komplain (tanggal diajukan), arsip tidak dihitung
      safeMyWaschenQuery(
        `SELECT c.outlet_id, COUNT(*) AS total,
                SUM(CASE WHEN c.progress IN ('Resolved','Closed') THEN 0 ELSE 1 END) AS open_count,
                COALESCE(SUM(c.qty), 0) AS qty
         FROM tr_complaint c
         WHERE c.progress <> 'Archive' AND c.submitted_at >= ? AND c.submitted_at <= ?
           ${outletIds.length ? "AND c.outlet_id IN (?)" : ""}
         GROUP BY c.outlet_id`,
        plainParams
      ).catch((err) => (err?.code === "ER_NO_SUCH_TABLE" ? [[]] : Promise.reject(err))),
      // Petty cash (tanggal transaksi): Kas Keluar petty (Pengajuan + Disetujui) & Kas Masuk disetujui
      safeMyWaschenQuery(
        `SELECT pc.outlet_id,
                COALESCE(SUM(CASE WHEN pc.type = 'Keluar' AND COALESCE(pc.is_petty_cash, 1) = 1 AND pc.status IN ('Pengajuan','Disetujui') THEN pc.amount ELSE 0 END), 0) AS petty_out,
                SUM(CASE WHEN pc.type = 'Keluar' AND COALESCE(pc.is_petty_cash, 1) = 1 AND pc.status IN ('Pengajuan','Disetujui') THEN 1 ELSE 0 END) AS petty_out_count,
                COALESCE(SUM(CASE WHEN pc.type = 'Keluar' AND COALESCE(pc.is_petty_cash, 1) = 1 AND pc.status = 'Pengajuan' THEN pc.amount ELSE 0 END), 0) AS petty_pending,
                COALESCE(SUM(CASE WHEN pc.type = 'Masuk' AND pc.status = 'Disetujui' THEN pc.amount ELSE 0 END), 0) AS petty_in
         FROM tr_petty_cash pc
         WHERE pc.transaction_date >= ? AND pc.transaction_date <= ?
           ${outletIds.length ? "AND pc.outlet_id IN (?)" : ""}
         GROUP BY pc.outlet_id`,
        plainParams
      ),
      // Revenue (uang masuk pembayaran, definisi sama Dashboard Revenue)
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COALESCE(SUM(rp.amount), 0) AS revenue
         FROM (${REVENUE_PAYMENTS_SQL}) rp JOIN tr_transaction t ON t.id = rp.transaction_id
         WHERE t.is_delete_requested = 0${outletSql}${svc.nota}
         GROUP BY t.outlet_id`,
        [...revenuePaymentParams(from, to), ...outletParam, ...svc.params]
      ),
    ]);
    const byOutlet = (rows) => new Map(rows.map((r) => [Number(r.outlet_id), r]));
    const notaByOutlet = byOutlet(notaRows);
    const complaintByOutlet = byOutlet(complaintRows);
    const pettyByOutlet = byOutlet(pettyRows);
    const revenueByOutlet = byOutlet(revenueRows);
    const sumOf = (rows, key) => rows.reduce((a, r) => a + num(r[key]), 0);

    // Tren harian: setiap tanggal di rentang (maks 92 hari agar ringan)
    const days = [];
    for (let d = new Date(`${dateFrom}T00:00:00Z`), i = 0; d <= new Date(`${dateTo}T00:00:00Z`) && i < 92; d.setUTCDate(d.getUTCDate() + 1), i++) {
      days.push(d.toISOString().slice(0, 10));
    }
    const inByDay = new Map(dailyIn.map((r) => [r.day, r]));
    const workByDay = new Map();
    for (const w of dailyWork) {
      const m = workByDay.get(w.day) || {};
      m[w.stage] = { items: num(w.items), kg: r2(w.kg) };
      workByDay.set(w.day, m);
    }
    const daily = days.map((day) => {
      const i = inByDay.get(day) || {};
      const w = workByDay.get(day) || {};
      return {
        day,
        nota_count: num(i.nota_count),
        kg_in: r2(i.kg),
        non_kg_in: r2(i.non_kg_qty),
        kg_washing: w.washing?.kg || 0,
        kg_ironing: w.ironing?.kg || 0,
        kg_packing: w.packing?.kg || 0,
        items_washing: w.washing?.items || 0,
        items_ironing: w.ironing?.items || 0,
        items_packing: w.packing?.items || 0,
      };
    });

    const pipelineMap = new Map(pipelineRows.map((p) => [p.status, p]));
    const pipeline = ALL_STATUSES.map((status) => {
      const p = pipelineMap.get(status) || {};
      return { status, items: num(p.items), nota_count: num(p.nota_count), kg: r2(p.kg), non_kg_qty: r2(p.non_kg_qty) };
    });
    const openMap = new Map(openRows.map((p) => [p.status, p]));
    const openPipeline = [...PROCESS_STATUSES, ...READY_STATUSES].map((status) => ({
      status,
      items: num(openMap.get(status)?.items),
      kg: r2(openMap.get(status)?.kg),
    }));

    const inByOutlet = new Map(outletIn.map((r) => [Number(r.outlet_id), r]));
    const openByOutlet = new Map(outletOpen.map((r) => [Number(r.outlet_id), r]));
    const outlets = outletRows
      .map((o) => {
        const i = inByOutlet.get(Number(o.id)) || {};
        const b = openByOutlet.get(Number(o.id)) || {};
        const n = notaByOutlet.get(Number(o.id)) || {};
        const c = complaintByOutlet.get(Number(o.id)) || {};
        const pc = pettyByOutlet.get(Number(o.id)) || {};
        const rv = revenueByOutlet.get(Number(o.id)) || {};
        return {
          express_count: num(n.express_count),
          regular_count: num(n.nota_count) - num(n.express_count),
          delivery_count: num(n.delivery_count),
          complaint_count: num(c.total),
          complaint_open: num(c.open_count),
          petty_out: num(pc.petty_out),
          petty_out_count: num(pc.petty_out_count),
          petty_pending: num(pc.petty_pending),
          petty_in: num(pc.petty_in),
          revenue: num(rv.revenue),
          outlet_id: o.id,
          outlet_code: o.outlet_code,
          outlet_name: o.full_name || o.name,
          nota_count: num(i.nota_count),
          kg: r2(i.kg),
          non_kg_qty: r2(i.non_kg_qty),
          process_items: num(i.process_items),
          ready_items: num(i.ready_items),
          done_items: num(i.done_items),
          backlog_items: num(b.items),
          backlog_kg: r2(b.kg),
          backlog_late: num(b.late_items),
        };
      })
      .filter((o) => outletIds.length || o.nota_count || o.backlog_items || o.complaint_count || o.petty_out || o.revenue)
      .sort((a, b) => b.kg - a.kg || b.nota_count - a.nota_count);

    // Karyawan: satu baris per orang, rincian per tahap
    const byEmp = new Map();
    for (const w of workerRows) {
      const key = w.employee_id ? `id:${w.employee_id}` : `nm:${w.employee_name || "-"}`;
      const e = byEmp.get(key) || {
        employee_id: w.employee_id, employee_name: w.employee_name || "-",
        items: 0, kg: 0, non_kg_qty: 0, findings: 0, last_at: null, stages: [],
      };
      e.items += num(w.items);
      e.kg = r2(e.kg + num(w.kg));
      e.non_kg_qty = r2(e.non_kg_qty + num(w.non_kg_qty));
      e.findings += num(w.findings);
      if (!e.last_at || String(w.last_at) > String(e.last_at)) e.last_at = w.last_at;
      e.stages.push({ stage: w.stage, label: STAGE_LABELS[w.stage] || w.stage, items: num(w.items), kg: r2(w.kg), non_kg_qty: r2(w.non_kg_qty) });
      byEmp.set(key, e);
    }
    const STAGE_ORDER = Object.keys(STAGE_LABELS);
    const workers = [...byEmp.values()]
      .map((e) => ({ ...e, stages: e.stages.sort((a, b) => STAGE_ORDER.indexOf(a.stage) - STAGE_ORDER.indexOf(b.stage)) }))
      .sort((a, b) => b.items - a.items);

    const stageTotals = STAGE_ORDER.map((stage) => {
      const rows = workerRows.filter((w) => w.stage === stage);
      return {
        stage,
        label: STAGE_LABELS[stage],
        items: rows.reduce((s, w) => s + num(w.items), 0),
        kg: r2(rows.reduce((s, w) => s + num(w.kg), 0)),
        workers: new Set(rows.map((w) => w.employee_id || w.employee_name)).size,
      };
    });

    const backlog = outletOpen.reduce((a, r) => ({
      items: a.items + num(r.items), kg: r2(a.kg + num(r.kg)), late: a.late + num(r.late_items),
    }), { items: 0, kg: 0, late: 0 });

    res.json({
      success: true,
      data: {
        summary: {
          nota_count: num(sumRow?.nota_count),
          kg: r2(sumRow?.kg),
          non_kg_qty: r2(sumRow?.non_kg_qty),
          item_count: num(sumRow?.item_count),
          process_items: num(sumRow?.process_items),
          process_kg: r2(sumRow?.process_kg),
          ready_items: num(sumRow?.ready_items),
          done_items: num(sumRow?.done_items),
          hold_items: num(sumRow?.hold_items),
          backlog_items: backlog.items,
          backlog_kg: backlog.kg,
          backlog_late: backlog.late,
          express_count: sumOf(notaRows, "express_count"),
          regular_count: sumOf(notaRows, "nota_count") - sumOf(notaRows, "express_count"),
          delivery_count: sumOf(notaRows, "delivery_count"),
          complaint_count: sumOf(complaintRows, "total"),
          complaint_open: sumOf(complaintRows, "open_count"),
          petty_out: sumOf(pettyRows, "petty_out"),
          petty_out_count: sumOf(pettyRows, "petty_out_count"),
          petty_pending: sumOf(pettyRows, "petty_pending"),
          petty_in: sumOf(pettyRows, "petty_in"),
          revenue: sumOf(revenueRows, "revenue"),
        },
        daily,
        pipeline,
        openPipeline,
        outlets,
        workers,
        stageTotals,
        meta: { dateFrom, dateTo, today: todayWib(), truncatedDays: days.length >= 92, serviceFiltered: svc.active },
      },
    });
  } catch (err) {
    console.error("getOperationalDashboard error:", err);
    res.status(500).json({ success: false, message: err.message || "Gagal memuat dashboard operasional" });
  }
};

/**
 * GET /waschen/dashboard/operational/items?outletId=&dateFrom=&dateTo=&group=proses|siap|selesai|hold|terlambat|all
 *     &status=&search=&page=&pageSize=
 * Lacak item: status, tahap & karyawan terakhir. Pencarian (nota / customer / layanan) mengabaikan tanggal.
 */
export const getOperationalItems = async (req, res) => {
  try {
    const q = req.query;
    const { dateFrom, dateTo } = resolveRange(q);
    const outletIds = parseOutletIds(q.outletId);
    const search = String(q.search || "").trim();
    const page = Math.max(1, Number(q.page) || 1);
    const pageSize = Math.min(200, Math.max(10, Number(q.pageSize) || 25));
    // backlog=1 → semua item belum selesai tanpa batas tanggal
    const backlog = String(q.backlog || "") === "1";

    const where = ["t.is_delete_requested = 0", "COALESCE(d.item_work_status, '') <> 'Dibatalkan'"];
    const params = [];
    if (search) {
      const like = `%${search}%`;
      where.push("(t.order_no LIKE ? OR t.barcode LIKE ? OR c.name LIKE ? OR d.service_name LIKE ?)");
      params.push(like, like, like, like);
    } else if (!backlog) {
      where.push("t.created_at >= ? AND t.created_at <= ?");
      params.push(`${dateFrom} 00:00:00`, `${dateTo} 23:59:59`);
    } else {
      where.push(POS_ONLY);
    }
    if (outletIds.length) {
      where.push("t.outlet_id IN (?)");
      params.push(outletIds);
    }
    const svcItems = serviceFilter(q);
    if (svcItems.active) {
      where.push(svcItems.item.replace(/^ AND /, ""));
      params.push(...svcItems.params);
    }
    if (q.unit === "kg") where.push(IS_KG);
    else if (q.unit === "satuan") where.push(`NOT (${IS_KG})`);
    if (ALL_STATUSES.includes(q.status)) {
      where.push("d.item_work_status = ?");
      params.push(q.status);
    } else {
      switch (q.group) {
        case "proses": where.push("d.item_work_status IN (?)"); params.push(PROCESS_STATUSES); break;
        case "siap": where.push("d.item_work_status IN (?)"); params.push(READY_STATUSES); break;
        case "selesai": where.push("d.item_work_status = 'Selesai'"); break;
        case "hold": where.push("d.is_on_hold = 1"); break;
        case "terlambat":
          where.push("d.item_work_status IN (?) AND t.estimated_finished_at IS NOT NULL AND t.estimated_finished_at < NOW()");
          params.push(PROCESS_STATUSES);
          break;
        default:
          if (backlog) { where.push("d.item_work_status IN (?)"); params.push(PROCESS_STATUSES); }
      }
    }
    const whereSql = where.join(" AND ");
    const fromSql = `FROM tr_transaction_detail d
      JOIN tr_transaction t ON t.id = d.transaction_id
      LEFT JOIN mst_customer c ON c.id = t.customer_id
      LEFT JOIN mst_outlet o ON o.id = t.outlet_id`;

    const [[[cnt]], [rows]] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg ${fromSql} WHERE ${whereSql}`,
        params
      ),
      safeMyWaschenQuery(
        `SELECT d.id, d.transaction_id, d.service_name, d.qty, d.unit, d.item_work_status, d.is_on_hold, d.hold_stage,
                d.has_finding, d.finding_note, d.is_cleanox, d.fulfillment_type, d.item_completed_at,
                t.order_no, t.created_at, t.estimated_finished_at, t.speed_name, t.speed_id, t.is_delivery,
                (d.item_work_status IN (?) AND t.estimated_finished_at IS NOT NULL AND t.estimated_finished_at < NOW()) AS is_late,
                c.name AS customer_name, o.outlet_code, o.name AS outlet_name,
                lp.stage AS last_stage, lp.employee_name AS last_employee, lp.completed_at AS last_at,
                lp.status AS last_status, lp.qc_status AS last_qc
         ${fromSql}
         LEFT JOIN tr_item_progress lp ON lp.id = (
           SELECT p2.id FROM tr_item_progress p2
           WHERE p2.transaction_detail_id = d.id AND p2.status <> 'skipped'
           ORDER BY p2.completed_at DESC, p2.id DESC LIMIT 1
         )
         WHERE ${whereSql}
         ORDER BY ${backlog || q.group === "proses" || q.group === "terlambat" ? "t.created_at ASC" : "t.created_at DESC"}, d.id ASC
         LIMIT ? OFFSET ?`,
        [PROCESS_STATUSES, ...params, pageSize, (page - 1) * pageSize]
      ),
    ]);

    const items = rows.map((r) => {
      return {
        id: r.id,
        transaction_id: r.transaction_id,
        order_no: r.order_no,
        customer_name: r.customer_name,
        outlet_code: r.outlet_code,
        outlet_name: r.outlet_name,
        service_name: r.service_name,
        qty: r2(r.qty),
        unit: r.unit,
        status: r.item_work_status,
        is_on_hold: Number(r.is_on_hold) === 1,
        hold_stage: r.hold_stage ? STAGE_LABELS[r.hold_stage] || r.hold_stage : null,
        has_finding: Number(r.has_finding) === 1,
        finding_note: r.finding_note,
        is_cleanox: Number(r.is_cleanox) === 1,
        is_delivery: r.fulfillment_type === "Delivery_Kurir" || Number(r.is_delivery) === 1,
        speed_name: r.speed_name,
        is_express: Number(r.speed_id) === 2,
        created_at: r.created_at,
        estimated_finished_at: r.estimated_finished_at,
        is_late: Number(r.is_late) === 1,
        last_stage: r.last_stage ? STAGE_LABELS[r.last_stage] || r.last_stage : null,
        last_employee: r.last_employee,
        last_at: r.last_at,
        last_status: r.last_status,
        last_qc: r.last_qc,
      };
    });

    res.json({
      success: true,
      data: {
        items,
        total: num(cnt?.n),
        total_kg: r2(cnt?.kg),
        page,
        pageSize,
        meta: { dateFrom, dateTo, searchIgnoresDate: Boolean(search) },
      },
    });
  } catch (err) {
    console.error("getOperationalItems error:", err);
    res.status(500).json({ success: false, message: err.message || "Gagal memuat daftar item" });
  }
};


/**
 * GET /waschen/dashboard/operational/worker?employeeId=|employeeName=&outletId=&serviceId=&dateFrom=&dateTo=
 * Pekerjaan satu karyawan: QC produksi selesai (status done) di rentang, filter outlet & layanan sama
 * dengan panel "Siapa yang Mengerjakan". Maks 2000 baris, terbaru di atas.
 */
export const getOperationalWorkerWork = async (req, res) => {
  try {
    const q = req.query;
    const { dateFrom, dateTo } = resolveRange(q);
    const outletIds = parseOutletIds(q.outletId);
    const employeeId = Number(q.employeeId) || 0;
    const employeeName = String(q.employeeName || "").trim();
    if (!employeeId && !employeeName) {
      return res.status(400).json({ success: false, message: "employeeId atau employeeName wajib" });
    }
    const svc = serviceFilter(q);
    const LIMIT = 2000;
    const [rows] = await safeMyWaschenQuery(
      `SELECT p.id, p.stage, p.completed_at, p.qc_status, p.employee_name,
              d.id AS detail_id, d.service_name, d.qty, d.unit, d.item_work_status,
              t.order_no, t.speed_id, c.name AS customer_name, o.outlet_code
       FROM tr_item_progress p
       JOIN tr_transaction_detail d ON d.id = p.transaction_detail_id
       JOIN tr_transaction t ON t.id = p.transaction_id
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       LEFT JOIN mst_outlet o ON o.id = t.outlet_id
       WHERE p.status = 'done' AND t.is_delete_requested = 0
         AND p.completed_at >= ? AND p.completed_at <= ?
         AND ${employeeId ? "p.employee_id = ?" : "p.employee_id IS NULL AND p.employee_name = ?"}
         ${outletIds.length ? "AND t.outlet_id IN (?)" : ""}${svc.item}
       ORDER BY p.completed_at DESC, p.id DESC
       LIMIT ${LIMIT}`,
      [
        `${dateFrom} 00:00:00`, `${dateTo} 23:59:59`,
        employeeId || employeeName,
        ...(outletIds.length ? [outletIds] : []),
        ...svc.params,
      ]
    );
    const items = rows.map((r) => ({
      id: r.id,
      stage: r.stage,
      stage_label: STAGE_LABELS[r.stage] || r.stage,
      completed_at: r.completed_at,
      qc_status: r.qc_status,
      detail_id: r.detail_id,
      service_name: r.service_name,
      qty: r2(r.qty),
      unit: r.unit,
      is_kg: String(r.unit || "").trim().toLowerCase() === "kg",
      status: r.item_work_status,
      order_no: r.order_no,
      is_express: Number(r.speed_id) === 2,
      customer_name: r.customer_name,
      outlet_code: r.outlet_code,
    }));
    res.json({ success: true, data: { items, truncated: items.length >= LIMIT, meta: { dateFrom, dateTo } } });
  } catch (err) {
    console.error("getOperationalWorkerWork error:", err);
    res.status(500).json({ success: false, message: err.message || "Gagal memuat pekerjaan karyawan" });
  }
};

async function employeeNames(ids) {
  const unique = [...new Set((ids || []).map(Number).filter((id) => id > 0))];
  if (!unique.length) return {};
  try {
    const [rows] = await safeQuery(
      `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${unique.map(() => "?").join(",")})`,
      unique
    );
    return Object.fromEntries(rows.map((r) => [r.employee_id, r.full_name]));
  } catch {
    return {};
  }
}

/**
 * GET /waschen/dashboard/operational/detail?type=nota|revenue|complaint|petty&outletId=&dateFrom=&dateTo=
 * Rincian kartu Dashboard Operasional (maks 1000 baris). Kartu item (Kg/satuan/belum selesai/siap) pakai /items.
 */
export const getOperationalDetail = async (req, res) => {
  try {
    const { dateFrom, dateTo } = resolveRange(req.query);
    const outletIds = parseOutletIds(req.query.outletId);
    const from = `${dateFrom} 00:00:00`;
    const to = `${dateTo} 23:59:59`;
    const type = String(req.query.type || "");
    const LIMIT = 1000;
    const svc = serviceFilter(req.query);
    let rows = [];

    if (type === "nota") {
      [rows] = await safeMyWaschenQuery(
        `SELECT t.id, t.order_no, t.created_at, t.grand_total, t.payment_status, t.work_status, t.speed_id, t.is_delivery,
                c.name AS customer_name, o.outlet_code,
                COALESCE((SELECT SUM(d.qty) FROM tr_transaction_detail d WHERE d.transaction_id = t.id AND ${IS_KG}
                           AND COALESCE(d.item_work_status, '') <> 'Dibatalkan'${svc.item}), 0) AS kg,
                COALESCE((SELECT SUM(d.qty) FROM tr_transaction_detail d WHERE d.transaction_id = t.id AND NOT (${IS_KG})
                           AND COALESCE(d.item_work_status, '') <> 'Dibatalkan'${svc.item}), 0) AS non_kg_qty
         FROM tr_transaction t
         LEFT JOIN mst_customer c ON c.id = t.customer_id
         LEFT JOIN mst_outlet o ON o.id = t.outlet_id
         WHERE t.is_delete_requested = 0 AND t.created_at >= ? AND t.created_at <= ?
           ${outletIds.length ? "AND t.outlet_id IN (?)" : ""}${svc.nota}
         ORDER BY t.created_at DESC LIMIT ${LIMIT}`,
        [...svc.params, ...svc.params, from, to, ...(outletIds.length ? [outletIds] : []), ...svc.params]
      );
      rows = rows.map((r) => ({
        ...r, kg: r2(r.kg), non_kg_qty: r2(r.non_kg_qty), grand_total: num(r.grand_total),
        is_express: Number(r.speed_id) === 2, is_delivery: Number(r.is_delivery) === 1,
      }));
    } else if (type === "revenue") {
      [rows] = await safeMyWaschenQuery(
        `SELECT rp.paid_at, rp.method, rp.amount, t.order_no, c.name AS customer_name, o.outlet_code
         FROM (${REVENUE_PAYMENTS_SQL}) rp
         JOIN tr_transaction t ON t.id = rp.transaction_id
         LEFT JOIN mst_customer c ON c.id = t.customer_id
         LEFT JOIN mst_outlet o ON o.id = t.outlet_id
         WHERE t.is_delete_requested = 0 ${outletIds.length ? "AND t.outlet_id IN (?)" : ""}${svc.nota}
         ORDER BY rp.paid_at DESC LIMIT ${LIMIT}`,
        [...revenuePaymentParams(from, to), ...(outletIds.length ? [outletIds] : []), ...svc.params]
      );
      rows = rows.map((r) => ({ ...r, amount: num(r.amount) }));
    } else if (type === "complaint") {
      [rows] = await safeMyWaschenQuery(
        `SELECT c.complaint_id, c.submitted_at, c.complaint_name, c.nota_number, c.qty, c.description, c.progress,
                c.pic_name, o.outlet_code, ct.type_name, cc.category_name, cp.topic_name
         FROM tr_complaint c
         LEFT JOIN mst_outlet o ON o.id = c.outlet_id
         LEFT JOIN mst_complaint_type ct ON ct.type_id = c.type_id
         LEFT JOIN mst_complaint_category cc ON cc.category_id = c.category_id
         LEFT JOIN mst_complaint_topic cp ON cp.topic_id = c.topic_id
         WHERE c.progress <> 'Archive' AND c.submitted_at >= ? AND c.submitted_at <= ?
           ${outletIds.length ? "AND c.outlet_id IN (?)" : ""}
         ORDER BY c.submitted_at DESC LIMIT ${LIMIT}`,
        [from, to, ...(outletIds.length ? [outletIds] : [])]
      );
    } else if (type === "petty") {
      [rows] = await safeMyWaschenQuery(
        `SELECT pc.id, pc.transaction_date, pc.type, pc.is_petty_cash, pc.category, pc.amount, pc.description, pc.status,
                pc.cashier_employee_id, o.outlet_code
         FROM tr_petty_cash pc
         LEFT JOIN mst_outlet o ON o.id = pc.outlet_id
         WHERE pc.transaction_date >= ? AND pc.transaction_date <= ?
           AND ((pc.type = 'Keluar' AND COALESCE(pc.is_petty_cash, 1) = 1 AND pc.status IN ('Pengajuan','Disetujui'))
             OR (pc.type = 'Masuk' AND pc.status = 'Disetujui'))
           ${outletIds.length ? "AND pc.outlet_id IN (?)" : ""}
         ORDER BY pc.transaction_date DESC, pc.id DESC LIMIT ${LIMIT}`,
        [from, to, ...(outletIds.length ? [outletIds] : [])]
      );
      const names = await employeeNames(rows.map((r) => r.cashier_employee_id));
      rows = rows.map((r) => ({ ...r, amount: num(r.amount), cashier_name: names[r.cashier_employee_id] || null }));
    } else {
      return res.status(400).json({ success: false, message: "type tidak dikenal" });
    }

    res.json({ success: true, data: { type, rows, truncated: rows.length >= LIMIT, meta: { dateFrom, dateTo } } });
  } catch (err) {
    console.error("getOperationalDetail error:", err);
    res.status(500).json({ success: false, message: err.message || "Gagal memuat rincian" });
  }
};

/**
 * GET /waschen/dashboard/operational/drop-point?outletId=&dateFrom=&dateTo=&serviceId=
 * Distribusi nota outlet Drop Point (mst_outlet.is_drop_point = 1) ke cabang produksi:
 * per drop point → per cabang tujuan (nota, item, Kg) + yang belum dibagi.
 * Dasar periode = nota dibuat (t.created_at), sama dengan kartu ringkasan lain.
 *
 * Tambah &detail=1[&dropPointId=][&target=<outletId>|none] → rincian per item:
 * kapan dibagi, oleh siapa, ke mana (maks 2000 baris).
 */
export const getOperationalDropPoint = async (req, res) => {
  try {
    const { dateFrom, dateTo } = resolveRange(req.query);
    const outletIds = parseOutletIds(req.query.outletId);
    const from = `${dateFrom} 00:00:00`;
    const to = `${dateTo} 23:59:59`;
    const svc = serviceFilter(req.query);

    let where = `dp.is_drop_point = 1 AND t.is_delete_requested = 0 AND d.is_production = 1
      AND COALESCE(d.item_work_status, '') <> 'Dibatalkan'
      AND t.created_at >= ? AND t.created_at <= ?${outletIds.length ? " AND t.outlet_id IN (?)" : ""}${svc.item}`;
    const params = [from, to, ...(outletIds.length ? [outletIds] : []), ...svc.params];
    const base = `FROM tr_transaction_detail d
      JOIN tr_transaction t ON t.id = d.transaction_id
      JOIN mst_outlet dp ON dp.id = t.outlet_id
      LEFT JOIN mst_outlet po ON po.id = d.production_outlet_id`;

    if (String(req.query.detail || "") === "1") {
      const dropPointId = Number(req.query.dropPointId) || 0;
      if (dropPointId) { where += " AND t.outlet_id = ?"; params.push(dropPointId); }
      const target = String(req.query.target || "");
      if (target === "none") where += " AND d.production_outlet_id IS NULL";
      else if (Number(target) > 0) { where += " AND d.production_outlet_id = ?"; params.push(Number(target)); }
      else if (target === "assigned") where += " AND d.production_outlet_id IS NOT NULL";

      const LIMIT = 2000;
      const [rows] = await safeMyWaschenQuery(
        `SELECT d.id, t.order_no, DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i:%s') AS created_at,
                c.name AS customer_name,
                COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address,
                d.service_name, d.qty, d.unit, d.item_work_status,
                t.outlet_id AS drop_point_id, COALESCE(dp.full_name, dp.name) AS drop_point_name,
                d.production_outlet_id, COALESCE(po.full_name, po.name) AS production_outlet_name,
                DATE_FORMAT(d.production_assigned_at, '%Y-%m-%d %H:%i:%s') AS assigned_at,
                d.production_assigned_by
         ${base}
         LEFT JOIN mst_customer c ON c.id = t.customer_id
         WHERE ${where}
         ORDER BY d.production_assigned_at IS NULL, d.production_assigned_at DESC, t.created_at DESC, d.id ASC
         LIMIT ${LIMIT}`,
        params
      );
      const names = await employeeNames(rows.map((r) => r.production_assigned_by));
      const data = rows.map((r) => ({
        ...r,
        qty: r2(r.qty),
        assigned_by_name: r.production_assigned_by
          ? names[r.production_assigned_by] || `Karyawan #${r.production_assigned_by}`
          : null,
      }));
      return res.json({ success: true, data: { rows: data, truncated: rows.length >= LIMIT, meta: { dateFrom, dateTo } } });
    }

    const [rows] = await safeMyWaschenQuery(
      `SELECT t.outlet_id AS drop_point_id, COALESCE(dp.full_name, dp.name) AS drop_point_name, dp.outlet_code,
              d.production_outlet_id, COALESCE(po.full_name, po.name) AS production_outlet_name,
              COUNT(DISTINCT t.id) AS nota_count, COUNT(*) AS item_count,
              COALESCE(SUM(CASE WHEN ${IS_KG} THEN d.qty ELSE 0 END), 0) AS kg,
              COALESCE(SUM(CASE WHEN ${IS_KG} THEN 0 ELSE d.qty END), 0) AS non_kg_qty,
              SUM(d.item_work_status IN ('Siap Diambil','Siap Diantar','Sedang Diantar','Selesai')) AS ready_items,
              DATE_FORMAT(MAX(d.production_assigned_at), '%Y-%m-%d %H:%i:%s') AS last_assigned_at
       ${base}
       WHERE ${where}
       GROUP BY t.outlet_id, dp.full_name, dp.name, dp.outlet_code, d.production_outlet_id, po.full_name, po.name
       ORDER BY drop_point_name, d.production_outlet_id IS NULL, item_count DESC`,
      params
    );
    // Nota per drop point (satu nota bisa terbagi ke beberapa cabang → dihitung sekali)
    const [notaRows] = await safeMyWaschenQuery(
      `SELECT t.outlet_id AS drop_point_id, COUNT(DISTINCT t.id) AS nota_count,
              COUNT(DISTINCT CASE WHEN d.production_outlet_id IS NULL THEN t.id END) AS unassigned_nota
       ${base}
       WHERE ${where}
       GROUP BY t.outlet_id`,
      params
    );
    const notaBy = new Map(notaRows.map((r) => [r.drop_point_id, r]));

    const map = new Map();
    for (const r of rows) {
      if (!map.has(r.drop_point_id)) {
        const n = notaBy.get(r.drop_point_id) || {};
        map.set(r.drop_point_id, {
          drop_point_id: r.drop_point_id,
          drop_point_name: r.drop_point_name,
          outlet_code: r.outlet_code,
          nota_count: num(n.nota_count),
          unassigned_nota: num(n.unassigned_nota),
          item_count: 0, kg: 0, non_kg_qty: 0,
          unassigned: null,
          targets: [],
        });
      }
      const g = map.get(r.drop_point_id);
      const row = {
        outlet_id: r.production_outlet_id,
        outlet_name: r.production_outlet_name,
        nota_count: num(r.nota_count),
        item_count: num(r.item_count),
        kg: r2(r.kg),
        non_kg_qty: r2(r.non_kg_qty),
        ready_items: num(r.ready_items),
        last_assigned_at: r.last_assigned_at,
      };
      g.item_count += row.item_count;
      g.kg = r2(g.kg + row.kg);
      g.non_kg_qty = r2(g.non_kg_qty + row.non_kg_qty);
      if (r.production_outlet_id == null) g.unassigned = row;
      else g.targets.push(row);
    }
    res.json({ success: true, data: { dropPoints: [...map.values()], meta: { dateFrom, dateTo } } });
  } catch (err) {
    console.error("getOperationalDropPoint error:", err);
    res.status(500).json({ success: false, message: err.message || "Gagal memuat distribusi drop point" });
  }
};
