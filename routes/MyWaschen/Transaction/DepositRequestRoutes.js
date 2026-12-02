import path from "path";
import express from "express";
import multer from "multer";
import { requireAuth } from "../../../middleware/auth.js";
import {
  getDepositRequests,
  getDepositPackages,
  searchNotaForDeposit,
  approveDepositRequest,
  rejectDepositRequest,
  createDepositDirect,
  getDepositCustomers,
  getDepositMutations,
} from "../../../controllers/MyWaschen/Transaction/DepositRequestController.js";
import { createPaidDepositAdmin } from "../../../controllers/MyWaschen/Transaction/MembershipActivateController.js";

// Bukti bayar deposit berbayar diteruskan ke server POS (tidak ditulis ke disk Alsa)
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".webp", ".pdf"].includes(ext)) return cb(null, true);
    return cb(new Error("Bukti harus JPG / PNG / WEBP / PDF"));
  },
}).single("proof");

const router = express.Router();

router.get("/", requireAuth, getDepositRequests);
router.get("/packages", requireAuth, getDepositPackages);
router.get("/customers", requireAuth, getDepositCustomers);
router.get("/customers/:id/mutations", requireAuth, getDepositMutations);
router.get("/nota-search", requireAuth, searchNotaForDeposit);
router.post("/", requireAuth, createDepositDirect);
router.post("/paid", requireAuth, (req, res, next) => proofUpload(req, res, (err) => (err
  ? res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "File maksimal 5 MB" : err.message })
  : next())), createPaidDepositAdmin);
router.patch("/:id/approve", requireAuth, approveDepositRequest);
router.patch("/:id/reject", requireAuth, rejectDepositRequest);

export default router;
