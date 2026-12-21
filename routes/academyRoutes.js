import express from "express";
import { safeQuery } from "../db/pool.js";
import { requireAuth } from "../middleware/auth.js";
import { uploadAcademyMaterial, uploadAcademyBatchPhoto } from "../middleware/upload.js";
import { isHRDUser } from "../controllers/trainingController.js";
import {
  getLibraryVideos,
  createLibraryVideo,
  updateLibraryVideo,
  deleteLibraryVideo,
  getTrainingVideos,
  setTrainingVideos,
} from "../controllers/academy/libraryController.js";
import {
  getMasters,
  createMaster,
  updateMaster,
  getTrainings,
  getTrainingById,
  createTraining,
  updateTraining,
  createTopic,
  updateTopic,
  getTopics,
  deleteTopic,
  createTopicIndicator,
  updateTopicIndicator,
  deleteTopicIndicator,
  saveContent,
  uploadMaterial,
  deleteMaterial,
} from "../controllers/academy/trainingMasterController.js";
import {
  getRoleOptions,
  getPositions,
  getSkillSources,
  createPosition,
  updatePosition,
  saveStructure,
  getPositionPeople,
  setPositionMembers,
  getLoOptions,
  getLoAssignments,
  createLoAssignment,
  updateLoAssignment,
} from "../controllers/academy/skillMasterController.js";
import {
  getBatchOptions,
  getRequestPrefill,
  getBatches,
  getBatchById,
  createBatch,
  updateBatch,
  cancelBatch,
  uploadBatchPhoto,
  deleteBatchPhoto,
  setAttendance,
  closeParticipant,
  getMentorForm,
  saveMentorScores,
  getEssays,
  gradeEssays,
  getParticipantAnswers,
} from "../controllers/academy/batchController.js";
import {
  getOjtCriteria,
  getOjtCriterionById,
  createOjtCriterion,
  updateOjtCriterion,
  deleteOjtCriterion,
  setOjtCriterionTopics,
  reorderOjtSubskills,
  updateOjtSubskill,
  getOjtById,
} from "../controllers/academy/ojtController.js";
import {
  getOjtMasters,
  createOjtMaster,
  updateOjtMaster,
  deleteOjtMaster,
} from "../controllers/academy/ojtMasterController.js";
import {
  getSikapCriteria,
  createSikapCriterion,
  updateSikapCriterion,
  deleteSikapCriterion,
  createSikapIndicator,
  updateSikapIndicator,
  deleteSikapIndicator,
} from "../controllers/academy/sikapMasterController.js";
import {
  getOjtBatchOptions,
  getOjtBatches,
  getOjtBatchById,
  createOjtBatch,
  updateOjtBatch,
  setOjtBatchActive,
  deleteOjtBatch,
} from "../controllers/academy/ojtBatchController.js";
import { getRaporList, getRaporDetail } from "../controllers/academy/raporController.js";
import { getTrainingDashboard, getOjtDashboard, getFeedbackDashboard, getSkillGapDashboard, getSkillDashboard, getDashboardPeriods } from "../controllers/academy/dashboardController.js";

const router = express.Router();

const ACADEMY_ADMIN_ROLES = ["admin", "bod"];

// requireAuth hanya mengecek login, sedangkan kartu TMS bisa dibuka 11 role. Academy hanya untuk HR, admin, dan bod.
const requireAcademyHR = async (req, res, next) => {
  if (ACADEMY_ADMIN_ROLES.includes(req.session.userRole)) return next();
  try {
    const [rows] = await safeQuery(
      `SELECT position_id FROM mst_employee WHERE employee_id = ? AND is_deleted = 0 LIMIT 1`,
      [req.session.employeeId]
    );
    if (!isHRDUser(rows[0])) return res.status(403).json({ message: "Menu ini hanya untuk HR, admin, dan bod" });
    next();
  } catch (err) {
    next(err);
  }
};

// Error upload (tipe atau ukuran file) dikirim sebagai 400 supaya pesannya sampai ke HR.
const acceptMaterial = (req, res, next) => {
  uploadAcademyMaterial.single("file")(req, res, (err) =>
    err ? res.status(400).json({ message: err.message }) : next()
  );
};

const acceptBatchPhoto = (req, res, next) => {
  uploadAcademyBatchPhoto.single("file")(req, res, (err) =>
    err ? res.status(400).json({ message: err.message }) : next()
  );
};

router.use(requireAuth, requireAcademyHR);

router.get("/masters", getMasters);
router.post("/masters", createMaster);
router.put("/masters/:id", updateMaster);

