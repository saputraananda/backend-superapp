import { safeAloraMobileQuery } from "../../db/pool.js";
import { isWeeklyOffWeekday, todayDateStringJakarta } from "./utils/workScheduleRules.js";

const MONTH_NAMES = [
	"Januari", "Februari", "Maret", "April", "Mei", "Juni",
	"Juli", "Agustus", "September", "Oktober", "November", "Desember"
];

// mst_holiday.name dan holiday_type wajib diisi; tanggal dipilih tanpa nama.
const DEFAULT_HOLIDAY_NAME = "Hari Libur";
const DEFAULT_HOLIDAY_TYPE = "national";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Periode terkunci setelah tanggal akhir cut-off (tgl 25) lewat. */
export function isPeriodLocked(periodEnd, today) {
	return today > periodEnd;
}

/**
 * Validasi daftar tanggal libur untuk satu periode cut-off.
 * Mengembalikan { ok: true, dates } (terurut, unik) atau { ok: false, message }.
 */
export function validateHolidayDates(dates, periodStart, periodEnd) {
	if (!Array.isArray(dates)) return { ok: false, message: "Daftar tanggal libur tidak valid" };

	const unique = new Set();
	for (const d of dates) {
		if (typeof d !== "string" || !DATE_RE.test(d) || Number.isNaN(new Date(`${d}T12:00:00+07:00`).getTime())) {
			return { ok: false, message: `Format tanggal tidak valid: ${d}` };
		}
		if (d < periodStart || d > periodEnd) {
			return { ok: false, message: `Tanggal ${d} di luar periode` };
		}
		if (isWeeklyOffWeekday(d)) {
			return { ok: false, message: `Tanggal ${d} sudah libur mingguan` };
		}
		unique.add(d);
	}
	return { ok: true, dates: [...unique].sort() };
}

export function computeCutoffPeriod(month, year, additionalHolidayDays = 0, notes = "") {
	const m = Number(month);
	const y = Number(year);
	const prevMonth = m === 1 ? 12 : m - 1;
	const prevYear = m === 1 ? y - 1 : y;
	const startStr = `${prevYear}-${String(prevMonth).padStart(2, "0")}-26`;
	const endStr = `${y}-${String(m).padStart(2, "0")}-25`;

	let totalDays = 0;
	let sundayDays = 0;
	const weeklyOffDates = [];

	let d = new Date(`${startStr}T12:00:00+07:00`);
	const end = new Date(`${endStr}T12:00:00+07:00`);

	while (d <= end) {
		totalDays++;
		// libur mingguan: Minggu, dan Senin mulai 2027-01-01 (nama sundayDays dipertahankan untuk kompatibilitas API)
		const dateStr = d.toISOString().slice(0, 10);
		if (isWeeklyOffWeekday(dateStr)) {
			sundayDays++;
			weeklyOffDates.push(dateStr);
		}
		d.setUTCDate(d.getUTCDate() + 1);
	}

	const addHolidays = Math.max(0, Number(additionalHolidayDays) || 0);
	const workDays = Math.max(0, totalDays - sundayDays - addHolidays);

	return {
		cutoff_month: m,
		cutoff_year: y,
		month_name: MONTH_NAMES[m - 1],
		period_start: startStr,
		period_end: endStr,
		label: `${MONTH_NAMES[m - 1]} ${y}`,
		period_range_label: `26 ${MONTH_NAMES[prevMonth - 1].slice(0, 3)} - 25 ${MONTH_NAMES[m - 1].slice(0, 3)} ${y}`,
		total_days: totalDays,
		sunday_days: sundayDays,
		weekly_off_dates: weeklyOffDates,
		additional_holiday_days: addHolidays,
		total_holidays: sundayDays + addHolidays,
		work_days: workDays,
		is_locked: isPeriodLocked(endStr, todayDateStringJakarta()),
		notes: notes || ""
	};
}

// ── GET /alora/holidays/cutoff?year=YYYY — ambil 12 bulan cut-off ──────────────
export async function listCutoffHolidays(req, res) {
	try {
		const year = Number(req.query.year) || new Date().getFullYear();

		const [savedRows] = await safeAloraMobileQuery(
			`SELECT cutoff_month, cutoff_year, additional_holiday_days, notes
			 FROM mst_cutoff_holiday
			 WHERE cutoff_year = ?
			 ORDER BY cutoff_month ASC`,
			[year]
		);

		const savedMap = new Map();
		for (const row of savedRows) {
			savedMap.set(Number(row.cutoff_month), row);
		}

		// Semua tanggal libur dalam 12 periode tahun ini (26 Des tahun lalu s/d 25 Des tahun ini)
		const [holidayRows] = await safeAloraMobileQuery(
			`SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date
			 FROM mst_holiday
			 WHERE holiday_date >= ? AND holiday_date <= ?
			 ORDER BY holiday_date ASC`,
			[`${year - 1}-12-26`, `${year}-12-25`]
		);
		const holidayDates = holidayRows.map((r) => r.holiday_date);

		const cutoffs = [];
		for (let m = 1; m <= 12; m++) {
			const saved = savedMap.get(m);
			const notes = saved ? saved.notes || "" : "";
			const base = computeCutoffPeriod(m, year, 0, "");
			const dates = holidayDates.filter((d) => d >= base.period_start && d <= base.period_end);
			// Tanpa tanggal tersimpan, tampilkan jumlah lama (data warisan) sampai disimpan ulang dengan tanggal.
			const addHolidays = dates.length > 0 ? dates.length : (saved ? Number(saved.additional_holiday_days || 0) : 0);
			cutoffs.push({ ...computeCutoffPeriod(m, year, addHolidays, notes), holiday_dates: dates });
		}

		return res.json({ success: true, year, cutoffs });
	} catch (err) {
		console.error("[holiday] listCutoffHolidays:", err);
		return res.status(500).json({ message: "Gagal memuat data cut-off hari libur" });
	}
}

