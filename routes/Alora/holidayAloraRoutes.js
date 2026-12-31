import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import { requireAppAccess } from "../../middleware/requireAppAccess.js";
import {
	listCutoffHolidays,
	saveCutoffHoliday,
	listHolidayYears,
} from "../../controllers/Alora/holidayController.js";

const router = Router();

// Hanya role yang boleh masuk Master Karyawan (mst_apps '/master-karyawan').
router.use(requireAuth, requireAppAccess("/master-karyawan"));

router.get ("/cutoff", listCutoffHolidays); // GET  /alora/holidays/cutoff?year=YYYY
router.post("/cutoff", saveCutoffHoliday);  // POST /alora/holidays/cutoff  { cutoff_month, cutoff_year, dates, notes }
router.get ("/years",  listHolidayYears);   // GET  /alora/holidays/years

export default router;
