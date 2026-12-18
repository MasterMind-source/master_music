import { useSyncExternalStore } from "react";
import type { Theme } from "./desktop-types";

function subscribe(listener: () => void) {
  window.addEventListener("music-theme", listener);
  return () => window.removeEventListener("music-theme", listener);
}

export function useTheme() {
  return useSyncExternalStore(subscribe, () => document.documentElement.dataset.theme as Theme);
}

const tokens = [
  "bg-canvas", "bg-sidebar", "bg-subtle", "bg-hover", "line", "line-strong", "ink",
  "ink-muted", "ink-faint", "accent", "focus-ring", "playhead", "barline", "black-key",
  "key-label", "wash", "highlight", "wave", "warn-ink",
] as const;

export const trackShades = Array.from({ length: 6 }, (_, i) => `var(--track-${i + 1})`);

// Resolve once per palette, outside the playback and note drawing loops.
export function canvasColors() {
  const style = getComputedStyle(document.documentElement);
  const read = (token: string) => style.getPropertyValue("--" + token).trim();
  const colors = Object.fromEntries(tokens.map(key => [key, read(key)])) as Record<typeof tokens[number], string>;
  return { ...colors, tracks: trackShades.map((_, i) => read("track-" + (i + 1))) };
}
