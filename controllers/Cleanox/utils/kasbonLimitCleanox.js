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
// Mengembalikan Map(employeeId -> { kasbon, pinjaman }).
async function getReservedByEmployee(employeeIds, excludeId) {
	if (!employeeIds.length) return new Map();
	const cutoff = currentCutoff();
	const excluded = excludeId || 0;
	const placeholders = employeeIds.map(() => "?").join(",");
	const [rows] = await safeCleanoxQuery(
		`SELECT worker_id, type, COALESCE(SUM(hold), 0) AS total FROM (
			SELECT k.worker_id, k.type, CASE WHEN k.type = 'pinjaman'
				THEN FLOOR(k.amount_requested / GREATEST(k.tenor_count, 1))
				ELSE k.amount_requested END AS hold
			FROM tr_worker_kasbon k
			WHERE k.worker_id IN (${placeholders}) AND k.id <> ? AND k.status IN ('pengajuan', 'proses')

			UNION ALL

			SELECT k.worker_id, k.type, p.amount
			FROM tr_worker_kasbon_payment p
			JOIN tr_worker_kasbon k ON k.id = p.kasbon_id
			WHERE k.worker_id IN (${placeholders}) AND k.id <> ? AND k.status = 'disetujui' AND p.status = 'belum'
				AND p.due_date >= ? AND (k.type <> 'pinjaman' OR p.due_date <= ?)

			UNION ALL

			-- Pinjaman lama: sisa pokok. Kasbon lama: hanya bila disetujui di cutoff berjalan.
			SELECT k.worker_id, k.type, CASE
				WHEN k.type = 'pinjaman' THEN GREATEST(
					COALESCE(k.amount_approved, k.amount_requested)
					- COALESCE((SELECT SUM(m.amount) FROM tr_worker_kasbon_payment m
						WHERE m.kasbon_id = k.id AND m.status = 'terbayar'), 0), 0)
				WHEN COALESCE(DATE(k.approved_at), k.submission_date) >= ?
					THEN COALESCE(k.amount_approved, k.amount_requested)
				ELSE 0 END
			FROM tr_worker_kasbon k
			WHERE k.worker_id IN (${placeholders}) AND k.id <> ? AND k.status = 'disetujui'
				AND NOT EXISTS (SELECT 1 FROM tr_worker_kasbon_payment s
					WHERE s.kasbon_id = k.id AND s.installment_no IS NOT NULL)
		) AS holds
		GROUP BY worker_id, type`,
		[
			...employeeIds, excluded,
			...employeeIds, excluded, cutoff.start, cutoff.end,
			cutoff.start, ...employeeIds, excluded,
		]
	);

	const reservedByEmployee = new Map();
	for (const row of rows) {
		const reserved = reservedByEmployee.get(Number(row.worker_id)) || { kasbon: 0, pinjaman: 0 };
		reserved[row.type === "pinjaman" ? "pinjaman" : "kasbon"] += Number(row.total) || 0;
		reservedByEmployee.set(Number(row.worker_id), reserved);
	}
	return reservedByEmployee;
}

function toBalance(takeHomePay, reserved = { kasbon: 0, pinjaman: 0 }) {
	const salary = Number(takeHomePay) || 0;
	const limit = Math.floor(salary / 2);
	const used = reserved.kasbon + reserved.pinjaman;
	return {
		limit,
		kasbon: reserved.kasbon,
		pinjaman: reserved.pinjaman,
		sisa: Math.max(0, limit - used),
		hasSalary: salary > 0,
	};
}

export async function buildKasbonSummary(employeeId, excludeId = null) {
	const [employees] = await safeQuery(
		`SELECT take_home_pay FROM mst_employee
		 WHERE employee_id = ? AND company_id = ? AND is_deleted = 0 AND exit_date IS NULL
		 LIMIT 1`,
		[employeeId, CLEANOX_COMPANY_ID]
	);
	const reservedByEmployee = await getReservedByEmployee([Number(employeeId)], excludeId);
	const balance = toBalance(employees[0]?.take_home_pay, reservedByEmployee.get(Number(employeeId)));
	const cutoff = currentCutoff();
	return {
		limit: balance.limit,
		sekarang: balance.kasbon + balance.pinjaman,
		sisa: balance.sisa,
		hasSalary: balance.hasSalary,
		cutoffStart: cutoff.start,
		cutoffEnd: cutoff.end,
	};
}

// Saldo semua karyawan Cleanox aktif. Gaji mentah sengaja tidak ikut dikembalikan.
export async function listKasbonBalances() {
	const [employees] = await safeQuery(
		`SELECT employee_id, full_name, employee_code, take_home_pay FROM mst_employee
		 WHERE company_id = ? AND is_deleted = 0 AND exit_date IS NULL`,
		[CLEANOX_COMPANY_ID]
	);
	const reservedByEmployee = await getReservedByEmployee(employees.map((row) => Number(row.employee_id)));
	return employees
		.map((employee) => ({
			employee_id: Number(employee.employee_id),
			employee_name: employee.full_name,
			employee_code: employee.employee_code,
			...toBalance(employee.take_home_pay, reservedByEmployee.get(Number(employee.employee_id))),
		}))
		.sort((first, second) =>
			(second.kasbon + second.pinjaman) - (first.kasbon + first.pinjaman)
			|| String(first.employee_name || "").localeCompare(String(second.employee_name || ""), "id")
		);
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
