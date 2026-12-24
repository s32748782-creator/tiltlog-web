// Screens of the web version, laid out like the iOS app (SwiftUI): HomeView, ScanView, PointPickerView,
// SurveyView, ReviewView, PointsView, PointEditView, RecordsView, PointHistoryView, ExportView,
// ImportView, SettingsView, CoefficientsView and ConnectionLogView.
import {
  loadDb, saveDb, emptyDb, uid, pointBaseline, baselineOf, lastBefore, onDay,
  pointMeasurements, measurementDays, compare, measurementRaws, measurementDegrees,
  damagedKeys, chooseCoefficients,
} from './model.js';
import { TiltLink } from './ble.js';
import { CMD, decodeRealData, writeCoefficientCmd, isWriteAck } from './protocol.js';
import { degreesFromSensor, rawInt, IDENTITY, Stability } from './formula.js';
import { encodeInput } from './codec.js';
import { rocString, parseRoc, dayKey } from './dates.js';
import { dailyDetail, summary, parseImport, applyImport } from './reports.js';
import { readXlsx, writeXlsx } from './xlsx.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const nowIso = () => new Date().toISOString();
const signed = (v) => (v > 0 ? `+${v}` : `${v}`);

// ---------------------------------------------------------------- settings
const SETTINGS_KEY = 'tiltweb.settings';
function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || {};
  } catch {
    return {};
  }
}
const settings = {
  axisMode: 1, sensitivity: 2, threshold: 10, inclineThreshold: 20, decimals: 4, linkCode: '123456', beep: true, showAll: false, siteId: null,
  ...readJson(SETTINGS_KEY),
};
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage unavailable: settings last until the page closes
  }
}

// ---------------------------------------------------------------- state
let db;
let saveBlocked = false;      // damaged data could not be set aside: never overwrite it
let unsaved = false;          // the last save failed: the data on screen exists only in this page
try {
  db = loadDb();
} catch {
  db = emptyDb();
  saveBlocked = true;
}
let stack = [{ id: 'home' }];
let sheet = null;
let M = null;                 // active measurement
let conn = { state: 'idle', info: '' };
let wakeLock = null;
let audio = null;
let backupMsg = '';
const logLines = [];

const currentSite = () => db.sites.find((s) => s.id === settings.siteId) || db.sites[0] || null;
const findPoint = (pid) => currentSite()?.points.find((p) => p.id === pid) || null;
const coefficientsNow = () => chooseCoefficients(link.coefficients, link.serial, db);
const COEF_WARNING = {
  none: '尚未讀到這台儀器的校正係數，Deg/Raw 只是未校正值。',
  unverified: '沒有讀到校正係數，目前沿用先前儲存的係數，無法確認是不是這台儀器的。',
};

function persist() {
  const ok = !saveBlocked && saveDb(db);
  if (!ok) {
    log('無法寫入瀏覽器儲存空間（私密模式或容量不足），請立刻匯出備份');
    if (!unsaved) alert('資料沒有存進手機！\n目前的資料只留在這個畫面，關閉或重新整理就會消失。請立刻到「設定」匯出備份。');
  }
  unsaved = !ok;
  return ok;
}

// Recorded positions of unfinished measurements, by point, so leaving the screen or a reload loses nothing.
const DRAFT_KEY = 'tiltweb.drafts';
function writeDrafts(change) {
  const today = dayKey(nowIso());
  const drafts = Object.fromEntries(Object.entries(readJson(DRAFT_KEY)).filter(([, d]) => dayKey(d.date) === today));
  change(drafts);
  try {
    localStorage.setItem(DRAFT_KEY, JSON.stringify(drafts));
  } catch {
    log('無法暫存量測中的位置，請量完再離開這個畫面');
  }
}
function draftOf(pid) {
  const d = readJson(DRAFT_KEY)[pid];
  return d && dayKey(d.date) === dayKey(nowIso()) ? d : null;
}
const clearDraft = (pid) => writeDrafts((all) => delete all[pid]);

function log(line) {
  const t = new Date().toLocaleTimeString('en-GB', { hour12: false });
  logLines.push(`${t}  ${line}`);
  if (logLines.length > 400) logLines.shift();
  if (top().id === 'log' && !sheet) renderScreen();
}

