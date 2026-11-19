// Modbus RTU frames and replies of the USR tiltmeter (port of Modbus.swift and cmdClass).

export function hexToBytes(text) {
  const clean = String(text).replace(/\s+/g, '');
  if (clean.length % 2 !== 0 || /[^0-9a-fA-F]/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function bytesToHex(bytes, sep = ' ') {
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join(sep);
}

export function crc16(bytes) {
  let crc = 0xffff;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 1 ? (crc >> 1) ^ 0xa001 : crc >> 1;
  }
  return crc & 0xffff;
}

/** Appends the Modbus CRC (low byte first). */
export function withCrc(body) {
  const c = crc16(body);
  const out = new Uint8Array(body.length + 2);
  out.set(body, 0);
  out[body.length] = c & 0xff;
  out[body.length + 1] = c >> 8;
  return out;
}

export function crcValid(frame) {
  if (!frame || frame.length < 4) return false;
  const c = crc16(frame.subarray(0, frame.length - 2));
  return frame[frame.length - 2] === (c & 0xff) && frame[frame.length - 1] === c >> 8;
}

/** Commands the original app sends (station address 1). */
export const CMD = {
  realData: withCrc([1, 3, 0, 0, 0, 8]),        // Constants.REAL_DATA_CMD
  serial: withCrc([1, 3, 0, 5, 0, 2]),          // SN register 0x0005
  coeffFirst: withCrc([1, 3, 1, 0, 0, 0x0a]),   // A1..A4, B1 (DATA_VERIFY_SEND_5)
  coeffSecond: withCrc([1, 3, 1, 5, 0, 6]),     // B2..B4 (DATA_VERIFY_SEND_3)
};

/** Writes coefficient `index` (0 = A1 ... 7 = B4) with its 7-byte encoding. */
export function writeCoefficientCmd(index, encoded7) {
  return withCrc([1, 0x15, 1, index, 0, 1, ...encoded7]);
}

export function isWriteAck(frame, index) {
  return !!frame && frame.length >= 5 && frame[1] === 0x15 && frame[4] === index;
}

/**
 * Collects notification chunks into complete frames (same rules as FrameAssembler.swift):
 * a frame ends when its trailing CRC matches; the declared byte count is tried first.
 */
export class FrameAssembler {
  constructor(maxLength = 256) {
    this.buf = [];
    this.maxLength = maxLength;
  }

  reset() {
    this.buf = [];
  }

  feed(chunk) {
    for (const b of chunk) this.buf.push(b);
    while (this.buf.length && this.buf[0] !== 1) this.buf.shift();
    if (this.buf.length > this.maxLength) {
      this.buf = [];
      return null;
    }
    if (this.buf.length < 5) return null;
    if (this.buf[1] === 3) {
      const declared = 3 + this.buf[2] + 2;
      if (this.buf.length >= declared) {
        const candidate = Uint8Array.from(this.buf.slice(0, declared));
        if (crcValid(candidate)) {
          this.buf = this.buf.slice(declared);
          return candidate;
        }
      }
    }
    const whole = Uint8Array.from(this.buf);
    if (crcValid(whole)) {
      this.buf = [];
      return whole;
    }
    return null;
  }
}

/** SurveyActivity.parseData: floats are stored word-swapped (bytes 5,6,3,4 etc.). */
export function decodeRealData(frame) {
  if (!frame || frame.length < 21 || frame[1] !== 3 || !crcValid(frame)) return null;
  const f = (a, b, c, d) =>
    new DataView(Uint8Array.from([frame[a], frame[b], frame[c], frame[d]]).buffer).getFloat32(0);
  return {
    angleA: f(5, 6, 3, 4),
    tempA: f(9, 10, 7, 8),
    angleB: f(13, 14, 11, 12),
    tempB: f(17, 18, 15, 16),
  };
}

/** Serial number: bytes 3...6 as an unsigned integer (OperationPanelActivity). */
export function decodeSerial(frame) {
  if (!frame || frame.length < 9 || frame[1] !== 3 || !crcValid(frame)) return null;
  const v = ((frame[3] << 24) | (frame[4] << 16) | (frame[5] << 8) | frame[6]) >>> 0;
  return String(v);
}

/** Splits a coefficient reply into `count` fields of 7 bytes each. */
export function decodeCoefficientFields(frame, count) {
  if (!frame || frame.length < 3 + count * 7 + 2 || frame[1] !== 3) return null;
  return Array.from({ length: count }, (_, i) => frame.slice(3 + i * 7, 3 + i * 7 + 7));
}
