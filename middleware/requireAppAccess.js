import { safeQuery } from "../db/pool.js";

/**
 * Membatasi rute ke role yang terdaftar untuk sebuah aplikasi di mst_apps.authorization
 * (aturan yang sama dengan getApps dan <ProtectedRoute> di frontend).
 */
export function requireAppAccess(appHref) {
	return async (req, res, next) => {
		const userId = req.session?.userId;
		if (!userId) return res.status(401).json({ message: "Not authenticated" });

		try {
			const [userRows] = await safeQuery("SELECT role FROM users WHERE id = ? LIMIT 1", [userId]);
			if (!userRows || userRows.length === 0) {
				return res.status(401).json({ message: "User not found" });
			}
			const role = String(userRows[0].role || "").trim();

			const [apps] = await safeQuery(
				"SELECT authorization FROM mst_apps WHERE href = ? AND is_active = 1",
				[appHref]
			);
			const allowed = (apps || []).some((app) =>
				String(app.authorization || "")
					.split(",")
					.map((r) => r.trim())
					.includes(role)
			);
			if (!allowed) {
				return res.status(403).json({ message: "Anda tidak memiliki akses ke fitur ini" });
			}
			return next();
		} catch (err) {
			console.error("[requireAppAccess] Error:", err);
			return res.status(500).json({ message: "Gagal memeriksa otorisasi" });
		}
	};
}