// ---------------------------------------------------------------- icons and building blocks
const svg = (inner) =>
  `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
const ICON = {
  scope: svg('<circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="1.4"/><path d="M12 2.5v4M12 17.5v4M2.5 12h4M17.5 12h4"/>'),
  pin: svg('<path d="M12 21s-6.5-5.8-6.5-10.5a6.5 6.5 0 0 1 13 0C18.5 15.2 12 21 12 21z"/><circle cx="12" cy="10.5" r="2.2"/>'),
  chart: svg('<rect x="5" y="3" width="14" height="18" rx="2.5"/><path d="M9 17v-3M12 17v-6M15 17v-4"/>'),
  gear: svg('<circle cx="12" cy="12" r="3.2"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M5.5 18.5l1.8-1.8M16.7 7.3l1.8-1.8"/>'),
  share: svg('<path d="M12 3.5v11M8 7.5l4-4 4 4"/><path d="M7 11H5.5v9h13v-9H17"/>'),
  antenna: svg('<circle cx="12" cy="10" r="1.6"/><path d="M12 11.6V21M8.6 6.6a4.8 4.8 0 0 0 0 6.8M15.4 6.6a4.8 4.8 0 0 1 0 6.8M5.8 3.8a8.8 8.8 0 0 0 0 12.4M18.2 3.8a8.8 8.8 0 0 1 0 12.4"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
};
const CHEV = '<svg class="chev" viewBox="0 0 8 13" aria-hidden="true"><path d="M1.5 1.5 6.5 6.5 1.5 11.5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const BACK = '<svg class="backchev" viewBox="0 0 12 20" aria-hidden="true"><path d="M10 2 2 10l8 8" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CHECK = '<svg class="check" viewBox="0 0 16 13" aria-hidden="true"><path d="M1.5 7 6 11.5 14.5 1.5" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

const dataAttrs = (o) =>
  Object.entries(o)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([k, v]) => ` data-${k}="${esc(v)}"`)
    .join('');

function section({ header = '', footer = '', body = '', plain = false }) {
  return `<section class="sec">${header ? `<div class="sec-h">${header}</div>` : ''}<div class="group${plain ? ' plain' : ''}">${body}</div>${footer ? `<div class="sec-f">${footer}</div>` : ''}</section>`;
}
const textCell = (html, cls = '') => `<div class="cell ${cls}">${html}</div>`;
const valueCell = (label, value) => `<div class="cell"><span class="grow">${label}</span><span class="val">${value}</span></div>`;
const buttonCell = (text, act, data = {}, { red = false, disabled = false } = {}) =>
  `<button class="cell btn${red ? ' red' : ''}" data-act="${act}"${dataAttrs(data)} ${disabled ? 'disabled' : ''}>${text}</button>`;
const navCell = (title, act, data = {}, detail = '') =>
  `<button class="cell" data-act="${act}"${dataAttrs(data)}><span class="grow">${title}</span>${detail}${CHEV}</button>`;
const menuRow = (icon, title, subtitle, screen) =>
  `<button class="cell ic" data-act="push" data-screen="${screen}"><span class="ic-wrap">${ICON[icon]}</span><span class="grow"><span class="headline">${title}</span><span class="cap">${subtitle}</span></span>${CHEV}</button>`;
const segmented = (act, options, value) =>
  `<div class="seg">${options.map(([v, t]) => `<button class="${String(v) === String(value) ? 'on' : ''}" data-act="${act}" data-v="${v}">${t}</button>`).join('')}</div>`;
const pickerCell = (label, key, options, value) =>
  `<label class="cell"><span class="grow">${label}</span><select class="picker" data-change="set" data-key="${key}">${options.map(([v, t]) => `<option value="${v}" ${String(v) === String(value) ? 'selected' : ''}>${t}</option>`).join('')}</select></label>`;

function diff(v) {
  if (v === null || v === undefined) return '<span class="diff none">—</span>';
  return `<span class="diff${Math.abs(v) >= settings.threshold ? ' hot' : ''}">${signed(v)}</span>`;
}

/** Incline change against the baseline, in arc-seconds. */
const inclineDiff = (v) => `<span class="diff${Math.abs(v) >= settings.inclineThreshold ? ' hot' : ''}">${signed(v)}</span>`;

function badge() {
  const color = conn.state === 'ready' ? 'green' : conn.state === 'connecting' ? 'orange' : '';
  const text = {
    ready: link.device?.name || '已連線',
    connecting: `連線中：${conn.info || '儀器'}`,
    failed: conn.info || '連線失敗',
    idle: '未連線',
  }[conn.state] || '未連線';
  return `<span class="badge"><span class="dot ${color}"></span><span class="foot">${esc(text)}</span></span>`;
}

function pointRow(p, act, { measured = false } = {}) {
  const b = pointBaseline(p);
  const base = b
    ? `<span class="cap mono">初值 ${rocString(b.date)} · ${b.raws[0]} / ${b.raws[2]} · ${b.raws[1]} / ${b.raws[3]}</span>`
    : '<span class="cap orange">尚未設定初值</span>';
  return `<button class="cell" data-act="${act}" data-pid="${p.id}"><span class="grow"><span class="line"><span class="headline">${esc(p.code)}</span><span class="subhead sub ellip">${esc(p.location)}</span></span>${base}</span>${measured ? '<span class="tag green">✓ 已量</span>' : ''}${CHEV}</button>`;
}

// ---------------------------------------------------------------- Bluetooth
const link = new TiltLink({ log, onState: (state, info) => setConn(state, info) });

function setConn(state, info) {
  conn = { state, info };
  if (state === 'idle' || state === 'failed') releaseAwake();
  if (state === 'ready' && sheet?.id === 'scan') sheet = null;
  refresh();
}

/** What Bluetooth interface the browser (or a Safari extension) provides, for the connection log. */
function apiReport() {
  const ua = (navigator.userAgent.match(/(iPhone OS|CPU OS|Android|Windows NT|Mac OS X)[ _0-9.]*/) || [''])[0].replace(/_/g, '.');
  return `藍牙介面：navigator.bluetooth ${navigator.bluetooth ? '有' : '沒有'}；navigator.webble ${'webble' in navigator ? '有' : '沒有'}（${ua || navigator.userAgent.slice(0, 40)}）`;
}

async function connectClicked() {
  log(apiReport());
  if (!TiltLink.supported()) {
    log('這個瀏覽器沒有藍牙功能。iPhone 請用 Bluefy，或在 Safari 開啟 Beacio / WebBLE 擴充功能後重新整理。');
    setConn('failed', '這個瀏覽器沒有藍牙功能');
    return;
  }
  link.linkCode = settings.linkCode || '123456';
  try {
    await link.connect({ showAll: settings.showAll });
  } catch (e) {
    log(`連線失敗：${e.message}`);
    setConn('failed', e.name === 'NotFoundError' ? '未選擇儀器' : `無法連線：${e.message}`);
    return;
  }
  if (link.coefficients) {
    db.coefficients = link.coefficients;
    db.coefficientsSerial = link.serial;
    persist();
  }
  keepAwake();
  refresh();
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && link.connected) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {
    log(`無法讓螢幕保持亮著：${e.message}`);
  }
}

function releaseAwake() {
  try {
    wakeLock?.release();
  } catch {
    // already released
  }
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && link.connected) keepAwake();
});

// ---------------------------------------------------------------- measurement (SurveyView)
const placementCount = (axisMode) => (axisMode === 2 ? 2 : 4);

/** Which positions (0-based) a placement fills, and from which axis (SurveyPlan). */
function slotsFor(axisMode, p) {
  if (axisMode === 2) return p === 0 ? [{ pos: 0, axis: 'A' }, { pos: 1, axis: 'B' }] : [{ pos: 2, axis: 'A' }, { pos: 3, axis: 'B' }];
  return [{ pos: p, axis: 'A' }];
}

function placementTitle(axisMode, p) {
  if (axisMode === 2) return p === 0 ? '正向（1、2）' : '轉 180°（3、4）';
  return `位置 ${p + 1}`;
}

function resetDets() {
  M.dets = { A: Stability.forSensitivity(settings.sensitivity), B: Stability.forSensitivity(settings.sensitivity) };
  M.stable = false;
  M.live = [null, null, null, null];
}

function ensureAudio() {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
  } catch {
    audio = null;
  }
}

function beep() {
  if (!settings.beep || !audio) return;
  try {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.frequency.value = 1320;
    g.gain.value = 0.12;
    o.connect(g);
    g.connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + 0.12);
  } catch {
    // sound is optional
  }
}

function startMeasure(pid) {
  ensureAudio();
  M = { pid, axisMode: settings.axisMode, placement: 0, positions: [null, null, null, null], live: null, dets: null, stable: false, error: '', resumed: false };
  const draft = draftOf(pid);
  if (draft) {
    M.axisMode = draft.axisMode;
    M.positions = draft.positions;
    M.placement = nextPlacement();
    M.resumed = true;
  }
  resetDets();
  measureLoop(M);
}

function stopMeasure() {
  M = null;
}

/** Polls every 100 ms while a placement is being measured; waits while the instrument is not connected. */
async function measureLoop(token) {
  while (M === token) {
    if (link.initialized && M.placement !== null && !sheet) {
      try {
        const frame = await link.request(CMD.realData, 800);
        const d = decodeRealData(frame);
        if (d && M === token) {
          M.error = '';
          sample(d);
        }
      } catch (e) {
        if (M === token) {
          M.error = e.message;
          M.stable = false;
          if (top().id === 'survey' && !sheet) renderScreen();
        }
      }
      await sleep(100);
    } else {
      await sleep(300);
    }
  }
}

function sample(d) {
  const coeffs = coefficientsNow().value || IDENTITY;
  const slots = slotsFor(M.axisMode, M.placement);
  let all = true;
  for (const s of slots) {
    const sensor = s.axis === 'A' ? d.angleA : d.angleB;
    const deg = degreesFromSensor(sensor, s.axis, coeffs);
    M.live[s.pos] = { sensor, axis: s.axis, degrees: deg, raw: rawInt(deg) };
    const ok = M.dets[s.axis].feed(sensor);
    all = all && ok;
  }
  if (all && !M.stable) beep();
  M.stable = all;
  if (top().id === 'survey' && !sheet) renderScreen();
}

/** The first placement that still has an unrecorded position, or null when all are recorded. */
function nextPlacement() {
  const next = Array.from({ length: placementCount(M.axisMode) }, (_, p) => p).find((p) =>
    slotsFor(M.axisMode, p).some((s) => !M.positions[s.pos]),
  );
  return next === undefined ? null : next;
}

function recordPlacement() {
  const slots = slotsFor(M.axisMode, M.placement);
  if (!slots.every((s) => M.live[s.pos])) return;
  const used = coefficientsNow();
  for (const s of slots) {
    M.positions[s.pos] = { ...M.live[s.pos], serial: link.serial, coefSource: used.source, coefs: used.value };
  }
  const { pid, axisMode, positions } = M;
  writeDrafts((all) => {
    all[pid] = { date: nowIso(), axisMode, positions };
  });
  const next = nextPlacement();
  if (next === null) {
    M.placement = null;
    openSheet({ id: 'review', locked: true });
  } else {
    M.placement = next;
    resetDets();
  }
  render();
}

/** Reasons why the recorded positions may not be comparable with earlier measurements. */
function saveDoubts(positions) {
  const out = [];
  if (positions.some((p) => p.coefSource === 'none')) out.push('有位置是在沒有校正係數時量的，數值未經校正。');
  if (positions.some((p) => p.coefSource === 'unverified')) out.push('有位置沿用先前儲存的校正係數，無法確認是不是這台儀器的。');
  if (new Set(positions.map((p) => p.serial).filter(Boolean)).size > 1) out.push('這幾個位置是用不同的儀器量的。');
  else if (new Set(positions.map((p) => JSON.stringify(p.coefs))).size > 1) out.push('這幾個位置使用的校正係數不一致。');
  return out;
}

function saveMeasurement() {
  const point = findPoint(M.pid);
  if (!point || sheet?.id !== 'review') return; // a second tap must not save twice
  const doubts = saveDoubts(M.positions);
  if (doubts.length && !confirm(`${doubts.join('\n')}\n\n仍要儲存這次量測？`)) return;
  const first = M.positions[0];
  db.measurements.push({
    id: uid(),
    pointId: M.pid,
    date: nowIso(),
    readings: M.positions.map((p) => ({ raw: p.raw, degrees: p.degrees, sensor: p.sensor, axis: p.axis })),
    serial: first.serial || null,
    coefficients: first.coefs,
    coefficientSource: first.coefSource,
    imported: false,
  });
  if (persist()) {
    clearDraft(M.pid);
    log(`已儲存 ${point.code}`);
  }
  sheet = null;
  goBack();
}

function surveyBody(t) {
  const point = findPoint(t.pid);
  if (!point || !M) return `<div class="survey"><p class="sub">找不到這個測點</p></div>`;
  const base = pointBaseline(point);
  const last = lastBefore(db, point.id, nowIso());
  const coefWarning = link.connected && !link.initialized ? '正在讀取儀器資料…' : COEF_WARNING[coefficientsNow().source];
  const head = `<div class="sv-head">
      <div class="line"><span class="title2">${esc(point.code)}</span><span class="sub ellip">${esc(point.location)}</span><span class="capsule">${M.axisMode === 2 ? '雙軸' : '單軸'}</span></div>
      <div class="line" style="gap:14px"><span class="cap">初值 ${base ? rocString(base.date) : '未設定'}</span><span class="cap">上次 ${last ? rocString(last.date) : '無'}</span></div>
      ${coefWarning ? `<span class="cap orange">${coefWarning}</span>` : ''}
      ${M.resumed ? '<span class="cap">已接續今天先前記錄的位置。要重測請點上方的位置。</span>' : ''}
    </div>`;
  const chips = Array.from({ length: placementCount(M.axisMode) }, (_, p) => {
    const slots = slotsFor(M.axisMode, p);
    const done = slots.every((s) => M.positions[s.pos]);
    const current = M.placement === p;
    const label = M.axisMode === 2 ? (p === 0 ? '1·2' : '3·4') : String(p + 1);
    const nums = slots.map((s) => M.positions[s.pos]?.raw).filter((x) => x !== undefined).join(' ');
    return `<button class="chip${done ? ' done' : ''}${current ? ' cur' : ''}" data-act="pick" data-p="${p}" ${done && !current ? '' : 'disabled'}><span class="n">${label}</span><small>${nums}</small></button>`;
  }).join('');

  let main;
  if (M.placement === null) {
    const all = M.positions.every(Boolean);
    main = `<p class="center sub">點上方要重測的位置</p><button class="prominent" data-act="go-review" ${all ? '' : 'disabled'}>全部量完，前往儲存</button>`;
  } else {
    const req = M.dets.A.required;
    const progress = Math.min(...slotsFor(M.axisMode, M.placement).map((s) => M.dets[s.axis].progress));
    const cards = slotsFor(M.axisMode, M.placement)
      .map((s) => {
        const L = M.live[s.pos];
        const baseRaw = base ? base.raws[s.pos] : null;
        const lastRaw = last ? last.readings[s.pos].raw : null;
        const axisText = M.axisMode === 2 ? ` · ${s.axis} 軸` : '';
        return `<div class="rcard">
          <div class="line head"><span class="subhead strong">位置 ${s.pos + 1}${axisText}</span><span class="cap ${M.stable ? 'green' : 'orange'}">${M.stable ? '穩定' : `穩定中 ${progress}/${req}`}</span></div>
          <div class="line base">
            <div><span class="cap">Raw</span><div class="raw">${L ? L.raw : '—'}</div></div>
            <div class="right"><span class="cap">Deg</span><div class="deg">${L ? (L.degrees >= 0 ? '+' : '') + L.degrees.toFixed(settings.decimals) : '—'}</div></div>
          </div>
          <div class="divider"></div>
          <div class="cmprow"><span class="sub">初值</span><span class="v">${baseRaw ?? '—'}</span>${diff(L && baseRaw !== null ? L.raw - baseRaw : null)}</div>
          <div class="cmprow"><span class="sub">上次</span><span class="v">${lastRaw ?? '—'}</span>${diff(L && lastRaw !== null ? L.raw - lastRaw : null)}</div>
        </div>`;
      })
      .join('');
    const slots = slotsFor(M.axisMode, M.placement);
    const redo = slots.every((s) => M.positions[s.pos]);
    const ready = M.stable && link.connected && slots.every((s) => M.live[s.pos]);
    const label = M.stable ? `${redo ? '重新記錄' : '記錄'}${placementTitle(M.axisMode, M.placement)}` : '讀值穩定中…';
    main = `${cards}<button class="prominent ${M.stable ? 'green' : 'orange'}" data-act="record" ${ready ? '' : 'disabled'}>${label}</button>`;
  }
  let foot = '';
  if (!link.connected) foot = '<button class="link-btn" data-act="open-scan">儀器未連線，點這裡連線</button>';
  else if (M.error) foot = `<span class="cap orange">${esc(M.error)}</span>`;
  return `<div class="survey">${head}<div class="pbar">${chips}</div>${main}<div class="center">${foot}</div></div>`;
}

// ---------------------------------------------------------------- screens
const SCREENS = {
  home: {
    title: () => '傾斜量測',
    render() {
      const site = currentSite();
      let body = '';
      if (unsaved || saveBlocked) {
        body += section({ body: textCell('資料沒有存進手機，只留在目前的畫面。關閉前請先匯出備份。', 'orange') + buttonCell('匯出備份（.json）', 'backup-out') });
      }
      if (saveBlocked || damagedKeys().length) {
        body += section({
          body:
            textCell('先前的資料讀不出來，原始內容已保留、沒有被覆蓋。請先匯出原始內容，再到「設定」匯入最近的備份。', 'orange') +
            buttonCell('匯出讀不出來的原始內容', 'damaged-out') +
            (saveBlocked ? '' : buttonCell('刪除原始內容並關閉提示', 'damaged-clear', {}, { red: true })),
        });
      }
      body += section({
        body: `<button class="cell" data-act="open-scan"><span class="grow"><span class="cap">儀器</span>${badge()}${link.connected && link.serial ? `<span class="cap mono">SN ${esc(link.serial)}</span>` : ''}</span><span class="accent">${link.connected ? '更換' : '連線'}</span></button>`,
      });
      const sitePicker = db.sites.length
        ? `<label class="cell"><span class="grow">目前工地</span><select class="picker" data-change="site">${db.sites
            .map((s) => `<option value="${s.id}" ${s.id === site?.id ? 'selected' : ''}>${esc(s.name)}</option>`)
            .join('')}</select></label>`
        : textCell('還沒有工地。新增一個工地，或從 Excel 匯入既有報表。', 'sub');
      body += section({ header: '工地', body: sitePicker + buttonCell('新增工地', 'new-site') });
      body += section({
        body: site
          ? menuRow('scope', '測量', '先選測點，再量 1→4 位置', 'picker') +
            menuRow('pin', '測點與初值', `${site.points.length} 個測點 · 新增、修改`, 'points') +
            menuRow('chart', '紀錄與報表', '比對歷次量測、依日期輸出 Excel', 'records') +
            menuRow('gear', '設定', '量測模式、靈敏度、校正係數', 'settings')
          : menuRow('gear', '設定', '量測模式、靈敏度、校正係數', 'settings'),
      });
      return { large: true, body };
    },
  },

  picker: {
    title: () => '選擇測點',
    render() {
      const site = currentSite();
      const pts = site?.points || [];
      let body = '';
      if (!link.connected) {
        body += section({ body: `<button class="cell btn" data-act="open-scan">${ICON.antenna}<span>尚未連線儀器，點這裡連線</span></button>` });
      }
      const today = nowIso();
      const done = pts.filter((p) => onDay(db, p.id, today)).length;
      body += section({
        header: esc(site?.name || ''),
        footer: `今天 ${rocString(today)} 已量 ${done} / ${pts.length} 點`,
        body: pts.length
          ? pts.map((p) => pointRow(p, 'start-survey', { measured: !!onDay(db, p.id, today) })).join('')
          : textCell('這個工地還沒有測點。請到「測點與初值」新增，或從 Excel 匯入。', 'sub'),
      });
      return { body };
    },
  },

  survey: {
    title: (t) => `${findPoint(t.pid)?.code ?? ''} 量測`,
    render: (t) => ({ plain: true, body: surveyBody(t) }),
  },

  points: {
    title: () => currentSite()?.name || '測點',
    render(t) {
      const site = currentSite();
      const pts = site?.points || [];
      const right =
        (pts.length ? `<button class="nav-btn" data-act="toggle-edit">${t.editing ? '完成' : '編輯'}</button>` : '') +
        `<button class="nav-btn" data-act="new-point" aria-label="新增測點">${ICON.plus}</button>`;
      const rows = pts
        .map((p, i) =>
          t.editing
            ? `<div class="cell"><button class="mini round" data-act="del-point" data-pid="${p.id}" aria-label="刪除 ${esc(p.code)}">−</button><span class="grow"><span class="line"><span class="headline">${esc(p.code)}</span><span class="subhead sub ellip">${esc(p.location)}</span></span></span><button class="mini" data-act="move" data-pid="${p.id}" data-d="-1" ${i === 0 ? 'disabled' : ''} aria-label="上移">↑</button><button class="mini" data-act="move" data-pid="${p.id}" data-d="1" ${i === pts.length - 1 ? 'disabled' : ''} aria-label="下移">↓</button></div>`
            : pointRow(p, 'edit-point'),
        )
        .join('');
      let body = section({
        header: `${pts.length} 個測點`,
        footer: '點測點可修改編號、位置與初值；按「編輯」可調整順序或刪除（報表依此順序排列）。',
        body: rows || textCell('還沒有測點。按右上角 ＋ 新增。', 'sub'),
      });
      body += section({
        body: navCell('從 Excel 匯入測點與初值', 'push', { screen: 'import' }) + buttonCell('重新命名工地', 'rename-site') + buttonCell('刪除這個工地', 'delete-site', {}, { red: true }),
      });
      return { right, body };
    },
  },

  records: {
    title: () => '紀錄與報表',
    render() {
      const site = currentSite();
      let body = section({
        body: `<button class="cell ic" data-act="push" data-screen="export"><span class="ic-wrap">${ICON.share}</span><span class="grow"><span class="headline">依日期輸出報表</span><span class="cap">單日明細或總表（Excel）</span></span>${CHEV}</button>`,
      });
      const rows = (site?.points || [])
        .map(
          (p) =>
            `<button class="cell" data-act="history" data-pid="${p.id}"><span class="grow"><span class="line"><span class="headline">${esc(p.code)}</span><span class="subhead sub ellip">${esc(p.location)}</span></span></span><span class="cap">${pointMeasurements(db, p.id).length} 次</span>${CHEV}</button>`,
        )
        .join('');
      body += section({ header: '測點', body: rows || textCell('沒有測點', 'sub') });
      return { body };
    },
  },

  history: {
    title: (t) => findPoint(t.pid)?.code ?? '紀錄',
    render(t) {
      const p = findPoint(t.pid);
      if (!p) return { body: section({ body: textCell('找不到這個測點', 'sub') }) };
      const ms = pointMeasurements(db, p.id);
      const b = pointBaseline(p);
      const rawLines = (r) => `<span class="mono rawlines"><span>(1-3)  ${r[0]} / ${r[2]}</span><span>(2-4)  ${r[1]} / ${r[3]}</span></span>`;
      const pairs = (d) =>
        d
          ? `${diff(d[0])}<span class="sl">/</span>${diff(d[2])}<span class="sl">·</span>${diff(d[1])}<span class="sl">/</span>${diff(d[3])}`
          : '<span class="diff none">—</span>';
      let body = section({
        header: `${esc(p.code)}　${esc(p.location)}`,
        body:
          (b
            ? `<div class="cell top"><span class="idx">0</span><span class="grow"><span class="subhead strong">${rocString(b.date)}　◆ 初值</span>${rawLines(b.raws)}</span></div>`
            : textCell('尚未設定初值', 'orange')) + buttonCell('修改測點與初值', 'edit-point', { pid: p.id }),
      });
      const rows = ms
        .map((m, i) => {
          const prev = ms[i - 1];
          const cmp = compare(measurementRaws(m), measurementDegrees(m), prev ? measurementRaws(prev) : null, b);
          return `<div class="cell top"><span class="idx">${i + 1}</span><span class="grow">
              <span class="line"><span class="subhead strong">${rocString(m.date)}</span>${m.imported ? '<span class="cap">匯入</span>' : ''}</span>
              ${rawLines(measurementRaws(m))}
              <span class="line diffs"><span class="cap">比上次</span>${pairs(cmp.vsLast)}</span>
              <span class="line diffs"><span class="cap">比初值</span>${pairs(cmp.vsBase)}</span>
              ${b ? `<span class="line diffs"><span class="cap">Incline(")</span>${inclineDiff(cmp.incline[0])}<span class="sl">/</span>${inclineDiff(cmp.incline[1])}</span>` : ''}
            </span><button class="mini red" data-act="del-meas" data-id="${m.id}">刪除</button></div>`;
        })
        .reverse()
        .join('');
      body += section({ header: '歷次量測（Raw 1–4）', body: rows || textCell('還沒有量測紀錄', 'sub') });
      return { body };
    },
  },

  export: {
    title: () => '依日期輸出',
    render(t) {
      const site = currentSite();
      const days = site ? measurementDays(db, site) : [];
      if (t.day === undefined) t.day = days[0] ?? null;
      if (!t.kind) t.kind = 'day';
      const count = (d) => site.points.filter((p) => onDay(db, p.id, d)).length;
      let body = section({
        header: '量測日期',
        body: days.length
          ? days
              .map(
                (d) =>
                  `<button class="cell" data-act="exp-day" data-d="${d}"><span class="grow"><span class="headline">${rocString(d)}</span><span class="cap">已量 ${count(d)} / ${site.points.length} 點</span></span>${t.day && dayKey(t.day) === dayKey(d) ? CHECK : ''}</button>`,
              )
              .join('')
          : textCell('還沒有量測紀錄', 'sub'),
      });
      body += section({
        body: `<div class="cell">${segmented('exp-kind', [['day', '單日明細'], ['sum', '總表']], t.kind)}</div>`,
        footer:
          t.kind === 'day'
            ? '這一天量的每個測點各一個區塊：Direction、Raw、Raw、deg、deg、Incline(")、CheckSum。'
            : '儀器編號、位置、初值建立日期、量測初值，以及到這一天為止每次量測一欄（民國日期）。',
      });
      body += section({
        plain: true,
        body: `<button class="prominent" data-act="export" ${t.day && site ? '' : 'disabled'}>輸出 Excel</button>`,
        footer: esc(t.msg || '檔案會下載到瀏覽器的下載位置；在 Bluefy 中可以存到「檔案」App。'),
      });
      return { body };
    },
  },

  import: {
    title: () => '從 Excel 匯入',
    render(t) {
      let body = section({
        body: buttonCell('選擇 Excel 檔（.xlsx）', 'pick-xlsx'),
        footer: '支援兩種格式。「量測初值」總表：每支儀器兩列（1-3、2-4），以及之後每次量測的日期欄。「彙整」明細：測點、Date/Time、Direction、Raw、Raw、deg、deg、Incline，每次量測兩列，最早一次且 Incline 為 0 的當作初值。測點以編號比對，已存在的會更新。',
      });
      if (t.msg) body += section({ body: textCell(esc(t.msg), 'orange') });
      if (t.results?.length) {
        const r = t.results[t.chosen || 0];
        if (t.results.length > 1) {
          body += section({
            header: '工作表',
            body: `<label class="cell"><span class="grow">工作表</span><select class="picker" data-change="imp-sheet">${t.results
              .map((x, i) => `<option value="${i}" ${i === (t.chosen || 0) ? 'selected' : ''}>${esc(x.sheetName)}</option>`)
              .join('')}</select></label>`,
          });
        }
        body += section({
          header: `預覽：${r.points.length} 個測點`,
          body: r.points
            .map((p) => {
              const b = p.baselineRaws;
              return `<div class="cell"><span class="grow"><span class="line"><span class="headline">${esc(p.code)}</span><span class="subhead sub ellip">${esc(p.location)}</span></span>${
                b ? `<span class="cap mono">初值 ${p.baselineDate ? rocString(p.baselineDate) : '?'} · ${b[0]} / ${b[2]} · ${b[1]} / ${b[3]}</span>` : ''
              }<span class="cap">歷次量測 ${p.measurements.length} 筆</span></span></div>`;
            })
            .join(''),
        });
        if (r.warnings.length) body += section({ header: '注意', body: r.warnings.map((w) => textCell(`<span class="foot">${esc(w)}</span>`)).join('') });
        body += section({ body: buttonCell('<span class="strong">匯入到這個工地</span>', 'do-import') });
      }
      if (t.done) {
        const d = t.done;
        body += section({
          header: '匯入完成',
          body:
            valueCell('新增測點', d.newPoints) + valueCell('更新測點', d.updatedPoints) + valueCell('初值更新', d.baselinesChanged) +
            valueCell('新增量測', d.measurementsAdded) + (d.skippedDuplicates ? valueCell('同日已有紀錄（略過）', d.skippedDuplicates) : ''),
        });
      }
      return { body };
    },
  },

  settings: {
    title: () => '設定',
    form: true,
    render() {
      let body = section({
        header: '儀器',
        body:
          valueCell('連線', esc(link.connected ? link.device?.name || '已連線' : '未連線')) +
          valueCell('SN', `<span class="mono">${esc(link.serial || '—')}</span>`) +
          navCell('校正係數', 'push', { screen: 'coef' }) +
          navCell('連線紀錄與通訊測試', 'push', { screen: 'log' }),
      });
      body += section({
        body: `<label class="cell"><span class="grow">連線密碼</span><input class="right mono" data-change="linkCode" value="${esc(settings.linkCode)}" placeholder="123456" autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"></label>`,
        footer: '連線後會先把這組密碼送給儀器的藍牙模組（原版固定為 123456），模組收到才會轉送指令。一般不需要更改；修改後請重新連線。',
      });
      body += section({
        header: '量測',
        body:
          pickerCell('量測模式', 'axisMode', [[1, '單軸（4 個位置）'], [2, '雙軸（2 個位置）']], settings.axisMode) +
          pickerCell('靈敏度', 'sensitivity', [[1, '1（較快）'], [2, '2（預設）'], [3, '3（較慢）'], [4, '4'], [5, '5'], [6, '6'], [7, '7'], [8, '8'], [9, '9（最穩）']], settings.sensitivity) +
          `<label class="cell"><span class="grow">提示音</span><input type="checkbox" class="switch" data-change="beep" ${settings.beep ? 'checked' : ''}></label>` +
          pickerCell('Deg 小數位', 'decimals', [[3, '3 位'], [4, '4 位']], settings.decimals) +
          `<div class="cell"><span class="grow">Raw 差值提醒：${settings.threshold} 以上變橘色</span><span class="stepper"><button data-act="thr" data-d="-1" aria-label="減少">−</button><button data-act="thr" data-d="1" aria-label="增加">＋</button></span></div>` +
          `<div class="cell"><span class="grow">Incline 提醒：比初值 ${settings.inclineThreshold} 秒以上變橘色</span><span class="stepper"><button data-act="inc-thr" data-d="-5" aria-label="減少">−</button><button data-act="inc-thr" data-d="5" aria-label="增加">＋</button></span></div>`,
        footer: '靈敏度是讀值要連續相同幾次才算穩定（1 = 3 次，2 = 4 次 … 9 = 11 次），與原版相同。雙軸模式：正向量一次得到 1、2，轉 180° 再量一次得到 3、4。Raw 差 1 約等於 8 秒。Incline 提醒只是方便現場注意，不是監測計畫的警戒值，請依計畫調整。',
      });
      body += section({
        header: '備份',
        body: buttonCell('匯出備份（.json）', 'backup-out') + buttonCell('匯入備份', 'backup-in'),
        footer: esc(backupMsg || '資料只存在這台裝置的瀏覽器裡。建議定期匯出備份；資料遺失時再匯入（會取代目前所有資料）。'),
      });
      body += section({
        header: '離線',
        body: valueCell('離線使用', offlineText()),
        footer: '顯示「已可離線使用」時，網頁已存在這台裝置上，沒有網路也能開啟。若顯示不支援，請在有網路時先開好網頁，量測期間不要關掉分頁。',
      });
      body += section({
        header: '關於',
        body: valueCell('版本', '網頁版 1.3.0'),
        footer: '量測時請讓螢幕保持亮著並停在這個頁面。儀器同一時間只能連一台裝置。',
      });
      return { body };
    },
  },

  coef: {
    title: () => '校正係數',
    form: true,
    render(t) {
      if (!t.texts) {
        t.texts = link.coefficientTexts
          ? [...link.coefficientTexts]
          : db.coefficients
            ? [...db.coefficients.a, ...db.coefficients.b].map(String)
            : Array(8).fill('');
        t.status = Array(8).fill('');
      }
      const names = ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'];
      const field = (i) =>
        `<label class="cell"><span class="mono key">${names[i]}</span><input class="grow mono" data-field="coef" data-i="${i}" value="${esc(t.texts[i])}" placeholder="數值" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false"><span class="st ${t.status[i] === '✓' ? 'green' : 'red'}">${t.status[i]}</span></label>`;
      let body = link.connected ? '' : section({ body: textCell('請先連線儀器。', 'orange') });
      body += section({ header: 'A 軸', body: [0, 1, 2, 3].map(field).join('') });
      body += section({ header: 'B 軸', body: [4, 5, 6, 7].map(field).join('') });
      body += section({
        body:
          buttonCell(t.busy ? '處理中…' : '從儀器讀取', 'read-coef', {}, { disabled: !link.connected || t.busy }) +
          buttonCell('寫入儀器', 'write-coef', {}, { disabled: !link.connected || t.busy }),
        footer: '寫入會改變儀器內的校正值，影響之後所有 Deg / Raw 的計算。可用科學記號，例如 -1.234567E-5。',
      });
      if (t.msg) body += section({ body: textCell(esc(t.msg)) });
      return { body };
    },
  },

  log: {
    title: () => '連線紀錄',
    render(t) {
      const right = `<button class="nav-btn" data-act="copy-log" ${logLines.length ? '' : 'disabled'}>${t.copied ? '已複製' : '複製'}</button><button class="nav-btn" data-act="clear-log">清除</button>`;
      let body = section({
        body:
          buttonCell(t.testing ? '通訊測試中…' : '通訊測試', 'comm-test', {}, { disabled: !link.connected || t.testing }) +
          buttonCell(`切換寫入方式（目前：${link.writeTypeLabel}）`, 'toggle-write', {}, { disabled: !link.connected || t.testing }),
        footer: '通訊測試會送出讀 SN 與即時讀值的指令，並列出送出與收到的每個封包。',
      });
      body += section({
        body: logLines.length
          ? logLines.map((l) => `<div class="cell logline">${esc(l)}</div>`).join('')
          : textCell('還沒有紀錄。點選儀器連線後，這裡會列出每個步驟。', 'sub'),
      });
      return { right, body };
    },
  },
};

