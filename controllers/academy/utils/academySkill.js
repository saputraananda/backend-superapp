/**
 * Mengembalikan pesan error, atau null kalau valid.
 * sources = { topicIds, criterionIds, topicIndicators, sikapIndicators } (id Master Topik dan Master Sikap yang ada; dua terakhir
 * Map id topik/kriteria -> Set id indikator aktif). Dengan sources, tiap kategori wajib Topik atau Sikap yang dipilih dari master
 * (nama diisi server dari master) dan indikatornya dipilih dari master topik/kriteria itu. Tanpa sources, nama kategori wajib diisi
 * dan indikator hanya dicek bentuknya ({ indicator_id } bilangan bulat, tanpa duplikat).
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
    const ids = indicators.map((i) => i?.indicator_id);
    if (!ids.every(Number.isInteger)) return `Indikator di ${label} wajib dipilih dari master`;
    if (new Set(ids).size !== ids.length) return `Indikator di ${label} dipilih dua kali`;
    if (sources) {
      const valid = category.kind === "TOPIK" ? sources.topicIndicators.get(Number(category.topic_id)) : sources.sikapIndicators.get(Number(category.sikap_criterion_id));
      if (!valid || !ids.every((id) => valid.has(id))) return "Indikator tidak sesuai kategori";
    }
  }

  // Dibulatkan supaya 33,3 + 33,3 + 33,4 tidak gagal karena presisi float.
  const total = categories.reduce((sum, c) => sum + Number(c.weight), 0);
  if (Math.round(total * 100) !== 10000) return "Total bobot kategori harus 100%";
  return null;
}
