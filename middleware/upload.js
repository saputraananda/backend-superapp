import multer from "multer";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// =========================
// Base dir (DEV vs PROD)
// =========================
const isProd = process.env.NODE_ENV === "production";

// DEV: simpan di repo -> backend/assets/...
const DEFAULT_DEV_BASE = path.join(__dirname, "..", "assets");

// PROD: simpan di luar repo biar gak kehapus saat deploy
// Bisa di-override via ENV: UPLOAD_BASE_DIR
const DEFAULT_PROD_BASE = process.env.UPLOAD_BASE_DIR || "/home/u420573163/domains/api.waschenalora.com/storage/assets/";

// Base final
const BASE_DIR = isProd ? DEFAULT_PROD_BASE : DEFAULT_DEV_BASE;

// =========================
// Cleanox assets (single env base + subfolders)
// =========================
export const CLEANOX_BASE = process.env.CLEANOX_BASE_DIR
  ? path.resolve(process.env.CLEANOX_BASE_DIR)
  : null;

export const CLEANOX_ATTENDANCE_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "worker-attendance")
  : null;
export const CLEANOX_LEAVE_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "worker-leave")
  : null;
export const CLEANOX_KEBERSIHAN_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "worker-kebersihan")
  : null;
export const CLEANOX_KASBON_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "worker-kasbon")
  : null;
export const CLEANOX_MEAL_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "worker-meal")
  : null;

export const CLEANOX_PAYMENT_PROOF_DIR = CLEANOX_BASE
  ? path.join(CLEANOX_BASE, "transaction-payment-proofs")
  : null;

if (CLEANOX_BASE) {
  [
    CLEANOX_ATTENDANCE_DIR,
    CLEANOX_LEAVE_DIR,
    CLEANOX_KEBERSIHAN_DIR,
    CLEANOX_KASBON_DIR,
    CLEANOX_MEAL_DIR,
    CLEANOX_PAYMENT_PROOF_DIR,
  ].forEach((dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });
}

// =========================
// Alora Mobile uploads (single env base + subfolders)
// Mirror Mobile UPLOAD_BASE_DIR → .../storage/assets + leave|attendance|attendance-sessions
// =========================
function resolveAloraMobileUploadRoot(rawDir) {
  const resolved = path.resolve(rawDir);
  const leaf = path.basename(resolved).toLowerCase();
  if (leaf === "assets") return resolved;
  if (leaf === "storage") return path.join(resolved, "assets");
  return resolved;
}

export const ALORA_MOBILE_BASE = process.env.ALORA_MOBILE_UPLOAD_DIR
  ? resolveAloraMobileUploadRoot(process.env.ALORA_MOBILE_UPLOAD_DIR.trim())
  : null;

export const ALORA_MOBILE_LEAVE_DIR = ALORA_MOBILE_BASE
  ? path.join(ALORA_MOBILE_BASE, "leave")
  : null;
export const ALORA_MOBILE_ATT_DIR = ALORA_MOBILE_BASE
  ? path.join(ALORA_MOBILE_BASE, "attendance")
  : null;
export const ALORA_MOBILE_SESSION_DIR = ALORA_MOBILE_BASE
  ? path.join(ALORA_MOBILE_BASE, "attendance-sessions")
  : null;
if (ALORA_MOBILE_BASE) {
  [ALORA_MOBILE_LEAVE_DIR, ALORA_MOBILE_ATT_DIR, ALORA_MOBILE_SESSION_DIR].forEach((dir) => {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  });
}

// =========================
// Folder upload
// =========================

// Folder: <BASE>/evidence/
const UPLOAD_DIR = path.join(BASE_DIR, "evidence");

// Folder: <BASE>/avatars/
export const AVATAR_DIR = path.join(BASE_DIR, "avatars");

// Folder: <BASE>/documents/
export const DOCUMENT_DIR = path.join(BASE_DIR, "documents");

