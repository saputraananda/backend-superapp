import { safeCleanoxQuery } from "../../db/pool.js";
import { normalizePhoneNumber } from "./utils/normalizePhoneNumber.js";
import { findCleanoxModuleUser } from "./utils/cleanoxModuleAccess.js";
// fix bug commit
// Nilai pilihan mengikuti komentar kolom tr_customer_leads (tabel milik chatbot Minox).
export const LEAD_STATUSES = ["Leads", "MQL"];
export const PLACE_TYPES = ["Rumah", "Apartemen", "Kantor/Usaha"];
export const TIMELINES = ["Minggu ini", "Minggu depan", "Bulan ini", "Masih cari info"];
export const PHOTO_STATUSES = ["Ada", "Lewati"];
export const FORWARD_REASONS = ["komplain", "minta orang", "menolak menjawab", "tanya harga 2x"];

// ── Helper ─────────────────────────────────────────────────────────────────

async function requireCrmUser(req, res) {
	const user = await findCleanoxModuleUser(req.session.userId);
	if (!user) {
		res.status(403).json({ message: "Anda tidak berhak membuka CRM Cleanox" });
		return null;
	}
	return { id: req.session.userId, name: user.name };
}

class PayloadError extends Error { }

function toNullableText(value, maxLength, label) {
	const text = String(value ?? "").trim();
	if (!text) return null;
	if (maxLength && text.length > maxLength) throw new PayloadError(`${label} maksimal ${maxLength} karakter`);
	return text;
}

function parseDateTime(value, label) {
	const text = String(value ?? "").trim();
	if (!text) return null;
	const match = text.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
	if (!match) throw new PayloadError(`${label} tidak valid`);
	return `${match[1]} ${match[2]}:00`;
}

function parseDate(value, label) {
	const text = String(value ?? "").trim();
	if (!text) return null;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new PayloadError(`${label} tidak valid`);
	return text;
}

function pickOption(value, options, label) {
	const text = toNullableText(value);
	if (text === null) return null;
	if (!options.includes(text)) throw new PayloadError(`${label} tidak valid`);
	return text;
}

function toNonNegativeNumber(value, label, { integer = false } = {}) {
	const number = Number(value ?? 0);
	if (!Number.isFinite(number) || number < 0 || (integer && !Number.isInteger(number))) {
		throw new PayloadError(`${label} harus angka ${integer ? "bulat " : ""}≥ 0`);
	}
	return number;
}

function parsePayload(parser) {
	try {
		return { values: parser(), error: null };
	} catch (error) {
		if (error instanceof PayloadError) return { values: null, error: error.message };
		throw error;
	}
}

