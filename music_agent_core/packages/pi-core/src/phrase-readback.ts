import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import { arrangerRange, copyDestinationRange, midiEventRanges, validBarRange } from "./lock-guard.ts";

type Snapshot = ReturnType<MusicInvariantsMemory["snapshot"]>;
type Window = { start_bar: number; end_bar: number } | { start_beat: number; end_beat: number };

export function phraseWindow(snap: Snapshot, tool: string, input: Record<string, unknown>, receipt: Record<string, unknown>): Window | undefined {
  if (receipt.no_op_reason || receipt.idempotent_hit || receipt.idempotent_replay || receipt.error_code) return;
  if (tool === "music_batch") {
    const steps = normalizeBatchSteps(input.steps);
    const completed = Array.isArray(receipt.steps) ? receipt.steps : [];
    for (const [index, step] of [...completed.entries()].reverse()) {
      const request = steps[step?.index ?? index];
      if (!request || !step.response || ["failed", "rejected", "uncertain"].includes(step.response.status)) continue;
      const window = phraseWindow(snap, String(request.op), request, step.response);
      if (window) return window;
    }
    return;
  }

  const action = input.action;
  const midiEdit = tool === "music_midi_edit" || tool === "music_arrange" && action === "edit_midi";
  const copy = tool === "music_arrange" && action === "copy_section";
  if (!midiEdit && !copy && !["music_revise", "music_midi_range_replace"].includes(tool) &&
      !(tool === "music_arrange" && ["apply_arranger_stage", "adjust_velocity", "apply_bass_preview", "expand_chords"].includes(String(action)))) return;

  const receiptRange = (receipt.written_range ?? receipt.range) as Record<string, unknown> | undefined;
  const bars = validBarRange(receipt.start_bar, receipt.end_bar) ??
    validBarRange(receiptRange?.start_bar, receiptRange?.end_bar) ??
    (copy ? copyDestinationRange(input) : arrangerRange(snap, input));
  const boundedBars = (start: number, end: number) => ({ start_bar: start, end_bar: Math.min(end, start + 16) });
  if (bars) return boundedBars(...bars);

  let beats = validBarRange(receiptRange?.start_beat, receiptRange?.end_beat) ??
    validBarRange(input.start_beat, input.end_beat);
  if (!beats && midiEdit) {
    let start = Infinity, end = 0;
    for (const [from, to, cc] of midiEventRanges(input, 1)) {
      start = Math.min(start, from);
      end = Math.max(end, to + (cc ? 1 / 960 : 0));
    }
    beats = validBarRange(start, end);
  }
  if (!beats) return;
  const [start, end] = beats;
  // The snapshot only records whether meter varies. Exact beat bounds remain valid across a meter change.
  if (snap.variable_meter) return { start_beat: start, end_beat: Math.min(end, start + 64) };
  const beatsPerBar = snap.meter.numerator * 4 / snap.meter.denominator;
  return boundedBars(Math.floor(start / beatsPerBar), Math.ceil(end / beatsPerBar));
}

export function currentPhraseReview(memory: MusicInvariantsMemory, value: unknown) {
  const snapshot = memory.snapshot();
  if (!value || typeof value !== "object" || !snapshot.session_id || !Number.isSafeInteger(snapshot.revision)) return;
  const review = value as Record<string, unknown>;
  if (review.session_id !== snapshot.session_id || review.revision !== snapshot.revision) return;
  return { ...review, locked_tracks: Object.keys(snapshot.track_roles)
    .filter(id => memory.isRangeLocked(id, 0, Infinity)) };
}
