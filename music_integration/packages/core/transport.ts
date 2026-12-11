import type { Timeline } from "./contracts.js";
export function barBeat(t: Timeline, bar: number) {
  const meters = t.meter_map?.length
    ? t.meter_map
    : [{ beat: 0, numerator: t.numerator, denominator: t.denominator }];
  for (let i = 0; i < meters.length; i++) {
    const m = meters[i],
      size = (m.numerator * 4) / m.denominator,
      end = meters[i + 1]?.beat ?? Infinity,
      count = Math.ceil((end - m.beat) / size);
    if (bar < count) {
      const start = m.beat + Math.floor(bar) * size;
      return start + (bar % 1) * Math.min(size, end - start);
    }
    bar -= count;
  }
  throw Error("invalid_meter_map");
}
type TempoPoint = { beat: number; bpm: number; curve?: string };
function slope(p: TempoPoint, next?: TempoPoint) {
  return p.curve === "linear" && next
    ? (next.bpm - p.bpm) / (next.beat - p.beat)
    : 0;
}
function duration(bpm: number, k: number, width: number) {
  return Math.abs(k) < 1e-9
    ? (width * 60) / bpm
    : (60 * Math.log1p((k * width) / bpm)) / k;
}
export function beatSeconds(t: Timeline, beat: number) {
  const points = t.tempo_map?.length ? t.tempo_map : [{ beat: 0, bpm: t.bpm }];
  let seconds = 0;
  for (let i = 0; i < points.length; i++) {
    const p = points[i],
      end = Math.min(beat, points[i + 1]?.beat ?? Infinity);
    if (end > p.beat)
      seconds += duration(p.bpm, slope(p, points[i + 1]), end - p.beat);
    if (end === beat) break;
  }
  return seconds;
}
export function secondsBeat(t: Timeline, seconds: number) {
  const points = t.tempo_map?.length ? t.tempo_map : [{ beat: 0, bpm: t.bpm }];
  for (let i = 0; i < points.length; i++) {
    const p = points[i],
      k = slope(p, points[i + 1]),
      dt = duration(p.bpm, k, (points[i + 1]?.beat ?? Infinity) - p.beat);
    if (seconds <= dt)
      return (
        p.beat +
        (Math.abs(k) < 1e-9
          ? (seconds * p.bpm) / 60
          : (p.bpm * Math.expm1((seconds * k) / 60)) / k)
      );
    seconds -= dt;
  }
  throw Error("invalid_tempo_map");
}

export function barAt(t: Timeline, beat: number) {
  const meters = t.meter_map?.length
    ? t.meter_map
    : [{ beat: 0, numerator: t.numerator, denominator: t.denominator }];
  let bar = 0;
  for (let i = 0; i < meters.length; i++) {
    const m = meters[i],
      size = (m.numerator * 4) / m.denominator,
      next = meters[i + 1]?.beat ?? Infinity;
    if (beat < next) return bar + Math.floor((beat - m.beat) / size);
    bar += Math.ceil((next - m.beat) / size);
  }
  return bar;
}