export function parseLeadPayload(body = {}, existingForwardReason = null) {
	return parsePayload(() => {
		const entryAt = parseDateTime(body.entry_at, "Tanggal masuk");
		if (!entryAt) throw new PayloadError("Tanggal masuk wajib diisi");
		const customerPhone = normalizePhoneNumber(body.customer_phone);
		const digitCount = String(customerPhone || "").replace(/\D/g, "").length;
		if (!/^[\d+\s\-.()]+$/.test(customerPhone || "") || digitCount < 9 || digitCount > 15) {
			throw new PayloadError("No HP tidak valid (contoh 08… atau +61…)");
		}
		const status = pickOption(body.status, LEAD_STATUSES, "Status");
		if (!status) throw new PayloadError("Status wajib diisi");

		const placeType = pickOption(body.place_type, PLACE_TYPES, "Jenis tempat");
		// Nilai bawaan chatbot (di luar FORWARD_REASONS) yang tidak diubah tidak ditolak.
		const submittedForwardReason = toNullableText(body.forward_reason);
		const forwardReason =
			submittedForwardReason !== null && submittedForwardReason === existingForwardReason
				? submittedForwardReason
				: pickOption(body.forward_reason, FORWARD_REASONS, "Alasan diteruskan");
		const closingStatus = body.closing_status === "Closing" ? "Closing" : null;
		const revenue = body.revenue === null || body.revenue === undefined || body.revenue === "" ? null : toNonNegativeNumber(body.revenue, "Omzet");
		const cancelReason = toNullableText(body.cancel_reason, 2000, "Alasan batal");
		if (!closingStatus && revenue !== null) throw new PayloadError("Omzet hanya diisi bila status Closing");
		if (closingStatus && cancelReason) throw new PayloadError("Lead Closing tidak boleh punya alasan batal");

		return {
			entry_at: entryAt,
			customer_phone: customerPhone,
			ad_code: toNullableText(body.ad_code, 20, "Kode iklan"),
			customer_name: toNullableText(body.customer_name, 255, "Nama"),
			service: toNullableText(body.service, 255, "Layanan"),
			place_type: placeType,
			segment: placeType ? (placeType === "Kantor/Usaha" ? "B2B" : "B2C") : null,
			area: toNullableText(body.area, 100, "Area"),
			timeline: pickOption(body.timeline, TIMELINES, "Kapan"),
			photo_status: pickOption(body.photo_status, PHOTO_STATUSES, "Status foto"),
			photo_notes: toNullableText(body.photo_notes, 2000, "Catatan foto"),
			status,
			mql_at: status === "MQL" ? parseDateTime(body.mql_at, "Waktu MQL") ?? entryAt : null,
			forward_reason: forwardReason,
			forwarded_at: forwardReason ? parseDateTime(body.forwarded_at, "Waktu diteruskan") : null,
			closing_status: closingStatus,
			revenue,
			cancel_reason: cancelReason,
		};
	});
}

export function parseAdCodePayload(body = {}, { isCreate }) {
	return parsePayload(() => {
		const values = {};
		if (isCreate) {
			const code = String(body.code ?? "").trim().toUpperCase();
			if (!/^[A-Z0-9-]{1,20}$/.test(code)) throw new PayloadError("Kode iklan hanya huruf, angka, atau -, maksimal 20 karakter");
			values.code = code;
		}
		const name = toNullableText(body.name, 150, "Nama iklan");
		if (!name) throw new PayloadError("Nama iklan wajib diisi");
		const startDate = parseDate(body.start_date, "Tanggal mulai");
		const endDate = parseDate(body.end_date, "Tanggal selesai");
		if (startDate && endDate && endDate < startDate) throw new PayloadError("Tanggal selesai harus setelah tanggal mulai");
		const sortOrder = Number(body.sort_order ?? 0);
		if (!Number.isInteger(sortOrder)) throw new PayloadError("Urutan harus angka bulat");

		return {
			...values,
			name,
			platform: toNullableText(body.platform, 30, "Platform") ?? "Meta",
			service: toNullableText(body.service, 150, "Layanan"),
			start_date: startDate,
			end_date: endDate,
			sort_order: sortOrder,
			is_active: body.is_active === false || body.is_active === 0 || body.is_active === "0" ? 0 : 1,
		};
	});
}

export function parsePerformancePayload(body = {}) {
	return parsePayload(() => {
		const adCode = toNullableText(body.ad_code, 20, "Kode iklan");
		if (!adCode) throw new PayloadError("Kode iklan wajib diisi");
		const periodYear = Number(body.period_year);
		const periodMonth = Number(body.period_month);
		if (!Number.isInteger(periodYear) || periodYear < 2020 || periodYear > 2100) throw new PayloadError("Tahun tidak valid");
		if (!Number.isInteger(periodMonth) || periodMonth < 1 || periodMonth > 12) throw new PayloadError("Bulan tidak valid");
		return {
			ad_code: adCode,
			period_year: periodYear,
			period_month: periodMonth,
			spend: toNonNegativeNumber(body.spend, "Spend"),
			impressions: toNonNegativeNumber(body.impressions, "Impresi", { integer: true }),
			reach: toNonNegativeNumber(body.reach, "Reach", { integer: true }),
			link_clicks: toNonNegativeNumber(body.link_clicks, "Link klik", { integer: true }),
		};
	});
}

function parseYear(value) {
	const year = Number(value);
	return Number.isInteger(year) && year >= 2020 && year <= 2100 ? year : null;
}

