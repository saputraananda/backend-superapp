import { safeCleanoxQuery } from "../../db/pool.js";
import { findCleanoxModuleUser } from "./utils/cleanoxModuleAccess.js";

const SETTING_ALLOW_BACKDATE_PAYMENT = "allow_backdate_payment";

async function requireCleanoxUser(req, res) {
	const user = await findCleanoxModuleUser(req.session.userId);
	if (!user) {
		res.status(403).json({ message: "Anda tidak berhak membuka pengaturan Pendapatan Cleanox" });
		return null;
	}
	return { id: req.session.userId, name: user.name };
}

/** Body PUT harus `{ enabled: true|false }`; mengembalikan null bila tidak valid. */
export function parseBackdateSettingBody(body) {
	return typeof body?.enabled === "boolean" ? { enabled: body.enabled } : null;
}

export async function getBackdatePaymentSetting(req, res) {
	try {
		if (!(await requireCleanoxUser(req, res))) return;
		const [rows] = await safeCleanoxQuery(
			`SELECT setting_value, updated_by_name, DATE_FORMAT(updated_at, '%Y-%m-%d %H:%i:%s') AS updated_at
			 FROM mst_pos_settings WHERE setting_key = ? LIMIT 1`,
			[SETTING_ALLOW_BACKDATE_PAYMENT],
		);
		const row = rows?.[0];
		res.json({
			enabled: row?.setting_value === "1",
			updated_by_name: row?.updated_by_name || null,
			updated_at: row?.updated_at || null,
		});
	} catch (err) {
		// Tabel belum dimigrasi = saklar mati, sama seperti aturan di server POS.
		if (err.code === "ER_NO_SUCH_TABLE") return res.json({ enabled: false, updated_by_name: null, updated_at: null });
		console.error("[posSettingsCleanox getBackdatePaymentSetting]:", err);
		res.status(500).json({ message: "Gagal memuat pengaturan" });
	}
}

export async function updateBackdatePaymentSetting(req, res) {
	try {
		const user = await requireCleanoxUser(req, res);
		if (!user) return;
		const parsed = parseBackdateSettingBody(req.body);
		if (!parsed) return res.status(400).json({ message: "Nilai enabled harus true atau false" });
		await safeCleanoxQuery(
			`INSERT INTO mst_pos_settings (setting_key, setting_value, updated_by, updated_by_name, updated_at)
			 VALUES (?, ?, ?, ?, NOW())
			 ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by),
			   updated_by_name = VALUES(updated_by_name), updated_at = VALUES(updated_at)`,
			[SETTING_ALLOW_BACKDATE_PAYMENT, parsed.enabled ? "1" : "0", user.id, user.name],
		);
		res.json({ enabled: parsed.enabled });
	} catch (err) {
		console.error("[posSettingsCleanox updateBackdatePaymentSetting]:", err);
		res.status(500).json({ message: "Gagal menyimpan pengaturan" });
	}
}
