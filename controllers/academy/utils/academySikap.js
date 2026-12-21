export const MAX_LEVEL_LENGTH = 300;

/**
 * Input indikator Sikap berupa satu teks multi-baris: baris 1 = indikator, baris 2-5 = uraian nilai 1 sampai 4.
 * Awalan "1." / "2)" / "3:" pada baris uraian boleh ada (harus sesuai urutan) dan dibuang.
 * levelsOptional (indikator Praktik): 1 baris saja = indikator tanpa uraian ({ text, levels: null }); selain 1 atau 5 baris ditolak.
 * Mengembalikan { error } atau { text, levels: [4 string] | null }.
 */
export function parseSikapIndicatorInput(raw, { levelsOptional = false } = {}) {
  const lines = String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (levelsOptional && lines.length === 1) return { text: lines[0], levels: null };
  if (lines.length !== 5) {
    return { error: levelsOptional ? "Tulis 1 baris (indikator saja) atau 5 baris (indikator, lalu uraian nilai 1 sampai 4)" : "Tulis 5 baris: indikator, lalu uraian nilai 1 sampai 4" };
  }

  const levels = [];
  for (let n = 1; n <= 4; n++) {
    const match = lines[n].match(/^\s*([1-4])\s*[.):-]\s*(.*)$/);
    if (match && Number(match[1]) !== n) return { error: "Uraian nilai harus berurutan 1 sampai 4" };
    const level = (match ? match[2] : lines[n]).trim();
    if (!level) return { error: `Uraian nilai ${n} wajib diisi` };
    if (level.length > MAX_LEVEL_LENGTH) return { error: `Uraian nilai ${n} maksimal ${MAX_LEVEL_LENGTH} karakter` };
    levels.push(level);
  }
  return { text: lines[0], levels };
}
