// ════════════════════════════════════════════════════════════════════════════
// PURCHASE REQUEST IKM (Pengajuan Barang & Reimburse PT Intersolusi Karya Mandiri)
//
// Tabel di database IKM (dibuat otomatis saat pertama dipakai). Data karyawan, jabatan, bank
// dibaca lintas database dari waschen (satu server MySQL, user yang sama).
//
// Status:
//   1 = Diajukan            2 = Disetujui SPV        4 = Disetujui GA
//   5 = Disetujui Finance / Menunggu Pembayaran
//   6 = Terbayar (kredit belum lunas / menunggu invoice karyawan)
//   7 = Selesai             9 = Ditolak
//
// Alur (lebih sederhana dari Pengajuan Alora, tanpa Direktur):
//   Ajukan → [SPV IKM yang dipilih, bila requires_spv] → [GA, bila requires_ga]
//          → Finance ACC → Finance bayar → karyawan upload invoice (Selesai)
//   Reimburse: tanpa GA; Finance bayar (cash) langsung Selesai.
//   Penyetuju GA/Finance = IKM - General Affair / IKM - Finance & Accounting; tim GA/Finance Alora
//   (company 1) boleh ACC sebagai cadangan.
//
// Pengajuan Alora berkategori PT Intersolusi (company 2) ikut tampil di sini (hanya lihat;
// diproses lewat Pengajuan Alora).
// ════════════════════════════════════════════════════════════════════════════

import fs from "fs";
import path from "path";
import { ikmPool } from "../../../db/pool.js";
import { ensurePaidQty, addPaidQtyColumn, parsePaidQty, paidQtyLabel, approvedQty } from "../../PurchaseRequest/utils/paidQty.js";

const W = () => `\`${process.env.DB_NAME}\``;            // database waschen (lintas database)
const IKM_COMPANY_ID = 2;
const ALORA_COMPANY_ID = 1;
const SPV_LEVEL_ID = 3;
const DIREKTUR_LEVEL_ID = 1;

const q = async (sql, params = []) => (await ikmPool.query(sql, params))[0];

const STATUS_LABEL = {
    1: "Diajukan", 2: "Disetujui SPV", 3: "Disetujui Direktur", 4: "Disetujui GA",
    5: "Menunggu Pembayaran", 6: "Terbayar", 7: "Selesai", 9: "Ditolak",
};

// ── Skema ───────────────────────────────────────────────────────────────────
let schemaReady = null;
const ensureSchema = () => {
    if (!schemaReady) {
        schemaReady = (async () => {
            await q(`CREATE TABLE IF NOT EXISTS mst_purchase_classification (
                id INT AUTO_INCREMENT PRIMARY KEY,
                classification_name VARCHAR(150) NOT NULL,
                is_active TINYINT(1) NOT NULL DEFAULT 1,
                created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                UNIQUE KEY uk_name (classification_name)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request (
                pr_id INT AUTO_INCREMENT PRIMARY KEY,
                pr_code VARCHAR(30) NOT NULL,
                type ENUM('pengajuan','reimburse') NOT NULL DEFAULT 'pengajuan',
                requires_spv TINYINT(1) NOT NULL DEFAULT 0,
                spv_employee_id INT NULL,
                spv_name VARCHAR(150) NULL,
                requires_ga TINYINT(1) NOT NULL DEFAULT 0,
                employee_id INT NOT NULL,
                employee_name VARCHAR(150) NULL,
                position_name VARCHAR(150) NULL,
                department_name VARCHAR(150) NULL,
                tanggal_pengajuan DATE NOT NULL,
                nama_barang VARCHAR(255) NOT NULL,
                deskripsi TEXT NULL,
                merk VARCHAR(150) NULL,
                qty DECIMAL(12,2) NOT NULL DEFAULT 1,
                satuan_id INT NULL,
                estimasi_harga DECIMAL(15,2) NOT NULL DEFAULT 0,
                alasan_pembelian TEXT NULL,
                bank_id INT NULL,
                nomor_rekening VARCHAR(60) NULL,
                atas_nama VARCHAR(150) NULL,
                vendor_id INT NULL,
                vendor VARCHAR(255) NULL,
                link_url TEXT NULL,
                status TINYINT NOT NULL DEFAULT 1,
                approved_spv_by INT NULL, approved_spv_name VARCHAR(150) NULL, approved_spv_at DATETIME NULL, spv_note TEXT NULL,
                approved_ga_by INT NULL, approved_ga_name VARCHAR(150) NULL, approved_ga_at DATETIME NULL,
                ga_qty DECIMAL(12,2) NULL, ga_merk VARCHAR(150) NULL, ga_note TEXT NULL,
                approved_finance_by INT NULL, approved_finance_name VARCHAR(150) NULL, approved_finance_at DATETIME NULL, finance_note TEXT NULL,
                payment_method ENUM('cash','kredit') NULL,
                nominal_bayar DECIMAL(15,2) NULL,
                admin_fee DECIMAL(15,2) NULL,
                termin_value INT NULL,
                termin_unit VARCHAR(10) NULL,
                jatuh_tempo DATE NULL,
                payment_note TEXT NULL,
                completed_by INT NULL, completed_at DATETIME NULL,
                rejected_by INT NULL, rejected_name VARCHAR(150) NULL, rejected_at DATETIME NULL, rejection_reason TEXT NULL,
                is_deleted TINYINT(1) NOT NULL DEFAULT 0,
                created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                UNIQUE KEY uk_code (pr_code),
                KEY idx_status (status), KEY idx_employee (employee_id), KEY idx_spv (spv_employee_id)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request_hospital (
                id INT AUTO_INCREMENT PRIMARY KEY,
                pr_id INT NOT NULL,
                hospital_id INT NOT NULL,
                UNIQUE KEY uk_pr_hospital (pr_id, hospital_id)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request_classification (
                id INT AUTO_INCREMENT PRIMARY KEY,
                pr_id INT NOT NULL,
                classification_id INT NOT NULL,
                nominal DECIMAL(15,2) NULL,
                UNIQUE KEY uk_pr_class (pr_id, classification_id)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request_attachment (
                attachment_id INT AUTO_INCREMENT PRIMARY KEY,
                pr_id INT NOT NULL,
                kind ENUM('lampiran','ga_invoice','bukti_bayar','invoice') NOT NULL DEFAULT 'lampiran',
                file_path VARCHAR(255) NOT NULL,
                original_name VARCHAR(255) NULL,
                mime_type VARCHAR(100) NULL,
                file_size_kb INT NULL,
                uploaded_by INT NULL,
                uploaded_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_pr (pr_id)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request_payment (
                payment_id INT AUTO_INCREMENT PRIMARY KEY,
                pr_id INT NOT NULL,
                nominal_bayar DECIMAL(15,2) NOT NULL,
                proof_path VARCHAR(255) NULL,
                note TEXT NULL,
                paid_by INT NULL,
                paid_by_name VARCHAR(150) NULL,
                paid_at DATETIME NULL,
                created_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_pr (pr_id)
            )`);
            await q(`CREATE TABLE IF NOT EXISTS tr_purchase_request_log (
                log_id INT AUTO_INCREMENT PRIMARY KEY,
                pr_id INT NOT NULL,
                action VARCHAR(50) NOT NULL,
                by_employee_id INT NULL,
                by_name VARCHAR(150) NULL,
                note TEXT NULL,
                logged_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
                KEY idx_pr (pr_id)
            )`);
            const col = await q(`SELECT COUNT(*) n FROM information_schema.COLUMNS
                                  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_purchase_request' AND COLUMN_NAME = 'position_id'`);
            if (!Number(col[0].n)) await q(`ALTER TABLE tr_purchase_request ADD COLUMN position_id INT NULL AFTER employee_name`);
            // Judul link / sumber pembelian dari pengaju (vendor baru dipilih GA saat approval — sama seperti Pengajuan Alora)
            const lt = await q(`SELECT COUNT(*) n FROM information_schema.COLUMNS
                                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_purchase_request' AND COLUMN_NAME = 'link_title'`);
            if (!Number(lt[0].n)) await q(`ALTER TABLE tr_purchase_request ADD COLUMN link_title VARCHAR(150) NULL AFTER vendor`);
            // Cara terima reimburse: transfer (rekening) / tunai
            const rm = await q(`SELECT COUNT(*) n FROM information_schema.COLUMNS
                                 WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_purchase_request' AND COLUMN_NAME = 'receive_method'`);
            if (!Number(rm[0].n)) await q(`ALTER TABLE tr_purchase_request ADD COLUMN receive_method VARCHAR(10) NULL AFTER atas_nama`);
            // Qty yang benar-benar dibeli (diisi Finance saat bayar)
            await addPaidQtyColumn(q);
        })().catch((err) => { schemaReady = null; throw err; });
    }
    return schemaReady;
};

// ── Helper umum ─────────────────────────────────────────────────────────────
const getEmployeeId = (req) => req.session?.employeeId ?? req.session?.employee_id ?? null;

const clean = (v) => {
    if (v == null) return null;
    const s = String(v).replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, "").replace(/<[^>]*>/g, "").trim();
    return s === "" ? null : s;
};
const titleCase = (s) => (s == null ? null : String(s).toLowerCase().replace(/(?:^|\s+)\S/g, (c) => c.toUpperCase()).trim());
const num = (v) => { const n = Number(String(v ?? "").replace(/[^\d.-]/g, "")); return Number.isFinite(n) ? n : 0; };
const parseList = (raw) => {
    if (raw == null || raw === "") return [];
    if (Array.isArray(raw)) return raw;
    try { const p = JSON.parse(raw); return Array.isArray(p) ? p : [p]; } catch { return String(raw).split(","); }
};
const idList = (raw) => [...new Set(parseList(raw).map(Number).filter((n) => Number.isInteger(n) && n > 0))];

