import { safeCleanoxQuery } from "../../db/pool.js";
import { findCleanoxModuleUser } from "./utils/cleanoxModuleAccess.js";
import { callCleanoxAppService } from "./utils/cleanoxAppServiceClient.js";

const LIST_COLUMNS = `id, transaction_no, customer_name, final_amount, paid_amount, reason, status,
  requested_by_name, requested_at, decided_by_name, decided_at, decision_note`;
// shortcut: angka kartu di halaman dihitung dari daftar ini; lewat batas ini pakai paginasi + COUNT.
const LIST_LIMIT = 2000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATE_FILTERS = [
	{ param: "dateFrom", condition: "requested_at >= ?" },
	{ param: "dateTo", condition: "requested_at < DATE_ADD(?, INTERVAL 1 DAY)" },
];

/** Hanya user yang boleh membuka Cleanox System. */
async function requireCleanoxUser(req, res) {
	const user = await findCleanoxModuleUser(req.session.userId);
	if (!user) res.status(403).json({ message: "Anda tidak berhak membuka Cleanox System" });
	return user;
}

const sendError = (res, error, label) => {
	console.error(`[${label}]`, error.message);
	return res.status(error.statusCode || 500).json({ message: error.message });
};

export const listNotaDeletions = async (req, res) => {
	try {
		if (!(await requireCleanoxUser(req, res))) return;
		const filters = DATE_FILTERS.filter(({ param }) => req.query[param]);
		if (filters.some(({ param }) => !DATE_PATTERN.test(req.query[param]))) {
			return res.status(400).json({ message: "Format tanggal tidak valid" });
		}
		const where = filters.length ? `WHERE ${filters.map(({ condition }) => condition).join(" AND ")}` : "";
		const [rows] = await safeCleanoxQuery(
			`SELECT ${LIST_COLUMNS} FROM tr_transaction_deletions ${where}
       ORDER BY status = 'Pending' DESC, id DESC LIMIT ${LIST_LIMIT}`,
			filters.map(({ param }) => req.query[param]),
		);
		return res.json({ data: rows });
	} catch (error) {
		return sendError(res, error, "listNotaDeletions");
	}
};

export const getNotaDeletion = async (req, res) => {
	try {
		if (!(await requireCleanoxUser(req, res))) return;
		const [rows] = await safeCleanoxQuery(
			`SELECT ${LIST_COLUMNS}, snapshot FROM tr_transaction_deletions WHERE id = ?`,
			[Number(req.params.id) || 0],
		);
		const row = rows?.[0];
		if (!row) return res.status(404).json({ message: "Data tidak ditemukan" });
		const snapshot = typeof row.snapshot === "string" ? JSON.parse(row.snapshot) : row.snapshot;
		return res.json({ data: { ...row, snapshot } });
	} catch (error) {
		return sendError(res, error, "getNotaDeletion");
	}
};

/** Keputusan dijalankan cleanox-app, karena saldo member dan penghapusan nota ada di sana. */
export const decideNotaDeletion = async (req, res) => {
	try {
		const user = await requireCleanoxUser(req, res);
		if (!user) return;
		const id = Number(req.params.id);
		if (!id) return res.status(400).json({ message: "ID tidak valid" });
		const result = await callCleanoxAppService({
			method: "POST",
			servicePath: `/api/internal/nota-deletions/${id}/decision`,
			json: { decision: req.body?.decision, note: req.body?.note, decided_by_name: user.name },
		});
		return res.json(result);
	} catch (error) {
		return sendError(res, error, "decideNotaDeletion");
	}
};
