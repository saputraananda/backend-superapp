import path from "path";
import express from "express";
import multer from "multer";
import { requireAuth } from "../../../middleware/auth.js";
import { getMemberships, getMembershipPayments, getMembershipTopups } from "../../../controllers/MyWaschen/Customers/MembershipController.js";
import { activateMembership, getMembershipPaymentMethods } from "../../../controllers/MyWaschen/Customers/MembershipActivateController.js";

const router = express.Router();

// Bukti bayar aktivasi member tidak ditulis ke disk Alsa — diteruskan ke server POS (payment_receipt)
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    if ([".jpg", ".jpeg", ".png", ".webp", ".pdf"].includes(ext)) return cb(null, true);
    return cb(new Error("Bukti harus JPG / PNG / WEBP / PDF"));
  },
}).single("proof");

router.post("/activate", requireAuth, (req, res, next) => proofUpload(req, res, (err) => (err
  ? res.status(400).json({ success: false, message: err.code === "LIMIT_FILE_SIZE" ? "File maksimal 5 MB" : err.message })
  : next())), activateMembership);

router.get("/", getMemberships);
router.get("/topups", getMembershipTopups);
router.get("/payment-methods", requireAuth, getMembershipPaymentMethods);
router.get("/:customerId/payments", getMembershipPayments);

export default router;