const fetchMe = async (employeeId) => {
    const rows = await q(
        `SELECT e.employee_id, e.full_name, e.company_id, e.job_level_id, e.position_id, e.department_id, e.bank_id, e.bank_account_number,
                d.department_name, p.position_name, b.bank_name
           FROM ${W()}.mst_employee e
           LEFT JOIN ${W()}.mst_department d ON d.department_id = e.department_id
           LEFT JOIN ${W()}.mst_position   p ON p.position_id   = e.position_id
           LEFT JOIN ${W()}.mst_bank       b ON b.bank_id       = e.bank_id
          WHERE e.employee_id = ? AND e.is_deleted = 0 LIMIT 1`, [employeeId]);
    const me = rows[0];
    if (!me) return null;
    const pos = String(me.position_name || "").toLowerCase();
    const company = Number(me.company_id);
    const ikmGA = company === IKM_COMPANY_ID && pos.includes("general affair");
    const ikmFinance = company === IKM_COMPANY_ID && pos.includes("finance") && pos.includes("accounting");
    const ikmAdminFinance = company === IKM_COMPANY_ID && pos.includes("admin") && pos.includes("finance");
    const aloraGA = company === ALORA_COMPANY_ID && pos.includes("general affair");
    const aloraFinance = company === ALORA_COMPANY_ID && (pos.includes("finance") || pos.includes("accounting") || pos.includes("accountiing"));
    me.roles = {
        canAccess: company === IKM_COMPANY_ID || company === ALORA_COMPANY_ID,
        ga: ikmGA || aloraGA,
        finance: ikmFinance || aloraFinance,
        backup: (aloraGA || aloraFinance) && !(ikmGA || ikmFinance),
        direktur: Number(me.job_level_id) === DIREKTUR_LEVEL_ID,
        spv: company === IKM_COMPANY_ID && Number(me.job_level_id) === SPV_LEVEL_ID,
        adminFinance: ikmAdminFinance,
    };
    // Tim Finance / Admin Finance boleh mengubah detail pengajuan (seperti Pengajuan Alora)
    me.roles.editor = me.roles.finance || ikmAdminFinance;
    me.roles.viewAll = me.roles.ga || me.roles.finance || ikmAdminFinance || me.roles.direktur;
    // Management Alora (selain GA/Finance/Direktur) → hanya pengajuan dari departemennya (sama dengan Pengajuan Alora)
    me.roles.deptScope = company === ALORA_COMPANY_ID && !me.roles.viewAll && !!me.department_id;
    // Pengaju berjabatan Supervisor tidak perlu approval SPV → langsung GA / Finance
    me.roles.isSpvLevel = Number(me.job_level_id) === SPV_LEVEL_ID;
    return me;
};

/** Pengajuan dari departemen user (khusus management Alora non GA/Finance/Direktur). */
const inMyDept = (me, deptId) => !!me.roles.deptScope && Number(deptId) === Number(me.department_id);

const requireMe = async (req, res) => {
    await ensureSchema();
    const id = getEmployeeId(req);
    if (!id) { res.status(401).json({ message: "Unauthorized" }); return null; }
    const me = await fetchMe(id);
    if (!me) { res.status(404).json({ message: "Data karyawan tidak ditemukan" }); return null; }
    if (!me.roles.canAccess) { res.status(403).json({ message: "Akses Pengajuan IKM hanya untuk karyawan IKM dan management Alora" }); return null; }
    return me;
};

const writeLog = (prId, action, me, note = null) =>
    q(`INSERT INTO tr_purchase_request_log (pr_id, action, by_employee_id, by_name, note) VALUES (?,?,?,?,?)`,
        [prId, action, me?.employee_id ?? null, me ? `${me.full_name}${me.roles?.backup ? " (Tim Alora)" : ""}` : null, note]);

