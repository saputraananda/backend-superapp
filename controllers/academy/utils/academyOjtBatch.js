import { MAX_OJT_DAYS, MIN_OJT_DAYS, isValidDate } from "./academyOjt.js";

const uniqueIntegers = (list) => Array.isArray(list) && list.every(Number.isInteger) && new Set(list).size === list.length;

/**
 * Data batch OJT dari HR. Mengembalikan pesan error, atau null kalau valid.
 * observersRequired false untuk batch berpemantau per orang (data lama): pemantau tidak diubah lewat form.
 */
export function validateOjtBatchPayload(body, { isEdit = false, observersRequired = true } = {}) {
  if (!isEdit && !Number.isInteger(body.criterion_id)) return "Jenis wajib dipilih";
  if (body.training_batch_id !== null && body.training_batch_id !== undefined && !Number.isInteger(body.training_batch_id)) {
    return "Batch training tidak valid";
  }
  if (!isValidDate(body.start_date)) return "Tanggal mulai tidak valid";
  if (!Number.isInteger(body.days) || body.days < MIN_OJT_DAYS || body.days > MAX_OJT_DAYS) {
    return `Jumlah hari harus ${MIN_OJT_DAYS} sampai ${MAX_OJT_DAYS}`;
  }
  if (!uniqueIntegers(body.employee_ids) || !body.employee_ids.length) return "Peserta wajib dipilih, tanpa duplikat";
  if (observersRequired && (!uniqueIntegers(body.observer_ids) || !body.observer_ids.length)) {
    return "Pemantau wajib dipilih, tanpa duplikat";
  }
  return null;
}
