import { safeMyWaschenQuery } from "../../../db/pool.js";
import { defaultCutoffDateRange } from "../utils/cutoffHelpers.js";
import { REVENUE_PAYMENTS_SQL, revenuePaymentParams, TUNAI_SQL, WASCHEN_SHARE } from "../utils/revenue.js";
import { loadTopupRows, isTunaiTopup, revenueAmountSql } from "../utils/topupRevenue.js";
import { addMonths, fillSalesTargets, loadExplicitSalesTargets, toYm } from "../utils/targetWaschen.js";

/**
 * Dashboard My Waschen (SuperApp) — dua halaman:
 *   - Revenue : ringkasan revenue, tren harian, performa per outlet vs target (Master Outlet)
 *   - Piutang : nota belum lunas (Outstanding + DP) beserta umur piutang
 *
 * Revenue = uang masuk dari pembayaran nota (DP/Lunas/Pelunasan) pada tanggal bayar — sama dengan POS
 * (lihat ../utils/revenue.js) — DIKURANGI bagian Cleanox 70% (keputusan user 2026-12-18, sama dengan
 * Total Sales Portal). Nota diajukan hapus tidak dihitung.
 */

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Hari ini (YYYY-MM-DD) zona WIB — server prod berjalan UTC. */
function todayWib() {
  return new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
}

function addDays(ymd, n) {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((new Date(`${b}T00:00:00Z`) - new Date(`${a}T00:00:00Z`)) / 86400000);
}

/** Periode cutoff (YYYYMM) untuk satu tanggal: tgl 26 ke atas masuk bulan berikutnya. */
function cutoffYmOf(ymd) {
  const [y, m, d] = ymd.split("-").map(Number);
  const ym = toYm(y, m);
  return d >= 26 ? addMonths(ym, 1) : ym;
}

/** Jumlah hari dalam periode cutoff (26 bulan sebelumnya s/d 25). */
function cutoffDays(ym) {
  const y = Math.floor(ym / 100);
  const m = ym % 100;
  const end = `${y}-${String(m).padStart(2, "0")}-25`;
  const prev = addMonths(ym, -1);
  const start = `${Math.floor(prev / 100)}-${String(prev % 100).padStart(2, "0")}-26`;
  return daysBetween(start, end) + 1;
}

/** outletId bisa satu id atau beberapa dipisah koma ("1,4,5"). */
function parseOutletIds(v) {
  return [...new Set(String(v || "").split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0))];
}

function resolveRange(q) {
  const def = defaultCutoffDateRange();
  const dateFrom = DATE_RE.test(q.dateFrom || "") ? q.dateFrom : def.dateFrom;
  const dateTo = DATE_RE.test(q.dateTo || "") ? q.dateTo : def.dateTo;
  return dateFrom <= dateTo ? { dateFrom, dateTo } : { dateFrom: dateTo, dateTo: dateFrom };
}

/* ═══════════════════════════ REVENUE ═══════════════════════════ */

/**
 * GET /waschen/dashboard/revenue?outletId=1,4&dateFrom=&dateTo=&withDeposit=1
 * withDeposit (default 1): revenue ikut uang masuk top up Membership / Deposit pada periode itu
 * (bukan KOL / Kompensasi / Partnership) — lihat ../utils/topupRevenue.js.
 * Target per outlet dibagi rata per hari dalam periode cutoff-nya, jadi rentang tanggal bebas
 * (lintas bulan) tetap punya target periode & target s.d hari ini yang benar.
 */
