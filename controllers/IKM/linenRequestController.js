import { ikmPool, safeIKMQuery } from "../../db/pool.js";
import { notifyLinenMonitoring } from "../../utils/notifyLinenMonitoring.js";

// Request Master Linen dari RS (dibuat di Linen Monitoring System, menu Master Linen).
// Di sini admin menyetujui (boleh menyesuaikan data dulu) atau menolak.
// Skema sama dengan api/utils/linenRequestSchema.js di Linen Monitoring System.
const DDL = `
  CREATE TABLE IF NOT EXISTS tr_hospital_linen_request (
    id bigint unsigned NOT NULL AUTO_INCREMENT,
    hospital_id bigint unsigned NOT NULL,
    hospital_linen_id bigint unsigned NULL COMMENT 'NULL untuk ADD sampai disetujui',
    request_type enum('ADD','EDIT','DEACTIVATE','ACTIVATE') NOT NULL,
    ownership_type enum('MILIK_RS','SEWA') NOT NULL,
    linen_id bigint unsigned NULL COMMENT 'master linen bila RS memilih dari daftar',
    linen_name varchar(150) NOT NULL,
    unit_id int unsigned NULL,
    is_commercial tinyint(1) NOT NULL DEFAULT 0,
    grammage decimal(12,4) NULL COMMENT 'gramasi (g) yang diminta RS',
    rooms_json json NULL COMMENT '[{room_id, room_name, qty}] stok yang diminta',
    before_json json NULL COMMENT 'data linen sebelum perubahan',
    approved_json json NULL COMMENT 'data yang benar-benar diterapkan admin',
    notes varchar(500) NULL,
    status enum('PENDING','APPROVED','REJECTED','CANCELLED') NOT NULL DEFAULT 'PENDING',
    reject_reason varchar(500) NULL,
    requested_by_id varchar(64) NULL,
    requested_by_name varchar(150) NOT NULL,
    created_at datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
    processed_by_id varchar(64) NULL,
    processed_by_name varchar(150) NULL,
    processed_at datetime NULL,
    PRIMARY KEY (id),
    KEY idx_hlr_hospital_status (hospital_id, status),
    KEY idx_hlr_linen (hospital_linen_id)
  )`;

const schemaReady = (async () => {
  try {
    await safeIKMQuery(DDL);
    const [cols] = await safeIKMQuery("SHOW COLUMNS FROM tr_hospital_linen_request LIKE 'grammage'");
    if (!cols.length) {
      await safeIKMQuery("ALTER TABLE tr_hospital_linen_request ADD COLUMN grammage decimal(12,4) NULL COMMENT 'gramasi (g) yang diminta RS' AFTER is_commercial")
        .catch((e) => { if (e.code !== "ER_DUP_FIELDNAME") throw e; });
    }
  } catch (e) {
    console.error("linenRequest schema:", e.message);
  }
})();

const NAME_SQL = `COALESCE(NULLIF(TRIM(hl.hospital_linen_name), ''),
  CONCAT_WS(' ', l.linen_name, sz.size_name, cl.color_name, mt.material_name))`;
const MASTER_JOIN = `
  LEFT JOIN mst_linen l ON l.id = hl.linen_id
  LEFT JOIN mst_size sz ON sz.id = l.size_id
  LEFT JOIN mst_color cl ON cl.id = l.color_id
  LEFT JOIN mst_material mt ON mt.id = l.material_id`;
const STATUSES = ["PENDING", "APPROVED", "REJECTED", "CANCELLED"];
const PAGE_LIMIT = 20;

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
const fail = (res, e, label) => {
  if (e.status) return res.status(e.status).json({ message: e.message });
  console.error(label, e);
  return res.status(500).json({ message: "Terjadi kesalahan pada server" });
};
const cleanName = (v) => String(v || "").trim().replace(/\s+/g, " ");
const money = (v, label) => {
  if (v === undefined || v === null || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) throw bad(`${label} tidak valid`);
  return n;
};
const parseJson = (v) => (typeof v === "string" ? JSON.parse(v) : v);

