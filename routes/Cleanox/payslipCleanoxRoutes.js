import express from "express";
import { requireAuth } from "../../middleware/auth.js";
import { uploadAloraPayslip } from "../../middleware/upload.js";
import {
	deleteEmployeePayslip,
	listEmployeePayslips,
	listPayslipEmployees,
	uploadEmployeePayslip,
	viewEmployeePayslip,
} from "../../controllers/Cleanox/payslipCleanoxController.js";

const router = express.Router();

// uploadAloraPayslip = multer memory, hanya PDF, maks 10 MB (dipakai bersama slip gaji Alora)
const handlePayslipUpload = (req, res, next) =>
	uploadAloraPayslip.single("file")(req, res, (err) =>
		err ? res.status(400).json({ message: err.message }) : next()
	);

router.get("/", requireAuth, listPayslipEmployees);
router.get("/:employeeId", requireAuth, listEmployeePayslips);
router.post("/:employeeId", requireAuth, handlePayslipUpload, uploadEmployeePayslip);
router.get("/:employeeId/:payslipId/view", requireAuth, viewEmployeePayslip);
router.delete("/:employeeId/:payslipId", requireAuth, deleteEmployeePayslip);

export default router;