export const getRevenueDashboard = async (req, res) => {
  try {
    const { dateFrom, dateTo } = resolveRange(req.query);
    const outletIds = parseOutletIds(req.query.outletId);
    const withDeposit = !["0", "false", "no"].includes(String(req.query.withDeposit ?? "1").toLowerCase());
    const today = todayWib();
    const lastDay = dateTo < today ? dateTo : today; // "s.d hari ini"

    const from = `${dateFrom} 00:00:00`;
    const to = `${dateTo} 23:59:59`;
    const where = ["t.is_delete_requested = 0"];
    const params = [...revenuePaymentParams(from, to)];
    if (outletIds.length) {
      where.push("t.outlet_id IN (?)");
      params.push(outletIds);
    }
    const fromSql = `FROM (${REVENUE_PAYMENTS_SQL}) rp JOIN tr_transaction t ON t.id = rp.transaction_id`;
    // Dengan Deposit: pembayaran Potong Saldo Member/Deposit bernilai 0 (uangnya sudah dihitung saat top up)
    const GROSS = revenueAmountSql(withDeposit);
    // Revenue dashboard = bagian Waschen (nota Cleanox hanya 30%, sama dengan Total Sales Portal)
    const AMT = `(${GROSS} * ${WASCHEN_SHARE("t")})`;
    const whereSql = where.join(" AND ");

    const [[summaryRows], [dailyRows], [outletRevRows], [outletRows], explicitTargets] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT COUNT(DISTINCT rp.transaction_id) AS nota_count,
                COALESCE(SUM(${AMT}), 0) AS revenue,
                COALESCE(SUM(CASE WHEN ${TUNAI_SQL("rp.method")} THEN ${AMT} ELSE 0 END), 0) AS revenue_tunai,
                COALESCE(SUM(CASE WHEN ${TUNAI_SQL("rp.method")} THEN 0 ELSE ${AMT} END), 0) AS revenue_non_tunai,
                -- Porsi Cleanox (70%) dari nota Cleanox — sudah dikurangkan dari revenue di atas (info saja)
                COALESCE(SUM(${GROSS} * (1 - ${WASCHEN_SHARE("t")})), 0) AS cleanox_cut,
                COUNT(DISTINCT CASE WHEN ${WASCHEN_SHARE("t")} < 1 THEN rp.transaction_id END) AS cleanox_nota_count
         ${fromSql} WHERE ${whereSql}`,
        params
      ),
      safeMyWaschenQuery(
        `SELECT DATE_FORMAT(rp.paid_at, '%Y-%m-%d') AS day,
                COALESCE(SUM(${AMT}), 0) AS revenue,
                COALESCE(SUM(CASE WHEN ${TUNAI_SQL("rp.method")} THEN ${AMT} ELSE 0 END), 0) AS tunai,
                COUNT(DISTINCT rp.transaction_id) AS nota_count
         ${fromSql} WHERE ${whereSql}
         GROUP BY day ORDER BY day`,
        params
      ),
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COALESCE(SUM(${AMT}), 0) AS revenue, COUNT(DISTINCT rp.transaction_id) AS nota_count
         ${fromSql} WHERE ${whereSql}
         GROUP BY t.outlet_id`,
        params
      ),
      safeMyWaschenQuery(
        `SELECT id, outlet_code, name, full_name, is_active FROM mst_outlet
         ${outletIds.length ? "WHERE id IN (?)" : "WHERE is_active = 1"}
         ORDER BY id`,
        outletIds.length ? [outletIds] : []
      ),
      loadExplicitSalesTargets(),
    ]);

    // Top up Membership / Deposit (opsional) — ditambahkan ke revenue harian, per outlet & ringkasan
    const topups = withDeposit ? await loadTopupRows(from, to, outletIds) : [];
    const topupDaily = new Map();
    const topupByOutlet = new Map();
    let topupTotal = 0;
    let topupTunai = 0;
    for (const t of topups) {
      const tunai = isTunaiTopup(t.method) ? t.amount : 0;
      topupTotal += t.amount;
      topupTunai += tunai;
      const d = topupDaily.get(t.day) || { amount: 0, tunai: 0 };
      d.amount += t.amount;
      d.tunai += tunai;
      topupDaily.set(t.day, d);
      topupByOutlet.set(t.outlet_id, (topupByOutlet.get(t.outlet_id) || 0) + t.amount);
    }

    // Target efektif per (outlet, periode cutoff) — termasuk periode kosong yang ikut periode sebelumnya
    const lastYm = cutoffYmOf(dateTo);
    const targetMap = new Map();
    for (const t of fillSalesTargets(explicitTargets, lastYm)) {
      targetMap.set(`${t.outlet_id}:${toYm(t.tahun, t.bulan)}`, Number(t.nominal) || 0);
    }
    const dailyTargetOf = (oid, day) => {
      const ym = cutoffYmOf(day);
      const nominal = targetMap.get(`${oid}:${ym}`) || 0;
      return nominal / cutoffDays(ym);
    };

    const revByOutlet = new Map(outletRevRows.map((r) => [Number(r.outlet_id), r]));
    const dailyMap = new Map(dailyRows.map((r) => [r.day, r]));
    const totalDays = daysBetween(dateFrom, dateTo) + 1;

    // Tren harian lengkap (hari tanpa pembayaran = 0; hari setelah hari ini = null)
    const trend = [];
    for (let i = 0; i < totalDays; i += 1) {
      const day = addDays(dateFrom, i);
      const row = dailyMap.get(day);
      const tu = topupDaily.get(day);
      const target = outletRows.reduce((s, o) => s + dailyTargetOf(o.id, day), 0);
      trend.push({
        date: day,
        revenue: day > today ? null : (Number(row?.revenue) || 0) + (tu?.amount || 0),
        tunai: day > today ? null : (Number(row?.tunai) || 0) + (tu?.tunai || 0),
        topup: day > today ? null : tu?.amount || 0,
        nota_count: Number(row?.nota_count) || 0,
        target: Math.round(target),
      });
    }

    const elapsedDays = lastDay < dateFrom ? 0 : daysBetween(dateFrom, lastDay) + 1;
    const outlets = outletRows.map((o) => {
      let targetPeriod = 0;
      let targetToDate = 0;
      for (let i = 0; i < totalDays; i += 1) {
        const day = addDays(dateFrom, i);
        const dt = dailyTargetOf(o.id, day);
        targetPeriod += dt;
        if (day <= lastDay) targetToDate += dt;
      }
      const rev = revByOutlet.get(Number(o.id));
      const topup = topupByOutlet.get(Number(o.id)) || 0;
      const revenue = (Number(rev?.revenue) || 0) + topup;
      return {
        outlet_id: Number(o.id),
        outlet_code: o.outlet_code,
        outlet_name: o.full_name || o.name,
        revenue,
        topup,
        nota_count: Number(rev?.nota_count) || 0,
        target_period: Math.round(targetPeriod),
        target_to_date: Math.round(targetToDate),
        achievement_pct: targetPeriod > 0 ? (revenue / targetPeriod) * 100 : null,
        gap: Math.round(revenue - targetToDate),
        has_target: targetPeriod > 0,
      };
    });

    const s = summaryRows[0] || {};
    const targetPeriod = outlets.reduce((a, o) => a + o.target_period, 0);
    const targetToDate = outlets.reduce((a, o) => a + o.target_to_date, 0);
    const revenue = (Number(s.revenue) || 0) + topupTotal;

    res.json({
      success: true,
      data: {
        summary: {
          revenue,
          revenue_tunai: (Number(s.revenue_tunai) || 0) + topupTunai,
          revenue_non_tunai: (Number(s.revenue_non_tunai) || 0) + (topupTotal - topupTunai),
          revenue_nota: Number(s.revenue) || 0,
          topup: Math.round(topupTotal),
          topup_count: topups.length,
          nota_count: Number(s.nota_count) || 0,
          cleanox_cut: Math.round(Number(s.cleanox_cut) || 0),
          cleanox_nota_count: Number(s.cleanox_nota_count) || 0,
          target_period: targetPeriod,
          target_to_date: targetToDate,
          achievement_pct: targetPeriod > 0 ? (revenue / targetPeriod) * 100 : null,
          gap: Math.round(revenue - targetToDate),
        },
        trend,
        outlets,
        meta: { dateFrom, dateTo, today, totalDays, elapsedDays, withDeposit },
      },
    });
  } catch (err) {
    console.error("getRevenueDashboard error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/* ═══════════════════════════ PIUTANG ═══════════════════════════ */

const AGING_BUCKETS = [
  { key: "0-7", label: "0–7 hari", min: 0, max: 7 },
  { key: "8-30", label: "8–30 hari", min: 8, max: 30 },
  { key: "31-90", label: "31–90 hari", min: 31, max: 90 },
  { key: "90+", label: "> 90 hari", min: 91, max: null },
];

const SORTS = {
  age_desc: "age_days DESC, t.id DESC",
  age_asc: "age_days ASC, t.id DESC",
  remaining_desc: "remaining DESC, t.id DESC",
  remaining_asc: "remaining ASC, t.id DESC",
  date_desc: "t.order_date DESC, t.id DESC",
  date_asc: "t.order_date ASC, t.id ASC",
};

/**
 * GET /waschen/dashboard/receivables
 *   ?outletId=&status=Outstanding|DP&aging=0-7|8-30|31-90|90+&pickup=taken|not_taken
 *   &source=pos|smartlink&dateFrom=&dateTo=&search=&sort=&page=&pageSize=
 * Piutang = sisa tagihan (grand_total − dibayar) nota Outstanding/DP yang tidak diajukan hapus.
 * Umur = hari sejak tanggal nota (WIB). Ringkasan mengikuti outlet/sumber/cari; kartu status,
 * umur & pengambilan menjadi filter daftar.
 */
export const getReceivables = async (req, res) => {
  try {
    const q = req.query;
    const today = todayWib();
    const age = `DATEDIFF(?, DATE(t.order_date))`;
    const remaining = "GREATEST(t.grand_total - t.paid_amount, 0)";

    // Filter dasar (berlaku untuk ringkasan & daftar)
    const base = [
      "t.is_delete_requested = 0",
      "t.payment_status IN ('Outstanding','DP')",
      `${remaining} > 0`,
    ];
    const baseParams = [];
    if (q.source === "pos") base.push("(t.source IS NULL OR UPPER(t.source) <> 'SMARTLINK')");
    if (q.source === "smartlink") base.push("UPPER(t.source) = 'SMARTLINK'");
    // Filter tanggal nota (opsional; kosong = semua periode)
    if (DATE_RE.test(q.dateFrom || "")) {
      base.push("t.order_date >= ?");
      baseParams.push(`${q.dateFrom} 00:00:00`);
    }
    if (DATE_RE.test(q.dateTo || "")) {
      base.push("t.order_date <= ?");
      baseParams.push(`${q.dateTo} 23:59:59`);
    }
    if (q.search && String(q.search).trim()) {
      const like = `%${String(q.search).trim()}%`;
      base.push("(t.order_no LIKE ? OR c.name LIKE ? OR c.phone LIKE ?)");
      baseParams.push(like, like, like);
    }
    const withOutlet = [...base];
    const withOutletParams = [...baseParams];
    const outletIds = parseOutletIds(q.outletId);
    if (outletIds.length) {
      withOutlet.push("t.outlet_id IN (?)");
      withOutletParams.push(outletIds);
    }

    // Filter tambahan khusus daftar
    const list = [...withOutlet];
    const listParams = [...withOutletParams];
    if (q.status === "Outstanding" || q.status === "DP") {
      list.push("t.payment_status = ?");
      listParams.push(q.status);
    }
    const bucket = AGING_BUCKETS.find((b) => b.key === q.aging);
    if (bucket) {
      list.push(`${age} >= ?`);
      listParams.push(today, bucket.min);
      if (bucket.max != null) {
        list.push(`${age} <= ?`);
        listParams.push(today, bucket.max);
      }
    }
    if (q.pickup === "taken") list.push("t.picked_up_at IS NOT NULL");
    if (q.pickup === "not_taken") list.push("t.picked_up_at IS NULL");

    const FROM = "FROM tr_transaction t LEFT JOIN mst_customer c ON c.id = t.customer_id LEFT JOIN mst_outlet o ON o.id = t.outlet_id";
    const pageSize = Math.min(500, Math.max(10, Number(q.pageSize) || 50));
    const page = Math.max(1, Number(q.page) || 1);
    const orderBy = SORTS[q.sort] || SORTS.age_desc;
    const bucketCase = `CASE ${AGING_BUCKETS.map((b) => (b.max == null
      ? `WHEN ${age} >= ${b.min} THEN '${b.key}'`
      : `WHEN ${age} <= ${b.max} THEN '${b.key}'`)).join(" ")} END`;
    const bucketParams = AGING_BUCKETS.map(() => today);

    const [[[sum]], [byStatus], [byAging], [byPickup], [byOutlet], [[cnt]], [rows]] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT COUNT(*) AS nota_count, COALESCE(SUM(${remaining}), 0) AS remaining,
                COALESCE(SUM(t.grand_total), 0) AS grand_total, COALESCE(SUM(t.paid_amount), 0) AS paid,
                COUNT(DISTINCT t.customer_id) AS customer_count,
                COALESCE(AVG(${age}), 0) AS avg_age, COALESCE(MAX(${age}), 0) AS max_age
         ${FROM} WHERE ${withOutlet.join(" AND ")}`,
        [today, today, ...withOutletParams]
      ),
      safeMyWaschenQuery(
        `SELECT t.payment_status AS status, COUNT(*) AS nota_count, COALESCE(SUM(${remaining}), 0) AS remaining
         ${FROM} WHERE ${withOutlet.join(" AND ")} GROUP BY t.payment_status`,
        withOutletParams
      ),
      safeMyWaschenQuery(
        `SELECT ${bucketCase} AS bucket, COUNT(*) AS nota_count, COALESCE(SUM(${remaining}), 0) AS remaining
         ${FROM} WHERE ${withOutlet.join(" AND ")} GROUP BY bucket`,
        [...bucketParams, ...withOutletParams]
      ),
      safeMyWaschenQuery(
        `SELECT IF(t.picked_up_at IS NULL, 'not_taken', 'taken') AS pickup, COUNT(*) AS nota_count,
                COALESCE(SUM(${remaining}), 0) AS remaining
         ${FROM} WHERE ${withOutlet.join(" AND ")} GROUP BY pickup`,
        withOutletParams
      ),
      safeMyWaschenQuery(
        `SELECT t.outlet_id, COALESCE(o.full_name, o.name) AS outlet_name, COUNT(*) AS nota_count,
                COALESCE(SUM(${remaining}), 0) AS remaining,
                COALESCE(SUM(CASE WHEN ${age} > 30 THEN ${remaining} ELSE 0 END), 0) AS remaining_over_30,
                COALESCE(SUM(CASE WHEN t.picked_up_at IS NOT NULL THEN ${remaining} ELSE 0 END), 0) AS remaining_taken
         ${FROM} WHERE ${base.join(" AND ")}
         GROUP BY t.outlet_id, outlet_name ORDER BY remaining DESC`,
        [today, ...baseParams]
      ),
      safeMyWaschenQuery(`SELECT COUNT(*) AS n ${FROM} WHERE ${list.join(" AND ")}`, listParams),
      safeMyWaschenQuery(
        `SELECT t.id, t.order_no, t.source, t.order_date, t.estimated_finished_at, t.picked_up_at,
                t.grand_total, t.paid_amount, ${remaining} AS remaining, t.payment_status, t.payment_method,
                t.work_status, t.is_delivery, ${age} AS age_days,
                t.outlet_id, COALESCE(o.full_name, o.name) AS outlet_name,
                t.customer_id, c.name AS customer_name, c.phone AS customer_phone
         ${FROM} WHERE ${list.join(" AND ")}
         ORDER BY ${orderBy}
         LIMIT ? OFFSET ?`,
        [today, ...listParams, pageSize, (page - 1) * pageSize]
      ),
    ]);

    const agingMap = new Map(byAging.map((r) => [r.bucket, r]));
    const total = Number(cnt?.n) || 0;
    res.json({
      success: true,
      data: {
        summary: {
          nota_count: Number(sum?.nota_count) || 0,
          remaining: Number(sum?.remaining) || 0,
          grand_total: Number(sum?.grand_total) || 0,
          paid: Number(sum?.paid) || 0,
          customer_count: Number(sum?.customer_count) || 0,
          avg_age: Math.round(Number(sum?.avg_age) || 0),
          max_age: Number(sum?.max_age) || 0,
        },
        byStatus: ["Outstanding", "DP"].map((st) => {
          const r = byStatus.find((x) => x.status === st);
          return { status: st, nota_count: Number(r?.nota_count) || 0, remaining: Number(r?.remaining) || 0 };
        }),
        byAging: AGING_BUCKETS.map((b) => ({
          key: b.key,
          label: b.label,
          nota_count: Number(agingMap.get(b.key)?.nota_count) || 0,
          remaining: Number(agingMap.get(b.key)?.remaining) || 0,
        })),
        byPickup: ["not_taken", "taken"].map((k) => {
          const r = byPickup.find((x) => x.pickup === k);
          return { key: k, nota_count: Number(r?.nota_count) || 0, remaining: Number(r?.remaining) || 0 };
        }),
        byOutlet: byOutlet.map((r) => ({
          outlet_id: Number(r.outlet_id),
          outlet_name: r.outlet_name || `Outlet #${r.outlet_id}`,
          nota_count: Number(r.nota_count) || 0,
          remaining: Number(r.remaining) || 0,
          remaining_over_30: Number(r.remaining_over_30) || 0,
          remaining_taken: Number(r.remaining_taken) || 0,
        })),
        rows: rows.map((r) => ({
          ...r,
          grand_total: Number(r.grand_total) || 0,
          paid_amount: Number(r.paid_amount) || 0,
          remaining: Number(r.remaining) || 0,
          work_status: Number(r.work_status) || 0,
          age_days: Number(r.age_days) || 0,
        })),
        meta: { page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)), today },
      },
    });
  } catch (err) {
    console.error("getReceivables error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