// ---------------------------------------------------------------- sheets
const SHEETS = {
  scan: {
    title: () => '連線儀器',
    render() {
      let first = `<div class="cell">${badge()}</div>`;
      if (link.connected) first += buttonCell('中斷連線', 'disconnect', {}, { red: true });
      if (!TiltLink.supported()) first += textCell('<span class="foot">這個瀏覽器不支援藍牙。iPhone 請用 Bluefy 開啟這個網址。</span>', 'orange');
      let body = section({ body: first });
      const busy = conn.state === 'connecting';
      body += section({
        header: '附近的傾斜儀',
        body:
          buttonCell(`${ICON.antenna}<span>${busy ? '連線中…' : '搜尋並選擇儀器'}</span>`, 'connect', {}, { disabled: busy }) +
          textCell('<span class="foot sub">按下後會出現藍牙選單，請選擇名稱以 BL2 開頭的儀器。</span>'),
        footer: `<label class="inline-toggle"><span>顯示所有藍牙裝置</span><input type="checkbox" class="switch" data-change="showAll" ${settings.showAll ? 'checked' : ''}></label>`,
      });
      const last = logLines.length ? logLines[logLines.length - 1].slice(10) : '';
      body += section({
        body: navCell('連線紀錄', 'open-log', {}, `<span class="cap ellip" style="max-width:55%">${esc(last)}</span>`),
        footer: '連不上時，打開連線紀錄截圖，可以看出卡在哪一步。',
      });
      return { left: { text: '完成', act: 'sheet-close' }, body };
    },
  },

  review: {
    title: () => '確認並儲存',
    render() {
      const point = findPoint(M?.pid);
      if (!point || !M) return { body: '' };
      const raws = M.positions.map((p) => p.raw);
      const degs = M.positions.map((p) => p.degrees);
      const base = pointBaseline(point);
      const last = lastBefore(db, point.id, nowIso());
      const cmp = compare(raws, degs, last ? measurementRaws(last) : null, base);
      const col = (d, a, b) => (d ? `<span class="rv-c">${diff(d[a])}<span class="sl">/</span>${diff(d[b])}</span>` : '<span class="rv-c"><span class="diff none">—</span></span>');
      const row = (title, a, b) =>
        `<div class="cell"><span class="grow"><span class="cap">${title}</span><span class="mono">${raws[a]} / ${raws[b]}</span></span>${col(cmp.vsLast, a, b)}${col(cmp.vsBase, a, b)}</div>`;
      let body = section({ body: valueCell('測點', `${esc(point.code)} ${esc(point.location)}`) + valueCell('量測日期', rocString(nowIso())) });
      body += section({
        header: '<span class="rv-h"><span>Raw</span><span>比上次</span><span>比初值</span></span>',
        body: row('1 · 3', 0, 2) + row('2 · 4', 1, 3),
        footer: `上次 ${last ? rocString(last.date) : '無'} · 初值 ${base ? rocString(base.date) : '未設定'}`,
      });
      body += section({
        header: '其他',
        body: valueCell('Incline(") 1-3 / 2-4', base ? `${inclineDiff(cmp.incline[0])} / ${inclineDiff(cmp.incline[1])}` : `${cmp.incline[0]} / ${cmp.incline[1]}`) + valueCell('CheckSum', `${cmp.checkSum[0]} / ${cmp.checkSum[1]}`),
      });
      body += section({ plain: true, body: '<button class="prominent" data-act="save">儲存，量下一個測點</button>' });
      body += section({
        body: `<div class="pair-btns"><button class="cell btn" data-act="redo-one">重測某個位置</button><button class="cell btn red" data-act="redo-all">全部重測</button></div>`,
      });
      return { body };
    },
  },

  pointEdit: {
    title: (s) => (s.pid ? '修改測點' : '新增測點'),
    form: true,
    render(s) {
      const f = s.form;
      const p = s.pid ? findPoint(s.pid) : null;
      const b = pointBaseline(p);
      let body = section({
        header: '測點',
        body:
          `<label class="cell"><input class="grow" data-field="pe" data-k="code" value="${esc(f.code)}" placeholder="編號，例如 P1" autocomplete="off" autocorrect="off" spellcheck="false"></label>` +
          `<label class="cell"><input class="grow" data-field="pe" data-k="location" value="${esc(f.location)}" placeholder="儀器位置，例如 第1號排砂道右側" autocomplete="off"></label>`,
      });
      if (b && !f.change) {
        body += section({
          header: '目前初值',
          body:
            valueCell('建立日期', rocString(b.date)) +
            valueCell('1 · 3', `<span class="mono">${b.raws[0]} / ${b.raws[2]}</span>`) +
            valueCell('2 · 4', `<span class="mono">${b.raws[1]} / ${b.raws[3]}</span>`) +
            buttonCell('修改初值', 'pe-change'),
          footer: p.baselines.length > 1 ? `先前的 ${p.baselines.length - 1} 組初值保留在紀錄中。` : '',
        });
      } else {
        body += section({
          header: '初值',
          body: `<div class="cell">${segmented('pe-mode', [['raw', '輸入 Raw'], ['deg', '輸入 Deg'], ['meas', '選一次量測']], f.mode)}</div>`,
          footer: p ? '' : '初值可以之後再設定。',
        });
        if (f.mode === 'meas') {
          const ms = p ? pointMeasurements(db, p.id) : [];
          body += section({
            body: ms.length
              ? ms
                  .slice()
                  .reverse()
                  .map((m) => {
                    const r = measurementRaws(m);
                    return `<button class="cell" data-act="pe-choose" data-id="${m.id}"><span class="grow"><span>${rocString(m.date)}</span><span class="cap mono">${r[0]} / ${r[2]} · ${r[1]} / ${r[3]}</span></span>${f.chosen === m.id ? CHECK : ''}</button>`;
                  })
                  .join('')
              : textCell('這個測點還沒有量測紀錄。可以先量一次，再回來選它當初值。', 'sub'),
          });
        } else {
          const unit = f.mode === 'deg' ? 'Deg' : 'Raw';
          const num = (i) =>
            `<label class="cell"><span class="grow sub">${unit} ${i + 1}</span><input class="right mono" data-field="pe" data-k="v${i}" value="${esc(f.values[i])}" placeholder="${unit} ${i + 1}" autocomplete="off" autocorrect="off" spellcheck="false"></label>`;
          body += section({
            body:
              `<label class="cell"><input class="grow" data-field="pe" data-k="date" value="${esc(f.date)}" placeholder="建立日期（民國），例如 89/09/02" autocomplete="off"></label>` +
              [0, 2, 1, 3].map(num).join(''),
            footer: `<span id="pvw">${esc(previewText(f))}</span>`,
          });
        }
      }
      if (p) body += section({ body: buttonCell('刪除這個測點', 'pe-delete', {}, { red: true }) });
      return { left: { text: '取消', act: 'sheet-close' }, right: { text: '儲存', act: 'pe-save' }, body };
    },
  },
};

