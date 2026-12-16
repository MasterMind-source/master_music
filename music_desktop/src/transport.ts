import { barAt, barBeat } from "../../music_integration/packages/core/transport.ts";
import type { Summary } from "./desktop-types";

export { barAt, barBeat, beatSeconds, secondsBeat } from "../../music_integration/packages/core/transport.ts";

export function* visibleBarlines(timeline: Summary["timeline"], start: number, end: number) {
  let bar = barAt(timeline, Math.max(0, start));
  let beat = barBeat(timeline, bar);
  while (beat < end) {
    const next = barBeat(timeline, bar + 1);
    if (beat >= start) yield { bar, beat, length: next - beat };
    bar++;
    beat = next;
  }
}
