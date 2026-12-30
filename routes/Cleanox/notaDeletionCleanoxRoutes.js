import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
	decideNotaDeletion,
	getNotaDeletion,
	listNotaDeletions,
} from "../../controllers/Cleanox/notaDeletionCleanoxController.js";

const router = express.Router();

router.get("/", requireAuth, listNotaDeletions);
router.get("/:id", requireAuth, getNotaDeletion);
router.post("/:id/decision", requireAuth, decideNotaDeletion);

export default router;
