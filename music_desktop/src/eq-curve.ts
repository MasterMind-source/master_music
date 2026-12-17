import type { InsertEffect } from "./desktop-types";

const bands = ["low", "band1", "band2", "band3", "band4", "high"] as const;
export type EqBand = typeof bands[number] | "hp" | "lp";
const defaults = [160, 300, 1000, 2500, 6000, 9000];
type Section = [number, number, number, number, number]; // b0, b1, b2, a1, a2

function section(kind: number, frequency: number, db: number, rate: number, q?: number): Section {
  const a = 10 ** (db / 40);
  const w = 2 * Math.PI * Math.min(frequency, rate * 0.45) / rate;
  const s = Math.sin(w), c = Math.cos(w);
  const alpha = q !== undefined ? s / (2 * q) : kind === 1
    ? s * Math.sinh(Math.LN2 * 0.5 * w / s) : s / Math.SQRT2;
  const t = 2 * Math.sqrt(a) * alpha;
  const normalize = (b0: number, b1: number, b2: number, a0: number, a1: number, a2: number): Section =>
    [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  const p = a + 1, m = a - 1;
  switch (kind) {
    case 0: return normalize(a * (p - m*c + t), 2*a * (m - p*c), a * (p - m*c - t),
      p + m*c + t, -2 * (m + p*c), p + m*c - t);
    case 2: return normalize(a * (p + m*c + t), -2*a * (m + p*c), a * (p + m*c - t),
      p - m*c + t, 2 * (m - p*c), p - m*c - t);
    case 3: return normalize((1+c)/2, -1-c, (1+c)/2, 1+alpha, -2*c, 1-alpha);
    case 4: return normalize((1-c)/2, 1-c, (1-c)/2, 1+alpha, -2*c, 1-alpha);
    case 5: return normalize(1, -2*c, 1, 1+alpha, -2*c, 1-alpha);
    case 6: return normalize(alpha, 0, -alpha, 1+alpha, -2*c, 1-alpha);
    case 1: return normalize(1+alpha*a, -2*c, 1-alpha*a, 1+alpha/a, -2*c, 1-alpha/a);
    default: throw RangeError("invalid_eq_type");
  }
}

// Compile once per edit. Per-band bypass is a read-only UI mask, never an engine parameter.
export function eqCurve(effect: InsertEffect, sampleRate: number, bypassedBands: readonly EqBand[] = []) {
  if (!(sampleRate > 0 && Number.isFinite(sampleRate))) throw RangeError("invalid_sample_rate");
  const params = effect.parameters ?? {};
  if (effect.bypassed || (params.enable ?? 1) < 0.5) return (_hz: number) => 0;
  const sections: Section[] = [];
  const hp = params.hp_freq ?? 0, lp = params.lp_freq ?? 0;
  // Standalone passes always use Butterworth Q. LP at the guard is disabled.
  if (hp >= 20 && !bypassedBands.includes("hp"))
    sections.push(section(3, Math.max(hp, sampleRate * 1e-6), 0, sampleRate));
  bands.forEach((key, i) => {
    const kind = params[key + "_type"] ?? (i === 0 ? 0 : i === 5 ? 2 : 1);
    const gain = params[key + "_gain"] ?? 0;
    if (!bypassedBands.includes(key) && (gain !== 0 || kind >= 3))
      sections.push(section(kind, params[key + "_freq"] ?? defaults[i], gain, sampleRate, params[key + "_q"]));
  });
  if (lp > 0 && lp < sampleRate * 0.45 && !bypassedBands.includes("lp"))
    sections.push(section(4, Math.max(lp, sampleRate * 1e-6), 0, sampleRate));
  const master = Math.fround(10 ** ((params.master_gain ?? 0) / 20));
  return (hz: number) => {
    const w = 2 * Math.PI * hz / sampleRate;
    const c = Math.cos(w), s = Math.sin(w), c2 = Math.cos(2*w), s2 = Math.sin(2*w);
    let db = 20 * Math.log10(master);
    for (const [b0, b1, b2, a1, a2] of sections) {
      const numerator = Math.hypot(b0 + b1*c + b2*c2, b1*s + b2*s2);
      const denominator = Math.hypot(1 + a1*c + a2*c2, a1*s + a2*s2);
      db += 20 * Math.log10(numerator / denominator);
    }
    return db;
  };
}
