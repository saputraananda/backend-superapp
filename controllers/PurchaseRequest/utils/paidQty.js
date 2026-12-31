// ════════════════════════════════════════════════════════════════════════════
// QTY DIBELI — jumlah yang benar-benar dibeli, diisi Finance saat pembayaran.
// Bisa berbeda dari qty pengajuan (qty) dan qty yang disetujui GA (ga_qty).
// tr_purchase_request.paid_qty NULL = data lama / reimburse → pakai ga_qty, lalu qty.
// Dipakai Pengajuan Alora dan Pengajuan IKM.
// ════════════════════════════════════════════════════════════════════════════
import { pool } from "../../../db/pool.js";

/** Tambah kolom paid_qty bila belum ada. query = async (sql) => rows, di DB tabelnya. */
export const addPaidQtyColumn = async (query) => {
    const rows = await query(
        `SELECT 1 FROM information_schema.COLUMNS
          WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tr_purchase_request' AND COLUMN_NAME = 'paid_qty' LIMIT 1`
    );
    if (rows.length) return;
    try {
        await query(
            `ALTER TABLE tr_purchase_request
             ADD COLUMN paid_qty DECIMAL(12,2) NULL COMMENT 'Qty dibeli (diisi Finance saat bayar); NULL = ikut ga_qty/qty' AFTER ga_qty`
        );
    } catch (err) {
        if (err.code !== "ER_DUP_FIELDNAME") throw err; // proses lain sudah menambahkannya
    }
};

let ready = null;
/** Kolom paid_qty di pengajuan Alora (DB utama) siap dipakai. */
export const ensurePaidQty = () => {
    if (!ready) {
        ready = addPaidQtyColumn(async (sql) => (await pool.query(sql))[0])
            .catch((err) => { ready = null; throw err; });
    }
    return ready;
};
ensurePaidQty().catch((err) => console.error("[ensurePaidQty]", err));

/** Qty acuan sebelum dibeli: disetujui GA, kalau tidak ada qty pengajuan. */
export const approvedQty = (pr) => Number(pr?.ga_qty) || Number(pr?.qty) || 0;

/**
 * Baca paid_qty dari body. Tidak dikirim (klien lama) → qty = fallback.
 * Reimburse selalu null karena barangnya sudah dibeli pengaju.
 */
export const parsePaidQty = (raw, pr, fallback) => {
    if (pr?.type === "reimburse") return { qty: null, error: null };
    if (raw === undefined || raw === null) return { qty: fallback, error: null };
    const n = Math.round(Number(String(raw).trim().replace(",", ".")) * 100) / 100;
    if (!(n > 0) || n > 9999999999) return { qty: null, error: "Qty dibeli wajib diisi dan lebih dari 0" };
    return { qty: n, error: null };
};

/** Catatan log: "Qty dibeli: 4 (disetujui 5)". */
export const paidQtyLabel = (qty, pr) => {
    if (qty == null) return "";
    const ref = approvedQty(pr);
    return `Qty dibeli: ${Number(qty)}${ref && ref !== Number(qty) ? ` (disetujui ${ref})` : ""}`;
};