async function adCodeExists(code) {
	const [rows] = await safeCleanoxQuery("SELECT 1 FROM mst_ad_codes WHERE code = ? LIMIT 1", [code]);
	return rows.length > 0;
}

function parsePhotoUrls(value) {
	if (Array.isArray(value)) return value;
	try {
		const parsed = JSON.parse(value);
		return Array.isArray(parsed) ? parsed : [];
	} catch {
		return [];
	}
}

const LEAD_COLUMNS = `id, DATE_FORMAT(entry_at, '%Y-%m-%d %H:%i:%s') AS entry_at, customer_phone, ad_code, customer_name,
	service, place_type, segment, area, timeline, photo_status, photo_urls, photo_notes, status,
	DATE_FORMAT(mql_at, '%Y-%m-%d %H:%i:%s') AS mql_at, DATE_FORMAT(forwarded_at, '%Y-%m-%d %H:%i:%s') AS forwarded_at,
	forward_reason, closing_status, revenue, cancel_reason`;

// ── Leads ──────────────────────────────────────────────────────────────────

// Ambil juga cutoff Desember tahun lalu sebagai pembanding periode Januari.
export const listLeads = async (req, res) => {
	try {
		if (!(await requireCrmUser(req, res))) return;
		const year = parseYear(req.query.year);
		if (!year) return res.status(400).json({ message: "Tahun tidak valid" });

		const [rows] = await safeCleanoxQuery(
			`SELECT ${LEAD_COLUMNS} FROM tr_customer_leads
			 WHERE entry_at BETWEEN ? AND ? ORDER BY entry_at, id`,
			[`${year - 1}-11-26 00:00:00`, `${year}-12-25 23:59:59`],
		);
		res.json({
			rows: rows.map((row) => ({ ...row, photo_urls: parsePhotoUrls(row.photo_urls), revenue: row.revenue === null ? null : Number(row.revenue) })),
		});
	} catch (err) {
		console.error("[crmCleanox listLeads]:", err);
		res.status(500).json({ message: "Gagal memuat data leads" });
	}
};

async function validateLeadRequest(req, res, existingForwardReason = null) {
	const { values, error } = parseLeadPayload(req.body, existingForwardReason);
	if (error) {
		res.status(400).json({ message: error });
		return null;
	}
	if (values.ad_code && !(await adCodeExists(values.ad_code))) {
		res.status(400).json({ message: "Kode iklan belum ada di Master Kode Iklan" });
		return null;
	}
	return values;
}

export const createLead = async (req, res) => {
	try {
		if (!(await requireCrmUser(req, res))) return;
		const values = await validateLeadRequest(req, res);
		if (!values) return;
		const [result] = await safeCleanoxQuery("INSERT INTO tr_customer_leads SET ?", [values]);
		res.status(201).json({ id: result.insertId });
	} catch (err) {
		console.error("[crmCleanox createLead]:", err);
		res.status(500).json({ message: "Gagal menyimpan lead" });
	}
};

export const updateLead = async (req, res) => {
	try {
		if (!(await requireCrmUser(req, res))) return;
		const id = Number(req.params.id);
		const [existing] = await safeCleanoxQuery("SELECT id, forward_reason FROM tr_customer_leads WHERE id = ?", [id]);
		if (!existing.length) return res.status(404).json({ message: "Lead tidak ditemukan" });
		const values = await validateLeadRequest(req, res, existing[0].forward_reason);
		if (!values) return;
		await safeCleanoxQuery("UPDATE tr_customer_leads SET ? WHERE id = ?", [values, id]);
		res.json({ ok: true });
	} catch (err) {
		console.error("[crmCleanox updateLead]:", err);
		res.status(500).json({ message: "Gagal mengubah lead" });
	}
};

// ── Master kode iklan ──────────────────────────────────────────────────────

