import express from "express";
import { requireAuth } from "../../../middleware/auth.js";
import { getRevenueDashboard, getReceivables } from "../../../controllers/MyWaschen/Dashboard/DashboardController.js";
import { getOperationalDashboard, getOperationalItems, getOperationalDetail, getOperationalWorkerWork, getOperationalDropPoint } from "../../../controllers/MyWaschen/Dashboard/OperationalDashboardController.js";

const router = express.Router();

router.get("/revenue", requireAuth, getRevenueDashboard);
router.get("/receivables", requireAuth, getReceivables);
router.get("/operational", requireAuth, getOperationalDashboard);
router.get("/operational/items", requireAuth, getOperationalItems);
router.get("/operational/detail", requireAuth, getOperationalDetail);
router.get("/operational/worker", requireAuth, getOperationalWorkerWork);
router.get("/operational/drop-point", requireAuth, getOperationalDropPoint);

export default router;
