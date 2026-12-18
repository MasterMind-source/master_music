import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { isMidiWrite, midiWriteReceipt, normalizeBatchSteps } from "./context-optimizer.ts";
import { arrangerRange, copyDestinationRange, midiEventRanges, validBarRange } from "./lock-guard.ts";

type Snapshot = ReturnType<MusicInvariantsMemory["snapshot"]>;
type Window = { start_bar: number; end_bar: number } | { start_beat: number; end_beat: number };
type Body = Record<string, unknown>;

function writeRange(snap: Snapshot, tool: string, input: Body, receipt: Body): Window | undefined {
  if (receipt.no_op_reason || receipt.idempotent_hit || receipt.idempotent_replay || receipt.error_code) return;
  // The actual write can differ in both span and unit from the request.
  for (const range of [receipt.written_range, receipt.effective_range, receipt.range, receipt] as Body[]) {
    const bars = validBarRange(range?.start_bar, range?.end_bar);
    if (bars) return { start_bar: bars[0], end_bar: bars[1] };
    const beats = validBarRange(range?.start_beat, range?.end_beat);
    if (beats) return { start_beat: beats[0], end_beat: beats[1] };
  }
  const bars = input.action === "copy_section"
    ? validBarRange(receipt.dst_start_bar, receipt.dst_end_bar) ?? copyDestinationRange(input)
    : arrangerRange(snap, input);
  if (bars) return { start_bar: bars[0], end_bar: bars[1] };

  let beats = validBarRange(input.start_beat, input.end_beat);
  if (!beats && (tool === "music_midi_edit" || input.action === "edit_midi")) {
    let start = Infinity, end = 0;
    for (const [from, to, cc] of midiEventRanges(input, 1)) {
      start = Math.min(start, from);
      end = Math.max(end, to + (cc ? 1 / 960 : 0));
    }
    beats = validBarRange(start, end);
  }
  if (!beats) return;
  const [start, end] = beats;
  if (snap.variable_meter) return { start_beat: start, end_beat: end };
  const beatsPerBar = snap.meter.numerator * 4 / snap.meter.denominator;
  return { start_bar: Math.floor(start / beatsPerBar), end_bar: Math.ceil(end / beatsPerBar) };
}

export function writeReceipt(snap: Snapshot, tool: string, input: Body, receipt: Body): Body {
  if (tool === "music_batch" && Array.isArray(receipt.steps)) {
    const requests = normalizeBatchSteps(input.steps);
    const batch = receipt.partial_failure || receipt.error_code ? receipt : {
      ...midiWriteReceipt(receipt),
      ...(receipt.stop_on_error !== undefined && { stop_on_error: receipt.stop_on_error }),
      ...(receipt.score_summary !== undefined && { score_summary: receipt.score_summary }),
    };
    return { ...batch, steps: receipt.steps.map((step, index) => {
      const request = requests[step?.index ?? index];
      return request && step?.response ? { ...step,
        response: writeReceipt(snap, String(request.op), request, step.response) } : step;
    }) };
  }
  if (!isMidiWrite(tool, input.action) || receipt.error_code || ["failed", "rejected", "uncertain"].includes(String(receipt.status))) return receipt;
  const result = midiWriteReceipt(receipt);
  if (!result.track_id && typeof input.track_id === "string") result.track_id = input.track_id;
  if (!result.written_range && !result.effective_range && !result.range && result.start_bar === undefined &&
      result.start_beat === undefined && result.dst_start_bar === undefined) {
    const range = writeRange(snap, tool, input, receipt);
    if (range) result.written_range = range;
  }
  return result;
}

// Bound only the transaction validation read, never the range in the receipt.
export function phraseWindow(snap: Snapshot, tool: string, input: Body, receipt: Body): Window | undefined {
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
  if (!isMidiWrite(tool, input.action)) return;
  const range = writeRange(snap, tool, input, receipt);
  if (!range) return;
  return "start_bar" in range
    ? { ...range, end_bar: Math.min(range.end_bar, range.start_bar + 16) }
    : { ...range, end_beat: Math.min(range.end_beat, range.start_beat + 64) };
}

export function currentPhraseReview(memory: MusicInvariantsMemory, value: unknown): Body | undefined {
  const snapshot = memory.snapshot();
  if (!value || typeof value !== "object" || !snapshot.session_id || !Number.isSafeInteger(snapshot.revision)) return;
  const review = value as Record<string, unknown>;
  if (review.session_id !== snapshot.session_id || review.revision !== snapshot.revision) return;
  return { ...review, locked_tracks: Object.keys(snapshot.track_roles)
    .filter(id => memory.isRangeLocked(id, 0, Infinity)) };
}