const generateCode = async (type) => {
    const now = new Date(Date.now() + 7 * 3600 * 1000); // WIB
    const prefix = `${type === "reimburse" ? "RM" : "PR"}-IKM-${String(now.getUTCFullYear()).slice(-2)}${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const rows = await q(`SELECT MAX(CAST(SUBSTRING(pr_code, ?) AS UNSIGNED)) mx FROM tr_purchase_request WHERE pr_code LIKE ? AND LENGTH(pr_code) = ?`,
        [prefix.length + 1, `${prefix}%`, prefix.length + 3]);
    return `${prefix}${String((Number(rows[0]?.mx) || 0) + 1).padStart(3, "0")}`;
};

/** Tahap berikutnya yang harus diproses. */
const nextStep = (pr, paidTotal = 0) => {
    const s = Number(pr.status);
    const reimburse = pr.type === "reimburse";
    if (s === 9) return "rejected";
    if (s === 7) return "done";
    if (s === 1) return Number(pr.requires_spv) ? "spv" : (!reimburse && Number(pr.requires_ga) ? "ga" : "finance");
    if (s === 2) return !reimburse && Number(pr.requires_ga) ? "ga" : "finance";
    if (s === 4) return "finance";
    if (s === 5) return "payment";
    if (s === 6) return paidTotal + 0.001 < Number(pr.nominal_bayar || 0) ? "payment" : "invoice";
    return "done";
};
const STEP_LABEL = {
    spv: "Menunggu ACC SPV", ga: "Menunggu ACC GA", finance: "Menunggu ACC Finance",
    payment: "Menunggu Pembayaran", invoice: "Menunggu Invoice", done: "Selesai", rejected: "Ditolak",
};

/** Apakah `me` boleh memproses tahap `step` untuk pengajuan `pr`. */
const canAct = (me, pr, step) => {
    if (!me) return false;
    if (step === "spv") return Number(pr.spv_employee_id) === Number(me.employee_id);
    if (step === "ga") return me.roles.ga;
    if (step === "finance" || step === "payment") return me.roles.finance;
    if (step === "invoice") return Number(pr.employee_id) === Number(me.employee_id) || me.roles.ga;
    return false;
};

const saveFiles = async (prId, files, kind, me) => {
    for (const f of files || []) {
        await q(`INSERT INTO tr_purchase_request_attachment (pr_id, kind, file_path, original_name, mime_type, file_size_kb, uploaded_by)
                 VALUES (?,?,?,?,?,?,?)`,
            [prId, kind, `purchase/${f.filename}`, f.originalname, f.mimetype, Math.round(f.size / 1024), me?.employee_id ?? null]);
    }
};

const UPLOAD_BASE = () => (process.env.NODE_ENV === "production"
    ? (process.env.UPLOAD_BASE_DIR || "/home/u420573163/domains/api.waschenalora.com/storage/assets/")
    : path.join(process.cwd(), "assets"));
const removeFile = (rel) => {
    try {
        const base = path.resolve(UPLOAD_BASE());
        const full = path.resolve(base, String(rel || "").replace(/^[/\\]+/, ""));
        if (full.startsWith(base) && fs.existsSync(full)) fs.unlinkSync(full);
    } catch { /* abaikan */ }
};

/** Lampiran dari IKM-Mobile tersimpan di server IKM (/storage/pengajuan/...) — sama seperti Linen Report. */
const ikmFileUrl = (p) => {
    if (!p || !String(p).startsWith("/storage/")) return null;
    return `${(process.env.IKM_PUBLIC_BASE_URL || "https://api.ikmalora.com").replace(/\/+$/, "")}${p}`;
};
const withFileUrl = (rows) => rows.map((a) => ({ ...a, file_url: ikmFileUrl(a.file_path) }));

const loadPr = async (id) => (await q(`SELECT * FROM tr_purchase_request WHERE pr_id = ? AND is_deleted = 0`, [id]))[0] || null;
const paidTotalOf = async (prId) => Number((await q(`SELECT COALESCE(SUM(nominal_bayar),0) t FROM tr_purchase_request_payment WHERE pr_id = ?`, [prId]))[0].t);

const syncHospitals = async (prId, hospitalIds) => {
    await q(`DELETE FROM tr_purchase_request_hospital WHERE pr_id = ?`, [prId]);
    if (hospitalIds.length) {
        const valid = await q(`SELECT id FROM mst_hospital WHERE id IN (?)`, [hospitalIds]);
        for (const h of valid) await q(`INSERT INTO tr_purchase_request_hospital (pr_id, hospital_id) VALUES (?,?)`, [prId, h.id]);
    }
};

// ── Baris daftar: gabungan pengajuan IKM + pengajuan Alora berkategori IKM ──
const IKM_LIST_SQL = () => `
    SELECT 'ikm' AS source, pr.pr_id, pr.pr_code, pr.type, pr.status, pr.employee_id, pr.employee_name, pr.department_name,
           we.department_id,
           COALESCE(pr.position_id, we.position_id) AS position_id,
           COALESCE(pp.position_name, pr.position_name, wp.position_name) AS position_name, pr.ga_qty, pr.paid_qty, pr.merk, pr.ga_merk,
           pr.jatuh_tempo, pr.termin_value, pr.termin_unit, pr.admin_fee, pr.vendor, pr.link_title,
           (SELECT GROUP_CONCAT(ph2.hospital_id) FROM tr_purchase_request_hospital ph2 WHERE ph2.pr_id = pr.pr_id) AS hospital_ids,
           pr.tanggal_pengajuan, pr.nama_barang, pr.qty, u.name AS satuan, pr.estimasi_harga,
           pr.nominal_bayar, pr.payment_method, pr.requires_spv, pr.requires_ga, pr.spv_employee_id, pr.spv_name,
           pr.rejection_reason, pr.created_at,
           (SELECT COALESCE(SUM(p.nominal_bayar),0) FROM tr_purchase_request_payment p WHERE p.pr_id = pr.pr_id) AS paid_total,
           (SELECT GROUP_CONCAT(h.hospital_name ORDER BY h.hospital_name SEPARATOR ', ')
              FROM tr_purchase_request_hospital ph JOIN mst_hospital h ON h.id = ph.hospital_id WHERE ph.pr_id = pr.pr_id) AS rumah_sakit
      FROM tr_purchase_request pr
      LEFT JOIN mst_unit u ON u.id = pr.satuan_id
      LEFT JOIN ${W()}.mst_employee we ON we.employee_id = pr.employee_id
      LEFT JOIN ${W()}.mst_position wp ON wp.position_id = we.position_id
      LEFT JOIN ${W()}.mst_position pp ON pp.position_id = pr.position_id
     WHERE pr.is_deleted = 0`;

const ALORA_LIST_SQL = () => `
    SELECT 'alora' AS source, a.pr_id, a.pr_code, a.type, a.status, a.employee_id, e.full_name AS employee_name, d.department_name,
           a.department_id,
           e.position_id, wp.position_name, a.ga_qty, a.paid_qty, a.merk, a.ga_merk,
           a.jatuh_tempo, a.termin_value, a.termin_unit, a.admin_fee, a.vendor, NULL AS hospital_ids,
           a.classification_id AS legacy_classification_id,
           a.tanggal_pengajuan, a.nama_barang, a.qty, s.satuan_name AS satuan, a.estimasi_harga,
           a.nominal_bayar, a.payment_method, 0 AS requires_spv, a.requires_ga, NULL AS spv_employee_id, NULL AS spv_name,
           a.rejection_reason, a.created_at,
           (SELECT COALESCE(SUM(p.nominal_bayar),0) FROM ${W()}.tr_purchase_request_payment p WHERE p.pr_id = a.pr_id) AS paid_total,
           NULL AS rumah_sakit
      FROM ${W()}.tr_purchase_request a
      LEFT JOIN ${W()}.mst_employee e ON e.employee_id = a.employee_id
      LEFT JOIN ${W()}.mst_department d ON d.department_id = a.department_id
      LEFT JOIN ${W()}.mst_position wp ON wp.position_id = e.position_id
      LEFT JOIN ${W()}.mst_satuan s ON s.satuan_id = a.satuan_id
     WHERE a.is_deleted = 0
       AND (a.company_id = ${IKM_COMPANY_ID}
            OR EXISTS (SELECT 1 FROM ${W()}.tr_purchase_request_scope sc WHERE sc.pr_id = a.pr_id AND sc.company_id = ${IKM_COMPANY_ID}))`;

let aloraSatuanOk = null;
const aloraListSql = async () => {
    await ensurePaidQty();
    // Nama tabel satuan Alora dicek sekali (hindari error bila skema berbeda)
    if (aloraSatuanOk === null) {
        const t = await q(`SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'mst_satuan' AND COLUMN_NAME = 'satuan_name'`, [process.env.DB_NAME]);
        aloraSatuanOk = Number(t[0].n) > 0;
    }
    let sql = ALORA_LIST_SQL();
    if (!aloraSatuanOk) sql = sql.replace(`s.satuan_name AS satuan`, `NULL AS satuan`).replace(/LEFT JOIN [^\n]*mst_satuan[^\n]*\n/, "");
    return sql;
};

const decorate = (r, me) => {
    const step = r.source === "ikm" ? nextStep(r, Number(r.paid_total)) : null;
    return {
        ...r,
        status_label: STATUS_LABEL[r.status] || "-",
        step,
        step_label: r.source === "ikm" ? STEP_LABEL[step] : `Pengajuan Alora · ${STATUS_LABEL[r.status] || "-"}`,
        can_act: r.source === "ikm" && canAct(me, r, step),
        read_only: r.source !== "ikm",
    };
};

// ════════════════════════════════════════════════════════════════════════════
// META
// ════════════════════════════════════════════════════════════════════════════
export const getMeta = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const [satuan, vendors, hospitals, classifications, banks, spvs, positions, allPositions] = await Promise.all([
            q(`SELECT id, name, code FROM mst_unit WHERE is_active = 1 ORDER BY name`),
            q(`SELECT id, nama_vendor FROM mst_vendor_ikm WHERE status IS NULL OR LOWER(status) IN ('aktif','active','1') ORDER BY nama_vendor`).catch(() => []),
            q(`SELECT id, hospital_name FROM mst_hospital ORDER BY hospital_name`),
            q(`SELECT id, classification_name, is_active FROM mst_purchase_classification ORDER BY classification_name`),
            q(`SELECT bank_id, bank_name FROM ${W()}.mst_bank ORDER BY bank_name`).catch(() => []),
            q(`SELECT e.employee_id, e.full_name, p.position_name
                 FROM ${W()}.mst_employee e LEFT JOIN ${W()}.mst_position p ON p.position_id = e.position_id
                WHERE e.company_id = ? AND e.job_level_id = ? AND e.is_deleted = 0 ORDER BY e.full_name`, [IKM_COMPANY_ID, SPV_LEVEL_ID]),
            q(...POSITIONS_SQL([positionCode(me.company_id)])),
            q(...POSITIONS_SQL(["IKM", "WAI"])),
        ]);
        res.json({
            me: {
                employee_id: me.employee_id, full_name: me.full_name, position_id: me.position_id, position_name: me.position_name,
                department_name: me.department_name, bank_id: me.bank_id, bank_name: me.bank_name,
                bank_account_number: me.bank_account_number, roles: me.roles,
            },
            satuan, vendors, hospitals, classifications, banks, spvs, positions, all_positions: allPositions,
        });
    } catch (err) {
        console.error("[pengajuan-ikm meta]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DAFTAR & DASHBOARD
// ════════════════════════════════════════════════════════════════════════════
const fetchRows = async (me, req) => {
    const { tab = "all", type, status, q: search, from, to, source } = req.query;
    let rows = await q(IKM_LIST_SQL());
    if (source !== "ikm") rows = rows.concat(await q(await aloraListSql()));
    rows = rows.map((r) => decorate(r, me));

    const mine = (r) => Number(r.employee_id) === Number(me.employee_id);
    if (tab === "me") rows = rows.filter(mine);
    else if (tab === "approval") rows = rows.filter((r) => r.can_act && !(r.step === "invoice" && !mine(r) && !me.roles.ga));
    else if (!me.roles.viewAll) rows = rows.filter((r) => mine(r) || Number(r.spv_employee_id) === Number(me.employee_id) || inMyDept(me, r.department_id));

    if (type) rows = rows.filter((r) => r.type === type);
    if (status) { const set = String(status).split(",").map(Number); rows = rows.filter((r) => set.includes(Number(r.status))); }
    if (from) rows = rows.filter((r) => String(r.tanggal_pengajuan).slice(0, 10) >= from);
    if (to) rows = rows.filter((r) => String(r.tanggal_pengajuan).slice(0, 10) <= to);
    if (search) {
        const s = String(search).toLowerCase();
        rows = rows.filter((r) => [r.pr_code, r.nama_barang, r.employee_name, r.rumah_sakit].some((v) => String(v || "").toLowerCase().includes(s)));
    }
    return rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
};

export const listPR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        res.json({ data: await fetchRows(me, req) });
    } catch (err) {
        console.error("[pengajuan-ikm list]", err);
        res.status(500).json({ message: err.message });
    }
};

export const getDashboard = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const rows = await fetchRows(me, { query: { ...req.query, tab: "all" } });
        const sum = (arr, f) => arr.reduce((t, r) => t + Number(f(r) || 0), 0);
        const ikm = rows.filter((r) => r.source === "ikm");
        res.json({
            total: rows.length,
            ikm_count: ikm.length,
            alora_count: rows.length - ikm.length,
            need_action: rows.filter((r) => r.can_act).length,
            by_status: [1, 2, 4, 5, 6, 7, 9].map((s) => ({ status: s, label: STATUS_LABEL[s], count: rows.filter((r) => Number(r.status) === s).length })),
            estimasi_total: sum(rows.filter((r) => Number(r.status) !== 9), (r) => Number(r.estimasi_harga) * Number(r.qty || 1)),
            dibayar_total: sum(rows, (r) => r.paid_total),
            recent: rows.slice(0, 8),
        });
    } catch (err) {
        console.error("[pengajuan-ikm dashboard]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DASHBOARD PER KLASIFIKASI (sama dengan Pengajuan Alora, scope = POSISI)
//   filter : position_ids, hospital_ids (0 = internal IKM), date_from, date_to,
//            statuses, type, search, classification_keys
//   Selain Finance/GA/Direktur/management Alora dipaksa ke posisinya sendiri.
// ════════════════════════════════════════════════════════════════════════════
const ALL_STATUSES = [1, 2, 3, 4, 5, 6, 7, 9];
const filterIds = (raw) => (raw === undefined || raw === null ? null : idList(raw));
const filterIds0 = (raw) => (raw === undefined || raw === null ? null
    : [...new Set(parseList(raw).map(Number).filter((n) => Number.isInteger(n) && n >= 0))]);
const keyList = (raw) => (raw === undefined || raw === null ? null : parseList(raw).map(String).filter(Boolean));
const clsKey = (name) => `n:${String(name || "").trim().toLowerCase()}`;
const NONE_KEY = "none";

/** Nominal PR: nominal bayar bila sudah ada; selain itu estimasi (IKM: estimasi satuan × qty). */
const prAmount = (r) => {
    if (Number(r.nominal_bayar) > 0) return Number(r.nominal_bayar);
    if (r.source === "alora") return Number(r.estimasi_harga) || 0;
    return (Number(r.estimasi_harga) || 0) * (r.type === "reimburse" ? 1 : Number(r.paid_qty ?? r.ga_qty ?? r.qty ?? 1));
};

/** Baris dalam scope (posisi/rumah sakit/tanggal) — tanpa filter status/tipe/cari/klasifikasi. */
const scopeRows = async (me, query) => {
    let rows = (await q(IKM_LIST_SQL())).concat(await q(await aloraListSql()));
    if (me.roles.deptScope) {
        rows = rows.filter((r) => inMyDept(me, r.department_id));
    } else if (!me.roles.viewAll) {
        rows = me.position_id
            ? rows.filter((r) => Number(r.position_id) === Number(me.position_id))
            : rows.filter((r) => Number(r.employee_id) === Number(me.employee_id));
    } else {
        const pos = filterIds(query.position_ids);
        if (pos) rows = rows.filter((r) => pos.includes(Number(r.position_id)));
    }
    const hos = filterIds0(query.hospital_ids);
    if (hos) {
        rows = rows.filter((r) => {
            const ids = String(r.hospital_ids || "").split(",").filter(Boolean).map(Number);
            return ids.length ? ids.some((id) => hos.includes(id)) : hos.includes(0);
        });
    }
    const from = query.date_from, to = query.date_to;
    if (from) rows = rows.filter((r) => String(r.tanggal_pengajuan).slice(0, 10) >= from);
    if (to) rows = rows.filter((r) => String(r.tanggal_pengajuan).slice(0, 10) <= to);
    return rows.map((r) => ({ ...decorate(r, me), pr_nominal: prAmount(r) }));
};

const ymd = (d) => {
    if (!d) return "";
    if (d instanceof Date) return new Date(d.getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10);
    return String(d).slice(0, 10);
};

/** Alokasi nominal PR ke klasifikasi (aturan sama dengan Pengajuan Alora). */
const allocate = async (rows) => {
    const ikmIds = rows.filter((r) => r.source === "ikm").map((r) => r.pr_id);
    const alrIds = rows.filter((r) => r.source === "alora").map((r) => r.pr_id);
    const [ik, al, legacy] = await Promise.all([
        ikmIds.length ? q(`SELECT k.pr_id, k.nominal, m.classification_name FROM tr_purchase_request_classification k
                            JOIN mst_purchase_classification m ON m.id = k.classification_id WHERE k.pr_id IN (?)`, [ikmIds]) : [],
        alrIds.length ? q(`SELECT k.pr_id, k.nominal, m.classification_name FROM ${W()}.tr_purchase_request_classification k
                            JOIN ${W()}.mst_purchase_classification m ON m.id = k.classification_id WHERE k.pr_id IN (?)`, [alrIds]) : [],
        alrIds.length ? q(`SELECT id, classification_name FROM ${W()}.mst_purchase_classification`) : [],
    ]);
    const legacyName = new Map(legacy.map((m) => [Number(m.id), m.classification_name]));
    const by = new Map();
    for (const k of ik) by.set(`ikm:${k.pr_id}`, [...(by.get(`ikm:${k.pr_id}`) || []), k]);
    for (const k of al) by.set(`alora:${k.pr_id}`, [...(by.get(`alora:${k.pr_id}`) || []), k]);

    const out = [];
    for (const r of rows) {
        const amt = r.pr_nominal;
        const ks = by.get(`${r.source}:${r.pr_id}`) || [];
        if (!ks.length) {
            const nm = r.source === "alora" ? legacyName.get(Number(r.legacy_classification_id)) : null;
            out.push({ r, key: nm ? clsKey(nm) : NONE_KEY, name: nm || "Belum Diklasifikasi", amt });
            continue;
        }
        const filled = ks.reduce((t, k) => t + (k.nominal == null ? 0 : Number(k.nominal)), 0);
        const nulls = ks.filter((k) => k.nominal == null).length;
        for (const k of ks) {
            let a;
            if (ks.length === 1) a = amt;
            else if (!nulls && filled > 0) a = Number(k.nominal) * amt / filled;
            else a = k.nominal != null ? Number(k.nominal) : Math.max(amt - filled, 0) / nulls;
            out.push({ r, key: clsKey(k.classification_name), name: k.classification_name, amt: a });
        }
    }
    return out;
};

/** Baris + alokasi sesuai seluruh filter dashboard. */
const classificationData = async (me, query) => {
    let rows = await scopeRows(me, query);
    const st = (filterIds(query.statuses) || []).filter((x) => ALL_STATUSES.includes(x));
    rows = rows.filter((r) => (st.length ? st : [6, 7]).includes(Number(r.status)));
    if (query.type === "pengajuan" || query.type === "reimburse") rows = rows.filter((r) => r.type === query.type);
    const search = String(query.search || "").trim().toLowerCase();
    if (search) rows = rows.filter((r) => [r.pr_code, r.nama_barang, r.employee_name].some((v) => String(v || "").toLowerCase().includes(search)));
    let alloc = await allocate(rows);
    const keys = keyList(query.classification_keys);
    if (keys) {
        alloc = alloc.filter((a) => keys.includes(a.key));
        const keep = new Set(alloc.map((a) => `${a.r.source}:${a.r.pr_id}`));
        rows = rows.filter((r) => keep.has(`${r.source}:${r.pr_id}`));
    }
    return { rows, alloc };
};

// Saran "Nama Barang" dari pengajuan IKM sebelumnya (unik, paling sering dulu)
export const getNameSuggestions = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const type = req.query.type === "reimburse" ? "reimburse" : "pengajuan";
        const rows = await q(`SELECT MIN(TRIM(nama_barang)) AS nama, COUNT(*) AS n, MAX(created_at) AS last_at
             FROM tr_purchase_request
             WHERE is_deleted = 0 AND type = ? AND TRIM(COALESCE(nama_barang,'')) <> ''
             GROUP BY LOWER(TRIM(nama_barang))
             ORDER BY n DESC, last_at DESC
             LIMIT 2000`, [type]);
        res.json({ data: rows.map((r) => r.nama) });
    } catch (err) {
        console.error("[pengajuan-ikm name-suggestions]", err);
        res.status(500).json({ message: err.message });
    }
};

export const getPositions = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        res.json({ data: await q(...POSITIONS_SQL(["IKM", "WAI"])) });
    } catch (err) {
        console.error("[pengajuan-ikm positions]", err);
        res.status(500).json({ message: err.message });
    }
};

export const getClassificationOptions = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const [ikm, alora] = await Promise.all([
            q(`SELECT classification_name FROM mst_purchase_classification`),
            q(`SELECT DISTINCT m.classification_name FROM ${W()}.mst_purchase_classification m
                 JOIN ${W()}.tr_purchase_request_classification k ON k.classification_id = m.id
                 JOIN ${W()}.tr_purchase_request a ON a.pr_id = k.pr_id AND a.is_deleted = 0
                WHERE a.company_id = ${IKM_COMPANY_ID}
                   OR EXISTS (SELECT 1 FROM ${W()}.tr_purchase_request_scope sc WHERE sc.pr_id = a.pr_id AND sc.company_id = ${IKM_COMPANY_ID})`).catch(() => []),
        ]);
        const map = new Map();
        for (const r of [...ikm, ...alora]) if (r.classification_name) map.set(clsKey(r.classification_name), r.classification_name);
        const data = [...map].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
        data.push({ value: NONE_KEY, label: "Belum Diklasifikasi" });
        res.json({ data });
    } catch (err) {
        console.error("[pengajuan-ikm classification options]", err);
        res.status(500).json({ message: err.message });
    }
};

export const getByClassification = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 5);
        const dir = String(req.query.sort).toLowerCase() === "asc" ? 1 : -1;
        const { rows, alloc } = await classificationData(me, req.query);

        const groups = new Map();
        for (const a of alloc) {
            const g = groups.get(a.key) || { key: a.key, classification_name: a.name, prs: new Set(), total_nominal: 0 };
            g.prs.add(`${a.r.source}:${a.r.pr_id}`);
            g.total_nominal += a.amt;
            groups.set(a.key, g);
        }
        const list = [...groups.values()]
            .map((g) => ({ key: g.key, classification_name: g.classification_name, pr_count: g.prs.size, total_nominal: Math.round(g.total_nominal) }))
            .sort((x, y) => dir * (x.total_nominal - y.total_nominal) || x.classification_name.localeCompare(y.classification_name));

        const summary = { pengajuan: { count: 0, nominal: 0 }, reimburse: { count: 0, nominal: 0 }, grandTotal: 0 };
        for (const r of rows) {
            const b = summary[r.type]; if (!b) continue;
            b.count += 1; b.nominal += r.pr_nominal; summary.grandTotal += r.pr_nominal;
        }
        res.json({ data: list.slice((page - 1) * limit, page * limit), total: list.length, page, limit, summary });
    } catch (err) {
        console.error("[pengajuan-ikm by-classification]", err);
        res.status(500).json({ message: "Gagal memuat data per klasifikasi" });
    }
};

export const getClassificationItems = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const key = String(req.query.key || "");
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, parseInt(req.query.limit) || 10);
        const dir = String(req.query.sort).toLowerCase() === "asc" ? 1 : -1;
        const { alloc } = await classificationData(me, req.query);
        const items = alloc.filter((a) => a.key === key)
            .sort((x, y) => dir * (x.amt - y.amt) || Number(y.r.pr_id) - Number(x.r.pr_id));
        res.json({
            data: items.slice((page - 1) * limit, page * limit).map(({ r, amt }) => ({
                source: r.source, pr_id: r.pr_id, pr_code: r.pr_code, type: r.type, status: r.status,
                status_label: r.status_label, step_label: r.step_label,
                nama_barang: r.nama_barang, pengaju_name: r.employee_name, position_name: r.position_name,
                rumah_sakit: r.rumah_sakit, tanggal_pengajuan: r.tanggal_pengajuan,
                alloc_nominal: Math.round(amt), pr_nominal: Math.round(r.pr_nominal),
            })),
            total: items.length,
            total_nominal: Math.round(items.reduce((t, a) => t + a.amt, 0)),
            page, limit,
        });
    } catch (err) {
        console.error("[pengajuan-ikm by-classification items]", err);
        res.status(500).json({ message: "Gagal memuat detail klasifikasi" });
    }
};

export const exportByClassification = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const { rows, alloc } = await classificationData(me, req.query);
        const names = new Map();
        for (const a of alloc) {
            const k = `${a.r.source}:${a.r.pr_id}`;
            names.set(k, [...new Set([...(names.get(k) || []), a.name])]);
        }
        const data = rows
            .sort((a, b) => ymd(b.tanggal_pengajuan).localeCompare(ymd(a.tanggal_pengajuan)) || Number(b.pr_id) - Number(a.pr_id))
            .map((r) => ({
                source: r.source, pr_code: r.pr_code, type: r.type, status_label: r.status_label,
                tanggal_pengajuan: ymd(r.tanggal_pengajuan), pengaju_name: r.employee_name, position_name: r.position_name,
                rumah_sakit: r.rumah_sakit, nama_barang: r.nama_barang, qty: r.paid_qty ?? r.ga_qty ?? r.qty, satuan: r.satuan,
                classification_name: (names.get(`${r.source}:${r.pr_id}`) || []).join(", "),
                pr_nominal: Math.round(r.pr_nominal), paid_total: Math.round(Number(r.paid_total) || 0),
                payment_method: r.payment_method,
            }));
        res.json({ data });
    } catch (err) {
        console.error("[pengajuan-ikm by-classification export]", err);
        res.status(500).json({ message: "Gagal menyiapkan Excel" });
    }
};

export const getCredit = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        if (!(me.roles.ga || me.roles.finance || me.roles.direktur)) return res.status(403).json({ message: "Hanya Finance / GA" });
        let rows = (await scopeRows(me, req.query)).filter((r) => r.payment_method === "kredit" && Number(r.nominal_bayar) > 0 && Number(r.status) !== 9);
        rows = rows.map((r) => {
            const target = Number(r.nominal_bayar), paid = Number(r.paid_total) || 0;
            return { ...r, target, total_paid: paid, sisa: Math.max(0, target - paid), is_lunas: paid + 0.5 >= target };
        });
        const summary = {
            totalTarget: rows.reduce((t, r) => t + r.target, 0),
            totalPaid: rows.reduce((t, r) => t + r.total_paid, 0),
            totalSisa: rows.reduce((t, r) => t + r.sisa, 0),
            countAll: rows.length,
            countUnpaid: rows.filter((r) => !r.is_lunas).length,
            countPaid: rows.filter((r) => r.is_lunas).length,
        };
        if (req.query.status === "unpaid") rows = rows.filter((r) => !r.is_lunas);
        if (req.query.status === "paid") rows = rows.filter((r) => r.is_lunas);
        const search = String(req.query.search || "").trim().toLowerCase();
        if (search) rows = rows.filter((r) => [r.pr_code, r.nama_barang, r.employee_name].some((v) => String(v || "").toLowerCase().includes(search)));
        rows.sort((a, b) => ymd(a.jatuh_tempo || "9999").localeCompare(ymd(b.jatuh_tempo || "9999")));
        res.json({
            data: rows.map((r) => ({
                source: r.source, pr_id: r.pr_id, pr_code: r.pr_code, nama_barang: r.nama_barang, pengaju_name: r.employee_name,
                position_name: r.position_name, jatuh_tempo: r.jatuh_tempo, termin_value: r.termin_value, termin_unit: r.termin_unit,
                nominal_bayar: r.target, total_paid: r.total_paid, sisa: r.sisa, is_lunas: r.is_lunas, can_act: r.can_act,
            })),
            summary,
        });
    } catch (err) {
        console.error("[pengajuan-ikm credit]", err);
        res.status(500).json({ message: "Gagal memuat data kredit" });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// DETAIL
// ════════════════════════════════════════════════════════════════════════════
export const getDetail = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const { source, id } = req.params;

        if (source === "alora") {
            const rows = await q(`${await aloraListSql()} AND a.pr_id = ?`, [id]);
            if (!rows.length) return res.status(404).json({ message: "Data tidak ditemukan" });
            const own = Number(rows[0].employee_id) === Number(me.employee_id);
            if (!me.roles.viewAll && !own && !inMyDept(me, rows[0].department_id)) {
                return res.status(403).json({ message: "Anda tidak berhak melihat pengajuan ini" });
            }
            const extra = (await q(`SELECT a.deskripsi, a.merk, a.alasan_pembelian, a.vendor, a.link_url, a.ga_note, a.finance_note, a.spv_note
                                      FROM ${W()}.tr_purchase_request a WHERE a.pr_id = ?`, [id]))[0] || {};
            const attachments = await q(`SELECT attachment_id, 'lampiran' kind, file_path, original_name, mime_type, uploaded_at FROM ${W()}.tr_purchase_request_attachment WHERE pr_id = ?`, [id]);
            const logs = await q(`SELECT log_id, action, by_name, note, logged_at FROM ${W()}.tr_purchase_request_log WHERE pr_id = ? ORDER BY log_id`, [id]);
            return res.json({ data: { ...decorate(rows[0], me), ...extra, attachments, logs, payments: [], classifications: [], hospitals: [] } });
        }

        const pr = await loadPr(id);
        if (!pr) return res.status(404).json({ message: "Data tidak ditemukan" });
        const [attachments, payments, logs, classifications, hospitals, unit, bank, vendor, company] = await Promise.all([
            q(`SELECT * FROM tr_purchase_request_attachment WHERE pr_id = ? ORDER BY attachment_id`, [id]),
            q(`SELECT * FROM tr_purchase_request_payment WHERE pr_id = ? ORDER BY payment_id`, [id]),
            q(`SELECT * FROM tr_purchase_request_log WHERE pr_id = ? ORDER BY log_id`, [id]),
            q(`SELECT c.classification_id, m.classification_name, c.nominal FROM tr_purchase_request_classification c
                 JOIN mst_purchase_classification m ON m.id = c.classification_id WHERE c.pr_id = ?`, [id]),
            q(`SELECT h.id, h.hospital_name FROM tr_purchase_request_hospital ph JOIN mst_hospital h ON h.id = ph.hospital_id WHERE ph.pr_id = ?`, [id]),
            pr.satuan_id ? q(`SELECT name FROM mst_unit WHERE id = ?`, [pr.satuan_id]) : [],
            pr.bank_id ? q(`SELECT bank_name FROM ${W()}.mst_bank WHERE bank_id = ?`, [pr.bank_id]).catch(() => []) : [],
            pr.vendor_id ? q(`SELECT nama_vendor, alamat, no_telepon_1 FROM mst_vendor_ikm WHERE id = ?`, [pr.vendor_id]).catch(() => []) : [],
            q(`SELECT company_name, address FROM ${W()}.mst_company WHERE company_id = ?`, [IKM_COMPANY_ID]).catch(() => []),
        ]);
        const paid = payments.reduce((t, p) => t + Number(p.nominal_bayar), 0);
        const step = nextStep(pr, paid);
        const mine = Number(pr.employee_id) === Number(me.employee_id);
        const prDept = me.roles.deptScope
            ? (await q(`SELECT department_id FROM ${W()}.mst_employee WHERE employee_id = ?`, [pr.employee_id]))[0]?.department_id
            : null;
        if (!me.roles.viewAll && !mine && Number(pr.spv_employee_id) !== Number(me.employee_id) && !inMyDept(me, prDept)) {
            return res.status(403).json({ message: "Anda tidak berhak melihat pengajuan ini" });
        }
        res.json({
            data: {
                ...pr, source: "ikm",
                satuan: unit[0]?.name || null, bank_name: bank[0]?.bank_name || null, vendor_name: vendor[0]?.nama_vendor || pr.vendor,
                vendor_alamat: vendor[0]?.alamat || null, vendor_telepon: vendor[0]?.no_telepon_1 || null,
                company_name: company[0]?.company_name || "PT Intersolusi Karya Mandiri", company_address: company[0]?.address || null,
                status_label: STATUS_LABEL[pr.status], step, step_label: STEP_LABEL[step],
                paid_total: paid, sisa_bayar: Math.max(0, Number(pr.nominal_bayar || 0) - paid),
                attachments: withFileUrl(attachments), payments, logs, classifications, hospitals,
                can_act: canAct(me, pr, step),
                can_reject: ["spv", "ga", "finance", "payment"].includes(step) && canAct(me, pr, step) && !(step === "payment" && Number(pr.status) === 6),
                can_edit: mine && [1, 9].includes(Number(pr.status)) && !pr.approved_spv_at && !pr.approved_ga_at,
                can_delete: mine && [1, 9].includes(Number(pr.status)) && !pr.approved_spv_at && !pr.approved_ga_at,
                ...adminEditFlags(me, pr, payments.length),
            },
        });
    } catch (err) {
        console.error("[pengajuan-ikm detail]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// BUAT / UBAH / HAPUS
// ════════════════════════════════════════════════════════════════════════════
const readForm = (body, me) => {
    const type = body.type === "reimburse" ? "reimburse" : "pengajuan";
    const f = {
        type,
        requires_spv: String(body.requires_spv) === "1" || body.requires_spv === true || body.requires_spv === "true" ? 1 : 0,
        spv_employee_id: Number(body.spv_employee_id) || null,
        position_id: Number(body.position_id) || null,
        requires_ga: type === "reimburse" ? 0 : 1, // Pengajuan IKM wajib GA; reimburse langsung ke Finance
        tanggal_pengajuan: /^\d{4}-\d{2}-\d{2}$/.test(String(body.tanggal_pengajuan || "")) ? body.tanggal_pengajuan : null,
        nama_barang: titleCase(clean(body.nama_barang)),
        deskripsi: clean(body.deskripsi),
        merk: clean(body.merk),
        qty: num(body.qty) || 1,
        satuan_id: Number(body.satuan_id) || null,
        estimasi_harga: num(body.estimasi_harga),
        alasan_pembelian: clean(body.alasan_pembelian),
        bank_id: Number(body.bank_id) || null,
        nomor_rekening: clean(body.nomor_rekening),
        atas_nama: titleCase(clean(body.atas_nama)),
        receive_method: type === "reimburse" ? (body.receive_method === "tunai" ? "tunai" : "transfer") : null,
        // Vendor dipilih GA saat approval (bukan oleh pengaju); pengaju cukup isi link / sumber
        vendor_id: null,
        vendor: null,
        link_title: clean(body.link_title),
        link_url: clean(body.link_url),
    };
    if (!f.requires_spv) f.spv_employee_id = null;
    const errors = [];
    if (!f.nama_barang) errors.push(type === "reimburse" ? "Keperluan wajib diisi" : "Nama barang wajib diisi");
    if (!f.estimasi_harga || f.estimasi_harga <= 0) errors.push(type === "reimburse" ? "Nominal wajib diisi" : "Estimasi harga wajib diisi");
    if (me?.roles?.isSpvLevel) { f.requires_spv = 0; f.spv_employee_id = null; }
    // Pengaju adalah GA → tidak perlu meng-ACC pengajuannya sendiri, langsung ke Finance
    if (me?.roles?.ga) f.requires_ga = 0;
    if (f.requires_spv && !f.spv_employee_id) errors.push("Pilih SPV yang akan menyetujui");
    if (!f.position_id) errors.push("Jabatan wajib dipilih");
    if (f.receive_method === "tunai") { f.bank_id = null; f.nomor_rekening = null; f.atas_nama = null; }
    if (f.receive_method === "transfer" && (!f.bank_id || !f.nomor_rekening || !f.atas_nama)) errors.push("Rekening tujuan reimburse wajib diisi");
    return { f, errors };
};

// Jabatan mengikuti perusahaan pengaju: karyawan IKM → posisi IKM, management Alora → posisi WAI
const positionCode = (companyId) => (Number(companyId) === ALORA_COMPANY_ID ? "WAI" : "IKM");
const POSITIONS_SQL = (codes = ["IKM"]) => [
    `SELECT position_id, position_name, company_code FROM ${W()}.mst_position
      WHERE company_code IN (?) AND is_active = 1 ORDER BY company_code = 'IKM' DESC, position_name`, [codes]];
const validPosition = async (positionId, companyId = IKM_COMPANY_ID) => {
    if (!positionId) return null;
    const r = await q(`SELECT position_id, position_name FROM ${W()}.mst_position
                        WHERE position_id = ? AND company_code = ? AND is_active = 1`, [positionId, positionCode(companyId)]);
    return r[0] || null;
};

const validSpv = async (spvId) => {
    if (!spvId) return null;
    const r = await q(`SELECT employee_id, full_name FROM ${W()}.mst_employee WHERE employee_id = ? AND company_id = ? AND job_level_id = ? AND is_deleted = 0`,
        [spvId, IKM_COMPANY_ID, SPV_LEVEL_ID]);
    return r[0] || null;
};

export const createPR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const { f, errors } = readForm(req.body, me);
        if (me.roles.isSpvLevel) { f.requires_spv = 0; f.spv_employee_id = null; }
        if (errors.length) return res.status(400).json({ message: errors.join(", ") });
        const spv = f.requires_spv ? await validSpv(f.spv_employee_id) : null;
        if (f.requires_spv && !spv) return res.status(400).json({ message: "SPV tidak valid (harus Supervisor IKM)" });
        const pos = await validPosition(f.position_id, me.company_id);
        if (!pos) return res.status(400).json({ message: "Jabatan tidak valid" });

        let prId = null; let code = null;
        for (let attempt = 0; attempt < 3 && !prId; attempt++) {
            code = await generateCode(f.type);
            try {
                const r = await q(`INSERT INTO tr_purchase_request
                    (pr_code, type, requires_spv, spv_employee_id, spv_name, requires_ga, employee_id, employee_name, position_id, position_name, department_name,
                     tanggal_pengajuan, nama_barang, deskripsi, merk, qty, satuan_id, estimasi_harga, alasan_pembelian,
                     bank_id, nomor_rekening, atas_nama, receive_method, vendor_id, vendor, link_title, link_url, status)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?, COALESCE(?, CURDATE()),?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1)`,
                [code, f.type, f.requires_spv, spv?.employee_id ?? null, spv?.full_name ?? null, f.requires_ga,
                    me.employee_id, me.full_name, pos.position_id, pos.position_name, me.department_name,
                    f.tanggal_pengajuan, f.nama_barang, f.deskripsi, f.merk, f.qty, f.satuan_id, f.estimasi_harga, f.alasan_pembelian,
                    f.bank_id, f.nomor_rekening, f.atas_nama, f.receive_method, f.vendor_id, f.vendor, f.link_title, f.link_url]);
                prId = r.insertId;
            } catch (e) { if (e.code !== "ER_DUP_ENTRY") throw e; }
        }
        if (!prId) return res.status(500).json({ message: "Gagal membuat nomor pengajuan, coba lagi" });
        await syncHospitals(prId, idList(req.body.hospital_ids));
        await saveFiles(prId, req.files, "lampiran", me);
        const flow = [f.requires_spv ? `SPV ${titleCase(spv.full_name)}` : null, f.requires_ga ? "GA" : null, "Finance"].filter(Boolean).join(" → ")
            + (me.roles.ga && f.type === "pengajuan" ? " (tanpa GA: pengaju adalah GA)" : "");
        await writeLog(prId, "DIAJUKAN", me, `Jabatan: ${pos.position_name} · Alur: ${flow}`);
        res.json({ message: `Pengajuan ${code} berhasil dibuat`, pr_id: prId, pr_code: code });
    } catch (err) {
        console.error("[pengajuan-ikm create]", err);
        res.status(500).json({ message: err.message });
    }
};

export const updatePR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const pr = await loadPr(req.params.id);
        if (!pr) return res.status(404).json({ message: "Data tidak ditemukan" });
        if (Number(pr.employee_id) !== Number(me.employee_id)) return res.status(403).json({ message: "Hanya pengaju yang bisa mengubah" });
        if (![1, 9].includes(Number(pr.status)) || pr.approved_spv_at || pr.approved_ga_at) {
            return res.status(400).json({ message: "Pengajuan yang sudah diproses tidak bisa diubah" });
        }
        const { f, errors } = readForm({ ...req.body, type: pr.type }, me);
        if (me.roles.isSpvLevel) { f.requires_spv = 0; f.spv_employee_id = null; }
        if (errors.length) return res.status(400).json({ message: errors.join(", ") });
        const spv = f.requires_spv ? await validSpv(f.spv_employee_id) : null;
        if (f.requires_spv && !spv) return res.status(400).json({ message: "SPV tidak valid (harus Supervisor IKM)" });
        const pos = await validPosition(f.position_id, me.company_id);
        if (!pos) return res.status(400).json({ message: "Jabatan tidak valid" });

        await q(`UPDATE tr_purchase_request SET requires_spv=?, position_id=?, position_name=?, spv_employee_id=?, spv_name=?, requires_ga=?,
                    tanggal_pengajuan=COALESCE(?, tanggal_pengajuan), nama_barang=?, deskripsi=?, merk=?, qty=?, satuan_id=?, estimasi_harga=?,
                    alasan_pembelian=?, bank_id=?, nomor_rekening=?, atas_nama=?, receive_method=?, link_title=?, link_url=?,
                    status=1, rejected_by=NULL, rejected_name=NULL, rejected_at=NULL, rejection_reason=NULL
                  WHERE pr_id=?`,
            [f.requires_spv, pos.position_id, pos.position_name, spv?.employee_id ?? null, spv?.full_name ?? null, f.requires_ga,
                f.tanggal_pengajuan, f.nama_barang, f.deskripsi, f.merk, f.qty, f.satuan_id, f.estimasi_harga,
                f.alasan_pembelian, f.bank_id, f.nomor_rekening, f.atas_nama, f.receive_method, f.link_title, f.link_url, pr.pr_id]);
        await syncHospitals(pr.pr_id, idList(req.body.hospital_ids));
        await saveFiles(pr.pr_id, req.files, "lampiran", me);
        const posNote = String(pr.position_name || "") !== pos.position_name ? `Jabatan: ${pr.position_name || "-"} → ${pos.position_name}` : null;
        await writeLog(pr.pr_id, Number(pr.status) === 9 ? "DIAJUKAN_ULANG" : "DIUBAH", me, posNote);
        res.json({ message: "Pengajuan berhasil diperbarui" });
    } catch (err) {
        console.error("[pengajuan-ikm update]", err);
        res.status(500).json({ message: err.message });
    }
};

export const deletePR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const pr = await loadPr(req.params.id);
        if (!pr) return res.status(404).json({ message: "Data tidak ditemukan" });
        if (Number(pr.employee_id) !== Number(me.employee_id)) return res.status(403).json({ message: "Hanya pengaju yang bisa menghapus" });
        if (![1, 9].includes(Number(pr.status)) || pr.approved_spv_at || pr.approved_ga_at) {
            return res.status(400).json({ message: "Pengajuan yang sudah diproses tidak bisa dihapus" });
        }
        await q(`UPDATE tr_purchase_request SET is_deleted = 1 WHERE pr_id = ?`, [pr.pr_id]);
        await writeLog(pr.pr_id, "DIHAPUS", me);
        res.json({ message: "Pengajuan dihapus" });
    } catch (err) {
        console.error("[pengajuan-ikm delete]", err);
        res.status(500).json({ message: err.message });
    }
};

export const deleteAttachment = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const att = (await q(`SELECT * FROM tr_purchase_request_attachment WHERE attachment_id = ?`, [req.params.attachmentId]))[0];
        if (!att) return res.status(404).json({ message: "Lampiran tidak ditemukan" });
        const pr = await loadPr(att.pr_id);
        const ownerOk = pr && Number(pr.employee_id) === Number(me.employee_id) && [1, 9].includes(Number(pr.status));
        if (!pr || att.kind !== "lampiran" || !(ownerOk || adminEditFlags(me, pr).can_manage_attachments)) {
            return res.status(403).json({ message: "Lampiran tidak bisa dihapus" });
        }
        await q(`DELETE FROM tr_purchase_request_attachment WHERE attachment_id = ?`, [att.attachment_id]);
        if (!String(att.file_path).startsWith("/storage/")) removeFile(att.file_path); // file IKM-Mobile ada di server IKM
        await writeLog(pr.pr_id, "LAMPIRAN_DIHAPUS", me, att.original_name);
        res.json({ message: "Lampiran dihapus" });
    } catch (err) {
        console.error("[pengajuan-ikm delete attachment]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// EDIT OLEH FINANCE / ADMIN FINANCE / GA (sama seperti Pengajuan Alora)
//   - Edit Data      : pengaju, jabatan, rumah sakit   → Finance/Admin kapan saja, GA sebelum Finance
//   - Edit Barang    : nama, merk, qty, harga, alasan  → Finance/Admin kapan saja, GA sebelum Finance
//   - Edit Pembayaran: nominal, biaya admin, klasifikasi → Finance/Admin setelah dibayar
//   - Lampiran       : tambah / hapus                  → Finance/Admin, GA sebelum Finance
// Setiap perubahan dicatat di riwayat beserta nilai lama → baru.
// ════════════════════════════════════════════════════════════════════════════
const adminEditFlags = (me, pr, paymentCount = 0) => {
    const st = Number(pr.status);
    const gaEarly = me.roles.ga && pr.type !== "reimburse" && st < 5 && st !== 9;
    const editor = !!me.roles.editor;
    return {
        can_edit_data: editor || gaEarly,
        can_edit_item: editor || gaEarly,
        can_edit_payment: editor && [6, 7].includes(st),
        can_edit_payment_nominal: editor && [6, 7].includes(st) && paymentCount === 1,
        can_manage_attachments: editor || gaEarly,
    };
};

const loadForEdit = async (req, res, me, flag) => {
    const pr = await loadPr(req.params.id);
    if (!pr) { res.status(404).json({ message: "Data tidak ditemukan" }); return null; }
    const pays = await q(`SELECT payment_id, nominal_bayar FROM tr_purchase_request_payment WHERE pr_id = ?`, [pr.pr_id]);
    if (!adminEditFlags(me, pr, pays.length)[flag]) { res.status(403).json({ message: "Anda tidak berhak mengubah bagian ini" }); return null; }
    return { pr, pays };
};

const fmtRp = (v) => (v == null || v === "" ? "-" : `Rp${Number(v).toLocaleString("id-ID")}`);
const diff = (label, a, b, f = (x) => (x == null || x === "" ? "-" : String(x))) =>
    f(a) === f(b) ? null : `${label}: ${f(a)} → ${f(b)}`;

export const getEmployeeOptions = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        if (!me.roles.editor && !me.roles.ga) return res.status(403).json({ message: "Akses ditolak" });
        const rows = await q(`SELECT e.employee_id, e.full_name, e.company_id, e.position_id, p.position_name
                                FROM ${W()}.mst_employee e
                                LEFT JOIN ${W()}.mst_position p ON p.position_id = e.position_id
                               WHERE e.is_deleted = 0 AND e.company_id IN (?, ?)
                               ORDER BY e.company_id = ? DESC, e.full_name`, [IKM_COMPANY_ID, ALORA_COMPANY_ID, IKM_COMPANY_ID]);
        res.json({ data: rows });
    } catch (err) { res.status(500).json({ message: err.message }); }
};

export const editData = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForEdit(req, res, me, "can_edit_data"); if (!ctx) return;
        const { pr } = ctx;
        const emp = (await q(`SELECT employee_id, full_name, company_id FROM ${W()}.mst_employee
                               WHERE employee_id = ? AND is_deleted = 0 AND company_id IN (?, ?)`,
            [Number(req.body.employee_id), IKM_COMPANY_ID, ALORA_COMPANY_ID]))[0];
        if (!emp) return res.status(400).json({ message: "Pengaju tidak valid" });
        const pos = await validPosition(Number(req.body.position_id), emp.company_id);
        if (!pos) return res.status(400).json({ message: "Jabatan tidak valid untuk perusahaan pengaju" });
        const newHosp = idList(req.body.hospital_ids);

        const oldHosp = await q(`SELECT h.id, h.hospital_name FROM tr_purchase_request_hospital ph JOIN mst_hospital h ON h.id = ph.hospital_id WHERE ph.pr_id = ? ORDER BY h.hospital_name`, [pr.pr_id]);
        const newHospNames = newHosp.length ? await q(`SELECT hospital_name FROM mst_hospital WHERE id IN (?) ORDER BY hospital_name`, [newHosp]) : [];

        await q(`UPDATE tr_purchase_request SET employee_id=?, employee_name=?, position_id=?, position_name=? WHERE pr_id=?`,
            [emp.employee_id, emp.full_name, pos.position_id, pos.position_name, pr.pr_id]);
        await syncHospitals(pr.pr_id, newHosp);

        const note = [
            diff("Pengaju", pr.employee_name, emp.full_name),
            diff("Jabatan", pr.position_name, pos.position_name),
            diff("Rumah Sakit", oldHosp.map((h) => h.hospital_name).join(", ") || "Internal IKM", newHospNames.map((h) => h.hospital_name).join(", ") || "Internal IKM"),
        ].filter(Boolean).join(" · ");
        if (note) await writeLog(pr.pr_id, "DATA_DIUBAH", me, note);
        res.json({ message: note ? "Data pengajuan diperbarui" : "Tidak ada perubahan" });
    } catch (err) {
        console.error("[pengajuan-ikm edit data]", err);
        res.status(500).json({ message: err.message });
    }
};

export const editItem = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForEdit(req, res, me, "can_edit_item"); if (!ctx) return;
        const { pr } = ctx;
        const b = req.body;
        const reimb = pr.type === "reimburse";
        const nama = titleCase(clean(b.nama_barang));
        const qty = reimb ? 1 : num(b.qty);
        const harga = num(b.estimasi_harga);
        const alasan = clean(b.alasan_pembelian);
        if (!nama) return res.status(400).json({ message: reimb ? "Nama pengeluaran wajib diisi" : "Nama barang wajib diisi" });
        if (!(qty > 0)) return res.status(400).json({ message: "Jumlah harus lebih dari 0" });
        if (!(harga > 0)) return res.status(400).json({ message: reimb ? "Nominal wajib diisi" : "Estimasi harga wajib diisi" });
        if (!alasan) return res.status(400).json({ message: reimb ? "Keterangan wajib diisi" : "Alasan pembelian wajib diisi" });
        const satuanId = Number(b.satuan_id) || null;
        const [oldUnit, newUnit] = await Promise.all([
            pr.satuan_id ? q(`SELECT name FROM mst_unit WHERE id = ?`, [pr.satuan_id]) : [],
            satuanId ? q(`SELECT name FROM mst_unit WHERE id = ?`, [satuanId]) : [],
        ]);
        if (satuanId && !newUnit.length) return res.status(400).json({ message: "Satuan tidak valid" });
        const f = { nama_barang: nama, deskripsi: clean(b.deskripsi), merk: clean(b.merk), qty, satuan_id: satuanId, estimasi_harga: harga, alasan_pembelian: alasan };

        await q(`UPDATE tr_purchase_request SET nama_barang=?, deskripsi=?, merk=?, qty=?, satuan_id=?, estimasi_harga=?, alasan_pembelian=? WHERE pr_id=?`,
            [f.nama_barang, f.deskripsi, f.merk, f.qty, f.satuan_id, f.estimasi_harga, f.alasan_pembelian, pr.pr_id]);

        const note = [
            diff(reimb ? "Nama" : "Barang", pr.nama_barang, f.nama_barang),
            diff("Deskripsi", pr.deskripsi, f.deskripsi),
            diff("Merk", pr.merk, f.merk),
            reimb ? null : diff("Qty", pr.qty == null ? null : Number(pr.qty), f.qty),
            diff("Satuan", oldUnit[0]?.name, newUnit[0]?.name),
            diff(reimb ? "Nominal" : "Harga", pr.estimasi_harga == null ? null : Number(pr.estimasi_harga), f.estimasi_harga, fmtRp),
            diff(reimb ? "Keterangan" : "Alasan", pr.alasan_pembelian, f.alasan_pembelian),
        ].filter(Boolean).join(" · ");
        if (note) await writeLog(pr.pr_id, "BARANG_DIUBAH", me, note);
        res.json({ message: note ? "Detail barang diperbarui" : "Tidak ada perubahan" });
    } catch (err) {
        console.error("[pengajuan-ikm edit item]", err);
        res.status(500).json({ message: err.message });
    }
};

export const editPayment = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForEdit(req, res, me, "can_edit_payment"); if (!ctx) return;
        const { pr, pays } = ctx;
        const paid = pays.reduce((t, p) => t + Number(p.nominal_bayar), 0);

        // Qty dibeli — tidak dikirim (klien lama) = tidak diubah
        const oldQty = pr.paid_qty == null ? null : Number(pr.paid_qty);
        const bought = parsePaidQty(req.body.paid_qty, pr, oldQty);
        if (bought.error) return res.status(400).json({ message: bought.error });

        // Nominal hanya bisa diubah bila pembayaran satu kali (nilai pembayaran ikut disesuaikan)
        let target = Number(pr.nominal_bayar || 0);
        const reqNominal = num(req.body.nominal_bayar);
        if (reqNominal && Math.abs(reqNominal - target) > 0.5) {
            if (pays.length !== 1) return res.status(400).json({ message: "Nominal tidak bisa diubah karena pembayaran lebih dari satu kali (cicilan)" });
            target = reqNominal;
        }
        const classes = parseList(req.body.classifications)
            .map((c) => ({ id: Number(c?.id ?? c), nominal: c?.nominal != null && c?.nominal !== "" ? num(c.nominal) : null }))
            .filter((c) => c.id > 0);
        if (!classes.length) return res.status(400).json({ message: "Klasifikasi wajib dipilih" });
        const validCls = await q(`SELECT id, classification_name FROM mst_purchase_classification WHERE id IN (?)`, [classes.map((c) => c.id)]);
        if (validCls.length !== classes.length) return res.status(400).json({ message: "Klasifikasi tidak valid" });
        if (classes.length > 1) {
            const sum = classes.reduce((t, c) => t + (c.nominal || 0), 0);
            if (Math.abs(sum - target) > 0.5) return res.status(400).json({ message: `Total split klasifikasi (${fmtRp(sum)}) harus sama dengan nominal (${fmtRp(target)})` });
        }
        const adminFee = req.body.admin_fee === "" || req.body.admin_fee == null ? null : num(req.body.admin_fee) || null;

        const oldCls = await q(`SELECT m.classification_name, c.nominal FROM tr_purchase_request_classification c
                                  JOIN mst_purchase_classification m ON m.id = c.classification_id WHERE c.pr_id = ? ORDER BY m.classification_name`, [pr.pr_id]);
        const nameOf = (id) => validCls.find((v) => v.id === id)?.classification_name;
        const clsText = (list) => list.map((c) => `${c.name}${list.length > 1 ? ` ${fmtRp(c.nominal)}` : ""}`).sort().join(", ") || "-";

        await q(`DELETE FROM tr_purchase_request_classification WHERE pr_id = ?`, [pr.pr_id]);
        for (const c of classes) {
            await q(`INSERT INTO tr_purchase_request_classification (pr_id, classification_id, nominal) VALUES (?,?,?)`,
                [pr.pr_id, c.id, classes.length === 1 ? target : c.nominal]);
        }
        await q(`UPDATE tr_purchase_request SET paid_qty=?, nominal_bayar=?, admin_fee=? WHERE pr_id=?`, [bought.qty, target, adminFee, pr.pr_id]);
        if (pays.length === 1 && Math.abs(target - paid) > 0.5) {
            await q(`UPDATE tr_purchase_request_payment SET nominal_bayar=? WHERE payment_id=?`, [target, pays[0].payment_id]);
        }

        const note = [
            diff("Nominal", Number(pr.nominal_bayar || 0), target, fmtRp),
            bought.qty == null ? null : diff("Qty dibeli", oldQty ?? approvedQty(pr), bought.qty),
            diff("Biaya admin", pr.admin_fee == null ? null : Number(pr.admin_fee), adminFee, fmtRp),
            diff("Klasifikasi", clsText(oldCls.map((c) => ({ name: c.classification_name, nominal: c.nominal }))),
                clsText(classes.map((c) => ({ name: nameOf(c.id), nominal: classes.length === 1 ? target : c.nominal })))),
        ].filter(Boolean).join(" · ");
        if (note) await writeLog(pr.pr_id, "PEMBAYARAN_DIUBAH", me, note);
        res.json({ message: note ? "Info pembayaran diperbarui" : "Tidak ada perubahan" });
    } catch (err) {
        console.error("[pengajuan-ikm edit payment]", err);
        res.status(500).json({ message: err.message });
    }
};

export const addAttachments = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForEdit(req, res, me, "can_manage_attachments"); if (!ctx) return;
        if (!req.files?.length) return res.status(400).json({ message: "Pilih file lampiran" });
        await saveFiles(ctx.pr.pr_id, req.files, "lampiran", me);
        await writeLog(ctx.pr.pr_id, "LAMPIRAN_DITAMBAH", me, req.files.map((f) => f.originalname).join(", "));
        res.json({ message: "Lampiran ditambahkan" });
    } catch (err) {
        console.error("[pengajuan-ikm add attachment]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// PROSES: ACC / TOLAK / BAYAR / SELESAI
// ════════════════════════════════════════════════════════════════════════════
const loadForStep = async (req, res, me, allowedSteps) => {
    const pr = await loadPr(req.params.id);
    if (!pr) { res.status(404).json({ message: "Data tidak ditemukan" }); return null; }
    const paid = await paidTotalOf(pr.pr_id);
    const step = nextStep(pr, paid);
    if (!allowedSteps.includes(step)) { res.status(400).json({ message: `Pengajuan sedang di tahap "${STEP_LABEL[step]}"` }); return null; }
    if (!canAct(me, pr, step)) { res.status(403).json({ message: "Anda tidak berhak memproses tahap ini" }); return null; }
    return { pr, step, paid };
};

export const approvePR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForStep(req, res, me, ["spv", "ga", "finance"]); if (!ctx) return;
        const { pr, step } = ctx;
        const note = clean(req.body.note);
        const name = `${me.full_name}${me.roles.backup ? " (Tim Alora)" : ""}`;

        if (step === "spv") {
            await q(`UPDATE tr_purchase_request SET status=2, approved_spv_by=?, approved_spv_name=?, approved_spv_at=NOW(), spv_note=? WHERE pr_id=?`,
                [me.employee_id, name, note, pr.pr_id]);
            await writeLog(pr.pr_id, "ACC_SPV", me, note);
        } else if (step === "ga") {
            const gaQty = req.body.ga_qty !== undefined && req.body.ga_qty !== "" ? num(req.body.ga_qty) : null;
            // Sumber pembelian dipilih GA: vendor dari Master Vendor IKM, ATAU link (toko online, dll.)
            const mode = req.body.vendor_mode === "link" ? "link" : "vendor";
            let vendorId = null, vendorName = null, linkTitle = clean(req.body.link_title), linkUrl = clean(req.body.link_url);
            if (mode === "vendor") {
                const v = (await q(`SELECT id, nama_vendor FROM mst_vendor_ikm WHERE id = ?`, [Number(req.body.vendor_id) || 0]))[0];
                if (!v) return res.status(400).json({ message: "Pilih vendor dari Master Vendor IKM" });
                vendorId = v.id; vendorName = v.nama_vendor;
            } else if (!linkTitle && !linkUrl) {
                return res.status(400).json({ message: "Isi judul / URL link sumber pembelian" });
            }
            await q(`UPDATE tr_purchase_request SET status=4, approved_ga_by=?, approved_ga_name=?, approved_ga_at=NOW(), ga_note=?,
                        ga_qty=?, ga_merk=?, vendor_id=?, vendor=?, link_title=?, link_url=? WHERE pr_id=?`,
                [me.employee_id, name, note, gaQty, clean(req.body.ga_merk), vendorId, vendorName, linkTitle, linkUrl, pr.pr_id]);
            await saveFiles(pr.pr_id, req.files, "ga_invoice", me);
            const src = mode === "vendor" ? `Vendor: ${vendorName}` : `Sumber: ${linkTitle || linkUrl}`;
            await writeLog(pr.pr_id, "ACC_GA", me, [src, note].filter(Boolean).join(" · "));
        } else {
            await q(`UPDATE tr_purchase_request SET status=5, approved_finance_by=?, approved_finance_name=?, approved_finance_at=NOW(), finance_note=? WHERE pr_id=?`,
                [me.employee_id, name, note, pr.pr_id]);
            await writeLog(pr.pr_id, "ACC_FINANCE", me, note);
        }
        res.json({ message: "Pengajuan disetujui" });
    } catch (err) {
        console.error("[pengajuan-ikm approve]", err);
        res.status(500).json({ message: err.message });
    }
};

export const rejectPR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const reason = clean(req.body.reason);
        if (!reason) return res.status(400).json({ message: "Alasan penolakan wajib diisi" });
        const ctx = await loadForStep(req, res, me, ["spv", "ga", "finance", "payment"]); if (!ctx) return;
        if (Number(ctx.pr.status) === 6) return res.status(400).json({ message: "Pengajuan yang sudah dibayar sebagian tidak bisa ditolak" });
        await q(`UPDATE tr_purchase_request SET status=9, rejected_by=?, rejected_name=?, rejected_at=NOW(), rejection_reason=? WHERE pr_id=?`,
            [me.employee_id, `${me.full_name}${me.roles.backup ? " (Tim Alora)" : ""}`, reason, ctx.pr.pr_id]);
        await writeLog(ctx.pr.pr_id, `DITOLAK_${ctx.step.toUpperCase()}`, me, reason);
        res.json({ message: "Pengajuan ditolak" });
    } catch (err) {
        console.error("[pengajuan-ikm reject]", err);
        res.status(500).json({ message: err.message });
    }
};

export const payPR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForStep(req, res, me, ["payment"]); if (!ctx) return;
        const { pr, paid } = ctx;
        const isFirst = Number(pr.status) === 5;
        const amount = num(req.body.nominal);
        if (!(amount > 0)) return res.status(400).json({ message: "Nominal pembayaran wajib diisi" });
        if (!req.files?.length) return res.status(400).json({ message: "Bukti bayar wajib diunggah" });

        let target = Number(pr.nominal_bayar || 0);
        let method = pr.payment_method;
        let qtyNote = "";
        if (isFirst) {
            // Qty yang benar-benar dibeli (bisa beda dari pengajuan / persetujuan GA)
            const bought = parsePaidQty(req.body.paid_qty, pr, approvedQty(pr) || null);
            if (bought.error) return res.status(400).json({ message: bought.error });
            if (bought.qty != null) qtyNote = ` · ${paidQtyLabel(bought.qty, pr)}`;
            method = pr.type === "reimburse" ? "cash" : (req.body.payment_method === "kredit" ? "kredit" : "cash");
            target = num(req.body.nominal_bayar) || amount;
            if (method === "cash" && Math.abs(amount - target) > 0.5) return res.status(400).json({ message: "Pembayaran cash harus lunas sekali bayar" });
            if (amount > target + 0.5) return res.status(400).json({ message: "Nominal melebihi total yang harus dibayar" });
            const classes = parseList(req.body.classifications)
                .map((c) => ({ id: Number(c?.id ?? c), nominal: c?.nominal != null ? num(c.nominal) : null }))
                .filter((c) => c.id > 0);
            if (!classes.length) return res.status(400).json({ message: "Klasifikasi wajib dipilih" });
            await q(`DELETE FROM tr_purchase_request_classification WHERE pr_id = ?`, [pr.pr_id]);
            for (const c of classes) {
                await q(`INSERT INTO tr_purchase_request_classification (pr_id, classification_id, nominal) VALUES (?,?,?)`,
                    [pr.pr_id, c.id, classes.length === 1 ? target : c.nominal]);
            }
            await q(`UPDATE tr_purchase_request SET paid_qty=?, payment_method=?, nominal_bayar=?, admin_fee=?, termin_value=?, termin_unit=?, jatuh_tempo=?, payment_note=? WHERE pr_id=?`,
                [bought.qty, method, target, num(req.body.admin_fee) || null,
                    method === "kredit" ? Number(req.body.termin_value) || null : null,
                    method === "kredit" ? clean(req.body.termin_unit) : null,
                    method === "kredit" && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.jatuh_tempo || "")) ? req.body.jatuh_tempo : null,
                    clean(req.body.note), pr.pr_id]);
        }
        if (paid + amount > target + 0.5) return res.status(400).json({ message: "Nominal melebihi sisa pembayaran" });

        const f = req.files[0];
        await q(`INSERT INTO tr_purchase_request_payment (pr_id, nominal_bayar, proof_path, note, paid_by, paid_by_name, paid_at) VALUES (?,?,?,?,?,?,NOW())`,
            [pr.pr_id, amount, `purchase/${f.filename}`, clean(req.body.note), me.employee_id, me.full_name]);
        await saveFiles(pr.pr_id, req.files, "bukti_bayar", me);

        const lunas = paid + amount + 0.5 >= target;
        const newStatus = pr.type === "reimburse" && lunas ? 7 : 6;
        await q(`UPDATE tr_purchase_request SET status=?, completed_at=IF(?=7, NOW(), completed_at), completed_by=IF(?=7, ?, completed_by) WHERE pr_id=?`,
            [newStatus, newStatus, newStatus, me.employee_id, pr.pr_id]);
        await writeLog(pr.pr_id, lunas ? "DIBAYAR_LUNAS" : "DIBAYAR_SEBAGIAN", me,
            `Rp${amount.toLocaleString("id-ID")} (${method}${lunas ? "" : `, sisa Rp${(target - paid - amount).toLocaleString("id-ID")}`})${qtyNote}`);
        res.json({ message: lunas ? (newStatus === 7 ? "Pembayaran lunas, pengajuan selesai" : "Pembayaran lunas") : "Pembayaran sebagian tercatat" });
    } catch (err) {
        console.error("[pengajuan-ikm pay]", err);
        res.status(500).json({ message: err.message });
    }
};

export const completePR = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        const ctx = await loadForStep(req, res, me, ["invoice"]); if (!ctx) return;
        if (!req.files?.length) return res.status(400).json({ message: "Invoice wajib diunggah" });
        await saveFiles(ctx.pr.pr_id, req.files, "invoice", me);
        await q(`UPDATE tr_purchase_request SET status=7, completed_by=?, completed_at=NOW() WHERE pr_id=?`, [me.employee_id, ctx.pr.pr_id]);
        await writeLog(ctx.pr.pr_id, "SELESAI", me, clean(req.body.note));
        res.json({ message: "Pengajuan selesai" });
    } catch (err) {
        console.error("[pengajuan-ikm complete]", err);
        res.status(500).json({ message: err.message });
    }
};

// ════════════════════════════════════════════════════════════════════════════
// MASTER KLASIFIKASI (Finance)
// ════════════════════════════════════════════════════════════════════════════
export const listClassifications = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        res.json({ data: await q(`SELECT c.*, (SELECT COUNT(*) FROM tr_purchase_request_classification x WHERE x.classification_id = c.id) AS used, (SELECT COUNT(*) FROM tr_purchase_request_classification x WHERE x.classification_id = c.id) AS usage_count
                                     FROM mst_purchase_classification c ORDER BY c.classification_name`) });
    } catch (err) { res.status(500).json({ message: err.message }); }
};

export const saveClassification = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        if (!me.roles.finance) return res.status(403).json({ message: "Hanya Finance yang bisa mengelola klasifikasi" });
        const name = titleCase(clean(req.body.classification_name));
        if (!name) return res.status(400).json({ message: "Nama klasifikasi wajib diisi" });
        const active = req.body.is_active === undefined ? 1 : (Number(req.body.is_active) ? 1 : 0);
        let id = Number(req.params.id) || null;
        try {
            if (id) await q(`UPDATE mst_purchase_classification SET classification_name=?, is_active=? WHERE id=?`, [name, active, id]);
            else id = (await q(`INSERT INTO mst_purchase_classification (classification_name, is_active) VALUES (?,?)`, [name, active])).insertId;
        } catch (e) {
            if (e.code === "ER_DUP_ENTRY") return res.status(400).json({ message: "Nama klasifikasi sudah ada" });
            throw e;
        }
        res.json({ message: "Klasifikasi disimpan", data: { id, classification_name: name, is_active: active } });
    } catch (err) { res.status(500).json({ message: err.message }); }
};

export const deleteClassification = async (req, res) => {
    try {
        const me = await requireMe(req, res); if (!me) return;
        if (!me.roles.finance) return res.status(403).json({ message: "Hanya Finance yang bisa mengelola klasifikasi" });
        const used = (await q(`SELECT COUNT(*) n FROM tr_purchase_request_classification WHERE classification_id = ?`, [req.params.id]))[0].n;
        if (Number(used)) {
            await q(`UPDATE mst_purchase_classification SET is_active = 0 WHERE id = ?`, [req.params.id]);
            return res.json({ message: "Klasifikasi sudah dipakai, jadi dinonaktifkan" });
        }
        await q(`DELETE FROM mst_purchase_classification WHERE id = ?`, [req.params.id]);
        res.json({ message: "Klasifikasi dihapus" });
    } catch (err) { res.status(500).json({ message: err.message }); }
};
