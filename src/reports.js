// Report layouts and imports (port of ReportBuilder and ReportImporter in Reports.swift).
import { Sheet, STYLE, colName } from './xlsx.js';
import { rocString, dayKey, parseRoc, excelSerialToIso, excelSerialToDateTime } from './dates.js';
import { degFromRaw } from './formula.js';
import {
  uid, baselineOf, pointBaseline, onDay, measurementDays, measurementRaws, measurementDegrees, compare,
} from './model.js';

/** Format 1 ("單日明細"): every point measured on `dayIso`, in the original Direction layout. */
export function dailyDetail(site, dayIso, db) {
  const sh = new Sheet(`${rocString(dayIso).replace(/\//g, '-')} 明細`);
  sh.widths = { 0: 12, 1: 9, 2: 9, 3: 13, 4: 13, 5: 11, 6: 11 };
  let r = 0;
  sh.text(r, 0, `${site.name}　量測日期 ${rocString(dayIso)}`, STYLE.bold);
  r += 2;
  let any = false;
  for (const p of site.points) {
    const m = onDay(db, p.id, dayIso);
    if (!m) continue;
    any = true;
    const raws = measurementRaws(m);
    const degs = measurementDegrees(m);
    const cmp = compare(raws, degs, null, pointBaseline(p));
    sh.text(r, 0, `${p.code}　${p.location}`, STYLE.bold);
    r++;
    ['Direction', 'Raw', 'Raw', 'deg', 'deg', 'Incline(")', 'CheckSum'].forEach((h, c) => sh.text(r, c, h, STYLE.header));
    r++;
    [['(1-3)', 0, 2], ['(2-4)', 1, 3]].forEach(([label, a, b], i) => {
      sh.text(r, 0, label, STYLE.box);
      sh.num(r, 1, raws[a]);
      sh.num(r, 2, raws[b]);
      sh.num(r, 3, degs[a], STYLE.decimal6);
      sh.num(r, 4, degs[b], STYLE.decimal6);
      sh.num(r, 5, cmp.incline[i]);
      sh.num(r, 6, cmp.checkSum[i]);
      r++;
    });
    r++;
  }
  if (!any) sh.text(2, 0, '這一天沒有量測紀錄');
  return sh;
}

/** Format 2 ("總表"): baseline in column "0", then one column pair per measurement day up to `upToIso`. */
export function summary(site, upToIso, db) {
  const sh = new Sheet(site.name || '總表');
  const upKey = dayKey(upToIso);
  const days = measurementDays(db, site).filter((d) => dayKey(d) <= upKey).sort();
  sh.widths = { 0: 8, 1: 22, 2: 5, 3: 5, 4: 9, 5: 9 };
  days.forEach((_, i) => {
    sh.widths[6 + i * 2] = 9;
    sh.widths[7 + i * 2] = 9;
  });
  sh.heights = { 0: 24, 1: 24, 2: 24 };

  sh.text(0, 0, '儀器\n編號', STYLE.header); sh.merge(0, 0, 2, 0, STYLE.header);
  sh.text(0, 1, '儀器位置\n──────\n初值建立日期', STYLE.header); sh.merge(0, 1, 2, 1, STYLE.header);
  sh.text(0, 2, '項 次', STYLE.header); sh.merge(0, 2, 0, 3, STYLE.header);
  sh.text(1, 2, '量測日期', STYLE.header); sh.merge(1, 2, 1, 3, STYLE.header);
  sh.text(2, 2, '軸向/備註', STYLE.header); sh.merge(2, 2, 2, 3, STYLE.header);
  sh.text(0, 4, '0', STYLE.header); sh.merge(0, 4, 0, 5, STYLE.header);
  sh.text(1, 4, '量測初值', STYLE.header); sh.merge(1, 4, 2, 5, STYLE.header);
  days.forEach((d, i) => {
    const c = 6 + i * 2;
    sh.text(0, c, String(i + 1), STYLE.header); sh.merge(0, c, 0, c + 1, STYLE.header);
    sh.text(1, c, rocString(d), STYLE.blueText); sh.merge(1, c, 1, c + 1, STYLE.blueText);
    sh.merge(2, c, 2, c + 1, STYLE.box);
  });

  let r = 3;
  for (const p of site.points) {
    const b = pointBaseline(p);
    sh.text(r, 0, p.code, STYLE.header); sh.merge(r, 0, r + 1, 0, STYLE.header);
    sh.text(r, 1, p.location, STYLE.greyText);
    sh.text(r + 1, 1, b ? rocString(b.date) : '', STYLE.greyText);
    sh.text(r, 2, '1', STYLE.box); sh.text(r, 3, '3', STYLE.box);
    sh.text(r + 1, 2, '2', STYLE.box); sh.text(r + 1, 3, '4', STYLE.box);
    if (b) {
      sh.num(r, 4, b.raws[0]); sh.num(r, 5, b.raws[2]);
      sh.num(r + 1, 4, b.raws[1]); sh.num(r + 1, 5, b.raws[3]);
    } else {
      for (const rr of [r, r + 1]) for (const c of [4, 5]) sh.text(rr, c, '', STYLE.number);
    }
    days.forEach((d, i) => {
      const c = 6 + i * 2;
      const m = onDay(db, p.id, d);
      if (m) {
        const x = measurementRaws(m);
        sh.num(r, c, x[0], STYLE.numberBlue); sh.num(r, c + 1, x[2], STYLE.numberBlue);
        sh.num(r + 1, c, x[1], STYLE.numberBlue); sh.num(r + 1, c + 1, x[3], STYLE.numberBlue);
      } else {
        for (const rr of [r, r + 1]) for (const cc of [c, c + 1]) sh.text(rr, cc, '', STYLE.numberBlue);
      }
    });
    sh.heights[r] = 22;
    sh.heights[r + 1] = 22;
    r += 2;
  }
  return sh;
}