/** CheckSum preview (Raw) or converted Raw (Deg), as in PointEditView. */
function previewText(f) {
  if (f.mode === 'raw') {
    const v = f.values.map((x) => (/^-?\d+$/.test(x.trim()) ? Number(x) : null));
    if (v.some((x) => x === null)) return '';
    return `CheckSum (1+3) / (2+4)：${v[0] + v[2]} / ${v[1] + v[3]}`;
  }
  if (f.mode === 'deg') {
    const v = f.values.map((x) => (x.trim() !== '' && Number.isFinite(Number(x)) ? Number(x) : null));
    if (v.some((x) => x === null)) return '';
    const r = v.map(rawInt);
    return `換算 Raw：${r[0]} / ${r[2]} · ${r[1]} / ${r[3]}`;
  }
  return '';
}

function openPointEdit(pid) {
  const p = pid ? findPoint(pid) : null;
  openSheet({
    id: 'pointEdit',
    pid: p?.id ?? null,
    form: {
      code: p?.code ?? '',
      location: p?.location ?? '',
      mode: 'raw',
      date: rocString(nowIso()),
      values: ['', '', '', ''],
      chosen: null,
      change: false,
    },
  });
}

function savePoint() {
  const s = sheet;
  const f = s.form;
  const site = currentSite();
  if (!site) return alert('請先新增工地。');
  const code = f.code.trim();
  if (!code) return alert('請輸入測點編號。');
  if (site.points.some((p) => p.code === code && p.id !== s.pid)) return alert(`這個工地已經有 ${code}。`);
  const original = s.pid ? site.points.find((p) => p.id === s.pid) : null;
  const point = original || { id: uid(), code, location: '', baselines: [] };
  let newBaseline = null;
  if (!pointBaseline(original) || f.change) {
    if (f.mode === 'raw' || f.mode === 'deg') {
      const filled = f.values.filter((v) => v.trim() !== '');
      if (filled.length || f.change) {
        const iso = parseRoc(f.date);
        if (!iso) return alert('建立日期看不懂，請用 89/09/02 這種格式。');
        if (f.mode === 'raw') {
          if (!f.values.every((v) => /^-?\d+$/.test(v.trim()))) return alert('四個 Raw 都要填整數。');
          newBaseline = baselineOf(f.values.map((v) => Number(v.trim())), iso, 'manualRaw');
        } else {
          const nums = f.values.map((v) => Number(v.trim()));
          if (!f.values.every((v, i) => v.trim() !== '' && Number.isFinite(nums[i]))) return alert('四個 Deg 都要填數字。');
          newBaseline = baselineOf(nums.map(rawInt), iso, 'manualDegrees', nums);
        }
      }
    } else {
      const m = db.measurements.find((x) => x.id === f.chosen);
      if (!m && f.change) return alert('請選一次量測當初值。');
      if (m) newBaseline = baselineOf(measurementRaws(m), m.date, 'measurement', measurementDegrees(m));
    }
  }
  point.code = code;
  point.location = f.location.trim();
  if (newBaseline) point.baselines.push(newBaseline);
  if (!original) site.points.push(point);
  persist();
  closeSheet();
}

