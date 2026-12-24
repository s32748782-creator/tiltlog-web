// Protocol, codec, formula, dates, xlsx and report tests. Expected values are the ones
// the native Swift test suite checks (27 tests passing on the cloud Mac build).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import {
  hexToBytes, bytesToHex, crc16, CMD, withCrc, crcValid, FrameAssembler, decodeRealData, decodeSerial,
  writeCoefficientCmd, decodeCoefficientFields,
} from '../src/protocol.js';
import { decodeHex, decodeField, encodeInput } from '../src/codec.js';
import { degreesFromSensor, rawOf, rawInt, IDENTITY, inclineSeconds, Stability, degFromRaw } from '../src/formula.js';
import { parseRoc, rocString, dayKey, excelSerialToIso } from '../src/dates.js';
import { crc32, writeXlsx, readXlsx, inflateRaw } from '../src/xlsx.js';
import { emptyDb, baselineOf, measurementRaws, compare, pointBaseline, onDay, lastBefore, measurementDays, loadDb, damagedKeys, chooseCoefficients } from '../src/model.js';
import { dailyDetail, summary, parseImport, applyImport } from '../src/reports.js';

const enc = new TextEncoder();
const hex = (b, sep = ' ') => bytesToHex(b, sep);

// ---------- protocol ----------

test('command frames match the original Constants and CRC', () => {
  assert.equal(hex(CMD.realData), '01 03 00 00 00 08 44 0C');
  assert.equal(hex(CMD.serial), '01 03 00 05 00 02 D4 0A');
  assert.equal(hex(CMD.coeffFirst), '01 03 01 00 00 0A C4 31');
  assert.equal(hex(CMD.coeffSecond), '01 03 01 05 00 06 D4 35');
  assert.equal(crc16([1, 3, 0, 0, 0, 8]), 0x0c44);
  assert.equal(hexToBytes('01 03 00').length, 3);
  assert.equal(hexToBytes('0G'), null);
});

function floatBytes(f) {
  const dv = new DataView(new ArrayBuffer(4));
  dv.setFloat32(0, f);
  return [dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)];
}

/** Reply laid out like the instrument: each float is stored word-swapped (C D A B). */
function realDataFrame(values) {
  const body = [1, 3, 0x10];
  for (const v of values) {
    const x = floatBytes(v);
    body.push(x[2], x[3], x[0], x[1]);
  }
  return withCrc(body);
}

test('real-data reply decodes the four floats', () => {
  const frame = realDataFrame([0.2394, 24.5, -0.1137, 24.25]);
  const d = decodeRealData(frame);
  assert.equal(d.angleA, Math.fround(0.2394));
  assert.equal(d.tempA, Math.fround(24.5));
  assert.equal(d.angleB, Math.fround(-0.1137));
  assert.equal(d.tempB, Math.fround(24.25));
});

test('real-data reply with a bad CRC is rejected', () => {
  const frame = realDataFrame([1, 2, 3, 4]);
  frame[5] ^= 0xff;
  assert.equal(decodeRealData(frame), null);
});

test('frame assembler joins chunks and drops garbage before the address byte', () => {
  const frame = realDataFrame([1, 2, 3, 4]);
  const asm = new FrameAssembler();
  assert.equal(asm.feed([0x7f, 0x00, ...frame.slice(0, 20)]), null);
  assert.deepEqual([...asm.feed(frame.slice(20))], [...frame]);
  assert.equal(asm.buf.length, 0);
});

test('frame assembler accepts a reply whose byte count does not match its length', () => {
  const body = [1, 3, 0x14, ...new Array(35).fill(0)];
  const frame = withCrc(body);
  const asm = new FrameAssembler();
  assert.equal(asm.feed(frame.slice(0, 20)), null);
  assert.deepEqual([...asm.feed(frame.slice(20))], [...frame]);
});

test('serial number is bytes 3..6 as an integer', () => {
  const frame = withCrc([1, 3, 4, 1, 0x42, 0x1d, 0x4f]);
  assert.equal(decodeSerial(frame), String(0x01421d4f));
});

