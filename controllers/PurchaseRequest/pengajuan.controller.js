// ════════════════════════════════════════════════════════════════════════════
// PURCHASE REQUEST (Pengajuan Barang & Reimburse)
//
// Status code:
//   1 = Telah Diajukan
//   2 = Disetujui Supervisor
//   3 = Disetujui Direktur (default mengetahui BOD)
//   4 = Disetujui GA / PR Ready
//   5 = Disetujui SPV Finance / Menunggu Pembayaran
//   6 = Terbayar (Paid) — staff finance upload bukti bayar
//   7 = Selesai — karyawan upload invoice
//   9 = Ditolak
//
// Flow approval PENGAJUAN:
//   - Staff create          -> status = 1
//   - Supervisor approve    -> status = 2
//   - Direktur approve      -> status = 3 (default auto)
//   - GA approve            -> status = 4
//   - SPV Finance approve   -> status = 5 (Menunggu Pembayaran)
//   - Staff Finance bayar   -> status = 6 (Paid/Terbayar)
//   - Karyawan upload inv   -> status = 7 (Selesai)
//   - Reject (any auth)     -> status = 9
//
// Flow approval GA RUTIN (GA memilih "Rutin" saat create):
//   - GA create langsung    -> status = 4 (skip SPV dept & GA review)
//   - SPV Finance approve   -> status = 5
//   - ...sama seperti biasa
//
// Flow approval GA TIDAK RUTIN:
//   - GA create langsung    -> status = 1 (tapi GA fields sudah diisi)
//   - SPV Dept approve      -> status = 4 (langsung PR Ready, skip GA review & BOD)
//   - SPV Finance approve   -> status = 5
//   - ...sama seperti biasa
//
// Flow approval FINANCE (requires_ga):
//   - Finance create + requires_ga = 1  -> flow biasa (lewat GA → Finance approve → bayar)
//   - Finance create + requires_ga = 0:
//       • Staff Finance     -> status = 1
//       • SPV Finance approve (sebagai SPV dept) -> status = 5 LANGSUNG
//         (skip GA + skip approve Finance ulang — langsung antrian pembayaran)
//       • SPV Finance create (auto-SPV) -> status = 5 langsung
//   - Tim Finance / SPV Finance bayar -> status = 6
//
// Flow approval REIMBURSE (berbeda):
//   - Staff create           -> status = 1
//   - SPV Departemen approve -> status = 2
//   - SPV Finance approve    -> status = 5 (BoD auto-approve bersamaan,
//                                            langsung ke "Menunggu Pembayaran")
//   - Team Finance bayar     -> status = 7 (Selesai — finance upload bukti
//                                            sekaligus = penyelesaian)
//   - Reject (SPV Dept / SPV Finance) -> status = 9
//
//   NOTE penting:
//     • Reimburse TIDAK melewati Direktur manual (status 3): BoD auto via SPV Finance.
//     • Reimburse TIDAK melewati GA (status 4): Tidak ada PO/vendor.
//     • Reimburse TIDAK melalui status 6: Pembayaran finance LANGSUNG selesai (7).
//     • Pembayaran reimburse selalu CASH (sekali bayar). Tidak ada cicilan.
//
// MULTI-INSTALLMENT PAYMENT (cicilan) — KREDIT:
//   - Pembayaran kredit dapat dilakukan beberapa kali (cicilan) sampai lunas.
//   - Setiap cicilan disimpan di tr_purchase_request_payment.
//   - Total dibayar = SUM(nominal_bayar) di tabel payment.
//   - Sisa = tr_purchase_request.nominal_bayar (target) - total dibayar.
//   - Status tetap = 6 selama sisa > 0 (frontend menampilkan "Belum Lunas" /
//     "Belum Terbayar"). Pembayaran cash juga tercatat 1 baris (lunas sekali bayar).
//
// Aturan edit/hapus:
//   - Karyawan biasa: hanya saat status IN (1, 2, 9)
//   - GA: bisa edit/hapus kapan pun selama status < 5 (sebelum Finance approve)
// ════════════════════════════════════════════════════════════════════════════

import fs from "fs";
import { todayWIB, wibNow, localDateISO } from "../../utils/timeWIB.js";
import path from "path";
import { fileURLToPath } from "url";
import { pool } from "../../db/pool.js";

import { mstOutlet } from "../../utils/outletSource.js";
import { ensurePaidQty, parsePaidQty, paidQtyLabel, approvedQty } from "./utils/paidQty.js";
import { listAllVendors, getVendor, normalizeVendorSource } from "./utils/vendorSources.js";
import { parsePrItemsInput, syncPrItems, getPrItems, formatPrItemsLabel, getClassificationItemOptions,
    getPurchaseItemOptions, parseGaItemsInput, syncGaItems, getGaItems } from "../Warehouse/utils/prItems.js";
const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);

const isProd = process.env.NODE_ENV === "production";
const ASSETS_BASE = isProd
    ? (process.env.UPLOAD_BASE_DIR || "/home/u420573163/domains/api.waschenalora.com/storage/assets/")
    : path.join(__dirname, "..", "..", "assets");

// ── helpers ─────────────────────────────────────────────────────────────────
const safeQuery = async (sql, params = []) => {
    const [rows] = await pool.query(sql, params);
    return rows;
};

const getEmployeeId = (req) =>
    req.session?.employeeId ?? req.session?.employee_id ?? null;

const sanitize = (str) => {
    if (str == null) return null;
    // strip script tags & inline html-ish tag delimiters to prevent injection in stored content
    return String(str)
        .replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, "")
        .replace(/<[^>]*>/g, "")
        .trim();
};

// Title Case — setiap kata diawali huruf kapital (digunakan untuk nama_barang, atas_nama, dll.)
const titleCase = (str) => {
    if (str == null) return null;
    return String(str)
        .toLowerCase()
        .replace(/(?:^|\s+)\S/g, (c) => c.toUpperCase())
        .trim();
};

const generatePrCode = async (type = "pengajuan") => {
    const ym = new Date();
    const codeType = type === "reimburse" ? "RM" : "PR";
    const yy = String(ym.getFullYear()).slice(-2);
    const mm = String(ym.getMonth() + 1).padStart(2, "0");
    const prefix = `${codeType}-${yy}${mm}`;
    const exactLen = prefix.length + 3; // "PR-2606" (7) + "001" (3) = 10
    // Ambil seq tertinggi dari kode normal saja (skip kode corrupt yg lebih panjang)
    const rows = await safeQuery(
        `SELECT MAX(CAST(SUBSTRING(pr_code, ${exactLen - 2}) AS UNSIGNED)) AS max_seq
         FROM tr_purchase_request
         WHERE pr_code LIKE ? AND LENGTH(pr_code) = ?`,
        [`${prefix}%`, exactLen]
    );
    const maxSeq = rows[0]?.max_seq || 0;
    const seq = maxSeq + 1;
    return `${prefix}${String(seq).padStart(3, "0")}`;
};

const fetchEmployee = async (employeeId) => {
    const rows = await safeQuery(
        `SELECT e.employee_id, e.full_name, e.department_id, e.job_level_id,
                e.company_id, e.bank_id, e.bank_account_number,
                d.department_name, b.bank_name, c.company_name,
                p.position_name
         FROM mst_employee e
         LEFT JOIN mst_department d ON d.department_id = e.department_id
         LEFT JOIN mst_bank       b ON b.bank_id       = e.bank_id
         LEFT JOIN mst_company    c ON c.company_id    = e.company_id
         LEFT JOIN mst_position   p ON p.position_id   = e.position_id
         WHERE e.employee_id = ? AND e.is_deleted = 0
         LIMIT 1`,
        [employeeId]
    );
    return rows[0] || null;
};

// Finance / GA position names yang mendapat akses all-list & GA-approval
const GA_FINANCE_POSITIONS = [
    "General Affair",
    "Finance, Accounting & Tax",
    "Finance, Accountiing & Tax", // typo variant dari DB
];

const isGAFinance = (positionName) => {
    if (!positionName) return false;
    const pos = String(positionName).toLowerCase();
    return (
        pos.includes("general affair") ||
        pos.includes("finance") ||
        pos.includes("accounting") ||
        pos.includes("accountiing")
    );
};

const canViewAllActivities = (employee) => {
    if (!employee) return false;
    return isGAFinance(employee.position_name) || Number(employee.job_level_id) === 1;
};

const isGA = (positionName) => {
    if (!positionName) return false;
    return String(positionName).toLowerCase().includes("general affair");
};

const isFinance = (positionName) => {
    if (!positionName) return false;
    const pos = String(positionName).toLowerCase();
    return pos.includes("finance") || pos.includes("accounting") || pos.includes("accountiing");
};

// GA boleh mengedit detail pengajuan (non-reimburse) selama belum diproses Finance (status < 5)
const canGAEdit = (me, pr) =>
    !!me && isGA(me.position_name) && pr.type !== "reimburse" && Number(pr.status) < 5;

// Hapus file fisik di ASSETS_BASE. Path harus relatif & tetap di dalam base (anti path traversal).
const removeAssetFile = (relPath) => {
    if (!relPath) return;
    try {
        const base = path.resolve(ASSETS_BASE);
        const full = path.resolve(base, String(relPath).replace(/^[/\\]+/, ""));
        if (!full.startsWith(base + path.sep)) return;
        if (fs.existsSync(full)) fs.unlinkSync(full);
    } catch (e) {
        console.warn("[removeAssetFile]", e.message);
    }
};

// ── Multi-klasifikasi (tr_purchase_request_classification) ──────────────────
// Kolom tr_purchase_request.classification_id tetap diisi klasifikasi pertama
// agar export/report lama tidak rusak.
const parseClassificationIds = (raw) => {
    if (raw == null || raw === "") return [];
    let list = raw;
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            list = Array.isArray(parsed) ? parsed : raw.split(",");
        } catch {
            list = raw.split(",");
        }
    }
    if (!Array.isArray(list)) list = [list];
    return [...new Set(list.map(v => Number(v)).filter(v => Number.isInteger(v) && v > 0))];
};

// Validasi ID ke master; buang yang tidak ada / nonaktif.
const fetchValidClassifications = async (ids) => {
    if (!ids.length) return [];
    const rows = await safeQuery(
        `SELECT id, classification_name FROM mst_purchase_classification
         WHERE is_active = 1 AND id IN (${ids.map(() => "?").join(",")})
         ORDER BY classification_name`,
        ids
    );
    return rows;
};

// Split nominal per klasifikasi. Input: { [classification_id]: nominal }.
// Hanya 1 klasifikasi → nominal otomatis = nominal bayar.
const parseClassificationSplits = (raw, ids, nominalBayar) => {
    if (ids.length === 1) return { [ids[0]]: nominalBayar ?? null };

    let obj = raw;
    if (typeof raw === "string") {
        try { obj = JSON.parse(raw); } catch { obj = null; }
    }
    const out = {};
    for (const id of ids) {
        const v = obj && typeof obj === "object" ? Number(obj[id] ?? obj[String(id)]) : NaN;
        out[id] = Number.isFinite(v) && v > 0 ? v : null;
    }
    return out;
};

const syncClassifications = async (prId, ids, splits = {}) => {
    await safeQuery(`DELETE FROM tr_purchase_request_classification WHERE pr_id = ?`, [prId]);
    if (!ids.length) return;
    await safeQuery(
        `INSERT IGNORE INTO tr_purchase_request_classification (pr_id, classification_id, nominal)
         VALUES ${ids.map(() => "(?, ?, ?)").join(", ")}`,
        ids.flatMap(cid => [prId, cid, splits[cid] ?? null])
    );
};

// "Peralatan (Rp 100.000), Hanger (Rp 50.000)" — untuk catatan log
const formatClassificationLabel = (rows, splits = {}) => rows
    .map(c => {
        const n = splits[c.id] ?? c.nominal;
        return n ? `${c.classification_name} (Rp ${new Intl.NumberFormat("id-ID").format(n)})` : c.classification_name;
    })
    .join(", ");

const getClassificationsOfPr = async (prId) => safeQuery(
    `SELECT c.id, c.classification_name, prc.nominal
     FROM tr_purchase_request_classification prc
     JOIN mst_purchase_classification c ON c.id = prc.classification_id
     WHERE prc.pr_id = ?
     ORDER BY c.classification_name`,
    [prId]
);

// ── Multi kategori & outlet (tr_purchase_request_scope) ─────────────────────
// 1 baris = 1 kombinasi company + outlet. outlet_id NULL = seluruh outlet /
// company tanpa turunan. Kolom lama pr.company_id & pr.outlet_id tetap diisi
// pilihan pertama supaya report/filter lama tidak rusak.
const WASCHEN_COMPANY_ID = 5;

const parseIdList = (raw) => {
    if (raw == null || raw === "") return [];
    let list = raw;
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            list = Array.isArray(parsed) ? parsed : raw.split(",");
        } catch {
            list = raw.split(",");
        }
    }
    if (!Array.isArray(list)) list = [list];
    return [...new Set(list.map(v => Number(v)).filter(v => Number.isInteger(v) && v > 0))];
};

// Validasi ke master + buang id yang tidak ada/nonaktif.
const resolveScopeSelection = async (companyIdsRaw, outletIdsRaw, fallbackCompanyId = null, fallbackOutletId = null) => {
    let companyIds = parseIdList(companyIdsRaw);
    let outletIds  = parseIdList(outletIdsRaw);
    if (!companyIds.length && fallbackCompanyId) companyIds = [Number(fallbackCompanyId)];
    if (!outletIds.length && fallbackOutletId)   outletIds  = [Number(fallbackOutletId)];
    if (!companyIds.length) return { companies: [], outlets: [] };

    const companies = await safeQuery(
        `SELECT company_id, company_name FROM mst_company
         WHERE is_active = 1 AND company_id IN (${companyIds.map(() => "?").join(",")})
         ORDER BY company_name`,
        companyIds
    );
    if (!companies.length) return { companies: [], outlets: [] };

    const hasWaschen = companies.some(c => Number(c.company_id) === WASCHEN_COMPANY_ID);
    let outlets = [];
    if (hasWaschen && outletIds.length) {
        outlets = await safeQuery(
            `SELECT id AS outlet_id, full_name FROM ${mstOutlet()}
             WHERE id IN (${outletIds.map(() => "?").join(",")}) ORDER BY full_name`,
            outletIds
        );
    }
    return { companies, outlets };
};

// Kolom lama pr.company_id / pr.outlet_id = "primary". Waschen diprioritaskan
// supaya tampilan lama yang mengecek company_id === 5 tetap menampilkan outlet.
const primaryScope = ({ companies, outlets }) => {
    if (!companies.length) return { companyId: null, outletId: null };
    const waschen = companies.find(c => Number(c.company_id) === WASCHEN_COMPANY_ID);
    const companyId = Number((waschen || companies[0]).company_id);
    const outletId = waschen && outlets.length ? Number(outlets[0].outlet_id) : null;
    return { companyId, outletId };
};

const syncScopes = async (prId, companies, outlets) => {
    await safeQuery(`DELETE FROM tr_purchase_request_scope WHERE pr_id = ?`, [prId]);
    if (!companies.length) return;

    const pairs = [];
    for (const c of companies) {
        const cid = Number(c.company_id);
        if (cid === WASCHEN_COMPANY_ID && outlets.length) {
            for (const o of outlets) pairs.push([prId, cid, Number(o.outlet_id)]);
        } else {
            pairs.push([prId, cid, null]);
        }
    }
    await safeQuery(
        `INSERT IGNORE INTO tr_purchase_request_scope (pr_id, company_id, outlet_id)
         VALUES ${pairs.map(() => "(?, ?, ?)").join(", ")}`,
        pairs.flat()
    );
};

const getScopesOfPr = async (prId) => {
    const rows = await safeQuery(
        `SELECT prs.company_id, c.company_name, prs.outlet_id, o.full_name AS outlet_name
         FROM tr_purchase_request_scope prs
         LEFT JOIN mst_company c ON c.company_id = prs.company_id
         LEFT JOIN ${mstOutlet()}  o ON o.id         = prs.outlet_id
         WHERE prs.pr_id = ?
         ORDER BY c.company_name, o.full_name`,
        [prId]
    );
    const companies = [];
    const outlets   = [];
    for (const r of rows) {
        if (!companies.some(c => c.company_id === r.company_id)) {
            companies.push({ company_id: r.company_id, company_name: r.company_name });
        }
        if (r.outlet_id && !outlets.some(o => o.outlet_id === r.outlet_id)) {
            outlets.push({ outlet_id: r.outlet_id, outlet_name: r.outlet_name });
        }
    }
    return { companies, outlets };
};

// Fragment SELECT — gabungkan semua kategori/outlet jadi 1 kolom string agar
// tabel, export, dan modal lama tetap kompatibel.
const SCOPE_COMPANY_SELECT = `COALESCE((SELECT GROUP_CONCAT(DISTINCT mc.company_name ORDER BY mc.company_name SEPARATOR ', ')
                      FROM tr_purchase_request_scope prs
                      JOIN mst_company mc ON mc.company_id = prs.company_id
                      WHERE prs.pr_id = pr.pr_id), c.company_name) AS company_name`;
const SCOPE_OUTLET_SELECT = `COALESCE((SELECT GROUP_CONCAT(DISTINCT mo.full_name ORDER BY mo.full_name SEPARATOR ', ')
                      FROM tr_purchase_request_scope prs
                      JOIN ${mstOutlet()} mo ON mo.id = prs.outlet_id
                      WHERE prs.pr_id = pr.pr_id), o.full_name) AS outlet_name`;

// Filter kategori: cocokkan kolom lama pr.company_id ATAU baris di scope (multi-kategori)
const applyCompanyFilter = (conditions, params, req) => {
    const companyId = req.query.company_id ? Number(req.query.company_id) : null;
    if (!companyId) return;
    conditions.push(`(
        pr.company_id = ?
        OR EXISTS (
            SELECT 1 FROM tr_purchase_request_scope prs
            WHERE prs.pr_id = pr.pr_id AND prs.company_id = ?
        )
    )`);
    params.push(companyId, companyId);
};

const scopeLabel = ({ companies, outlets }) => {
    const c = companies.map(x => x.company_name).filter(Boolean).join(", ") || "—";
    const o = outlets.map(x => x.outlet_name || x.full_name).filter(Boolean).join(", ");
    return o ? `${c} (${o})` : c;
};

// Alokasi bayar: satu baris per klasifikasi × kategori.
// Outlet hanya untuk Waschen (company 5). Kategori lain: outlet_id NULL.
// Tabel tr_purchase_request_allocation dibuat manual di database.
const scopePayTargets = ({ companies = [], outlets = [] }) => {
    const targets = [];
    for (const c of companies) {
        const cid = Number(c.company_id);
        if (cid === WASCHEN_COMPANY_ID && outlets.length) {
            for (const o of outlets) {
                targets.push({
                    company_id: cid,
                    outlet_id: Number(o.outlet_id),
                    company_name: c.company_name,
                    outlet_name: o.outlet_name,
                });
            }
        } else {
            targets.push({
                company_id: cid,
                outlet_id: null,
                company_name: c.company_name,
                outlet_name: null,
            });
        }
    }
    return targets;
};

const sameAlloc = (a, b) =>
    Number(a.classification_id) === Number(b.classification_id)
    && Number(a.company_id) === Number(b.company_id)
    && Number(a.outlet_id || 0) === Number(b.outlet_id || 0);

