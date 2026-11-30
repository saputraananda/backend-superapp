/**
 * Mengembalikan pesan error, atau null kalau valid.
 * sources = { topicIds, criterionIds } (id Master Topik dan Master Sikap yang ada). Dengan sources, tiap kategori wajib
 * Topik atau Sikap yang dipilih dari master (nama diisi server dari master). Tanpa sources, nama kategori wajib diisi.
 */
export function validateSkillStructure(categories, sources = null) {
  if (!categories.length) return null;

  const seen = new Set();
  for (const category of categories) {
    const label = String(category.name ?? "").trim() || "kategori";

    if (sources) {
      if (category.kind === "TOPIK") {
        if (!sources.topicIds.includes(Number(category.topic_id))) return "Pilih topik untuk tiap kategori Topik";
      } else if (category.kind === "SIKAP") {
        if (!sources.criterionIds.includes(Number(category.sikap_criterion_id))) return "Pilih kriteria untuk tiap kategori Sikap";
      } else {
        return "Kategori harus berupa Topik atau Sikap";
      }
      const key = category.kind === "TOPIK" ? `T${Number(category.topic_id)}` : `S${Number(category.sikap_criterion_id)}`;
      if (seen.has(key)) return "Topik atau kriteria yang sama dipilih dua kali";
      seen.add(key);
    } else if (!String(category.name ?? "").trim()) {
      return "Nama kategori wajib diisi";
    }

    if (!(Number(category.weight) > 0)) return `Bobot ${label} harus lebih dari 0`;

    const indicators = category.indicators ?? [];
    if (!indicators.length) return `Kategori ${label} wajib punya indikator`;
    if (indicators.some((i) => !String(i.name ?? "").trim())) return `Nama indikator di ${label} wajib diisi`;
  }

  // Dibulatkan supaya 33,3 + 33,3 + 33,4 tidak gagal karena presisi float.
  const total = categories.reduce((sum, c) => sum + Number(c.weight), 0);
  if (Math.round(total * 100) !== 10000) return "Total bobot kategori harus 100%";
  return null;
}
