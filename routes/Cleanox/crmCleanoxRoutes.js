import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
	listLeads,
	createLead,
	updateLead,
	listAdCodes,
	createAdCode,
	updateAdCode,
	listAdPerformances,
	upsertAdPerformance,
} from "../../controllers/Cleanox/crmCleanoxController.js";

const router = express.Router();

router.get("/leads", requireAuth, listLeads);
router.post("/leads", requireAuth, createLead);
router.put("/leads/:id", requireAuth, updateLead);
router.get("/ad-codes", requireAuth, listAdCodes);
router.post("/ad-codes", requireAuth, createAdCode);
router.put("/ad-codes/:id", requireAuth, updateAdCode);
router.get("/ad-performances", requireAuth, listAdPerformances);
router.put("/ad-performances", requireAuth, upsertAdPerformance);

export default router;
