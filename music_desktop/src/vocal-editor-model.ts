import type { Playhead } from "./arranger-playhead";
import type {
  AudioRegion, Region, Summary, VocalAnalyzeRequest, VocalAnalyzeResult,
  VocalDryPreviewRequest, VocalDryPreviewResult, VocalEditSpec, VocalNoteBubble,
  VocalNoteOverride, VocalPatchInput, VocalPatchResult, VocalPitchFrame,
  VocalQueryRequest, VocalQueryResult, VocalWarpAnchor,
} from "./desktop-types";
import { clamp, inScale } from "./piano-roll-utils.ts";

type Range = Pick<VocalNoteBubble, "start_frame" | "end_frame">;
type Scale = Pick<VocalEditSpec, "scale_root" | "scale_mode" | "strength" | "stability" | "vibrato_preserve">;
type NoteParameters = Pick<VocalNoteOverride, "drift_scale" | "vibrato_scale" | "gain_db" | "bypass">;
type Context = VocalEditorRequestContext;
type Request<I, O> = (input: I, context: Context, signal: AbortSignal) => Promise<O>;

export type VocalEditorRequestContext = Readonly<{
  taskId: string;
  trackId: string;
  regionId: string;
  revision: number;
  sourceSha256: string;
  sampleRate: number;
  totalFrames: number;
  gestureSeq: number;
}>;

// Only the input goes on the wire. Bind task, track and expected revision from
// the snapshot, and publish a receipt only after the controller accepts it.
export interface VocalEditorCallbacks {
  onCommitPatch: Request<VocalPatchInput, VocalPatchResult>;
  onDryPreview: Request<VocalDryPreviewRequest, VocalDryPreviewResult>;
  onQueryWindow: Request<VocalQueryRequest, VocalQueryResult>;
  onAnalyze: Request<VocalAnalyzeRequest, VocalAnalyzeResult>;
  onCancelAnalysis: (context: Context) => void | Promise<void>;
  onClose: () => void;
}

export interface VocalEditorProps extends VocalEditorCallbacks {
  taskId: string;
  trackId: string;
  region: AudioRegion & Pick<Region, "source_sample_rate" | "source_frames" | "peaks"> & { content_sha256?: string };
  revision: Summary["revision"];
  timeline: Summary["timeline"];
  playhead?: Playhead;
  highlightedNoteRanges?: Array<{ start_frame: number; end_frame: number }>;
}

const modes = {
  chromatic: "off", major: "major", minor: "minor",
  pentatonic_major: "majorPentatonic", pentatonic_minor: "minorPentatonic",
} as const;

function bounded(n: number, low: number, high: number) {
  if (!Number.isFinite(n) || low > high) throw RangeError("invalid_vocal_edit");
  return clamp(n, low, high);
}

export function scaleSettings(value: Partial<Scale> = {}) {
  return {
    scale_root: Math.round(bounded(value.scale_root ?? 0, 0, 11)),
    scale_mode: value.scale_mode ?? "chromatic",
    strength: bounded(value.strength ?? 0.8, 0, 1),
    stability: bounded(value.stability ?? 0, 0, 1),
    vibrato_preserve: bounded(value.vibrato_preserve ?? 1, 0, 1),
  } satisfies Scale;
}

// Like segment.rs, break ties downward. Stability and vibrato affect the
// contour around the center, never the amount of center correction.
export function snapMidi(center: number, settings?: Partial<Scale>) {
  const { scale_root, scale_mode, strength } = scaleSettings(settings);
  let nearest = Math.round(center);
  let distance = Infinity;
  for (let offset = -6; offset <= 6; offset++) {
    const pitch = Math.round(center) + offset;
    if (Math.abs(pitch - center) < distance && inScale(pitch, scale_root, modes[scale_mode])) {
      nearest = pitch;
      distance = Math.abs(pitch - center);
    }
  }
  return center + strength * (nearest - center);
}

export function buildScalePatch(regionId: string, settings: Partial<Scale>): VocalPatchInput {
  return { region_id: regionId, patch: { op: "set", ...scaleSettings(settings) } };
}

