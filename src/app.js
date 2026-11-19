// Screen logic. One in-memory database, saved to localStorage after every change.
import {
  loadDb, saveDb, emptyDb, uid, pointBaseline, baselineOf, lastBefore,
  pointMeasurements, measurementDays, compare, measurementRaws, measurementDegrees,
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

// ---------- settings (per browser) ----------
const SETTINGS_KEY = 'tiltweb.settings';
function readJson(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || {};
  } catch {
    return {};
  }
}
const settings = { axisMode: 1, sensitivity: 2, threshold: 10, decimals: 4, linkCode: '123456', ...readJson(SETTINGS_KEY) };
function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // storage unavailable: settings last until the page closes
  }
}

// ---------- state ----------
let db = loadDb();
let siteId = db.sites[0]?.id ?? null;
let M = null;                 // active measurement (see startMeasure)
let editingPointId = null;
let pendingImport = null;
let wakeLock = null;
let audio = null;
const logLines = [];

function log(line) {
  const t = new Date().toLocaleTimeString('zh-TW', { hour12: false });
  logLines.push(`${t}  ${line}`);
  if (logLines.length > 400) logLines.shift();
  $('logBox').textContent = logLines.join('\n');
}

function persist() {
  if (!saveDb(db)) log('無法寫入瀏覽器儲存空間（私密模式或容量不足），請立刻匯出備份');
}

const currentSite = () => db.sites.find((s) => s.id === siteId) || null;
const findPoint = (pid) => currentSite()?.points.find((p) => p.id === pid) || null;
const coefficientsNow = () => link.coefficients || db.coefficients || IDENTITY;

// ---------- Bluetooth ----------
const link = new TiltLink({
  log,
  onState: (state, info) => setConn(state, info),
});

function setConn(state, info) {
  const text = {
    idle: '未連線',
    connecting: `連線中 ${info || ''}`,
    ready: `已連線 ${info || ''}`,
    failed: `連線失敗 ${info || ''}`,
  }[state] || state;
  $('conn').textContent = text;
  $('conn').className = `pill ${state}`;
  $('btnConnect').hidden = state === 'ready' || state === 'connecting';
  $('btnDisconnect').hidden = state !== 'ready';
  if (state === 'idle' || state === 'failed') releaseAwake();
  renderMeasure();
}

async function connectClicked() {
  if (!TiltLink.supported()) {
    log('這個瀏覽器不支援藍牙。iPhone 請用 Bluefy 開啟這個網址。');
    setConn('failed', '不支援藍牙');
    return;
  }
  link.linkCode = settings.linkCode || '123456';
  try {
    await link.connect({ showAll: $('chkAll').checked });
  } catch (e) {
    log(`連線失敗：${e.message}`);
    setConn('failed', e.name === 'NotFoundError' ? '未選擇裝置' : e.message);
    return;
  }
  if (link.coefficients) {
    db.coefficients = link.coefficients;
    persist();
  }
  keepAwake();
  renderSettings();
  renderMeasure();
}

async function keepAwake() {
  try {
    if ('wakeLock' in navigator && link.connected) wakeLock = await navigator.wakeLock.request('screen');
  } catch (e) {
    log(`無法讓螢幕保持亮著：${e.message}`);
  }
}

function releaseAwake() {
  wakeLock?.release?.().catch?.(() => {});
  wakeLock = null;
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && link.connected) keepAwake();
});

// ---------- tabs and sites ----------
function showTab(name) {
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('main > section').forEach((s) => {
    s.hidden = s.id !== `tab-${name}`;
  });
}

function renderSites() {
  if (!currentSite()) siteId = db.sites[0]?.id ?? null;
  $('siteSel').innerHTML = db.sites.length
    ? db.sites.map((s) => `<option value="${s.id}" ${s.id === siteId ? 'selected' : ''}>${esc(s.name)}</option>`).join('')
    : '<option value="">（尚無工地）</option>';
}

