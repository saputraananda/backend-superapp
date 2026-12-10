import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
	getKasbons,
	getKasbonDetail,
	getEmployeeOptions,
	getEmployeeSummary,
	createKasbon,
	updateKasbon,
	updateKasbonStatus,
	deleteKasbon,
	addPayment,
	deletePayment,
	serveProof,
	getKasbonLimit,
	getKasbonBalances,
	markInstallmentPaid,
} from "../../controllers/Cleanox/kasbonCleanoxController.js";
import { uploadCleanoxKasbon } from "../../middleware/upload.js";

const router = express.Router();

router.get("/employee-options", requireAuth, getEmployeeOptions);
router.get("/employee-summary", requireAuth, getEmployeeSummary);
router.get("/", requireAuth, getKasbons);
router.get("/proofs/:filename", requireAuth, serveProof);
router.get("/balances", requireAuth, getKasbonBalances);
router.get("/:id", requireAuth, getKasbonDetail);
router.get("/:id/limit", requireAuth, getKasbonLimit);
router.post("/", requireAuth, uploadCleanoxKasbon.single("proof_file"), createKasbon);
router.put("/:id", requireAuth, uploadCleanoxKasbon.single("proof_file"), updateKasbon);
router.put("/:id/status", requireAuth, updateKasbonStatus);
router.delete("/:id", requireAuth, deleteKasbon);
router.post("/:id/payment", requireAuth, addPayment);
router.put("/:id/payment/:paymentId/paid", requireAuth, uploadCleanoxKasbon.single("proof_file"), markInstallmentPaid);
router.delete("/:id/payment/:paymentId", requireAuth, deletePayment);

export default router;
