// ════════════════════════════════════════════════════════════════════════════
// MASTER KLASIFIKASI PEMBELIAN (mst_purchase_classification)
// CRUD — khusus Tim Finance.
// ════════════════════════════════════════════════════════════════════════════

import { pool } from "../../db/pool.js";
import { whSchemaReady, COMPANY } from "../Warehouse/utils/whSchema.js";
import { getWaschenItems, getItemMap, SUPPORTED_ITEM_COMPANIES } from "../Warehouse/utils/whItems.js";

const safeQuery = async (sql, params = []) => {
    const [rows] = await pool.query(sql, params);
    return rows;
};

const getEmployeeId = (req) =>
    req.session?.employeeId ?? req.session?.employee_id ?? null;

const sanitize = (str) => {
    if (str == null) return null;
    return String(str)
        .replace(/<\s*script[^>]*>[\s\S]*?<\s*\/\s*script\s*>/gi, "")
        .replace(/<[^>]*>/g, "")
        .trim();
};

const titleCase = (str) => {
    if (str == null) return null;
    return String(str).toLowerCase().replace(/(?:^|\s+)\S/g, (c) => c.toUpperCase()).trim();
};

const isFinance = (positionName) => {
    if (!positionName) return false;
    const pos = String(positionName).toLowerCase();
    return pos.includes("finance") || pos.includes("accounting") || pos.includes("accountiing");
};

// Guard: semua endpoint di file ini hanya untuk Finance.
const requireFinance = async (req, res) => {
    const employeeId = getEmployeeId(req);
    if (!employeeId) {
        res.status(401).json({ message: "Unauthorized" });
        return null;
    }
    const rows = await safeQuery(
        `SELECT e.employee_id, e.full_name, p.position_name
         FROM mst_employee e
         LEFT JOIN mst_position p ON p.position_id = e.position_id
         WHERE e.employee_id = ? AND e.is_deleted = 0 LIMIT 1`,
        [employeeId]
    );
    const me = rows[0];
    if (!me || !isFinance(me.position_name)) {
        res.status(403).json({ message: "Akses ditolak: hanya Tim Finance" });
        return null;
    }
    return me;
};

const validName = (raw) => {
    const name = titleCase(sanitize(raw));
    if (!name || name.length < 2 || name.length > 100) return null;
    return name;
};

// ── LIST ────────────────────────────────────────────────────────────────────
export const listClassifications = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;
        await whSchemaReady;

        const search = req.query.search?.trim() || "";
        const params = [];
        let where = "1 = 1";
        if (search) {
            where += " AND c.classification_name LIKE ?";
            params.push(`%${search}%`);
        }

        const data = await safeQuery(
            `SELECT c.id, c.classification_name, c.is_active,
                    (SELECT COUNT(*) FROM tr_purchase_request_classification prc
                     WHERE prc.classification_id = c.id) AS usage_count,
                    (SELECT COUNT(*) FROM mst_purchase_classification_item ci
                     WHERE ci.classification_id = c.id AND ci.is_active = 1) AS item_count
             FROM mst_purchase_classification c
             WHERE ${where}
             ORDER BY c.is_active DESC, c.classification_name`,
            params
        );
        res.json({ data });
    } catch (err) {
        console.error("[listClassifications]", err);
        res.status(500).json({ message: "Gagal memuat klasifikasi" });
    }
};

// ── CREATE ──────────────────────────────────────────────────────────────────
export const createClassificationMaster = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;

        const name = validName(req.body.classification_name);
        if (!name) return res.status(400).json({ message: "Nama klasifikasi tidak valid (2–100 karakter)" });

        const exist = await safeQuery(
            `SELECT id, is_active FROM mst_purchase_classification
             WHERE LOWER(TRIM(classification_name)) = LOWER(?) LIMIT 1`,
            [name]
        );
        if (exist.length) {
            if (Number(exist[0].is_active)) {
                return res.status(409).json({ message: "Klasifikasi dengan nama tersebut sudah ada" });
            }
            // nama sama tapi nonaktif → aktifkan kembali
            await safeQuery(`UPDATE mst_purchase_classification SET is_active = 1 WHERE id = ?`, [exist[0].id]);
            return res.json({ data: { id: exist[0].id, classification_name: name }, message: "Klasifikasi diaktifkan kembali" });
        }

        const ins = await safeQuery(
            `INSERT INTO mst_purchase_classification (classification_name, is_active) VALUES (?, 1)`,
            [name]
        );
        res.status(201).json({ data: { id: ins.insertId, classification_name: name }, message: "Klasifikasi ditambahkan" });
    } catch (err) {
        console.error("[createClassificationMaster]", err);
        res.status(500).json({ message: "Gagal menambah klasifikasi" });
    }
};