function newSite() {
  const name = prompt('工地名稱，例如 OO水庫', '');
  if (!name || !name.trim()) return;
  const site = { id: uid(), name: name.trim(), points: [] };
  db.sites.push(site);
  siteId = site.id;
  persist();
  renderAll();
}

function deleteSite() {
  const site = currentSite();
  if (!site) return;
  if (!confirm(`刪除「${site.name}」會一併刪除所有測點與量測紀錄，無法復原。確定刪除？`)) return;
  const ids = new Set(site.points.map((p) => p.id));
  db.measurements = db.measurements.filter((m) => !ids.has(m.pointId));
  db.sites = db.sites.filter((s) => s.id !== site.id);
  siteId = db.sites[0]?.id ?? null;
  M = null;
  persist();
  renderAll();
}

// ---------- measurement ----------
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
}

let audioReady = false;
function ensureAudio() {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume();
    audioReady = true;
  } catch {
    audioReady = false;
  }
}

function beep() {
  if (!audioReady || !audio) return;
  try {
    const o = audio.createOscillator();
    const g = audio.createGain();
    o.frequency.value = 880;
    g.gain.value = 0.15;
    o.connect(g);
    g.connect(audio.destination);
    o.start();
    o.stop(audio.currentTime + 0.15);
  } catch {
    // sound is optional
  }
}

function setupMsg(text) {
  $('setupMsg').textContent = text;
}

function startMeasure() {
  const point = findPoint($('ptSel').value);
  if (!point) return setupMsg('請先選擇測點');
  if (!link.connected) return setupMsg('請先連線儀器');
  ensureAudio();
  M = {
    pointId: point.id,
    axisMode: settings.axisMode,
    placement: 0,
    view: 'live',                       // 'live' | 'review'
    positions: [null, null, null, null],
    live: [null, null, null, null],
    dets: null,
    stable: false,
  };
  resetDets();
  setupMsg('');
  renderMeasure();
  measureLoop(M);
}

/** Polls the instrument every 100 ms while a placement is being measured (original: 150 ms). */
async function measureLoop(token) {
  while (M === token && link.connected) {
    if (M.view === 'live' && M.placement !== null) {
      try {
        const frame = await link.request(CMD.realData, 800);
        const d = decodeRealData(frame);
        if (d && M === token) sample(d);
      } catch {
        // no reply this round; keep polling
      }
    }
    await sleep(100);
  }
}

function sample(d) {
  const coeffs = coefficientsNow();
  const slots = slotsFor(M.axisMode, M.placement);
  for (const s of slots) {
    const sensor = s.axis === 'A' ? d.angleA : d.angleB;
    const deg = degreesFromSensor(sensor, s.axis, coeffs);
    M.live[s.pos] = { sensor, axis: s.axis, degrees: deg, raw: rawInt(deg) };
  }
  let all = true;
  for (const s of slots) {
    const ok = M.dets[s.axis].feed(s.axis === 'A' ? d.angleA : d.angleB);
    all = all && ok;
  }
  const was = M.stable;
  M.stable = all;
  if (all && !was) beep();
  renderMeasure();
}

function recordPlacement() {
  const slots = slotsFor(M.axisMode, M.placement);
  if (!slots.every((s) => M.live[s.pos])) return;
  for (const s of slots) M.positions[s.pos] = { ...M.live[s.pos] };
  const next = Array.from({ length: placementCount(M.axisMode) }, (_, p) => p).find((p) =>
    slotsFor(M.axisMode, p).some((s) => !M.positions[s.pos]),
  );
  if (next === undefined) {
    M.view = 'review';
    M.placement = null;
  } else {
    M.placement = next;
    resetDets();
  }
  renderMeasure();
}

function pickPlacement(p) {
  M.placement = p;
  M.view = 'live';
  resetDets();
  renderMeasure();
}

function redoOne() {
  M.view = 'live';
  M.placement = null;
  renderMeasure();
}

function redoAll() {
  M.positions = [null, null, null, null];
  M.live = [null, null, null, null];
  M.view = 'live';
  M.placement = 0;
  resetDets();
  renderMeasure();
}