export const listAdCodes = async (req, res) => {
	try {
		if (!(await requireCrmUser(req, res))) return;
		const [rows] = await safeCleanoxQuery(
			`SELECT id, code, name, platform, service, DATE_FORMAT(start_date, '%Y-%m-%d') AS start_date,
				DATE_FORMAT(end_date, '%Y-%m-%d') AS end_date, is_active, sort_order, updated_by_name,
				DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i') AS updated_at
			 FROM mst_ad_codes ORDER BY sort_order, code`,
		);
		res.json({ rows });
	} catch (err) {
		console.error("[crmCleanox listAdCodes]:", err);
		res.status(500).json({ message: "Gagal memuat kode iklan" });
	}
};

export const createAdCode = async (req, res) => {
	try {
		const user = await requireCrmUser(req, res);
		if (!user) return;
		const { values, error } = parseAdCodePayload(req.body, { isCreate: true });
		if (error) return res.status(400).json({ message: error });
		if (await adCodeExists(values.code)) return res.status(409).json({ message: "Kode iklan sudah ada" });
		const [result] = await safeCleanoxQuery("INSERT INTO mst_ad_codes SET ?", [
			{ ...values, updated_by: user.id, updated_by_name: user.name },
		]);
		res.status(201).json({ id: result.insertId });
	} catch (err) {
		console.error("[crmCleanox createAdCode]:", err);
		res.status(500).json({ message: "Gagal menyimpan kode iklan" });
	}
};

// Kode tidak bisa diganti supaya lead lama tetap tersambung.
export const updateAdCode = async (req, res) => {
	try {
		const user = await requireCrmUser(req, res);
		if (!user) return;
		const { values, error } = parseAdCodePayload(req.body, { isCreate: false });
		if (error) return res.status(400).json({ message: error });
		const [result] = await safeCleanoxQuery("UPDATE mst_ad_codes SET ? WHERE id = ?", [
			{ ...values, updated_by: user.id, updated_by_name: user.name },
			Number(req.params.id),
		]);
		if (!result.affectedRows) return res.status(404).json({ message: "Kode iklan tidak ditemukan" });
		res.json({ ok: true });
	} catch (err) {
		console.error("[crmCleanox updateAdCode]:", err);
		res.status(500).json({ message: "Gagal mengubah kode iklan" });
	}
};

// ── Data iklan Meta ────────────────────────────────────────────────────────

export const listAdPerformances = async (req, res) => {
	try {
		if (!(await requireCrmUser(req, res))) return;
		const year = parseYear(req.query.year);
		if (!year) return res.status(400).json({ message: "Tahun tidak valid" });
		const [rows] = await safeCleanoxQuery(
			`SELECT id, ad_code, period_year, period_month, spend, impressions, reach, link_clicks, updated_by_name
			 FROM tr_ad_performances
			 WHERE period_year = ? OR (period_year = ? AND period_month = 12)`,
			[year, year - 1],
		);
		res.json({ rows: rows.map((row) => ({ ...row, spend: Number(row.spend) })) });
	} catch (err) {
		console.error("[crmCleanox listAdPerformances]:", err);
		res.status(500).json({ message: "Gagal memuat data iklan" });
	}
};

export const upsertAdPerformance = async (req, res) => {
	try {
		const user = await requireCrmUser(req, res);
		if (!user) return;
		const { values, error } = parsePerformancePayload(req.body);
		if (error) return res.status(400).json({ message: error });
		if (!(await adCodeExists(values.ad_code))) return res.status(400).json({ message: "Kode iklan belum ada di Master Kode Iklan" });
		await safeCleanoxQuery(
			`INSERT INTO tr_ad_performances SET ?
			 ON DUPLICATE KEY UPDATE spend = VALUES(spend), impressions = VALUES(impressions), reach = VALUES(reach),
				link_clicks = VALUES(link_clicks), updated_by = VALUES(updated_by), updated_by_name = VALUES(updated_by_name)`,
			[{ ...values, updated_by: user.id, updated_by_name: user.name }],
		);
		res.json({ ok: true });
	} catch (err) {
		console.error("[crmCleanox upsertAdPerformance]:", err);
		res.status(500).json({ message: "Gagal menyimpan data iklan" });
	}
};