// Lebih dari 1 sel: nominal tiap sel wajib dijumlahkan = nominal bayar.
// 1 sel: nominal otomatis = nominal bayar.
// 1 kategori + banyak klasifikasi, tanpa payload alokasi: pakai classification_splits.
const parseAllocations = (raw, classIds, targets, nominalBayar, classSplitsRaw) => {
    if (!targets.length) return { rows: [], error: null };
    const cells = [];
    for (const cid of classIds) {
        for (const t of targets) {
            cells.push({
                classification_id: cid,
                company_id: t.company_id,
                outlet_id: t.outlet_id,
                company_name: t.company_name,
                outlet_name: t.outlet_name,
            });
        }
    }
    if (cells.length === 1) {
        return { rows: [{ ...cells[0], nominal: nominalBayar ?? null }], error: null };
    }

    let list = raw;
    if (typeof raw === "string" && raw.trim()) {
        try { list = JSON.parse(raw); } catch { list = null; }
    }

    if ((!Array.isArray(list) || !list.length) && targets.length === 1) {
        const splits = parseClassificationSplits(classSplitsRaw, classIds, nominalBayar);
        return {
            rows: classIds.map(cid => ({
                classification_id: cid,
                company_id: targets[0].company_id,
                outlet_id: targets[0].outlet_id,
                company_name: targets[0].company_name,
                outlet_name: targets[0].outlet_name,
                nominal: splits[cid] ?? null,
            })),
            error: null,
        };
    }

    if (!Array.isArray(list) || !list.length) {
        return { rows: [], error: "Alokasi per kategori wajib diisi" };
    }

    const rows = cells.map(cell => {
        const hit = list.find(r => sameAlloc(r, cell));
        const n = hit == null ? NaN : Number(hit.nominal);
        return { ...cell, nominal: Number.isFinite(n) && n > 0 ? Math.round(n) : null };
    });

    if (nominalBayar) {
        const sum = rows.reduce((s, r) => s + (Number(r.nominal) || 0), 0);
        if (sum !== Math.round(Number(nominalBayar))) {
            return { rows: [], error: "Total alokasi harus sama dengan nominal bayar" };
        }
    }
    return { rows, error: null };
};

const splitsFromAllocations = (classIds, rows) => {
    const out = {};
    for (const id of classIds) {
        const sum = rows
            .filter(r => Number(r.classification_id) === Number(id))
            .reduce((s, r) => s + (Number(r.nominal) || 0), 0);
        out[id] = sum || null;
    }
    return out;
};

const isMissingColumn = (err) => err?.code === "ER_BAD_FIELD_ERROR" || err?.errno === 1054;

