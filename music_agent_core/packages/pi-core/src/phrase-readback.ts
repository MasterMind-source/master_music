import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import { arrangerRange, copyDestinationRange, midiEventRanges, resolveMutationBarRange } from "./lock-guard.ts";

// At most one cross-track MIDI read per top-level request. This is listening context, never a write scope.
export function phraseWindow(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, tool: string, input: Record<string, unknown>):
  { start_bar: number; end_bar: number } | undefined {
  if (!snap.session_id || !Number.isSafeInteger(snap.revision)) return;
  if (tool === "music_batch") {
    for (const step of normalizeBatchSteps(input.steps).reverse()) {
      const window = phraseWindow(snap, String(step.op), step);
      if (window) return window;
    }
    return;
  }
  if (snap.variable_meter) {
    if (typeof input.start_bar === "number" && typeof input.end_bar === "number" && input.end_bar > input.start_bar)
      return {start_bar:input.start_bar, end_bar:input.end_bar};
    return;
  }
  const bpb = snap.meter.numerator * 4 / snap.meter.denominator;
  let start: number | undefined;
  if (tool === "music_analyze" && (input.mode === "stem_audit" || input.mode === "midi" || !input.mode)) {
    start = arrangerRange(snap, input)?.[0] ?? resolveMutationBarRange(input, bpb, snap.bpm).startBar;
  } else {
    const roles = Object.values(snap.track_roles);
    if (!roles.includes("lead") || !roles.some(role => ["bass", "harmony", "strings"].includes(role))) return;
    if (tool === "music_arrange" && input.action === "edit_midi" && Array.isArray(input.notes) && input.notes.length) {
      start = midiEventRanges({ notes: input.notes }, bpb).reduce((min, [bar]) => Math.min(min, bar), Infinity);
    } else if (tool === "music_arrange" && input.action === "apply_arranger_stage") start = arrangerRange(snap, input)?.[0];
    else if (tool === "music_arrange" && input.action === "copy_section") start = copyDestinationRange(input)?.[0];
    else if (tool === "music_arrange" && input.action === "rearrange_with_style") start = 0;
    else if (tool === "music_revise" && input.action !== "cc_envelope")
      start = resolveMutationBarRange(input, bpb, snap.bpm).startBar;
  }
  if (start === undefined || !Number.isFinite(start) || start < 0) return;
  const bar = start;
  const section = snap.sections.find(s => s.start_bar <= bar && bar < s.end_bar);
  if (section) return { start_bar: section.start_bar, end_bar: section.end_bar };
  // No declared form: a bounded observation only. An explicit phrase range wins.
  if (tool === "music_analyze" && input.mode === "stem_audit" &&
      typeof input.start_bar === "number" && typeof input.end_bar === "number" && input.end_bar > start)
    return { start_bar:start, end_bar:input.end_bar };
  const from = 0;
  const start_bar = from + Math.floor((bar - from) / 8) * 8;
  const end_bar = start_bar + 8;
  return end_bar - start_bar >= 4 ? { start_bar, end_bar } : undefined;
}