function saveMeasurement() {
  const point = findPoint(M.pointId);
  if (!point) return;
  db.measurements.push({
    id: uid(),
    pointId: M.pointId,
    date: nowIso(),
    readings: M.positions.map((p) => ({ raw: p.raw, degrees: p.degrees, sensor: p.sensor, axis: p.axis })),
    serial: link.serial || null,
    imported: false,
  });
  persist();
  log(`已儲存 ${point.code}`);
  M = null;
  renderAll();
  setupMsg(`已儲存 ${point.code}，可以選下一個測點`);
}

function diffHtml(v) {
  if (v === null || v === undefined) return '<span class="muted">—</span>';
  const hot = Math.abs(v) >= settings.threshold;
  return `<b class="${hot ? 'hot' : ''}">${v > 0 ? '+' : ''}${v}</b>`;
}

function liveHtml(base, last) {
  const req = M.dets.A.required;
  const dec = settings.decimals;
  return slotsFor(M.axisMode, M.placement)
    .map((s) => {
      const L = M.live[s.pos];
      const title = M.axisMode === 2 ? `位置 ${s.pos + 1} · ${s.axis} 軸` : `位置 ${s.pos + 1}`;
      const det = M.dets[s.axis];
      const status = M.stable ? '<span class="ok">穩定</span>' : `<span class="warn">穩定中 ${det.progress}/${req}</span>`;
      const baseRaw = base ? base.raws[s.pos] : null;
      const lastRaw = last ? last.readings[s.pos].raw : null;
      return `<div class="card live">
        <div class="row"><b>${title}</b>${status}</div>
        <div class="big">Raw ${L ? L.raw : '—'}</div>
        <div class="muted">Deg ${L ? (L.degrees >= 0 ? '+' : '') + L.degrees.toFixed(dec) : '—'}</div>
        <div class="cmp">初值 ${baseRaw ?? '—'} ${diffHtml(L && baseRaw !== null ? L.raw - baseRaw : null)}</div>
        <div class="cmp">上次 ${lastRaw ?? '—'} ${diffHtml(L && lastRaw !== null ? L.raw - lastRaw : null)}</div>
      </div>`;
    })
    .join('');
}

function recordButtonHtml() {
  const slots = slotsFor(M.axisMode, M.placement);
  const ready = M.stable && slots.every((s) => M.live[s.pos]);
  const redo = slots.every((s) => M.positions[s.pos]);
  const label = ready ? (redo ? '重新記錄' : '記錄') : '讀值穩定中…';
  return `<button class="big-btn" data-act="record" ${ready ? '' : 'disabled'}>${label} ${placementTitle(M.axisMode, M.placement)}</button>`;
}

function reviewHtml(base, last) {
  const raws = M.positions.map((p) => p.raw);
  const degs = M.positions.map((p) => p.degrees);
  const cmp = compare(raws, degs, last ? measurementRaws(last) : null, base);
  const pair = (arr, a, b) => (arr ? `${diffHtml(arr[a])} / ${diffHtml(arr[b])}` : '—');
  return `<div class="card">
    <table>
      <tr><th>Raw</th><th>比上次</th><th>比初值</th></tr>
      <tr><td>1 · 3</td><td>${raws[0]} / ${raws[2]}</td><td>${pair(cmp.vsLast, 0, 2)}</td><td>${pair(cmp.vsBase, 0, 2)}</td></tr>
      <tr><td>2 · 4</td><td>${raws[1]} / ${raws[3]}</td><td>${pair(cmp.vsLast, 1, 3)}</td><td>${pair(cmp.vsBase, 1, 3)}</td></tr>
      <tr><td>Incline(″)</td><td colspan="3">${cmp.incline[0]} / ${cmp.incline[1]}</td></tr>
      <tr><td>CheckSum</td><td colspan="3">${cmp.checkSum[0]} / ${cmp.checkSum[1]}</td></tr>
    </table>
    <button class="big-btn" data-act="save">儲存，量下一個測點</button>
    <div class="btnrow"><button class="ghost" data-act="redo-one">重測某個位置</button><button class="ghost danger" data-act="redo-all">全部重測</button></div>
  </div>`;
}

