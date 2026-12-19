import { safeQuery, safeMyWaschenQuery } from "../../../db/pool.js";

const SORT_COLUMNS = ["id", "code", "name", "label", "group", "created_at"];

/** Setelan Bayar Backdate: satu baris (id = 1), dibaca POS di api/utils/backdatePayment.js. */
async function ensureBackdateTable() {
  await safeMyWaschenQuery(`
    CREATE TABLE IF NOT EXISTS \`mst_payment_backdate\` (
      \`id\` tinyint unsigned NOT NULL,
      \`is_active\` tinyint(1) NOT NULL DEFAULT '0',
      \`updated_by\` varchar(100) DEFAULT NULL,
      \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // Riwayat aktif/nonaktif: siapa & jam berapa
  await safeMyWaschenQuery(`
    CREATE TABLE IF NOT EXISTS \`mst_payment_backdate_log\` (
      \`id\` int unsigned NOT NULL AUTO_INCREMENT,
      \`is_active\` tinyint(1) NOT NULL,
      \`changed_by_id\` varchar(64) DEFAULT NULL,
      \`changed_by\` varchar(100) DEFAULT NULL,
      \`changed_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`),
      KEY \`idx_changed_at\` (\`changed_at\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
  `);
  // Outlet yang boleh backdate (keputusan user 2026-12-16): JSON array id outlet, NULL = semua outlet
  for (const table of ["mst_payment_backdate", "mst_payment_backdate_log"]) {
    const [cols] = await safeMyWaschenQuery(
      `SELECT 1 FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'outlet_ids' LIMIT 1`,
      [table]
    );
    if (!cols.length) {
      await safeMyWaschenQuery(
        `ALTER TABLE \`${table}\` ADD COLUMN \`outlet_ids\` TEXT NULL COMMENT 'JSON array id outlet yang boleh backdate; NULL = semua outlet'`
      );
    }
  }
}

