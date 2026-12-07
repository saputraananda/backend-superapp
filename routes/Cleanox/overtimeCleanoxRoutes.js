import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import { listOvertime, getOvertimeById, updateOvertimeStatus } from "../../controllers/Cleanox/overtimeCleanoxController.js";

const router = express.Router();

router.get("/", requireAuth, listOvertime);
router.get("/:id", requireAuth, getOvertimeById);
router.put("/:id/status", requireAuth, updateOvertimeStatus);

export default router;