test('write-coefficient command has the original layout', () => {
  const cmd = writeCoefficientCmd(2, [0, 1, 0, 2, 0x10, 0, 0]);
  assert.deepEqual([...cmd.slice(0, 13)], [1, 0x15, 1, 2, 0, 1, 0, 1, 0, 2, 0x10, 0, 0]);
  assert.equal(crcValid(cmd), true);
});

test('coefficient fields are split into 7-byte groups', () => {
  const frame = withCrc([1, 3, 0x14, ...Array.from({ length: 35 }, (_, i) => i)]);
  const fields = decodeCoefficientFields(frame, 5);
  assert.equal(fields.length, 5);
  assert.deepEqual([...fields[1]], [7, 8, 9, 10, 11, 12, 13]);
});

// ---------- codec ----------

test('coefficient text forms match the original app', () => {
  assert.deepEqual(decodeHex('00010002100000'), { value: 1.00021, text: '1.00021E0' });
  const neg = decodeHex('01012345670105');
  assert.equal(neg.text, '-1.234567E-5');
  assert.ok(Math.abs(neg.value - -1.234567e-5) < 1e-15);
  assert.equal(decodeField(hexToBytes('00010002100000')).text, '1.00021E0');
});

test('encoding keeps the user form and avoids truncation', () => {
  assert.equal(hex(encodeInput('1.00021'), ''), '00010002100000');
  assert.equal(hex(encodeInput('-1.234567E-5'), ''), '01012345670105');
  assert.equal(hex(encodeInput('0'), ''), '00000000000000');
  assert.equal(hex(encodeInput('0.0000012'), ''), '00012000000106');
  assert.ok(Math.abs(decodeField(encodeInput('12345')).value - 12345) < 1e-9);
  assert.throws(() => encodeInput('abc'));
  assert.throws(() => encodeInput('   '));
});

test('coefficients round-trip through the codec', () => {
  for (const v of [0.0012, -0.000034, 1.00021, 0.99987, -0.0008, 3.5e-7, 25.123456, -9.87654e-3]) {
    const back = decodeField(encodeInput(String(v))).value;
    assert.ok(Math.abs(back - v) <= Math.abs(v) * 1e-6, `value ${v}`);
  }
});

// ---------- formula ----------

test('degrees, raw and incline match the native formulas', () => {
  const deg = degreesFromSensor(0.5, 'A', IDENTITY);
  assert.ok(Math.abs(deg - 3.6) < 1e-9);
  assert.ok(Math.abs(rawOf(3.6) - 1569.7629882328345) < 1e-6);
  assert.equal(rawInt(3.6), 1569);
  assert.equal(rawInt(-3.6), -1569);
  assert.equal(inclineSeconds(1.107225, -1.08802), 3951);
  assert.ok(Math.abs(degFromRaw(747) - 1.7123) < 1e-3);
});

test('stability needs the repeat count, then tolerates small changes', () => {
  const s = new Stability(3);
  assert.equal(s.feed(1.0), false);
  assert.equal(s.feed(1.0), false);
  assert.equal(s.feed(1.0), false);
  assert.equal(s.feed(1.0), true);
  assert.equal(s.feed(1.001), true);
  assert.equal(s.feed(1.02), false);
  assert.equal(Stability.forSensitivity(2).required, 4);
  assert.equal(Stability.forSensitivity(9).required, 11);
});

// ---------- dates ----------

test('Minguo dates parse and print like the reports', () => {
  assert.equal(rocString(parseRoc('115/11/19')), '115/11/19');
  assert.equal(rocString(parseRoc('89/09/02')), '89/9/2');
  assert.equal(dayKey(parseRoc('2026/1/5')), '2026-01-05');
  assert.equal(rocString(excelSerialToIso(44979)), '112/2/22');
  assert.equal(parseRoc('abc'), null);
  assert.equal(parseRoc('115/13/1'), null);
});

// ---------- xlsx ----------