// ---------------------------------------------------------------- navigation and rendering
const top = () => stack[stack.length - 1];

function push(id, params = {}) {
  stack.push({ id, ...params });
  history.pushState({ depth: stack.length }, '');
  render();
  window.scrollTo(0, 0);
}

function goBack() {
  if (stack.length > 1) history.back();
  else render();
}

function popInternal() {
  const t = stack.pop();
  if (t.id === 'survey') stopMeasure();
}

window.addEventListener('popstate', () => {
  if (sheet) {
    // A back gesture closes the sheet (unless it must stay open) and keeps the screen.
    if (!sheet.locked) sheet = null;
    history.pushState({ depth: stack.length }, '');
    render();
    return;
  }
  if (stack.length > 1) popInternal();
  render();
});

function openSheet(s) {
  sheet = s;
  renderSheet();
}

function closeSheet() {
  sheet = null;
  render();
}

function navTitle(t) {
  return SCREENS[t.id].title(t);
}

function renderScreen() {
  const t = top();
  const def = SCREENS[t.id];
  const r = def.render(t);
  document.body.classList.toggle('plain', !!r.plain);
  const prev = stack.length > 1 ? navTitle(stack[stack.length - 2]) : '';
  const backText = prev && prev.length <= 6 ? prev : '返回';
  const back = stack.length > 1 ? `<button class="nav-btn" data-act="back">${BACK}${esc(backText)}</button>` : '';
  const nav = $('nav');
  nav.classList.toggle('clear', !!r.large);
  nav.innerHTML = `<div class="nav-l">${back}</div><div class="nav-t">${r.large ? '' : esc(def.title(t))}</div><div class="nav-r">${r.right || ''}</div>`;
  $('screen').innerHTML = (r.large ? `<h1 class="large">${esc(def.title(t))}</h1>` : '') + r.body;
}

