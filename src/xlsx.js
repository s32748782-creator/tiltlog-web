// .xlsx writer and reader without libraries (port of XLSX.swift and Zip.swift).
// Writer: ZIP with stored entries and inline strings. Reader: ZIP central directory, deflate
// through DecompressionStream('deflate-raw') (Chrome, Edge, Safari 16.4+ and Bluefy).

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Cell style indexes into STYLES (cellXfs). */
export const STYLE = {
  plain: 0,
  header: 1,
  box: 2,
  number: 3,
  numberBlue: 4,
  blueCenter: 5,
  greyText: 6,
  decimal6: 7,
  bold: 8,
  blueText: 9,
};

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = (CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

export class Sheet {
  constructor(name) {
    this.name = safeName(name);
    this.cells = new Map(); // 'r,c' -> { text } | { num } plus style s
    this.merges = [];
    this.widths = {};
    this.heights = {};
  }

  put(r, c, cell) {
    this.cells.set(`${r},${c}`, cell);
  }

  text(r, c, s, style = STYLE.plain) {
    this.put(r, c, { text: String(s), s: style });
  }

  num(r, c, n, style = STYLE.number) {
    this.put(r, c, { num: n, s: style });
  }

  get(r, c) {
    return this.cells.get(`${r},${c}`);
  }

  /** Styles every empty cell of the range (so the borders draw) and records the merge. */
  merge(r1, c1, r2, c2, style) {
    for (let r = r1; r <= r2; r++) {
      for (let c = c1; c <= c2; c++) if (!this.get(r, c)) this.text(r, c, '', style);
    }
    if (r1 !== r2 || c1 !== c2) this.merges.push(`${ref(r1, c1)}:${ref(r2, c2)}`);
  }
}

export function colName(c) {
  let n = c + 1;
  let s = '';
  while (n > 0) {
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

export function ref(r, c) {
  return `${colName(c)}${r + 1}`;
}

export function parseRef(text) {
  const m = /^([A-Z]+)(\d+)$/.exec(text);
  if (!m) return null;
  let c = 0;
  for (const ch of m[1]) c = c * 26 + (ch.charCodeAt(0) - 64);
  return { r: Number(m[2]) - 1, c: c - 1 };
}

function safeName(name) {
  const s = String(name || 'Sheet1').replace(/[[\]:*?/\\]/g, '_');
  return s.slice(0, 31);
}

const esc = (s) =>
  String(s)
    .replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch])
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

const unesc = (s) =>
  s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);/g, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e];
  });

const numText = (n) => (n === Math.trunc(n) && Math.abs(n) < 1e15 ? String(n) : String(Number(n.toPrecision(12))));

const u16 = (n) => [n & 0xff, (n >>> 8) & 0xff];
const u32 = (n) => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];

