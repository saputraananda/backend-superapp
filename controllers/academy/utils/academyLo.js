import { CLEANOX_COMPANY_ID, IKM_COMPANY_ID } from "./academyCompany.js";

const isId = (value) => Number.isInteger(value) && value > 0;
const UNIT_IDS = [CLEANOX_COMPANY_ID, IKM_COMPANY_ID];

/**
 * Penugasan LO: satu karyawan ke banyak cabang (outlet_ids) dan/atau unit tanpa cabang, yaitu Cleanox dan IKM (company_ids).
 * Mengembalikan pesan error, atau null kalau valid.
 */
export function validateLoAssignment(body) {
  if (!isId(body.employee_id)) return "Karyawan wajib dipilih";
  const outletIds = body.outlet_ids ?? [];
  const companyIds = body.company_ids ?? [];
  const valid =
    Array.isArray(outletIds) &&
    Array.isArray(companyIds) &&
    outletIds.length + companyIds.length > 0 &&
    outletIds.every(isId) &&
    new Set(outletIds).size === outletIds.length &&
    companyIds.every((id) => UNIT_IDS.includes(id)) &&
    new Set(companyIds).size === companyIds.length;
  return valid ? null : "Pilih minimal satu cabang atau unit, tanpa duplikat";
}