// ── UPDATE (nama & status aktif) ────────────────────────────────────────────
export const updateClassificationMaster = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;

        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "ID tidak valid" });

        const rows = await safeQuery(`SELECT id FROM mst_purchase_classification WHERE id = ? LIMIT 1`, [id]);
        if (!rows.length) return res.status(404).json({ message: "Klasifikasi tidak ditemukan" });

        const name = validName(req.body.classification_name);
        if (!name) return res.status(400).json({ message: "Nama klasifikasi tidak valid (2–100 karakter)" });

        const dup = await safeQuery(
            `SELECT id FROM mst_purchase_classification
             WHERE LOWER(TRIM(classification_name)) = LOWER(?) AND id <> ? LIMIT 1`,
            [name, id]
        );
        if (dup.length) return res.status(409).json({ message: "Nama klasifikasi sudah dipakai" });

        const isActive = req.body.is_active == null
            ? null
            : (String(req.body.is_active) === "0" ? 0 : 1);

        await safeQuery(
            `UPDATE mst_purchase_classification
             SET classification_name = ?${isActive == null ? "" : ", is_active = ?"}
             WHERE id = ?`,
            isActive == null ? [name, id] : [name, isActive, id]
        );

        res.json({ message: "Klasifikasi diperbarui" });
    } catch (err) {
        console.error("[updateClassificationMaster]", err);
        res.status(500).json({ message: "Gagal memperbarui klasifikasi" });
    }
};

// ── ITEM TURUNAN (WMS) ──────────────────────────────────────────────────────
// Satu klasifikasi bisa punya banyak item inventory per unit bisnis.
// Yang aktif sekarang: Waschen Laundry (company 5, my_waschen.mst_inventory_item).

const parseCompany = (raw) => {
    const n = Number(raw ?? COMPANY.WASCHEN);
    return SUPPORTED_ITEM_COMPANIES.includes(n) ? n : null;
};

// GET /pengajuan/master-classification/inventory-items?company_id=5
export const listInventoryItemsForClassification = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;
        const companyId = parseCompany(req.query.company_id);
        if (!companyId) return res.status(400).json({ message: "Unit bisnis belum didukung" });
        await whSchemaReady;

        const items = await getWaschenItems();
        // klasifikasi lain yang sudah memakai item (info saja, tidak dilarang)
        const [links] = await pool.query(
            `SELECT ci.item_id, c.classification_name
             FROM mst_purchase_classification_item ci
             JOIN mst_purchase_classification c ON c.id = ci.classification_id
             WHERE ci.company_id = ? AND ci.is_active = 1`,
            [companyId]
        );
        const usedBy = new Map();
        for (const l of links) {
            const k = Number(l.item_id);
            usedBy.set(k, [...(usedBy.get(k) || []), l.classification_name]);
        }
        res.json({ data: items.map((i) => ({ ...i, classifications: usedBy.get(Number(i.id)) || [] })) });
    } catch (err) {
        console.error("[listInventoryItemsForClassification]", err);
        res.status(500).json({ message: "Gagal memuat item inventory" });
    }
};

// GET /pengajuan/master-classification/:id/items
export const getClassificationItemsMaster = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;
        await whSchemaReady;
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "ID tidak valid" });

        const rows = await safeQuery(
            `SELECT company_id, item_id FROM mst_purchase_classification_item
             WHERE classification_id = ? AND is_active = 1`,
            [id]
        );
        const waschenIds = rows.filter((r) => Number(r.company_id) === COMPANY.WASCHEN).map((r) => Number(r.item_id));
        const map = await getItemMap(COMPANY.WASCHEN, waschenIds);
        const data = rows
            .map((r) => {
                const it = map.get(Number(r.item_id));
                return {
                    company_id: Number(r.company_id),
                    item_id: Number(r.item_id),
                    code: it?.code || null,
                    name: it?.name || `Item #${r.item_id}`,
                    unit: it?.unit || null,
                    item_active: it ? Number(it.is_active) : 0,
                };
            })
            .sort((a, b) => String(a.name).localeCompare(String(b.name), "id"));
        res.json({ data });
    } catch (err) {
        console.error("[getClassificationItemsMaster]", err);
        res.status(500).json({ message: "Gagal memuat item turunan" });
    }
};