test('CRC32 and deflate decoding', async () => {
  assert.equal(crc32(enc.encode('123456789')), 0xcbf43926);
  const text = Buffer.from('傾斜量測 TiltLog 測點 P1 初值 747 / -736 '.repeat(60));
  const packed = zlib.deflateRawSync(text);
  const out = await inflateRaw(new Uint8Array(packed));
  assert.equal(Buffer.from(out).toString(), text.toString());
});

test('xlsx written by the app reads back with the same cells', async () => {
  const sh = new (await import('../src/xlsx.js')).Sheet('測試');
  sh.text(0, 0, 'Direction', 1);
  sh.num(1, 1, -734);
  sh.num(1, 2, 1.723717, 7);
  sh.text(2, 0, 'a & b <c>');
  const sheets = await readXlsx(writeXlsx([sh]));
  assert.equal(sheets.length, 1);
  assert.equal(sheets[0].name, '測試');
  assert.equal(sheets[0].cells.get('0,0'), 'Direction');
  assert.equal(sheets[0].cells.get('1,1'), -734);
  assert.ok(Math.abs(sheets[0].cells.get('1,2') - 1.723717) < 1e-9);
  assert.equal(sheets[0].cells.get('2,0'), 'a & b <c>');
});

// ---------- model and reports ----------

/** Same sample as the Swift ReportTests: P1 and P1-1 from the user's report. */
function sampleDb() {
  const db = emptyDb();
  const p1 = {
    id: 'p1', code: 'P1', location: '第1號排砂道右側',
    baselines: [baselineOf([747, -877, -736, 816], parseRoc('89/09/02'), 'imported')],
  };
  const p11 = {
    id: 'p11', code: 'P1-1', location: '第2號排砂道左側',
    baselines: [baselineOf([392, 445, -386, -373], parseRoc('115/1/19'), 'imported')],
  };
  const site = { id: 's1', name: 'OO水庫', points: [p1, p11] };
  db.sites.push(site);
  const meas = (pointId, iso, raws) => ({
    id: `${pointId}-${iso}`, pointId, date: iso,
    readings: raws.map((raw) => ({ raw, degrees: degFromRaw(raw) })), serial: null, imported: false,
  });
  db.measurements.push(
    meas('p1', parseRoc('112/2/22'), [750, -876, -735, 818]),
    meas('p11', parseRoc('112/2/22'), [392, 445, -383, -371]),
    meas('p1', parseRoc('115/11/19'), [752, -875, -734, 819]),
  );
  return { db, site };
}

test('comparison: differences against last and baseline', () => {
  const { db, site } = sampleDb();
  const p1 = site.points[0];
  const last = lastBefore(db, 'p1', parseRoc('115/11/19'));
  assert.equal(measurementRaws(last).join(), '750,-876,-735,818');
  const cur = onDay(db, 'p1', parseRoc('115/11/19'));
  const cmp = compare(measurementRaws(cur), cur.readings.map((r) => r.degrees), measurementRaws(last), pointBaseline(p1));
  assert.deepEqual(cmp.vsLast, [2, 1, 1, 1]);
  assert.deepEqual(cmp.vsBase, [5, 2, 2, 3]);
  assert.deepEqual(cmp.checkSum, [18, -56]);
});

test('daily detail has the original Direction layout', () => {
  const { db, site } = sampleDb();
  const sh = dailyDetail(site, parseRoc('115/11/19'), db);
  assert.equal(sh.get(2, 0).text, 'P1　第1號排砂道右側');
  assert.equal(sh.get(3, 5).text, 'Incline(")');
  assert.equal(sh.get(4, 0).text, '(1-3)');
  assert.equal(sh.get(4, 1).num, 752);
  assert.equal(sh.get(4, 2).num, -734);
  assert.equal(sh.get(4, 5).num, 13);
  assert.equal(sh.get(4, 6).num, 18);
  assert.equal(sh.get(5, 1).num, -875);
  assert.equal(sh.get(5, 5).num, -4);
  assert.equal(sh.get(5, 6).num, -56);
  assert.equal(sh.get(7, 0), undefined);
});

