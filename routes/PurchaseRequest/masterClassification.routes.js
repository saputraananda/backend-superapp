import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
    listClassifications,
    createClassificationMaster,
    updateClassificationMaster,
    deleteClassificationMaster,
    listInventoryItemsForClassification,
    getClassificationItemsMaster,
    saveClassificationItemsMaster,
} from "../../controllers/PurchaseRequest/masterClassification.controller.js";

const router = Router();

// Semua endpoint di-guard ulang sebagai Finance di dalam controller.
router.get("/",       requireAuth, listClassifications);
router.post("/",      requireAuth, createClassificationMaster);
// Item turunan (WMS) — "/inventory-items" harus sebelum "/:id"
router.get("/inventory-items", requireAuth, listInventoryItemsForClassification);
router.get("/:id/items",       requireAuth, getClassificationItemsMaster);
router.put("/:id/items",       requireAuth, saveClassificationItemsMaster);
router.put("/:id",    requireAuth, updateClassificationMaster);
router.delete("/:id", requireAuth, deleteClassificationMaster);

export default router;
