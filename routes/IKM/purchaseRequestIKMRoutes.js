import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { uploadPurchase } from "../../middleware/upload.js";
import {
    getMeta, listPR, getDashboard, getDetail,
    createPR, updatePR, deletePR, deleteAttachment,
    approvePR, rejectPR, payPR, completePR,
    listClassifications, saveClassification, deleteClassification,
    getPositions, getNameSuggestions, getClassificationOptions, getByClassification, getClassificationItems, exportByClassification, getCredit,
    getEmployeeOptions, editData, editItem, editPayment, addAttachments,
} from "../../controllers/IKM/PurchaseRequest/purchaseRequestIKMController.js";

// Pengajuan IKM (Purchase Request & Reimburse PT Intersolusi Karya Mandiri)
const router = Router();

router.get("/meta", requireAuth, getMeta);
router.get("/dashboard", requireAuth, getDashboard);
router.get("/list", requireAuth, listPR);
router.get("/positions", requireAuth, getPositions);
router.get("/name-suggestions", requireAuth, getNameSuggestions);
router.get("/classification-options", requireAuth, getClassificationOptions);
router.get("/by-classification", requireAuth, getByClassification);
router.get("/by-classification/items", requireAuth, getClassificationItems);
router.get("/by-classification/export", requireAuth, exportByClassification);
router.get("/credit", requireAuth, getCredit);

router.get("/master-classification", requireAuth, listClassifications);
router.post("/master-classification", requireAuth, saveClassification);
router.put("/master-classification/:id", requireAuth, saveClassification);
router.delete("/master-classification/:id", requireAuth, deleteClassification);

router.delete("/attachment/:attachmentId", requireAuth, deleteAttachment);
router.get("/employee-options", requireAuth, getEmployeeOptions);
// Edit oleh Finance / Admin Finance / GA
router.put("/:id/edit-data", requireAuth, editData);
router.put("/:id/edit-item", requireAuth, editItem);
router.put("/:id/edit-payment", requireAuth, editPayment);
router.post("/:id/attachments", requireAuth, uploadPurchase.array("attachments", 10), addAttachments);

router.post("/", requireAuth, uploadPurchase.array("attachments", 10), createPR);
router.put("/:id", requireAuth, uploadPurchase.array("attachments", 10), updatePR);
router.delete("/:id", requireAuth, deletePR);

router.post("/:id/approve", requireAuth, uploadPurchase.array("attachments", 5), approvePR);
router.post("/:id/reject", requireAuth, rejectPR);
router.post("/:id/pay", requireAuth, uploadPurchase.array("attachments", 1), payPR);
router.post("/:id/complete", requireAuth, uploadPurchase.array("attachments", 5), completePR);

router.get("/:source/:id", requireAuth, getDetail);

export default router;
