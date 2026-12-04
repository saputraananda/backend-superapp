import express from "express";
import { requireAuth } from "../../../middleware/auth.js";
import { getRevenueDashboard, getReceivables } from "../../../controllers/MyWaschen/Dashboard/DashboardController.js";
import { getOperationalDashboard, getOperationalItems, getOperationalDetail } from "../../../controllers/MyWaschen/Dashboard/OperationalDashboardController.js";

const router = express.Router();

router.get("/revenue", requireAuth, getRevenueDashboard);
router.get("/receivables", requireAuth, getReceivables);
router.get("/operational", requireAuth, getOperationalDashboard);
router.get("/operational/items", requireAuth, getOperationalItems);
router.get("/operational/detail", requireAuth, getOperationalDetail);

export default router;