function range({ start_frame, end_frame }: Range): Range {
  if (!Number.isSafeInteger(start_frame) || !Number.isSafeInteger(end_frame) ||
      start_frame < 0 || start_frame >= end_frame) throw RangeError("invalid_vocal_range");
  return { start_frame, end_frame };
}
const overlaps = (a: Range, b: Range) => a.start_frame < b.end_frame && b.start_frame < a.end_frame;
const byStart = (a: Pick<Range, "start_frame">, b: Pick<Range, "start_frame">) => a.start_frame - b.start_frame;
const editLimit = 2048;

// Set replaces whole overrides by exact range. Merging bubbles does not merge
// their overrides. Preserve the other parameters on every covered subrange.
function changeNote(regionId: string, note: Range, edit: VocalEditSpec | null | undefined,
  change?: (part: VocalNoteOverride) => VocalNoteOverride): VocalPatchInput {
  const { start_frame, end_frame } = range(note);
  const updates: VocalNoteOverride[] = [];
  const remove: Range[] = [];
  let cursor = start_frame;
  for (const old of edit?.note_overrides ?? []) {
    if (!overlaps(old, note)) continue;
    const start = Math.max(old.start_frame, start_frame);
    const end = Math.min(old.end_frame, end_frame);
    if (!change || old.start_frame < start || old.end_frame > end) remove.push(range(old));
    if (old.start_frame < start) updates.push({ ...old, end_frame: start });
    if (change) {
      if (cursor < start) updates.push(change({ start_frame: cursor, end_frame: start }));
      updates.push(change({ ...old, start_frame: start, end_frame: end }));
    }
    if (old.end_frame > end) updates.push({ ...old, start_frame: end });
    cursor = end;
  }
  if (change && cursor < end_frame) updates.push(change({ start_frame: cursor, end_frame }));
  const untouched = edit?.note_overrides?.filter(n => !overlaps(n, note)).length ?? 0;
  if (untouched + updates.length > editLimit) throw RangeError("invalid_vocal_edit_count");
  return { region_id: regionId, patch: {
    op: "set", note_overrides: updates, ...(remove.length ? { remove_note_overrides: remove } : {}),
  } };
}

// Manual shifts are additive after scale correction. Always use the pointer-down
// spec, so intermediate moves neither accumulate nor apply strength twice.
export function buildPitchDragPatch(regionId: string, note: Range, deltaMidi: number, edit?: VocalEditSpec | null) {
  return changeNote(regionId, note, edit, part => ({
    ...part, pitch_shift_cents: bounded((part.pitch_shift_cents ?? 0) + deltaMidi * 100, -1200, 1200),
  }));
}

export function buildNotePatch(regionId: string, note: Range, values: NoteParameters, edit?: VocalEditSpec | null) {
  return changeNote(regionId, note, edit, part => {
    if (values.drift_scale !== undefined) part.drift_scale = bounded(values.drift_scale, 0, 1);
    if (values.vibrato_scale !== undefined) part.vibrato_scale = bounded(values.vibrato_scale, 0, 2);
    if (values.gain_db !== undefined) part.gain_db = bounded(values.gain_db, -24, 12);
    if (values.bypass !== undefined) part.bypass = values.bypass;
    return part;
  });
}

export function buildSplitPatch(regionId: string, note: Range, frame: number): VocalPatchInput {
  const { start_frame, end_frame } = range(note);
  if (!Number.isSafeInteger(frame) || frame <= start_frame || frame >= end_frame)
    throw RangeError("invalid_vocal_split");
  return { region_id: regionId, patch: { op: "split", split_frames: [frame] } };
}

export function buildMergePatch(regionId: string, notes: readonly Range[]): VocalPatchInput {
  const sorted = notes.map(range).sort(byStart);
  if (sorted.length < 2 || sorted.some((n, i) => i && overlaps(sorted[i - 1], n)))
    throw RangeError("invalid_vocal_merge");
  const span = { start_frame: sorted[0].start_frame, end_frame: sorted.at(-1)!.end_frame };
  return { region_id: regionId, patch: { op: "merge", merge_ranges: [span] } };
}

