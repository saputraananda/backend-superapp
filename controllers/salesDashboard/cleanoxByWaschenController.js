import { safeMyWaschenQuery, safeQuery } from "../../db/pool.js";
import { todayWIB, addDaysISO } from "../../utils/timeWIB.js";
import { REVENUE_PAYMENTS_SQL, revenuePaymentParams } from "../MyWaschen/utils/revenue.js";
import { SMARTLINK_OUTLET_BY_ID } from "../MyWaschen/utils/targetWaschen.js";

/**
 * Cleanox by Waschen = nota Waschen yang punya item Cleanox (tr_transaction_detail.is_cleanox = 1).
 * Sumber: database My Waschen (bukan lagi Smartlink, yang berhenti terisi 26 Nov 2026).
 * Omzet = pembayaran revenue (lihat REVENUE_PAYMENTS_SQL) yang jatuh di rentang; 70% milik Cleanox.
 */
const CLEANOX_SHARE = 0.7;
const WASCHEN_SHARE_RATE = 0.3;

const DATE_RE  = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^\d{4}-\d{2}$/;
const YEAR_RE  = /^\d{4}$/;

function computeDateRange(asOfDate) {
  const d = new Date(asOfDate + "T12:00:00");
  const day = d.getDate();
  let dateStart, dateEnd;
  if (day >= 26) {
    dateStart = new Date(d.getFullYear(), d.getMonth(), 26);
    dateEnd   = new Date(d.getFullYear(), d.getMonth() + 1, 25);
  } else {
    dateStart = new Date(d.getFullYear(), d.getMonth() - 1, 26);
    dateEnd   = new Date(d.getFullYear(), d.getMonth(), 25);
  }
  const fmt = (dt) => {
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, "0");
    const dd = String(dt.getDate()).padStart(2, "0");
    return `${y}-${m}-${dd}`;
  };
  return { dateStart: fmt(dateStart), dateEnd: fmt(dateEnd) };
}

function buildDateRange(filterType, month, year, startDate, endDate, asOfDate) {
  const today = todayWIB();
  if (filterType === "range" && startDate && endDate && DATE_RE.test(startDate) && DATE_RE.test(endDate)) {
    return { dateStart: startDate, dateEnd: endDate, asOfDate: endDate };
  }
  if (filterType === "month" && month && MONTH_RE.test(month)) {
    const ao = `${month}-25`;
    return { ...computeDateRange(ao), asOfDate: ao };
  }
  if (filterType === "year" && year && YEAR_RE.test(year)) {
    const yearStart = `${parseInt(year) - 1}-12-26`;
    const yearEnd   = `${year}-12-25`;
    const ao        = today < yearEnd ? today : yearEnd;
    return { dateStart: yearStart, dateEnd: yearEnd, asOfDate: ao };
  }
  if (asOfDate && DATE_RE.test(asOfDate)) {
    return { ...computeDateRange(asOfDate), asOfDate };
  }
  const ao = addDaysISO(todayWIB(), -1);
  return { ...computeDateRange(ao), asOfDate: ao };
}

/** Nama outlet di layar mengikuti penamaan lama Smartlink; outlet tanpa padanan memakai nama My Waschen. */
function outletDisplayName(outletId, outletName) {
  return SMARTLINK_OUTLET_BY_ID[outletId] || outletName || "Tidak Diketahui";
}

/** Satu baris per nota Cleanox yang dibayar di rentang [dateStart, dateEnd]. */
async function fetchCleanoxNotaRows(dateStart, dateEnd) {
  const [rows] = await safeMyWaschenQuery(
    `SELECT
        t.id,
        t.order_no AS no_nota,
        t.outlet_id,
        o.name AS outlet_name,
        c.name AS customer_nama,
        t.cashier_employee_id,
        t.legacy_cashier_name,
        t.order_date AS tgl_terima,
        t.actual_finished_at AS tgl_selesai,
        MIN(rp.paid_at) AS waktu_pembayaran,
        SUM(rp.amount) AS nominal_bayar,
        (SELECT GROUP_CONCAT(DISTINCT d.service_name ORDER BY d.service_name SEPARATOR ', ')
           FROM tr_transaction_detail d WHERE d.transaction_id = t.id) AS daftar_item
      FROM (${REVENUE_PAYMENTS_SQL}) rp
      JOIN tr_transaction t ON t.id = rp.transaction_id
      LEFT JOIN mst_outlet o ON o.id = t.outlet_id
      LEFT JOIN mst_customer c ON c.id = t.customer_id
      WHERE t.is_delete_requested = 0
        AND EXISTS (SELECT 1 FROM tr_transaction_detail x WHERE x.transaction_id = t.id AND x.is_cleanox = 1)
      GROUP BY t.id`,
    revenuePaymentParams(`${dateStart} 00:00:00`, `${dateEnd} 23:59:59`)
  );
  return rows;
}

