const isId = (value) => Number.isInteger(value) && value > 0;

/** Penugasan LO: satu karyawan ke banyak cabang. Mengembalikan pesan error, atau null kalau valid. */
export function validateLoAssignment(body) {
  if (!isId(body.employee_id)) return "Karyawan wajib dipilih";
  const ids = body.outlet_ids;
  if (!Array.isArray(ids) || ids.length === 0 || !ids.every(isId) || new Set(ids).size !== ids.length) {
    return "Pilih minimal satu cabang, tanpa duplikat";
  }
  return null;
}