export function buildResetPatch(regionId: string, note?: Range, edit?: VocalEditSpec | null): VocalPatchInput {
  if (!note) return { region_id: regionId, patch: { op: "reset", scope: "all" } };
  const parts = edit?.note_overrides?.filter(n => overlaps(n, note)).map(range) ?? [];
  // A range reset can only remove whole overrides. Keep any neighboring
  // fragments of an override that crosses the current segmentation.
  if (parts.some(p => p.start_frame < note.start_frame || p.end_frame > note.end_frame))
    return changeNote(regionId, note, edit);
  return { region_id: regionId, patch: parts.length > 1
    ? { op: "reset", scope: "note_range", note_ranges: parts }
    : { op: "reset", scope: "note_range", note_range: parts[0] ?? range(note) } };
}

/** Native frame mapping for drawing (forward) and viewport queries (inverse).
 * Keep the fractional position until rounding the final pixel or frame. */
export function mapWarpFrame(frame: number, anchors: readonly VocalWarpAnchor[] = [], inverse = false) {
  const x = inverse ? "dst_frame" : "src_frame";
  const y = inverse ? "src_frame" : "dst_frame";
  let low = 0, high = anchors.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (anchors[mid][x] <= frame) low = mid + 1;
    else high = mid;
  }
  const a = anchors[low - 1], b = anchors[low];
  if (!a || !b) return frame;
  return a[y] + (frame - a[x]) * (b[y] - a[y]) / (b[x] - a[x]);
}

function checkWarp(anchors: VocalWarpAnchor[], total: number) {
  if (!Number.isSafeInteger(total) || total < 1 || anchors.length > editLimit ||
      anchors[0].src_frame !== 0 || anchors[0].dst_frame !== 0 ||
      anchors.at(-1)!.src_frame !== total || anchors.at(-1)!.dst_frame !== total)
    throw RangeError("invalid_vocal_warp");
  for (let i = 1; i < anchors.length; i++) {
    const src = anchors[i].src_frame - anchors[i - 1].src_frame;
    const dst = anchors[i].dst_frame - anchors[i - 1].dst_frame;
    if (!Number.isSafeInteger(src) || !Number.isSafeInteger(dst) || src <= 0 || dst < src / 4 || dst > src * 4)
      throw RangeError("invalid_vocal_warp");
  }
}

function placeAnchor(anchors: VocalWarpAnchor[], totalFrames: number, src: number, dst: number) {
  if (!Number.isSafeInteger(src) || src < 0 || src > totalFrames || !Number.isFinite(dst))
    throw RangeError("invalid_vocal_warp");
  if (src > 0 && src < totalFrames) {
    const i = anchors.findIndex(a => a.src_frame >= src);
    const replace = anchors[i].src_frame === src;
    const left = anchors[i - 1], right = anchors[replace ? i + 1 : i];
    const before = src - left.src_frame, after = right.src_frame - src;
    // Intersect both neighbors' legal integer intervals. A segment compressed
    // to one frame may have no representable interior anchor: leave it alone.
    const min = Math.max(left.dst_frame + Math.ceil(before / 4), right.dst_frame - 4 * after);
    const max = Math.min(left.dst_frame + 4 * before, right.dst_frame - Math.ceil(after / 4));
    if (min <= max) {
      const dst_frame = bounded(Math.round(dst), min, max);
      anchors.splice(i, replace ? 1 : 0, { src_frame: src, dst_frame });
    }
  }
}

