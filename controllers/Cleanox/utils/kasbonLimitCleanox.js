// Aturan limit kasbon/pinjaman Cleanox. Harus sama dengan
// cleanox-app/api/shared/utils/kasbonLimit.js.
import { safeQuery, safeCleanoxQuery } from "../../../db/pool.js";
import { currentCutoff, cutoffEndOffset, splitInstallments } from "../../MyWaschen/HRIS/kasbonLimit.js";

const CLEANOX_COMPANY_ID = 3;
const MAX_TENOR = 36;

const formatRupiah = (value) => `Rp ${value.toLocaleString("id-ID")}`;

export { splitInstallments };

// Kasbon selalu satu termin; pinjaman 1–36. Mengembalikan null bila tidak valid.
export function resolveTenor(type, value) {
	if (type !== "pinjaman") return 1;
	const tenor = Number(value);
	return Number.isInteger(tenor) && tenor >= 1 && tenor <= MAX_TENOR ? tenor : null;
}

// Beban cutoff berjalan: pengajuan yang menunggu + cicilan terjadwal + pengajuan lama tanpa jadwal.
async function getReservedAmount(employeeId, excludeId) {
	const cutoff = currentCutoff();
	const excluded = excludeId || 0;
	const [rows] = await safeCleanoxQuery(
		`SELECT COALESCE(SUM(hold), 0) AS total FROM (
			SELECT CASE WHEN k.type = 'pinjaman'
				THEN FLOOR(k.amount_requested / GREATEST(k.tenor_count, 1))
				ELSE k.amount_requested END AS hold
			FROM tr_worker_kasbon k
			WHERE k.worker_id = ? AND k.id <> ? AND k.status IN ('pengajuan', 'proses')

			UNION ALL

			SELECT p.amount
			FROM tr_worker_kasbon_payment p
			JOIN tr_worker_kasbon k ON k.id = p.kasbon_id
			WHERE k.worker_id = ? AND k.id <> ? AND k.status = 'disetujui' AND p.status = 'belum'
				AND p.due_date >= ? AND (k.type <> 'pinjaman' OR p.due_date <= ?)

			UNION ALL

			-- Pinjaman lama: sisa pokok. Kasbon lama: hanya bila disetujui di cutoff berjalan.
			SELECT CASE
				WHEN k.type = 'pinjaman' THEN GREATEST(
					COALESCE(k.amount_approved, k.amount_requested)
					- COALESCE((SELECT SUM(m.amount) FROM tr_worker_kasbon_payment m
						WHERE m.kasbon_id = k.id AND m.status = 'terbayar'), 0), 0)
				WHEN COALESCE(DATE(k.approved_at), k.submission_date) >= ?
					THEN COALESCE(k.amount_approved, k.amount_requested)
				ELSE 0 END
			FROM tr_worker_kasbon k
			WHERE k.worker_id = ? AND k.id <> ? AND k.status = 'disetujui'
				AND NOT EXISTS (SELECT 1 FROM tr_worker_kasbon_payment s
					WHERE s.kasbon_id = k.id AND s.installment_no IS NOT NULL)
		) AS holds`,
		[
			employeeId, excluded,
			employeeId, excluded, cutoff.start, cutoff.end,
			cutoff.start, employeeId, excluded,
		]
	);
	return Number(rows[0].total) || 0;
}

export async function buildKasbonSummary(employeeId, excludeId = null) {
	const [employees] = await safeQuery(
		`SELECT take_home_pay FROM mst_employee
		 WHERE employee_id = ? AND company_id = ? AND is_deleted = 0 AND exit_date IS NULL
		 LIMIT 1`,
		[employeeId, CLEANOX_COMPANY_ID]
	);
	const salary = Number(employees[0]?.take_home_pay) || 0;
	const limit = Math.floor(salary / 2);
	const reserved = await getReservedAmount(employeeId, excludeId);
	const cutoff = currentCutoff();
	return {
		limit,
		sekarang: reserved,
		sisa: Math.max(0, limit - reserved),
		hasSalary: salary > 0,
		cutoffStart: cutoff.start,
		cutoffEnd: cutoff.end,
	};
}

// Mengembalikan pesan penolakan, atau null bila pengajuan masih dalam limit.
export async function checkKasbonLimit({ employeeId, type, amount, tenor, excludeId = null }) {
	const summary = await buildKasbonSummary(employeeId, excludeId);
	if (!summary.hasSalary) {
		return "Take Home Pay karyawan belum diisi. Lengkapi dulu di Master Karyawan.";
	}

	const charge = type === "pinjaman" ? splitInstallments(amount, tenor)[0] : amount;
	if (charge <= summary.sisa) return null;

	return type === "pinjaman"
		? `Cicilan bulan ini (${formatRupiah(charge)}) melebihi sisa limit (${formatRupiah(summary.sisa)}).`
		: `Nominal melebihi sisa limit (${formatRupiah(summary.sisa)}).`;
}

export async function insertSchedule(connection, { kasbonId, amounts, paymentMethod }) {
	for (let index = 0; index < amounts.length; index++) {
		const dueDate = cutoffEndOffset(index);
		await connection.query(
			`INSERT INTO tr_worker_kasbon_payment
				(kasbon_id, installment_no, payment_date, due_date, amount, payment_method, status)
			 VALUES (?, ?, ?, ?, ?, ?, 'belum')`,
			[kasbonId, index + 1, dueDate, dueDate, amounts[index], paymentMethod]
		);
	}
}
