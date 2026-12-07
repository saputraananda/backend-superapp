import { safeQuery } from "../../db/pool.js";
import { assertAloraHrd } from "../Alora/utils/aloraEmployeeAccess.js";
import { callCleanoxAppService, streamCleanoxAppFile } from "./utils/cleanoxAppServiceClient.js";
import { buildPayslipMonth, toPositiveInt } from "./utils/payslipMonth.js";

// Slip gaji Cleanox: berkas dan data slip ada di cleanox-app (API internal); superapp hanya meneruskan.
// Semua handler hanya untuk HRD (jabatan yang sama dengan slip gaji Alora), dicek di server.
const CLEANOX_COMPANY_ID = 3;
const ACTIVE_CLEANOX_EMPLOYEE_CONDITION = `e.company_id = ${CLEANOX_COMPANY_ID} AND e.is_deleted = 0 AND e.exit_date IS NULL`;
const ALLOWED_PAGE_SIZES = [20, 50, 100];
const INTERNAL_PAYSLIP_PATH = "/api/internal/payslips";
const INVALID_PARAMETER_MESSAGE = "Parameter tidak valid";

function sendError(res, err, logLabel, fallbackMessage) {
	// Error ber-statusCode dibuat sengaja (pesannya aman ditampilkan); selain itu hanya dicatat di log.
	const status = err.statusCode || 500;
	if (status === 500) console.error(`[cleanox ${logLabel}]`, err);
	return res.status(status).json({ message: err.statusCode ? err.message : fallbackMessage });
}

async function findActiveCleanoxEmployee(employeeId) {
	const [rows] = await safeQuery(
		`SELECT e.employee_id FROM mst_employee e WHERE e.employee_id = ? AND ${ACTIVE_CLEANOX_EMPLOYEE_CONDITION} LIMIT 1`,
		[employeeId]
	);
	return rows[0] || null;
}

export const listPayslipEmployees = async (req, res) => {
	try {
		await assertAloraHrd(req);

		const search = String(req.query.search || "").trim();
		const page = Math.max(1, Number(req.query.page) || 1);
		let limit = Number(req.query.limit) || ALLOWED_PAGE_SIZES[0];
		if (!ALLOWED_PAGE_SIZES.includes(limit)) limit = ALLOWED_PAGE_SIZES[0];
		const offset = (page - 1) * limit;

		const where = [ACTIVE_CLEANOX_EMPLOYEE_CONDITION];
		const params = [];
		if (search) {
			where.push("(e.full_name LIKE ? OR e.employee_code LIKE ? OR CAST(e.employee_id AS CHAR) LIKE ?)");
			const like = `%${search}%`;
			params.push(like, like, like);
		}
		const whereSql = where.join(" AND ");

		const [[countRow]] = await safeQuery(`SELECT COUNT(*) AS total FROM mst_employee e WHERE ${whereSql}`, params);
		const total = Number(countRow?.total) || 0;
		const totalPages = Math.max(1, Math.ceil(total / limit));

		const [employees] = await safeQuery(
			`SELECT e.employee_id, e.full_name, e.employee_code, d.department_name
       FROM mst_employee e
       LEFT JOIN mst_department d ON e.department_id = d.department_id
       WHERE ${whereSql}
       ORDER BY e.full_name ASC
       LIMIT ? OFFSET ?`,
			[...params, limit, offset]
		);

		const { items: summaryRows = [] } = await callCleanoxAppService({ servicePath: `${INTERNAL_PAYSLIP_PATH}/summary` });
		const summaryByEmployeeId = new Map(summaryRows.map((row) => [Number(row.employee_id), row]));

		const items = employees.map((employee) => {
			const summary = summaryByEmployeeId.get(Number(employee.employee_id));
			return {
				employee_id: Number(employee.employee_id),
				full_name: employee.full_name,
				employee_code: employee.employee_code,
				department_name: employee.department_name || null,
				payslip_count: Number(summary?.payslip_count) || 0,
				latest_payslip_month: summary?.latest_payslip_month || null,
			};
		});

		return res.json({ items, pagination: { page, limit, total, totalPages } });
	} catch (err) {
		return sendError(res, err, "listPayslipEmployees", "Gagal memuat daftar karyawan");
	}
};

export const listEmployeePayslips = async (req, res) => {
	try {
		await assertAloraHrd(req);
		const employeeId = toPositiveInt(req.params.employeeId);
		if (!employeeId) return res.status(400).json({ message: "employeeId tidak valid" });

		const { items = [] } = await callCleanoxAppService({ servicePath: `${INTERNAL_PAYSLIP_PATH}/${employeeId}` });
		return res.json({ items });
	} catch (err) {
		return sendError(res, err, "listEmployeePayslips", "Gagal memuat slip gaji");
	}
};

export const uploadEmployeePayslip = async (req, res) => {
	try {
		const { currentEmpId } = await assertAloraHrd(req);
		const employeeId = toPositiveInt(req.params.employeeId);
		if (!employeeId) return res.status(400).json({ message: "employeeId tidak valid" });
		if (!req.file) return res.status(400).json({ message: "File PDF wajib diupload" });
		const payslipMonth = buildPayslipMonth(req.body?.month, req.body?.year);

		if (!(await findActiveCleanoxEmployee(employeeId))) {
			return res.status(404).json({ message: "Karyawan aktif tidak ditemukan" });
		}

		const result = await callCleanoxAppService({
			method: "POST",
			servicePath: `${INTERNAL_PAYSLIP_PATH}/${employeeId}/${payslipMonth}`,
			file: req.file,
			actorEmployeeId: currentEmpId,
		});
		return res.json(result);
	} catch (err) {
		return sendError(res, err, "uploadEmployeePayslip", "Gagal mengupload slip gaji");
	}
};

export const viewEmployeePayslip = async (req, res) => {
	try {
		await assertAloraHrd(req);
		const employeeId = toPositiveInt(req.params.employeeId);
		const payslipId = toPositiveInt(req.params.payslipId);
		if (!employeeId || !payslipId) return res.status(400).json({ message: INVALID_PARAMETER_MESSAGE });

		return await streamCleanoxAppFile({ servicePath: `${INTERNAL_PAYSLIP_PATH}/${employeeId}/${payslipId}/file` }, res);
	} catch (err) {
		if (res.headersSent) return undefined;
		return sendError(res, err, "viewEmployeePayslip", "Gagal memuat slip gaji");
	}
};

export const deleteEmployeePayslip = async (req, res) => {
	try {
		await assertAloraHrd(req);
		const employeeId = toPositiveInt(req.params.employeeId);
		const payslipId = toPositiveInt(req.params.payslipId);
		if (!employeeId || !payslipId) return res.status(400).json({ message: INVALID_PARAMETER_MESSAGE });

		await callCleanoxAppService({ method: "DELETE", servicePath: `${INTERNAL_PAYSLIP_PATH}/${employeeId}/${payslipId}` });
		return res.json({ message: "Slip gaji dihapus" });
	} catch (err) {
		return sendError(res, err, "deleteEmployeePayslip", "Gagal menghapus slip gaji");
	}
};
