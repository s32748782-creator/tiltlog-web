// Conversions and the stability check (port of TiltFormula, StabilityDetector and cmdAnalyze).

export const RAW_SCALE = 25000;
export const IDENTITY = { a: [0, 0, 1, 0], b: [0, 0, 1, 0] };

/** getDeg: f = 7.2 x sensor, deg = C1 f^3 + C2 f^2 + C3 f + C4 (axis A or B). */
export function degreesFromSensor(sensor, axis, coeffs) {
  const c = axis === 'A' ? coeffs.a : coeffs.b;
  const f = 7.2 * sensor;
  return c[0] * f * f * f + c[1] * f * f + c[2] * f + c[3];
}

/** getRaw: sin(deg) x 25000, not truncated. */
export function rawOf(deg) {
  return Math.sin((Math.PI * deg) / 180) * RAW_SCALE;
}

/** Raw as stored in the reports: Java (int) cast truncates toward zero. */
export function rawInt(deg) {
  return Math.trunc(rawOf(deg));
}

/** Inverse of rawOf, used when a baseline is typed as Raw. */
export function degFromRaw(raw) {
  const r = Math.max(-1, Math.min(1, raw / RAW_SCALE));
  return (Math.asin(r) * 180) / Math.PI;
}

/** Incline in arc-seconds between opposite positions: (deg1 - deg2) / 2 x 3600, truncated. */
export function inclineSeconds(d1, d2) {
  return Math.trunc(((d1 - d2) / 2) * 3600);
}

const roundHalfAway = (x) => (x < 0 ? -Math.round(-x) : Math.round(x));

/**
 * AxisLink.verifyData: the reading (rounded to 3 decimals) must repeat `required` times in a row.
 * Once ready it stays ready while the change is within `threshold`.
 */
export class Stability {
  constructor(required) {
    this.required = required;
    this.threshold = 0.002;
    this.count = 0;
    this.prev = 0;
  }

  /** Sensitivity 1...9 -> 3...11 repeats (1 = faster, 2 = default). */
  static forSensitivity(s) {
    return new Stability(Math.min(Math.max(s, 1), 9) + 2);
  }

  get progress() {
    return Math.min(this.count, this.required);
  }

  feed(value) {
    const rounded = Math.fround(roundHalfAway(value * 1000) / 1000);
    if (this.prev === rounded) {
      this.count = Math.min(this.count + 1, this.required);
      return this.count === this.required;
    }
    if (this.count !== this.required) {
      this.prev = rounded;
      this.count = 0;
      return false;
    }
    if (Math.abs(rounded - this.prev) <= this.threshold) return true;
    this.count = 0;
    this.prev = rounded;
    return false;
  }
}
