import { barAt, barBeat, beatSeconds, secondsBeat } from "../../music_integration/packages/core/transport.ts";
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


export type ProjectExtent = {
  timeline: Summary["timeline"];
  tracks: Array<{
    kind: string;
    clip_end_beat?: number;
    beat_range?: { start: number; end: number } | null;
    sample_range?: { start: number; end: number } | null;
  }>;
};

export function projectBars({timeline,tracks}:ProjectExtent) {
  let midiEnd = 0;
  let audioEnd = 0;
  for (const track of tracks) {
    if (track.kind === "midi") midiEnd = Math.max(midiEnd, track.clip_end_beat ?? 0, track.beat_range?.end ?? 0);
    else if (track.kind === "audio") audioEnd = Math.max(audioEnd, track.sample_range?.end ?? 0);
  }
  const midiBar = barAt(timeline, midiEnd);
  const audioBar = barAt(timeline, secondsBeat(timeline, audioEnd / timeline.sample_rate));
  const midiCount = midiBar + Number(barBeat(timeline, midiBar) < midiEnd);
  // Use the renderer's sample rounding to compare a sample endpoint to a bar boundary.
  const audioCount = audioBar + Number(Math.round(beatSeconds(timeline, barBeat(timeline, audioBar)) * timeline.sample_rate) < audioEnd);
  return Math.max(midiCount,audioCount);
}

export function listenDuration(state:ProjectExtent, bars=projectBars(state)) {
  if(!bars) return 0;
  // Include the release beyond the final MIDI bar. Stem measurements stay bar-aligned.
  const {timeline,tracks}=state;
  const seconds=beatSeconds(timeline,barBeat(timeline,bars))+(tracks.some(t=>t.kind==="midi")?0.85:0);
  return Math.round(seconds*timeline.sample_rate)/timeline.sample_rate;
}
