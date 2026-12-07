import { safeIKMQuery } from "../../../db/pool.js";

// Draft pengiriman kurang kirim dibuat oleh LMS (valet "Simpan Draft" sebelum TTD).
// Tabel dibuat otomatis oleh LMS saat start; bila belum ada (LMS belum dideploy), abaikan.
// Draft belum mengubah qty_bersih — hanya informasi bahwa pengiriman sedang disiapkan.
const DRAFT_TABLE = {
  linen: "tr_kurang_kirim_draft",
  komersil: "tr_komersil_kurang_kirim_draft",
};

const isMissingTable = (e) => e?.code === "ER_NO_SUCH_TABLE";

const parsePayload = (raw) => {
  if (!raw) return null;
  if (typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
};

/** Tandai baris daftar transaksi yang punya draft: row.kurang_kirim_draft = { saved_at, saved_by_name } | null */
export async function attachDraftFlags(rows, kind) {
  rows.forEach((r) => { r.kurang_kirim_draft = null; });
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  try {
    const [drafts] = await safeIKMQuery(
      `SELECT transaction_id, DATE_FORMAT(saved_at, '%Y-%m-%d %H:%i:%s') AS saved_at, saved_by_name
         FROM ${DRAFT_TABLE[kind]}
        WHERE transaction_id IN (${ids.map(() => "?").join(",")})`,
      ids
    );
    const map = new Map(drafts.map((d) => [Number(d.transaction_id), d]));
    rows.forEach((r) => {
      const d = map.get(Number(r.id));
      if (d) r.kurang_kirim_draft = { saved_at: d.saved_at, saved_by_name: d.saved_by_name };
    });
  } catch (e) {
    if (!isMissingTable(e)) throw e;
  }
  return rows;
}

/** Draft satu formulir beserta nama linen/ruangan, atau null */
export async function getKurangKirimDraft(transactionId, kind) {
  let row;
  try {
    const [rows] = await safeIKMQuery(
      `SELECT payload, saved_by_name, DATE_FORMAT(saved_at, '%Y-%m-%d %H:%i:%s') AS saved_at
         FROM ${DRAFT_TABLE[kind]} WHERE transaction_id = ?`,
      [transactionId]
    );
    row = rows[0];
  } catch (e) {
    if (isMissingTable(e)) return null;
    throw e;
  }
  if (!row) return null;

  const p = parsePayload(row.payload) || {};
  const rawItems = Array.isArray(p.items) ? p.items : [];
  let items = [];

  if (kind === "linen" && rawItems.length) {
    const hlIds = [...new Set(rawItems.map((i) => Number(i.hospitalLinenId)).filter(Boolean))];
    const roomIds = [...new Set(rawItems.map((i) => Number(i.roomId)).filter(Boolean))];
    const [linens] = hlIds.length
      ? await safeIKMQuery(
        `SELECT hl.id, hl.hospital_linen_name, l.linen_name, sz.size_name, cl.color_name, mt.material_name
           FROM mst_hospital_linen hl
           LEFT JOIN mst_linen l ON l.id = hl.linen_id
           LEFT JOIN mst_size sz ON sz.id = l.size_id
           LEFT JOIN mst_color cl ON cl.id = l.color_id
           LEFT JOIN mst_material mt ON mt.id = l.material_id
          WHERE hl.id IN (${hlIds.map(() => "?").join(",")})`, hlIds)
      : [[]];
    const [rooms] = roomIds.length
      ? await safeIKMQuery(
        `SELECT id, room_name FROM mst_rooms_rs WHERE id IN (${roomIds.map(() => "?").join(",")})`, roomIds)
      : [[]];
    const linenMap = new Map(linens.map((l) => [Number(l.id), l]));
    const roomMap = new Map(rooms.map((r) => [Number(r.id), r.room_name]));
    items = rawItems.map((i) => {
      const l = linenMap.get(Number(i.hospitalLinenId)) || {};
      const parts = [l.linen_name, l.size_name, l.color_name, l.material_name].filter(Boolean);
      return {
        linen_display_name: l.hospital_linen_name || parts.join(" ") || "-",
        room_name: i.roomId ? roomMap.get(Number(i.roomId)) || "-" : null,
        qty_delivered: Number(i.qtyDelivered) || 0,
        notes: i.notes || "",
      };
    });
  } else if (kind === "komersil" && rawItems.length) {
    const detailIds = [...new Set(rawItems.map((i) => Number(i.detailId)).filter(Boolean))];
    const [dets] = detailIds.length
      ? await safeIKMQuery(
        `SELECT td.id, td.item_name, r.room_name
           FROM tr_komersil_linen_transaction_detail td
           LEFT JOIN mst_rooms_rs r ON r.id = td.room_id
          WHERE td.id IN (${detailIds.map(() => "?").join(",")})`, detailIds)
      : [[]];
    const detMap = new Map(dets.map((d) => [Number(d.id), d]));
    items = rawItems.map((i) => {
      const d = detMap.get(Number(i.detailId)) || {};
      return {
        linen_display_name: d.item_name || "-",
        room_name: d.room_name || null,
        qty_delivered: Number(i.qtyDelivered) || 0,
        notes: i.notes || "",
      };
    });
  }

  return {
    saved_at: row.saved_at,
    saved_by_name: row.saved_by_name,
    valet_name: p.valetName || null,
    vehicle_number: p.vehicleNumber || "",
    hospital_staff: p.hospitalStaff || "",
    items,
    total_qty: items.reduce((s, i) => s + i.qty_delivered, 0),
  };
}
