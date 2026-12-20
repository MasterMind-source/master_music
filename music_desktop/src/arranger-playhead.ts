import type { Clip, Region, Summary } from "./desktop-types";
import { beatSeconds, secondsBeat } from "./transport.ts";

export type Playhead = ReturnType<typeof createPlayhead>;

export function createPlayhead(initialBeat: number) {
  let beat = initialBeat;
  let display = { beat, time: 0, duration: 0 };
  const listeners = new Set<(beat: number) => void>();
  const displayListeners = new Set<() => void>();
  return {
    read: () => beat,
    move(next: number) {
      if (beat === next) return;
      beat = next;
      for (const listener of listeners) listener(beat);
    },
    subscribe(listener: (beat: number) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    readDisplay: () => display,
    show(nextBeat: number, time: number, duration: number) {
      if (display.beat === nextBeat && display.time === time && display.duration === duration) return;
      display = { beat: nextBeat, time, duration };
      for (const listener of displayListeners) listener();
    },
    subscribeDisplay(listener: () => void) {
      displayListeners.add(listener);
      return () => { displayListeners.delete(listener); };
    },
  };
}

type PlaybackTime = { timeline: Summary["timeline"]; seconds: number };

export function playbackBeat(playback: PlaybackTime, currentTime: number) {
  return secondsBeat(playback.timeline, playback.seconds + currentTime);
}

export function splitPosition(
  beat: number,
  clip: Pick<Clip, "start" | "length"> | undefined,
  region: Pick<Region, "position_samples" | "length_samples"> | undefined,
  timeline: Summary["timeline"] | undefined,
  useMidpoint = false,
) {
  if (clip) {
    if (beat > clip.start && beat < clip.start + clip.length) return beat;
    if (useMidpoint) return clip.start + clip.length / 2;
  } else if (region) {
    if (timeline) {
      const sample = Math.round(beatSeconds(timeline, beat) * timeline.sample_rate);
      if (sample > region.position_samples && sample < region.position_samples + region.length_samples)
        return sample;
    }
    if (useMidpoint && region.length_samples >= 2)
      return region.position_samples + Math.floor(region.length_samples / 2);
  }
}
