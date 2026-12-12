import express from "express";
import path from "path";
import multer from "multer";
import { requireAuth } from "../../../middleware/auth.js";
import {
  getTransactions,
  getTransactionById,
  getTransactionsExportDetail,
  getTransactionMemberInfo,
  getTransactionSummary,
  updateTransactionPayment,
  requestDeleteTransaction,
  approveDeleteTransaction,
  rejectDeleteTransaction,
  getRefundRequests,
  approveRefundRequest,
  rejectRefundRequest,
  updateFulfillment,
  updateItemWorkStatus,
} from "../../../controllers/MyWaschen/Transaction/HistoryController.js";
import { getPaymentVoids, approvePaymentVoid, rejectPaymentVoid } from "../../../controllers/MyWaschen/Transaction/PaymentVoidController.js";
import { transferItemToCleanox } from "../../../controllers/MyWaschen/Transaction/CleanoxTransferController.js";

// Lampiran hapus nota & bukti approve refund tidak ditulis ke disk Alsa — diteruskan ke server POS
// (/uploads/assets/delete-request, /uploads/assets/refund-approval)
const deleteAttachment = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || "").toLowerCase();
    const mime = String(file.mimetype || "").toLowerCase();
    const okExt = [".jpg", ".jpeg", ".png", ".webp", ".pdf"].includes(ext);
    const okMime = ext === ".pdf"
      ? mime === "application/pdf"
      : /^image\/(jpeg|jpg|png|webp)$/.test(mime);
    if (okExt && okMime) return cb(null, true);
    cb(new Error("Lampiran harus gambar (jpg, png, webp) atau PDF."));
  },
});

function uploadDeleteAttachment(req, res, next) {
  deleteAttachment.single("attachment")(req, res, (err) => {
    if (!err) return next();
    const message = err.code === "LIMIT_FILE_SIZE"
      ? "Ukuran lampiran terlalu besar (maks 5MB)."
      : (err.message || "Gagal mengunggah lampiran.");
    return res.status(400).json({ success: false, message });
  });
}

const router = express.Router();

router.get("/summary", getTransactionSummary);
router.get("/refunds", getRefundRequests);
router.get("/payment-voids", getPaymentVoids);
router.patch("/payment-voids/:voidId/approve", requireAuth, approvePaymentVoid);
router.patch("/payment-voids/:voidId/reject", requireAuth, rejectPaymentVoid);
router.patch("/refunds/:refundId/approve", requireAuth, uploadDeleteAttachment, approveRefundRequest);
router.patch("/refunds/:refundId/reject", requireAuth, rejectRefundRequest);
router.get("/", getTransactions);
router.post("/export-detail", getTransactionsExportDetail);
router.get("/:id/member-info", getTransactionMemberInfo);
router.get("/:id", getTransactionById);
router.patch("/:id/payment", updateTransactionPayment);
router.patch("/:id/request-delete", uploadDeleteAttachment, requestDeleteTransaction);
router.patch("/:id/approve-delete", requireAuth, approveDeleteTransaction);
router.patch("/:id/reject-delete", requireAuth, rejectDeleteTransaction);

router.patch("/:id/fulfillment", updateFulfillment);
router.put("/:id/fulfillment", updateFulfillment);
router.patch("/:id/items/:itemId/status", updateItemWorkStatus);
router.patch("/:id/items/:itemId/transfer-cleanox", requireAuth, transferItemToCleanox);

export default router;
