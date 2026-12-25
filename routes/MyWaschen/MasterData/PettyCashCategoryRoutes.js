import express from "express";
import {
  getPettyCashCategories,
  getPettyCashCategoryById,
  createPettyCashCategory,
  updatePettyCashCategory,
  deletePettyCashCategory,
  getPettyCashInventoryItems,
  getPettyCashCategoryItems,
  savePettyCashCategoryItems,
} from "../../../controllers/MyWaschen/MasterData/PettyCashCategoryController.js";

const router = express.Router();

router.get("/", getPettyCashCategories);
// Item turunan (WMS) — "/inventory-items" harus sebelum "/:id"
router.get("/inventory-items", getPettyCashInventoryItems);
router.get("/:id/items", getPettyCashCategoryItems);
router.put("/:id/items", savePettyCashCategoryItems);
router.get("/:id", getPettyCashCategoryById);
router.post("/", createPettyCashCategory);
router.put("/:id", updatePettyCashCategory);
router.delete("/:id", deletePettyCashCategory);

export default router;
