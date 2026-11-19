// Calibration coefficient codec (port of cmdAnalyze.getParamToCmd / getParam and Utils.getVerifyDatas).
// A value is 7 bytes: sign(1) integer(1, 2 digits) fraction(3, 6 digits) exponent sign(1) exponent(1, 2 digits).
import { bytesToHex, hexToBytes } from './protocol.js';

const DIGITS = /^\d+$/;

export class CodecError extends Error {}

function javaDoubleString(v) {
  if (Number.isInteger(v) && Math.abs(v) < 1e7) return v.toFixed(1);
  let s = v.toFixed(6);
  while (s.endsWith('0')) s = s.slice(0, -1);
  return s;
}

/** 14 hex characters -> { value, text } using the original app's text form, e.g. "1.00021E0". */
export function decodeHex(text) {
  if (text.length !== 14) return null;
  const part = (a, b) => text.slice(a, b);
  const intText = part(2, 4);
  const fracText = part(4, 10);
  const expText = part(12, 14);
  if (!DIGITS.test(intText) || !DIGITS.test(fracText) || !DIGITS.test(expText)) return null;
  const negative = part(0, 2) === '01';
  const magnitude = Number(`${Number(intText)}.${fracText}`);
  const mantissa = negative ? -magnitude : magnitude;
  const expNegative = part(10, 12) === '01';
  const exp = Number(expText);
  const value = mantissa * Math.pow(10, expNegative ? -exp : exp);
  let out = javaDoubleString(mantissa);
  if (part(10, 12) === '00') out += 'E' + exp;
  else if (expNegative) out += 'E-' + exp;
  return { value, text: out };
}

/** Decodes one 7-byte field from a coefficient reply. */
export function decodeField(bytes) {
  if (!bytes || bytes.length !== 7) return null;
  return decodeHex(bytesToHex(bytes, ''));
}

function mantissaFixed(upper) {
  const i = upper.indexOf('E');
  if (i < 0) return upper;
  const mantissa = upper.slice(0, i);
  if (mantissa.includes('.')) return upper;
  return mantissa + '.0' + upper.slice(i);
}

/** 1.234567E-5 style with 6 fraction digits. */
function scientific(value) {
  const [m, e] = value.toExponential(6).split('e');
  const n = Number(e);
  return `${m}E${n < 0 ? '-' : ''}${Math.abs(n)}`;
}

/** Literal port of getParamToCmd: returns the 14-character hex text. */
export function originalHex(param) {
  let p = param.toUpperCase();
  if (!p) throw new CodecError('empty');
  const first = p[0];
  const signHex = first === '-' ? '01' : '00';
  if (first === '-' || first === '+') p = p.slice(1);
  let value;
  const dot = p.indexOf('.');
  if (dot >= 0) {
    const intPart = p.slice(0, dot);
    if (intPart.length > 2) throw new CodecError('outOfRange');
    value = signHex + (intPart.length < 2 ? '0' + intPart : intPart);
    const rest = p.slice(dot + 1);
    const e = rest.indexOf('E');
    if (e >= 0) {
      let frac = rest.slice(0, e);
      if (frac.length > 6) frac = frac.slice(0, 6);
      value += frac + '0'.repeat(6 - frac.length);
      const expPart = rest.slice(e);
      value += expPart.includes('E-') ? '01' : '00';
      const digits = expPart.replace(/[E+-]/g, '');
      if (digits.length > 2 || !DIGITS.test(digits)) throw new CodecError('outOfRange');
      value += digits.length < 2 ? '0' + digits : digits;
    } else if (rest.length > 5) {
      value += rest.slice(0, 6);
    } else {
      value += rest;
    }
  } else {
    if (p.length > 2) throw new CodecError('outOfRange');
    value = signHex + (p.length < 2 ? '0' + p : p);
  }
  if (!DIGITS.test(value)) throw new CodecError('invalidNumber');
  if (value.length < 14) value += '0'.repeat(14 - value.length);
  if (value.length !== 14) throw new CodecError('outOfRange');
  return value;
}

/** Keeps the user's own form when it encodes without losing digits; otherwise uses scientific form. */
function normalizedText(text, value) {
  const own = mantissaFixed(text.toUpperCase());
  for (const candidate of [own, scientific(value)]) {
    try {
      const decoded = decodeHex(originalHex(candidate));
      if (decoded && Math.abs(decoded.value - value) <= Math.max(Math.abs(value), 1e-300) * 1e-9) {
        return candidate;
      }
    } catch {
      // try the next form
    }
  }
  return scientific(value);
}

/** Encodes a number typed by the user into the 7 bytes sent to the instrument. */
export function encodeInput(input) {
  const trimmed = String(input ?? '').trim();
  if (!trimmed) throw new CodecError('empty');
  const value = Number(trimmed);
  if (!Number.isFinite(value)) throw new CodecError('invalidNumber');
  const bytes = hexToBytes(originalHex(normalizedText(trimmed, value)));
  if (!bytes || bytes.length !== 7) throw new CodecError('invalidNumber');
  return bytes;
}
