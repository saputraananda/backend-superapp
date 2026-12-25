import { safeMyWaschenQuery, safeQuery, myWaschenPool } from "../../../db/pool.js";
import { buildProduksiPhotoUrl } from "../HRIS/hrisAssetHelpers.js";
import { attachQueueNo } from "../utils/queueNo.js";
import { NON_REVENUE_SQL } from "../utils/revenue.js";
import { insertDepositMutation, walletFromMethod } from "../utils/wallet.js";
import { getMemberNotaInfo } from "../utils/memberNota.js";
import { loadItemPhotos } from "../utils/itemPhotos.js";
import { fetchSmartlinkWorkLog, groupSmartlinkWork, isSmartlinkTransaction, smartlinkEmployeeIds } from "../utils/smartlinkWorkLog.js";
import { posFileUrl, uploadDeleteRequestAttachment, uploadRefundApprovalProof } from "../utils/waschenPosUpload.js";

function resolvePaymentStatus(paidAmount, grandTotal) {
  const paid = Number(paidAmount) || 0;
  const total = Number(grandTotal) || 0;
  if (paid <= 0) return "Outstanding";
  if (paid + 0.009 < total) return "DP";
  return "Lunas";
}

function num(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

/** Validasi employee Waschen (company 5 + ada di mst_role). */
async function assertWaschenEmployee(employeeId) {
  const id = Number(employeeId);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error("employee_id wajib diisi (dari mst_employee)");
    err.status = 400;
    throw err;
  }

  const [empRows] = await safeQuery(
    `SELECT e.employee_id, e.full_name, e.employee_code
     FROM mst_employee e
     WHERE e.employee_id = ? AND e.company_id = 5 AND e.is_deleted = 0 AND e.exit_date IS NULL
     LIMIT 1`,
    [id]
  );
  if (!empRows.length) {
    const err = new Error("Karyawan tidak ditemukan di mst_employee Waschen");
    err.status = 404;
    throw err;
  }

  const [roleRows] = await safeMyWaschenQuery(
    "SELECT employee_id, role, outlet_id FROM mst_role WHERE employee_id = ? LIMIT 1",
    [id]
  );
  if (!roleRows.length) {
    const err = new Error("Karyawan belum terdaftar di posisi My Waschen");
    err.status = 403;
    throw err;
  }

  return { ...empRows[0], role: roleRows[0].role, outlet_id: roleRows[0].outlet_id };
}

/** Karyawan yang sedang login di Alsa (session.employeeId dari mst_employee) — approver refund / hapus nota. */
async function sessionEmployee(req) {
  const id = Number(req.session?.employeeId);
  if (!Number.isFinite(id) || id <= 0) {
    const err = new Error("Akun login tidak terhubung ke data karyawan");
    err.status = 401;
    throw err;
  }
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name, employee_code
     FROM mst_employee
     WHERE employee_id = ? AND is_deleted = 0 AND exit_date IS NULL
     LIMIT 1`,
    [id]
  );
  if (!rows.length) {
    const err = new Error("Karyawan login tidak aktif");
    err.status = 403;
    throw err;
  }
  return rows[0];
}

function mapTransactionRow(row) {
  return {
    id: row.id,
    orderNo: row.order_no,
    barcode: row.barcode || row.order_no,
    customerId: row.customer_id,
    customerName: row.customer_name,
    customerPhone: row.customer_phone,
    customerCode: row.customer_code,
    customerAddress: row.customer_address || null,
    depositBalance: num(row.deposit_balance),
    outletId: row.outlet_id,
    outletCode: row.outlet_code,
    outletName: row.outlet_name,
    branch: row.outlet_full_name || row.outlet_name,
    cashierEmployeeId: row.cashier_employee_id,
    cashierName: row.cashier_name,
    settledByEmployeeId: row.settled_by_employee_id || null,
    settledByName: row.settled_by_name || null,
    settledAt: row.settled_at || null,
    orderCategory: row.order_category,
    grandTotal: num(row.grand_total),
    paidAmount: num(row.paid_amount),
    changeAmount: num(row.change_amount),
    discountAmount: num(row.discount_amount),
    // Rincian harga: subtotal item, biaya express, nama promo (discount_notes)
    subtotal: num(row.subtotal),
    speedSurcharge: num(row.speed_surcharge),
    promoName: row.discount_notes || null,
    // Phase 20: bagian discount_amount dari promo member otomatis (nama = bagian terakhir discount_notes)
    memberPromoId: row.member_promo_id != null ? Number(row.member_promo_id) : null,
    memberDiscountAmount: num(row.member_discount_amount),
    speedId: row.speed_id != null ? Number(row.speed_id) : null,
    // speed_id 2 = Express (mst_service_speed); speed_surcharge lama sering tersimpan 0
    isExpress:
      Number(row.speed_id) === 2 ||
      num(row.speed_surcharge) > 0 ||
      /express|kilat/i.test(String(row.speed_name || "")),
    paymentStatus: row.payment_status || "Outstanding",
    paymentMethod: row.payment_method,
    paymentProofUrl: row.payment_proof_url,
    paidAt: row.paid_at,
    workStatus: num(row.work_status, 10),
    isDelivery: Boolean(row.is_delivery),
    // Nota di outlet drop point (dari mst_outlet.is_drop_point; tr_transaction tidak menyimpan flag sendiri)
    isDropPoint: Number(row.outlet_is_drop_point) === 1,
    deliveryAddress: row.delivery_address || null,
    deliveryNotes: row.delivery_notes || null,
    orderDate: row.order_date,
    createdAt: row.created_at || row.order_date,
    estimatedFinishedAt: row.estimated_finished_at || null,
    actualFinishedAt: row.actual_finished_at || null,
    totalWeightKg: num(row.total_weight_kg),
    totalPcs: num(row.total_pcs),
    outletAddress: row.outlet_address || null,
    queueNo: num(row.queue_no) || null,
    speedName: row.speed_name,
    parfumeName: row.parfume_name,
    specialNotes: row.special_notes,
    isDeleteRequested: Boolean(row.is_delete_requested),
    deleteApprovalStatus: row.delete_approval_status,
    deleteRequestedAt: row.delete_requested_at,
    deleteReason: row.delete_reason,
    deleteAttachmentUrl: posFileUrl(row.delete_attachment_url),
    deleteRequestedByName: row.delete_requested_by_name || null,
    refundPendingCount: num(row.refund_pending_count),
    isCompliment: Number(row.is_compliment) === 1,
    itemCount: num(row.item_count),
  };
}

const PROGRESS_STAGE_LABELS = {
  frontliner: "Frontliner",
  washing: "Pencucian",
  ironing: "Penyetrikaan",
  packing: "Pengemasan",
  delivery: "Pengiriman",
  handover: "Serah Terima",
};

/** Tahap dikerjakan → badge status (bukan status tujuan berikutnya). */
const STAGE_WORK_STATUS = {
  frontliner: "Antrean",
  washing: "Pencucian",
  ironing: "Penyetrikaan",
  packing: "Pengemasan",
  delivery: "Sedang Diantar",
  handover: "Selesai",
};

function resolveStatusLogDisplay(log) {
  const tagged = String(log.notes || "").match(/^\[(\w+)\]/);
  const stage = tagged?.[1]?.toLowerCase() || null;
  // Prefer status aktual di log (mis. Sedang Diantar / Selesai) jika sudah diisi eksplisit
  const rawStatus = String(log.status || "").trim();
  if (
    rawStatus === "Sedang Diantar" ||
    rawStatus === "Siap Diantar" ||
    rawStatus === "Pengemasan" ||
    rawStatus === "Selesai"
  ) {
    if (stage === "delivery" && rawStatus === "Siap Diantar") {
      // legacy log delivery QC lama — tampilkan Sedang Diantar
      return {
        stage,
        display_status: "Sedang Diantar",
        stage_label: PROGRESS_STAGE_LABELS[stage] || stage,
      };
    }
    return {
      stage,
      display_status: rawStatus,
      stage_label: stage ? PROGRESS_STAGE_LABELS[stage] || stage : null,
    };
  }
  if (stage && STAGE_WORK_STATUS[stage]) {
    return {
      stage,
      display_status: STAGE_WORK_STATUS[stage],
      stage_label: PROGRESS_STAGE_LABELS[stage] || stage,
    };
  }
  return {
    stage: null,
    display_status: log.status,
    stage_label: null,
  };
}

async function fetchEmployeeNameMap(ids) {
  const unique = [...new Set((ids || []).map(Number).filter((id) => id > 0))];
  if (!unique.length) return {};
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${unique.map(() => "?").join(",")})`,
    unique
  );
  return Object.fromEntries(rows.map((r) => [r.employee_id, r.full_name]));
}