/** Nama kasir ada di database utama (mst_employee), sama seperti HistoryController. */
async function loadCashierNames(rows) {
  const ids = [...new Set(rows.map((row) => row.cashier_employee_id).filter(Boolean))];
  if (!ids.length) return new Map();
  const [employees] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${ids.map(() => "?").join(",")})`,
    ids
  );
  return new Map(employees.map((employee) => [employee.employee_id, employee.full_name]));
}

function pembuatNotaOf(row, cashierNames) {
  const name = cashierNames.get(row.cashier_employee_id) || row.legacy_cashier_name;
  return String(name || "").trim() || "Tidak Diketahui";
}

/** Jumlahkan nominal per kunci; hasil: [{ key, total_nota, total_omzet }]. */
function groupByKey(rows, keyOf) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key) || { key, total_nota: 0, total_omzet: 0 };
    group.total_nota += 1;
    group.total_omzet += row.nominal_bayar;
    groups.set(key, group);
  }
  return [...groups.values()];
}

function summarizeNotaRows(rows) {
  const totalOmzet = rows.reduce((sum, row) => sum + row.nominal_bayar, 0);
  return {
    kpi: {
      total_nota: rows.length,
      total_omzet: totalOmzet,
      jatah_70: totalOmzet * CLEANOX_SHARE,
      jatah_30: totalOmzet * WASCHEN_SHARE_RATE,
      avg_per_nota: rows.length ? totalOmzet / rows.length : 0,
    },
    per_outlet: groupByKey(rows, (row) => row.outlet)
      .map(({ key, total_nota, total_omzet }) => ({ outlet: key, total_nota, total_omzet }))
      .sort((a, b) => b.total_omzet - a.total_omzet),
    per_pembuat: groupByKey(rows, (row) => row.pembuat_nota)
      .map(({ key, total_nota, total_omzet }) => ({
        pembuat_nota: key,
        total_nota,
        total_omzet,
        jatah_waschen: total_omzet * WASCHEN_SHARE_RATE,
      }))
      .sort((a, b) => b.total_nota - a.total_nota || b.total_omzet - a.total_omzet),
    trend: groupByKey(rows, (row) => String(row.waktu_pembayaran).slice(0, 10))
      .map(({ key, total_omzet }) => ({ day: String(parseInt(key.split("-")[2])), date: key, total: total_omzet }))
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

export const getCleanoxByWaschen = async (req, res) => {
  try {
    let outlet = req.query.outlet;
    if (!outlet) { outlet = ["all"]; }
    else if (typeof outlet === "string") { outlet = [outlet]; }

    const { filterType, month, year, startDate, endDate, asOfDate: rawAsOfDate, page = "1", pageSize = "50" } = req.query;

    const pg   = Math.max(1, parseInt(page)     || 1);
    const size = Math.min(10000, Math.max(1, parseInt(pageSize) || 50));
    const offset = (pg - 1) * size;

    const { dateStart, dateEnd, asOfDate } = buildDateRange(filterType, month, year, startDate, endDate, rawAsOfDate);

    const notaRows = await fetchCleanoxNotaRows(dateStart, dateEnd);
    const cashierNames = await loadCashierNames(notaRows);

    const allOutlets = outlet.includes("all");
    const wantedOutlets = outlet.map((name) => String(name).toLowerCase());
    const rows = notaRows
      .map((row) => ({
        ...row,
        nominal_bayar: Number(row.nominal_bayar) || 0,
        outlet: outletDisplayName(row.outlet_id, row.outlet_name),
        pembuat_nota: pembuatNotaOf(row, cashierNames),
      }))
      .filter((row) => allOutlets || wantedOutlets.includes(row.outlet.toLowerCase()));

    const { kpi, per_outlet, per_pembuat, trend } = summarizeNotaRows(rows);
    const detail = [...rows]
      .sort((a, b) => a.outlet.localeCompare(b.outlet) || String(a.waktu_pembayaran).localeCompare(String(b.waktu_pembayaran)) || a.no_nota.localeCompare(b.no_nota))
      .slice(offset, offset + size)
      .map(({ outlet: outletName, no_nota, customer_nama, pembuat_nota, tgl_terima, tgl_selesai, waktu_pembayaran, nominal_bayar, daftar_item }) => ({
        outlet: outletName,
        no_nota,
        customer_nama,
        pembuat_nota,
        tgl_terima,
        tgl_selesai,
        waktu_pembayaran,
        nominal_bayar,
        daftar_item,
      }));

    res.json({
      kpi,
      per_outlet,
      per_pembuat,
      trend,
      detail,
      pagination: {
        page: pg,
        pageSize: size,
        total: rows.length,
        totalPages: Math.ceil(rows.length / size),
      },
      meta: { dateStart, dateEnd, asOfDate },
    });
  } catch (err) {
    console.error("[cleanoxByWaschenController.getCleanoxByWaschen]", err);
    res.status(500).json({ message: err.message });
  }
};
