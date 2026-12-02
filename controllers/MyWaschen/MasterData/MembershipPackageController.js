import { safeMyWaschenQuery } from "../../../db/pool.js";

const SORT_COLUMNS = ["id", "code", "name", "tier", "top_up_amount", "validity_days", "created_at"];
const TIERS = ["KOL", "Gold", "Platinum", "Diamond"];

/**
 * Outlet paket (bisa banyak, tabel mst_membership_package_outlet): kosong = paket umum (semua outlet);
 * isi = hanya di outlet-outlet itu (paket khusus outlet tanpa bonus saldo).
 * Body: outlet_ids: number[] (lama: outlet_id tunggal tetap diterima).
 * Kolom lama outlet_id diisi outlet pertama (kompatibilitas pembaca lama).
 */
async function parseOutletIds(body) {
  let list = Array.isArray(body.outlet_ids) ? body.outlet_ids : (body.outlet_id === "" || body.outlet_id == null ? [] : [body.outlet_id]);
  list = [...new Set(list.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  if (!list.length) return { outletIds: [], outletId: null };
  const [rows] = await safeMyWaschenQuery(`SELECT id FROM mst_outlet WHERE id IN (${list.map(() => "?").join(",")})`, list);
  if (rows.length !== list.length) return { error: "Outlet tidak ditemukan" };
  return { outletIds: list, outletId: list[0] };
}

async function savePackageOutlets(packageId, outletIds) {
  await safeMyWaschenQuery("DELETE FROM mst_membership_package_outlet WHERE package_id = ?", [packageId]);
  if (outletIds.length) {
    await safeMyWaschenQuery(
      `INSERT INTO mst_membership_package_outlet (package_id, outlet_id) VALUES ${outletIds.map(() => "(?, ?)").join(", ")}`,
      outletIds.flatMap((o) => [packageId, o])
    );
  }
}

/** Tambahkan outlet_ids & outlet_names (dari tabel penghubung; fallback kolom lama). */
async function attachOutlets(rows) {
  const ids = rows.map((r) => r.id);
  const map = new Map();
  if (ids.length) {
    const [links] = await safeMyWaschenQuery(
      `SELECT po.package_id, po.outlet_id, o.name FROM mst_membership_package_outlet po
       LEFT JOIN mst_outlet o ON o.id = po.outlet_id
       WHERE po.package_id IN (${ids.map(() => "?").join(",")}) ORDER BY o.name`,
      ids
    );
    for (const l of links) {
      if (!map.has(l.package_id)) map.set(l.package_id, []);
      map.get(l.package_id).push({ id: Number(l.outlet_id), name: l.name });
    }
  }
  return rows.map((r) => {
    const list = map.get(r.id) || (r.outlet_id != null ? [{ id: Number(r.outlet_id), name: r.outlet_name }] : []);
    return { ...r, outlet_ids: list.map((x) => x.id), outlet_names: list.map((x) => x.name).filter(Boolean) };
  });
}

export const getMembershipPackages = async (req, res) => {
  try {
    const search = String(req.query.search || "").trim();
    const tier = req.query.tier;
    const isActive = req.query.isActive;
    const sortBy = SORT_COLUMNS.includes(req.query.sortBy) ? req.query.sortBy : "top_up_amount";
    const sortDir = String(req.query.sortDir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";

    const where = [];
    const params = [];

    if (search) {
      where.push("(p.code LIKE ? OR p.name LIKE ? OR p.description LIKE ?)");
      const like = `%${search}%`;
      params.push(like, like, like);
    }

    if (tier && TIERS.includes(tier)) {
      where.push("p.tier = ?");
      params.push(tier);
    }

    if (isActive !== undefined && isActive !== "") {
      where.push("p.is_active = ?");
      params.push(Number(isActive));
    }

    // outletId: "all" = hanya paket umum; angka = paket umum + paket yang berlaku di outlet tsb
    const outletFilter = String(req.query.outletId || "").trim();
    const NO_OUTLET = "NOT EXISTS (SELECT 1 FROM mst_membership_package_outlet po WHERE po.package_id = p.id)";
    if (outletFilter === "all") where.push(NO_OUTLET);
    else if (outletFilter) {
      where.push(`(${NO_OUTLET} OR EXISTS (SELECT 1 FROM mst_membership_package_outlet po2 WHERE po2.package_id = p.id AND po2.outlet_id = ?))`);
      params.push(Number(outletFilter));
    }

    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";

    const [rows] = await safeMyWaschenQuery(
      `SELECT p.*, o.name AS outlet_name
       FROM mst_membership_package p
       LEFT JOIN mst_outlet o ON o.id = p.outlet_id
       ${whereSql}
       ORDER BY p.${sortBy} ${sortDir}, p.name ASC`,
      params
    );

    res.json({ success: true, data: await attachOutlets(rows) });
  } catch (err) {
    console.error("getMembershipPackages error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const getMembershipPackageById = async (req, res) => {
  try {
    const { id } = req.params;
    const [rows] = await safeMyWaschenQuery("SELECT * FROM mst_membership_package WHERE id = ?", [id]);
    if (!rows.length) {
      return res.status(404).json({ success: false, message: "Paket membership tidak ditemukan" });
    }
    res.json({ success: true, data: (await attachOutlets(rows))[0] });
  } catch (err) {
    console.error("getMembershipPackageById error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const createMembershipPackage = async (req, res) => {
  try {
    const { code, name, tier, top_up_amount, validity_days, description, is_active } = req.body;
    const outlet = await parseOutletIds(req.body);
    if (outlet.error) return res.status(400).json({ success: false, message: outlet.error });
    // Deposit (Kompensasi/Partnership): saldo saja — nominal diisi saat pengajuan, tanpa tier & masa berlaku
    const kind = req.body.package_kind === "Deposit" ? "Deposit" : "Membership";

    if (!code?.trim() || !name?.trim() || (kind === "Membership" && !top_up_amount)) {
      return res.status(400).json({ success: false, message: "Kode, Nama Paket, dan Nominal Top Up wajib diisi" });
    }

    const formattedCode = code.trim().toUpperCase().replace(/\s+/g, "_");
    const packageTier = kind === "Deposit" ? null : (TIERS.includes(tier) ? tier : "Gold");

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_membership_package WHERE code = ?", [formattedCode]);
    if (exist.length) {
      return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
    }

    const [result] = await safeMyWaschenQuery(
      `INSERT INTO mst_membership_package (code, name, tier, package_kind, is_paid_deposit, outlet_id, top_up_amount, validity_days, description, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        formattedCode,
        name.trim(),
        packageTier,
        kind,
        kind === "Deposit" && Number(req.body.is_paid_deposit) === 1 ? 1 : 0,
        outlet.outletId,
        kind === "Deposit" ? 0 : Number(top_up_amount) || 0,
        kind === "Deposit" ? 0 : Number(validity_days) || 180,
        description?.trim() || null,
        is_active !== undefined ? Number(is_active) : 1,
      ]
    );

    await savePackageOutlets(result.insertId, outlet.outletIds);
    res.status(201).json({ success: true, message: "Paket membership berhasil ditambahkan", id: result.insertId });
  } catch (err) {
    console.error("createMembershipPackage error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const updateMembershipPackage = async (req, res) => {
  try {
    const { id } = req.params;
    const { code, name, tier, top_up_amount, validity_days, description, is_active } = req.body;
    const outlet = await parseOutletIds(req.body);
    if (outlet.error) return res.status(400).json({ success: false, message: outlet.error });

    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_membership_package WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Paket membership tidak ditemukan" });
    }

    if (!name?.trim()) {
      return res.status(400).json({ success: false, message: "Nama Paket wajib diisi" });
    }

    const formattedCode = code?.trim() ? code.trim().toUpperCase().replace(/\s+/g, "_") : null;
    if (formattedCode) {
      const [dup] = await safeMyWaschenQuery(
        "SELECT id FROM mst_membership_package WHERE code = ? AND id != ?",
        [formattedCode, id]
      );
      if (dup.length) {
        return res.status(400).json({ success: false, message: `Kode "${formattedCode}" sudah digunakan` });
      }
    }

    const kind = req.body.package_kind === "Deposit" ? "Deposit" : "Membership";
    const packageTier = kind === "Deposit" ? null : (TIERS.includes(tier) ? tier : "Gold");

    await safeMyWaschenQuery(
      `UPDATE mst_membership_package
       SET code = COALESCE(?, code),
           name = ?,
           -- Deposit: tier lama dipertahankan (mis. KOL) supaya member lama yang masih aktif tetap tampil tier-nya
           tier = COALESCE(?, tier),
           package_kind = ?,
           is_paid_deposit = ?,
           outlet_id = ?,
           top_up_amount = ?,
           validity_days = ?,
           description = ?,
           is_active = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [
        formattedCode,
        name.trim(),
        packageTier,
        kind,
        kind === "Deposit" && Number(req.body.is_paid_deposit) === 1 ? 1 : 0,
        outlet.outletId,
        kind === "Deposit" ? 0 : Number(top_up_amount) || 0,
        kind === "Deposit" ? 0 : Number(validity_days) || 180,
        description?.trim() || null,
        is_active !== undefined ? Number(is_active) : 1,
        id,
      ]
    );

    await savePackageOutlets(Number(id), outlet.outletIds);
    res.json({ success: true, message: "Paket membership berhasil diperbarui" });
  } catch (err) {
    console.error("updateMembershipPackage error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};

export const deleteMembershipPackage = async (req, res) => {
  try {
    const { id } = req.params;
    const [exist] = await safeMyWaschenQuery("SELECT id FROM mst_membership_package WHERE id = ?", [id]);
    if (!exist.length) {
      return res.status(404).json({ success: false, message: "Paket membership tidak ditemukan" });
    }

    const [used] = await safeMyWaschenQuery("SELECT id FROM tr_membership WHERE package_id = ? LIMIT 1", [id]);
    if (used.length) {
      return res.status(400).json({ success: false, message: "Paket tidak dapat dihapus karena sudah digunakan membership pelanggan" });
    }

    await safeMyWaschenQuery("DELETE FROM mst_membership_package_outlet WHERE package_id = ?", [id]);
    await safeMyWaschenQuery("DELETE FROM mst_membership_package WHERE id = ?", [id]);
    res.json({ success: true, message: "Paket membership berhasil dihapus" });
  } catch (err) {
    console.error("deleteMembershipPackage error:", err);
    res.status(500).json({ success: false, message: err.message });
  }
};