/** "[1,7]" → [1,7]; NULL/kosong/rusak → null (= semua outlet). */
function parseOutletIds(raw) {
  if (raw == null || raw === "") return null;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return null;
    return [...new Set(arr.map(Number).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  } catch {
    return null;
  }
}

/** Admin yang sedang login (session Super App): nama lengkap karyawan, fallback username/email. */
async function sessionActor(req) {
  const s = req.session || {};
  let name = null;
  if (s.employeeId) {
    try {
      const [rows] = await safeQuery(
        "SELECT full_name FROM mst_employee WHERE employee_id = ? LIMIT 1",
        [s.employeeId]
      );
      name = rows[0]?.full_name || null;
    } catch (err) {
      console.error("sessionActor employee lookup error:", err);
    }
  }
  return {
    by: name || s.userName || s.userEmail || null,
    byId: s.employeeId ?? s.userId ?? null,
  };
}

const backdateTableReady = ensureBackdateTable().catch((err) => {
  console.error("ensureBackdateTable mst_payment_backdate error:", err);
});

export const getPaymentSettings = async (req, res) => {
  try {
    await backdateTableReady;
    const [[rows], [logs], [outlets]] = await Promise.all([
      safeMyWaschenQuery("SELECT is_active, outlet_ids, updated_by, updated_at FROM mst_payment_backdate WHERE id = 1 LIMIT 1"),
      safeMyWaschenQuery(
        "SELECT id, is_active, outlet_ids, changed_by, changed_at FROM mst_payment_backdate_log ORDER BY changed_at DESC, id DESC LIMIT 50"
      ),
      safeMyWaschenQuery(
        "SELECT id, name FROM mst_outlet WHERE COALESCE(is_active, 1) = 1 ORDER BY name"
      ),
    ]);
    res.json({
      success: true,
      data: {
        allow_backdate_payment: Number(rows[0]?.is_active) === 1 ? 1 : 0,
        // null = semua outlet; array = hanya outlet ini yang boleh backdate
        outlet_ids: parseOutletIds(rows[0]?.outlet_ids),
        outlets,
        updated_by: rows[0]?.updated_by || null,
        updated_at: rows[0]?.updated_at || null,
        logs: logs.map((l) => ({ ...l, outlet_ids: parseOutletIds(l.outlet_ids) })),
      },
    });
  } catch (err) {
    console.error("getPaymentSettings error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updatePaymentSettings = async (req, res) => {
  try {
    await backdateTableReady;
    const enabled = req.body?.allow_backdate_payment ? 1 : 0;
    const { by, byId } = await sessionActor(req);

    const [cur] = await safeMyWaschenQuery("SELECT is_active, outlet_ids FROM mst_payment_backdate WHERE id = 1 LIMIT 1");
    // outlet_ids tidak dikirim = tetap seperti sekarang; null = semua outlet; array = outlet tertentu
    let outletIds = parseOutletIds(cur[0]?.outlet_ids);
    if (Object.prototype.hasOwnProperty.call(req.body || {}, "outlet_ids")) {
      const v = req.body.outlet_ids;
      outletIds = v == null ? null : parseOutletIds(JSON.stringify(Array.isArray(v) ? v : []));
      if (Array.isArray(outletIds) && !outletIds.length) {
        return res.status(400).json({ success: false, message: "Pilih minimal satu outlet, atau pilih Semua Outlet" });
      }
    }
    const outletJson = outletIds ? JSON.stringify(outletIds) : null;
    const changed = !cur.length
      || Number(cur[0]?.is_active ?? 0) !== enabled
      || JSON.stringify(parseOutletIds(cur[0]?.outlet_ids)) !== JSON.stringify(outletIds);

    await safeMyWaschenQuery(
      `INSERT INTO mst_payment_backdate (id, is_active, outlet_ids, updated_by)
       VALUES (1, ?, ?, ?)
       ON DUPLICATE KEY UPDATE is_active = VALUES(is_active), outlet_ids = VALUES(outlet_ids),
         updated_by = VALUES(updated_by), updated_at = NOW()`,
      [enabled, outletJson, by]
    );
    // Catat hanya bila status / daftar outlet benar-benar berubah (klik ganda tidak menggandakan log)
    if (changed) {
      await safeMyWaschenQuery(
        "INSERT INTO mst_payment_backdate_log (is_active, outlet_ids, changed_by_id, changed_by) VALUES (?, ?, ?, ?)",
        [enabled, outletJson, byId != null ? String(byId) : null, by]
      );
    }
    res.json({
      success: true,
      message: !enabled ? "Bayar backdate dinonaktifkan"
        : outletIds ? `Bayar backdate aktif untuk ${outletIds.length} outlet` : "Bayar backdate diaktifkan untuk semua outlet",
      data: { allow_backdate_payment: enabled, outlet_ids: outletIds },
    });
  } catch (err) {
    console.error("updatePaymentSettings error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getPaymentMethods = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const isActive = req.query.isActive;
    const group = String(req.query.group || "").trim();
    const sortBy = SORT_COLUMNS.includes(req.query.sortBy) ? req.query.sortBy : "id";
    const sortDir = String(req.query.sortDir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";
    const orderCol = sortBy === "group" ? "`group`" : sortBy;

    const where = [];
    const params = [];

    if (search) {
      where.push("(code LIKE ? OR name LIKE ? OR label LIKE ? OR `group` LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like, like);
    }

    if (isActive !== undefined && isActive !== "") {
      where.push("is_active = ?");
      params.push(Number(isActive));
    }

    if (group) {
      where.push("`group` = ?");
      params.push(group);
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows] = await safeMyWaschenQuery(
      `SELECT * FROM mst_payment_method ${whereSql} ORDER BY ${orderCol} ${sortDir}, name ASC`,
      params
    );

    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("getPaymentMethods error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getPaymentMethodById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery("SELECT * FROM mst_payment_method WHERE id = ?", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Metode pembayaran tidak ditemukan" });
    }
    res.json({ success: true, data: rows[0] });
  } catch (err) {
    console.error("getPaymentMethodById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createPaymentMethod = async (req, res) => {
  try {
    const { code, name, label, group, requires_member_balance, is_active } = req.body;

    if (!code?.trim() || !name?.trim() || !label?.trim()) {
      return res.status(400).json({ success: false, message: "Kode, Nama, dan Label wajib diisi" });
    }

    const formattedCode = code.trim().toUpperCase().replace(/\s+/g, "_");

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_payment_method WHERE code = ?", [formattedCode]);
    if (exist.length) {
      return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
    }

    const [result] = await safeMyWaschenQuery(
      `INSERT INTO mst_payment_method (\`group\`, code, name, label, requires_member_balance, is_active)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        group?.trim() || "Tunai",
        formattedCode,
        name.trim(),
        label.trim(),
        requires_member_balance ? 1 : 0,
        is_active !== undefined ? Number(is_active) : 1,
      ]
    );

    res.status(201).json({ success: true, message: "Metode pembayaran berhasil ditambahkan", id: result.insertId });
  } catch (err) {
    console.error("createPaymentMethod error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updatePaymentMethod = async (req, res) => {
  try {
    const { id } = req.params;
    const { code, name, label, group, requires_member_balance, is_active } = req.body;

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_payment_method WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Metode pembayaran tidak ditemukan" });
    }

    if (!name?.trim() || !label?.trim()) {
      return res.status(400).json({ success: false, message: "Nama dan Label wajib diisi" });
    }

    const formattedCode = code?.trim() ? code.trim().toUpperCase().replace(/\s+/g, "_") : null;
    if (formattedCode) {
      const [dup] = await safeMyWaschenQuery(
        "SELECT id FROM mst_payment_method WHERE code = ? AND id != ?",
        [formattedCode, id]
      );
      if (dup.length) {
        return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
      }
    }

    await safeMyWaschenQuery(
      `UPDATE mst_payment_method
       SET code = COALESCE(?, code),
           name = ?,
           label = ?,
           \`group\` = ?,
           requires_member_balance = ?,
           is_active = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        formattedCode,
        name.trim(),
        label.trim(),
        group?.trim() || "Tunai",
        requires_member_balance ? 1 : 0,
        is_active !== undefined ? Number(is_active) : 1,
        id,
      ]
    );

    res.json({ success: true, message: "Metode pembayaran berhasil diperbarui" });
  } catch (err) {
    console.error("updatePaymentMethod error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deletePaymentMethod = async (req, res) => {
  try {
    const { id } = req.params;
    const [exist] = await safeMyWaschenQuery("SELECT id, code FROM mst_payment_method WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Metode pembayaran tidak ditemukan" });
    }

    await safeMyWaschenQuery("DELETE FROM mst_payment_method WHERE id = ?", [id]);
    res.json({ success: true, message: "Metode pembayaran berhasil dihapus" });
  } catch (err) {
    console.error("deletePaymentMethod error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