export function buildEdgeWarpPatch(regionId: string, totalFrames: number, src: number, dst: number,
  existing: readonly VocalWarpAnchor[] = [], fixedSrc?: number): VocalPatchInput {
  const anchors = existing.length ? existing.slice() : [0, totalFrames].map(n => ({ src_frame: n, dst_frame: n }));
  checkWarp(anchors, totalFrames);
  // Pin the opposite edge of the bubble at its current destination.
  if (fixedSrc !== undefined) placeAnchor(anchors, totalFrames, fixedSrc, mapWarpFrame(fixedSrc, anchors));
  placeAnchor(anchors, totalFrames, src, dst);
  checkWarp(anchors, totalFrames);
  return { region_id: regionId, patch: { op: "warp", warp_anchors: anchors } };
}

// Layout uses CSS pixels and native destination frames. The first row's
// center is half a row down, matching the piano roll key strip.
export type VocalLayout = {
  startFrame: number;
  pixelsPerFrame: number;
  highMidi: number;
  rowHeight: number;
  scrollLeft: number;
  scrollTop: number;
};
export const frameToX = (frame: number, v: VocalLayout) =>
  (frame - v.startFrame) * v.pixelsPerFrame - v.scrollLeft;
export const xToFrame = (x: number, v: VocalLayout) =>
  Math.round(v.startFrame + (x + v.scrollLeft) / v.pixelsPerFrame);
export const midiToY = (midi: number, v: VocalLayout) =>
  (v.highMidi - midi + 0.5) * v.rowHeight - v.scrollTop;
export const yToMidi = (y: number, v: VocalLayout) =>
  v.highMidi + 0.5 - (y + v.scrollTop) / v.rowHeight;

export type VocalNoteHit = { note: VocalNoteBubble; part: "body" | "left" | "right" };

export function noteBounds(note: VocalNoteBubble, v: VocalLayout, edit?: VocalEditSpec | null) {
  const mid = (note.start_frame + note.end_frame) / 2;
  const part = edit?.note_overrides?.find(n => n.start_frame <= mid && mid < n.end_frame);
  let midi = note.center_midi;
  if (edit && !part?.bypass) {
    const strength = part?.strength ?? edit.strength;
    midi = part?.target_midi == null ? snapMidi(midi, { ...edit, strength })
      : midi + (part.target_midi - midi) * strength;
    midi += (part?.pitch_shift_cents ?? 0) / 100;
  }
  const left = frameToX(mapWarpFrame(note.start_frame, edit?.warp_anchors), v);
  const right = frameToX(mapWarpFrame(note.end_frame, edit?.warp_anchors), v);
  return { left, right, y: midiToY(midi, v), height: v.rowHeight };
}

export function hitTestNote(notes: readonly VocalNoteBubble[], x: number, y: number,
  v: VocalLayout, edit?: VocalEditSpec | null): VocalNoteHit | undefined {
  for (const note of notes) {
    const box = noteBounds(note, v, edit);
    if (x < box.left || x >= box.right || Math.abs(y - box.y) > box.height / 2) continue;
    const edge = Math.min(6, (box.right - box.left) / 3);
    return { note, part: x - box.left < edge ? "left" : box.right - x <= edge ? "right" : "body" };
  }
}

type Overlay = { input: VocalPatchInput; preview: VocalEditSpec };
export type VocalEditorState = Readonly<{
  context: Context;
  edit: VocalEditSpec | null;
  abBypass: boolean;
  auditionFrame: number;
  drag?: VocalNoteHit & { overlay?: Overlay };
}>;

export type VocalEditorAction =
  | { type: "beginDrag"; hit: VocalNoteHit }
  | { type: "moveDrag"; dx: number; dy: number; layout: VocalLayout }
  | { type: "seek"; frame: number }
  | { type: "toggleAB" }
  | { type: "cancel" };

