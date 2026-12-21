// Aturan Library Video Alora Academy. embedUrl, canFinish, dan remainingSeconds juga ada di waschen-mobile/api/utils/academyLibrary.js dan
// cleanox-app/api/mobile/academy/utils/academyLibrary.js: kalau aturan berubah, ubah ketiganya bersamaan.

export const MIN_DURATION_SECONDS = 10;
export const MAX_DURATION_SECONDS = 86400;
export const MAX_TITLE_LENGTH = 200;

const FILE_ID = /^[A-Za-z0-9_-]{10,100}$/;

/** Id berkas dari link Google Drive (/file/d/<id>, open?id=<id>, uc?id=<id>). null kalau bukan link Drive yang dikenal. */
export function parseDriveLink(url) {
  let parsed;
  try {
    parsed = new URL(String(url ?? "").trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "drive.google.com") return null;
  const fromPath = parsed.pathname.match(/^\/file\/d\/([^/]+)/)?.[1];
  const id = fromPath ?? (["/open", "/uc"].includes(parsed.pathname) ? parsed.searchParams.get("id") : null);
  return id && FILE_ID.test(id) ? { fileId: id } : null;
}

export const embedUrl = (fileId) => `https://drive.google.com/file/d/${fileId}/preview`;

/** Pesan error, atau null kalau data video valid. */
export function validateVideoInput({ title, drive_url, duration_seconds }) {
  const name = String(title ?? "").trim();
  if (!name || name.length > MAX_TITLE_LENGTH) return `Judul wajib diisi, maksimal ${MAX_TITLE_LENGTH} karakter`;
  if (!parseDriveLink(drive_url)) return "Link harus berupa link Google Drive (drive.google.com/file/d/...)";
  const seconds = Number(duration_seconds);
  if (!Number.isInteger(seconds) || seconds < MIN_DURATION_SECONDS || seconds > MAX_DURATION_SECONDS) {
    return `Durasi harus ${MIN_DURATION_SECONDS} detik sampai ${MAX_DURATION_SECONDS / 3600} jam`;
  }
  return null;
}

/** Tombol selesai boleh aktif bila sudah mulai dan durasi video sudah lewat. Waktu dalam milidetik. */
export function canFinish(startedAtMs, durationSeconds, nowMs) {
  return Number.isFinite(startedAtMs) && nowMs - startedAtMs >= durationSeconds * 1000;
}

/** Sisa detik sebelum tombol selesai aktif (0 bila sudah boleh). */
export const remainingSeconds = (startedAtMs, durationSeconds, nowMs) =>
  Math.max(0, Math.ceil((startedAtMs + durationSeconds * 1000 - nowMs) / 1000));