// GET /ikm/linen-requests/pending-counts → { [hospital_id]: jumlah }
export const getPendingCounts = async (req, res) => {
  try {
    await schemaReady;
    const [rows] = await safeIKMQuery(
      "SELECT hospital_id, COUNT(*) AS n FROM tr_hospital_linen_request WHERE status = 'PENDING' GROUP BY hospital_id"
    );
    res.json({ data: Object.fromEntries(rows.map((r) => [r.hospital_id, Number(r.n)])) });
  } catch (e) { fail(res, e, "getPendingCounts:"); }
};

// GET /ikm/linen-requests/:hospitalId?status=&page=
export const listRequests = async (req, res) => {
  try {
    await schemaReady;
    const where = ["r.hospital_id = ?"];
    const params = [Number(req.params.hospitalId)];
    if (STATUSES.includes(req.query.status)) { where.push("r.status = ?"); params.push(req.query.status); }
    const w = where.join(" AND ");
    const [[{ total }]] = await safeIKMQuery(`SELECT COUNT(*) AS total FROM tr_hospital_linen_request r WHERE ${w}`, params);
    const totalPages = Math.max(1, Math.ceil(Number(total) / PAGE_LIMIT));
    const page = Math.min(Math.max(1, parseInt(req.query.page, 10) || 1), totalPages);
    const [rows] = await safeIKMQuery(
      `SELECT r.*, u.name AS unit_name
         FROM tr_hospital_linen_request r LEFT JOIN mst_unit u ON u.id = r.unit_id
        WHERE ${w} ORDER BY (r.status = 'PENDING') DESC, r.id DESC LIMIT ? OFFSET ?`,
      [...params, PAGE_LIMIT, (page - 1) * PAGE_LIMIT]
    );
    const [[{ pending }]] = await safeIKMQuery(
      "SELECT COUNT(*) AS pending FROM tr_hospital_linen_request WHERE hospital_id = ? AND status = 'PENDING'", [params[0]]
    );
    res.json({ data: rows, pending: Number(pending), pagination: { page, total: Number(total), totalPages } });
  } catch (e) { fail(res, e, "listRequests:"); }
};

// Master linen: pakai yang dipilih admin; kalau tidak ada, pakai master bernama persis sama atau buat baru.
const resolveMaster = async (conn, linenId, name) => {
  if (Number(linenId)) {
    const [m] = await conn.query("SELECT id FROM mst_linen WHERE id = ?", [Number(linenId)]);
    if (!m.length) throw bad("Master linen yang dipilih tidak ditemukan");
    return m[0].id;
  }
  const [same] = await conn.query(
    `SELECT id FROM mst_linen WHERE LOWER(TRIM(linen_name)) = LOWER(?)
        AND size_id IS NULL AND color_id IS NULL AND material_id IS NULL ORDER BY id LIMIT 1`, [name]
  );
  if (same.length) return same[0].id;
  const [[last]] = await conn.query(
    "SELECT COALESCE(MAX(CAST(SUBSTRING(linen_code, 4) AS UNSIGNED)), 0) AS n FROM mst_linen WHERE linen_code REGEXP '^LIN[0-9]+$' FOR UPDATE"
  );
  const [r] = await conn.query(
    "INSERT INTO mst_linen (linen_code, linen_name, default_qty) VALUES (?, ?, 0)",
    [`LIN${String(Number(last.n) + 1).padStart(4, "0")}`, name]
  );
  return r.insertId;
};

const lockPending = async (conn, req) => {
  const [rows] = await conn.query(
    "SELECT * FROM tr_hospital_linen_request WHERE id = ? AND hospital_id = ? FOR UPDATE",
    [Number(req.params.id), Number(req.params.hospitalId)]
  );
  if (!rows.length) throw bad("Request tidak ditemukan", 404);
  if (rows[0].status !== "PENDING") throw bad("Request ini sudah diproses atau dibatalkan RS", 409);
  return rows[0];
};

