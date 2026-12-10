import { safeMyWaschenQuery } from "../../../db/pool.js";

/**
 * Saklar BOM otomatis My Waschen — sama dengan POS (my-waschen-new api/utils/inventoryStock.js).
 * Disimpan di mst_pos_setting key 'bom_auto_usage' ('1' = nyala); baris tidak ada = MATI.
 * Diatur dari halaman Manajemen Inventory (tombol BOM). Sejak 2026-12-08 mati (angka BOM belum sesuai):
 * - kolom Seharusnya/Selisih Inventory disembunyikan,
 * - log "Pemakaian BOM" (movement Usage + reference_type 'transaction') disembunyikan dari riwayat.
 * Data log tidak dihapus.
 */
export const BOM_SETTING_KEY = "bom_auto_usage";

export async function getBomSetting() {
  const [rows] = await safeMyWaschenQuery(
    "SELECT setting_value, updated_by, updated_at FROM mst_pos_setting WHERE setting_key = ? LIMIT 1",
    [BOM_SETTING_KEY]
  );
  const r = rows[0];
  return {
    enabled: String(r?.setting_value ?? "0") === "1",
    updated_by: r?.updated_by || null,
    updated_at: r?.updated_at || null,
  };
}

export async function isBomAutoEnabled() {
  try {
    return (await getBomSetting()).enabled;
  } catch (err) {
    console.warn("isBomAutoEnabled:", err.message);
    return false;
  }
}

/** Kondisi SQL (diawali " AND ") untuk menyembunyikan log BOM; kosong bila saklar nyala. */
export const hideBomLogSql = (enabled, alias = "l") =>
  enabled ? "" : ` AND NOT (${alias}.movement_type = 'Usage' AND ${alias}.reference_type = 'transaction')`;

/** Sama, tanpa alias tabel (untuk subquery langsung ke tr_inventory_log). */
export const hideBomLogSqlNoAlias = (enabled) =>
  enabled ? "" : " AND NOT (movement_type = 'Usage' AND reference_type = 'transaction')";

/** GET /waschen/inventory/bom-setting */
export const getBomSettingHandler = async (req, res) => {
  try {
    res.json({ success: true, data: await getBomSetting() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};

/** PUT /waschen/inventory/bom-setting  body: { enabled: boolean } */
export const updateBomSettingHandler = async (req, res) => {
  try {
    const enabled = req.body?.enabled === true || req.body?.enabled === 1 || req.body?.enabled === "1";
    const by = String(req.session?.userName || req.session?.userEmail || "SuperApp").slice(0, 100);
    await safeMyWaschenQuery(
      `INSERT INTO mst_pos_setting (setting_key, setting_value, updated_by, updated_at)
       VALUES (?, ?, ?, NOW())
       ON DUPLICATE KEY UPDATE setting_value = VALUES(setting_value), updated_by = VALUES(updated_by), updated_at = NOW()`,
      [BOM_SETTING_KEY, enabled ? "1" : "0", by]
    );
    res.json({ success: true, message: enabled ? "BOM otomatis dinyalakan" : "BOM otomatis dimatikan", data: await getBomSetting() });
  } catch (err) {
    res.status(500).json({ success: false, message: err.message });
  }
};
