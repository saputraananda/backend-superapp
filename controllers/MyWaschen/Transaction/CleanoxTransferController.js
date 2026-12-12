import { safeQuery, myWaschenPool } from "../../../db/pool.js";
import { insertCleanoxItemsForDetail } from "../utils/cleanoxItems.js";

/** Item yang sudah siap/selesai tidak bisa dialihkan (sama dengan POS transferItemToCleanox). */
const BLOCKED_STATUS = new Set(["Siap Diambil", "Siap Diantar", "Sedang Diantar", "Selesai", "Dibatalkan"]);

const fail = (status, message) => Object.assign(new Error(message), { status });

async function sessionEmployee(req) {
  const id = Number(req.session?.employeeId);
  if (!Number.isFinite(id) || id <= 0) throw fail(401, "Akun login tidak terhubung ke data karyawan");
  const [rows] = await safeQuery(
    `SELECT employee_id, full_name FROM mst_employee
     WHERE employee_id = ? AND is_deleted = 0 AND exit_date IS NULL LIMIT 1`,
    [id],
  );
  if (!rows.length) throw fail(403, "Karyawan login tidak aktif");
  return rows[0];
}

/**
 * PATCH /waschen/transactions/:id/items/:itemId/transfer-cleanox
 * Alihkan item yang belum Cleanox (kasir lupa centang / rencana berubah) ke antrean Cleanox By Waschen:
 * is_cleanox = 1 + baris tr_cleanox_by_waschen per barang fisik (received_at = waktu nota dibuat).
 * Status pengerjaan & harga item tidak diubah.
 */
export const transferItemToCleanox = async (req, res) => {
  let conn;
  try {
    const employee = await sessionEmployee(req);
    const { id, itemId } = req.params;
    conn = await myWaschenPool.getConnection();
    await conn.beginTransaction();

    const [[row]] = await conn.query(
      `SELECT d.id, d.service_name, d.qty, d.unit, d.subtotal, d.is_cleanox, d.is_production, d.item_work_status,
              t.id AS transaction_id, t.order_no, t.outlet_id, t.created_at, t.customer_id,
              t.is_delete_requested, t.delete_approval_status
       FROM tr_transaction_detail d
       JOIN tr_transaction t ON t.id = d.transaction_id
       WHERE d.id = ? AND (t.id = ? OR t.order_no = ?)
       LIMIT 1 FOR UPDATE`,
      [itemId, id, id],
    );
    if (!row) throw fail(404, "Item tidak ditemukan di nota ini");
    if (Number(row.delete_approval_status) === 1 || Number(row.is_delete_requested) === 1) {
      throw fail(409, "Nota sedang diajukan hapus / sudah dihapus");
    }
    if (Number(row.is_cleanox) === 1) throw fail(409, "Item ini sudah Cleanox");
    if (Number(row.is_production ?? 1) === 0) throw fail(409, "Biaya tambahan tidak bisa dialihkan ke Cleanox");
    if (BLOCKED_STATUS.has(row.item_work_status)) {
      throw fail(409, `Item sudah ${row.item_work_status}, tidak bisa dialihkan ke Cleanox`);
    }
    const [[existing]] = await conn.query(
      "SELECT COUNT(*) AS n FROM tr_cleanox_by_waschen WHERE transaction_detail_id = ?",
      [row.id],
    );
    if (Number(existing?.n) > 0) throw fail(409, "Item ini sudah ada di antrean Cleanox");

    const [[customer]] = await conn.query(
      "SELECT id, name, phone, COALESCE(full_address, address) AS address FROM mst_customer WHERE id = ? LIMIT 1",
      [row.customer_id],
    );
    const [[outlet]] = await conn.query("SELECT name FROM mst_outlet WHERE id = ?", [row.outlet_id]);

    await conn.query("UPDATE tr_transaction_detail SET is_cleanox = 1 WHERE id = ?", [row.id]);
    const count = await insertCleanoxItemsForDetail(conn, {
      transactionId: row.transaction_id,
      detailId: row.id,
      orderNo: row.order_no,
      outletId: row.outlet_id,
      outletName: outlet?.name || null,
      customer: customer || { id: row.customer_id },
      serviceName: row.service_name,
      unit: row.unit,
      qty: row.qty,
      subtotal: row.subtotal,
      receivedAt: row.created_at,
    });
    await conn.query(
      `INSERT INTO tr_transaction_status_log (transaction_id, transaction_detail_id, status, employee_id, notes)
       VALUES (?, ?, ?, ?, ?)`,
      [
        row.transaction_id,
        row.id,
        row.item_work_status || "Antrean",
        employee.employee_id,
        `Item ${row.service_name} dialihkan ke Cleanox By Waschen oleh ${employee.full_name} (SuperApp)`,
      ],
    );
    await conn.commit();

    res.json({
      success: true,
      message: `${row.service_name} dialihkan ke Cleanox By Waschen${count > 1 ? ` (${count} barang)` : ""}`,
      data: { orderNo: row.order_no, itemId: row.id, cleanoxCount: count },
    });
  } catch (err) {
    if (conn) await conn.rollback().catch(() => {});
    if (!err.status) console.error("transferItemToCleanox error:", err);
    res.status(err.status || 500).json({ success: false, message: err.status ? err.message : "Gagal mengalihkan item ke Cleanox" });
  } finally {
    if (conn) conn.release();
  }
};