function renderMeasure() {
  $('measureSetup').hidden = !!M;
  const body = $('measureBody');
  if (!M) {
    body.innerHTML = '';
    return;
  }
  const point = findPoint(M.pointId);
  if (!point) {
    M = null;
    body.innerHTML = '<p class="warn">找不到這個測點</p>';
    $('measureSetup').hidden = false;
    return;
  }
  const base = pointBaseline(point);
  const last = lastBefore(db, point.id, nowIso());
  const chips = Array.from({ length: placementCount(M.axisMode) }, (_, p) => {
    const slots = slotsFor(M.axisMode, p);
    const done = slots.every((s) => M.positions[s.pos]);
    const current = M.view === 'live' && M.placement === p;
    const label = M.axisMode === 2 ? (p === 0 ? '1·2' : '3·4') : String(p + 1);
    const nums = slots.map((s) => M.positions[s.pos]?.raw ?? '').filter((x) => x !== '').join(' ');
    return `<button class="chip${current ? ' cur' : ''}${done ? ' done' : ''}" data-act="pick" data-p="${p}" ${done ? '' : 'disabled'}>${label}<small>${esc(nums)}</small></button>`;
  }).join('');
  const notes = [
    link.connected ? '' : '<p class="warn">儀器未連線</p>',
    link.coefficients || db.coefficients ? '' : '<p class="warn">尚未讀到校正係數，Deg 與 Raw 不準（請到設定頁讀取）</p>',
  ].join('');
  let main;
  if (M.view === 'review') main = reviewHtml(base, last);
  else if (M.placement === null) main = '<p class="muted">點上方要重測的位置</p>';
  else main = liveHtml(base, last) + recordButtonHtml();
  body.innerHTML = `
    <div class="card">
      <div class="row"><b>${esc(point.code)}</b><span class="muted">${esc(point.location)}</span><button class="ghost" data-act="stop">結束</button></div>
      <p class="muted">初值 ${base ? rocString(base.date) : '未設定'} · 上次 ${last ? rocString(last.date) : '無'}</p>
      ${notes}
      <div class="chips">${chips}</div>
    </div>
    ${main}`;
}

// ---------- points ----------
function renderPoints() {
  const site = currentSite();
  if (!site) {
    $('ptList').innerHTML = '<p class="muted">請先在上方新增工地</p>';
    return;
  }
  if (!site.points.length) {
    $('ptList').innerHTML = '<p class="muted">還沒有測點。在下方新增。</p>';
    return;
  }
  const rows = site.points
    .map((p) => {
      const b = pointBaseline(p);
      const base = b
        ? `${rocString(b.date)}<br><span class="mono">${b.raws[0]}/${b.raws[2]} · ${b.raws[1]}/${b.raws[3]}</span>`
        : '<span class="warn">未設定</span>';
      return `<tr><td>${esc(p.code)}</td><td>${esc(p.location)}</td><td>${base}</td><td>${pointMeasurements(db, p.id).length} 次</td>
        <td><button class="ghost" data-pedit="${p.id}">修改</button> <button class="ghost danger" data-pdel="${p.id}">刪除</button></td></tr>`;
    })
    .join('');
  $('ptList').innerHTML = `<table><tr><th>編號</th><th>位置</th><th>初值</th><th>量測</th><th></th></tr>${rows}</table>`;
}

function refreshMeasOptions(point) {
  const list = point ? pointMeasurements(db, point.id) : [];
  $('fMeas').innerHTML = list.length
    ? list
        .slice()
        .reverse()
        .map((m) => `<option value="${m.id}">${rocString(m.date)}　${measurementRaws(m).join(' / ')}</option>`)
        .join('')
    : '<option value="">（沒有量測紀錄）</option>';
}

function onSrcChange() {
  const src = $('fSrc').value;
  $('fMeasWrap').hidden = src !== 'meas';
  $('fManual').hidden = src !== 'raw' && src !== 'deg';
  const unit = src === 'deg' ? 'Deg' : 'Raw';
  ['f1', 'f2', 'f3', 'f4'].forEach((id, i) => {
    $(id).placeholder = `${unit} 位置${i + 1}`;
  });
}

