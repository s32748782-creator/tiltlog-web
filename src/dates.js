// Taiwan (民國) dates and day keys in Asia/Taipei, like the native app.

const TZ = 'Asia/Taipei';
const DAY = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });

/** 'YYYY-MM-DD' in Taipei for an ISO timestamp. */
export function dayKey(iso) {
  return DAY.format(new Date(iso));
}

/** 115/11/19 (no zero padding), as printed in the reports. */
export function rocString(iso) {
  const [y, m, d] = dayKey(iso).split('-').map(Number);
  return `${y - 1911}/${m}/${d}`;
}

/** Accepts 115/11/19, 89/9/2, 115-1-19, 115.1.19 and 2026/11/19. Returns ISO at noon Taipei, or null. */
export function parseRoc(text) {
  const parts = String(text ?? '').trim().split(/[/.-]/);
  if (parts.length !== 3 || !parts.every((p) => /^\d+$/.test(p))) return null;
  let [y, m, d] = parts.map(Number);
  if (y < 1000) y += 1911;
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const pad = (n) => String(n).padStart(2, '0');
  return new Date(`${y}-${pad(m)}-${pad(d)}T12:00:00+08:00`).toISOString();
}

/** Excel serial with a time of day, read as Taipei time and rounded to the second. */
export function excelSerialToDateTime(serial) {
  const base = Date.parse('1899-12-30T00:00:00+08:00');
  return new Date(base + Math.round(serial * 86400) * 1000).toISOString();
}

/** Excel serial day number (1900 system, as used by the original report files). */
export function excelSerialToIso(serial) {
  const base = Date.parse('1899-12-30T12:00:00+08:00');
  return new Date(base + Math.trunc(serial) * 86400000).toISOString();
}
