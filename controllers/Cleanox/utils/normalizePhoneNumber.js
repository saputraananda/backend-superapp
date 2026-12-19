/** Nomor Indonesia (0 / 62 / +62) diseragamkan ke awalan 0; selain itu disimpan seperti diketik. */
export function normalizePhoneNumber(input) {
  const typed = String(input || '').trim();
  if (!typed) return null;

  const compact = typed.replace(/[\s\-.()]/g, '');
  const withCountryCode = compact.match(/^\+?62(\d+)$/);
  if (withCountryCode) return `0${withCountryCode[1].replace(/^0+/, '')}`;
  if (/^0\d+$/.test(compact)) return compact;
  return typed;
}

/** Nomor 0... / 62... dicari dalam kedua bentuk; teks lain dicari apa adanya. */
export function phoneSearchTerms(search) {
  const compact = String(search || '').replace(/[\s\-.()]/g, '');
  const indonesian = compact.match(/^(?:\+?62|0)(\d{3,})$/);
  return indonesian ? [`0${indonesian[1]}`, `62${indonesian[1]}`] : [search, search];
}
