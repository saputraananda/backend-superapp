/**
 * Cleanox By Waschen: satu baris tr_cleanox_by_waschen = satu barang fisik.
 * Salinan aturan POS (my-waschen-new/api/utils/cleanoxItems.js) — ubah keduanya bersamaan.
 */

/** Satuan ukuran (berat/luas/panjang): qty = ukuran satu barang, bukan jumlah barang. */
const MEASURE_UNITS = new Set(["kg", "m²", "m2", "cm²", "cm2", "cm", "m", "meter"]);

/** Pengaman salah ketik qty (mis. 1000 Pcs) agar tidak membuat ribuan baris. */
const MAX_CLEANOX_ITEMS_PER_LINE = 200;

const isMeasureUnit = (unit) => MEASURE_UNITS.has(String(unit || "").trim().toLowerCase());

/** Jumlah barang fisik dalam satu baris detail: Pcs bulat 3 -> 3; Kg/m² atau qty pecahan -> 1. */
function cleanoxItemCount(unit, qty) {
  const q = Number(qty);
  if (isMeasureUnit(unit)) return 1;
  if (!Number.isInteger(q) || q < 1) return 1;
  return Math.min(q, MAX_CLEANOX_ITEMS_PER_LINE);
}

/** Masukkan satu baris detail ke antrean Cleanox (dalam transaksi DB pemanggil). Return jumlah barang. */
export async function insertCleanoxItemsForDetail(conn, { transactionId, detailId, orderNo, outletId, outletName, customer, serviceName, unit, qty, subtotal, receivedAt }) {
  const count = cleanoxItemCount(unit, qty);
  const itemQty = isMeasureUnit(unit) ? Number(qty) || 1 : 1;
  const total = Number(subtotal) || 0;
  const perItem = Math.round((total / count) * 100) / 100;
  const rows = [];
  for (let i = 1; i <= count; i += 1) {
    const itemSubtotal = i === count ? Math.round((total - perItem * (count - 1)) * 100) / 100 : perItem;
    rows.push([
      transactionId, detailId, i, orderNo, outletId || null, outletName || null,
      customer?.id || null, customer?.name || null, customer?.phone || null, customer?.address || null,
      serviceName, unit || null, itemQty, itemSubtotal, receivedAt, "POS",
    ]);
  }
  await conn.query(
    `INSERT INTO tr_cleanox_by_waschen
       (transaction_id, transaction_detail_id, item_ke, order_no, outlet_id, outlet_name,
        customer_id, customer_name, customer_phone, customer_address,
        service_name, unit, qty, subtotal, received_at, source)
     VALUES ?`,
    [rows],
  );
  return count;
}