const TXN_SELECT = `
  SELECT t.*,
         c.name AS customer_name, c.phone AS customer_phone, c.customer_code,
         COALESCE(NULLIF(TRIM(c.full_address), ''), NULLIF(TRIM(c.address), '')) AS customer_address,
         COALESCE(c.deposit_balance, 0) AS deposit_balance,
         o.outlet_code, o.name AS outlet_name, o.full_name AS outlet_full_name,
         o.address AS outlet_address, o.is_drop_point AS outlet_is_drop_point,
         ss.name AS speed_name,
         pf.name AS parfume_name,
         (SELECT COUNT(*) FROM tr_transaction_detail td WHERE td.transaction_id = t.id) AS item_count,
         (SELECT COUNT(*) FROM tr_transaction_refund rf WHERE rf.transaction_id = t.id AND rf.status = 'Pending') AS refund_pending_count,
         -- Compliment: dibayar Potong Saldo Kompensasi/Partnership/KOL (tidak masuk revenue)
         (${NON_REVENUE_SQL("t.payment_method")} OR EXISTS (
            SELECT 1 FROM tr_payment_log pcm
            WHERE pcm.transaction_id = t.id AND pcm.log_type IN ('DP','Lunas','Pelunasan') AND pcm.amount > 0
              AND ${NON_REVENUE_SQL("pcm.payment_method")}
         )) AS is_compliment
  FROM tr_transaction t
  LEFT JOIN mst_customer c ON c.id = t.customer_id
  LEFT JOIN mst_outlet o ON o.id = t.outlet_id
  LEFT JOIN mst_service_speed ss ON ss.id = t.speed_id
  LEFT JOIN mst_parfume pf ON pf.id = t.parfume_id
`;

/** Band persentase per tab pengerjaan — sama dengan `matchesWorkStatusTab` di frontend History. */
const WORK_TAB_COUNT_KEYS = {
  Dibatalkan: "t.work_status <= 0",
  Antrean: "(t.work_status > 0 AND t.work_status <= 17.5)",
  Pencucian: "(t.work_status > 17.5 AND t.work_status <= 37.5)",
  Penyetrikaan: "(t.work_status > 37.5 AND t.work_status <= 62.5)",
  Pengemasan: "(t.work_status > 62.5 AND t.work_status <= 82.5)",
  "Siap Diambil": "(t.work_status > 82.5 AND t.work_status < 92.5)",
  "Sedang Diantar": "(t.work_status >= 92.5 AND t.work_status < 100)",
  Selesai: "t.work_status >= 100",
};
const WORK_TAB_BANDS = {
  ...WORK_TAB_COUNT_KEYS,
  Diterima: WORK_TAB_COUNT_KEYS.Antrean,
  "Proses Cuci": WORK_TAB_COUNT_KEYS.Pencucian,
  "Proses Setrika": WORK_TAB_COUNT_KEYS.Penyetrikaan,
  "Proses Packing": WORK_TAB_COUNT_KEYS.Pengemasan,
  "Siap Diambil / Diantar": WORK_TAB_COUNT_KEYS["Siap Diambil"],
  "Siap Diantar": WORK_TAB_COUNT_KEYS["Siap Diambil"],
  Delivery: WORK_TAB_COUNT_KEYS["Siap Diambil"],
};