function loadPointForm(point) {
  editingPointId = point?.id ?? null;
  $('ptFormTitle').textContent = point ? `修改測點 ${point.code}` : '新增測點';
  $('fCode').value = point?.code ?? '';
  $('fLoc').value = point?.location ?? '';
  $('fSrc').value = 'none';
  $('fDate').value = rocString(nowIso());
  ['f1', 'f2', 'f3', 'f4'].forEach((id) => {
    $(id).value = '';
  });
  refreshMeasOptions(point);
  $('fMsg').textContent = point ? '新的初值會加在歷史後面，舊的會保留。' : '';
  onSrcChange();
}

function readNumbers(isDeg) {
  const vals = ['f1', 'f2', 'f3', 'f4'].map((id) => $(id).value.trim());
  if (isDeg) {
    const nums = vals.map(Number);
    return vals.every((v, i) => v !== '' && Number.isFinite(nums[i])) ? nums : null;
  }
  return vals.every((v) => /^-?\d+$/.test(v)) ? vals.map(Number) : null;
}

function savePoint() {
  const site = currentSite();
  const msg = (t) => {
    $('fMsg').textContent = t;
  };
  if (!site) return msg('請先在上方新增工地');
  const code = $('fCode').value.trim();
  if (!code) return msg('請輸入測點編號');
  if (site.points.some((p) => p.code === code && p.id !== editingPointId)) return msg(`這個工地已經有 ${code}`);
  const isNew = !editingPointId;
  const point = isNew
    ? { id: uid(), code, location: '', baselines: [] }
    : site.points.find((p) => p.id === editingPointId);
  if (!point) return msg('找不到這個測點');
  const src = $('fSrc').value;
  if (src === 'raw' || src === 'deg') {
    const iso = parseRoc($('fDate').value);
    if (!iso) return msg('建立日期看不懂，請用 89/09/02 這種格式');
    const nums = readNumbers(src === 'deg');
    if (!nums) return msg(src === 'deg' ? '四個 Deg 都要填數字' : '四個 Raw 都要填整數');
    point.baselines.push(
      src === 'raw'
        ? baselineOf(nums, iso, 'manualRaw')
        : baselineOf(nums.map(rawInt), iso, 'manualDegrees', nums),
    );
  } else if (src === 'meas') {
    const m = db.measurements.find((x) => x.id === $('fMeas').value);
    if (!m) return msg('請選一次量測');
    point.baselines.push(baselineOf(measurementRaws(m), m.date, 'measurement', measurementDegrees(m)));
  }
  point.code = code;
  point.location = $('fLoc').value.trim();
  if (isNew) site.points.push(point);
  persist();
  log(`已儲存測點 ${code}`);
  loadPointForm(null);
  renderAll();
  $('fMsg').textContent = '已儲存';
}

function deletePoint(pid) {
  const site = currentSite();
  const p = site?.points.find((x) => x.id === pid);
  if (!p || !confirm(`刪除測點 ${p.code} 與它的所有量測紀錄？無法復原。`)) return;
  site.points = site.points.filter((x) => x.id !== pid);
  db.measurements = db.measurements.filter((m) => m.pointId !== pid);
  persist();
  renderAll();
}

