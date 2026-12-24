// Data model and storage (port of Models.swift and DataStore). Dates are ISO-8601 strings.
import { dayKey } from './dates.js';
import { degFromRaw, inclineSeconds } from './formula.js';

export function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

export function emptyDb() {
  return { version: 1, sites: [], measurements: [], coefficients: null, coefficientsSerial: null };
}

/** A baseline (初值). Raws are in position order 1, 2, 3, 4. */
export function baselineOf(raws, date, source, degrees) {
  return {
    date,
    raws: [...raws],
    degrees: degrees ? [...degrees] : raws.map(degFromRaw),
    source,
    setAt: new Date().toISOString(),
  };
}

export function pointBaseline(point) {
  return point && point.baselines.length ? point.baselines[point.baselines.length - 1] : null;
}

export const measurementRaws = (m) => m.readings.map((r) => r.raw);
export const measurementDegrees = (m) => m.readings.map((r) => r.degrees);

export function pointMeasurements(db, pointId) {
  return db.measurements.filter((m) => m.pointId === pointId).sort((a, b) => a.date.localeCompare(b.date));
}

/** Latest measurement of the point on an earlier day than `iso` (the "上次" value). */
export function lastBefore(db, pointId, iso) {
  const k = dayKey(iso);
  const list = pointMeasurements(db, pointId).filter((m) => dayKey(m.date) < k);
  return list[list.length - 1] || null;
}

/** Latest measurement of the point on the same day as `iso`. */
export function onDay(db, pointId, iso) {
  const k = dayKey(iso);
  const list = pointMeasurements(db, pointId).filter((m) => dayKey(m.date) === k);
  return list[list.length - 1] || null;
}

/** Days with at least one measurement in the site, newest first (one ISO timestamp per day). */
export function measurementDays(db, site) {
  const ids = new Set(site.points.map((p) => p.id));
  const latest = new Map();
  for (const m of db.measurements) {
    if (!ids.has(m.pointId)) continue;
    const k = dayKey(m.date);
    if (!latest.has(k) || m.date > latest.get(k)) latest.set(k, m.date);
  }
  return [...latest.values()].sort().reverse();
}

/** Comparison (Models.swift): differences of Raw, and incline relative to the baseline. */
export function compare(raws, degs, lastRaws, baseline) {
  const vsLast = lastRaws ? raws.map((r, i) => r - lastRaws[i]) : null;
  const vsBase = baseline ? raws.map((r, i) => r - baseline.raws[i]) : null;
  let incline = [inclineSeconds(degs[0], degs[2]), inclineSeconds(degs[1], degs[3])];
  if (baseline) {
    const b = baseline.degrees;
    incline = [incline[0] - inclineSeconds(b[0], b[2]), incline[1] - inclineSeconds(b[1], b[3])];
  }
  return {
    raws,
    vsLast,
    vsBase,
    incline,
    checkSum: [raws[0] + raws[2], raws[1] + raws[3]],
  };
}

const STORAGE_KEY = 'tiltweb.db.v1';

const DAMAGED_PREFIX = `${STORAGE_KEY}.damaged-`;

/**
 * Loads the stored data. Unreadable data is moved to a separate key first, so the next save cannot
 * overwrite it; when even that fails this throws, and the caller must not save.
 */
export function loadDb(storage = globalThis.localStorage) {
  let raw = null;
  try {
    raw = storage?.getItem(STORAGE_KEY);
  } catch {
    return emptyDb(); // storage unavailable: nothing can be overwritten either
  }
  if (!raw) return emptyDb();
  try {
    const data = JSON.parse(raw);
    if (!Array.isArray(data?.sites) || !Array.isArray(data?.measurements)) throw new Error('bad shape');
    return Object.assign(emptyDb(), data);
  } catch {
    storage.setItem(`${DAMAGED_PREFIX}${Date.now()}`, raw);
    storage.removeItem(STORAGE_KEY);
    return emptyDb();
  }
}

/** Keys of damaged data that was set aside by loadDb. */
export function damagedKeys(storage = globalThis.localStorage) {
  try {
    return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter((k) => k.startsWith(DAMAGED_PREFIX));
  } catch {
    return [];
  }
}

/**
 * Which calibration coefficients apply: 'instrument' (read on this connection), 'cached' (saved earlier
 * from the same serial number), 'unverified' (saved, but the serial number cannot be compared) or 'none'
 * (nothing usable; saved coefficients of a different instrument are never used).
 */
export function chooseCoefficients(live, serial, db) {
  if (live) return { source: 'instrument', value: live };
  if (!db.coefficients) return { source: 'none', value: null };
  if (serial && db.coefficientsSerial) {
    return serial === db.coefficientsSerial ? { source: 'cached', value: db.coefficients } : { source: 'none', value: null };
  }
  return { source: 'unverified', value: db.coefficients };
}

export function saveDb(db, storage = globalThis.localStorage) {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(db));
    return true;
  } catch {
    return false;
  }
}