/** GET /waschen/transactions */
export const getTransactions = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const outletId = req.query.outletId ? Number(req.query.outletId) : null;
    const paymentStatus = String(req.query.paymentStatus || "").trim();
    const dateFrom = String(req.query.dateFrom || "").trim();
    const dateTo = String(req.query.dateTo || "").trim();
    const date = String(req.query.date || "").trim();
    const workMin = req.query.workMin !== undefined && req.query.workMin !== "" ? Number(req.query.workMin) : null;
    const workMax = req.query.workMax !== undefined && req.query.workMax !== "" ? Number(req.query.workMax) : null;
    const includeDeleted = String(req.query.includeDeleted || "") === "1";
    const listType = String(req.query.listType || "active").trim(); // active | delete (refund → GET /refunds)
    // Filter & urutan tanggal: "created" = tanggal buat nota (default), "settled" = tanggal pelunasan
    const dateBy = String(req.query.dateBy || "").trim() === "settled" ? "settled" : "created";

    const where = [];
    const params = [];

    const isDeleteList = listType === "delete";
    if (isDeleteList) {
      // Pengajuan aktif/disetujui + riwayat yang ditolak (ditolak → is_delete_requested kembali 0, status 2)
      where.push("(t.is_delete_requested = 1 OR t.delete_approval_status = 2)");
    } else if (!includeDeleted) {
      where.push("t.is_delete_requested = 0");
    }

    // Pencarian:
    // - Nomor nota lengkap (mis. WVU240305113448569) → cari persis lewat indeks unik order_no (±10 ms).
    //   LIKE '%…%' memindai seluruh nota (±121 rb baris, ~1 detik × 2 query) dan paling lambat justru
    //   untuk nota yang hanya ada satu.
    // - Selain itu / nota tidak ketemu persis → LIKE di nota + nama / HP / kode pelanggan.
    // barcode selalu = order_no (dicek prod 2026-11-30), jadi tidak dicari terpisah.
    const searchNeedsCustomer = false; // pencarian sudah jadi daftar id, hitungan tidak perlu join customer
    if (search) {
      const compact = search.replace(/\s+/g, "");
      let exactNota = false;
      if (/^[A-Za-z]{2,}\d{6,}$/.test(compact)) {
        const [hit] = await safeMyWaschenQuery("SELECT id FROM tr_transaction WHERE order_no = ? LIMIT 1", [compact]);
        exactNota = hit.length > 0;
      }
      if (exactNota) {
        where.push("t.order_no = ?");
        params.push(compact);
      } else {
        // Cari id yang cocok dulu (customer ±8 rb baris, nomor nota lewat indeks order_no), lalu
        // filter nota per id. Join + LIKE ke 122 rb nota butuh ±0,8 dtk per query (×2 per halaman).
        const like = `%${search}%`;
        const [[custRows], [notaRows]] = await Promise.all([
          safeMyWaschenQuery(
            "SELECT id FROM mst_customer WHERE name LIKE ? OR phone LIKE ? OR customer_code LIKE ? LIMIT 5000",
            [like, like, like]
          ),
          // Huruf di nomor nota hanya awalan (WLSE…), jadi pencarian tanpa angka cukup cocokkan awalan (pakai indeks)
          safeMyWaschenQuery(
            "SELECT id FROM tr_transaction WHERE order_no LIKE ? LIMIT 5000",
            [/\d/.test(compact) ? `%${compact}%` : `${compact}%`]
          ),
        ]);
        const conds = [];
        if (custRows.length) {
          conds.push("t.customer_id IN (?)");
          params.push(custRows.map((r) => r.id));
        }
        if (notaRows.length) {
          conds.push("t.id IN (?)");
          params.push(notaRows.map((r) => r.id));
        }
        where.push(conds.length ? `(${conds.join(" OR ")})` : "0 = 1");
      }
    }
    if (outletId) {
      where.push("t.outlet_id = ?");
      params.push(outletId);
    }
    if (paymentStatus && paymentStatus !== "Semua") {
      if (paymentStatus === "Sisa Tagihan") {
        where.push("t.payment_status IN ('DP', 'Outstanding')");
      } else {
        where.push("t.payment_status = ?");
        params.push(paymentStatus);
      }
    }
    // Daftar pengajuan hapus difilter menurut waktu pengajuan, bukan tanggal nota
    // Tanggal pelunasan = settled_at (pelunasan DP/Outstanding), atau paid_at bila nota langsung Lunas
    const SETTLED_EXPR = "COALESCE(t.settled_at, CASE WHEN t.payment_status = 'Lunas' THEN t.paid_at END)";
    const bySettled = !isDeleteList && dateBy === "settled";
    const dateCol = isDeleteList ? "t.delete_requested_at" : bySettled ? SETTLED_EXPR : "t.order_date";
    const orderSql = bySettled
      ? `(${SETTLED_EXPR} IS NULL) ASC, ${SETTLED_EXPR} DESC, t.id DESC`
      : "t.order_date DESC, t.id DESC";
    if (date) {
      where.push(`${dateCol} >= ? AND ${dateCol} <= ?`);
      params.push(`${date} 00:00:00`, `${date} 23:59:59`);
    } else {
      if (dateFrom) {
        where.push(`${dateCol} >= ?`);
        params.push(`${dateFrom} 00:00:00`);
      }
      if (dateTo) {
        where.push(`${dateCol} <= ?`);
        params.push(`${dateTo} 23:59:59`);
      }
    }
    if (Number.isFinite(workMin)) {
      where.push("t.work_status >= ?");
      params.push(workMin);
    }
    if (Number.isFinite(workMax)) {
      where.push("t.work_status <= ?");
      params.push(workMax);
    }

    // Pagination server-side hanya aktif bila klien mengirim `page`; tanpa itu perilaku lama (maks 500).
    const paged = req.query.page !== undefined && req.query.page !== "";
    const pageSize = Math.min(Math.max(parseInt(req.query.pageSize, 10) || 50, 1), 200);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const workTab = String(req.query.workTab || "").trim();

    // Hitungan per tab pengerjaan dihitung sebelum filter tab diterapkan, agar badge tab tetap utuh.
    const baseWhereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const baseParams = [...params];
    const bandSql = WORK_TAB_BANDS[workTab];
    if (bandSql) where.push(bandSql);

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    let rows;
    let total = null;
    let tabCounts = null;
    if (paged) {
      // Kolom customer hanya dibutuhkan WHERE saat mencari; tanpa join hitungan ~4x lebih cepat.
      const countFrom = `FROM tr_transaction t${searchNeedsCustomer ? " LEFT JOIN mst_customer c ON c.id = t.customer_id" : ""}`;
      const bandSums = Object.entries(WORK_TAB_COUNT_KEYS)
        .map(([key, sql]) => `SUM(CASE WHEN ${sql} THEN 1 ELSE 0 END) AS \`${key}\``)
        .join(", ");
      // Satu query hitung: badge per tab + total (total = tab terpilih, atau Semua)
      const [[countsRow]] = await safeMyWaschenQuery(
        `SELECT COUNT(*) AS \`Semua\`, ${bandSums} ${countFrom} ${baseWhereSql}`,
        baseParams
      );
      tabCounts = Object.fromEntries(Object.entries(countsRow || {}).map(([k, v]) => [k, num(v)]));
      const bandKey = bandSql
        ? Object.keys(WORK_TAB_COUNT_KEYS).find((k) => WORK_TAB_COUNT_KEYS[k] === bandSql)
        : "Semua";
      total = num(tabCounts[bandKey]);
      // Ambil 50 id dulu (pakai indeks order_date), baru gabung kolom lengkap + subquery hanya untuk
      // baris halaman ini. Tanpa ini MySQL menghitung subquery seluruh nota (semua periode ±4 detik).
      [rows] = await safeMyWaschenQuery(
        `${TXN_SELECT}
         JOIN (
           SELECT t.id ${countFrom} ${whereSql}
           ORDER BY ${orderSql} LIMIT ? OFFSET ?
         ) pg ON pg.id = t.id
         ORDER BY ${orderSql}`,
        [...params, pageSize, (page - 1) * pageSize]
      );
    } else {
      [rows] = await safeMyWaschenQuery(
        `${TXN_SELECT} ${whereSql} ORDER BY ${isDeleteList ? "t.delete_requested_at DESC," : ""} ${orderSql} LIMIT 500`,
        params
      );
    }

    await attachQueueNo(safeMyWaschenQuery, rows);

    // Pengaju hapus nota: kolom delete_requested_by_employee_id; data lama (sebelum kolom ada)
    // memakai pengaju refund otomatis "Hapus Nota" bila nota itu sudah dibayar.
    if (isDeleteList && rows.length) {
      const missing = rows.filter((r) => !r.delete_requested_by_employee_id).map((r) => r.id);
      if (missing.length) {
        const [rf] = await safeMyWaschenQuery(
          `SELECT transaction_id, requested_by_employee_id FROM tr_transaction_refund
           WHERE source = 'Hapus Nota' AND requested_by_employee_id IS NOT NULL AND transaction_id IN (${missing.map(() => "?").join(",")})
           ORDER BY id ASC`,
          missing
        );
        const byTxn = new Map(rf.map((r) => [r.transaction_id, r.requested_by_employee_id]));
        rows.forEach((r) => {
          if (!r.delete_requested_by_employee_id && byTxn.has(r.id)) r.delete_requested_by_employee_id = byTxn.get(r.id);
        });
      }
    }

    // cashier / settler / pengaju hapus names from main DB (best-effort)
    const cashierIds = [
      ...new Set(
        rows
          .flatMap((r) => [r.cashier_employee_id, r.settled_by_employee_id, r.delete_requested_by_employee_id])
          .filter(Boolean)
      ),
    ];
    let cashierMap = {};
    if (cashierIds.length) {
      const [emps] = await safeQuery(
        `SELECT employee_id, full_name FROM mst_employee WHERE employee_id IN (${cashierIds.map(() => "?").join(",")})`,
        cashierIds
      );
      cashierMap = Object.fromEntries(emps.map((e) => [e.employee_id, e.full_name]));
    }

    const data = rows.map((r) =>
      mapTransactionRow({
        ...r,
        cashier_name: cashierMap[r.cashier_employee_id] || null,
        settled_by_name: cashierMap[r.settled_by_employee_id] || null,
        delete_requested_by_name: cashierMap[r.delete_requested_by_employee_id] || null,
      })
    );

    const meta = { count: data.length };
    if (paged) {
      Object.assign(meta, { total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), tabCounts });
    }
    res.json({ success: true, data, meta });
  } catch (err) {
    console.error("getTransactions error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * POST /waschen/transactions/export-detail { ids: number[] } — sheet "Detail" Download Excel.
 * Satu baris per item + petugas/waktu tahap terakhir per stage (QC ulang menimpa, sama dengan detail nota).
 */
export const getTransactionsExportDetail = async (req, res) => {
  try {
    const ids = [...new Set((req.body?.ids || []).map(Number).filter((n) => n > 0))];
    if (!ids.length) return res.json({ success: true, data: [] });
    if (ids.length > 1000) {
      return res.status(400).json({ success: false, message: "Maksimal 1000 nota per permintaan" });
    }
    const ph = ids.map(() => "?").join(",");
    const [[details], [progressRows]] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT td.id, td.transaction_id, td.service_name, s.code AS service_code, td.qty, td.unit, td.unit_price, td.subtotal,
                td.item_work_status, td.brand, td.color, td.condition_notes, td.has_finding, td.finding_note,
                COALESCE(ml.name, CASE WHEN td.laundry_method_id = 2 THEN 'Dry Clean' ELSE 'Wet Clean' END) AS laundry_method_name,
                COALESCE(po.full_name, po.name) AS production_outlet_name,
                td.production_assigned_at, td.production_assigned_by
         FROM tr_transaction_detail td
         LEFT JOIN mst_service s ON s.id = td.service_id
         LEFT JOIN mst_method_laundry ml ON ml.id = td.laundry_method_id
         LEFT JOIN mst_outlet po ON po.id = td.production_outlet_id
         WHERE td.transaction_id IN (${ph})
         ORDER BY td.transaction_id ASC, td.id ASC`,
        ids
      ),
      safeMyWaschenQuery(
        `SELECT id, transaction_detail_id, stage, employee_id, employee_name, status, qc_status, completed_at
         FROM tr_item_progress
         WHERE transaction_id IN (${ph})
         ORDER BY completed_at ASC, id ASC`,
        ids
      ),
    ]);

    const empMap = await fetchEmployeeNameMap([
      ...progressRows.filter((p) => !p.employee_name).map((p) => p.employee_id),
      ...details.map((d) => d.production_assigned_by),
    ]);
    const stagesByDetail = {};
    for (const p of progressRows) {
      const stages = (stagesByDetail[p.transaction_detail_id] ||= {});
      const prev = stages[p.stage];
      stages[p.stage] = {
        employee_name: p.employee_name || empMap[p.employee_id] || null,
        completed_at: p.completed_at,
        skipped: p.status === "skipped",
        qc_status: p.qc_status || null,
        count: (prev?.count || 0) + 1,
      };
    }

    const data = details.map((d) => ({
      id: d.id,
      transactionId: d.transaction_id,
      serviceName: d.service_name,
      serviceCode: d.service_code,
      laundryMethod: d.laundry_method_name,
      qty: num(d.qty),
      unit: d.unit,
      unitPrice: num(d.unit_price),
      subtotal: num(d.subtotal),
      itemWorkStatus: d.item_work_status,
      brand: d.brand,
      color: d.color,
      conditionNotes: d.condition_notes,
      findingNote: Number(d.has_finding) === 1 ? d.finding_note || "Ada temuan" : null,
      productionOutlet: d.production_outlet_name,
      // Distribusi Drop Point: kapan & oleh siapa item dibagi ke cabang produksi
      productionAssignedAt: d.production_outlet_name ? d.production_assigned_at : null,
      productionAssignedBy: d.production_outlet_name
        ? (d.production_assigned_by ? empMap[d.production_assigned_by] || `Karyawan #${d.production_assigned_by}` : "Tidak tercatat")
        : null,
      stages: stagesByDetail[d.id] || {},
    }));
    res.json({ success: true, data });
  } catch (err) {
    console.error("getTransactionsExportDetail error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/transactions/:id/member-info — blok member di cetak nota (null = bukan member) */
export const getTransactionMemberInfo = async (req, res) => {
  try {
    const data = await getMemberNotaInfo((sql, params) => safeMyWaschenQuery(sql, params), req.params.id);
    res.json({ success: true, data });
  } catch (err) {
    console.error("getTransactionMemberInfo error:", err);
    res.status(500).json({ success: false, message: "Gagal mengambil info member nota" });
  }
};

const parseJsonList = (raw) => {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
};

/**
 * Riwayat Distribusi Nota per item (tr_item_distribution, ditulis POS): pengirim, pembawa, penerima,
 * QC penerimaan, hold. Tabel belum ada (prod belum migrasi) → kosong.
 */
async function loadItemDistributions(transactionId) {
  const byDetail = {};
  try {
    const [rows] = await myWaschenPool.query(
      `SELECT ds.id, ds.transaction_detail_id, ds.status, ds.purpose,
              ds.from_outlet_id, COALESCE(fo.full_name, fo.name) AS from_outlet_name,
              ds.to_outlet_id, COALESCE(tto.full_name, tto.name) AS to_outlet_name,
              ds.item_status_at_send, ds.sent_at, ds.sent_by_name, ds.carried_by_name,
              ds.received_at, ds.received_by_name, ds.receive_mode, ds.kg_received, ds.bags_json,
              ds.qc_status, ds.qc_notes, ds.photos_json,
              ds.hold_status, ds.hold_resolved_at, ds.hold_resolved_by_name, ds.hold_note,
              ds.cancelled_at, ds.cancelled_by_name
       FROM tr_item_distribution ds
       LEFT JOIN mst_outlet fo ON fo.id = ds.from_outlet_id
       LEFT JOIN mst_outlet tto ON tto.id = ds.to_outlet_id
       WHERE ds.transaction_id = ?
       ORDER BY ds.transaction_detail_id ASC, ds.id ASC`,
      [transactionId]
    );
    for (const r of rows) {
      const bags = parseJsonList(r.bags_json);
      (byDetail[r.transaction_detail_id] ||= []).push({
        ...r,
        bags_json: undefined,
        photos_json: undefined,
        pcs_received: bags.reduce((sum, b) => sum + (Number(b.qty_pcs) || 0), 0) || null,
        photos: parseJsonList(r.photos_json).map(posFileUrl).filter(Boolean),
      });
    }
  } catch (err) {
    if (err?.code !== "ER_NO_SUCH_TABLE") throw err;
  }
  return byDetail;
}

/** GET /waschen/transactions/:id */
export const getTransactionById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery(
      `${TXN_SELECT} WHERE t.id = ? OR t.order_no = ? LIMIT 1`,
      [id, id]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Nota tidak ditemukan" });
    }
    await attachQueueNo(safeMyWaschenQuery, rows);
    const row = rows[0];

    const [[details], [logs], [statusLogs], [progressRows], [bagRows], [kgRows]] = await Promise.all([
      safeMyWaschenQuery(
        `SELECT td.*, s.code AS service_code,
                COALESCE(ml.name, CASE WHEN td.laundry_method_id = 2 THEN 'Dry Clean' ELSE 'Wet Clean' END) AS laundry_method_name,
                COALESCE(ml.code, CASE WHEN td.laundry_method_id = 2 THEN 'DC' ELSE 'WC' END) AS laundry_method_code,
                COALESCE(po.full_name, po.name) AS production_outlet_name, po.outlet_code AS production_outlet_code
         FROM tr_transaction_detail td
         LEFT JOIN mst_service s ON s.id = td.service_id
         LEFT JOIN mst_method_laundry ml ON ml.id = td.laundry_method_id
         LEFT JOIN mst_outlet po ON po.id = td.production_outlet_id
         WHERE td.transaction_id = ?
         ORDER BY td.id ASC`,
        [row.id]
      ),
      safeMyWaschenQuery(
        `SELECT * FROM tr_payment_log WHERE transaction_id = ? ORDER BY id ASC`,
        [row.id]
      ),
      safeMyWaschenQuery(
        `SELECT * FROM tr_transaction_status_log WHERE transaction_id = ? ORDER BY created_at ASC, id ASC LIMIT 100`,
        [row.id]
      ),
      safeMyWaschenQuery(
        `SELECT * FROM tr_item_progress WHERE transaction_id = ? ORDER BY completed_at ASC, id ASC`,
        [row.id]
      ),
      // Rincian plastik kiloan per tahap (frontliner, cuci, setrika)
      safeMyWaschenQuery(
        `SELECT b.transaction_detail_id, b.bag_no, b.qty_pcs, p.id AS progress_id, p.stage, p.employee_name, p.completed_at
         FROM tr_item_bag_detail b
         JOIN tr_item_progress p ON p.id = b.progress_id
         WHERE p.transaction_id = ?
         ORDER BY FIELD(p.stage, 'frontliner', 'washing', 'ironing'), p.id ASC, b.bag_no ASC`,
        [row.id]
      ),
      // Rincian jenis pakaian per plastik — versi terbaru per item saja
      // (Frontliner/Delivery bisa merinci lebih dulu, Tim Cuci boleh mengubah; keduanya tersimpan).
      safeMyWaschenQuery(
        `SELECT k.transaction_detail_id, k.bag_no, k.item_name, k.qty_pcs, p.stage AS kg_stage, p.employee_name AS kg_employee_name
         FROM tr_item_kg_detail k
         JOIN tr_transaction_detail d ON d.id = k.transaction_detail_id
         LEFT JOIN tr_item_progress p ON p.id = k.progress_id
         WHERE d.transaction_id = ?
           AND k.progress_id = (
             SELECT MAX(k2.progress_id) FROM tr_item_kg_detail k2
             WHERE k2.transaction_detail_id = k.transaction_detail_id
           )
         ORDER BY k.bag_no ASC, k.id ASC`,
        [row.id]
      ),
    ]);

    // Nota Smartlink: riwayat pengerjaan lama dari tr_smartlink_work_log
    const smartlinkRows = isSmartlinkTransaction(row)
      ? await fetchSmartlinkWorkLog((sql, params) => myWaschenPool.query(sql, params), row.id)
      : [];

    // Per item: tahap terakhir per stage (QC ulang menimpa tampilan), lalu rincian jenis per plastik
    const bagsByDetail = {};
    for (const b of bagRows) {
      const stages = (bagsByDetail[b.transaction_detail_id] ||= {});
      // Rows urut p.id ASC → progress terbaru per stage menggantikan yang lama
      if (stages[b.stage]?.progress_id !== b.progress_id) {
        stages[b.stage] = { progress_id: b.progress_id, stage: b.stage, stage_label: PROGRESS_STAGE_LABELS[b.stage] || b.stage, employee_name: b.employee_name, completed_at: b.completed_at, bags: [] };
      }
      stages[b.stage].bags.push({ bag_no: b.bag_no, qty_pcs: b.qty_pcs });
    }
    const kgByDetail = {};
    for (const k of kgRows) {
      (kgByDetail[k.transaction_detail_id] ||= []).push({
        bag_no: k.bag_no,
        item_name: k.item_name,
        qty_pcs: k.qty_pcs,
        source_stage: k.kg_stage,
        source_label: PROGRESS_STAGE_LABELS[k.kg_stage] || k.kg_stage || null,
        source_employee_name: k.kg_employee_name,
      });
    }

    const empMap = await fetchEmployeeNameMap([
      ...statusLogs.map((l) => l.employee_id),
      ...progressRows.map((p) => p.employee_id),
      ...progressRows.map((p) => p.hold_resolved_by),
      ...logs.map((l) => l.cashier_employee_id),
      ...smartlinkEmployeeIds(smartlinkRows),
      ...details.map((d) => d.production_assigned_by),
      row.cashier_employee_id,
      row.settled_by_employee_id,
    ]);

    const progressIds = progressRows.map((p) => p.id);
    const photoMap = {};
    if (progressIds.length) {
      const [photoRows] = await safeMyWaschenQuery(
        `SELECT id, progress_id, photo_path, photo_type
         FROM tr_item_progress_photo
         WHERE progress_id IN (${progressIds.map(() => "?").join(",")})
         ORDER BY id ASC`,
        progressIds,
      );
      for (const ph of photoRows) {
        if (!photoMap[ph.progress_id]) photoMap[ph.progress_id] = [];
        photoMap[ph.progress_id].push({
          id: ph.id,
          photo_type: ph.photo_type,
          photo_path: ph.photo_path,
          photo_url: buildProduksiPhotoUrl(req, ph.photo_path),
        });
      }
    }

    // Ceklis jenis pakaian kiloan oleh Tim Setrika / Tim Packing (per aksi QC)
    const kgCheckMap = {};
    if (progressIds.length) {
      try {
        const [checkRows] = await safeMyWaschenQuery(
          `SELECT progress_id, item_name, expected_qty, actual_qty, is_match
           FROM tr_item_kg_check
           WHERE progress_id IN (${progressIds.map(() => "?").join(",")})
           ORDER BY id ASC`,
          progressIds,
        );
        for (const c of checkRows) {
          (kgCheckMap[c.progress_id] ||= []).push({
            item_name: c.item_name,
            expected_qty: Number(c.expected_qty),
            actual_qty: Number(c.actual_qty),
            is_match: Number(c.is_match) === 1,
          });
        }
      } catch (err) {
        // Tabel belum dimigrasi (migrate_qc_kg_check.sql) → detail tetap tampil tanpa ceklis
        if (err?.code !== "ER_NO_SUCH_TABLE") throw err;
      }
    }

    const progressByDetail = {};
    for (const p of progressRows) {
      const detailId = p.transaction_detail_id;
      if (!progressByDetail[detailId]) progressByDetail[detailId] = [];
      progressByDetail[detailId].push({
        id: p.id,
        stage: p.stage,
        stage_label: PROGRESS_STAGE_LABELS[p.stage] || p.stage,
        employee_id: p.employee_id,
        employee_name: p.employee_name || empMap[p.employee_id] || null,
        role_used: p.role_used,
        qc_status: p.qc_status,
        qc_decision: p.qc_decision,
        notes: p.notes,
        status: p.status,
        completed_at: p.completed_at,
        hold_resolved_by_name: p.hold_resolved_by ? empMap[p.hold_resolved_by] || null : null,
        hold_resolution_note: p.hold_resolution_note,
        photos: photoMap[p.id] || [],
        kg_checks: kgCheckMap[p.id] || [],
      });
    }

    const enrichedLogs = statusLogs.map((l) => {
      const display = resolveStatusLogDisplay(l);
      return {
        ...l,
        employee_name: empMap[l.employee_id] || null,
        stage: display.stage,
        stage_label: display.stage_label,
        display_status: display.display_status,
      };
    });

    const smartlinkByDetail = groupSmartlinkWork(details, smartlinkRows, (eid) => empMap[eid] || null);
    const byTime = (a, b) => new Date(a.completed_at || 0) - new Date(b.completed_at || 0);
    const photosByDetail = await loadItemPhotos((sql, params) => myWaschenPool.query(sql, params), details);
    const distByDetail = await loadItemDistributions(row.id);
    const items = details.map((d) => ({
      ...d,
      photos: photosByDetail[d.id] || [],
      workers: [...(smartlinkByDetail[d.id] || []), ...(progressByDetail[d.id] || [])].sort(byTime),
      bag_history: Object.values(bagsByDetail[d.id] || {}),
      kg_items: kgByDetail[d.id] || [],
      // Distribusi Nota (POS): riwayat kirim → terima antar outlet
      distributions: distByDetail[d.id] || [],
      // Distribusi Drop Point: siapa yang membagi item ke outlet produksi lain
      production_assigned_by_name: d.production_assigned_by
        ? empMap[d.production_assigned_by] || `Karyawan #${d.production_assigned_by}`
        : null,
    }));

    let cashierName = null;
    let settledByName = null;
    if (row.cashier_employee_id) {
      cashierName = empMap[row.cashier_employee_id] || null;
    }
    if (row.settled_by_employee_id) {
      settledByName = empMap[row.settled_by_employee_id] || null;
    }

    const paymentLogs = logs.map((l) => ({
      ...l,
      cashier_name: empMap[l.cashier_employee_id] || null,
    }));

    // Pelunasan gabungan: nomor batch + nota lain yang ikut dibayar
    const batchIds = [...new Set(paymentLogs.map((l) => Number(l.payment_batch_id)).filter(Boolean))];
    if (batchIds.length) {
      // safeMyWaschenQuery → [rows, fields]; ambil rows-nya
      const [[batchRows], [batchItems]] = await Promise.all([
        safeMyWaschenQuery(
          `SELECT b.id, b.batch_no, b.payment_proof_url, b.customer_id, c.name AS customer_name
           FROM tr_payment_batch b
           LEFT JOIN mst_customer c ON c.id = b.customer_id
           WHERE b.id IN (?)`,
          [batchIds]
        ),
        safeMyWaschenQuery(
          `SELECT bi.batch_id, bi.transaction_id, bi.allocated_amount, t.order_no,
                  t.customer_id, c.name AS customer_name
           FROM tr_payment_batch_item bi
           JOIN tr_transaction t ON t.id = bi.transaction_id
           LEFT JOIN mst_customer c ON c.id = t.customer_id
           WHERE bi.batch_id IN (?)
           ORDER BY bi.id ASC`,
          [batchIds]
        ),
      ]);
      const batchMap = new Map((batchRows || []).map((b) => [Number(b.id), b]));
      for (const log of paymentLogs) {
        const b = batchMap.get(Number(log.payment_batch_id));
        if (!b) continue;
        const notas = (batchItems || []).filter((i) => Number(i.batch_id) === Number(b.id));
        log.batch_no = b.batch_no;
        log.batch_proof_url = b.payment_proof_url || null;
        log.batch_total = notas.reduce((sum, i) => sum + (Number(i.allocated_amount) || 0), 0);
        // Pembayar batch; joinan = ada nota milik pelanggan lain
        log.batch_payer_id = b.customer_id || null;
        log.batch_payer_name = b.customer_name || null;
        log.batch_paid_by_other = Boolean(b.customer_id) && Number(b.customer_id) !== Number(row.customer_id);
        log.batch_notas = notas.map((i) => ({
          transaction_id: i.transaction_id,
          order_no: i.order_no,
          allocated_amount: Number(i.allocated_amount) || 0,
          customer_id: i.customer_id,
          customer_name: i.customer_name || null,
          is_self: Number(i.transaction_id) === Number(row.id),
        }));
      }
    }

    const order = mapTransactionRow({
      ...row,
      cashier_name: cashierName,
      settled_by_name: settledByName,
    });
    // PIN nota digital pelanggan (4 digit) — hanya di detail, tidak di list
    order.accessCode = row.access_code ? String(row.access_code) : null;
    res.json({
      success: true,
      data: {
        order,
        items,
        paymentLogs,
        statusLogs: enrichedLogs,
        remaining: Math.max(0, order.grandTotal - order.paidAmount),
      },
    });
  } catch (err) {
    console.error("getTransactionById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * PATCH /waschen/transactions/:id/payment — pelunasan.
 * Nominal dikunci = sisa tagihan (Phase 13): tanpa kembalian / refund kelebihan bayar.
 */
export const updateTransactionPayment = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      paymentMethod,
      additionalAmount,
      notes,
      cashierEmployeeId,
      paymentProofUrl,
    } = req.body || {};

    const [orderRows] = await safeMyWaschenQuery(
      "SELECT * FROM tr_transaction WHERE id = ? OR order_no = ? LIMIT 1",
      [id, id]
    );
    if (!orderRows.length) {
      return res.status(404).json({ success: false, message: "Nota tidak ditemukan" });
    }

    const order = orderRows[0];
    const grandTotal = num(order.grand_total);
    const currentPaid = num(order.paid_amount);
    const remaining = Math.round(Math.max(0, grandTotal - currentPaid) * 100) / 100;
    if (remaining <= 0) {
      return res.status(400).json({ success: false, message: `Nota ${order.order_no} sudah lunas` });
    }
    if (additionalAmount !== undefined && additionalAmount !== null
      && Math.abs(num(additionalAmount) - remaining) > 0.009) {
      return res.status(400).json({
        success: false,
        message: `Nominal pelunasan harus sama dengan sisa tagihan Rp ${remaining.toLocaleString("id-ID")}`,
      });
    }

    const method = paymentMethod || order.payment_method || "Tunai";
    const settlerId = cashierEmployeeId || order.cashier_employee_id || null;

    await safeMyWaschenQuery(
      `INSERT INTO tr_payment_log
        (transaction_id, log_type, amount, payment_method, payment_proof_url, notes, cashier_employee_id)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        order.id,
        currentPaid <= 0 ? "Lunas" : "Pelunasan",
        remaining,
        method,
        paymentProofUrl || null,
        notes || `Pelunasan nota ${order.order_no}`,
        settlerId,
      ]
    );

    await safeMyWaschenQuery(
      `UPDATE tr_transaction SET
         payment_status = 'Lunas',
         payment_method = ?,
         paid_amount = ?,
         change_amount = 0,
         payment_proof_url = COALESCE(?, payment_proof_url),
         paid_at = NOW(),
         settled_by_employee_id = ?,
         settled_at = NOW(),
         updated_at = NOW()
       WHERE id = ?`,
      [method, grandTotal, paymentProofUrl || null, settlerId, order.id]
    );

    res.json({
      success: true,
      message: `Pembayaran nota ${order.order_no} diperbarui (Lunas)`,
      data: {
        transactionId: order.id,
        orderNo: order.order_no,
        paymentStatus: "Lunas",
        paymentMethod: method,
        paidAmount: grandTotal,
        changeAmount: 0,
        remaining: 0,
      },
    });
  } catch (err) {
    console.error("updateTransactionPayment error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** PATCH /waschen/transactions/:id/request-delete — wajib lampiran foto/PDF (field `attachment`) */
export const requestDeleteTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "").trim();
    if (!reason) {
      return res.status(400).json({ success: false, message: "Alasan pengajuan hapus wajib diisi" });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Lampiran foto/dokumen wajib disertakan untuk pengajuan hapus nota" });
    }

    const [rows] = await safeMyWaschenQuery(
      "SELECT id, order_no, is_delete_requested FROM tr_transaction WHERE id = ? OR order_no = ? LIMIT 1",
      [id, id]
    );
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Nota tidak ditemukan" });
    }
    if (rows[0].is_delete_requested) {
      return res.status(400).json({ success: false, message: "Nota sudah dalam pengajuan hapus" });
    }

    // Simpan di server POS (satu folder dengan lampiran dari kasir POS)
    const attachmentPath = await uploadDeleteRequestAttachment(req.file);

    await safeMyWaschenQuery(
      `UPDATE tr_transaction SET
         is_delete_requested = 1,
         delete_approval_status = 0,
         delete_requested_at = NOW(),
         delete_reason = ?,
         delete_attachment_url = ?,
         updated_at = NOW()
       WHERE id = ?`,
      [reason, attachmentPath, rows[0].id]
    );
    // Pengaju = karyawan login SuperApp (kolom baru; abaikan bila belum dimigrasi)
    const requesterId = Number(req.session?.employeeId) || null;
    if (requesterId) {
      await safeMyWaschenQuery(
        "UPDATE tr_transaction SET delete_requested_by_employee_id = ? WHERE id = ?",
        [requesterId, rows[0].id]
      ).catch((err) => { if (err?.code !== "ER_BAD_FIELD_ERROR") throw err; });
    }

    res.json({
      success: true,
      message: `Pengajuan hapus nota ${rows[0].order_no} berhasil dikirim`,
      data: { transactionId: rows[0].id, orderNo: rows[0].order_no },
    });
  } catch (err) {
    console.error("requestDeleteTransaction error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Jejak keputusan pengajuan hapus ditempel ke delete_reason (tidak ada kolom khusus):
 *   [APPROVED|REJECTED by <NIK> — <nama> @ <ISO>] Catatan: <catatan opsional>
 * Format tag lama "[APPROVED by …]" tetap sama agar parser POS/SuperApp lama tetap jalan.
 */
function deleteDecisionTag(kind, employee, notes) {
  const clean = String(notes || "").replace(/\s+/g, " ").trim().slice(0, 300);
  return `[${kind} by ${employee.employee_code} — ${employee.full_name} @ ${new Date().toISOString()}]${clean ? ` Catatan: ${clean}` : ""}`;
}

async function loadDeleteRequestForDecision(conn, id) {
  const [rows] = await conn.query(
    "SELECT * FROM tr_transaction WHERE id = ? OR order_no = ? LIMIT 1 FOR UPDATE",
    [id, id]
  );
  if (!rows.length) {
    const err = new Error("Nota tidak ditemukan");
    err.status = 404;
    throw err;
  }
  const order = rows[0];
  if (!order.is_delete_requested) {
    const err = new Error(
      Number(order.delete_approval_status) === 2 ? "Pengajuan hapus sudah ditolak" : "Nota tidak dalam pengajuan hapus"
    );
    err.status = 400;
    throw err;
  }
  if (Number(order.delete_approval_status) === 1) {
    const err = new Error("Pengajuan hapus sudah disetujui");
    err.status = 400;
    throw err;
  }
  return order;
}

/** PATCH /waschen/transactions/:id/approve-delete { notes? } — approve by karyawan login */
export const approveDeleteTransaction = async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const employee = await sessionEmployee(req);
    const notes = String(req.body?.notes || "").trim();

    conn = await myWaschenPool.getConnection();
    await conn.beginTransaction();
    const order = await loadDeleteRequestForDecision(conn, id);

    await conn.query(
      `UPDATE tr_transaction SET
         delete_approval_status = 1,
         delete_reason = CONCAT(COALESCE(delete_reason, ''), '\n', ?),
         updated_at = NOW()
       WHERE id = ?`,
      [deleteDecisionTag("APPROVED", employee, notes), order.id]
    );

    await conn.query(
      `INSERT INTO tr_transaction_status_log (transaction_id, status, employee_id, notes)
       VALUES (?, 'Dibatalkan', ?, ?)`,
      [order.id, employee.employee_id, `Approve hapus nota oleh ${employee.full_name}${notes ? ` — ${notes.slice(0, 200)}` : ""}`]
    );
    await conn.commit();

    res.json({
      success: true,
      message: `Pengajuan hapus nota ${order.order_no} disetujui`,
      data: {
        transactionId: order.id,
        orderNo: order.order_no,
        approvedBy: {
          employeeId: employee.employee_id,
          employeeCode: employee.employee_code,
          fullName: employee.full_name,
        },
      },
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error("approveDeleteTransaction error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    if (conn) conn.release();
  }
};

/**
 * PATCH /waschen/transactions/:id/reject-delete { notes? }
 * Tolak pengajuan hapus: nota kembali aktif (is_delete_requested = 0 → ikut revenue lagi),
 * delete_approval_status = 2 sebagai jejak "Ditolak" (kasir boleh mengajukan ulang).
 * Refund otomatis "Hapus Nota" yang masih Pending ikut ditolak.
 */
export const rejectDeleteTransaction = async (req, res) => {
  let conn;
  try {
    const { id } = req.params;
    const employee = await sessionEmployee(req);
    const notes = String(req.body?.notes || "").trim();

    conn = await myWaschenPool.getConnection();
    await conn.beginTransaction();
    const order = await loadDeleteRequestForDecision(conn, id);

    await conn.query(
      `UPDATE tr_transaction SET
         is_delete_requested = 0,
         delete_approval_status = 2,
         delete_reason = CONCAT(COALESCE(delete_reason, ''), '\n', ?),
         updated_at = NOW()
       WHERE id = ?`,
      [deleteDecisionTag("REJECTED", employee, notes), order.id]
    );
    const [refundRes] = await conn.query(
      `UPDATE tr_transaction_refund SET
         status = 'Rejected',
         reviewed_by_employee_id = ?,
         reviewed_at = NOW(),
         decline_notes = ?
       WHERE transaction_id = ? AND source = 'Hapus Nota' AND status = 'Pending'`,
      [employee.employee_id, `Pengajuan hapus nota ditolak${notes ? ` — ${notes}` : ""}`.slice(0, 500), order.id]
    );
    await conn.commit();

    res.json({
      success: true,
      message: `Pengajuan hapus nota ${order.order_no} ditolak — nota kembali aktif`,
      data: { transactionId: order.id, orderNo: order.order_no, refundsRejected: refundRes.affectedRows || 0 },
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error("rejectDeleteTransaction error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    if (conn) conn.release();
  }
};

/**
 * GET /waschen/transactions/refunds?status=&search=
 * Pengajuan refund per nota dari POS (tr_transaction_refund, Phase 13).
 */
export const getRefundRequests = async (req, res) => {
  try {
    const status = String(req.query.status || "").trim();
    const search = String(req.query.search || "").trim();
    const where = [];
    const params = [];
    if (["Pending", "Approved", "Rejected"].includes(status)) {
      where.push("rf.status = ?");
      params.push(status);
    }
    if (search) {
      where.push("(t.order_no LIKE ? OR c.name LIKE ? OR c.phone LIKE ? OR rf.reason LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows] = await safeMyWaschenQuery(
      `SELECT rf.*,
              t.order_no, t.outlet_id, t.grand_total, t.paid_amount, t.payment_method, t.payment_status,
              t.customer_id, t.is_delete_requested, t.delete_approval_status,
              c.name AS customer_name, c.phone AS customer_phone,
              COALESCE(c.deposit_balance, 0) AS deposit_balance,
              o.name AS outlet_name, o.full_name AS outlet_full_name
       FROM tr_transaction_refund rf
       JOIN tr_transaction t ON t.id = rf.transaction_id
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       LEFT JOIN mst_outlet o ON o.id = t.outlet_id
       ${whereSql}
       ORDER BY (rf.status = 'Pending') DESC, rf.requested_at DESC, rf.id DESC
       LIMIT 500`,
      params
    );

    const names = await fetchEmployeeNameMap(
      rows.flatMap((r) => [r.requested_by_employee_id, r.reviewed_by_employee_id])
    );

    const data = rows.map((r) => ({
      id: r.id,
      transactionId: r.transaction_id,
      orderNo: r.order_no,
      refundType: r.refund_type,
      source: r.source,
      amount: num(r.amount),
      reason: r.reason,
      paymentProofUrl: posFileUrl(r.payment_proof_url),
      attachmentUrl: posFileUrl(r.attachment_url),
      status: r.status,
      requestedAt: r.requested_at,
      requestedByName: names[r.requested_by_employee_id] || null,
      reviewedAt: r.reviewed_at,
      reviewedByName: names[r.reviewed_by_employee_id] || null,
      approvePath: posFileUrl(r.approve_path),
      approveNotes: r.approve_notes,
      declineNotes: r.decline_notes,
      grandTotal: num(r.grand_total),
      paidAmount: num(r.paid_amount),
      paymentMethod: r.payment_method,
      paymentStatus: r.payment_status,
      isDeleteRequested: Boolean(r.is_delete_requested),
      customerId: r.customer_id,
      customerName: r.customer_name,
      customerPhone: r.customer_phone,
      depositBalance: num(r.deposit_balance),
      outletId: r.outlet_id,
      outletName: r.outlet_full_name || r.outlet_name,
    }));

    res.json({ success: true, data, meta: { count: data.length } });
  } catch (err) {
    console.error("getRefundRequests error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

async function loadPendingRefund(conn, refundId) {
  const [rows] = await conn.query(
    `SELECT rf.*, t.order_no, t.customer_id, t.outlet_id, t.payment_status, t.payment_method AS order_payment_method
     FROM tr_transaction_refund rf
     JOIN tr_transaction t ON t.id = rf.transaction_id
     WHERE rf.id = ?
     LIMIT 1
     FOR UPDATE`,
    [refundId]
  );
  if (!rows.length) {
    const err = new Error("Pengajuan refund tidak ditemukan");
    err.status = 404;
    throw err;
  }
  if (rows[0].status !== "Pending") {
    const err = new Error(`Pengajuan refund sudah ${rows[0].status === "Approved" ? "disetujui" : "ditolak"}`);
    err.status = 400;
    throw err;
  }
  return rows[0];
}

/**
 * PATCH /waschen/transactions/refunds/:refundId/approve  (multipart: notes?, attachment?)
 * Deposit → saldo member pelanggan bertambah (tr_customer_deposit type 'Refund').
 * Refund / Tips → status saja; uang refund diserahkan manual oleh admin.
 * Bukti pembayaran (attachment → approve_path) WAJIB untuk jenis Refund, opsional untuk Deposit / Tips.
 * Catatan → approve_notes.
 */
export const approveRefundRequest = async (req, res) => {
  let conn;
  try {
    const employee = await sessionEmployee(req);
    const notes = String(req.body?.notes || "").trim().slice(0, 500) || null;

    conn = await myWaschenPool.getConnection();
    await conn.beginTransaction();
    const refund = await loadPendingRefund(conn, req.params.refundId);
    const amount = num(refund.amount);

    if (refund.refund_type === "Refund" && !req.file) {
      const err = new Error("Bukti pembayaran refund wajib dilampirkan saat Approve");
      err.status = 400;
      throw err;
    }
    const approvePath = req.file ? await uploadRefundApprovalProof(req.file) : null;

    let depositMutationId = null;
    let balanceAfter = null;
    if (refund.refund_type === "Deposit") {
      const [custRows] = await conn.query(
        "SELECT id, deposit_balance FROM mst_customer WHERE id = ? LIMIT 1 FOR UPDATE",
        [refund.customer_id]
      );
      if (!custRows.length) {
        const err = new Error("Pelanggan nota ini tidak ditemukan");
        err.status = 404;
        throw err;
      }
      const balanceBefore = num(custRows[0].deposit_balance);
      balanceAfter = balanceBefore + amount;
      await conn.query(
        "UPDATE mst_customer SET deposit_balance = ?, updated_at = NOW() WHERE id = ?",
        [balanceAfter, refund.customer_id]
      );
      // Bayar pakai Potong Saldo X → kembali ke saldo X; bayar uang → masuk Saldo Deposit
      const mut = await insertDepositMutation(conn, {
        customer_id: refund.customer_id,
        order_id: refund.transaction_id,
        outlet_id: refund.outlet_id || null,
        cashier_employee_id: employee.employee_id,
        type: "Refund",
        amount,
        balance_before: balanceBefore,
        balance_after: balanceAfter,
        payment_method: "Refund Nota",
        notes: `Refund nota ${refund.order_no} jadi deposit (disetujui ${employee.full_name})`,
      }, walletFromMethod(refund.order_payment_method) || "Deposit");
      depositMutationId = mut.insertId;
    }

    await conn.query(
      `UPDATE tr_transaction_refund SET
         status = 'Approved',
         reviewed_by_employee_id = ?,
         reviewed_at = NOW(),
         approve_path = ?,
         approve_notes = ?,
         deposit_mutation_id = ?
       WHERE id = ?`,
      [employee.employee_id, approvePath, notes, depositMutationId, refund.id]
    );
    // Tidak menulis tr_transaction_status_log: log itu tampil di tracking pelanggan
    // sebagai tahap cucian. Jejak approve ada di reviewed_by/reviewed_at tabel refund.

    await conn.commit();

    res.json({
      success: true,
      message: `${refund.refund_type} nota ${refund.order_no} Rp ${amount.toLocaleString("id-ID")} disetujui`
        + (refund.refund_type === "Deposit" ? " — saldo member bertambah" : ""),
      data: {
        refundId: refund.id,
        transactionId: refund.transaction_id,
        orderNo: refund.order_no,
        refundType: refund.refund_type,
        amount,
        balanceAfter,
        approvedBy: {
          employeeId: employee.employee_id,
          employeeCode: employee.employee_code,
          fullName: employee.full_name,
        },
      },
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error("approveRefundRequest error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    if (conn) conn.release();
  }
};

/** PATCH /waschen/transactions/refunds/:refundId/reject  { notes } → decline_notes (wajib) */
export const rejectRefundRequest = async (req, res) => {
  let conn;
  try {
    const employee = await sessionEmployee(req);
    const notes = String(req.body?.notes || "").trim().slice(0, 500);
    if (!notes) {
      return res.status(400).json({ success: false, message: "Alasan penolakan wajib diisi" });
    }

    conn = await myWaschenPool.getConnection();
    await conn.beginTransaction();
    const refund = await loadPendingRefund(conn, req.params.refundId);

    await conn.query(
      `UPDATE tr_transaction_refund SET
         status = 'Rejected',
         reviewed_by_employee_id = ?,
         reviewed_at = NOW(),
         decline_notes = ?
       WHERE id = ?`,
      [employee.employee_id, notes, refund.id]
    );
    await conn.commit();

    res.json({
      success: true,
      message: `Pengajuan ${refund.refund_type} nota ${refund.order_no} ditolak`,
      data: { refundId: refund.id, orderNo: refund.order_no },
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    console.error("rejectRefundRequest error:", err);
    res.status(err.status || 500).json({ success: false, message: err.message });
  } finally {
    if (conn) conn.release();
  }
};

/**
 * PATCH /waschen/transactions/:id/fulfillment
 * Ubah Ambil di Outlet ↔ Delivery (full nota / per item).
 * Body: { isDelivery, itemIds?, deliveryAddress?, deliveryNotes?, employeeId?, notes? }
 */
export const updateFulfillment = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      isDelivery,
      itemIds,
      deliveryAddress,
      deliveryNotes,
      employeeId,
      notes,
    } = req.body || {};

    if (typeof isDelivery !== "boolean" && isDelivery !== 0 && isDelivery !== 1) {
      return res.status(400).json({
        success: false,
        message: "isDelivery wajib diisi (true/false)",
      });
    }

    const toDelivery = isDelivery === true || isDelivery === 1;
    const fulfillmentType = toDelivery ? "Delivery_Kurir" : "Ambil_Di_Outlet";

    let employee = null;
    if (employeeId != null && employeeId !== "") {
      employee = await assertWaschenEmployee(employeeId);
    }

    const [orderRows] = await safeMyWaschenQuery(
      `SELECT t.*,
              COALESCE(
                NULLIF(TRIM(t.delivery_address), ''),
                NULLIF(TRIM(c.address), ''),
                '-'
              ) AS customer_address_fallback
       FROM tr_transaction t
       LEFT JOIN mst_customer c ON c.id = t.customer_id
       WHERE t.id = ? OR t.order_no = ?
       LIMIT 1`,
      [id, id]
    );
    if (!orderRows.length) {
      return res.status(404).json({ success: false, message: "Nota tidak ditemukan" });
    }
    const order = orderRows[0];

    const [allItems] = await safeMyWaschenQuery(
      `SELECT id, item_work_status, fulfillment_type
       FROM tr_transaction_detail
       WHERE transaction_id = ?
         AND COALESCE(item_work_status, '') != 'Dibatalkan'`,
      [order.id]
    );
    if (!allItems.length) {
      return res.status(422).json({ success: false, message: "Nota tidak punya item aktif" });
    }

    const selectedIds =
      Array.isArray(itemIds) && itemIds.length > 0
        ? itemIds.map((x) => Number(x)).filter((x) => Number.isFinite(x) && x > 0)
        : allItems.map((it) => it.id);

    const targetItems = allItems.filter((it) => selectedIds.includes(it.id));
    if (!targetItems.length) {
      return res.status(422).json({ success: false, message: "Item yang dipilih tidak valid" });
    }

    const targetIdList = targetItems.map((it) => it.id);
    const placeholders = targetIdList.map(() => "?").join(",");

    if (toDelivery) {
      await safeMyWaschenQuery(
        `UPDATE tr_transaction_detail
         SET fulfillment_type = ?,
             item_work_status = CASE
               WHEN item_work_status = 'Siap Diambil' THEN 'Siap Diantar'
               ELSE item_work_status
             END
         WHERE transaction_id = ?
           AND id IN (${placeholders})`,
        [fulfillmentType, order.id, ...targetIdList]
      );
    } else {
      await safeMyWaschenQuery(
        `UPDATE tr_transaction_detail
         SET fulfillment_type = ?,
             item_work_status = CASE
               WHEN item_work_status = 'Siap Diantar' THEN 'Siap Diambil'
               ELSE item_work_status
             END
         WHERE transaction_id = ?
           AND id IN (${placeholders})`,
        [fulfillmentType, order.id, ...targetIdList]
      );
    }

    const [afterItems] = await safeMyWaschenQuery(
      `SELECT id, fulfillment_type, item_work_status
       FROM tr_transaction_detail
       WHERE transaction_id = ?
         AND COALESCE(item_work_status, '') != 'Dibatalkan'`,
      [order.id]
    );
    const hasDeliveryItem = afterItems.some((it) => it.fulfillment_type === "Delivery_Kurir");
    const headerIsDelivery = hasDeliveryItem ? 1 : 0;

    let nextAddress = order.delivery_address;
    let nextNotes = order.delivery_notes;
    if (headerIsDelivery) {
      const addr = String(deliveryAddress || "").trim();
      nextAddress = addr || order.delivery_address || order.customer_address_fallback || null;
      if (deliveryNotes !== undefined) nextNotes = String(deliveryNotes || "").trim() || null;
    } else if (!hasDeliveryItem) {
      if (deliveryAddress === "" || deliveryAddress === null) nextAddress = null;
      if (deliveryNotes === "" || deliveryNotes === null) nextNotes = null;
    }

    await safeMyWaschenQuery(
      `UPDATE tr_transaction
       SET is_delivery = ?,
           delivery_address = ?,
           delivery_notes = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [headerIsDelivery, nextAddress, nextNotes, order.id]
    );

    const [avgRows] = await safeMyWaschenQuery(
      `SELECT AVG(COALESCE(ws.percentage, 10)) AS avg_pct
       FROM tr_transaction_detail td
       LEFT JOIN mst_work_status ws ON ws.name = td.item_work_status OR ws.label = td.item_work_status
       WHERE td.transaction_id = ? AND td.is_production = 1`,
      [order.id]
    );
    const avgPct = Math.round(num(avgRows[0]?.avg_pct, 10) * 100) / 100;
    await safeMyWaschenQuery("UPDATE tr_transaction SET work_status = ?, updated_at = NOW() WHERE id = ?", [
      avgPct,
      order.id,
    ]);

    const scopeLabel =
      selectedIds.length === allItems.length ? "seluruh item" : `${targetItems.length} item`;
    const logNote =
      notes ||
      (toDelivery
        ? `Pengambilan diubah ke Delivery (${scopeLabel})`
        : `Pengambilan diubah ke Ambil di Outlet (${scopeLabel})`);

    await safeMyWaschenQuery(
      `INSERT INTO tr_transaction_status_log (transaction_id, status, employee_id, notes)
       VALUES (?, ?, ?, ?)`,
      [
        order.id,
        toDelivery ? "Siap Diantar" : "Siap Diambil",
        employee?.employee_id || null,
        logNote,
      ]
    );

    return res.json({
      success: true,
      message: toDelivery
        ? `Nota ${order.order_no} berhasil diubah ke Delivery (${scopeLabel})`
        : `Nota ${order.order_no} berhasil diubah ke Ambil di Outlet (${scopeLabel})`,
      data: {
        orderId: order.id,
        orderNo: order.order_no,
        isDelivery: headerIsDelivery,
        fulfillmentType,
        deliveryAddress: nextAddress,
        deliveryNotes: nextNotes,
        updatedItemIds: targetIdList,
        workStatus: avgPct,
        items: afterItems,
      },
    });
  } catch (err) {
    console.error("updateFulfillment error:", err);
    if (/Unknown column.*fulfillment_type/i.test(err.message || "")) {
      return res.status(500).json({
        success: false,
        message: "Kolom fulfillment_type belum ada di database. Jalankan migrasi schema terlebih dahulu.",
      });
    }
    return res.status(err.status || 500).json({
      success: false,
      message: err.message || "Gagal mengubah metode pengambilan",
    });
  }
};

