import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { uploadWarehouse } from "../../middleware/upload.js";
import {
    getSummary, listIncoming, receiveIncoming, rejectIncoming,
    listStock, editStockItem, createStockCount, listLogs, getStockHistory, createReceipt,
} from "../../controllers/Warehouse/warehouseAlora.controller.js";
import {
    listOutlets, listDistributions, createDistribution, cancelDistribution,
} from "../../controllers/Warehouse/whDistribution.controller.js";
import {
    listOutletStock, createManagementCount, getOutletItemHistory, getPeriodReport,
} from "../../controllers/Warehouse/waschenStock.controller.js";
import { listWhItems, saveWhItem } from "../../controllers/Warehouse/whItem.controller.js";
import { listCatalog, saveCatalogOutlets } from "../../controllers/Warehouse/waschenCatalog.controller.js";
import { waschenVendor, cleanoxVendor } from "../../controllers/masterDataSuperApp/masterVendorController.js";

// Warehouse Management System — akses sama dengan menu My Waschen (requireAuth).
const router = Router();

router.get("/alora/summary", requireAuth, getSummary);
router.get("/alora/incoming", requireAuth, listIncoming);
router.post("/alora/incoming/:id/receive", requireAuth, uploadWarehouse.single("photo"), receiveIncoming);
router.post("/alora/incoming/:id/reject", requireAuth, rejectIncoming);
router.post("/alora/receipts", requireAuth, uploadWarehouse.single("photo"), createReceipt);
router.get("/alora/items", requireAuth, listWhItems);
router.post("/alora/items", requireAuth, saveWhItem);
router.put("/alora/items/:id", requireAuth, saveWhItem);
router.get("/alora/stock", requireAuth, listStock);
router.put("/alora/stock/:itemId", requireAuth, editStockItem);
router.get("/alora/stock/:itemId/history", requireAuth, getStockHistory);
router.post("/alora/stock-count", requireAuth, uploadWarehouse.single("photo"), createStockCount);
router.get("/alora/logs", requireAuth, listLogs);
router.get("/alora/outlets", requireAuth, listOutlets);
router.get("/alora/distributions", requireAuth, listDistributions);
router.post("/alora/distributions", requireAuth, createDistribution);
router.post("/alora/distributions/:id/cancel", requireAuth, cancelDistribution);

// Waschen Laundry — stok outlet (Set / SO Management / Laporan Periode)
router.get("/waschen/outlets", requireAuth, listOutlets);
router.get("/waschen/stock", requireAuth, listOutletStock);
router.post("/waschen/stock-count", requireAuth, uploadWarehouse.single("photo"), createManagementCount);
router.get("/waschen/stock/:outletId/:itemId/history", requireAuth, getOutletItemHistory);
router.get("/waschen/report", requireAuth, getPeriodReport);
router.get("/waschen/catalog", requireAuth, listCatalog);
router.put("/waschen/catalog/:itemId/outlets", requireAuth, saveCatalogOutlets);
// Master vendor Waschen Laundry (myWaschen.mst_vendor)
router.get("/waschen/vendors", requireAuth, waschenVendor.getAll);
router.post("/waschen/vendors", requireAuth, waschenVendor.create);
router.put("/waschen/vendors/:id", requireAuth, waschenVendor.update);
router.delete("/waschen/vendors/:id", requireAuth, waschenVendor.remove);
// Master vendor PT Cleanox Alora Indonesia (DB cleanox mst_vendor)
router.get("/cleanox/vendors", requireAuth, cleanoxVendor.getAll);
router.post("/cleanox/vendors", requireAuth, cleanoxVendor.create);
router.put("/cleanox/vendors/:id", requireAuth, cleanoxVendor.update);
router.delete("/cleanox/vendors/:id", requireAuth, cleanoxVendor.remove);

export default router;