// Folder: <BASE>/daily_evidence/
const DAILY_EVIDENCE_DIR = path.join(BASE_DIR, "daily_evidence");

// Folder: <BASE>/aset_photos/
const ASET_PHOTO_DIR = path.join(BASE_DIR, "aset_photos");
if (!fs.existsSync(ASET_PHOTO_DIR)) fs.mkdirSync(ASET_PHOTO_DIR, { recursive: true });

// Folder: <BASE>/buktiLO/
const BUKTILO_DIR = path.join(BASE_DIR, "buktiLO");
if (!fs.existsSync(BUKTILO_DIR)) fs.mkdirSync(BUKTILO_DIR, { recursive: true });

// Buat folder kalau belum ada
[UPLOAD_DIR, AVATAR_DIR, DOCUMENT_DIR, DAILY_EVIDENCE_DIR, ASET_PHOTO_DIR, BUKTILO_DIR].forEach((dir) => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

// =========================
// Storage untuk evidence
// =========================
const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 80);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

// =========================
// Storage untuk avatar & KTP (hanya gambar)
// =========================
const avatarStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, AVATAR_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${unique}${ext}`);
  },
});

// =========================
// Storage untuk dokumen (PDF + gambar)
// =========================
const documentStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, DOCUMENT_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${unique}${ext}`);
  },
});

// =========================
// Storage untuk daily evidence (semua tipe, 20 MB)
// =========================
const dailyEvidenceStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, DAILY_EVIDENCE_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

// =========================
// Filter: hanya gambar
// =========================
const imageFilter = (_req, file, cb) => {
  const allowed = /jpeg|jpg|png|webp/;
  const ext = path.extname(file.originalname).toLowerCase();
  if (allowed.test(ext)) {
    cb(null, true);
  } else {
    cb(new Error("Hanya file gambar (jpg, png, webp) yang diizinkan."));
  }
};

// =========================
// Filter: gambar + PDF
// =========================
const documentFilter = (_req, file, cb) => {
  const allowed = /jpeg|jpg|png|webp|pdf/;
  const ext = path.extname(file.originalname).toLowerCase();
  if (allowed.test(ext)) {
    cb(null, true);
  } else {
    cb(new Error("Hanya file JPG, PNG, WEBP, atau PDF yang diizinkan."));
  }
};

// =========================
// Filter: semua file (evidence)
// =========================
const fileFilter = (_req, file, cb) => {
  cb(null, true);
};

// =========================
// Upload evidence (semua tipe, 20 MB)
// =========================
export const upload = multer({
  storage,
  fileFilter,
  limits: { fileSize: 20 * 1024 * 1024 },
});

// =========================
// Upload avatar & KTP (hanya gambar, 5 MB)
// =========================
export const uploadAvatar = multer({
  storage: avatarStorage,
  fileFilter: imageFilter,
  limits: { fileSize: 5 * 1024 * 1024 },
});

