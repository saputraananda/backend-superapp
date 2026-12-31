import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import { getPendingCounts, listRequests, approveRequest, rejectRequest } from "../../controllers/IKM/linenRequestController.js";

const router = express.Router();

router.get("/pending-counts", requireAuth, getPendingCounts);
router.get("/:hospitalId", requireAuth, listRequests);
router.post("/:hospitalId/:id/approve", requireAuth, approveRequest);
router.post("/:hospitalId/:id/reject", requireAuth, rejectRequest);

export default router;
