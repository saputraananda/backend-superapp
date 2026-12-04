import express from "express";
import { requireAuth } from "../../../middleware/auth.js";
import { getRevenueDashboard, getReceivables } from "../../../controllers/MyWaschen/Dashboard/DashboardController.js";

const router = express.Router();

router.get("/revenue", requireAuth, getRevenueDashboard);
router.get("/receivables", requireAuth, getReceivables);

export default router;
