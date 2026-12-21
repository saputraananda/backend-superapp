// Perusahaan yang karyawannya ikut Academy. id = company_id di mst_employee.
export const WASCHEN_COMPANY_ID = 5;
export const CLEANOX_COMPANY_ID = 3;
export const IKM_COMPANY_ID = 2;

export const ACADEMY_COMPANIES = [
  { id: WASCHEN_COMPANY_ID, unit: "Waschen" },
  { id: CLEANOX_COMPANY_ID, unit: "Cleanox" },
  { id: IKM_COMPANY_ID, unit: "IKM" },
];
export const ACADEMY_COMPANY_IDS = ACADEMY_COMPANIES.map((c) => c.id);

/** Nama unit untuk company_id, atau null bila bukan perusahaan Academy. */
export const companyUnit = (companyId) => ACADEMY_COMPANIES.find((c) => c.id === Number(companyId))?.unit ?? null;

/** Perusahaan posisi Skill Matrix harus salah satu dari tiga; Bagian (role_key) hanya untuk Waschen. Mengembalikan pesan error atau null. */
export function validatePositionCompany({ company_id, role_key }) {
  if (!companyUnit(company_id)) return "Perusahaan posisi tidak valid";
  if (Number(company_id) !== WASCHEN_COMPANY_ID && String(role_key ?? "").trim()) return "Bagian hanya untuk posisi Waschen";
  return null;
}