// Kolom qty (tr_purchase_request_allocation.qty) ditambahkan manual lewat
// sql/2026-11-18_add_qty_to_pr_allocation.sql. Selama belum ada, qty tidak disimpan
// tetapi pembayaran tetap berjalan.
const syncAllocations = async (prId, rows) => {
    await safeQuery(`DELETE FROM tr_purchase_request_allocation WHERE pr_id = ?`, [prId]);
    if (!rows.length) return;
    try {
        await safeQuery(
            `INSERT INTO tr_purchase_request_allocation
                (pr_id, classification_id, company_id, outlet_id, nominal, qty)
             VALUES ${rows.map(() => "(?, ?, ?, ?, ?, ?)").join(", ")}`,
            rows.flatMap(r => [prId, r.classification_id, r.company_id, r.outlet_id, r.nominal, r.qty ?? null])
        );
    } catch (err) {
        if (!isMissingColumn(err)) throw err;
        await safeQuery(
            `INSERT INTO tr_purchase_request_allocation
                (pr_id, classification_id, company_id, outlet_id, nominal)
             VALUES ${rows.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
            rows.flatMap(r => [prId, r.classification_id, r.company_id, r.outlet_id, r.nominal])
        );
    }
};

const getAllocationsOfPr = async (prId) => {
    const build = (qtySelect) => `SELECT a.classification_id, c.classification_name, a.company_id, mc.company_name,
                    a.outlet_id, o.full_name AS outlet_name, a.nominal${qtySelect}
             FROM tr_purchase_request_allocation a
             JOIN mst_purchase_classification c ON c.id = a.classification_id
             LEFT JOIN mst_company mc ON mc.company_id = a.company_id
             LEFT JOIN ${mstOutlet()} o ON o.id = a.outlet_id
             WHERE a.pr_id = ?
             ORDER BY c.classification_name, mc.company_name, o.full_name`;
    try {
        return await safeQuery(build(", a.qty"), [prId]);
    } catch (err) {
        if (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146) return [];
        if (isMissingColumn(err)) return await safeQuery(build(", NULL AS qty"), [prId]);
        throw err;
    }
};

// Qty per outlet untuk banyak PR sekaligus (export Excel).
// Hasil: Map<pr_id, [{ outlet_name, qty }]> — hanya PR dengan >1 outlet yang punya qty.
const getOutletQtyMap = async (prIds) => {
    const map = new Map();
    const ids = [...new Set((prIds || []).map(Number).filter(Boolean))];
    if (!ids.length) return map;
    const build = (qtyExpr) => `SELECT a.pr_id, COALESCE(o.full_name, mc.company_name) AS outlet_name, mc.company_name AS company_name,
                    ${qtyExpr} AS qty, SUM(a.nominal) AS nominal
             FROM tr_purchase_request_allocation a
             LEFT JOIN mst_company mc ON mc.company_id = a.company_id
             LEFT JOIN ${mstOutlet()} o ON o.id = a.outlet_id
             WHERE a.pr_id IN (?)
             GROUP BY a.pr_id, a.company_id, a.outlet_id, outlet_name
             ORDER BY a.pr_id, outlet_name`;
    let rows;
    try {
        try {
            rows = await safeQuery(build("SUM(a.qty)"), [ids]);
        } catch (err) {
            if (!isMissingColumn(err)) throw err;
            rows = await safeQuery(build("NULL"), [ids]); // kolom qty belum ada → nominal tetap tampil
        }
    } catch (err) {
        if (err.code === "ER_NO_SUCH_TABLE" || err.errno === 1146) return map;
        throw err;
    }
    for (const r of rows) {
        if (!map.has(r.pr_id)) map.set(r.pr_id, []);
        map.get(r.pr_id).push({
            outlet_name: r.outlet_name,
            company_name: r.company_name,
            qty: r.qty == null ? null : Number(r.qty),
            nominal: Number(r.nominal) || 0,
        });
    }
    return map;
};

const attachOutletQty = async (rows) => {
    const map = await getOutletQtyMap(rows.map(r => r.pr_id));
    for (const r of rows) r.outlet_qty = map.get(r.pr_id) || [];
    return rows;
};

// GET /pengajuan/outlet-qty?ids=1,2,3  → { data: { [pr_id]: [{ outlet_name, qty }] } }
export const getOutletQty = async (req, res) => {
    try {
        const ids = String(req.query.ids || "").split(",").map(Number).filter(Boolean).slice(0, 2000);
        const map = await getOutletQtyMap(ids);
        res.json({ data: Object.fromEntries(map) });
    } catch (err) {
        console.error("[getOutletQty]", err);
        res.status(500).json({ message: "Gagal memuat qty outlet" });
    }
};

// Qty per outlet harus dijumlahkan = qty dibeli (kalau tidak ada: ga_qty, lalu qty awal).
// Hanya berlaku bila >1 outlet dan qty pengajuan > 1. Qty disimpan di baris klasifikasi
// pertama tiap outlet agar tidak terhitung dobel.
const applyOutletQty = async (prId, targets, rows, rawQty, paidQty = null) => {
    if (targets.length <= 1 || !rows.length) return { rows, error: null };
    const [pr] = await safeQuery(`SELECT qty, ga_qty FROM tr_purchase_request WHERE pr_id = ?`, [prId]);
    const prQty = Number(paidQty) || approvedQty(pr);
    if (!(prQty > 1)) return { rows, error: null };

    let list = rawQty;
    if (typeof rawQty === "string" && rawQty.trim()) {
        try { list = JSON.parse(rawQty); } catch { list = null; }
    }
    if (!Array.isArray(list)) list = [];

    const r2 = (n) => Math.round(n * 100) / 100;
    const qtyOf = (t) => {
        const hit = list.find(x => Number(x.company_id) === Number(t.company_id)
            && Number(x.outlet_id || 0) === Number(t.outlet_id || 0));
        const n = Number(hit?.qty);
        return Number.isFinite(n) && n > 0 ? r2(n) : 0;
    };
    const total = r2(targets.reduce((s, t) => s + qtyOf(t), 0));
    if (total !== r2(prQty)) {
        return { rows: [], error: `Total qty outlet harus sama dengan ${paidQty ? "qty dibeli" : "jumlah pengajuan"} (${prQty})` };
    }

    const seen = new Set();
    const out = rows.map(r => {
        const key = `${r.company_id}:${r.outlet_id || 0}`;
        if (seen.has(key)) return { ...r, qty: null };
        seen.add(key);
        return { ...r, qty: qtyOf(r) };
    });
    return { rows: out, error: null };
};

const resolvePaymentAllocations = async (prId, classIds, classRows, nominalBayar, body, paidQty = null) => {
    const scope = await getScopesOfPr(prId);
    const targets = scopePayTargets(scope);
    const parsed = parseAllocations(
        body.allocations, classIds, targets, nominalBayar, body.classification_splits
    );
    if (parsed.error) return parsed;
    const withQty = await applyOutletQty(prId, targets, parsed.rows, body.allocation_qty, paidQty);
    if (withQty.error) return withQty;
    parsed.rows = withQty.rows;
    const classificationSplits = parsed.rows.length
        ? splitsFromAllocations(classIds, parsed.rows)
        : parseClassificationSplits(body.classification_splits, classIds, nominalBayar);
    const nameById = new Map(classRows.map(c => [Number(c.id), c.classification_name]));
    const fmt = (n) => `Rp ${new Intl.NumberFormat("id-ID").format(n)}`;
    const classificationName = parsed.rows.length > 1 && targets.length > 1
        ? parsed.rows.map(r => {
            const where = r.outlet_name || r.company_name || "—";
            const n = r.nominal ? ` (${fmt(r.nominal)})` : "";
            return `${nameById.get(Number(r.classification_id)) || "—"} · ${where}${n}`;
        }).join(", ")
        : formatClassificationLabel(classRows, classificationSplits);
    return { rows: parsed.rows, classificationSplits, classificationName, error: null };
};

const writeLog = async (prId, action, employeeId, name, note = null) => {
    await safeQuery(
        `INSERT INTO tr_purchase_request_log (pr_id, action, by_employee_id, by_name, note)
         VALUES (?, ?, ?, ?, ?)`,
        [prId, action, employeeId || null, name || null, note]
    );
};

// ════════════════════════════════════════════════════════════════════════════
// MASTER ENDPOINTS (untuk dropdown form)
// ════════════════════════════════════════════════════════════════════════════
// Saran "Nama Barang" dari pengajuan sebelumnya (unik, paling sering dulu)
export const getNameSuggestions = async (req, res) => {
    try {
        const type = req.query.type === "reimburse" ? "reimburse" : "pengajuan";
        const rows = await safeQuery(
            `SELECT MIN(TRIM(nama_barang)) AS nama, COUNT(*) AS n, MAX(created_at) AS last_at
             FROM tr_purchase_request
             WHERE is_deleted = 0 AND type = ? AND TRIM(COALESCE(nama_barang,'')) <> ''
             GROUP BY LOWER(TRIM(nama_barang))
             ORDER BY n DESC, last_at DESC
             LIMIT 2000`, [type]
        );
        res.json({ data: rows.map(r => r.nama) });
    } catch (err) {
        console.error("[getNameSuggestions]", err);
        res.status(500).json({ message: "Gagal memuat saran nama barang" });
    }
};

export const getSatuan = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT satuan_id, satuan_name FROM mst_satuan WHERE is_active = 1 ORDER BY satuan_name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getSatuan]", err);
        res.status(500).json({ message: "Gagal memuat satuan" });
    }
};

export const getCompanies = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT company_id, company_code, company_name FROM mst_company
             WHERE is_active = 1 ORDER BY company_name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getCompanies]", err);
        res.status(500).json({ message: "Gagal memuat company" });
    }
};

export const getOutlets = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT id AS outlet_id, name, full_name FROM ${mstOutlet()} ORDER BY name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getOutlets]", err);
        res.status(500).json({ message: "Gagal memuat outlet" });
    }
};

export const getVendors = async (_req, res) => {
    try {
        // Vendor dari semua unit bisnis (Alora, Waschen, IKM, Cleanox) — key = "<source>:<id>"
        const data = await listAllVendors();
        res.json({ data });
    } catch (err) {
        console.error("[getVendors]", err);
        res.status(500).json({ message: "Gagal memuat vendor" });
    }
};

export const getClassifications = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT id, classification_name FROM mst_purchase_classification WHERE is_active = 1 ORDER BY classification_name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getClassifications]", err);
        res.status(500).json({ message: "Gagal memuat klasifikasi" });
    }
};

// Tambah klasifikasi custom (Finance) — auto Title Case, anti-duplikat
export const createClassification = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });
        const me = await fetchEmployee(employeeId);
        if (!me || !isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const name = titleCase(sanitize(req.body.classification_name));
        if (!name || name.length < 2 || name.length > 100) {
            return res.status(400).json({ message: "Nama klasifikasi tidak valid (2–100 karakter)" });
        }

        const exist = await safeQuery(
            `SELECT id, classification_name, is_active FROM mst_purchase_classification
             WHERE LOWER(TRIM(classification_name)) = LOWER(?) LIMIT 1`,
            [name]
        );
        if (exist.length) {
            if (!Number(exist[0].is_active)) {
                await safeQuery(`UPDATE mst_purchase_classification SET is_active = 1 WHERE id = ?`, [exist[0].id]);
            }
            return res.json({
                data: { id: exist[0].id, classification_name: exist[0].classification_name },
                message: "Klasifikasi sudah ada",
            });
        }

        const ins = await safeQuery(
            `INSERT INTO mst_purchase_classification (classification_name, is_active) VALUES (?, 1)`,
            [name]
        );
        res.status(201).json({ data: { id: ins.insertId, classification_name: name }, message: "Klasifikasi ditambahkan" });
    } catch (err) {
        console.error("[createClassification]", err);
        res.status(500).json({ message: "Gagal menambah klasifikasi" });
    }
};

// Lookup karyawan aktif (untuk edit header pengajuan oleh Finance)
export const getEmployeeOptions = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT e.employee_id, e.full_name, e.department_id, d.department_name
             FROM mst_employee e
             LEFT JOIN mst_department d ON d.department_id = e.department_id
             WHERE e.is_deleted = 0 ORDER BY e.full_name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getEmployeeOptions]", err);
        res.status(500).json({ message: "Gagal memuat karyawan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// PERIODS — daftar periode cutoff yang tersedia (untuk dropdown filter)
//
// Aturan cutoff: 26 bulan sebelumnya s/d 25 bulan berjalan
// Trik SQL: DATE_SUB(tanggal, 25 hari) → hari 26+ masuk bulan berikutnya,
//           hari 1–25 tetap di bulan yang sama.
//
// scope query param:
//   "me"       → data milik employee sendiri
//   "approval" → data yang bisa di-approve user (berdasar job level)
//   "department" (default) → seluruh departemen employee
// ════════════════════════════════════════════════════════════════════════════
export const getPeriods = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const scope      = req.query.scope || "department";
        const deptId     = me.department_id;
        const jobLevel   = Number(me.job_level_id);

        let condition;
        const params = [];

        if (scope === "me") {
            condition = "pr.employee_id = ?";
            params.push(employeeId);
        } else if (scope === "all") {
            // Semua pengajuan tanpa batasan departemen (untuk Finance/GA)
            condition = "1 = 1";
        } else if (scope === "approval") {
            if (jobLevel === 3) {
                condition = "pr.department_id = ?";
                params.push(deptId);
            } else {
                condition = "1 = 1"; // Manager / Direktur lihat semua
            }
        } else {
            // department (default)
            // Finance/GA bisa override target departemen via ?department_id=
            // Nilai "all" = semua departemen tanpa filter
            const requestedDeptIdRaw = req.query.department_id;
            const isFinanceGA = canViewAllActivities(me);

            if (requestedDeptIdRaw === "all" && isFinanceGA) {
                condition = "1 = 1";
            } else {
                const requestedDeptId = (requestedDeptIdRaw && requestedDeptIdRaw !== "all")
                    ? Number(requestedDeptIdRaw)
                    : null;
                const targetDeptId = (requestedDeptId && isFinanceGA)
                    ? requestedDeptId
                    : deptId;

                if (targetDeptId) {
                    condition = "pr.department_id = ?";
                    params.push(targetDeptId);
                } else {
                    condition = "pr.employee_id = ?";
                    params.push(employeeId);
                }
            }
        }

        const rows = await safeQuery(
            `SELECT DISTINCT
                YEAR(CASE WHEN DAY(pr.tanggal_pengajuan) >= 26
                          THEN pr.tanggal_pengajuan + INTERVAL 1 MONTH
                          ELSE pr.tanggal_pengajuan END) AS year,
                MONTH(CASE WHEN DAY(pr.tanggal_pengajuan) >= 26
                           THEN pr.tanggal_pengajuan + INTERVAL 1 MONTH
                           ELSE pr.tanggal_pengajuan END) AS month
             FROM tr_purchase_request pr
             WHERE pr.is_deleted = 0 AND ${condition}
             ORDER BY year DESC, month DESC`,
            params
        );

        res.json({ periods: rows });
    } catch (err) {
        console.error("[getPeriods]", err);
        res.status(500).json({ message: "Gagal memuat periode" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DEPARTMENTS — list semua departemen (untuk dropdown filter Finance/GA)
// ════════════════════════════════════════════════════════════════════════════
export const getDepartments = async (_req, res) => {
    try {
        const data = await safeQuery(
            `SELECT department_id, department_name FROM mst_department
             WHERE is_active = 1 ORDER BY department_name`
        );
        res.json({ data });
    } catch (err) {
        console.error("[getDepartments]", err);
        res.status(500).json({ message: "Gagal memuat departemen" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DASHBOARD (riwayat pengajuan satu departemen)
//
// Untuk Finance / GA: dapat memberi query param ?department_id=<id>
// untuk memonitor departemen lain. Nilai khusus "all" = semua departemen
// (tanpa filter). Jika tidak diisi, default ke departemen pengguna sendiri
// (sama seperti karyawan biasa).
// ════════════════════════════════════════════════════════════════════════════
export const getDashboard = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        // Override departmen utk Finance/GA
        const requestedDeptIdRaw = req.query.department_id;
        let departmentId = me.department_id;
        let departmentName = me.department_name;
        let showAll = false;

        if (requestedDeptIdRaw === "all") {
            if (!canViewAllActivities(me)) {
                return res.status(403).json({ message: "Tidak diizinkan memonitor semua departemen" });
            }
            showAll = true;
            departmentId = null;
            departmentName = "Semua Departemen";
        } else if (requestedDeptIdRaw && Number(requestedDeptIdRaw) !== me.department_id) {
            // Pastikan boleh override
            if (!canViewAllActivities(me)) {
                return res.status(403).json({ message: "Tidak diizinkan memonitor departemen lain" });
            }
            // Validasi & ambil nama
            const dRows = await safeQuery(
                `SELECT department_id, department_name FROM mst_department WHERE department_id = ?`,
                [Number(requestedDeptIdRaw)]
            );
            if (dRows.length) {
                departmentId   = dRows[0].department_id;
                departmentName = dRows[0].department_name;
            }
        }

        let dptCondition;
        const dptCondParams = [];
        if (showAll) {
            dptCondition = "1 = 1";
        } else if (departmentId) {
            dptCondition = "pr.department_id = ?";
            dptCondParams.push(departmentId);
        } else {
            dptCondition = "pr.employee_id = ?";
            dptCondParams.push(employeeId);
        }

        // ── filter tanggal opsional (cutoff period dari frontend) ──────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        const dateClause = dateFrom && dateTo
            ? " AND pr.tanggal_pengajuan >= ? AND pr.tanggal_pengajuan <= ?"
            : "";
        const dateParams = dateFrom && dateTo ? [dateFrom, dateTo] : [];

        // ── statistik per status, di-departemen yang sama ──────────────────
        const statRows = await safeQuery(
            `SELECT type, status, COUNT(*) AS count, COALESCE(SUM(estimasi_harga), 0) AS total_nominal
             FROM tr_purchase_request pr
             WHERE pr.is_deleted = 0 AND ${dptCondition}${dateClause}
             GROUP BY type, status`,
            [...dptCondParams, ...dateParams]
        );

        const summary = {
            pengajuan: { total: 0, byStatus: {}, totalNominal: 0, nominalByStatus: {} },
            reimburse: { total: 0, byStatus: {}, totalNominal: 0, nominalByStatus: {} },
        };
        for (const r of statRows) {
            const bucket = summary[r.type] || (summary[r.type] = { total: 0, byStatus: {}, totalNominal: 0, nominalByStatus: {} });
            bucket.total += Number(r.count);
            bucket.byStatus[r.status] = Number(r.count);
            bucket.nominalByStatus[r.status] = Number(r.total_nominal);
            bucket.totalNominal += Number(r.total_nominal);
        }

        // ── recent 8 ──────────────────────────────────────────────────────
        const recent = await safeQuery(
            `SELECT pr.pr_id, pr.pr_code, pr.type, pr.nama_barang, pr.qty,
                    pr.estimasi_harga, pr.status, pr.tanggal_pengajuan, pr.created_at,
                    e.full_name AS pengaju_name,
                    d.department_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             WHERE pr.is_deleted = 0 AND ${dptCondition}${dateClause}
             ORDER BY pr.created_at DESC
             LIMIT 8`,
            [...dptCondParams, ...dateParams]
        );

        res.json({
            department: { id: departmentId, name: departmentName },
            summary,
            recent,
        });
    } catch (err) {
        console.error("[getDashboard]", err);
        res.status(500).json({ message: "Gagal memuat dashboard" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// FILTER MULTI (departemen / company / outlet) — dashboard per klasifikasi
//
// Query param berisi daftar id dipisah koma: ?department_ids=1,2&company_ids=5&outlet_ids=1,3
//   - param tidak dikirim  → tidak difilter (semua)
//   - param dikirim kosong → tidak ada yang cocok (user mencentang nol item)
// ════════════════════════════════════════════════════════════════════════════
const parseFilterIds = (raw) => {
    if (raw == null) return null;
    return [...new Set(String(raw).split(",").map(Number).filter(n => Number.isInteger(n) && n > 0))];
};

// Default dashboard klasifikasi = "pengeluaran": 6 = Terbayar, 7 = Selesai.
// Pengajuan barang berhenti di status 6 (belum upload invoice), reimburse langsung 7.
// Status lain (1–5, 9) boleh dipilih via ?statuses= untuk melihat PR yang belum dibayar.
const SPENDING_STATUSES = [6, 7];
const VALID_STATUSES    = [1, 2, 3, 4, 5, 6, 7, 9];

// Nominal satu PR: nominal_bayar bila terisi, jika tidak estimasi_harga.
const PR_AMOUNT_SQL = `COALESCE(NULLIF(pr.nominal_bayar, 0), pr.estimasi_harga, 0)`;

// Filter departemen. Selain Finance/GA/Direktur dipaksa ke departemennya sendiri.
const buildDeptFilter = (req, me) => {
    if (!canViewAllActivities(me)) {
        return me.department_id
            ? { conditions: ["pr.department_id = ?"], params: [me.department_id] }
            : { conditions: ["pr.employee_id = ?"], params: [me.employee_id] };
    }
    const ids = parseFilterIds(req.query.department_ids);
    if (ids === null) return { conditions: [], params: [] };
    if (!ids.length) return { conditions: ["1 = 0"], params: [] };
    return { conditions: ["pr.department_id IN (?)"], params: [ids] };
};

// Filter company + outlet lewat satu baris scope yang sama.
// Outlet hanya berlaku untuk Waschen Laundry; company lain tidak terpengaruh filter outlet.
const buildScopeFilter = (req) => {
    const companyIds = parseFilterIds(req.query.company_ids);
    const outletIds  = parseFilterIds(req.query.outlet_ids);
    if (companyIds === null && outletIds === null) return { conditions: [], params: [] };

    const sc = [];
    const params = [];
    if (companyIds !== null) {
        if (!companyIds.length) return { conditions: ["1 = 0"], params: [] };
        sc.push("s.company_id IN (?)");
        params.push(companyIds);
    }
    if (outletIds !== null) {
        if (outletIds.length) {
            sc.push(`(s.company_id <> ${WASCHEN_COMPANY_ID} OR s.outlet_id IN (?))`);
            params.push(outletIds);
        } else {
            sc.push(`s.company_id <> ${WASCHEN_COMPANY_ID}`);
        }
    }
    return {
        conditions: [`EXISTS (SELECT 1 FROM tr_purchase_request_scope s
                              WHERE s.pr_id = pr.pr_id AND ${sc.join(" AND ")})`],
        params,
    };
};

// Gabungan filter untuk dashboard klasifikasi:
// status, tipe, pencarian, tanggal, departemen, company, outlet.
const buildClassificationWhere = (req, me) => {
    const conditions = ["pr.is_deleted = 0"];
    const params = [];

    const reqStatuses = (parseFilterIds(req.query.statuses) || []).filter(s => VALID_STATUSES.includes(s));
    conditions.push("pr.status IN (?)");
    params.push(reqStatuses.length ? reqStatuses : SPENDING_STATUSES);

    const type = req.query.type?.trim() || "";
    if (type === "pengajuan" || type === "reimburse") {
        conditions.push("pr.type = ?");
        params.push(type);
    }

    const search = req.query.search?.trim() || "";
    if (search) {
        conditions.push(`(pr.nama_barang LIKE ? OR pr.pr_code LIKE ?
            OR pr.employee_id IN (SELECT employee_id FROM mst_employee WHERE full_name LIKE ?))`);
        params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }

    const dateFrom = req.query.date_from?.trim() || "";
    const dateTo   = req.query.date_to?.trim()   || "";
    if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
    if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

    for (const f of [buildDeptFilter(req, me), buildScopeFilter(req), buildClassificationIdFilter(req)]) {
        conditions.push(...f.conditions);
        params.push(...f.params);
    }
    return { where: conditions.join(" AND "), params };
};

// Filter klasifikasi (classification_ids). Hanya PR yang punya salah satu klasifikasi terpilih;
// PR data lama (tanpa baris klasifikasi) dicocokkan lewat kolom pr.classification_id.
function buildClassificationIdFilter(req) {
    const ids = parseFilterIds(req.query.classification_ids);
    if (ids === null) return { conditions: [], params: [] };
    if (!ids.length) return { conditions: ["1 = 0"], params: [] };
    return {
        conditions: [`(
            EXISTS (SELECT 1 FROM tr_purchase_request_classification k
                    WHERE k.pr_id = pr.pr_id AND k.classification_id IN (?))
            OR (NOT EXISTS (SELECT 1 FROM tr_purchase_request_classification k2 WHERE k2.pr_id = pr.pr_id)
                AND pr.classification_id IN (?))
        )`],
        params: [ids, ids],
    };
}

// Batasi baris alokasi ke klasifikasi terpilih (PR multi-klasifikasi tidak menampilkan klasifikasi lain).
// Mengembalikan fragmen SQL "AND a.gkey IN (...)" atau string kosong bila tidak difilter.
const classificationKeyClause = (req) => {
    const ids = parseFilterIds(req.query.classification_ids);
    if (ids === null || !ids.length) return "";
    return ` AND a.gkey IN (${ids.map(id => `'c${id}'`).join(",")})`;
};

// Alokasi nominal PR ke klasifikasi (satu baris per PR × klasifikasi).
//   - 1 klasifikasi          → seluruh nominal PR
//   - banyak, semua terisi   → rincian diskalakan ke nominal PR (total klasifikasi
//                              selalu sama dengan total PR walau rincian tidak pas)
//   - banyak, sebagian NULL  → sisa nominal dibagi rata antar yang NULL
//   - tanpa baris klasifikasi (data lama) → klasifikasi lama di kolom pr, atau 'none'
const classificationAllocSql = (where) => `
    SELECT b.pr_id,
           CONCAT('c', k.classification_id) AS gkey,
           CASE
               WHEN g.cnt = 1 THEN b.amt
               WHEN g.nulls = 0 AND g.filled > 0 THEN k.nominal * b.amt / g.filled
               ELSE COALESCE(k.nominal, GREATEST(b.amt - g.filled, 0) / g.nulls)
           END AS amt
    FROM (SELECT pr.pr_id, ${PR_AMOUNT_SQL} AS amt
          FROM tr_purchase_request pr WHERE ${where}) b
    JOIN tr_purchase_request_classification k ON k.pr_id = b.pr_id
    JOIN (SELECT pr_id, COUNT(*) AS cnt, COALESCE(SUM(nominal), 0) AS filled,
                 SUM(nominal IS NULL) AS nulls
          FROM tr_purchase_request_classification GROUP BY pr_id) g ON g.pr_id = b.pr_id
    UNION ALL
    SELECT b.pr_id,
           CASE
               WHEN p.classification_id IS NOT NULL THEN CONCAT('c', p.classification_id)
               WHEN p.classification IN ('expense', 'inventory') THEN CONCAT('l:', p.classification)
               ELSE 'none'
           END AS gkey,
           b.amt
    FROM (SELECT pr.pr_id, ${PR_AMOUNT_SQL} AS amt
          FROM tr_purchase_request pr WHERE ${where}) b
    JOIN tr_purchase_request p ON p.pr_id = b.pr_id
    WHERE NOT EXISTS (SELECT 1 FROM tr_purchase_request_classification k WHERE k.pr_id = b.pr_id)`;

const CLASSIFICATION_NAME_SQL = `COALESCE(m.classification_name,
    CASE a.gkey WHEN 'l:expense' THEN 'Expense (data lama)'
                WHEN 'l:inventory' THEN 'Inventory (data lama)'
                ELSE 'Tanpa Klasifikasi' END)`;

// ════════════════════════════════════════════════════════════════════════════
// DASHBOARD PER KLASIFIKASI (tim Finance — tracking pengeluaran terbesar)
//
// GET /pengajuan/by-classification
//   filter : department_ids, company_ids, outlet_ids, date_from, date_to, statuses
//   urutan : sort=desc|asc (total nominal), page, limit (default 5)
// Respons : data (klasifikasi), total, summary (per tipe, untuk kartu dashboard)
// ════════════════════════════════════════════════════════════════════════════
export const getByClassification = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const page  = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 5);
        const dir   = String(req.query.sort).toLowerCase() === "asc" ? 1 : -1;

        const { where, params } = buildClassificationWhere(req, me);

        const groups = await safeQuery(
            `SELECT a.gkey, ${CLASSIFICATION_NAME_SQL} AS classification_name,
                    COUNT(DISTINCT a.pr_id) AS pr_count,
                    COALESCE(SUM(a.amt), 0) AS total_nominal
             FROM (${classificationAllocSql(where)}) a
             LEFT JOIN mst_purchase_classification m ON a.gkey = CONCAT('c', m.id)
             WHERE 1 = 1${classificationKeyClause(req)}
             GROUP BY a.gkey, classification_name`,
            [...params, ...params]
        );

        groups.sort((x, y) =>
            dir * (Number(x.total_nominal) - Number(y.total_nominal))
            || String(x.classification_name).localeCompare(String(y.classification_name)));

        const typeRows = await safeQuery(
            `SELECT pr.type, COUNT(*) AS cnt, COALESCE(SUM(${PR_AMOUNT_SQL}), 0) AS nominal
             FROM tr_purchase_request pr WHERE ${where} GROUP BY pr.type`,
            params
        );
        const summary = {
            pengajuan: { count: 0, nominal: 0 },
            reimburse: { count: 0, nominal: 0 },
            grandTotal: 0,
        };
        for (const r of typeRows) {
            const bucket = summary[r.type];
            if (!bucket) continue;
            bucket.count   = Number(r.cnt);
            bucket.nominal = Number(r.nominal);
            summary.grandTotal += Number(r.nominal);
        }

        res.json({
            data: groups.slice((page - 1) * limit, page * limit).map(g => ({
                key: g.gkey,
                classification_name: g.classification_name,
                pr_count: Number(g.pr_count),
                total_nominal: Number(g.total_nominal),
            })),
            total: groups.length,
            page,
            limit,
            summary,
        });
    } catch (err) {
        console.error("[getByClassification]", err);
        res.status(500).json({ message: "Gagal memuat data per klasifikasi" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DETAIL PR dalam satu klasifikasi
//
// GET /pengajuan/by-classification/items?key=c12
//   key sama dengan field `key` dari getByClassification; filter & sort sama.
// ════════════════════════════════════════════════════════════════════════════
export const getClassificationItems = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const key = String(req.query.key || "");
        if (!/^(c\d+|l:(expense|inventory)|none)$/.test(key)) {
            return res.status(400).json({ message: "Klasifikasi tidak valid" });
        }

        const page   = Math.max(1, parseInt(req.query.page) || 1);
        const limit  = Math.min(50, parseInt(req.query.limit) || 10);
        const offset = (page - 1) * limit;
        const order  = String(req.query.sort).toLowerCase() === "asc" ? "ASC" : "DESC";

        const { where, params } = buildClassificationWhere(req, me);
        const allocSql = classificationAllocSql(where);

        const countRows = await safeQuery(
            `SELECT COUNT(*) AS total, COALESCE(SUM(a.amt), 0) AS total_nominal
             FROM (${allocSql}) a WHERE a.gkey = ?`,
            [...params, ...params, key]
        );

        const data = await safeQuery(
            `SELECT pr.pr_id, pr.pr_code, pr.type, pr.nama_barang, pr.qty, pr.status,
                    pr.tanggal_pengajuan, pr.created_at,
                    a.amt AS alloc_nominal,
                    ${PR_AMOUNT_SQL} AS pr_nominal,
                    e.full_name AS pengaju_name, d.department_name, s.satuan_name,
                    ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT}
             FROM (${allocSql}) a
             JOIN tr_purchase_request pr ON pr.pr_id = a.pr_id
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             WHERE a.gkey = ?
             ORDER BY a.amt ${order}, pr.pr_id DESC
             LIMIT ? OFFSET ?`,
            [...params, ...params, key, limit, offset]
        );

        res.json({
            data: data.map(r => ({
                ...r,
                alloc_nominal: Number(r.alloc_nominal),
                pr_nominal: Number(r.pr_nominal),
            })),
            total: Number(countRows[0].total),
            total_nominal: Number(countRows[0].total_nominal),
            page,
            limit,
        });
    } catch (err) {
        console.error("[getClassificationItems]", err);
        res.status(500).json({ message: "Gagal memuat detail klasifikasi" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// EXPORT EXCEL dashboard klasifikasi
//
// GET /pengajuan/by-classification/export
//   filter sama dengan getByClassification (termasuk classification_ids), tanpa paginasi.
//   Satu baris per PR (klasifikasi digabung koma), maksimal EXPORT_MAX_ROWS baris.
// ════════════════════════════════════════════════════════════════════════════
const EXPORT_MAX_ROWS = 10000;

export const exportByClassification = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const { where, params } = buildClassificationWhere(req, me);

        // Satu baris per PR dengan kolom yang sama seperti listAll (dipakai exportPengajuanExcel).
        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    (SELECT GROUP_CONCAT(mc.classification_name ORDER BY mc.classification_name SEPARATOR ', ')
                     FROM tr_purchase_request_classification prc
                     JOIN mst_purchase_classification mc ON mc.id = prc.classification_id
                     WHERE prc.pr_id = pr.pr_id) AS classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             WHERE ${where}
             ORDER BY pr.created_at DESC
             LIMIT ?`,
            [...params, EXPORT_MAX_ROWS]
        );

        await attachOutletQty(data);

        res.json({ data, truncated: data.length >= EXPORT_MAX_ROWS });
    } catch (err) {
        console.error("[exportByClassification]", err);
        res.status(500).json({ message: "Gagal mengekspor data klasifikasi" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST (riwayat pengajuan diri sendiri)
// ════════════════════════════════════════════════════════════════════════════
export const listMy = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const page   = Math.max(1, parseInt(req.query.page) || 1);
        const limit  = (req.query.limit === "all" || req.query.limit === "ALL")
            ? 999999
            : Math.min(100, parseInt(req.query.limit) || 20);
        const offset = (page - 1) * limit;
        const search = req.query.search?.trim() || "";
        const status = req.query.status ? Number(req.query.status) : null;
        const type   = req.query.type?.trim() || "";

        const conditions = ["pr.is_deleted = 0", "pr.employee_id = ?"];
        const params = [employeeId];

        if (search) { conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ?)"); params.push(`%${search}%`, `%${search}%`); }
        if (status) { conditions.push("pr.status = ?"); params.push(status); }
        if (type)   { conditions.push("pr.type = ?");   params.push(type); }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        const countRows = await safeQuery(
            `SELECT COUNT(*) AS total FROM tr_purchase_request pr ${where}`,
            params
        );
        const total = Number(countRows[0].total);

        const data = await safeQuery(
            `SELECT pr.*, s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    COALESCE((SELECT SUM(p.nominal_bayar)
                              FROM tr_purchase_request_payment p
                              WHERE p.pr_id = pr.pr_id), 0) AS total_paid,
                    (SELECT GROUP_CONCAT(mc.classification_name ORDER BY mc.classification_name SEPARATOR ', ')
                     FROM tr_purchase_request_classification prc
                     JOIN mst_purchase_classification mc ON mc.id = prc.classification_id
                     WHERE prc.pr_id = pr.pr_id) AS classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_satuan  s ON s.satuan_id  = pr.satuan_id
             LEFT JOIN mst_company c ON c.company_id = pr.company_id
             LEFT JOIN ${mstOutlet()}  o ON o.id         = pr.outlet_id
             ${where}
             ORDER BY pr.created_at DESC LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        res.json({ data, total, page, limit });
    } catch (err) {
        console.error("[listMy]", err);
        res.status(500).json({ message: "Gagal memuat data pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST se-DEPARTEMEN (semua pengajuan teman sedepartemen, untuk dashboard)
//
// Untuk Finance / GA: bisa override ?department_id=<id> untuk monitoring,
// atau ?department_id=all untuk semua departemen.
// ════════════════════════════════════════════════════════════════════════════
export const listDepartment = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        // Override departmen utk Finance/GA
        const requestedDeptIdRaw = req.query.department_id;
        let departmentId = me.department_id;
        let departmentName = me.department_name;
        let showAll = false;

        if (requestedDeptIdRaw === "all") {
            if (!canViewAllActivities(me)) {
                return res.status(403).json({ message: "Tidak diizinkan memonitor semua departemen" });
            }
            showAll = true;
            departmentId = null;
            departmentName = "Semua Departemen";
        } else if (requestedDeptIdRaw && Number(requestedDeptIdRaw) !== me.department_id) {
            if (!canViewAllActivities(me)) {
                return res.status(403).json({ message: "Tidak diizinkan memonitor departemen lain" });
            }
            const dRows = await safeQuery(
                `SELECT department_id, department_name FROM mst_department WHERE department_id = ?`,
                [Number(requestedDeptIdRaw)]
            );
            if (dRows.length) {
                departmentId   = dRows[0].department_id;
                departmentName = dRows[0].department_name;
            }
        }

        const page   = Math.max(1, parseInt(req.query.page) || 1);
        const limit  = (req.query.limit === "all" || req.query.limit === "ALL")
            ? 999999
            : Math.min(100, parseInt(req.query.limit) || 10);
        const offset = (page - 1) * limit;
        const search = req.query.search?.trim() || "";
        const status = req.query.status ? Number(req.query.status) : null;
        const type   = req.query.type?.trim() || "";

        // Jika tidak punya departemen, fallback ke milik sendiri agar tetap konsisten
        const conditions = ["pr.is_deleted = 0"];
        const params = [];
        if (showAll) {
            // tanpa filter departemen — semua pengajuan
        } else if (departmentId) {
            conditions.push("pr.department_id = ?");
            params.push(departmentId);
        } else {
            conditions.push("pr.employee_id = ?");
            params.push(employeeId);
        }

        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (status) { conditions.push("pr.status = ?"); params.push(status); }
        if (type)   { conditions.push("pr.type = ?");   params.push(type); }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        const countRows = await safeQuery(
            `SELECT COUNT(*) AS total
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee e ON e.employee_id = pr.employee_id
             ${where}`,
            params
        );
        const total = Number(countRows[0].total);

        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    COALESCE((SELECT SUM(p.nominal_bayar)
                              FROM tr_purchase_request_payment p
                              WHERE p.pr_id = pr.pr_id), 0) AS total_paid,
                    (SELECT GROUP_CONCAT(mc.classification_name ORDER BY mc.classification_name SEPARATOR ', ')
                     FROM tr_purchase_request_classification prc
                     JOIN mst_purchase_classification mc ON mc.id = prc.classification_id
                     WHERE prc.pr_id = pr.pr_id) AS classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at DESC
             LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        res.json({
            data,
            total,
            page,
            limit,
            department: { id: departmentId, name: departmentName },
        });
    } catch (err) {
        console.error("[listDepartment]", err);
        res.status(500).json({ message: "Gagal memuat data departemen" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST untuk Approval (supervisor / direktur)
// ════════════════════════════════════════════════════════════════════════════
export const listApproval = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const jobLevel = Number(me.job_level_id);
        // 1 = Direktur, 2 = Manager, 3 = Supervisor
        if (![1, 2, 3].includes(jobLevel)) {
            return res.status(403).json({ message: "Akses ditolak" });
        }

        const conditions = ["pr.is_deleted = 0"];
        const params = [];

        if (jobLevel === 3) {
            // Supervisor: lihat departemennya sendiri yang status 1
            conditions.push("pr.department_id = ?", "pr.status = 1");
            params.push(me.department_id);
            const type = req.query.type?.trim() || "";
            if (type) { conditions.push("pr.type = ?"); params.push(type); }
        } else if (jobLevel === 2) {
            // Manager: status 1 atau 2, hanya pengajuan biasa (bukan reimburse)
            conditions.push("pr.status IN (1, 2)", "pr.type = 'pengajuan'");
        } else {
            // Direktur (1): status 2, hanya pengajuan biasa (reimburse tidak ke Direktur manual)
            conditions.push("pr.status = 2", "pr.type = 'pengajuan'");
        }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;
        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT}
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at ASC`,
            params
        );

        res.json({ data });
    } catch (err) {
        console.error("[listApproval]", err);
        res.status(500).json({ message: "Gagal memuat data approval" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DETAIL
// ════════════════════════════════════════════════════════════════════════════
export const getDetail = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, e.job_level_id AS pengaju_job_level,
                    d.department_name, s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    bnk.bank_name, pc.classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e   ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d   ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s   ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c   ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o   ON o.id            = pr.outlet_id
             LEFT JOIN mst_bank       bnk ON bnk.bank_id     = pr.bank_id
             LEFT JOIN mst_purchase_classification pc ON pc.id = pr.classification_id
             WHERE pr.pr_id = ? AND pr.is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        const attachments = await safeQuery(
            `SELECT * FROM tr_purchase_request_attachment WHERE pr_id = ? ORDER BY uploaded_at ASC`,
            [id]
        );

        const logs = await safeQuery(
            `SELECT log_id, action, by_employee_id, by_name, note, logged_at
             FROM tr_purchase_request_log WHERE pr_id = ? ORDER BY logged_at ASC`,
            [id]
        );

        const classifications = await getClassificationsOfPr(id);
        const scope = await getScopesOfPr(id);
        const allocations = await getAllocationsOfPr(id);
        const items = await getPrItems(id);
        const gaItems = await getGaItems(id);

        res.json({
            data: {
                ...rows[0],
                classifications,
                classification_names: classifications.map(c => c.classification_name).join(", "),
                companies: scope.companies,
                outlets: scope.outlets,
                allocations,
                items,
                ga_items: gaItems,
            },
            attachments,
            logs,
        });
    } catch (err) {
        console.error("[getDetail]", err);
        res.status(500).json({ message: "Gagal memuat detail" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// CREATE
// ════════════════════════════════════════════════════════════════════════════
export const createPR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const type             = ["pengajuan", "reimburse"].includes(req.body.type) ? req.body.type : "pengajuan";
        const tanggalPengajuan = req.body.tanggal_pengajuan || todayWIB();

        // Multi kategori + multi outlet. Kolom lama diisi pilihan pertama.
        const scope = await resolveScopeSelection(
            req.body.company_ids ?? req.body.company_id,
            req.body.outlet_ids  ?? req.body.outlet_id
        );
        const { companyId, outletId } = primaryScope(scope);

        const namaBarang      = sanitize(req.body.nama_barang);
        const deskripsi       = sanitize(req.body.deskripsi);
        const merk            = titleCase(sanitize(req.body.merk));
        const qty             = Number(req.body.qty || 1);
        const satuanId        = req.body.satuan_id ? Number(req.body.satuan_id) : null;
        const estimasiHarga   = req.body.estimasi_harga ? Number(req.body.estimasi_harga) : null;
        const alasanPembelian = sanitize(req.body.alasan_pembelian);

        // Validasi
        if (!namaBarang)      return res.status(400).json({ message: "Nama barang wajib diisi" });
        if (!alasanPembelian) return res.status(400).json({ message: "Alasan pembelian wajib diisi" });
        if (!companyId)       return res.status(400).json({ message: "Kategori (company) wajib dipilih" });
        // Outlet tidak wajib diisi lagi untuk Waschen (company_id === 5)

        // Reimburse-only fields
        let bankId = null, nomorRekening = null, atasNama = null;
        if (type === "reimburse") {
            const rawBankName = sanitize(req.body.bank_name);
            if (rawBankName) {
                const bankNameTrim = rawBankName.trim();
                const bankRows = await safeQuery(
                    `SELECT bank_id FROM mst_bank WHERE TRIM(bank_name) = ? LIMIT 1`,
                    [bankNameTrim]
                );
                if (bankRows.length) {
                    bankId = bankRows[0].bank_id;
                } else {
                    const insBank = await safeQuery(
                        `INSERT INTO mst_bank (bank_name, is_active) VALUES (?, 1)`,
                        [bankNameTrim]
                    );
                    bankId = insBank.insertId;
                }
            } else {
                bankId = req.body.bank_id ? Number(req.body.bank_id) : (me.bank_id || null);
            }
            nomorRekening = sanitize(req.body.bank_account_number) || me.bank_account_number || null;
            atasNama      = titleCase(sanitize(req.body.atas_nama));
            if (!atasNama) return res.status(400).json({ message: "Atas Nama wajib diisi" });
        }

        const prCode = await generatePrCode(type);

        const jobLevel = Number(me.job_level_id);

        // Link referensi (opsional) — berlaku untuk reimburse maupun pengajuan
        const reqLinkUrl   = req.body.link_url   ? sanitize(req.body.link_url)   : null;
        const reqLinkTitle = req.body.link_title ? sanitize(req.body.link_title) : null;

        // ── FLOW REIMBURSE: tidak ada GA, tidak ada auto-approve SPV level ──────
        // Reimburse selalu mulai dari status 1 (menunggu SPV Departemen), kecuali
        // pengaju sendiri adalah SPV dept (job_level 3) → auto-approve SPV.
        if (type === "reimburse") {
            const autoSpvReimburse = jobLevel <= 3;
            const initialStatus    = autoSpvReimburse ? 2 : 1;

            const insertResult = await safeQuery(
                `INSERT INTO tr_purchase_request
                    (pr_code, type, employee_id, department_id, tanggal_pengajuan,
                     company_id, outlet_id,
                     nama_barang, deskripsi, merk, qty, satuan_id, estimasi_harga, alasan_pembelian,
                     bank_id, nomor_rekening, atas_nama,
                     vendor_mode, link_url, link_title,
                     status,
                     approved_spv_by, approved_spv_at)
                 VALUES (?, ?, ?, ?, ?,
                         ?, ?,
                         ?, ?, ?, ?, ?, ?, ?,
                         ?, ?, ?,
                         ?, ?, ?,
                         ?,
                         ?, ${autoSpvReimburse ? "NOW()" : "NULL"})`,
                [prCode, type, employeeId, me.department_id, tanggalPengajuan,
                 companyId, outletId,
                 namaBarang, deskripsi, merk, qty, satuanId, estimasiHarga, alasanPembelian,
                 bankId, nomorRekening, atasNama,
                 reqLinkUrl ? "link" : null, reqLinkUrl, reqLinkTitle,
                 initialStatus,
                 autoSpvReimburse ? employeeId : null]
            );
            const prId = insertResult.insertId;
            await syncScopes(prId, scope.companies, scope.outlets);

            const files = req.files || [];
            for (const file of files) {
                await safeQuery(
                    `INSERT INTO tr_purchase_request_attachment
                        (pr_id, file_path, original_name, mime_type, file_size_kb)
                     VALUES (?, ?, ?, ?, ?)`,
                    [prId, `purchase/${file.filename}`, file.originalname, file.mimetype, Math.round(file.size / 1024)]
                );
            }

            await writeLog(prId, "created", employeeId, me.full_name,
                `Reimburse dibuat & diajukan | Kategori: ${scopeLabel(scope)}`);
            if (autoSpvReimburse) {
                await writeLog(prId, "approved_spv", employeeId, me.full_name,
                    "Disetujui SPV Departemen (otomatis — pengaju adalah supervisor)");
            }
            return res.status(201).json({ message: "Reimburse berhasil dibuat", pr_id: prId, pr_code: prCode });
        }

        // ── FLOW PENGAJUAN BIASA ────────────────────────────────────────────────
        const linkUrl   = reqLinkUrl;
        const linkTitle = reqLinkTitle;
        let vendorMode  = linkUrl ? "link" : null;
        let vendorSource = null;
        let vendorName  = null;
        let vendorId    = null;
        const isGAUser  = isGA(me.position_name);
        const isFinanceUser = isFinance(me.position_name);

        // ── GA-specific flow: rutin/tidak_rutin + GA fills own fields ────────
        let gaRutin    = null;
        let gaQtyVal   = null;
        let gaMerkVal  = null;
        let gaNoteVal  = null;
        let autoApproveSpv = jobLevel <= 3;
        let initialStatus;
        let isRutin = false;
        // Default: butuh GA (1). Hanya Finance yang boleh set 0.
        let requiresGa = 1;
        let skipGaByFinance = false;

        // Item inventori pilihan GA (opsional) — isian awal form bayar Finance
        const gaItems = isGAUser && type === "pengajuan" ? await parseGaItemsInput(req.body.ga_items) : { rows: null, error: null };
        if (gaItems.error) return res.status(400).json({ message: gaItems.error });

        if (isGAUser && type === "pengajuan") {
            gaRutin = ["rutin", "tidak_rutin"].includes(req.body.is_routine) ? req.body.is_routine : null;
            if (!gaRutin) {
                return res.status(400).json({ message: "Pilih jenis pengajuan Rutin atau Tidak Rutin" });
            }

            isRutin = gaRutin === "rutin";

            // GA fills GA fields directly at submission
            gaQtyVal  = req.body.ga_qty ? Number(req.body.ga_qty) : qty;
            gaMerkVal = req.body.ga_merk ? titleCase(sanitize(req.body.ga_merk)) : (merk || null);
            gaNoteVal = req.body.ga_note ? sanitize(req.body.ga_note) : null;

            // Vendor mode untuk GA: vendor / link / offline
            const gaVendorMode = req.body.vendor_mode;
            if (gaVendorMode) {
                vendorMode = gaVendorMode;
                if (gaVendorMode === "vendor") {
                    vendorId   = req.body.vendor_id ? Number(req.body.vendor_id) : null;
                    vendorSource = vendorId ? normalizeVendorSource(req.body.vendor_source) : null;
                    vendorName = req.body.vendor ? titleCase(sanitize(req.body.vendor)) : null;
                    if (vendorId && !vendorName) {
                        vendorName = (await getVendor(vendorSource, vendorId))?.nama_vendor || null;
                    }
                    if (!vendorName && !vendorId) {
                        return res.status(400).json({ message: "Nama vendor wajib diisi atau pilih dari daftar" });
                    }
                } else if (gaVendorMode === "link") {
                    if (!linkUrl) return res.status(400).json({ message: "Link URL wajib diisi" });
                    if (!linkTitle) return res.status(400).json({ message: "Judul link wajib diisi" });
                } else if (gaVendorMode === "offline") {
                    const offlineDesc = sanitize(req.body.offline_desc);
                    if (!offlineDesc) {
                        return res.status(400).json({ message: "Keterangan offline wajib diisi (contoh: Supermarket, Foto Kopi Cendikia)" });
                    }
                    vendorName = offlineDesc; // reuse vendor field
                }
            }

            if (isRutin) {
                // GA Rutin: skip SPV dept → status 4 langsung
                initialStatus = 4;
            } else {
                // GA Tidak Rutin: butuh approval SPV dept → status 1
                initialStatus = 1;
            }
        } else {
            // Non-GA flow — Finance boleh pilih skip GA
            if (isFinanceUser && type === "pengajuan") {
                const rawReqGa = req.body.requires_ga;
                requiresGa = (rawReqGa === 0 || rawReqGa === "0") ? 0 : 1;
                skipGaByFinance = requiresGa === 0;

                // Finance yang skip GA boleh isi vendor sendiri (opsional)
                const finVendorMode = req.body.vendor_mode;
                if (skipGaByFinance && finVendorMode) {
                    vendorMode = finVendorMode;
                    if (finVendorMode === "vendor") {
                        vendorId   = req.body.vendor_id ? Number(req.body.vendor_id) : null;
                    vendorSource = vendorId ? normalizeVendorSource(req.body.vendor_source) : null;
                        vendorName = req.body.vendor ? titleCase(sanitize(req.body.vendor)) : null;
                        if (vendorId && !vendorName) {
                            vendorName = (await getVendor(vendorSource, vendorId))?.nama_vendor || null;
                        }
                    } else if (finVendorMode === "offline") {
                        const offlineDesc = sanitize(req.body.offline_desc);
                        if (offlineDesc) vendorName = offlineDesc;
                    }
                    // link mode: linkUrl/linkTitle sudah dari body
                }
            }

            if (skipGaByFinance) {
                // Skip GA: SPV Finance approve = cukup → langsung antrian pembayaran (5)
                // Tidak lewat status 4 (Finance review) agar tidak double-approve Finance
                initialStatus = autoApproveSpv ? 5 : 1;
            } else if (autoApproveSpv) {
                initialStatus = 2;
            } else {
                initialStatus = 1;
            }
        }

        const insertResult = await safeQuery(
            `INSERT INTO tr_purchase_request
                (pr_code, type, is_routine, requires_ga, employee_id, department_id, tanggal_pengajuan,
                 company_id, outlet_id,
                 nama_barang, deskripsi, merk, qty, satuan_id, estimasi_harga, alasan_pembelian,
                 bank_id, nomor_rekening, atas_nama,
                 vendor_mode, vendor, vendor_id, vendor_source, link_url, link_title,
                 status,
                 approved_spv_by, approved_spv_at,
                 approved_ga_by, approved_ga_at,
                 approved_finance_by, approved_finance_at,
                 approved_bod_by, approved_bod_at,
                 ga_qty, ga_merk, ga_note)
             VALUES (?, ?, ?, ?, ?, ?, ?,
                     ?, ?,
                     ?, ?, ?, ?, ?, ?, ?,
                     ?, ?, ?,
                     ?, ?, ?, ?, ?, ?,
                     ?,
                     ?, ${isRutin || autoApproveSpv ? "NOW()" : "NULL"},
                     ?, ${isRutin ? "NOW()" : "NULL"},
                     ?, ${skipGaByFinance && autoApproveSpv ? "NOW()" : "NULL"},
                     ?, ${skipGaByFinance && autoApproveSpv ? "NOW()" : "NULL"},
                     ?, ?, ?)`,
            [prCode, type, gaRutin, requiresGa, employeeId, me.department_id, tanggalPengajuan,
             companyId, outletId,
             namaBarang, deskripsi, merk, qty, satuanId, estimasiHarga, alasanPembelian,
             null, null, null,
             vendorMode, vendorName, vendorId, vendorSource, linkUrl, linkTitle,
             initialStatus,
             (isRutin || autoApproveSpv) ? employeeId : null,
             isRutin ? employeeId : null,
             (skipGaByFinance && autoApproveSpv) ? employeeId : null,
             (skipGaByFinance && autoApproveSpv) ? 2 : null,
             gaQtyVal, gaMerkVal, gaNoteVal]
        );

        const prId = insertResult.insertId;
        await syncScopes(prId, scope.companies, scope.outlets);

        const files = req.files || [];
        for (const file of files) {
            await safeQuery(
                `INSERT INTO tr_purchase_request_attachment
                    (pr_id, file_path, original_name, mime_type, file_size_kb)
                 VALUES (?, ?, ?, ?, ?)`,
                [prId, `purchase/${file.filename}`, file.originalname, file.mimetype, Math.round(file.size / 1024)]
            );
        }

        if (gaItems.rows?.length) await syncGaItems(prId, gaItems.rows, employeeId);

        await writeLog(prId, "created", employeeId, me.full_name,
            (skipGaByFinance
                ? "Pengajuan dibuat & diajukan (Finance — tanpa approval GA)"
                : "Pengajuan dibuat & diajukan") + ` | Kategori: ${scopeLabel(scope)}`
            + (gaItems.rows?.length ? ` | Item inventori: ${formatPrItemsLabel(gaItems.rows)}` : ""));

        if (isRutin) {
            await writeLog(prId, "approved_spv", employeeId, me.full_name,
                "Disetujui SPV Departemen (otomatis — GA rutin)");
            await writeLog(prId, "approved_ga", employeeId, me.full_name,
                "GA mengisi data langsung — PR siap ke Finance");
        } else if (isGAUser && gaRutin === "tidak_rutin") {
            await writeLog(prId, "ga_filled", employeeId, me.full_name,
                "GA mengisi data langsung, menunggu approval SPV Departemen");
        } else if (skipGaByFinance && autoApproveSpv) {
            await writeLog(prId, "approved_spv", employeeId, me.full_name,
                "Disetujui supervisor (otomatis — pengaju adalah supervisor)");
            await writeLog(prId, "skip_ga", employeeId, me.full_name,
                "Skip approval GA — dipilih Finance");
            await writeLog(prId, "approved_finance", employeeId, me.full_name,
                "Disetujui SPV Finance (otomatis — pengaju SPV Finance, langsung antrian pembayaran)");
            const dirRows = await safeQuery(`SELECT full_name FROM mst_employee WHERE employee_id = 2 LIMIT 1`);
            const dirName = dirRows.length ? dirRows[0].full_name : "Direktur";
            await writeLog(prId, "approved_bod", 2, dirName,
                "Disetujui Direktur (otomatis — Finance skip GA)");
        } else if (autoApproveSpv) {
            await writeLog(prId, "approved_spv", employeeId, me.full_name,
                "Disetujui supervisor (otomatis — pengaju adalah supervisor)");
        }

        res.status(201).json({ message: "Pengajuan berhasil dibuat", pr_id: prId, pr_code: prCode });
    } catch (err) {
        console.error("[createPR]", err);
        res.status(500).json({ message: "Gagal membuat pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// UPDATE  (hanya pengaju, ketika status IN (1, 2, 9), atau GA kapan pun < 5)
// ════════════════════════════════════════════════════════════════════════════
export const updatePR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        const { id } = req.params;

        const existing = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!existing.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const row = existing[0];
        if (row.employee_id !== employeeId) return res.status(403).json({ message: "Tidak diizinkan" });

        // GA can edit at any status < 5 (before Finance approve)
        const isGAUser = isGA(me.position_name);
        let gaItemsUpd = { rows: null, error: null };
        if (isGAUser) {
            if (Number(row.status) >= 5) {
                return res.status(400).json({ message: "Pengajuan sudah diproses Finance, tidak bisa diedit" });
            }
            gaItemsUpd = await parseGaItemsInput(req.body.ga_items);
            if (gaItemsUpd.error) return res.status(400).json({ message: gaItemsUpd.error });
        } else {
            if (![1, 2, 9].includes(Number(row.status))) {
                return res.status(400).json({ message: "Pengajuan pada status ini tidak bisa diedit" });
            }
        }

        const type             = ["pengajuan", "reimburse"].includes(req.body.type) ? req.body.type : row.type;
        const tanggalPengajuan = req.body.tanggal_pengajuan || row.tanggal_pengajuan;

        const scope = await resolveScopeSelection(
            req.body.company_ids ?? req.body.company_id,
            req.body.outlet_ids  ?? req.body.outlet_id
        );
        const { companyId, outletId } = primaryScope(scope);

        const namaBarang      = sanitize(req.body.nama_barang);
        const deskripsi       = sanitize(req.body.deskripsi);
        const merk            = titleCase(sanitize(req.body.merk));
        const qty             = Number(req.body.qty || 1);
        const satuanId        = req.body.satuan_id ? Number(req.body.satuan_id) : null;
        const estimasiHarga   = req.body.estimasi_harga ? Number(req.body.estimasi_harga) : null;
        const alasanPembelian = sanitize(req.body.alasan_pembelian);

        if (!namaBarang)      return res.status(400).json({ message: "Nama barang wajib diisi" });
        if (!alasanPembelian) return res.status(400).json({ message: "Alasan pembelian wajib diisi" });
        if (!companyId)       return res.status(400).json({ message: "Kategori (company) wajib dipilih" });
        // Outlet tidak wajib diisi lagi untuk Waschen (company_id === 5)

        let bankId = null, nomorRekening = null, atasNama = null;
        if (type === "reimburse") {
            const rawBankName = sanitize(req.body.bank_name);
            if (rawBankName) {
                const bankNameTrim = rawBankName.trim();
                const bankRows = await safeQuery(
                    `SELECT bank_id FROM mst_bank WHERE TRIM(bank_name) = ? LIMIT 1`,
                    [bankNameTrim]
                );
                if (bankRows.length) {
                    bankId = bankRows[0].bank_id;
                } else {
                    const insBank = await safeQuery(
                        `INSERT INTO mst_bank (bank_name, is_active) VALUES (?, 1)`,
                        [bankNameTrim]
                    );
                    bankId = insBank.insertId;
                }
            } else {
                bankId = req.body.bank_id ? Number(req.body.bank_id) : (me.bank_id || null);
            }
            nomorRekening = sanitize(req.body.bank_account_number) || me.bank_account_number || null;
            atasNama      = titleCase(sanitize(req.body.atas_nama));
            if (!atasNama) return res.status(400).json({ message: "Atas Nama wajib diisi" });
        }

        // Link referensi (opsional, diisi karyawan)
        const linkUrl   = req.body.link_url   ? sanitize(req.body.link_url)   : null;
        const linkTitle = req.body.link_title  ? sanitize(req.body.link_title) : null;
        let vendorMode = linkUrl ? "link" : null;

        // Handle is_routine update for GA
        let gaRutin = row.is_routine;
        if (isGAUser && ["rutin", "tidak_rutin"].includes(req.body.is_routine)) {
            gaRutin = req.body.is_routine;
        }

        // Finance: update requires_ga (1 = butuh GA, 0 = skip)
        const isFinanceUser = isFinance(me.position_name);
        let requiresGa = Number(row.requires_ga) === 0 ? 0 : 1;
        // Diajukan ulang setelah ditolak (pengaju non-Finance): pilihan "skip GA" SPV sebelumnya di-reset,
        // alur diulang dari awal (SPV memutuskan lagi saat approve)
        if (Number(row.status) === 9 && !isFinanceUser && row.is_routine !== "tidak_rutin") requiresGa = 1;
        if (isFinanceUser && type === "pengajuan" && req.body.requires_ga != null && req.body.requires_ga !== "") {
            const rawReqGa = req.body.requires_ga;
            requiresGa = (rawReqGa === 0 || rawReqGa === "0") ? 0 : 1;
        }

        // GA fields — only GA can update these
        let gaQtyVal   = row.ga_qty;
        let gaMerkVal  = row.ga_merk;
        let gaNoteVal  = row.ga_note;
        let vendorName = row.vendor;
        let vendorId   = row.vendor_id;
        let vendorSource = row.vendor_source ?? null;
        let vendorModeNew = row.vendor_mode;

        if (isGAUser || (isFinanceUser && requiresGa === 0)) {
            const gaVendorMode = req.body.vendor_mode;
            if (gaVendorMode) {
                vendorModeNew = gaVendorMode;
                if (gaVendorMode === "vendor") {
                    vendorId   = req.body.vendor_id ? Number(req.body.vendor_id) : null;
                    vendorSource = vendorId ? normalizeVendorSource(req.body.vendor_source) : null;
                    vendorName = req.body.vendor ? titleCase(sanitize(req.body.vendor)) : null;
                    if (vendorId && !vendorName) {
                        vendorName = (await getVendor(vendorSource, vendorId))?.nama_vendor || null;
                    }
                } else if (gaVendorMode === "offline") {
                    const offlineDesc = sanitize(req.body.offline_desc);
                    if (offlineDesc) vendorName = offlineDesc;
                } else if (gaVendorMode === "link") {
                    vendorModeNew = "link";
                }
            }

            // GA can update ga_qty, ga_merk, ga_note
            if (isGAUser) {
                if (req.body.ga_qty != null) gaQtyVal = Number(req.body.ga_qty);
                if (req.body.ga_merk) gaMerkVal = titleCase(sanitize(req.body.ga_merk));
                if (req.body.ga_note != null) gaNoteVal = sanitize(req.body.ga_note);
            }
        }

        // jika sebelumnya rejected, set kembali ke 1
        // Finance skip GA + rejected: re-submit → langsung antrian bayar jika SPV
        let newStatus = Number(row.status) === 9 ? 1 : row.status;
        let setFinanceStamp = false;
        if (Number(row.status) === 9 && isFinanceUser && requiresGa === 0) {
            const jobLevel = Number(me.job_level_id);
            if (jobLevel <= 3) {
                newStatus = 5;
                setFinanceStamp = true;
            } else {
                newStatus = 1;
            }
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET
                type = ?, is_routine = ?, requires_ga = ?, tanggal_pengajuan = ?, company_id = ?, outlet_id = ?,
                nama_barang = ?, deskripsi = ?, merk = ?, qty = ?, satuan_id = ?,
                estimasi_harga = ?, alasan_pembelian = ?,
                bank_id = ?, nomor_rekening = ?, atas_nama = ?,
                vendor_mode = ?, vendor = ?, vendor_id = ?, vendor_source = ?, link_url = ?, link_title = ?,
                ga_qty = ?, ga_merk = ?, ga_note = ?,
                status = ?, rejection_reason = NULL, rejected_at = NULL, rejected_by = NULL,
                ${setFinanceStamp ? `
                approved_spv_by = ?, approved_spv_at = NOW(),
                approved_finance_by = ?, approved_finance_at = NOW(),
                approved_bod_by = 2, approved_bod_at = NOW(),
                ` : ""}
                updated_at = NOW()
             WHERE pr_id = ?`,
            [type, gaRutin, requiresGa, tanggalPengajuan, companyId, outletId,
             namaBarang, deskripsi, merk, qty, satuanId, estimasiHarga, alasanPembelian,
             bankId, nomorRekening, atasNama,
             vendorModeNew || vendorMode, vendorName, vendorId, vendorId ? vendorSource : null, linkUrl, linkTitle,
             gaQtyVal, gaMerkVal, gaNoteVal,
             newStatus,
             ...(setFinanceStamp ? [employeeId, employeeId] : []),
             id]
        );

        await syncScopes(id, scope.companies, scope.outlets);

        // tambah lampiran baru
        const files = req.files || [];
        for (const file of files) {
            await safeQuery(
                `INSERT INTO tr_purchase_request_attachment
                    (pr_id, file_path, original_name, mime_type, file_size_kb)
                 VALUES (?, ?, ?, ?, ?)`,
                [id, `purchase/${file.filename}`, file.originalname, file.mimetype, Math.round(file.size / 1024)]
            );
        }

        if (gaItemsUpd.rows) await syncGaItems(id, gaItemsUpd.rows, employeeId);

        await writeLog(id, "updated", employeeId, me?.full_name,
            `Pengajuan diperbarui | Kategori: ${scopeLabel(scope)}`
            + (gaItemsUpd.rows ? ` | Item inventori: ${formatPrItemsLabel(gaItemsUpd.rows) || "-"}` : ""));

        res.json({ message: "Pengajuan berhasil diperbarui" });
    } catch (err) {
        console.error("[updatePR]", err);
        res.status(500).json({ message: "Gagal memperbarui pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DELETE  (soft delete — hanya pengaju, status IN (1, 2, 9), atau GA kapan pun < 5)
// ════════════════════════════════════════════════════════════════════════════
export const deletePR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT employee_id, status FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        const me = await fetchEmployee(employeeId);
        const isGAUser = isGA(me?.position_name);

        // GA dapat menghapus kapan pun selama status < 5
        if (isGAUser) {
            if (Number(rows[0].status) >= 5) {
                return res.status(400).json({ message: "Pengajuan sudah diproses Finance, tidak bisa dihapus" });
            }
        } else {
            if (rows[0].employee_id !== employeeId) return res.status(403).json({ message: "Tidak diizinkan" });
            if (![1, 2, 9].includes(Number(rows[0].status))) {
                return res.status(400).json({ message: "Pengajuan pada status ini tidak bisa dihapus" });
            }
        }

        await safeQuery(`UPDATE tr_purchase_request SET is_deleted = 1, updated_at = NOW() WHERE pr_id = ?`, [id]);
        await writeLog(id, "deleted", employeeId, me?.full_name, "Pengajuan dihapus");

        res.json({ message: "Pengajuan berhasil dihapus" });
    } catch (err) {
        console.error("[deletePR]", err);
        res.status(500).json({ message: "Gagal menghapus pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DELETE ATTACHMENT (pengaju status IN (1,2,9) — atau Finance kapan pun)
// ════════════════════════════════════════════════════════════════════════════
export const deleteAttachment = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const { attachmentId } = req.params;
        const att = await safeQuery(
            `SELECT a.*, pr.employee_id, pr.status, pr.type
             FROM tr_purchase_request_attachment a
             JOIN tr_purchase_request pr ON pr.pr_id = a.pr_id
             WHERE a.attachment_id = ?`,
            [attachmentId]
        );
        if (!att.length) return res.status(404).json({ message: "Lampiran tidak ditemukan" });
        const row = att[0];

        const me = await fetchEmployee(employeeId);
        const financeAccess = isFinance(me?.position_name);
        const gaAccess = canGAEdit(me, row);
        if (!financeAccess && !gaAccess) {
            if (row.employee_id !== employeeId) return res.status(403).json({ message: "Tidak diizinkan" });
            if (![1, 2, 9].includes(Number(row.status))) {
                return res.status(400).json({ message: "Tidak bisa menghapus lampiran pada status ini" });
            }
        }

        removeAssetFile(row.file_path);

        await safeQuery(`DELETE FROM tr_purchase_request_attachment WHERE attachment_id = ?`, [attachmentId]);
        if (financeAccess || gaAccess) {
            await writeLog(row.pr_id, "updated", employeeId, me?.full_name,
                `Lampiran dihapus oleh ${financeAccess ? "Finance" : "GA"}: ${row.original_name || row.file_path}`);
        }
        res.json({ message: "Lampiran dihapus" });
    } catch (err) {
        console.error("[deleteAttachment]", err);
        res.status(500).json({ message: "Gagal menghapus lampiran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// ADD ATTACHMENT (Finance — tambah/ganti lampiran pada pengajuan apa pun)
// ════════════════════════════════════════════════════════════════════════════
export const addAttachments = async (req, res) => {
    const files = req.files || [];
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        const financeAccess = !!me && isFinance(me.position_name);
        if (!me || (!financeAccess && !isGA(me.position_name))) {
            files.forEach(f => removeAssetFile(`purchase/${f.filename}`));
            return res.status(403).json({ message: "Akses ditolak: hanya Finance / GA" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT pr_id, status, type FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) {
            files.forEach(f => removeAssetFile(`purchase/${f.filename}`));
            return res.status(404).json({ message: "Data tidak ditemukan" });
        }
        // GA: tambah lampiran pada pengajuan (non-reimburse) yang tidak ditolak
        if (!financeAccess && (rows[0].type === "reimburse" || Number(rows[0].status) === 9)) {
            files.forEach(f => removeAssetFile(`purchase/${f.filename}`));
            return res.status(400).json({ message: "Tidak bisa menambah lampiran pada pengajuan ini" });
        }
        if (!files.length) return res.status(400).json({ message: "Tidak ada file yang diunggah" });

        for (const f of files) {
            await safeQuery(
                `INSERT INTO tr_purchase_request_attachment
                    (pr_id, file_path, original_name, mime_type, file_size_kb)
                 VALUES (?, ?, ?, ?, ?)`,
                [id, `purchase/${f.filename}`, f.originalname, f.mimetype, Math.round(f.size / 1024)]
            );
        }

        await writeLog(id, "updated", employeeId, me.full_name,
            `Lampiran ditambahkan oleh ${financeAccess ? "Finance" : "GA"} (${files.length} file)`);

        res.json({ message: "Lampiran ditambahkan" });
    } catch (err) {
        console.error("[addAttachments]", err);
        files.forEach(f => removeAssetFile(`purchase/${f.filename}`));
        res.status(500).json({ message: "Gagal menambah lampiran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// UPDATE HEADER (Finance — koreksi pengaju / departemen / kategori / outlet)
// ════════════════════════════════════════════════════════════════════════════
export const updateHeaderInfo = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        const financeAccess = !!me && isFinance(me.position_name);
        if (!me || (!financeAccess && !isGA(me.position_name))) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance / GA" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT}
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             WHERE pr.pr_id = ? AND pr.is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];
        if (!financeAccess && !canGAEdit(me, pr)) {
            return res.status(400).json({ message: "Pengajuan sudah diproses Finance, tidak bisa diedit GA" });
        }

        const newEmployeeId = req.body.employee_id ? Number(req.body.employee_id) : null;
        if (!newEmployeeId) return res.status(400).json({ message: "Pengaju wajib dipilih" });

        const scope = await resolveScopeSelection(
            req.body.company_ids ?? req.body.company_id,
            req.body.outlet_ids  ?? req.body.outlet_id
        );
        if (!scope.companies.length) return res.status(400).json({ message: "Kategori wajib dipilih" });
        const { companyId, outletId } = primaryScope(scope);

        const empRows = await safeQuery(
            `SELECT e.employee_id, e.full_name, e.department_id, d.department_name
             FROM mst_employee e
             LEFT JOIN mst_department d ON d.department_id = e.department_id
             WHERE e.employee_id = ? AND e.is_deleted = 0 LIMIT 1`,
            [newEmployeeId]
        );
        if (!empRows.length) return res.status(400).json({ message: "Pengaju tidak valid" });
        const emp = empRows[0];

        // Departemen mengikuti karyawan (single source of truth)
        const departmentId = emp.department_id;

        await safeQuery(
            `UPDATE tr_purchase_request SET
                employee_id = ?, department_id = ?, company_id = ?, outlet_id = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [newEmployeeId, departmentId, companyId, outletId, id]
        );
        await syncScopes(id, scope.companies, scope.outlets);

        await writeLog(id, "updated", employeeId, me.full_name,
            `Data pengajuan dikoreksi oleh ${financeAccess ? "Finance" : "GA"} | ` +
            `Pengaju: ${pr.pengaju_name || "—"} -> ${emp.full_name} | ` +
            `Departemen: ${pr.department_name || "—"} -> ${emp.department_name || "—"} | ` +
            `Kategori: ${pr.company_name || "—"} -> ${scope.companies.map(c => c.company_name).join(", ")} | ` +
            `Outlet: ${pr.outlet_name || "—"} -> ${scope.outlets.map(o => o.full_name).join(", ") || "—"}`);

        res.json({ message: "Data pengajuan berhasil diperbarui" });
    } catch (err) {
        console.error("[updateHeaderInfo]", err);
        res.status(500).json({ message: "Gagal memperbarui data pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// UPDATE ITEM (GA — koreksi barang / qty / satuan / estimasi / alasan, status < 5)
// ════════════════════════════════════════════════════════════════════════════
export const updateItemInfo = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me || !isGA(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya General Affair" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT pr.*, s.satuan_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_satuan s ON s.satuan_id = pr.satuan_id
             WHERE pr.pr_id = ? AND pr.is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];
        if (!canGAEdit(me, pr)) {
            return res.status(400).json({ message: "Pengajuan sudah diproses Finance, tidak bisa diedit GA" });
        }

        const namaBarang      = sanitize(req.body.nama_barang);
        const deskripsi       = sanitize(req.body.deskripsi);
        const merk            = titleCase(sanitize(req.body.merk));
        const qty             = Number(req.body.qty);
        const satuanId        = req.body.satuan_id ? Number(req.body.satuan_id) : null;
        const estimasiHarga   = req.body.estimasi_harga ? Number(req.body.estimasi_harga) : null;
        const alasanPembelian = sanitize(req.body.alasan_pembelian);

        if (!namaBarang)      return res.status(400).json({ message: "Nama barang wajib diisi" });
        if (!(qty > 0))       return res.status(400).json({ message: "Jumlah harus lebih dari 0" });
        if (!alasanPembelian) return res.status(400).json({ message: "Alasan pembelian wajib diisi" });
        if (estimasiHarga != null && !(estimasiHarga >= 0)) {
            return res.status(400).json({ message: "Estimasi harga tidak valid" });
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET
                nama_barang = ?, deskripsi = ?, merk = ?, qty = ?, satuan_id = ?,
                estimasi_harga = ?, alasan_pembelian = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [namaBarang, deskripsi, merk, qty, satuanId, estimasiHarga, alasanPembelian, id]
        );

        // Catat hanya field yang berubah
        const fmt = (v) => (v == null || v === "" ? "—" : String(v));
        const changes = [];
        if (fmt(pr.nama_barang) !== fmt(namaBarang)) changes.push(`Nama: ${fmt(pr.nama_barang)} -> ${namaBarang}`);
        if (fmt(pr.merk) !== fmt(merk)) changes.push(`Merk: ${fmt(pr.merk)} -> ${fmt(merk)}`);
        if (Number(pr.qty) !== qty) changes.push(`Qty: ${Number(pr.qty)} -> ${qty}`);
        if ((pr.satuan_id || null) !== satuanId) changes.push("Satuan diubah");
        if ((pr.estimasi_harga == null ? null : Number(pr.estimasi_harga)) !== estimasiHarga) {
            changes.push(`Estimasi: ${fmt(pr.estimasi_harga == null ? null : Number(pr.estimasi_harga))} -> ${fmt(estimasiHarga)}`);
        }
        if (fmt(pr.deskripsi) !== fmt(deskripsi)) changes.push("Deskripsi diubah");
        if (fmt(pr.alasan_pembelian) !== fmt(alasanPembelian)) changes.push("Alasan pembelian diubah");

        await writeLog(id, "updated", employeeId, me.full_name,
            `Detail barang dikoreksi oleh GA${changes.length ? ` | ${changes.join(" | ")}` : ""}`);

        res.json({ message: "Detail barang berhasil diperbarui" });
    } catch (err) {
        console.error("[updateItemInfo]", err);
        res.status(500).json({ message: "Gagal memperbarui detail barang" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// APPROVE  (supervisor / direktur)
// ════════════════════════════════════════════════════════════════════════════
export const approvePR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        const jobLevel = Number(me.job_level_id);

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        // Supervisor → approve status 1 → status 2 (hanya untuk dept yang sama)
        // Berlaku untuk pengajuan maupun reimburse
        if (jobLevel === 3) {
            if (pr.department_id !== me.department_id)
                return res.status(403).json({ message: "Hanya supervisor departemen terkait yang bisa approve" });
            if (Number(pr.status) !== 1)
                return res.status(400).json({ message: "Pengajuan ini tidak menunggu approval supervisor" });

            const spvNote = req.body.spv_note ? sanitize(req.body.spv_note) : null;

            // SPV departemen menentukan skip GA (hanya pengajuan biasa yang belum diset skip GA oleh Finance)
            const spvSkipGa = pr.type === "pengajuan" && !pr.is_routine && Number(pr.requires_ga) !== 0
                && (req.body.requires_ga === 0 || req.body.requires_ga === "0");

            // ── Finance skip GA: SPV Finance approve → langsung status 5 (antrian bayar) ──
            // SPV dept = SPV Finance, jadi tidak perlu approve Finance kedua kali.
            // HANYA bila yang approve memang SPV Finance — requires_ga = 0 juga bisa berasal dari
            // pilihan "skip GA" SPV departemen lain (mis. HR); itu tetap wajib ACC SPV Finance.
            if (Number(pr.requires_ga) === 0 && isFinance(me.position_name)) {
                await safeQuery(
                    `UPDATE tr_purchase_request SET
                        status = 5,
                        approved_spv_by = ?, approved_spv_at = NOW(),
                        spv_note = ?,
                        approved_finance_by = ?, approved_finance_at = NOW(),
                        approved_bod_by = 2, approved_bod_at = NOW(),
                        updated_at = NOW()
                     WHERE pr_id = ?`,
                    [employeeId, spvNote, employeeId, id]
                );
                const logNote = spvNote
                    ? `Disetujui SPV Finance | Catatan: ${spvNote} — langsung antrian pembayaran (skip GA)`
                    : "Disetujui SPV Finance — langsung antrian pembayaran (skip GA)";
                await writeLog(id, "approved_spv", employeeId, me.full_name, logNote);
                await writeLog(id, "skip_ga", employeeId, me.full_name,
                    "Skip approval GA — dipilih Finance saat pengajuan");
                await writeLog(id, "approved_finance", employeeId, me.full_name,
                    "Disetujui SPV Finance (bersamaan SPV dept) — menunggu pembayaran");
                const dirRows = await safeQuery(`SELECT full_name FROM mst_employee WHERE employee_id = 2 LIMIT 1`);
                const dirName = dirRows.length ? dirRows[0].full_name : "Direktur";
                await writeLog(id, "approved_bod", 2, dirName,
                    "Disetujui Direktur (otomatis — Finance skip GA)");
                return res.json({ message: "Pengajuan disetujui — langsung masuk antrian pembayaran" });
            }

            // ── Sudah skip GA (requires_ga = 0) tapi SPV bukan Finance → status 4, tetap ACC SPV Finance ──
            if (Number(pr.requires_ga) === 0 && pr.type === "pengajuan") {
                await safeQuery(
                    `UPDATE tr_purchase_request SET status = 4, approved_spv_by = ?, approved_spv_at = NOW(),
                        spv_note = ?, updated_at = NOW()
                     WHERE pr_id = ?`,
                    [employeeId, spvNote, id]
                );
                await writeLog(id, "approved_spv", employeeId, me.full_name,
                    spvNote ? `Disetujui SPV Departemen | Catatan: ${spvNote} — skip GA` : "Disetujui SPV Departemen — skip GA");
                return res.json({ message: "Pengajuan disetujui — skip GA, lanjut ke approval SPV Finance" });
            }

            // ── SPV memilih skip GA: lewati review GA → status 4 (tinggal approve SPV Finance) ──
            if (spvSkipGa) {
                await safeQuery(
                    `UPDATE tr_purchase_request SET status = 4, requires_ga = 0, approved_spv_by = ?, approved_spv_at = NOW(),
                        spv_note = ?, updated_at = NOW()
                     WHERE pr_id = ?`,
                    [employeeId, spvNote, id]
                );
                const logNote = spvNote
                    ? `Disetujui SPV Departemen | Catatan: ${spvNote} — skip GA`
                    : "Disetujui SPV Departemen — skip GA";
                await writeLog(id, "approved_spv", employeeId, me.full_name, logNote);
                await writeLog(id, "skip_ga", employeeId, me.full_name, "Skip approval GA — dipilih SPV saat approve");
                return res.json({ message: "Pengajuan disetujui — skip GA, lanjut ke approval SPV Finance" });
            }

            // ── GA Tidak Rutin: SPV Dept approve → langsung status 4 (PR Ready) ──
            // karena GA sudah mengisi semua data, tidak perlu GA review lagi
            if (pr.is_routine === "tidak_rutin") {
                await safeQuery(
                    `UPDATE tr_purchase_request SET status = 4, approved_spv_by = ?, approved_spv_at = NOW(),
                        spv_note = ?, updated_at = NOW()
                     WHERE pr_id = ?`,
                    [employeeId, spvNote, id]
                );
                const logNote = spvNote
                    ? `Disetujui SPV Departemen | Catatan: ${spvNote} — PR langsung ready (GA tidak rutin)`
                    : "Disetujui SPV Departemen — PR langsung ready (GA tidak rutin)";
                await writeLog(id, "approved_spv", employeeId, me.full_name, logNote);
                return res.json({ message: "Pengajuan disetujui — PR siap diproses Finance" });
            }

            // Normal flow: status 1 → 2
            await safeQuery(
                `UPDATE tr_purchase_request SET status = 2, approved_spv_by = ?, approved_spv_at = NOW(), spv_note = ?, updated_at = NOW()
                 WHERE pr_id = ?`,
                [employeeId, spvNote, id]
            );
            const logNote = spvNote ? `Disetujui SPV Departemen | Catatan: ${spvNote}` : "Disetujui SPV Departemen";
            await writeLog(id, "approved_spv", employeeId, me.full_name, logNote);
            return res.json({ message: "Pengajuan disetujui" });
        }

        // Direktur (1) atau Manager (2) → approve status 2 → status 3
        // Hanya untuk pengajuan biasa (reimburse tidak melewati BoD manual)
        // Jika Finance skip GA (requires_ga = 0) → langsung antrian pembayaran
        if (jobLevel === 1 || jobLevel === 2) {
            if (pr.type === "reimburse")
                return res.status(400).json({ message: "Reimburse tidak memerlukan approval Direktur manual" });
            if (Number(pr.status) !== 2)
                return res.status(400).json({ message: "Pengajuan ini tidak menunggu approval direktur" });

            if (Number(pr.requires_ga) === 0) {
                await safeQuery(
                    `UPDATE tr_purchase_request SET
                        status = 5,
                        approved_bod_by = ?, approved_bod_at = NOW(),
                        approved_finance_by = COALESCE(approved_finance_by, ?),
                        approved_finance_at = COALESCE(approved_finance_at, NOW()),
                        updated_at = NOW()
                     WHERE pr_id = ?`,
                    [employeeId, employeeId, id]
                );
                await writeLog(id, "approved_bod", employeeId, me.full_name,
                    "Disetujui direktur — langsung antrian pembayaran (Finance skip GA)");
                await writeLog(id, "skip_ga", employeeId, me.full_name,
                    "Skip approval GA — dipilih Finance saat pengajuan");
                return res.json({ message: "Pengajuan disetujui direktur — langsung masuk antrian pembayaran" });
            }

            await safeQuery(
                `UPDATE tr_purchase_request SET status = 3, approved_bod_by = ?, approved_bod_at = NOW(), updated_at = NOW()
                 WHERE pr_id = ?`,
                [employeeId, id]
            );
            await writeLog(id, "approved_bod", employeeId, me.full_name, "Disetujui direktur");
            return res.json({ message: "Pengajuan disetujui direktur" });
        }

        return res.status(403).json({ message: "Anda tidak memiliki hak approve" });
    } catch (err) {
        console.error("[approvePR]", err);
        res.status(500).json({ message: "Gagal approve pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// REJECT  (supervisor / direktur)
// ════════════════════════════════════════════════════════════════════════════
export const rejectPR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        const jobLevel = Number(me.job_level_id);

        const reason = sanitize(req.body.reason);
        if (!reason) return res.status(400).json({ message: "Alasan penolakan wajib diisi" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        if (jobLevel === 3) {
            if (pr.department_id !== me.department_id)
                return res.status(403).json({ message: "Tidak diizinkan" });
            if (Number(pr.status) !== 1)
                return res.status(400).json({ message: "Pengajuan tidak bisa ditolak pada status ini" });
        } else if (jobLevel === 1 || jobLevel === 2) {
            // Direktur/Manager hanya bisa reject pengajuan biasa, bukan reimburse
            if (pr.type === "reimburse")
                return res.status(403).json({ message: "Reimburse tidak diproses oleh Direktur" });
            if (![1, 2].includes(Number(pr.status)))
                return res.status(400).json({ message: "Pengajuan tidak bisa ditolak pada status ini" });
        } else {
            return res.status(403).json({ message: "Anda tidak memiliki hak menolak" });
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET status = 9, rejected_by = ?, rejected_at = NOW(),
                rejection_reason = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, reason, id]
        );
        await writeLog(id, "rejected", employeeId, me.full_name, reason);

        res.json({ message: "Pengajuan ditolak" });
    } catch (err) {
        console.error("[rejectPR]", err);
        res.status(500).json({ message: "Gagal menolak pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST ALL  (Finance / GA — seluruh pengajuan semua karyawan)
// ════════════════════════════════════════════════════════════════════════════
export const listAll = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!canViewAllActivities(me)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance / GA / BOD" });
        }

        const page   = Math.max(1, parseInt(req.query.page) || 1);
        const limit  = (req.query.limit === "all" || req.query.limit === "ALL")
            ? 999999
            : Math.min(100, parseInt(req.query.limit) || 20);
        const offset = (page - 1) * limit;
        const search = req.query.search?.trim() || "";
        const status = req.query.status ? Number(req.query.status) : null;
        const type   = req.query.type?.trim() || "";

        const conditions = ["pr.is_deleted = 0"];
        const params = [];

        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (status !== null) { conditions.push("pr.status = ?"); params.push(status); }
        if (type)            { conditions.push("pr.type = ?");   params.push(type); }

        const paymentMethod = req.query.payment_method?.trim() || "";
        if (paymentMethod)   { conditions.push("pr.payment_method = ?"); params.push(paymentMethod); }

        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const deptId = req.query.department_id ? Number(req.query.department_id) : null;
        if (deptId) {
            conditions.push("pr.department_id = ?");
            params.push(deptId);
        }
        applyCompanyFilter(conditions, params, req);

        const where = `WHERE ${conditions.join(" AND ")}`;

        const countRows = await safeQuery(
            `SELECT COUNT(*) AS total
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee e ON e.employee_id = pr.employee_id
             ${where}`,
            params
        );
        const total = Number(countRows[0].total);

        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    COALESCE((SELECT SUM(p.nominal_bayar)
                              FROM tr_purchase_request_payment p
                              WHERE p.pr_id = pr.pr_id), 0) AS total_paid,
                    (SELECT GROUP_CONCAT(mc.classification_name ORDER BY mc.classification_name SEPARATOR ', ')
                     FROM tr_purchase_request_classification prc
                     JOIN mst_purchase_classification mc ON mc.id = prc.classification_id
                     WHERE prc.pr_id = pr.pr_id) AS classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at DESC
             LIMIT ? OFFSET ?`,
            [...params, limit, offset]
        );

        res.json({ data, total, page, limit });
    } catch (err) {
        console.error("[listAll]", err);
        res.status(500).json({ message: "Gagal memuat data" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST GA REVIEW  (GA — pengajuan yang perlu GA review)
// ════════════════════════════════════════════════════════════════════════════
// GA yang membuat sendiri sudah isi data langsung, jadi tidak muncul di sini.
// Hanya pengajuan dari NON-GA yang status 2 atau 3 dan butuh review GA.
export const listGaReview = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isGA(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya General Affair" });
        }

        const conditions = [
            "pr.is_deleted = 0",
            "pr.status IN (2, 3)",
            "pr.type = 'pengajuan'",
            "pr.employee_id != ?",
            "pr.is_routine IS NULL",
            "pr.requires_ga = 1"
        ];
        const params = [employeeId];

        const search = req.query.search?.trim() || "";
        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT}
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at ASC`,
            params
        );

        res.json({ data });
    } catch (err) {
        console.error("[listGaReview]", err);
        res.status(500).json({ message: "Gagal memuat data GA review" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// APPROVE GA  (General Affair → status 3 → 4, bisa edit qty/merk/vendor/note)
// ════════════════════════════════════════════════════════════════════════════
export const approveGA = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isGA(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya General Affair" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        if (![2, 3, 4].includes(Number(pr.status))) {
            return res.status(400).json({ message: "Pengajuan belum disetujui Supervisor" });
        }

        // Jika status sudah 4 (fast-track), ini hanya update vendor info, bukan approval
        const isVendorUpdateOnly = Number(pr.status) === 4;

        // GA dapat override qty, merk, note
        const gaQty    = req.body.ga_qty    ? Number(req.body.ga_qty)            : Number(pr.qty);
        const gaMerk   = req.body.ga_merk   ? titleCase(sanitize(req.body.ga_merk)) : (pr.merk ? titleCase(pr.merk) : null);
        const gaNote   = req.body.ga_note   ? sanitize(req.body.ga_note)            : null;

        // Vendor mode: 'vendor', 'link', atau 'offline'
        const vendorMode = ["vendor", "link", "offline"].includes(req.body.vendor_mode) ? req.body.vendor_mode : null;
        if (!vendorMode) return res.status(400).json({ message: "Pilihan vendor/link/offline wajib diisi" });

        let vendorName = null;
        let vendorId   = null;
        let vendorSource = null;
        let linkUrl    = null;
        let linkTitle  = null;

        if (vendorMode === "vendor") {
            vendorId   = req.body.vendor_id ? Number(req.body.vendor_id) : null;
                    vendorSource = vendorId ? normalizeVendorSource(req.body.vendor_source) : null;
            vendorName = req.body.vendor ? titleCase(sanitize(req.body.vendor)) : null;
            if (!vendorName && !vendorId) {
                return res.status(400).json({ message: "Nama vendor wajib diisi atau pilih dari daftar" });
            }
            if (vendorId && !vendorName) {
                vendorName = (await getVendor(vendorSource, vendorId))?.nama_vendor || null;
            }
        } else if (vendorMode === "link") {
            linkUrl   = req.body.link_url   ? sanitize(req.body.link_url)   : null;
            linkTitle = req.body.link_title  ? sanitize(req.body.link_title) : null;
            if (!linkUrl)   return res.status(400).json({ message: "Link URL wajib diisi" });
            if (!linkTitle) return res.status(400).json({ message: "Judul link wajib diisi" });
        } else if (vendorMode === "offline") {
            vendorName = sanitize(req.body.vendor);
            if (!vendorName) return res.status(400).json({ message: "Keterangan offline wajib diisi" });
        }

        const gaItems = await parseGaItemsInput(req.body.ga_items);
        if (gaItems.error) return res.status(400).json({ message: gaItems.error });

        let gaInvoicePath = pr.ga_invoice; // keep existing by default
        if (req.file) {
            gaInvoicePath = `purchase/${req.file.filename}`;
        }

        if (isVendorUpdateOnly) {
            // Hanya update vendor info (status tetap 4)
            await safeQuery(
                `UPDATE tr_purchase_request SET
                    ga_qty = ?, ga_merk = ?, vendor = ?, vendor_mode = ?, vendor_id = ?, vendor_source = ?,
                    link_url = ?, link_title = ?, ga_note = ?, ga_invoice = ?,
                    updated_at = NOW()
                 WHERE pr_id = ?`,
                [gaQty, gaMerk, vendorName, vendorMode, vendorId, vendorSource, linkUrl, linkTitle, gaNote, gaInvoicePath, id]
            );
        } else {
            // Full GA approval: set status 4
            await safeQuery(
                `UPDATE tr_purchase_request SET
                    status = 4,
                    approved_ga_by = ?, approved_ga_at = NOW(),
                    ga_qty = ?, ga_merk = ?, vendor = ?, vendor_mode = ?, vendor_id = ?, vendor_source = ?,
                    link_url = ?, link_title = ?, ga_note = ?, ga_invoice = ?,
                    updated_at = NOW()
                 WHERE pr_id = ?`,
                [employeeId, gaQty, gaMerk, vendorName, vendorMode, vendorId, vendorSource, linkUrl, linkTitle, gaNote, gaInvoicePath, id]
            );
        }

        const noteParts = [
            isVendorUpdateOnly ? "Info vendor dilengkapi" : "Disetujui GA",
            vendorMode === "vendor" ? `Vendor: ${vendorName}` : (vendorMode === "offline" ? `Offline: ${vendorName}` : `Link: ${linkTitle} (${linkUrl})`),
            gaQty   ? `Qty direvisi: ${gaQty}` : null,
            gaMerk  ? `Merk direvisi: ${gaMerk}` : null,
            gaNote  ? `Catatan: ${gaNote}` : null,
            req.file ? "Invoice GA dilampirkan" : null,
            gaItems.rows ? `Item inventori: ${formatPrItemsLabel(gaItems.rows) || "-"}` : null,
        ].filter(Boolean).join(" | ");

        if (gaItems.rows) await syncGaItems(id, gaItems.rows, employeeId);

        await writeLog(id, isVendorUpdateOnly ? "vendor_updated" : "approved_ga", employeeId, me.full_name, noteParts);

        res.json({ message: isVendorUpdateOnly ? "Info vendor berhasil dilengkapi" : "Pengajuan disetujui GA — PO siap diterbitkan" });
    } catch (err) {
        console.error("[approveGA]", err);
        res.status(500).json({ message: "Gagal approve GA" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// REJECT GA  (General Affair — bisa menolak pengajuan yang sudah lolos Dir)
// ════════════════════════════════════════════════════════════════════════════
export const rejectGA = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isGA(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya General Affair" });
        }

        const reason = sanitize(req.body.reason);
        if (!reason) return res.status(400).json({ message: "Alasan penolakan wajib diisi" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT status FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        if (![2, 3].includes(Number(rows[0].status))) {
            return res.status(400).json({ message: "Pengajuan tidak bisa ditolak pada status ini" });
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 9, rejected_by = ?, rejected_at = NOW(),
                rejection_reason = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, reason, id]
        );
        await writeLog(id, "rejected_ga", employeeId, me.full_name, reason);

        res.json({ message: "Pengajuan ditolak oleh GA" });
    } catch (err) {
        console.error("[rejectGA]", err);
        res.status(500).json({ message: "Gagal menolak pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// GENERATE PO PDF  (Finance / GA — generate Purchase Request number)
// Returns structured data; PDF rendering dilakukan di frontend
// ════════════════════════════════════════════════════════════════════════════
export const getPOData = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!canViewAllActivities(me)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance / GA / BOD" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT pr.*,
                    e.full_name AS pengaju_name, e.employee_code, e.job_level_id AS pengaju_job_level,
                    d.department_name,
                    s.satuan_name,
                    ${SCOPE_COMPANY_SELECT},
                    c.address     AS company_address,
                    ${SCOPE_OUTLET_SELECT},
                    o.address     AS outlet_address,
                    bnk.bank_name,
                    spv_e.full_name  AS spv_name,
                    bod_e.full_name  AS bod_name,
                    ga_e.full_name   AS ga_name,
                    fin_e.full_name  AS finance_spv_name,
                    dir_e.full_name  AS director_name,
                    paid_e.full_name AS finance_staff_name,
                    paid_e.job_level_id AS finance_staff_job_level,
                    v.nama_vendor    AS vendor_nama_from_master,
                    v.alamat         AS vendor_alamat,
                    v.no_telepon_1   AS vendor_telepon
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e       ON e.employee_id     = pr.employee_id
             LEFT JOIN mst_department d       ON d.department_id   = pr.department_id
             LEFT JOIN mst_satuan     s       ON s.satuan_id       = pr.satuan_id
             LEFT JOIN mst_company    c       ON c.company_id      = pr.company_id
             LEFT JOIN ${mstOutlet()}     o       ON o.id              = pr.outlet_id
             LEFT JOIN mst_bank       bnk     ON bnk.bank_id       = pr.bank_id
             LEFT JOIN mst_employee   spv_e   ON spv_e.employee_id = pr.approved_spv_by
             LEFT JOIN mst_employee   bod_e   ON bod_e.employee_id = pr.approved_bod_by
             LEFT JOIN mst_employee   ga_e    ON ga_e.employee_id  = pr.approved_ga_by
             LEFT JOIN mst_employee   fin_e   ON fin_e.employee_id = pr.approved_finance_by
             LEFT JOIN mst_employee   dir_e   ON dir_e.employee_id = 2
             LEFT JOIN mst_employee   paid_e  ON paid_e.employee_id = pr.paid_by
             LEFT JOIN mst_vendor     v       ON v.id              = pr.vendor_id AND COALESCE(pr.vendor_source, 'alora') = 'alora'
             WHERE pr.pr_id = ? AND pr.is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        const pr = rows[0];
        // Vendor dari unit lain (Waschen / IKM / Cleanox) → ambil dari master vendor unit tsb
        if (pr.vendor_id && normalizeVendorSource(pr.vendor_source) !== "alora") {
            const v = await getVendor(pr.vendor_source, pr.vendor_id);
            pr.vendor_nama_from_master = v?.nama_vendor ?? null;
            pr.vendor_alamat = v?.alamat ?? null;
            pr.vendor_telepon = v?.no_telepon_1 ?? null;
        }
        // Reimburse: tersedia mulai status 2 (SPV Dept approved)
        // Pengajuan:  tersedia mulai status 2, PO mulai status 4
        const minStatus = 2;
        if (Number(pr.status) < minStatus || Number(pr.status) === 9) {
            return res.status(400).json({ message: "Dokumen belum tersedia pada status ini" });
        }

        // Rincian item untuk PR/PO: item final (dibayar Finance), atau rencana pilihan GA
        pr.items = await getPrItems(id);
        pr.ga_items = await getGaItems(id);

        res.json({ data: pr });
    } catch (err) {
        console.error("[getPOData]", err);
        res.status(500).json({ message: "Gagal memuat data PO" });
    }
};


// ════════════════════════════════════════════════════════════════════════════
// LIST FINANCE REVIEW  (SPV Finance — status 4 yang menunggu approval finance)
// ════════════════════════════════════════════════════════════════════════════
export const listFinanceReview = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const conditions = [
            "pr.is_deleted = 0",
            "((pr.type = 'pengajuan' AND pr.status = 4) OR (pr.type = 'reimburse' AND pr.status = 2))"
        ];
        const params = [];

        const search = req.query.search?.trim() || "";
        const type   = req.query.type?.trim() || "";
        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (type) { conditions.push("pr.type = ?"); params.push(type); }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        // SPV Finance melihat:
        // - Pengajuan biasa: status 4 (sudah disetujui GA)
        // - Reimburse: status 2 (sudah disetujui SPV Departemen)
        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT}
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at ASC`,
            params
        );

        res.json({ data });
    } catch (err) {
        console.error("[listFinanceReview]", err);
        res.status(500).json({ message: "Gagal memuat data finance review" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// APPROVE FINANCE SPV  (status 4 → 5, Menunggu Pembayaran)
// ════════════════════════════════════════════════════════════════════════════
export const approveFinance = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }
        // SPV finance only (job_level 3 = supervisor)
        if (Number(me.job_level_id) !== 3) {
            return res.status(403).json({ message: "Hanya SPV Finance yang bisa approve" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        const finNote = req.body.finance_note ? sanitize(req.body.finance_note) : null;

        // ── REIMBURSE: status 2 → 5, BoD auto-approve bersamaan ─────────────
        if (pr.type === "reimburse") {
            if (Number(pr.status) !== 2) {
                return res.status(400).json({ message: "Reimburse belum disetujui SPV Departemen" });
            }
            await safeQuery(
                `UPDATE tr_purchase_request SET
                    status = 5,
                    approved_finance_by = ?, approved_finance_at = NOW(),
                    finance_note = ?,
                    approved_bod_by = ?, approved_bod_at = NOW(),
                    updated_at = NOW()
                 WHERE pr_id = ?`,
                [employeeId, finNote, 2, id]
            );
            await writeLog(id, "approved_finance", employeeId, me.full_name,
                finNote ? `Disetujui SPV Finance | ${finNote}` : "Disetujui SPV Finance — menunggu pembayaran");
            const dirRows = await safeQuery(`SELECT full_name FROM mst_employee WHERE employee_id = 2 LIMIT 1`);
            const dirName = dirRows.length ? dirRows[0].full_name : "Direktur";
            await writeLog(id, "approved_bod", 2, dirName, "Disetujui BoD (otomatis bersamaan dengan SPV Finance)");
            return res.json({ message: "Reimburse disetujui SPV Finance — menunggu pembayaran" });
        }

        // ── PENGAJUAN BIASA: status 4 → 5 ────────────────────────────────────
        if (Number(pr.status) !== 4) {
            return res.status(400).json({ message: "Pengajuan belum siap untuk approval Finance (belum PR Ready)" });
        }
        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 5,
                approved_finance_by = ?, approved_finance_at = NOW(),
                finance_note = ?,
                approved_bod_by = ?, approved_bod_at = NOW(),
                updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, finNote, 2, id]
        );
        await writeLog(id, "approved_finance", employeeId, me.full_name,
            finNote ? `Disetujui SPV Finance | ${finNote}` : "Disetujui SPV Finance — menunggu pembayaran");
        const dirRows = await safeQuery(`SELECT full_name FROM mst_employee WHERE employee_id = 2 LIMIT 1`);
        const dirName = dirRows.length ? dirRows[0].full_name : "Direktur";
        await writeLog(id, "approved_bod", 2, dirName, "Disetujui Direktur (otomatis bersamaan dengan SPV Finance)");
        res.json({ message: "Disetujui SPV Finance — menunggu pembayaran" });
    } catch (err) {
        console.error("[approveFinance]", err);
        res.status(500).json({ message: "Gagal approve finance" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// REJECT FINANCE  (SPV Finance — tolak status 4)
// ════════════════════════════════════════════════════════════════════════════
export const rejectFinance = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const reason = sanitize(req.body.reason);
        if (!reason) return res.status(400).json({ message: "Alasan penolakan wajib diisi" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT status, type FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        const pr = rows[0];
        // Pengajuan biasa: tolak di status 4; Reimburse: tolak di status 2
        const validStatus = pr.type === "reimburse" ? [2] : [4];
        if (!validStatus.includes(Number(pr.status))) {
            return res.status(400).json({ message: "Pengajuan tidak bisa ditolak pada status ini" });
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 9, rejected_by = ?, rejected_at = NOW(),
                rejection_reason = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, reason, id]
        );
        await writeLog(id, "rejected_finance", employeeId, me.full_name, reason);

        res.json({ message: "Pengajuan ditolak oleh SPV Finance" });
    } catch (err) {
        console.error("[rejectFinance]", err);
        res.status(500).json({ message: "Gagal menolak pengajuan" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST PAYMENT PENDING  (Staff Finance — status 5, menunggu pembayaran)
// ════════════════════════════════════════════════════════════════════════════
export const listPaymentPending = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const conditions = [
            "pr.is_deleted = 0",
            "pr.status = 5"
        ];
        const params = [];

        const search = req.query.search?.trim() || "";
        const type   = req.query.type?.trim() || "";
        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }
        if (type) { conditions.push("pr.type = ?"); params.push(type); }
        applyCompanyFilter(conditions, params, req);

        // ── filter tanggal (cutoff 26-25) ─────────────────────────────────
        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        // Finance melihat:
        // - Pengajuan biasa: status 5 (menunggu pembayaran)
        // - Reimburse: status 5 (disetujui SPV Finance, menunggu pembayaran)
        const data = await safeQuery(
            `SELECT pr.*, e.full_name AS pengaju_name, d.department_name,
                    s.satuan_name, ${SCOPE_COMPANY_SELECT}, ${SCOPE_OUTLET_SELECT},
                    bnk.bank_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e   ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d   ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s   ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c   ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o   ON o.id            = pr.outlet_id
             LEFT JOIN mst_bank       bnk ON bnk.bank_id     = pr.bank_id
             ${where}
             ORDER BY pr.created_at ASC`,
            params
        );

        res.json({ data });
    } catch (err) {
        console.error("[listPaymentPending]", err);
        res.status(500).json({ message: "Gagal memuat data pembayaran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// PROCESS PAYMENT  (Staff Finance — status 5 → 6, upload bukti bayar)
// ════════════════════════════════════════════════════════════════════════════
export const processPayment = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        const expectedStatus = 5;
        if (Number(pr.status) !== expectedStatus) {
            return res.status(400).json({ message: "Pengajuan belum siap untuk pembayaran" });
        }

        // Qty yang benar-benar dibeli (bisa beda dari pengajuan / persetujuan GA)
        await ensurePaidQty();
        const bought = parsePaidQty(req.body.paid_qty, pr, approvedQty(pr) || null);
        if (bought.error) return res.status(400).json({ message: bought.error });
        const paidQty = bought.qty;
        const paidQtyNote = paidQty == null ? "" : ` | ${paidQtyLabel(paidQty, pr)}`;

        // Multi-klasifikasi: terima classification_ids[], fallback classification_id (legacy)
        const requestedClassIds = parseClassificationIds(
            req.body.classification_ids ?? req.body.classification_id
        );
        if (!requestedClassIds.length) return res.status(400).json({ message: "Klasifikasi wajib dipilih" });

        const classRows = await fetchValidClassifications(requestedClassIds);
        if (!classRows.length) return res.status(400).json({ message: "Klasifikasi tidak valid" });

        const classificationIds = classRows.map(c => c.id);
        const classificationId  = classificationIds[0];
        const paymentMethod = ["cash", "kredit"].includes(req.body.payment_method) ? req.body.payment_method : null;
        if (!paymentMethod) return res.status(400).json({ message: "Metode pembayaran (Cash/Kredit) wajib dipilih" });

        let terminValue = null;
        let terminUnit  = null;
        let jatuhTempo  = null;

        if (paymentMethod === "kredit") {
            terminValue = req.body.termin_value ? Number(req.body.termin_value) : null;
            terminUnit  = ["hari", "bulan", "tahun"].includes(req.body.termin_unit) ? req.body.termin_unit : null;
            if (!terminValue || !terminUnit) {
                return res.status(400).json({ message: "Termin wajib diisi untuk pembayaran kredit" });
            }
            const now = wibNow();
            if (terminUnit === "hari")        now.setDate(now.getDate() + terminValue);
            else if (terminUnit === "bulan")  now.setMonth(now.getMonth() + terminValue);
            else if (terminUnit === "tahun")  now.setFullYear(now.getFullYear() + terminValue);
            jatuhTempo = localDateISO(now);
        }

        const paymentNote    = req.body.payment_note ? sanitize(req.body.payment_note) : null;
        const nominalBayarRaw = req.body.nominal_bayar ? Number(req.body.nominal_bayar) : null;
        const nominalBayar   = nominalBayarRaw || null;
        const adminFeeRaw    = req.body.admin_fee ? Number(req.body.admin_fee) : null;
        const adminFee       = adminFeeRaw || null;

        const alloc = await resolvePaymentAllocations(id, classificationIds, classRows, nominalBayar, req.body, paidQty);
        if (alloc.error) return res.status(400).json({ message: alloc.error });
        const classificationSplits = alloc.classificationSplits;
        const classificationName = alloc.classificationName;

        // Item pembelian (WMS) → Gudang Sentral "Menunggu Diterima"
        const prItems = await parsePrItemsInput(req.body.items ?? [], classificationIds);
        if (prItems.error) return res.status(400).json({ message: prItems.error });
        const itemsLabel = prItems.rows?.length ? ` | Item: ${formatPrItemsLabel(prItems.rows)}` : "";

        // Waktu pembayaran: gunakan yang dikirim frontend, fallback ke NOW() jika kosong
        const paidAtRaw = req.body.paid_at ? String(req.body.paid_at).trim() : null;
        // Validasi format datetime sederhana (YYYY-MM-DDTHH:mm atau YYYY-MM-DD HH:mm)
        const paidAtValue = paidAtRaw && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(paidAtRaw)
            ? paidAtRaw.replace("T", " ")  // MySQL-compatible: 'YYYY-MM-DD HH:mm'
            : null;
        // Untuk SQL: jika ada nilai, gunakan literal; jika tidak, gunakan NOW()
        // Kita pisah array params agar lebih fleksibel
        const paidAtSQL   = paidAtValue ? "?" : "NOW()";
        const paidAtParam = paidAtValue ? [paidAtValue] : [];
        // Sama untuk INSERT tr_purchase_request_payment
        const paidAtPaymentSQL   = paidAtValue ? "?" : "NOW()";
        const paidAtPaymentParam = paidAtValue ? [paidAtValue] : [];

        const files = req.files || [];
        if (!files.length) return res.status(400).json({ message: "Bukti pembayaran wajib dilampirkan" });
        const proofPath = `purchase/${files[0].filename}`;

        // ── REIMBURSE: status 5 → 7 (Selesai, finance yang menyelesaikan) ─────
        if (pr.type === "reimburse") {
            await safeQuery(
                `UPDATE tr_purchase_request SET
                    status = 7,
                    classification_id = ?,
                    payment_method = ?,
                    termin_value = ?, termin_unit = ?, jatuh_tempo = ?,
                    nominal_bayar = ?,
                    admin_fee = ?,
                    paid_by = ?, paid_at = ${paidAtSQL},
                    payment_proof_path = ?,
                    payment_note = ?,
                    completed_by = ?, completed_at = ${paidAtSQL},
                    invoice_proof_path = ?,
                    updated_at = NOW()
                 WHERE pr_id = ?`,
                [classificationId, paymentMethod, terminValue, terminUnit, jatuhTempo,
                 nominalBayar, adminFee, employeeId, ...paidAtParam, proofPath, paymentNote,
                 employeeId, ...paidAtParam, proofPath, id]
            );

            await syncClassifications(id, classificationIds, classificationSplits);
            if (alloc.rows.length) await syncAllocations(id, alloc.rows);
            await syncPrItems(id, prItems.rows || [], employeeId);

            if (paymentMethod === "cash") {
                await safeQuery(
                    `INSERT INTO tr_purchase_request_payment
                        (pr_id, nominal_bayar, proof_path, note, paid_by, paid_by_name, paid_at)
                     VALUES (?, ?, ?, ?, ?, ?, ${paidAtPaymentSQL})`,
                    [id, nominalBayar || 0, proofPath, paymentNote, employeeId, me.full_name, ...paidAtPaymentParam]
                );
            }

            for (const f of files) {
                await safeQuery(
                    `INSERT INTO tr_purchase_request_attachment
                        (pr_id, file_path, original_name, mime_type, file_size_kb)
                     VALUES (?, ?, ?, ?, ?)`,
                    [id, `purchase/${f.filename}`, f.originalname, f.mimetype, Math.round(f.size / 1024)]
                );
            }

            const nominalLabel = nominalBayar
                ? ` | Nominal: Rp ${new Intl.NumberFormat("id-ID").format(nominalBayar)}`
                : "";
            const adminFeeLabel = adminFee
                ? ` | Biaya Admin: Rp ${new Intl.NumberFormat("id-ID").format(adminFee)}`
                : "";
            await writeLog(id, "paid", employeeId, me.full_name,
                `Pembayaran reimburse dilakukan | Metode: ${paymentMethod} | Klasifikasi: ${classificationName}${itemsLabel}${nominalLabel}${adminFeeLabel}${paymentNote ? ` | ${paymentNote}` : ""}`);
            await writeLog(id, "completed", employeeId, me.full_name,
                "Reimburse selesai — bukti pembayaran dilampirkan oleh Team Finance");

            return res.json({ message: "Pembayaran reimburse berhasil dicatat — reimburse selesai" });
        }

        // ── PENGAJUAN BIASA: status 5 → 6 ────────────────────────────────────
        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 6,
                paid_qty = ?,
                classification_id = ?,
                payment_method = ?,
                termin_value = ?, termin_unit = ?, jatuh_tempo = ?,
                nominal_bayar = ?,
                admin_fee = ?,
                paid_by = ?, paid_at = ${paidAtSQL},
                payment_proof_path = ?,
                payment_note = ?,
                updated_at = NOW()
             WHERE pr_id = ?`,
            [paidQty, classificationId, paymentMethod, terminValue, terminUnit, jatuhTempo, nominalBayar, adminFee, employeeId, ...paidAtParam, proofPath, paymentNote, id]
        );

        await syncClassifications(id, classificationIds, classificationSplits);
        if (alloc.rows.length) await syncAllocations(id, alloc.rows);
        await syncPrItems(id, prItems.rows || [], employeeId);

        if (paymentMethod === "cash") {
            await safeQuery(
                `INSERT INTO tr_purchase_request_payment
                    (pr_id, nominal_bayar, proof_path, note, paid_by, paid_by_name, paid_at)
                 VALUES (?, ?, ?, ?, ?, ?, ${paidAtPaymentSQL})`,
                [id, nominalBayar || 0, proofPath, paymentNote, employeeId, me.full_name, ...paidAtPaymentParam]
            );
        }

        for (const f of files) {
            await safeQuery(
                `INSERT INTO tr_purchase_request_attachment
                    (pr_id, file_path, original_name, mime_type, file_size_kb)
                 VALUES (?, ?, ?, ?, ?)`,
                [id, `purchase/${f.filename}`, f.originalname, f.mimetype, Math.round(f.size / 1024)]
            );
        }

        const terminLabel = paymentMethod === "kredit" ? ` | Termin: ${terminValue} ${terminUnit} (jatuh tempo: ${jatuhTempo})` : "";
        const nominalLabel = nominalBayar
            ? (paymentMethod === "kredit"
                ? ` | Total Tagihan Kredit: Rp ${new Intl.NumberFormat("id-ID").format(nominalBayar)}`
                : ` | Nominal Bayar: Rp ${new Intl.NumberFormat("id-ID").format(nominalBayar)}`)
            : "";
        const adminFeeLabel = adminFee
            ? ` | Biaya Admin: Rp ${new Intl.NumberFormat("id-ID").format(adminFee)}`
            : "";
        const noteText = `${paymentMethod === "kredit" ? "PR diterbitkan (Kredit)" : "Pembayaran dilakukan"} | Metode: ${paymentMethod} | Klasifikasi: ${classificationName}${paidQtyNote}${itemsLabel}${terminLabel}${nominalLabel}${adminFeeLabel}${paymentNote ? ` | ${paymentNote}` : ""}`;
        await writeLog(id, "paid", employeeId, me.full_name, noteText);

        const successMsg = paymentMethod === "kredit"
            ? "PR diterbitkan sebagai kredit — cicilan dapat dicatat melalui menu pelunasan"
            : "Pembayaran berhasil dicatat — menunggu invoice dari pengaju";
        res.json({ message: successMsg });
    } catch (err) {
        console.error("[processPayment]", err);
        res.status(500).json({ message: "Gagal memproses pembayaran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// REJECT PAYMENT  (Staff Finance — tolak status 5 saat bayar)
// ════════════════════════════════════════════════════════════════════════════
export const rejectPayment = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const reason = sanitize(req.body.reason);
        if (!reason) return res.status(400).json({ message: "Alasan penolakan wajib diisi" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT status, type FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        if (Number(rows[0].status) !== 5) {
            return res.status(400).json({ message: "Pengajuan tidak bisa ditolak pada status ini" });
        }

        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 9, rejected_by = ?, rejected_at = NOW(),
                rejection_reason = ?, updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, reason, id]
        );
        await writeLog(id, "rejected_payment", employeeId, me.full_name, reason);

        res.json({ message: "Pembayaran ditolak oleh Staff Finance" });
    } catch (err) {
        console.error("[rejectPayment]", err);
        res.status(500).json({ message: "Gagal menolak pembayaran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// COMPLETE  (Karyawan pengaju — status 6 → 7, upload invoice)
// ════════════════════════════════════════════════════════════════════════════
export const completePR = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });

        // Boleh complete: pengaju ATAU GA
        const isPengaju = rows[0].employee_id === employeeId;
        const isGAUser  = isGA(me.position_name);
        if (!isPengaju && !isGAUser) {
            return res.status(403).json({ message: "Hanya pengaju atau GA yang bisa melengkapi" });
        }
        if (Number(rows[0].status) !== 6) {
            return res.status(400).json({ message: "Pengajuan belum dalam status Terbayar" });
        }

        const file = req.files?.[0] || null;
        const invoicePath = file ? `purchase/${file.filename}` : null;
        if (!invoicePath) return res.status(400).json({ message: "Invoice/bukti wajib dilampirkan" });

        await safeQuery(
            `UPDATE tr_purchase_request SET
                status = 7,
                completed_by = ?, completed_at = NOW(),
                invoice_proof_path = ?,
                updated_at = NOW()
             WHERE pr_id = ?`,
            [employeeId, invoicePath, id]
        );

        await writeLog(id, "completed", employeeId, me?.full_name, "Pengajuan selesai — invoice dilampirkan");

        res.json({ message: "Pengajuan selesai" });
    } catch (err) {
        console.error("[completePR]", err);
        res.status(500).json({ message: "Gagal menyelesaikan pengajuan" });
    }
};

export const updatePaymentInfo = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        if (Number(pr.status) < 6) {
            return res.status(400).json({ message: "Pengajuan belum dibayar" });
        }

        // Qty dibeli — tidak dikirim (klien lama) = tidak diubah
        await ensurePaidQty();
        const oldPaidQty = pr.paid_qty == null ? null : Number(pr.paid_qty);
        const bought = parsePaidQty(req.body.paid_qty, pr, oldPaidQty);
        if (bought.error) return res.status(400).json({ message: bought.error });
        const paidQty = bought.qty;

        const requestedClassIds = parseClassificationIds(
            req.body.classification_ids ?? req.body.classification_id
        );
        if (!requestedClassIds.length) return res.status(400).json({ message: "Klasifikasi wajib dipilih" });

        const classRows = await fetchValidClassifications(requestedClassIds);
        if (!classRows.length) return res.status(400).json({ message: "Klasifikasi tidak valid" });

        const classificationIds  = classRows.map(c => c.id);
        const classificationId   = classificationIds[0];

        const paymentMethod = ["cash", "kredit"].includes(req.body.payment_method) ? req.body.payment_method : null;
        if (!paymentMethod) return res.status(400).json({ message: "Metode pembayaran wajib dipilih" });

        const nominalBayarRaw = req.body.nominal_bayar ? Number(req.body.nominal_bayar) : null;
        const nominalBayar   = nominalBayarRaw || null;
        if (!nominalBayar) return res.status(400).json({ message: "Nominal bayar wajib diisi" });

        const adminFeeRaw    = req.body.admin_fee ? Number(req.body.admin_fee) : null;
        const adminFee       = adminFeeRaw || null;

        const alloc = await resolvePaymentAllocations(id, classificationIds, classRows, nominalBayar, req.body, paidQty);
        if (alloc.error) return res.status(400).json({ message: alloc.error });
        const classificationSplits = alloc.classificationSplits;
        const classificationName = alloc.classificationName;

        // Item pembelian (WMS) — tidak dikirim (klien lama) = tidak diubah
        const prItems = await parsePrItemsInput(req.body.items, classificationIds);
        if (prItems.error) return res.status(400).json({ message: prItems.error });

        // Klasifikasi lama (multi; fallback ke kolom legacy jika junction kosong)
        const oldClassRows = await getClassificationsOfPr(id);
        let oldClassificationName = formatClassificationLabel(oldClassRows);
        if (!oldClassificationName && pr.classification_id) {
            const [legacy] = await safeQuery(
                `SELECT classification_name FROM mst_purchase_classification WHERE id = ?`,
                [pr.classification_id]
            );
            oldClassificationName = legacy?.classification_name || "";
        }
        if (!oldClassificationName) oldClassificationName = "—";

        const fmtRp = (n) => n ? `Rp ${new Intl.NumberFormat("id-ID").format(n)}` : "—";

        const oldNominal = fmtRp(pr.nominal_bayar);
        const newNominal = fmtRp(nominalBayar);
        const oldMethod = pr.payment_method || "—";
        const newMethod = paymentMethod;
        const oldAdmin = fmtRp(pr.admin_fee);
        const newAdmin = fmtRp(adminFee);

        await safeQuery(
            `UPDATE tr_purchase_request SET
                paid_qty = ?,
                classification_id = ?,
                payment_method = ?,
                nominal_bayar = ?,
                admin_fee = ?,
                updated_at = NOW()
             WHERE pr_id = ?`,
            [paidQty, classificationId, paymentMethod, nominalBayar, adminFee, id]
        );

        await syncClassifications(id, classificationIds, classificationSplits);
        if (alloc.rows.length) await syncAllocations(id, alloc.rows);
        const itemSync = prItems.rows ? await syncPrItems(id, prItems.rows, employeeId) : null;

        if (paymentMethod === "cash") {
            const payRows = await safeQuery(
                `SELECT payment_id FROM tr_purchase_request_payment WHERE pr_id = ? ORDER BY paid_at DESC LIMIT 1`,
                [id]
            );
            if (payRows.length) {
                await safeQuery(
                    `UPDATE tr_purchase_request_payment SET
                        nominal_bayar = ?,
                        paid_by = ?,
                        paid_by_name = ?
                     WHERE payment_id = ?`,
                    [nominalBayar, employeeId, me.full_name, payRows[0].payment_id]
                );
            } else {
                await safeQuery(
                    `INSERT INTO tr_purchase_request_payment
                        (pr_id, nominal_bayar, note, paid_by, paid_by_name, paid_at)
                     VALUES (?, ?, ?, ?, ?, NOW())`,
                    [id, nominalBayar, "Diubah ke Cash", employeeId, me.full_name]
                );
            }
        } else if (paymentMethod === "kredit") {
            await safeQuery(
                `DELETE FROM tr_purchase_request_payment WHERE pr_id = ?`,
                [id]
            );
        }

        const logMsg = `Info pembayaran diupdate oleh Finance | ` +
            `Nominal: ${oldNominal} -> ${newNominal} | ` +
            `Metode: ${oldMethod} -> ${newMethod} | ` +
            `Klasifikasi: ${oldClassificationName} -> ${classificationName} | ` +
            `Admin Fee: ${oldAdmin} -> ${newAdmin}` +
            (paidQty != null && paidQty !== (oldPaidQty ?? approvedQty(pr))
                ? ` | Qty dibeli: ${oldPaidQty ?? approvedQty(pr)} -> ${paidQty}` : "") +
            (itemSync && !itemSync.locked ? ` | Item: ${formatPrItemsLabel(prItems.rows) || "—"}` : "");
        await writeLog(id, "update_payment", employeeId, me.full_name, logMsg);

        res.json({
            message: itemSync?.locked
                ? "Info pembayaran diupdate — item pembelian tidak diubah karena sudah diproses Warehouse"
                : "Info pembayaran berhasil diupdate",
        });
    } catch (err) {
        console.error("[updatePaymentInfo]", err);
        res.status(500).json({ message: "Gagal mengupdate info pembayaran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// LIST KREDIT  (Finance / GA — daftar PR kredit beserta status pelunasan)
//
// Mengembalikan setiap PR kredit + kolom turunan:
//   total_paid   = SUM(payment.nominal_bayar)
//   sisa         = nominal_bayar - total_paid
//   is_lunas     = sisa <= 0
//
// Filter:
//   ?status=unpaid  → hanya yang belum lunas
//   ?status=paid    → hanya yang sudah lunas
//   ?department_id  → filter per departemen
//   ?date_from / ?date_to → filter rentang tanggal pengajuan
// ════════════════════════════════════════════════════════════════════════════
export const listCredit = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!canViewAllActivities(me)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance / GA / BOD" });
        }

        const conditions = [
            "pr.is_deleted = 0",
            "pr.payment_method = 'kredit'",
            "pr.status >= 6",
            "pr.status != 9",
        ];
        const params = [];

        const search = req.query.search?.trim() || "";
        if (search) {
            conditions.push("(pr.nama_barang LIKE ? OR pr.pr_code LIKE ? OR e.full_name LIKE ?)");
            params.push(`%${search}%`, `%${search}%`, `%${search}%`);
        }

        // Filter departemen: ?department_ids=1,2 (multi) atau ?department_id=<id> (satu, lama)
        if (req.query.department_ids !== undefined) {
            const f = buildDeptFilter(req, me);
            conditions.push(...f.conditions);
            params.push(...f.params);
        } else {
            const departmentIdRaw = req.query.department_id;
            // Skip filter jika "all" atau kosong
            const departmentId = (departmentIdRaw && departmentIdRaw !== "all")
                ? Number(departmentIdRaw)
                : null;
            if (departmentId) {
                conditions.push("pr.department_id = ?");
                params.push(departmentId);
            }
        }

        // Filter company & outlet (multi)
        const scopeFilter = buildScopeFilter(req);
        conditions.push(...scopeFilter.conditions);
        params.push(...scopeFilter.params);

        const dateFrom = req.query.date_from?.trim() || "";
        const dateTo   = req.query.date_to?.trim()   || "";
        if (dateFrom) { conditions.push("pr.tanggal_pengajuan >= ?"); params.push(dateFrom); }
        if (dateTo)   { conditions.push("pr.tanggal_pengajuan <= ?"); params.push(dateTo); }

        const where = `WHERE ${conditions.join(" AND ")}`;

        const data = await safeQuery(
            `SELECT pr.*,
                    e.full_name AS pengaju_name,
                    d.department_name,
                    s.satuan_name,
                    ${SCOPE_COMPANY_SELECT},
                    ${SCOPE_OUTLET_SELECT},
                    COALESCE((SELECT SUM(p.nominal_bayar)
                              FROM tr_purchase_request_payment p
                              WHERE p.pr_id = pr.pr_id), 0) AS total_paid,
                    (SELECT GROUP_CONCAT(mc.classification_name ORDER BY mc.classification_name SEPARATOR ', ')
                     FROM tr_purchase_request_classification prc
                     JOIN mst_purchase_classification mc ON mc.id = prc.classification_id
                     WHERE prc.pr_id = pr.pr_id) AS classification_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             LEFT JOIN mst_satuan     s ON s.satuan_id     = pr.satuan_id
             LEFT JOIN mst_company    c ON c.company_id    = pr.company_id
             LEFT JOIN ${mstOutlet()}     o ON o.id            = pr.outlet_id
             ${where}
             ORDER BY pr.created_at DESC`,
            params
        );

        // hitung sisa & is_lunas per row
        // Lunas jika sisa = 0 DAN sudah ada pembayaran (totalPaid > 0).
        // target boleh 0 (kalau Finance approve tanpa set nominal target)
        // — yang penting ada record pembayaran berarti sudah dibayar.
        const filterStatus = req.query.status?.trim() || ""; // "unpaid" | "paid" | ""
        const enriched = data.map(r => {
            const target = Number(r.nominal_bayar) || 0;
            const paid   = Number(r.total_paid)    || 0;
            const sisa   = Math.max(0, target - paid);
            const isLunas = sisa <= 0 && (target > 0 || paid > 0);
            return { ...r, total_paid: paid, sisa, is_lunas: isLunas };
        });

        const filtered = filterStatus === "unpaid"
            ? enriched.filter(r => !r.is_lunas)
            : filterStatus === "paid"
            ? enriched.filter(r =>  r.is_lunas)
            : enriched;

        // aggregate
        const totalTarget = enriched.reduce((s, r) => s + (Number(r.nominal_bayar) || 0), 0);
        const totalPaid   = enriched.reduce((s, r) => s + r.total_paid, 0);
        const totalSisa   = Math.max(0, totalTarget - totalPaid);

        res.json({
            data: filtered,
            total: filtered.length,
            summary: {
                totalTarget,
                totalPaid,
                totalSisa,
                countAll:    enriched.length,
                countUnpaid: enriched.filter(r => !r.is_lunas).length,
                countPaid:   enriched.filter(r =>  r.is_lunas).length,
            },
        });
    } catch (err) {
        console.error("[listCredit]", err);
        res.status(500).json({ message: "Gagal memuat data kredit" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// PAYMENT HISTORY  (Finance / GA — riwayat cicilan untuk satu PR)
// ════════════════════════════════════════════════════════════════════════════
export const getPaymentHistory = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });

        const { id } = req.params;
        const prRows = await safeQuery(
            `SELECT pr.pr_id, pr.pr_code, pr.nama_barang, pr.qty, pr.estimasi_harga,
                    pr.payment_method, pr.nominal_bayar, pr.termin_value, pr.termin_unit,
                    pr.jatuh_tempo, pr.status, pr.employee_id,
                    e.full_name AS pengaju_name,
                    d.department_name
             FROM tr_purchase_request pr
             LEFT JOIN mst_employee   e ON e.employee_id   = pr.employee_id
             LEFT JOIN mst_department d ON d.department_id = pr.department_id
             WHERE pr.pr_id = ? AND pr.is_deleted = 0`,
            [id]
        );
        if (!prRows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = prRows[0];

        const payments = await safeQuery(
            `SELECT * FROM tr_purchase_request_payment
             WHERE pr_id = ?
             ORDER BY paid_at ASC, payment_id ASC`,
            [id]
        );

        const totalPaid = payments.reduce((s, p) => s + Number(p.nominal_bayar || 0), 0);
        const target    = Number(pr.nominal_bayar) || 0;
        const sisa      = Math.max(0, target - totalPaid);
        const isLunas   = sisa <= 0 && (target > 0 || totalPaid > 0);

        res.json({
            pr,
            payments,
            summary: {
                target,
                totalPaid,
                sisa,
                isLunas,
            },
        });
    } catch (err) {
        console.error("[getPaymentHistory]", err);
        res.status(500).json({ message: "Gagal memuat riwayat pembayaran" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// ADD INSTALLMENT  (Finance — tambah cicilan/pelunasan untuk PR kredit)
//
// Body (multipart/form-data):
//   - nominal_bayar  (required, numeric)
//   - note           (optional)
//   - attachments    (file, required: bukti bayar)
//
// Aturan:
//   - PR harus payment_method = 'kredit' dan status = 6 (Terbayar) — masih
//     dianggap "belum lunas" selama sisa > 0.
//   - Hanya Finance (staff/spv) yang boleh.
//   - Jika nominal cicilan ≥ sisa, PR otomatis dianggap LUNAS (tetapi status
//     tetap 6, frontend menampilkan "Lunas (Kredit)").
// ════════════════════════════════════════════════════════════════════════════
export const addInstallment = async (req, res) => {
    try {
        const employeeId = getEmployeeId(req);
        if (!employeeId) return res.status(401).json({ message: "Unauthorized" });

        const me = await fetchEmployee(employeeId);
        if (!me) return res.status(404).json({ message: "Employee tidak ditemukan" });
        if (!isFinance(me.position_name)) {
            return res.status(403).json({ message: "Akses ditolak: hanya Finance" });
        }

        const { id } = req.params;
        const rows = await safeQuery(
            `SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`,
            [id]
        );
        if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
        const pr = rows[0];

        if (pr.payment_method !== "kredit") {
            return res.status(400).json({ message: "Hanya pembayaran kredit yang dapat dicicil" });
        }
        if (Number(pr.status) !== 6) {
            return res.status(400).json({ message: "PR ini tidak dalam tahap pembayaran" });
        }

        // validasi sisa
        const paidRows = await safeQuery(
            `SELECT COALESCE(SUM(nominal_bayar), 0) AS total_paid
             FROM tr_purchase_request_payment WHERE pr_id = ?`,
            [id]
        );
        const totalPaid = Number(paidRows[0]?.total_paid) || 0;
        const target    = Number(pr.nominal_bayar) || 0;
        const sisa      = Math.max(0, target - totalPaid);

        if (sisa <= 0) {
            return res.status(400).json({ message: "PR ini sudah lunas" });
        }

        const nominalBayarRaw = req.body.nominal_bayar ? Number(req.body.nominal_bayar) : 0;
        if (!nominalBayarRaw || nominalBayarRaw <= 0) {
            return res.status(400).json({ message: "Nominal bayar wajib diisi" });
        }
        if (nominalBayarRaw > sisa + 0.01) {
            return res.status(400).json({
                message: `Nominal bayar (Rp ${new Intl.NumberFormat("id-ID").format(nominalBayarRaw)}) melebihi sisa hutang (Rp ${new Intl.NumberFormat("id-ID").format(sisa)})`,
            });
        }

        const note = req.body.note ? sanitize(req.body.note) : null;

        // Tanggal bayar (opsional). Format YYYY-MM-DD. Default: NOW().
        // Tidak boleh di masa depan.
        let paidAtSql = "NOW()";
        const paidAtParams = [];
        const paidAtRaw = req.body.paid_at?.trim();
        if (paidAtRaw) {
            // Validasi format YYYY-MM-DD
            if (!/^\d{4}-\d{2}-\d{2}$/.test(paidAtRaw)) {
                return res.status(400).json({ message: "Format tanggal bayar tidak valid (YYYY-MM-DD)" });
            }
            const paidDate = new Date(`${paidAtRaw}T00:00:00`);
            const today = new Date();
            today.setHours(23, 59, 59, 999);
            if (Number.isNaN(paidDate.getTime())) {
                return res.status(400).json({ message: "Tanggal bayar tidak valid" });
            }
            if (paidDate > today) {
                return res.status(400).json({ message: "Tanggal bayar tidak boleh di masa depan" });
            }
            paidAtSql = "?";
            paidAtParams.push(`${paidAtRaw} ${new Date().toTimeString().slice(0, 8)}`);
        }

        // bukti bayar
        const file = req.files?.[0] || null;
        const proofPath = file ? `purchase/${file.filename}` : null;
        if (!proofPath) {
            return res.status(400).json({ message: "Bukti pembayaran wajib dilampirkan" });
        }

        await safeQuery(
            `INSERT INTO tr_purchase_request_payment
                (pr_id, nominal_bayar, proof_path, note, paid_by, paid_by_name, paid_at)
             VALUES (?, ?, ?, ?, ?, ?, ${paidAtSql})`,
            [id, nominalBayarRaw, proofPath, note, employeeId, me.full_name, ...paidAtParams]
        );

        // update timestamp PR
        await safeQuery(
            `UPDATE tr_purchase_request SET updated_at = NOW() WHERE pr_id = ?`,
            [id]
        );

        const newSisa = Math.max(0, sisa - nominalBayarRaw);
        const isLunas = newSisa <= 0;

        const noteText = isLunas
            ? `Pelunasan kredit | Cicilan: Rp ${new Intl.NumberFormat("id-ID").format(nominalBayarRaw)} (LUNAS)${note ? ` | ${note}` : ""}`
            : `Cicilan kredit | Bayar: Rp ${new Intl.NumberFormat("id-ID").format(nominalBayarRaw)} | Sisa: Rp ${new Intl.NumberFormat("id-ID").format(newSisa)}${note ? ` | ${note}` : ""}`;
        await writeLog(id, isLunas ? "paid_full" : "paid_installment", employeeId, me.full_name, noteText);

        res.json({
            message: isLunas ? "Pembayaran lunas" : "Cicilan tercatat",
            sisa: newSisa,
            is_lunas: isLunas,
        });
    } catch (err) {
        console.error("[addInstallment]", err);
        res.status(500).json({ message: "Gagal mencatat pembayaran" });
    }
};


// ════════════════════════════════════════════════════════════════════════════
// GET /pengajuan/inventory-items
// Semua item inventori aktif + induk klasifikasinya — pilihan item GA & form bayar.
// ════════════════════════════════════════════════════════════════════════════
export const getInventoryItemOptions = async (_req, res) => {
    try {
        res.json({ data: await getPurchaseItemOptions() });
    } catch (err) {
        console.error("[getInventoryItemOptions]", err);
        res.status(500).json({ message: "Gagal memuat item inventori" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// GET /pengajuan/classification-items?ids=1,2
// Item turunan (WMS) per klasifikasi untuk form bayar Finance.
// → { data: { [classification_id]: [{ item_id, company_id, code, name, unit }] } }
// ════════════════════════════════════════════════════════════════════════════
export const getPaymentClassificationItems = async (req, res) => {
    try {
        const ids = String(req.query.ids || "").split(",").map(Number).filter(n => Number.isInteger(n) && n > 0);
        const map = await getClassificationItemOptions(ids);
        res.json({ data: Object.fromEntries(map) });
    } catch (err) {
        console.error("[getPaymentClassificationItems]", err);
        res.status(500).json({ message: "Gagal memuat item turunan" });
    }
};