function renderSheet() {
  const wrap = $('sheetWrap');
  if (!sheet) {
    wrap.hidden = true;
    $('sheet').innerHTML = '';
    document.body.classList.remove('sheet-open');
    return;
  }
  const def = SHEETS[sheet.id];
  const r = def.render(sheet);
  const left = r.left ? `<button class="nav-btn" data-act="${r.left.act}">${r.left.text}</button>` : '';
  const right = r.right ? `<button class="nav-btn strong" data-act="${r.right.act}">${r.right.text}</button>` : '';
  const scroll = $('sheet').querySelector('.sheet-body')?.scrollTop ?? 0;
  $('sheet').innerHTML = `<div class="sheet-bar"><div class="nav-l">${left}</div><div class="nav-t">${esc(def.title(sheet))}</div><div class="nav-r">${right}</div></div><div class="sheet-body">${r.body}</div>`;
  $('sheet').querySelector('.sheet-body').scrollTop = scroll;
  wrap.hidden = false;
  document.body.classList.add('sheet-open');
}

function render() {
  renderScreen();
  renderSheet();
}

/** Re-renders after background changes, but never under a form the user may be typing in. */
function refresh() {
  if (!SCREENS[top().id].form) renderScreen();
  if (sheet && !SHEETS[sheet.id].form) renderSheet();
  else if (!sheet) renderSheet();
}