// PUT /pengajuan/master-classification/:id/items   body: { company_id, item_ids: [] }
// Ganti seluruh daftar item turunan klasifikasi untuk unit bisnis tsb.
// Item yang dilepas → is_active = 0 (riwayat pembayaran tetap bisa dibaca).
export const saveClassificationItemsMaster = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;
        await whSchemaReady;
        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "ID tidak valid" });
        const companyId = parseCompany(req.body.company_id);
        if (!companyId) return res.status(400).json({ message: "Unit bisnis belum didukung" });

        const cls = await safeQuery(`SELECT id FROM mst_purchase_classification WHERE id = ? LIMIT 1`, [id]);
        if (!cls.length) return res.status(404).json({ message: "Klasifikasi tidak ditemukan" });

        const raw = Array.isArray(req.body.item_ids) ? req.body.item_ids : [];
        const itemIds = [...new Set(raw.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        if (itemIds.length > 500) return res.status(400).json({ message: "Maksimal 500 item per klasifikasi" });

        const valid = await getItemMap(companyId, itemIds);
        const missing = itemIds.filter((i) => !valid.has(i));
        if (missing.length) return res.status(400).json({ message: `Item tidak ditemukan: ${missing.join(", ")}` });

        const conn = await pool.getConnection();
        try {
            await conn.beginTransaction();
            await conn.query(
                `UPDATE mst_purchase_classification_item SET is_active = 0
                 WHERE classification_id = ? AND company_id = ?${itemIds.length ? " AND item_id NOT IN (?)" : ""}`,
                itemIds.length ? [id, companyId, itemIds] : [id, companyId]
            );
            if (itemIds.length) {
                await conn.query(
                    `INSERT INTO mst_purchase_classification_item (classification_id, company_id, item_id, is_active)
                     VALUES ? ON DUPLICATE KEY UPDATE is_active = 1`,
                    [itemIds.map((iid) => [id, companyId, iid, 1])]
                );
            }
            await conn.commit();
        } catch (e) {
            await conn.rollback();
            throw e;
        } finally {
            conn.release();
        }
        res.json({ message: `${itemIds.length} item turunan disimpan`, count: itemIds.length });
    } catch (err) {
        console.error("[saveClassificationItemsMaster]", err);
        res.status(500).json({ message: "Gagal menyimpan item turunan" });
    }
};

// ── DELETE ──────────────────────────────────────────────────────────────────
// Masih dipakai pengajuan → nonaktifkan (soft). Belum pernah dipakai → hapus.
export const deleteClassificationMaster = async (req, res) => {
    try {
        if (!(await requireFinance(req, res))) return;

        const id = Number(req.params.id);
        if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ message: "ID tidak valid" });

        const rows = await safeQuery(`SELECT id FROM mst_purchase_classification WHERE id = ? LIMIT 1`, [id]);
        if (!rows.length) return res.status(404).json({ message: "Klasifikasi tidak ditemukan" });

        const used = await safeQuery(
            `SELECT COUNT(*) AS total FROM tr_purchase_request_classification WHERE classification_id = ?`,
            [id]
        );
        if (Number(used[0].total) > 0) {
            await safeQuery(`UPDATE mst_purchase_classification SET is_active = 0 WHERE id = ?`, [id]);
            return res.json({
                message: `Klasifikasi dipakai ${used[0].total} pengajuan — dinonaktifkan, bukan dihapus`,
                deactivated: true,
            });
        }

        await safeQuery(`DELETE FROM mst_purchase_classification WHERE id = ?`, [id]);
        res.json({ message: "Klasifikasi dihapus", deactivated: false });
    } catch (err) {
        console.error("[deleteClassificationMaster]", err);
        res.status(500).json({ message: "Gagal menghapus klasifikasi" });
    }
};