const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));

function intOf(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? roundHalfAway(v) : null;
  if (typeof v !== 'string') return null;
  const t = v.trim().replace(/[−－]/g, '-');
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? roundHalfAway(n) : null;
}

function dateOf(v) {
  if (typeof v === 'number') return v > 20000 ? excelSerialToIso(v) : null;
  if (typeof v === 'string') return parseRoc(v);
  return null;
}

function findCell(cells, match) {
  const entries = [...cells.entries()]
    .map(([k, v]) => {
      const [r, c] = k.split(',').map(Number);
      return { r, c, v };
    })
    .sort((a, b) => a.r - b.r || a.c - b.c);
  return entries.find((e) => match(String(e.v).trim())) || null;
}

/**
 * Parses one sheet in the "彙整" layout: 測點, Date/Time, Direction, Raw, Raw, deg, deg, Incline, CheckSum,
 * with two rows ((1-3) and (2-4)) per measurement. The earliest measurement of a point is its 初值 only
 * when its Incline is 0 in both rows, so a file with later measurements alone never replaces a baseline.
 */
function parseDirectionLayout(sheet) {
  const { cells } = sheet;
  const dirHit = findCell(cells, (s) => s === 'Direction');
  if (!dirHit) return null;
  const rows = new Map();
  let maxRow = -1;
  for (const [k, v] of cells) {
    const [r, c] = k.split(',').map(Number);
    if (!rows.has(r)) rows.set(r, new Map());
    rows.get(r).set(c, v);
    maxRow = Math.max(maxRow, r);
  }
  const header = [...rows.get(dirHit.r).entries()].map(([c, v]) => [c, String(v).trim().toLowerCase()]).sort((a, b) => a[0] - b[0]);
  const columns = (match) => header.filter(([, t]) => match(t)).map(([c]) => c);
  const [codeCol] = columns((t) => t === '測點');
  const [dateCol] = columns((t) => t.startsWith('date'));
  const [inclineCol] = columns((t) => t.startsWith('incline'));
  const rawCols = columns((t) => t === 'raw');
  const degCols = columns((t) => t === 'deg');
  if (codeCol === undefined || dateCol === undefined || rawCols.length < 2) return null;

  const warnings = [];
  const byCode = new Map(); // code -> Map(ISO date -> set); keeps the order of the sheet
  for (let r = dirHit.r + 1; r <= maxRow; r++) {
    const row = rows.get(r);
    const code = String(row?.get(codeCol) ?? '').trim();
    if (!code) continue;
    const dir = /([12])\s*[-－]\s*([34])/.exec(String(row.get(dirHit.c) ?? ''));
    const rawDate = row.get(dateCol);
    const date = typeof rawDate === 'number' && rawDate > 20000 ? excelSerialToDateTime(rawDate) : dateOf(rawDate);
    if (!dir || !date) {
      warnings.push(`第 ${r + 1} 列（${code}）的日期或 Direction 看不懂，已略過`);
      continue;
    }
    if (!byCode.has(code)) byCode.set(code, new Map());
    const sets = byCode.get(code);
    if (!sets.has(date)) sets.set(date, { date, raws: Array(4).fill(null), degrees: Array(4).fill(null), inclines: [null, null] });
    const set = sets.get(date);
    const first = Number(dir[1]) - 1;
    [first, first + 2].forEach((pos, i) => {
      set.raws[pos] = intOf(row.get(rawCols[i]));
      const deg = row.get(degCols[i]);
      if (typeof deg === 'number') set.degrees[pos] = deg;
    });
    set.inclines[first] = row.get(inclineCol) ?? null;
  }

  const points = [];
  for (const [code, sets] of byCode) {
    const complete = [];
    for (const s of [...sets.values()].sort((a, b) => a.date.localeCompare(b.date))) {
      if (s.raws.some((x) => x === null)) {
        warnings.push(`${code} 在 ${rocString(s.date)} 的數據不完整，已略過`);
        continue;
      }
      if (s.degrees.some((x) => x === null)) s.degrees = null;
      complete.push(s);
    }
    if (!complete.length) continue;
    const base = complete[0].inclines.every((x) => x === 0) ? complete.shift() : null;
    if (!base) warnings.push(`${code} 沒有初值（最早一次的 Incline 不是 0），只匯入量測`);
    else if (!complete.length) warnings.push(`${code} 只有初值，沒有後續量測`);
    points.push({
      code,
      location: '',
      baselineDate: base?.date ?? null,
      baselineRaws: base?.raws ?? null,
      baselineDegrees: base?.degrees ?? null,
      measurements: complete.map(({ date, raws, degrees }) => ({ date, raws, degrees })),
    });
  }
  return { sheetName: sheet.name, points, warnings };
}

