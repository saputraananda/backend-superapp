import { safeAloraMobileQuery } from "../../../db/pool.js";

const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

// Jadwal baru (Sel-Sab 09:00-18:00, libur Min+Sen) berlaku mulai tanggal ini. Harus sama dengan alora-mobile.
export const SCHEDULE_EFFECTIVE_DATE = "2027-01-01";

export function jakartaWeekday(dateStr) {
	const d = new Date(`${dateStr}T12:00:00+07:00`);
	return d.getUTCDay();
}

// Libur mingguan: Minggu, dan Senin mulai SCHEDULE_EFFECTIVE_DATE.
export function isWeeklyOffWeekday(dateStr) {
	const dow = jakartaWeekday(dateStr);
	return dow === 0 || (dateStr >= SCHEDULE_EFFECTIVE_DATE && dow === 1);
}

// Aturan telat per tanggal: batas toleransi (telat mulai setelahnya) dan pemisah Konsumsi Telat / Pot per Jam.
export function getLateRuleForDate(dateStr) {
	if (dateStr < SCHEDULE_EFFECTIVE_DATE) {
		return { start: "08:00:00", threshold: "08:30:59", thresholdSec: 8 * 3600 + 30 * 60 + 59, splitSec: 9 * 3600 };
	}
	return { start: "09:00:00", threshold: "09:05:59", thresholdSec: 9 * 3600 + 5 * 60 + 59, splitSec: 10 * 3600 };
}

export function todayDateStringJakarta() {
	const now = new Date();
	const utc = now.getTime() + now.getTimezoneOffset() * 60000;
	const jakarta = new Date(utc + JAKARTA_OFFSET_MS);
	return jakarta.toISOString().slice(0, 10);
}

export function addDaysDateString(dateStr, days) {
	const d = new Date(`${dateStr}T12:00:00+07:00`);
	d.setUTCDate(d.getUTCDate() + days);
	return d.toISOString().slice(0, 10);
}

export async function isOffDay(dateStr) {
	const dow = jakartaWeekday(dateStr);
	const [holidayRows] = await safeAloraMobileQuery(
		`SELECT id FROM mst_holiday WHERE holiday_date = ? LIMIT 1`,
		[dateStr]
	);
	if (holidayRows[0]) return true;
	if (dateStr < SCHEDULE_EFFECTIVE_DATE) return dow === 0;

	const [scheduleRows] = await safeAloraMobileQuery(
		`SELECT is_working_day FROM mst_work_schedule WHERE day_of_week = ? LIMIT 1`,
		[dow]
	);
	const schedule = scheduleRows[0];
	if (!schedule) return isWeeklyOffWeekday(dateStr);
	return Number(schedule.is_working_day) === 0;
}