function dragOverlay(state: VocalEditorState, dx: number, dy: number, layout: VocalLayout): Overlay | undefined {
  const { edit, context: { regionId, totalFrames, sampleRate } } = state;
  const { note, part } = state.drag!;
  const spec = edit ?? { base_sample_rate: sampleRate, algorithm_version: 1,
    strength: 0.8, stability: 0, vibrato_preserve: 1 };
  if (part === "body") {
    if (!dy) return;
    const input = buildPitchDragPatch(regionId, note, -dy / layout.rowHeight, spec);
    const patch = input.patch;
    if (patch.op !== "set") return;
    const others = spec.note_overrides?.filter(n => !overlaps(n, note)) ?? [];
    const note_overrides = others.concat(patch.note_overrides!).sort(byStart);
    return { input, preview: { ...spec, note_overrides } };
  }
  const src = part === "left" ? note.start_frame : note.end_frame;
  const original = mapWarpFrame(src, spec.warp_anchors);
  const delta = Math.round(dx / layout.pixelsPerFrame);
  if (!delta) return;
  const fixed = part === "left" ? note.end_frame : note.start_frame;
  const input = buildEdgeWarpPatch(regionId, totalFrames, src, original + delta, spec.warp_anchors, fixed);
  const patch = input.patch;
  if (patch.op !== "warp" || mapWarpFrame(src, patch.warp_anchors) === original) return;
  return { input, preview: { ...spec, warp_anchors: patch.warp_anchors } };
}

// Pointer deltas are total CSS pixels since pointer-down. Only endDrag in
// the controller consumes the final overlay, once, as a persistent edit.
export function reduceVocalEditor(state: VocalEditorState, action: VocalEditorAction): VocalEditorState {
  const { context, drag } = state;
  const next = { ...state, context: Object.freeze({ ...context, gestureSeq: context.gestureSeq + 1 }) };
  switch (action.type) {
    case "beginDrag":
      return { ...next, drag: { ...action.hit } };
    case "moveDrag":
      return drag ? { ...next, drag: { ...drag, overlay: dragOverlay(state, action.dx, action.dy, action.layout) } } : state;
    case "seek":
      return { ...next, auditionFrame: bounded(Math.round(action.frame), 0, context.totalFrames) };
    case "toggleAB":
      return { ...next, abBypass: !state.abBypass };
    case "cancel":
      return { ...next, drag: undefined };
  }
}

export function vocalEditFingerprint(edit?: VocalEditSpec | null) {
  // Exact and independent of object key insertion order across IPC / summary.
  return JSON.stringify(edit ?? null, (_, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]])) : v);
}

export type VocalWindow = { notes: VocalNoteBubble[]; pitch_frames: VocalPitchFrame[] };
const pageHops = 1024, lookaheadHops = 32, maxPages = 8;

function regionRead(c: Context) {
  return { track_id: c.trackId, region_id: c.regionId };
}

function sameSource(c: Context, result: VocalAnalyzeResult | VocalQueryResult) {
  return (!c.sourceSha256 || result.source_sha256 === c.sourceSha256) &&
    (!c.sampleRate || result.sample_rate === c.sampleRate) &&
    (!c.totalFrames || result.total_frames === c.totalFrames);
}

// Aligned pages avoid silently truncating F0 at max_pitch_frames. Notes have
// an independent continuation cursor and may straddle several pitch pages.
async function readWindow(cache: Map<number, VocalWindow>, c: Context, hop: number,
  start: number, end: number, read: (request: VocalQueryRequest) => Promise<VocalQueryResult>,
  accept: (result: VocalQueryResult) => boolean) {
  const span = hop * pageHops;
  const first = Math.floor(bounded(start, 0, c.totalFrames) / span) * span;
  const limit = Math.min(c.totalFrames, end + lookaheadHops * hop);
  if (!hop || !Number.isFinite(end) || start >= end || end <= 0 || start >= c.totalFrames)
    throw RangeError("invalid_vocal_query");
  const notes = new Map<number, VocalNoteBubble>();
  const pitch_frames: VocalPitchFrame[] = [];
  for (let from = first; from < limit; from += span) {
    let page = cache.get(from);
    if (!page) {
      page = { notes: [], pitch_frames: [] };
      const to = Math.min(from + span, c.totalFrames);
      let cursor = from;
      for (;;) {
        const result = await read({
          ...regionRead(c), start_frame: cursor, end_frame: to,
          max_notes: 64, max_pitch_frames: pageHops, include_pitch_frames: cursor === from,
        });
        if (!accept(result)) return;
        if (result.start_frame !== cursor || result.end_frame !== to || result.notes.length > 64 ||
            result.pitch_frames.length > pageHops) throw Error("invalid_vocal_query");
        page.notes.push(...result.notes);
        if (cursor === from) page.pitch_frames = result.pitch_frames;
        if (!result.has_more_notes) break;
        const next = result.next_note_start_frame;
        if (next === null || !Number.isSafeInteger(next) || next <= cursor || next >= to)
          throw Error("invalid_vocal_query");
        cursor = next;
      }
    }
    cache.delete(from);
    cache.set(from, page);
    if (cache.size > maxPages) cache.delete(cache.keys().next().value!);
    for (const n of page.notes) notes.set(n.start_frame, n);
    pitch_frames.push(...page.pitch_frames);
  }
  return { notes: [...notes.values()].sort(byStart), pitch_frames };
}