router.get("/trainings", getTrainings);
router.post("/trainings", createTraining);
router.get("/trainings/:id", getTrainingById);
router.put("/trainings/:id", updateTraining);
router.put("/trainings/:id/content", saveContent);
router.post("/trainings/:id/topics", createTopic);
router.get("/topics", getTopics);
router.put("/topics/:topicId", updateTopic);
router.delete("/topics/:topicId", deleteTopic);
router.post("/topics/:topicId/indicators", createTopicIndicator);
router.put("/topic-indicators/:id", updateTopicIndicator);
router.delete("/topic-indicators/:id", deleteTopicIndicator);
router.post("/trainings/:id/materials", acceptMaterial, uploadMaterial);
router.delete("/materials/:materialId", deleteMaterial);
router.get("/library", getLibraryVideos);
router.post("/library", createLibraryVideo);
router.put("/library/:id", updateLibraryVideo);
router.delete("/library/:id", deleteLibraryVideo);
router.get("/trainings/:id/videos", getTrainingVideos);
router.put("/trainings/:id/videos", setTrainingVideos);

router.get("/skill/roles", getRoleOptions);
router.get("/skill/positions", getPositions);
router.get("/skill/sources", getSkillSources);
router.post("/skill/positions", createPosition);
router.put("/skill/positions/:id", updatePosition);
router.put("/skill/positions/:id/structure", saveStructure);
router.get("/skill/positions/:id/people", getPositionPeople);
router.put("/skill/positions/:id/members", setPositionMembers);

router.get("/lo/options", getLoOptions);
router.get("/lo", getLoAssignments);
router.post("/lo", createLoAssignment);
router.put("/lo/:id", updateLoAssignment);

router.get("/batch-options", getBatchOptions);
router.get("/requests/:id/prefill", getRequestPrefill);
router.get("/batches", getBatches);
router.post("/batches", createBatch);
router.get("/batches/:id", getBatchById);
router.put("/batches/:id", updateBatch);
router.post("/batches/:id/cancel", cancelBatch);
router.post("/batches/:id/photos", acceptBatchPhoto, uploadBatchPhoto);
router.delete("/photos/:photoId", deleteBatchPhoto);
router.put("/participants/:id/attendance", setAttendance);
router.post("/participants/:id/close", closeParticipant);
router.get("/participants/:id/mentor-scores", getMentorForm);
router.put("/participants/:id/mentor-scores", saveMentorScores);
router.get("/participants/:id/essays", getEssays);
router.put("/participants/:id/essays", gradeEssays);
router.get("/participants/:id/answers", getParticipantAnswers);

router.get("/ojt/criteria", getOjtCriteria);
router.post("/ojt/criteria", createOjtCriterion);
router.get("/ojt/criteria/:id", getOjtCriterionById);
router.put("/ojt/criteria/:id", updateOjtCriterion);
router.delete("/ojt/criteria/:id", deleteOjtCriterion);
router.put("/ojt/criteria/:id/topics", setOjtCriterionTopics);
router.put("/ojt/criteria/:id/subskills/order", reorderOjtSubskills);
router.put("/ojt/subskills/:id", updateOjtSubskill);
router.get("/ojt/:id", getOjtById);

router.get("/ojt-masters", getOjtMasters);
router.post("/ojt-masters", createOjtMaster);
router.put("/ojt-masters/:id", updateOjtMaster);
router.delete("/ojt-masters/:id", deleteOjtMaster);

router.get("/sikap-criteria", getSikapCriteria);
router.post("/sikap-criteria", createSikapCriterion);
router.put("/sikap-criteria/:id", updateSikapCriterion);
router.delete("/sikap-criteria/:id", deleteSikapCriterion);
router.post("/sikap-criteria/:id/indicators", createSikapIndicator);
router.put("/sikap-indicators/:id", updateSikapIndicator);
router.delete("/sikap-indicators/:id", deleteSikapIndicator);

router.get("/ojt-batches", getOjtBatches);
router.get("/ojt-batches/options", getOjtBatchOptions);
router.post("/ojt-batches", createOjtBatch);
router.get("/ojt-batches/:id", getOjtBatchById);
router.put("/ojt-batches/:id", updateOjtBatch);
router.put("/ojt-batches/:id/active", setOjtBatchActive);
router.delete("/ojt-batches/:id", deleteOjtBatch);

router.get("/dashboard/training", getTrainingDashboard);
router.get("/dashboard/skill", getSkillDashboard);
router.get("/dashboard/ojt", getOjtDashboard);
router.get("/dashboard/feedback", getFeedbackDashboard);
router.get("/dashboard/skill-gap", getSkillGapDashboard);
router.get("/dashboard/rapor", getRaporList);
router.get("/dashboard/rapor/:employeeId", getRaporDetail);
router.get("/dashboard/periods", getDashboardPeriods);

export default router;