// =========================
// Upload dokumen (gambar + PDF, 10 MB)
// =========================
export const uploadDocument = multer({
  storage: documentStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload daily evidence (semua tipe, 20 MB)
// =========================
export const uploadDailyEvidence = multer({
  storage: dailyEvidenceStorage,
  fileFilter: (_req, file, cb) => cb(null, true), // semua tipe file
  limits: { fileSize: 20 * 1024 * 1024 }, // 20 MB per file
});

// =========================
// Upload aset photos (gambar, max 10 MB per file, max 10 files)
// =========================
const asetPhotoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, ASET_PHOTO_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadAsetPhoto = multer({
  storage: asetPhotoStorage,
  fileFilter: imageFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload tasklist evidence (semua tipe, 10 MB)
// =========================
const TASKLIST_EVIDENCE_DIR = path.join(BASE_DIR, "tasklist_evidence");
if (!fs.existsSync(TASKLIST_EVIDENCE_DIR)) fs.mkdirSync(TASKLIST_EVIDENCE_DIR, { recursive: true });

const tasklistEvidenceStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TASKLIST_EVIDENCE_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadTasklistEvidence = multer({
  storage: tasklistEvidenceStorage,
  fileFilter: (_req, file, cb) => cb(null, true),
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload BUKTILO Leader Operasional (gambar, max 10 MB per file)
// =========================
const buktiLOStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, BUKTILO_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadBuktiLO = multer({
  storage: buktiLOStorage,
  fileFilter: imageFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload IKM Linen Report attachment (gambar + PDF, 10 MB)
// =========================
const IKM_LINEN_DIR = path.join(BASE_DIR, "ikm_linen");
if (!fs.existsSync(IKM_LINEN_DIR)) fs.mkdirSync(IKM_LINEN_DIR, { recursive: true });

const ikmLinenStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, IKM_LINEN_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadIKMLinen = multer({
  storage: ikmLinenStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload IKM Briefing Document (gambar + PDF, 10 MB)
// =========================
const IKM_BRIEFING_DIR = path.join(BASE_DIR, "ikm_briefing");
if (!fs.existsSync(IKM_BRIEFING_DIR)) fs.mkdirSync(IKM_BRIEFING_DIR, { recursive: true });

const ikmBriefingStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, IKM_BRIEFING_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadIKMBriefing = multer({
  storage: ikmBriefingStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Complaint (semua ekstensi, max 5 MB per file)
// =========================
const COMPLAINT_DOC_DIR = path.join(BASE_DIR, "complaint_docs");

const complaintDocStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    try {
      fs.mkdirSync(COMPLAINT_DOC_DIR, { recursive: true });
      cb(null, COMPLAINT_DOC_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    // POS mewajibkan nama diawali huruf/angka
    const baseName = path
      .basename(file.originalname, path.extname(file.originalname))
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .replace(/^[_\-]+/, "")
      .slice(0, 60) || "lampiran";
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

// Harus sama dengan ALLOWED_EXT di POS (my-waschen-new/api/routes/complaintInternal.routes.js)
const COMPLAINT_DOC_EXT = [".jpg", ".jpeg", ".png", ".gif", ".webp", ".pdf", ".heic", ".heif"];

export const uploadComplaintDoc = multer({
  storage: complaintDocStorage,
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if (COMPLAINT_DOC_EXT.includes(ext)) return cb(null, true);
    cb(new Error(`Lampiran "${file.originalname}" tidak didukung. Hanya gambar (jpg, png, gif, webp, heic) atau PDF.`));
  },
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB per file
});

// =========================
// Upload Purchase Request (Pengajuan/Reimburse) attachment
// (gambar + PDF, max 10 MB per file)
// =========================
const PURCHASE_DIR = path.join(BASE_DIR, "purchase");
if (!fs.existsSync(PURCHASE_DIR)) fs.mkdirSync(PURCHASE_DIR, { recursive: true });

const purchaseStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, PURCHASE_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadPurchase = multer({
  storage: purchaseStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload IKM Kasbon proof (gambar + PDF, 10 MB)
// =========================
const IKM_KASBON_DIR = path.join(BASE_DIR, "kasbon");
if (!fs.existsSync(IKM_KASBON_DIR)) fs.mkdirSync(IKM_KASBON_DIR, { recursive: true });

const ikmKasbonStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, IKM_KASBON_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadIKMKasbon = multer({
  storage: ikmKasbonStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Cleanox Kasbon proof (gambar + PDF, 10 MB)
// =========================
const cleanoxKasbonStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    if (!CLEANOX_KASBON_DIR) {
      return cb(new Error("CLEANOX_BASE_DIR belum dikonfigurasi"));
    }
    cb(null, CLEANOX_KASBON_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadCleanoxKasbon = multer({
  storage: cleanoxKasbonStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Cleanox Makan Siang TF proof (gambar, 5 MB)
// =========================
const cleanoxMealStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    if (!CLEANOX_MEAL_DIR) {
      return cb(new Error("CLEANOX_BASE_DIR belum dikonfigurasi"));
    }
    cb(null, CLEANOX_MEAL_DIR);
  },
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname) || ".jpg";
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadCleanoxMeal = multer({
  storage: cleanoxMealStorage,
  fileFilter: imageFilter,
  limits: { fileSize: 5 * 1024 * 1024 },
});

// =========================
// Upload Document Alora (gambar + PDF, 10 MB)
// =========================
const DOC_ALORA_DIR = path.join(BASE_DIR, "document_alora");
if (!fs.existsSync(DOC_ALORA_DIR)) fs.mkdirSync(DOC_ALORA_DIR, { recursive: true });

const docAloraStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, DOC_ALORA_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadDocAlora = multer({
  storage: docAloraStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Training Evidence (dokumen + gambar, 10 MB)
// =========================
const TRAINING_EVIDENCE_DIR = path.join(BASE_DIR, "training_evidence");
if (!fs.existsSync(TRAINING_EVIDENCE_DIR)) fs.mkdirSync(TRAINING_EVIDENCE_DIR, { recursive: true });

const trainingEvidenceStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, TRAINING_EVIDENCE_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadTrainingEvidence = multer({
  storage: trainingEvidenceStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Materi Alora Academy (dokumen + gambar, 10 MB)
// =========================
const ACADEMY_MATERIAL_DIR = path.join(BASE_DIR, "academy_material");
if (!fs.existsSync(ACADEMY_MATERIAL_DIR)) fs.mkdirSync(ACADEMY_MATERIAL_DIR, { recursive: true });

const academyMaterialStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, ACADEMY_MATERIAL_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadAcademyMaterial = multer({
  storage: academyMaterialStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload Foto Batch Training Alora Academy (gambar, 10 MB)
// =========================
const ACADEMY_BATCH_PHOTO_DIR = path.join(BASE_DIR, "academy_batch_photo");
if (!fs.existsSync(ACADEMY_BATCH_PHOTO_DIR)) fs.mkdirSync(ACADEMY_BATCH_PHOTO_DIR, { recursive: true });

const academyBatchPhotoStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, ACADEMY_BATCH_PHOTO_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const baseName = path
      .basename(file.originalname, ext)
      .replace(/[^a-zA-Z0-9_\-]/g, "_")
      .slice(0, 60);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `${baseName}_${unique}${ext}`);
  },
});

export const uploadAcademyBatchPhoto = multer({
  storage: academyBatchPhotoStorage,
  fileFilter: imageFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});

// =========================
// Upload IKM Payslip
// =========================
// Pakai BASE_DIR yang sudah otomatis menyesuaikan dev/prod via UPLOAD_BASE_DIR
export const PAYSLIP_DIR = path.join(BASE_DIR, "payslip");
if (!fs.existsSync(PAYSLIP_DIR)) fs.mkdirSync(PAYSLIP_DIR, { recursive: true });

const payslipStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, PAYSLIP_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname);
    const unique = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    cb(null, `payslip_${unique}${ext}`);
  },
});

export const uploadPayslip = multer({
  storage: payslipStorage,
  fileFilter: documentFilter,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB per file
});

// =========================
// Upload Alora Payslip (diteruskan ke API Alora Mobile)
// =========================
const pdfOnlyFilter = (_req, file, cb) => {
  const ext = path.extname(file.originalname).toLowerCase();
  if (ext === ".pdf" && file.mimetype === "application/pdf") {
    cb(null, true);
  } else {
    cb(new Error("Slip gaji harus berupa file PDF."));
  }
};

export const uploadAloraPayslip = multer({
  storage: multer.memoryStorage(),
  fileFilter: pdfOnlyFilter,
  limits: { fileSize: 10 * 1024 * 1024 },
});