// ---------- records and reports ----------
function renderRecords() {
  const site = currentSite();
  const sel = $('recSel');
  const prev = sel.value;
  sel.innerHTML = site ? site.points.map((p) => `<option value="${p.id}">${esc(p.code)} ${esc(p.location)}</option>`).join('') : '';
  if (site?.points.some((p) => p.id === prev)) sel.value = prev;
  const pt = site?.points.find((p) => p.id === sel.value);
  if (!pt) {
    $('recBody').innerHTML = '<p class="muted">沒有測點</p>';
  } else {
    const base = pointBaseline(pt);
    const ms = pointMeasurements(db, pt.id);
    const pair = (arr, a, b) => (arr ? `${diffHtml(arr[a])} / ${diffHtml(arr[b])}` : '—');
    const rows = ms
      .map((m, i) => {
        const prevM = ms[i - 1];
        const r = measurementRaws(m);
        const cmp = compare(r, measurementDegrees(m), prevM ? measurementRaws(prevM) : null, base);
        return `<tr><td>${rocString(m.date)}${m.imported ? ' <span class="muted">匯入</span>' : ''}</td>
          <td>${r[0]} / ${r[2]}<br>${r[1]} / ${r[3]}</td>
          <td>${pair(cmp.vsLast, 0, 2)}<br>${pair(cmp.vsLast, 1, 3)}</td>
          <td>${pair(cmp.vsBase, 0, 2)}<br>${pair(cmp.vsBase, 1, 3)}</td>
          <td><button class="ghost danger" data-mdel="${m.id}">刪除</button></td></tr>`;
      })
      .reverse()
      .join('');
    $('recBody').innerHTML = `
      <div class="card">
        <p class="muted">初值 ${base ? `${rocString(base.date)}　${base.raws.join(' / ')}` : '未設定'}</p>
        ${rows ? `<table><tr><th>日期</th><th>Raw 1·3 / 2·4</th><th>比上次</th><th>比初值</th><th></th></tr>${rows}</table>` : '<p class="muted">還沒有量測紀錄</p>'}
      </div>`;
  }
  const site2 = currentSite();
  const days = site2 ? measurementDays(db, site2) : [];
  $('expDay').innerHTML = days.map((d) => `<option value="${d}">${rocString(d)}</option>`).join('') || '<option value="">（沒有量測紀錄）</option>';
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

function exportReport() {
  const site = currentSite();
  const day = $('expDay').value;
  if (!site || !day) return $('expMsg').textContent = '請先選擇量測日期';
  const kind = $('expFmt').value;
  const sh = kind === 'day' ? dailyDetail(site, day, db) : summary(site, day, db);
  const label = kind === 'day' ? '單日明細' : '總表';
  const name = `${site.name}_${rocString(day).replace(/\//g, '-')}_${label}.xlsx`;
  download(name, writeXlsx([sh]), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  $('expMsg').textContent = `已產生 ${name}`;
}

async function onImportFile(e) {
  const f = e.target.files[0];
  pendingImport = null;
  $('btnImport').disabled = true;
  if (!f) return;
  try {
    const sheets = await readXlsx(new Uint8Array(await f.arrayBuffer()));
    const parsed = sheets.map(parseImport).filter((r) => r && r.points.length);
    if (!parsed.length) {
      $('impMsg').textContent = '找不到「量測初值」的總表格式。請確認檔案是 .xlsx（不是 .xls），且表頭有「量測初值」。';
      return;
    }
    pendingImport = parsed;
    const lines = parsed.map((r) => {
      const n = r.points.reduce((k, p) => k + p.measurements.length, 0);
      const warn = r.warnings.length ? `<br><span class="warn">${r.warnings.map(esc).join('<br>')}</span>` : '';
      return `${esc(r.sheetName)}：${r.points.length} 個測點、${n} 筆量測${warn}`;
    });
    $('impMsg').innerHTML = lines.join('<br>');
    $('btnImport').disabled = false;
  } catch (err) {
    $('impMsg').textContent = `讀取失敗：${err.message}。若是舊版 .xls，請先在 Excel 另存為 .xlsx。`;
  }
}

function importReport() {
  const site = currentSite();
  if (!site || !pendingImport) return;
  const total = { newPoints: 0, updatedPoints: 0, baselinesChanged: 0, measurementsAdded: 0, skippedDuplicates: 0 };
  for (const r of pendingImport) {
    const s = applyImport(db, site, r);
    for (const k of Object.keys(total)) total[k] += s[k];
  }
  persist();
  pendingImport = null;
  $('btnImport').disabled = true;
  $('impMsg').textContent = `完成：新增測點 ${total.newPoints}、更新測點 ${total.updatedPoints}、初值更新 ${total.baselinesChanged}、新增量測 ${total.measurementsAdded}` +
    (total.skippedDuplicates ? `、同日已有紀錄略過 ${total.skippedDuplicates}` : '');
  log(`匯入完成：${total.measurementsAdded} 筆量測`);
  renderAll();
}

// ---------- settings and coefficients ----------
function buildCoefInputs() {
  const names = ['A1', 'A2', 'A3', 'A4', 'B1', 'B2', 'B3', 'B4'];
  $('coefGrid').innerHTML = names
    .map((n, i) => `<label class="coef">${n}<input id="c${i}" autocomplete="off" autocapitalize="characters"></label>`)
    .join('');
}

function fillCoef(texts) {
  texts.forEach((t, i) => {
    $(`c${i}`).value = t;
  });
}

function renderSettings() {
  $('setAxis').value = String(settings.axisMode);
  $('setSens').value = String(settings.sensitivity);
  $('setThr').value = String(settings.threshold);
  $('setDec').value = String(settings.decimals);
  $('setCode').value = settings.linkCode;
  const stored = link.coefficientTexts || (db.coefficients ? db.coefficients.a.concat(db.coefficients.b).map((v) => String(v)) : null);
  if (stored && !$('c0').value) fillCoef(stored);
  $('snVal').textContent = link.serial || '—';
}

async function readCoefficientsClicked() {
  if (!link.connected) return ($('coefMsg').textContent = '請先連線儀器');
  $('coefMsg').textContent = '讀取中…';
  try {
    const c = await link.readCoefficients();
    db.coefficients = c;
    persist();
    fillCoef(link.coefficientTexts);
    $('coefMsg').textContent = '已讀取並儲存。';
  } catch (e) {
    $('coefMsg').textContent = `讀取失敗：${e.message}`;
  }
}

async function writeCoefficientsClicked() {
  if (!link.connected) return ($('coefMsg').textContent = '請先連線儀器');
  let encoded;
  try {
    encoded = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => encodeInput($(`c${i}`).value));
  } catch {
    return ($('coefMsg').textContent = '有係數格式不正確，沒有寫入任何值');
  }
  if (!confirm('確定要把 8 個係數寫入儀器？這會改變之後所有 Deg / Raw 的計算。')) return;
  const failed = [];
  for (let i = 0; i < 8; i++) {
    $('coefMsg').textContent = `寫入第 ${i + 1} / 8 個…`;
    try {
      const f = await link.request(writeCoefficientCmd(i, encoded[i]), 3000);
      if (!isWriteAck(f, i)) failed.push(i + 1);
    } catch {
      failed.push(i + 1);
    }
    await sleep(400);
  }
  if (failed.length) {
    $('coefMsg').textContent = `第 ${failed.join('、')} 個沒有收到儀器確認，請再試一次。`;
    return;
  }
  $('coefMsg').textContent = '8 個係數都已寫入，正在重新讀取確認…';
  await readCoefficientsClicked();
}

// ---------- backup ----------
function exportBackup() {
  const stamp = dayKey(nowIso()).replace(/-/g, '');
  download(`tiltlog-備份-${stamp}.json`, new TextEncoder().encode(JSON.stringify(db, null, 1)), 'application/json');
  $('bkMsg').textContent = '已產生備份檔。請妥善保存。';
}

async function importBackup(e) {
  const f = e.target.files[0];
  if (!f) return;
  try {
    const data = JSON.parse(await f.text());
    if (!Array.isArray(data.sites) || !Array.isArray(data.measurements)) throw new Error('不是傾斜量測的備份檔');
    if (!confirm('匯入備份會取代目前這台手機上的所有資料。確定匯入？')) return;
    db = Object.assign(emptyDb(), data);
    siteId = db.sites[0]?.id ?? null;
    persist();
    $('bkMsg').textContent = `已匯入：${db.sites.length} 個工地、${db.measurements.length} 筆量測。`;
    renderAll();
  } catch (err) {
    $('bkMsg').textContent = `匯入失敗：${err.message}`;
  }
  e.target.value = '';
}

// ---------- rendering ----------
function renderAll() {
  renderSites();
  renderPoints();
  renderSetupPoints();
  renderRecords();
  renderSettings();
  renderMeasure();
}

function renderSetupPoints() {
  const site = currentSite();
  const prev = $('ptSel').value;
  $('ptSel').innerHTML = site?.points.length
    ? site.points.map((p) => `<option value="${p.id}">${esc(p.code)} ${esc(p.location)}</option>`).join('')
    : '<option value="">（這個工地還沒有測點）</option>';
  if (site?.points.some((p) => p.id === prev)) $('ptSel').value = prev;
}

// ---------- wiring ----------
function wire() {
  document.querySelectorAll('.tab').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
  $('siteSel').addEventListener('change', (e) => {
    siteId = e.target.value;
    M = null;
    renderAll();
  });
  $('btnNewSite').addEventListener('click', newSite);
  $('btnDelSite').addEventListener('click', deleteSite);
  $('btnConnect').addEventListener('click', connectClicked);
  $('btnDisconnect').addEventListener('click', () => {
    M = null;
    link.disconnect();
    renderMeasure();
  });

  $('btnStart').addEventListener('click', startMeasure);
  $('measureBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    if (!b || !M) return;
    switch (b.dataset.act) {
      case 'pick': pickPlacement(Number(b.dataset.p)); break;
      case 'record': recordPlacement(); break;
      case 'redo-one': redoOne(); break;
      case 'redo-all': redoAll(); break;
      case 'save': saveMeasurement(); break;
      case 'stop': M = null; renderMeasure(); break;
      default: break;
    }
  });

  $('ptList').addEventListener('click', (e) => {
    const edit = e.target.closest('[data-pedit]');
    const del = e.target.closest('[data-pdel]');
    if (edit) loadPointForm(currentSite()?.points.find((p) => p.id === edit.dataset.pedit) || null);
    if (del) deletePoint(del.dataset.pdel);
  });
  $('fSrc').addEventListener('change', onSrcChange);
  $('btnSavePt').addEventListener('click', savePoint);
  $('btnNewPt').addEventListener('click', () => loadPointForm(null));

  $('recSel').addEventListener('change', renderRecords);
  $('recBody').addEventListener('click', (e) => {
    const b = e.target.closest('[data-mdel]');
    if (!b || !confirm('刪除這筆量測？')) return;
    db.measurements = db.measurements.filter((m) => m.id !== b.dataset.mdel);
    persist();
    renderAll();
  });
  $('btnExport').addEventListener('click', exportReport);
  $('impFile').addEventListener('change', onImportFile);
  $('btnImport').addEventListener('click', importReport);

  $('setAxis').addEventListener('change', (e) => { settings.axisMode = Number(e.target.value); saveSettings(); });
  $('setSens').addEventListener('change', (e) => { settings.sensitivity = Number(e.target.value); saveSettings(); });
  $('setThr').addEventListener('change', (e) => { settings.threshold = Math.max(1, Number(e.target.value) || 10); saveSettings(); renderMeasure(); });
  $('setDec').addEventListener('change', (e) => { settings.decimals = Number(e.target.value); saveSettings(); renderMeasure(); });
  $('setCode').addEventListener('change', (e) => { settings.linkCode = e.target.value.trim() || '123456'; saveSettings(); });
  $('btnReadCoef').addEventListener('click', readCoefficientsClicked);
  $('btnWriteCoef').addEventListener('click', writeCoefficientsClicked);

  $('btnBackupOut').addEventListener('click', exportBackup);
  $('btnBackupIn').addEventListener('change', importBackup);

  $('btnCopyLog').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(logLines.join('\n'));
      $('btnCopyLog').textContent = '已複製';
    } catch {
      $('btnCopyLog').textContent = '無法複製，請長按文字選取';
    }
  });
}

buildCoefInputs();
wire();
showTab('measure');
setConn('idle', '');
renderAll();
if (!TiltLink.supported()) log('這個瀏覽器不支援 Web Bluetooth。電腦請用 Chrome 或 Edge；iPhone 請用 Bluefy。');
log('就緒');