function download(name, bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------------------------------------------------------------- actions
const actions = {
  back: () => goBack(),
  push: (d) => push(d.screen),
  backdrop: () => {
    if (sheet && !sheet.locked) closeSheet();
  },
  'sheet-close': () => closeSheet(),
  'open-scan': () => openSheet({ id: 'scan' }),
  'open-log': () => {
    sheet = null;
    push('log');
  },
  connect: () => connectClicked(),
  disconnect: () => {
    link.disconnect();
    refresh();
  },

  'new-site': () => {
    const name = prompt('新增工地\n工地名稱，例如 OO水庫', '');
    if (!name || !name.trim()) return;
    const site = { id: uid(), name: name.trim(), points: [] };
    db.sites.push(site);
    settings.siteId = site.id;
    saveSettings();
    persist();
    render();
  },
  'rename-site': () => {
    const site = currentSite();
    const name = site && prompt('重新命名工地', site.name);
    if (!name || !name.trim()) return;
    site.name = name.trim();
    persist();
    render();
  },
  'delete-site': () => {
    const site = currentSite();
    if (!site || !confirm(`刪除「${site.name}」會一併刪除所有測點與量測紀錄，無法復原。確定刪除？`)) return;
    const ids = new Set(site.points.map((p) => p.id));
    db.measurements = db.measurements.filter((m) => !ids.has(m.pointId));
    db.sites = db.sites.filter((s) => s.id !== site.id);
    settings.siteId = db.sites[0]?.id ?? null;
    saveSettings();
    persist();
    stack = [{ id: 'home' }];
    history.replaceState({ depth: 1 }, '');
    render();
  },

  'start-survey': (d) => {
    startMeasure(d.pid);
    push('survey', { pid: d.pid });
  },
  pick: (d) => {
    M.placement = Number(d.p);
    resetDets();
    render();
  },
  record: () => recordPlacement(),
  'go-review': () => openSheet({ id: 'review', locked: true }),
  save: () => saveMeasurement(),
  'redo-one': () => {
    sheet = null;
    M.placement = null;
    render();
  },
  'redo-all': () => {
    sheet = null;
    clearDraft(M.pid);
    M.resumed = false;
    M.positions = [null, null, null, null];
    M.placement = 0;
    resetDets();
    render();
  },

  'toggle-edit': () => {
    top().editing = !top().editing;
    renderScreen();
  },
  'new-point': () => openPointEdit(null),
  'edit-point': (d) => openPointEdit(d.pid),
  'del-point': (d) => {
    const site = currentSite();
    const p = site?.points.find((x) => x.id === d.pid);
    if (!p || !confirm(`刪除測點 ${p.code} 與它的所有量測紀錄？無法復原。`)) return;
    site.points = site.points.filter((x) => x.id !== p.id);
    db.measurements = db.measurements.filter((m) => m.pointId !== p.id);
    persist();
    renderScreen();
  },
  move: (d) => {
    const pts = currentSite().points;
    const i = pts.findIndex((p) => p.id === d.pid);
    const j = i + Number(d.d);
    if (i < 0 || j < 0 || j >= pts.length) return;
    [pts[i], pts[j]] = [pts[j], pts[i]];
    persist();
    renderScreen();
  },
  'pe-change': () => {
    sheet.form.change = true;
    const b = pointBaseline(findPoint(sheet.pid));
    if (b) {
      sheet.form.date = rocString(b.date);
      sheet.form.values = b.raws.map(String);
      sheet.form.mode = 'raw';
    }
    renderSheet();
  },
  'pe-mode': (d) => {
    sheet.form.mode = d.v;
    renderSheet();
  },
  'pe-choose': (d) => {
    sheet.form.chosen = d.id;
    renderSheet();
  },
  'pe-save': () => savePoint(),
  'pe-delete': () => {
    const site = currentSite();
    const p = site?.points.find((x) => x.id === sheet.pid);
    if (!p || !confirm(`刪除測點 ${p.code} 與它的所有量測紀錄？無法復原。`)) return;
    site.points = site.points.filter((x) => x.id !== p.id);
    db.measurements = db.measurements.filter((m) => m.pointId !== p.id);
    persist();
    if (top().id === 'history') {
      sheet = null;
      goBack();
    } else {
      closeSheet();
    }
  },

  history: (d) => push('history', { pid: d.pid }),
  'del-meas': (d) => {
    if (!confirm('刪除這筆量測？')) return;
    db.measurements = db.measurements.filter((m) => m.id !== d.id);
    persist();
    renderScreen();
  },
  'exp-day': (d) => {
    top().day = d.d;
    renderScreen();
  },
  'exp-kind': (d) => {
    top().kind = d.v;
    renderScreen();
  },
  export: () => {
    const t = top();
    const site = currentSite();
    if (!site || !t.day) return;
    const sh = t.kind === 'day' ? dailyDetail(site, t.day, db) : summary(site, t.day, db);
    const label = t.kind === 'day' ? '單日明細' : '總表';
    const name = `${site.name}_${rocString(t.day).replace(/\//g, '-')}_${label}.xlsx`;
    download(name, writeXlsx([sh]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    t.msg = `已產生 ${name}`;
    renderScreen();
  },
  'pick-xlsx': () => $('fileXlsx').click(),
  'do-import': () => {
    const t = top();
    const site = currentSite();
    if (!site || !t.results) return;
    t.done = applyImport(db, site, t.results[t.chosen || 0]);
    persist();
    log(`匯入完成：${t.done.measurementsAdded} 筆量測`);
    t.results = null;
    renderScreen();
  },

  thr: (d) => {
    settings.threshold = Math.min(500, Math.max(1, settings.threshold + Number(d.d)));
    saveSettings();
    renderScreen();
  },
  'inc-thr': (d) => {
    settings.inclineThreshold = Math.min(500, Math.max(5, settings.inclineThreshold + Number(d.d)));
    saveSettings();
    renderScreen();
  },
  'damaged-out': () => {
    const keys = saveBlocked ? ['tiltweb.db.v1', ...damagedKeys()] : damagedKeys();
    const text = keys.map((k) => localStorage.getItem(k)).join('\n\n');
    download('tiltlog-讀不出來的原始內容.txt', new TextEncoder().encode(text), 'text/plain');
  },
  'damaged-clear': () => {
    if (!confirm('刪除讀不出來的原始內容？無法復原，請確認已經匯出。')) return;
    damagedKeys().forEach((k) => localStorage.removeItem(k));
    renderScreen();
  },
  'backup-out': () => {
    const stamp = dayKey(nowIso()).replace(/-/g, '');
    download(`tiltlog-備份-${stamp}.json`, new TextEncoder().encode(JSON.stringify(db, null, 1)), 'application/json');
    backupMsg = '已產生備份檔，請妥善保存。';
    renderScreen();
  },
  'backup-in': () => $('fileBackup').click(),

  'read-coef': () => readCoefficients(),
  'write-coef': () => writeCoefficients(),

  'comm-test': async () => {
    const t = top();
    t.testing = true;
    renderScreen();
    await link.communicationTest();
    t.testing = false;
    renderScreen();
  },
  'toggle-write': () => {
    link.toggleWriteType();
    renderScreen();
  },
  'copy-log': async () => {
    const t = top();
    try {
      await navigator.clipboard.writeText(logLines.join('\n'));
      t.copied = true;
    } catch {
      alert('無法自動複製，請長按紀錄文字選取。');
    }
    renderScreen();
  },
  'clear-log': () => {
    logLines.length = 0;
    renderScreen();
  },
};

async function readCoefficients() {
  const t = top();
  t.busy = true;
  t.msg = '';
  t.status = Array(8).fill('');
  renderScreen();
  try {
    const c = await link.readCoefficients();
    db.coefficients = c;
    db.coefficientsSerial = link.serial;
    persist();
    t.texts = [...link.coefficientTexts];
    t.status = Array(8).fill('✓');
    t.msg = '已讀取。';
  } catch (e) {
    t.msg = `讀取失敗：${e.message}`;
  }
  t.busy = false;
  renderScreen();
}

async function writeCoefficients() {
  const t = top();
  let encoded;
  try {
    encoded = t.texts.map((x, i) => {
      try {
        return encodeInput(x);
      } catch {
        throw new Error(['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'][i]);
      }
    });
  } catch (e) {
    t.msg = `${e.message} 的數值格式不正確，沒有寫入任何係數。`;
    renderScreen();
    return;
  }
  if (!confirm('確定要把這 8 個係數寫入儀器？')) return;
  t.busy = true;
  t.status = Array(8).fill('');
  renderScreen();
  const failed = [];
  for (let i = 0; i < 8; i++) {
    try {
      const f = await link.request(writeCoefficientCmd(i, encoded[i]), 3000);
      const ok = isWriteAck(f, i) || f[1] === 0x15;
      t.status[i] = ok ? '✓' : '✗';
      if (!ok) failed.push(i);
    } catch {
      t.status[i] = '✗';
      failed.push(i);
    }
    renderScreen();
    await sleep(400);
  }
  t.busy = false;
  if (failed.length) {
    t.msg = `${failed.map((i) => ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'][i]).join('、')} 沒有收到儀器確認，請再試一次。`;
    renderScreen();
    return;
  }
  t.msg = '8 個係數都已寫入，正在重新讀取確認…';
  renderScreen();
  await readCoefficients();
}

// ---------------------------------------------------------------- events
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  fn(el.dataset, el);
});

document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.dataset.field === 'pe' && sheet?.id === 'pointEdit') {
    const k = el.dataset.k;
    if (k.startsWith('v')) sheet.form.values[Number(k.slice(1))] = el.value;
    else sheet.form[k] = el.value;
    const pv = $('pvw');
    if (pv) pv.textContent = previewText(sheet.form);
  } else if (el.dataset.field === 'coef' && top().id === 'coef') {
    top().texts[Number(el.dataset.i)] = el.value;
  }
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  switch (el.dataset.change) {
    case 'site':
      settings.siteId = el.value;
      saveSettings();
      render();
      break;
    case 'set':
      settings[el.dataset.key] = Number(el.value);
      saveSettings();
      renderScreen();
      break;
    case 'beep':
      settings.beep = el.checked;
      saveSettings();
      if (settings.beep) {
        ensureAudio();
        beep();
      }
      break;
    case 'showAll':
      settings.showAll = el.checked;
      saveSettings();
      break;
    case 'linkCode':
      settings.linkCode = el.value.trim() || '123456';
      saveSettings();
      break;
    case 'imp-sheet':
      top().chosen = Number(el.value);
      renderScreen();
      break;
    default:
      break;
  }
});