test('summary layout, xlsx round trip and import restore the same data', async () => {
  const { db, site } = sampleDb();
  const sh = summary(site, parseRoc('115/11/19'), db);
  assert.equal(sh.get(1, 4).text, '量測初值');
  assert.equal(sh.get(1, 6).text, '112/2/22');
  assert.equal(sh.get(1, 8).text, '115/11/19');
  assert.equal(sh.get(3, 0).text, 'P1');
  assert.equal(sh.get(3, 4).num, 747);
  assert.equal(sh.get(3, 5).num, -736);
  assert.equal(sh.get(4, 4).num, -877);
  assert.equal(sh.get(4, 5).num, 816);
  assert.equal(sh.get(3, 6).num, 750);
  assert.equal(sh.get(4, 6).num, -876);

  const sheets = await readXlsx(writeXlsx([sh]));
  const parsed = parseImport(sheets[0]);
  assert.equal(parsed.points.length, 2);
  const p1 = parsed.points[0];
  assert.equal(p1.code, 'P1');
  assert.equal(p1.location, '第1號排砂道右側');
  assert.deepEqual(p1.baselineRaws, [747, -877, -736, 816]);
  assert.equal(rocString(p1.baselineDate), '89/9/2');
  assert.equal(p1.measurements.length, 2);
  assert.deepEqual(p1.measurements[1].raws, [752, -875, -734, 819]);
  assert.equal(parsed.points[1].measurements.length, 1);

  const target = { id: 'x', name: 'OO水庫', points: [] };
  const target_db = emptyDb();
  const s = applyImport(target_db, target, parsed);
  assert.equal(s.newPoints, 2);
  assert.equal(s.measurementsAdded, 3);
  assert.equal(target.points[0].baselines[0].raws.join(), '747,-877,-736,816');
  assert.equal(measurementDays(target_db, target).length, 2);
});

test('importing the same report twice does not duplicate measurements', async () => {
  const { db, site } = sampleDb();
  const parsed = parseImport((await readXlsx(writeXlsx([summary(site, parseRoc('115/11/19'), db)])))[0]);
  const target = { id: 'x', name: 'OO水庫', points: [] };
  const target_db = emptyDb();
  applyImport(target_db, target, parsed);
  const again = applyImport(target_db, target, parsed);
  assert.equal(again.measurementsAdded, 0);
  assert.equal(again.skippedDuplicates, 3);
});

test('a sheet without the 量測初值 header is not a summary report', () => {
  assert.equal(parseImport({ name: 'x', cells: new Map([['0,0', 'hello']]) }), null);
});

// The "彙整" layout: one row per direction, 初值 first (Incline 0), dates with a time of day.
function directionSheet(rows) {
  const cells = new Map();
  const all = [['測點', 'Date/Time', 'Direction', 'Raw', 'Raw', 'deg', 'deg', "Incline('')", 'CheckSum'], ...rows];
  all.forEach((row, r) => row.forEach((v, c) => v !== null && cells.set(`${r},${c}`, v)));
  return { name: '彙整', cells };
}
const BASE_ROWS = [
  ['A1', 46315.402511574, '(1-3)', 100, -90, 0.2295, -0.2065, 0, 10],
  ['A1', 46315.402511574, '(2-4)', 200, -195, 0.4588, -0.4471, 0, 5],
];
const NEXT_ROWS = [
  ['A1', 46344.376620370, '(1-3)', 98, -92, 0.2252, -0.2111, 0.54, 6],
  ['A1', 46344.376620370, '(2-4)', 197, -196, 0.4519, -0.4499, -7.38, 1],
];

