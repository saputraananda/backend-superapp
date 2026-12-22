import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import { getPendapatanCleanox } from "../../controllers/Cleanox/pendapatanCleanoxController.js";
import {
	getBackdatePaymentSetting,
	updateBackdatePaymentSetting,
} from "../../controllers/Cleanox/posSettingsCleanoxController.js";

const router = express.Router();

router.get("/", requireAuth, getPendapatanCleanox);
router.get("/pengaturan-backdate", requireAuth, getBackdatePaymentSetting);
router.put("/pengaturan-backdate", requireAuth, updateBackdatePaymentSetting);

export default router;
