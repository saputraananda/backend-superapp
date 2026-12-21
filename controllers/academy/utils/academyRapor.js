// Tiga salinan: backend-superapp/controllers/academy/utils, waschen-mobile/api/utils, cleanox-app/api/mobile/academy/utils. Ubah bersamaan.
// Rumus rapor karyawan di Waschen Mobile. Mengikuti rapor di superapp (tab Rapor, computeRapor): bintang = nilai dibulatkan
// dibatasi 0–4, skill gap = nilai di bawah 3, skill terbaik = nilai 3 ke atas.
import { addDays } from "./academyOjt.js";
import { averageScore } from "./academyScoring.js";

const round1 = (value) => Math.round((value + Number.EPSILON) * 10) / 10;

/** Jumlah bintang 0–4 dari nilai skala 1–4. */
export const starOf = (value) => Math.max(0, Math.min(4, Math.round(Number(value))));

/**
 * items = [{ name, source, score }]. gap: nilai di bawah 3, terendah dulu, 3 teratas.
 * best: nilai 3 ke atas, tertinggi dulu, 3 teratas. Urutan sama rata mengikuti urutan masuk.
 */
export function pickGapAndBest(items) {
  const withStars = (list) => list.slice(0, 3).map((i) => ({ ...i, stars: starOf(i.score) }));
  const sorted = (list, direction) => list.map((item, index) => ({ item, index })).sort((a, b) => direction * (a.item.score - b.item.score) || a.index - b.index).map((x) => x.item);
  return {
    gap: withStars(sorted(items.filter((i) => i.score < 3), 1)),
    best: withStars(sorted(items.filter((i) => i.score >= 3), -1)),
  };
}

/** Skill tambahan: posisi terhubung ke bagian tertentu, dan bagian itu bukan bagian karyawan. Tanpa data salah satunya, bukan tambahan. */
export const isAdditional = (positionRoleKey, employeeRole) =>
  Boolean(positionRoleKey && employeeRole && positionRoleKey !== employeeRole);

/**
 * entries = [{ name, score }]. Dikelompokkan per nama (urutan kemunculan pertama), rata-rata satu desimal.
 * good = rata-rata 3 ke atas.
 */
export function groupSikap(entries) {
  const byName = new Map();
  for (const e of entries) {
    if (!byName.has(e.name)) byName.set(e.name, []);
    byName.get(e.name).push(Number(e.score));
  }
  return [...byName].map(([name, scores]) => {
    const average = averageScore(scores);
    return { name, average, good: average >= 3 };
  });
}

/**
 * Nilai awal (hari pertama) dan akhir (hari terakhir) satu OJT. rows = baris tr_ojt_score ({ score_date, score }),
 * startDate "YYYY-MM-DD". akhir null bila hari terakhir belum dinilai; peningkatan null bila awal atau akhir kosong.
 */
export function ojtProgress(rows, startDate, days) {
  const lastDate = addDays(startDate, days - 1);
  const onDate = (date) => averageScore(rows.filter((r) => r.score_date === date).map((r) => r.score));
  const awal = onDate(startDate);
  const akhir = onDate(lastDate);
  return { awal, akhir, peningkatan: awal === null || akhir === null ? null : round1(akhir - awal), lastDate };
}