$('fileXlsx').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  const t = top();
  if (!f || t.id !== 'import') return;
  t.msg = '';
  t.done = null;
  t.results = null;
  try {
    const sheets = await readXlsx(new Uint8Array(await f.arrayBuffer()));
    const parsed = sheets.map(parseImport).filter((r) => r && r.points.length);
    if (!parsed.length) t.msg = '找不到可匯入的格式。請確認檔案是 .xlsx（不是 .xls），且表頭有「量測初值」（總表），或有「測點、Date/Time、Direction、Raw」（彙整）。';
    t.results = parsed;
    t.chosen = 0;
  } catch (err) {
    t.msg = `讀取失敗：${err.message}。若檔案是舊版 .xls，請先在 Excel 另存為 .xlsx。`;
  }
  renderScreen();
});

$('fileBackup').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.sites) || !Array.isArray(data.measurements)) throw new Error('不是傾斜量測的備份檔');
    if (!confirm('匯入備份會取代目前這台裝置上的所有資料。確定匯入？')) return;
    db = Object.assign(emptyDb(), data);
    settings.siteId = db.sites[0]?.id ?? null;
    saveSettings();
    persist();
    backupMsg = `已匯入：${db.sites.length} 個工地、${db.measurements.length} 筆量測。`;
  } catch (err) {
    backupMsg = `匯入失敗：${err.message}`;
  }
  renderScreen();
});

// ---------------------------------------------------------------- offline cache
let offline = 'checking'; // 'checking' | 'ready' | 'unsupported' | 'failed'

function registerOfflineCache() {
  if (!('serviceWorker' in navigator)) {
    offline = 'unsupported';
    log('這個瀏覽器不支援離線快取，沒有網路時無法開啟網頁');
    return;
  }
  navigator.serviceWorker
    .register('sw.js', { updateViaCache: 'none' })
    .then(() => navigator.serviceWorker.ready)
    .then(() => {
      offline = 'ready';
      log('離線快取已就緒，沒有網路也能開啟');
      if (top().id === 'settings') renderScreen();
    })
    .catch((e) => {
      offline = 'failed';
      log(`離線快取無法啟用：${e.message}`);
    });
}

function offlineText() {
  return {
    checking: '準備中…',
    ready: '<span class="green">已可離線使用</span>',
    unsupported: '<span class="orange">這個瀏覽器不支援</span>',
    failed: '<span class="orange">無法啟用</span>',
  }[offline];
}

// ---------------------------------------------------------------- start
history.replaceState({ depth: 1 }, '');
registerOfflineCache();
render();
log('就緒');
// Safari extensions may add navigator.bluetooth a moment after the page starts, so report after a pause.
setTimeout(() => log(apiReport()), 1500);