function initialState(props: VocalEditorProps, gestureSeq: number): VocalEditorState {
  const { taskId, trackId, region, revision } = props;
  // A summary may omit native metadata. Only analyze can bind missing fields.
  const context = Object.freeze({
    taskId, trackId, regionId: region.region_id, revision, gestureSeq,
    sourceSha256: region.content_sha256 ?? "",
    sampleRate: region.source_sample_rate ?? region.vocal_edit?.base_sample_rate ?? 0,
    totalFrames: region.source_frames ?? 0,
  });
  return { context, edit: structuredClone(region.vocal_edit ?? null), abBypass: false, auditionFrame: 0 };
}

type Job = "analysis" | "query" | "preview" | "commit";

/** One instance per editor. Sync props on external edits/undo, analyze on
 * opening or changing sources. Superseded requests resolve to undefined;
 * current errors propagate. An AbortSignal is local, never sent over IPC. */
export function createVocalEditorController(props: VocalEditorProps) {
  let state = initialState(props, 0);
  let fingerprint = vocalEditFingerprint(state.edit);
  let hop = 0;
  let closed = false;
  const cache = new Map<number, VocalWindow>();
  let requestSeq = 0;
  const pending = new Map<Job, { seq: number; controller: AbortController }>();

  function abort(job: Job) {
    const request = pending.get(job);
    if (!request) return;
    pending.delete(job);
    request.controller.abort();
    if (job === "analysis" || job === "query") {
      // Both calls share one task-scoped cancellation channel in project-ipc.
      try { void Promise.resolve(props.onCancelAnalysis(state.context)).catch(() => {}); }
      catch { /* Closing a task can also disconnect the bridge. */ }
    }
  }

  function dispatch(action: VocalEditorAction) {
    if (closed) return state;
    const next = reduceVocalEditor(state, action);
    if (next !== state) {
      for (const job of [...pending.keys()]) abort(job);
      state = next;
    }
    return state;
  }

  function cancelPending() {
    dispatch({ type: "cancel" });
  }

  function install(next: VocalEditorState) {
    state = next;
    fingerprint = vocalEditFingerprint(state.edit);
    cache.clear();
  }

  function sync(next: VocalEditorProps) {
    if (closed) return;
    const c = state.context;
    const r = next.region;
    const changedSource = c.taskId !== next.taskId || c.trackId !== next.trackId ||
      c.regionId !== r.region_id || props.region.source !== r.source ||
      (r.content_sha256 !== undefined && c.sourceSha256 !== r.content_sha256) ||
      (r.source_sample_rate !== undefined && c.sampleRate !== r.source_sample_rate) ||
      (r.source_frames !== undefined && c.totalFrames !== r.source_frames);
    if (changedSource || c.revision !== next.revision || fingerprint !== vocalEditFingerprint(r.vocal_edit)) {
      cancelPending();
      if (changedSource) {
        hop = 0;
        install(initialState(next, state.context.gestureSeq));
      } else {
        install({ ...state, context: Object.freeze({ ...state.context, revision: next.revision }),
          edit: structuredClone(r.vocal_edit ?? null) });
      }
    }
    props = next;
  }

  // Context identity covers all immutable fields, including gestureSeq, even
  // for A -> B -> A. Sequence numbers order each channel within a gesture.
  async function run<T>(job: Job, fetch: (c: Context, signal: AbortSignal, current: () => boolean) =>
    Promise<T | undefined>, accept?: (result: T, c: Context) => boolean): Promise<T | undefined> {
    if (closed) return;
    abort(job);
    const seq = ++requestSeq;
    const controller = new AbortController();
    pending.set(job, { seq, controller });
    const c = state.context;
    const current = () => !closed && state.context === c && pending.get(job)?.seq === seq;
    let result: T | undefined;
    try {
      result = await fetch(c, controller.signal, current);
      if (!current()) return;
    } catch (error) {
      if (current()) throw error;
      return;
    } finally {
      if (pending.get(job)?.seq === seq) pending.delete(job);
    }
    if (result !== undefined && (!accept || accept(result, c))) return result;
  }

  function analyze() {
    cancelPending();
    return run("analysis", (c, signal) => props.onAnalyze(regionRead(c), c, signal), (result, c) => {
      if (!sameSource(c, result) || !result.source_sha256 || !Number.isSafeInteger(result.hop_samples) ||
          result.hop_samples < 1 || result.sample_rate <= 0 || result.total_frames <= 0 ||
          vocalEditFingerprint(result.vocal_edit) !== fingerprint) return false;
      cancelPending();
      hop = result.hop_samples;
      install({ ...state, context: Object.freeze({ ...state.context, sourceSha256: result.source_sha256,
        sampleRate: result.sample_rate, totalFrames: result.total_frames }) });
      return true;
    });
  }

  function queryWindow(startFrame: number, endFrame: number) {
    return run("query", (c, signal, current) => {
      if (!hop) throw Error("vocal_analysis_required");
      return readWindow(cache, c, hop, startFrame, endFrame,
        request => props.onQueryWindow(request, c, signal),
        result => current() && sameSource(c, result) && result.hop_samples === hop &&
          vocalEditFingerprint(result.vocal_edit) === fingerprint);
    });
  }

  // Bypass uses exactly the same numeric frame on the raw source clock.
  function dryPreview(startFrame = state.auditionFrame, endFrame = startFrame + state.context.sampleRate) {
    return run("preview", async (c, signal) => {
      const start_frame = bounded(Math.round(startFrame), 0, c.totalFrames - 1);
      const end_frame = bounded(Math.round(endFrame), start_frame + 1,
        Math.min(c.totalFrames, start_frame + 8 * c.sampleRate));
      const preview = state.drag?.overlay?.preview;
      const result = await props.onDryPreview({ ...regionRead(c), start_frame, end_frame,
        ...(state.abBypass ? { bypass_edit: true } : preview ? { vocal_edit: preview } : {}),
      }, c, signal);
      if (result.sample_rate === c.sampleRate && result.start_frame === start_frame && result.end_frame === end_frame)
        return result;
    });
  }

  function commitPatch(input: VocalPatchInput) {
    cancelPending();
    return run("commit", (c, signal) => {
      if (input.region_id !== c.regionId) throw Error("invalid_vocal_patch");
      return props.onCommitPatch(input, c, signal);
    }, (receipt, c) => {
      if (receipt.track_id !== c.trackId || receipt.region_id !== c.regionId || receipt.revision <= c.revision)
        return false;
      cancelPending();
      install({ ...state, context: Object.freeze({ ...state.context, revision: receipt.revision }),
        edit: structuredClone(receipt.vocal_edit) });
      return true;
    });
  }

  async function endDrag() {
    const input = state.drag?.overlay?.input;
    if (input) return commitPatch(input);
    if (state.drag) cancelPending();
  }

  function close() {
    if (closed) return;
    cancelPending();
    closed = true;
    cache.clear();
    props.onClose();
  }

  return { get state() { return state; }, sync, dispatch, analyze, queryWindow, dryPreview,
    commitPatch, endDrag, cancelPending, close };
}