function concat(parts) {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const bytes = (...arrs) => concat(arrs.map((a) => (a instanceof Uint8Array ? a : Uint8Array.from(a))));

/** ZIP with stored (uncompressed) entries. */
function zipStored(files) {
  const parts = [];
  const central = [];
  let offset = 0;
  const dosDate = ((2024 - 1980) << 9) | (1 << 5) | 1;
  for (const f of files) {
    const name = enc.encode(f.name);
    const crc = crc32(f.data);
    const size = f.data.length;
    const local = bytes(
      u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(dosDate),
      u32(crc), u32(size), u32(size), u16(name.length), u16(0),
    );
    parts.push(local, name, f.data);
    central.push(
      bytes(
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(0), u16(dosDate),
        u32(crc), u32(size), u32(size), u16(name.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(offset),
      ),
      name,
    );
    offset += local.length + name.length + size;
  }
  const cdSize = central.reduce((n, p) => n + p.length, 0);
  const end = bytes(
    u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
    u32(cdSize), u32(offset), u16(0),
  );
  return concat([...parts, ...central, end]);
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.000000"/></numFmts><fonts count="3"><font><sz val="12"/><name val="Times New Roman"/><family val="1"/></font><font><sz val="12"/><color rgb="FF1F2FD6"/><name val="Times New Roman"/><family val="1"/></font><font><b/><sz val="12"/><name val="Times New Roman"/><family val="1"/></font></fonts><fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE6E6E6"/><bgColor indexed="64"/></patternFill></fill></fills><borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border><border><left style="thin"><color auto="1"/></left><right style="thin"><color auto="1"/></right><top style="thin"><color auto="1"/></top><bottom style="thin"><color auto="1"/></bottom><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="10"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf><xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="1" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="1" fontId="1" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf><xf numFmtId="0" fontId="0" fillId="2" borderId="1" xfId="0" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1" shrinkToFit="0"/></xf><xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf><xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/><xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function sheetXml(sh) {
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  x += '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">';
  const cols = Object.keys(sh.widths).map(Number).sort((a, b) => a - b);
  if (cols.length) {
    x += '<cols>' + cols.map((c) => `<col min="${c + 1}" max="${c + 1}" width="${sh.widths[c]}" customWidth="1"/>`).join('') + '</cols>';
  }
  const rows = new Map();
  for (const [key, cell] of sh.cells) {
    const [r, c] = key.split(',').map(Number);
    if (!rows.has(r)) rows.set(r, []);
    rows.get(r).push([c, cell]);
  }
  x += '<sheetData>';
  for (const r of [...rows.keys()].sort((a, b) => a - b)) {
    const ht = sh.heights[r] ? ` ht="${sh.heights[r]}" customHeight="1"` : '';
    x += `<row r="${r + 1}"${ht}>`;
    for (const [c, cell] of rows.get(r).sort((a, b) => a[0] - b[0])) {
      const a = ref(r, c);
      if ('num' in cell) x += `<c r="${a}" s="${cell.s}"><v>${numText(cell.num)}</v></c>`;
      else if (cell.text === '') x += `<c r="${a}" s="${cell.s}"/>`;
      else x += `<c r="${a}" s="${cell.s}" t="inlineStr"><is><t xml:space="preserve">${esc(cell.text)}</t></is></c>`;
    }
    x += '</row>';
  }
  x += '</sheetData>';
  if (sh.merges.length) {
    x += `<mergeCells count="${sh.merges.length}">` + sh.merges.map((m) => `<mergeCell ref="${m}"/>`).join('') + '</mergeCells>';
  }
  x += '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/></worksheet>';
  return x;
}

function contentTypes(n) {
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>';
  for (let i = 1; i <= Math.max(n, 1); i++) {
    x += `<Override PartName="/xl/worksheets/sheet${i}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`;
  }
  return x + '</Types>';
}

const ROOT_RELS = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';

function workbookXml(sheets) {
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>';
  sheets.forEach((s, i) => {
    x += `<sheet name="${esc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`;
  });
  return x + '</sheets></workbook>';
}

function workbookRels(n) {
  let x = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">';
  for (let i = 1; i <= Math.max(n, 1); i++) {
    x += `<Relationship Id="rId${i}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i}.xml"/>`;
  }
  return x + `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
}

/** Builds an .xlsx file. Returns the bytes. */
export function writeXlsx(sheets) {
  const files = [
    { name: '[Content_Types].xml', data: enc.encode(contentTypes(sheets.length)) },
    { name: '_rels/.rels', data: enc.encode(ROOT_RELS) },
    { name: 'xl/workbook.xml', data: enc.encode(workbookXml(sheets)) },
    { name: 'xl/_rels/workbook.xml.rels', data: enc.encode(workbookRels(sheets.length)) },
    { name: 'xl/styles.xml', data: enc.encode(STYLES) },
  ];
  sheets.forEach((s, i) => files.push({ name: `xl/worksheets/sheet${i + 1}.xml`, data: enc.encode(sheetXml(s)) }));
  return zipStored(files);
}

/** Raw DEFLATE (RFC 1951) through the platform decoder. */
export async function inflateRaw(data) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function unzip(data) {
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 .xlsx 檔（找不到 ZIP 目錄）');
  const total = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map();
  for (let k = 0; k < total; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('ZIP 目錄損毀');
    const method = dv.getUint16(p + 10, true);
    const comp = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOffset = dv.getUint32(p + 42, true);
    const name = dec.decode(data.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    const start = localOffset + 30 + dv.getUint16(localOffset + 26, true) + dv.getUint16(localOffset + 28, true);
    const raw = data.subarray(start, start + comp);
    if (method === 0) out.set(name, raw.slice());
    else if (method === 8) out.set(name, await inflateRaw(raw));
    else throw new Error(`不支援的壓縮方式 ${method}`);
  }
  return out;
}

const attr = (attrs, name) => {
  const m = new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attrs);
  return m ? unesc(m[1]) : null;
};

function sharedStrings(xml) {
  if (!xml) return [];
  return [...xml.matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => {
    const body = m[1].replace(/<rPh[\s\S]*?<\/rPh>/g, '');
    return [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((t) => unesc(t[1])).join('');
  });
}

function parseCells(xml, shared) {
  const cells = new Map();
  for (const m of xml.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const pos = parseRef(attr(m[1], 'r') || '');
    if (!pos) continue;
    const t = attr(m[1], 't');
    const inner = m[2] || '';
    let value;
    if (t === 'inlineStr') {
      value = [...inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => unesc(x[1])).join('');
    } else {
      const v = /<v>([\s\S]*?)<\/v>/.exec(inner);
      if (!v) continue;
      const raw = unesc(v[1]);
      if (t === 's') value = shared[Number(raw)] ?? '';
      else if (t === 'str' || t === 'e' || t === 'b') value = raw;
      else {
        value = Number(raw);
        if (!Number.isFinite(value)) continue;
      }
    }
    if (value === '' || value === undefined) continue;
    cells.set(`${pos.r},${pos.c}`, value);
  }
  return cells;
}

/** Reads every sheet: [{ name, cells: Map('r,c' -> string | number) }]. Zero-based rows and columns. */
export async function readXlsx(data) {
  const files = await unzip(data);
  const need = (n) => {
    if (!files.has(n)) throw new Error(`檔案缺少 ${n}`);
    return dec.decode(files.get(n));
  };
  const wb = need('xl/workbook.xml');
  const rels = new Map();
  for (const m of need('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    rels.set(attr(m[1], 'Id'), attr(m[1], 'Target'));
  }
  const shared = sharedStrings(files.has('xl/sharedStrings.xml') ? dec.decode(files.get('xl/sharedStrings.xml')) : '');
  const sheets = [];
  for (const m of wb.matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const name = attr(m[1], 'name') || 'Sheet';
    let target = rels.get(attr(m[1], 'r:id'));
    if (!target) continue;
    target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;
    if (!files.has(target)) continue;
    sheets.push({ name, cells: parseCells(dec.decode(files.get(target)), shared) });
  }
  return sheets;
}
