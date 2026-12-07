// Catatan: aturan sama dengan buildPayslipMonth di controllers/Alora/payslipAloraController.js (belum digabung).
const MIN_PAYSLIP_YEAR = 2000;
const MAX_PAYSLIP_YEAR = 2100;

export function toPositiveInt(value) {
	const number = Number(value);
	return Number.isInteger(number) && number > 0 ? number : null;
}

/** @returns {string} bulan slip format YYYY-MM; melempar error 400 bila bulan/tahun tidak valid */
export function buildPayslipMonth(month, year) {
	const monthNumber = Number(month);
	const yearNumber = Number(year);
	const isValidMonth = Number.isInteger(monthNumber) && monthNumber >= 1 && monthNumber <= 12;
	const isValidYear = Number.isInteger(yearNumber) && yearNumber >= MIN_PAYSLIP_YEAR && yearNumber <= MAX_PAYSLIP_YEAR;
	if (!isValidMonth || !isValidYear) {
		const error = new Error("Bulan atau tahun tidak valid");
		error.statusCode = 400;
		throw error;
	}
	return `${yearNumber}-${String(monthNumber).padStart(2, "0")}`;
}