/** PATCH /waschen/transactions/:id/items/:itemId/status — update status item */
export const updateItemWorkStatus = async (req, res) => {
  try {
    const { id, itemId } = req.params;
    const status = String(req.body?.status || "").trim();
    const employeeId = req.body?.employeeId ? Number(req.body.employeeId) : null;
    const notes = String(req.body?.notes || "").trim() || null;

    const allowed = [
      "Antrean",
      "Pencucian",
      "Penyetrikaan",
      "Pengemasan",
      "Siap Diambil",
      "Siap Diantar",
      "Sedang Diantar",
      "Selesai",
      "Dibatalkan",
    ];
    if (!allowed.includes(status)) {
      return res.status(400).json({ success: false, message: "Status item tidak valid" });
    }

    const [txRows] = await safeMyWaschenQuery(
      "SELECT id FROM tr_transaction WHERE id = ? OR order_no = ? LIMIT 1",
      [id, id]
    );
    if (!txRows.length) {
      return res.status(404).json({ success: false, message: "Nota tidak ditemukan" });
    }
    const txnId = txRows[0].id;

    const [itemRows] = await safeMyWaschenQuery(
      "SELECT id, is_production FROM tr_transaction_detail WHERE id = ? AND transaction_id = ? LIMIT 1",
      [itemId, txnId]
    );
    if (!itemRows.length) {
      return res.status(404).json({ success: false, message: "Item tidak ditemukan" });
    }
    if (Number(itemRows[0].is_production) === 0) {
      return res.status(422).json({ success: false, message: "Biaya tambahan tidak memiliki status pengerjaan" });
    }

    try {
      await safeMyWaschenQuery(
        `UPDATE tr_transaction_detail SET
           item_work_status = ?,
           item_completed_at = CASE WHEN ? IN ('Selesai', 'Siap Diambil', 'Siap Diantar', 'Sedang Diantar') THEN NOW() ELSE NULL END
         WHERE id = ?`,
        [status, status, itemId]
      );
    } catch (colErr) {
      if (colErr?.code === "ER_BAD_FIELD_ERROR" && String(colErr?.sqlMessage || "").includes("item_completed_at")) {
        await safeMyWaschenQuery(
          `UPDATE tr_transaction_detail SET item_work_status = ? WHERE id = ?`,
          [status, itemId]
        );
      } else {
        throw colErr;
      }
    }

    await safeMyWaschenQuery(
      `INSERT INTO tr_transaction_status_log (transaction_id, transaction_detail_id, status, employee_id, notes)
       VALUES (?, ?, ?, ?, ?)`,
      [txnId, itemId, status, employeeId, notes]
    );

    // recalculate average work_status from mst_work_status percentages
    const [avgRows] = await safeMyWaschenQuery(
      `SELECT AVG(COALESCE(ws.percentage, 10)) AS avg_pct
       FROM tr_transaction_detail td
       LEFT JOIN mst_work_status ws ON ws.name = td.item_work_status OR ws.label = td.item_work_status
       WHERE td.transaction_id = ? AND td.is_production = 1`,
      [txnId]
    );
    const avgPct = Math.round(num(avgRows[0]?.avg_pct, 10) * 100) / 100;
    await safeMyWaschenQuery("UPDATE tr_transaction SET work_status = ?, updated_at = NOW() WHERE id = ?", [
      avgPct,
      txnId,
    ]);

    // Semua item aktif Selesai → isi picked_up_at
    const [activeItems] = await safeMyWaschenQuery(
      `SELECT item_work_status FROM tr_transaction_detail
       WHERE transaction_id = ?
         AND COALESCE(item_work_status, '') != 'Dibatalkan'`,
      [txnId]
    );
    if (
      activeItems.length > 0 &&
      activeItems.every((it) => it.item_work_status === "Selesai")
    ) {
      await safeMyWaschenQuery(
        `UPDATE tr_transaction
         SET picked_up_at = COALESCE(picked_up_at, NOW())
         WHERE id = ?`,
        [txnId]
      );
    }

    res.json({
      success: true,
      message: "Status item diperbarui",
      data: { transactionId: txnId, itemId: Number(itemId), status, workStatus: avgPct },
    });
  } catch (err) {
    console.error("updateItemWorkStatus error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

/** GET /waschen/transactions/meta/summary — counts for tabs */
export const getTransactionSummary = async (_req, res) => {
  try {
    const [[active], [delPending], [delApproved], [refPending], [refReviewed]] = await Promise.all([
      safeMyWaschenQuery("SELECT COUNT(*) AS c FROM tr_transaction WHERE is_delete_requested = 0"),
      safeMyWaschenQuery(
        "SELECT COUNT(*) AS c FROM tr_transaction WHERE is_delete_requested = 1 AND (delete_approval_status = 0 OR delete_approval_status IS NULL)"
      ),
      safeMyWaschenQuery(
        "SELECT COUNT(*) AS c FROM tr_transaction WHERE is_delete_requested = 1 AND delete_approval_status = 1"
      ),
      safeMyWaschenQuery("SELECT COUNT(*) AS c FROM tr_transaction_refund WHERE status = 'Pending'"),
      safeMyWaschenQuery("SELECT COUNT(*) AS c FROM tr_transaction_refund WHERE status <> 'Pending'"),
    ]);
    // Request Hapus Pelunasan menunggu (tabel bisa belum ada bila migrasi belum dijalankan)
    const voidPending = await safeMyWaschenQuery("SELECT COUNT(*) AS c FROM tr_payment_void_request WHERE status = 'Pending'")
      .then(([r]) => num(r[0]?.c))
      .catch(() => 0);

    res.json({
      success: true,
      data: {
        activeCount: num(active[0]?.c),
        deletePending: num(delPending[0]?.c),
        deleteApproved: num(delApproved[0]?.c),
        deleteTotal: num(delPending[0]?.c) + num(delApproved[0]?.c),
        refundPending: num(refPending[0]?.c),
        refundReviewed: num(refReviewed[0]?.c),
        refundTotal: num(refPending[0]?.c) + num(refReviewed[0]?.c),
        voidPending,
      },
    });
  } catch (err) {
    console.error("getTransactionSummary error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
