import { safeQuery } from "../../../db/pool.js";

const CLEANOX_MODULE_PATH = "/cleanox-management-system";

// User harus punya role yang boleh membuka modul Cleanox; dicek di server, bukan hanya di tampilan.
export async function findCleanoxModuleUser(userId) {
	const [users] = await safeQuery("SELECT role, name FROM users WHERE id = ?", [userId]);
	const user = users?.[0];
	if (!user) return null;

	const [apps] = await safeQuery("SELECT authorization FROM mst_apps WHERE href = ? AND is_active = 1", [
		CLEANOX_MODULE_PATH,
	]);
	const allowedRoles = String(apps?.[0]?.authorization || "").split(",").map((role) => role.trim());
	return allowedRoles.includes(user.role) ? user : null;
}