/** Parses one sheet in the summary ("量測初值") or "彙整" layout. Returns null when neither is found. */
export function parseImport(sheet) {
  const { cells } = sheet;
  const val = (r, c) => cells.get(`${r},${c}`);
  const txt = (r, c) => {
    const v = val(r, c);
    return v === undefined ? '' : String(v).trim();
  };
  let maxRow = -1;
  let maxCol = -1;
  for (const k of cells.keys()) {
    const [r, c] = k.split(',').map(Number);
    maxRow = Math.max(maxRow, r);
    maxCol = Math.max(maxCol, c);
  }
  const hit = findCell(cells, (s) => s.includes('量測初值'));
  if (!hit) return parseDirectionLayout(sheet);
  const headerRow = hit.r;
  const baseCol = hit.c;
  const codeHit = findCell(cells, (s) => s.includes('編號'));
  const locHit = findCell(cells, (s) => s.includes('位置'));
  const codeCol = codeHit ? codeHit.c : 0;
  const locCol = locHit ? locHit.c : codeCol + 1;
  const axisCol = Math.max(0, baseCol - 2);

  const warnings = [];
  const dateCols = [];
  for (let c = baseCol + 2; c <= maxCol; c += 2) {
    const d = dateOf(val(headerRow, c)) || dateOf(val(headerRow - 1, c));
    if (d) dateCols.push({ col: c, date: d });
    else if (txt(headerRow, c)) warnings.push(`第 ${colName(c)} 欄的日期「${txt(headerRow, c)}」看不懂，已略過`);
  }

  const points = [];
  let r = headerRow + 1;
  while (r <= maxRow) {
    const code = txt(r, codeCol);
    const axis = txt(r, axisCol);
    const isStart = code !== '' && (axis === '1' || axis === '') && !code.includes('編號');
    if (!isStart) {
      r++;
      continue;
    }
    const location = txt(r, locCol);
    const baselineDate = dateOf(val(r + 1, locCol));
    // positions 1, 2, 3, 4
    const b = [intOf(val(r, baseCol)), intOf(val(r + 1, baseCol)), intOf(val(r, baseCol + 1)), intOf(val(r + 1, baseCol + 1))];
    const baselineRaws = b.every((x) => x !== null) ? b : null;
    if (!baselineRaws) warnings.push(`${code} 的量測初值不完整`);
    const measurements = [];
    for (const { col, date } of dateCols) {
      const v = [intOf(val(r, col)), intOf(val(r + 1, col)), intOf(val(r, col + 1)), intOf(val(r + 1, col + 1))];
      if (v.every((x) => x !== null)) measurements.push({ date, raws: v });
      else if (v.some((x) => x !== null)) warnings.push(`${code} 在 ${rocString(date)} 的數據不完整，已略過`);
    }
    points.push({
      code,
      location,
      baselineDate: baselineDate ?? null,
      baselineRaws,
      measurements,
    });
    r += 2;
  }
  return { sheetName: sheet.name, points, warnings };
}

/** Merges a parsed report into the site (points matched by instrument number). Returns a summary. */
export function applyImport(db, site, parsed) {
  const sum = { newPoints: 0, updatedPoints: 0, baselinesChanged: 0, measurementsAdded: 0, skippedDuplicates: 0 };
  for (const ip of parsed.points) {
    let point = site.points.find((p) => p.code === ip.code);
    if (point) {
      sum.updatedPoints++;
    } else {
      point = { id: uid(), code: ip.code, location: '', baselines: [] };
      site.points.push(point);
      sum.newPoints++;
    }
    if (ip.location) point.location = ip.location;
    if (ip.baselineRaws) {
      const date = ip.baselineDate || new Date().toISOString();
      const cur = pointBaseline(point);
      if (!cur || cur.raws.join() !== ip.baselineRaws.join() || dayKey(cur.date) !== dayKey(date)) {
        point.baselines.push(baselineOf(ip.baselineRaws, date, 'imported', ip.baselineDegrees));
        sum.baselinesChanged++;
      }
    }
    for (const im of ip.measurements) {
      if (onDay(db, point.id, im.date)) {
        sum.skippedDuplicates++;
        continue;
      }
      db.measurements.push({
        id: uid(),
        pointId: point.id,
        date: im.date,
        readings: im.raws.map((raw, i) => ({ raw, degrees: im.degrees ? im.degrees[i] : degFromRaw(raw) })),
        serial: null,
        imported: true,
      });
      sum.measurementsAdded++;
    }
  }
  return sum;
}