test('the 彙整 layout imports the baseline and later measurements with time and deg', () => {
  const parsed = parseImport(directionSheet([
    ...BASE_ROWS, ...NEXT_ROWS,
    ['A2', 46315.5, '(1-3)', 1, 2, 0.1, 0.2, 0, 3],
    ['A2', 46315.5, '(2-4)', 3, 4, 0.3, 0.4, 0, 7],
    [null, null, null, null, null, null, null, null, 0],
  ]));
  assert.deepEqual(parsed.points.map((p) => p.code), ['A1', 'A2']);
  const db = emptyDb();
  const site = { id: 's', name: 'x', points: [] };
  const sum = applyImport(db, site, parsed);
  assert.equal(sum.newPoints, 2);
  assert.equal(sum.measurementsAdded, 1);
  const b = pointBaseline(site.points[0]);
  assert.deepEqual(b.raws, [100, 200, -90, -195]);
  assert.deepEqual(b.degrees, [0.2295, 0.4588, -0.2065, -0.4471]);
  assert.equal(b.date, '2026-10-20T01:39:37.000Z');
  assert.equal(db.measurements[0].date, '2026-11-18T01:02:20.000Z');
  assert.deepEqual(measurementRaws(db.measurements[0]), [98, 197, -92, -196]);
  assert.deepEqual(db.measurements[0].readings.map((r) => r.degrees), [0.2252, 0.4519, -0.2111, -0.4499]);
  assert.ok(parsed.warnings.some((w) => w.includes('A2') && w.includes('只有初值')));

  const again = applyImport(db, site, parsed);
  assert.equal(again.baselinesChanged, 0);
  assert.equal(again.measurementsAdded, 0);
});

test('a 彙整 sheet with only later measurements keeps the existing baseline', () => {
  const db = emptyDb();
  const site = { id: 's', name: 'x', points: [] };
  applyImport(db, site, parseImport(directionSheet(BASE_ROWS)));
  const later = parseImport(directionSheet(NEXT_ROWS));
  assert.equal(later.points[0].baselineRaws, null);
  const sum = applyImport(db, site, later);
  assert.equal(sum.baselinesChanged, 0);
  assert.equal(sum.measurementsAdded, 1);
  assert.deepEqual(pointBaseline(site.points[0]).raws, [100, 200, -90, -195]);
});

test('a 彙整 measurement with a missing direction is reported and skipped', () => {
  const parsed = parseImport(directionSheet([...BASE_ROWS, NEXT_ROWS[0]]));
  assert.equal(parsed.points[0].measurements.length, 0);
  assert.ok(parsed.warnings.some((w) => w.includes('不完整')));
});

function fakeStorage(entries = {}, full = false) {
  const m = new Map(Object.entries(entries));
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i],
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => { if (full) throw new Error('quota'); m.set(k, v); },
    removeItem: (k) => m.delete(k),
  };
}

test('unreadable stored data is set aside, never overwritten', () => {
  for (const bad of ['{"sites":[', '{"sites":{}}', 'null']) {
    const st = fakeStorage({ 'tiltweb.db.v1': bad });
    assert.deepEqual(loadDb(st), emptyDb());
    const keys = damagedKeys(st);
    assert.equal(keys.length, 1);
    assert.equal(st.getItem(keys[0]), bad);
  }
  const full = fakeStorage({ 'tiltweb.db.v1': 'oops' }, true);
  assert.throws(() => loadDb(full));
  assert.equal(full.getItem('tiltweb.db.v1'), 'oops');
});

test('saved coefficients are only trusted for the same instrument', () => {
  const c = { a: [0, 0, 1, 0], b: [0, 0, 1, 0] };
  const db = { ...emptyDb(), coefficients: c, coefficientsSerial: '1' };
  assert.equal(chooseCoefficients(c, '2', db).source, 'instrument');
  assert.equal(chooseCoefficients(null, '1', db).source, 'cached');
  assert.deepEqual(chooseCoefficients(null, '2', db), { source: 'none', value: null });
  assert.equal(chooseCoefficients(null, null, db).source, 'unverified');
  assert.equal(chooseCoefficients(null, '1', { ...db, coefficientsSerial: null }).source, 'unverified');
  assert.equal(chooseCoefficients(null, '1', emptyDb()).source, 'none');
});
