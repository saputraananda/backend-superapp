import { safeAcademyQuery } from "../../../db/pool.js";

export const MAX_INDICATOR_LENGTH = 500;

/** Teks indikator master: wajib, maksimal 500 karakter, tidak boleh kembar dalam induk yang sama (huruf besar kecil dianggap sama). Mengembalikan pesan error atau null. */
export async function checkIndicatorText(table, parentColumn, parentId, text, exceptId = 0) {
  if (!text) return "Teks indikator wajib diisi";
  if (text.length > MAX_INDICATOR_LENGTH) return `Teks indikator maksimal ${MAX_INDICATOR_LENGTH} karakter`;
  const [same] = await safeAcademyQuery(
    `SELECT id FROM ${table} WHERE ${parentColumn} = ? AND LOWER(indicator_text) = LOWER(?) AND id <> ? LIMIT 1`,
    [parentId, text, exceptId]
  );
  return same.length ? "Indikator dengan teks itu sudah ada" : null;
}