// POST /ikm/linen-requests/:hospitalId/:id/approve
export const approveRequest = async (req, res) => {
  const b = req.body || {};
  const actor = String(req.session?.userName || "SuperApp").slice(0, 150);
  let conn;
  try {
    await schemaReady;
    conn = await ikmPool.getConnection();
    await conn.beginTransaction();
    const r = await lockPending(conn, req);
    const sewa = r.ownership_type === "SEWA";
    const isForm = ["ADD", "EDIT"].includes(r.request_type);

    const name = isForm ? cleanName(b.linen_name ?? r.linen_name) : r.linen_name;
    if (!name) throw bad("Nama linen wajib diisi");
    if (name.length > 150) throw bad("Nama linen maksimal 150 karakter");
    const [u] = await conn.query("SELECT id, code FROM mst_unit WHERE id = ? AND is_active = 1", [Number(b.unit_id ?? r.unit_id) || 0]);
    if (isForm && !u.length) throw bad("Satuan tidak valid");
    const unit = { id: u[0]?.id, code: u[0]?.code || "PCS" };
    const commercial = sewa ? 0 : (b.is_commercial ?? Number(r.is_commercial)) ? 1 : 0;

    let linenRowId = r.hospital_linen_id;
    let applied;

    if (r.request_type === "ADD") {
      const priceType = ["PCS", "KG", "M2"].includes(b.washing_price_type) ? b.washing_price_type : "PCS";
      const grammage = money(b.grammage ?? r.grammage, "Gramasi") || null;
      const washing = money(b.washing_price, "Harga cuci");
      const rental = sewa ? money(b.rental_price, "Harga sewa") : 0;
      // Linen sewa yang sudah terdaftar tidak dibuat dobel; jumlahnya tetap menunggu BAST
      const [exist] = await conn.query(
        `SELECT hl.id, hl.is_active FROM mst_hospital_linen hl ${MASTER_JOIN}
          WHERE hl.hospital_id = ? AND hl.ownership_type = ? AND LOWER(${NAME_SQL}) = LOWER(?) ORDER BY hl.is_active DESC LIMIT 1`,
        [r.hospital_id, r.ownership_type, name]
      );
      if (exist.length && !sewa) throw bad("Linen Milik RS dengan nama ini sudah ada. Ubah namanya atau tolak request.", 409);
      if (exist.length && !exist[0].is_active) throw bad("Linen sewa ini sudah ada tetapi nonaktif. Aktifkan dulu di Master Data Linen.", 409);

      if (exist.length) {
        linenRowId = exist[0].id;
        applied = { linen_name: name, existing: true };
      } else {
        const masterId = await resolveMaster(conn, b.linen_id, name);
        const rooms = sewa ? [] : (parseJson(r.rooms_json) || []);
        const total = rooms.reduce((s, x) => s + Number(x.qty || 0), 0);
        const [ins] = await conn.query("INSERT INTO mst_hospital_linen SET ?", [{
          hospital_id: r.hospital_id, linen_id: masterId, hospital_linen_name: name, ownership_type: r.ownership_type,
          unit_id: unit.id, unit: unit.code, grammage, washing_price_type: priceType, washing_price: washing, rental_price: rental,
          par_stock: 0, min_stock: 0, stock_in_ikm: 0, stock_in_rs: total, current_stock: total, is_active: 1, is_commercial: commercial,
        }]);
        linenRowId = ins.insertId;
        for (const x of rooms) {
          await conn.query("INSERT INTO mst_hospital_linen_rooms (hospital_linen_id, room_id, stock_in_rs) VALUES (?, ?, ?)", [linenRowId, x.room_id, x.qty]);
          await conn.query(
            "INSERT INTO tr_unit_activity_log (hospital_linen_id, room_id, nurse_name, action_type, old_value, new_value) VALUES (?, ?, ?, 'SUPERAPP_STOK_RUANGAN', 0, ?)",
            [linenRowId, x.room_id, actor, x.qty]
          );
        }
        applied = {
          linen_name: name, linen_id: masterId, unit_id: unit.id, is_commercial: commercial, grammage,
          washing_price_type: priceType, washing_price: washing, rental_price: rental, rooms,
        };
      }
    } else {
      const [cur] = await conn.query(
        "SELECT id, is_active FROM mst_hospital_linen WHERE id = ? AND hospital_id = ? FOR UPDATE", [r.hospital_linen_id, r.hospital_id]
      );
      if (!cur.length) throw bad("Linen ini sudah tidak ada di master. Silakan tolak request.", 409);
      if (r.request_type === "EDIT") {
        // Gramasi hanya ditulis bila memang berubah, supaya request ganti nama tidak menimpa gramasi terbaru
        const before = parseJson(r.before_json) || {};
        const grammage = money(b.grammage ?? r.grammage, "Gramasi");
        const gram = grammage > 0 && grammage !== Number(before.grammage) ? { grammage } : {};
        // Linen sewa: hanya nama dan gramasi
        const set = sewa
          ? { hospital_linen_name: name, ...gram }
          : { hospital_linen_name: name, ...gram, unit_id: unit.id, unit: unit.code, is_commercial: commercial };
        await conn.query("UPDATE mst_hospital_linen SET ?, updated_at = NOW() WHERE id = ?", [set, r.hospital_linen_id]);
        applied = { linen_name: name, ...gram, ...(sewa ? {} : { unit_id: unit.id, is_commercial: commercial }) };
      } else {
        const active = r.request_type === "ACTIVATE" ? 1 : 0;
        await conn.query("UPDATE mst_hospital_linen SET is_active = ?, updated_at = NOW() WHERE id = ?", [active, r.hospital_linen_id]);
        applied = { is_active: active };
      }
    }

    await conn.query(
      `UPDATE tr_hospital_linen_request SET status = 'APPROVED', hospital_linen_id = ?, approved_json = ?,
              processed_by_id = ?, processed_by_name = ?, processed_at = NOW() WHERE id = ?`,
      [linenRowId, JSON.stringify(applied), String(req.session?.userId || ""), actor, r.id]
    );
    await conn.commit();
    res.json({
      message: applied.existing
        ? "Disetujui. Linen sewa ini sudah ada di master, tambah stoknya lewat BAST."
        : r.request_type === "ADD" && sewa ? "Disetujui. Lanjutkan pengiriman stoknya lewat BAST." : "Request disetujui",
      hospital_linen_id: linenRowId,
    });
    notifyLinenMonitoring(r.hospital_id, "LINEN_REQUEST", "Request linen disetujui");
  } catch (e) {
    if (conn) await conn.rollback().catch(() => {});
    fail(res, e, "approveRequest:");
  } finally {
    conn?.release();
  }
};

// POST /ikm/linen-requests/:hospitalId/:id/reject
export const rejectRequest = async (req, res) => {
  try {
    const reason = String(req.body?.reason || "").trim().slice(0, 500);
    if (!reason) throw bad("Alasan penolakan wajib diisi");
    const [r] = await safeIKMQuery(
      `UPDATE tr_hospital_linen_request SET status = 'REJECTED', reject_reason = ?, processed_by_id = ?, processed_by_name = ?, processed_at = NOW()
        WHERE id = ? AND hospital_id = ? AND status = 'PENDING'`,
      [reason, String(req.session?.userId || ""), String(req.session?.userName || "SuperApp").slice(0, 150), Number(req.params.id), Number(req.params.hospitalId)]
    );
    if (!r.affectedRows) throw bad("Request tidak ditemukan atau sudah diproses", 409);
    res.json({ message: "Request ditolak" });
    notifyLinenMonitoring(req.params.hospitalId, "LINEN_REQUEST", "Request linen ditolak");
  } catch (e) { fail(res, e, "rejectRequest:"); }
};