// ── POST /alora/holidays/cutoff — simpan tanggal libur satu periode cut-off ────
export async function saveCutoffHoliday(req, res) {
	try {
		const { cutoff_month, cutoff_year, dates, notes } = req.body || {};
		const m = Number(cutoff_month);
		const y = Number(cutoff_year);
		const noteClean = typeof notes === "string" ? notes.trim() : "";

		if (!m || m < 1 || m > 12) {
			return res.status(400).json({ message: "Bulan cut-off tidak valid (1-12)" });
		}
		if (!y || y < 2000) {
			return res.status(400).json({ message: "Tahun cut-off tidak valid" });
		}

		const period = computeCutoffPeriod(m, y, 0, "");
		if (period.is_locked) {
			return res.status(403).json({
				message: `Periode ${period.label} sudah ditutup (cut-off lewat), hari libur tidak bisa diubah`,
			});
		}

		const checked = validateHolidayDates(dates, period.period_start, period.period_end);
		if (!checked.ok) {
			return res.status(400).json({ message: checked.message });
		}

		const [existingRows] = await safeAloraMobileQuery(
			`SELECT DATE_FORMAT(holiday_date, '%Y-%m-%d') AS holiday_date
			 FROM mst_holiday
			 WHERE holiday_date >= ? AND holiday_date <= ?`,
			[period.period_start, period.period_end]
		);
		const existing = new Set(existingRows.map((r) => r.holiday_date));
		const wanted = new Set(checked.dates);
		const toDelete = [...existing].filter((d) => !wanted.has(d));
		const toInsert = checked.dates.filter((d) => !existing.has(d));

		if (toDelete.length > 0) {
			await safeAloraMobileQuery(
				`DELETE FROM mst_holiday WHERE holiday_date IN (${toDelete.map(() => "?").join(",")})`,
				toDelete
			);
		}
		if (toInsert.length > 0) {
			await safeAloraMobileQuery(
				`INSERT INTO mst_holiday (holiday_date, name, holiday_type) VALUES ${toInsert.map(() => "(?, ?, ?)").join(", ")}`,
				toInsert.flatMap((d) => [d, DEFAULT_HOLIDAY_NAME, DEFAULT_HOLIDAY_TYPE])
			);
		}

		await safeAloraMobileQuery(
			`INSERT INTO mst_cutoff_holiday (cutoff_month, cutoff_year, additional_holiday_days, notes)
			 VALUES (?, ?, ?, ?)
			 ON DUPLICATE KEY UPDATE
			   additional_holiday_days = VALUES(additional_holiday_days),
			   notes = VALUES(notes)`,
			[m, y, checked.dates.length, noteClean || null]
		);

		const updated = computeCutoffPeriod(m, y, checked.dates.length, noteClean);
		return res.json({
			success: true,
			message: `Hari libur cut-off ${updated.label} berhasil disimpan`,
			cutoff: { ...updated, holiday_dates: checked.dates },
		});
	} catch (err) {
		console.error("[holiday] saveCutoffHoliday:", err);
		return res.status(500).json({ message: "Gagal menyimpan hari libur cut-off" });
	}
}

// ── GET /alora/holidays/years — ambil list tahun yang ada ─────────────────────
export async function listHolidayYears(req, res) {
	try {
		const [rows] = await safeAloraMobileQuery(
			`SELECT DISTINCT cutoff_year AS year FROM mst_cutoff_holiday
			 UNION
			 SELECT DISTINCT YEAR(holiday_date) AS year FROM mst_holiday
			 ORDER BY year DESC`
		);
		const currentYear = new Date().getFullYear();
		const years = rows.map((r) => r.year).filter(Boolean);
		if (!years.includes(currentYear - 1)) years.push(currentYear - 1);
		if (!years.includes(currentYear)) years.push(currentYear);
		if (!years.includes(currentYear + 1)) years.push(currentYear + 1);
		return res.json({ success: true, years: [...new Set(years)].sort((a, b) => b - a) });
	} catch (err) {
		console.error("[holiday] listYears:", err);
		return res.status(500).json({ message: "Gagal memuat tahun hari libur" });
	}
}
