import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { barAt, barBeat, beatSeconds, secondsBeat } from "../../../../music_integration/transport.ts";
import { projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { activeGlueRoles, type LockedMusicScope, MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";

// The desktop's whole-track toggle spans the full supported bar domain.
const wholeTrack = (lock: LockedMusicScope) => lock.start_bar <= 0 && lock.end_bar >= 512;
export type CheckedVocalLocks = Map<string, readonly LockedMusicScope[]>;
export type CandidateVocalLocks = { current?: CheckedVocalLocks; staged: CheckedVocalLocks };

/** Resolve role locks against both sides. Only omit the exact scopes checked
 * against a vocal candidate. Locks added before acceptance still apply. */
export function groupLocks(live: ReturnType<MusicInvariantsMemory["snapshot"]>,
    target: ReturnType<MusicInvariantsMemory["snapshot"]>, checked?: CheckedVocalLocks): string[] {
  const ids = new Set<string>();
  for (const lock of live.locked_scopes) {
    const name = lock.target;
    const disjoint = (id: string) => !wholeTrack(lock) && checked?.get(id)?.some(scope => isDeepStrictEqual(scope, lock));
    const matches = [live, target].flatMap(side =>
      [...Object.entries(side.track_roles), ...Object.entries(side.role_map ?? {})]
        .filter(([id, role]) => id === name || role.toLowerCase() === name.toLowerCase()).map(([id]) => id));
    if (name === "all" || (!matches.length && !disjoint(name))) ids.add("all");
    for (const id of matches) if (!disjoint(id)) ids.add(id);
  }
  return [...ids].sort();
}

type ConflictDetails = {
  conflict_kind: "global_freeze" | "global" | "master" | "track" | "sidechain" | "shared_return" | "group";
  locked_track_ids: string[];
  bus_id?: string;
};

export interface LockViolationResult {
  readonly details?: ConflictDetails;
  readonly blocked: boolean;
  readonly tool: string;
  readonly target: string;
  readonly start_bar: number;
  readonly end_bar: number;
  readonly locks: readonly LockedMusicScope[];
}

export function midiEventRanges(params: Record<string, unknown>, beatsPerBar: number): Array<[number, number, boolean?]> {
  const ranges: Array<[number, number, boolean?]> = [];
  for (const note of Array.isArray(params.notes) ? params.notes : []) {
    if (Number.isFinite(note?.start) && Number.isFinite(note?.length) && note.length > 0) {
      ranges.push([note.start / beatsPerBar, (note.start + note.length) / beatsPerBar]);
    }
  }
  const cc = params.cc ?? params.control_changes;
  for (const event of Array.isArray(cc) ? cc : []) {
    if (Number.isFinite(event?.beat)) ranges.push([event.beat / beatsPerBar, event.beat / beatsPerBar, true]);
  }
  for (const event of Array.isArray(params.pitch_bend) ? params.pitch_bend : []) {
    // Quantization can move a write across a boundary. A bend persists until
    // the next event on its channel, which is unknown to the lock guard.
    if (Number.isFinite(event?.beat)) ranges.push([Math.round(event.beat * 1920) / 1920 / beatsPerBar, Infinity]);
  }
  return ranges;
}

function transitionAllowsRole(kind: string, role: string): boolean {
  if (kind === "drum_fill" || kind === "cymbal_crash") return role === "drums";
  if (kind === "turnaround_bass") return role === "bass";
  if (kind === "mute_drop") return ["drums", "bass", "harmony"].includes(role);
  return role !== "drums";
}

export class InvalidTimeRange extends Error {}

// Mirror Integration's rangeUnit before any lock shortcut, including replay
// and batches with no active locks. Unbounded scopes are valid for other tools.
function mutationUnit(params: Record<string, unknown>, paired = false) {
  const units = ["bar", "beat", "seconds", "sec"].filter(unit =>
    params[`start_${unit}`] !== undefined || params[`end_${unit}`] !== undefined);
  if (units.length > 1) throw new InvalidTimeRange("mixed_time_units");
  const unit = units[0];
  if (paired && (!unit || !validBarRange(params[`start_${unit}`], params[`end_${unit}`])))
    throw new InvalidTimeRange("invalid_half_open_range");
  return unit;
}

export function resolveMutationBarRange(params: Record<string, unknown>, beatsPerBar: number, bpm: number) {
  const unit = mutationUnit(params);
  const barAt = (boundary: "start" | "end", fallback: number): number => {
    const value = params[`${boundary}_${unit}`];
    if (typeof value !== "number") return fallback;
    if (unit === "seconds" || unit === "sec") return value * bpm / 60 / beatsPerBar;
    return unit === "beat" ? value / beatsPerBar : value;
  };
  return { startBar: barAt("start", 0), endBar: barAt("end", Infinity) };
}

export function chordWriteRange(params: Record<string, unknown>, beatsPerBar: number, bpm: number): [number, number] {
  const { startBar, endBar } = resolveMutationBarRange(params, beatsPerBar, bpm);
  const count = Array.isArray(params.chords) ? params.chords.length : 0;
  const beatsPerChord = typeof params.beats_per_chord === "number" ? params.beats_per_chord :
    Number.isFinite(endBar) && count ? Math.max(0.5, (endBar - startBar) * beatsPerBar) / count : 4;
  return [startBar, Math.min(endBar, startBar + count * beatsPerChord / beatsPerBar)];
}

export function arrangerRange(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, params: Record<string, unknown>): [number, number] | undefined {
  if (["start_beat", "end_beat", "start_seconds", "end_seconds"].some((key) => params[key] !== undefined)) return undefined;
  if (params.section_id !== undefined) {
    if (typeof params.section_id !== "string" || !params.section_id || params.start_bar !== undefined || params.end_bar !== undefined) return undefined;
    const matches = snap.sections.filter((section) => section.id === params.section_id);
    if (matches.length !== 1) return undefined;
    return validBarRange(matches[0]!.start_bar, matches[0]!.end_bar);
  }
  return validBarRange(params.start_bar, params.end_bar);
}

export function validBarRange(start: unknown, end: unknown): [number, number] | undefined {
  return typeof start === "number" && typeof end === "number" &&
    Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start ? [start, end] : undefined;
}

export function copyDestinationRange(params: Record<string, unknown>): [number, number] | undefined {
  const source = validBarRange(params.src_start_bar, params.src_end_bar);
  const dst = params.dst_start_bar;
  return source && typeof dst === "number" ? validBarRange(dst, dst + source[1] - source[0]) : undefined;
}

function requestedTracks(params: Record<string, unknown>): string[] {
  return Array.isArray(params.track_ids) ? params.track_ids.filter((id): id is string => typeof id === "string" && !!id) : [];
}

export function copiedAccompaniment(body: Record<string, unknown>, params: Record<string, unknown>,
  roleMap: Record<string, string>): boolean {
  if (body.no_op_reason || body.copied_notes === 0) return false;
  const tracks = Array.isArray(body.tracks_updated) ? body.tracks_updated :
    Array.isArray(body.effective_track_ids) ? body.effective_track_ids.map((track_id) => ({ track_id })) :
    requestedTracks(params).map((track_id) => ({ track_id }));
  const roles = tracks.map((entry: any) => roleMap[String(entry?.track_id)] ?? entry?.role)
    .filter((role): role is string => typeof role === "string");
  return roles.length > 0 && roles.every((role) => ["bass", "harmony", "drums"].includes(role.toLowerCase()));
}

export function excludedRoles(params: Record<string, unknown>): string[] {
  return Array.isArray(params.exclude_roles) ? params.exclude_roles.map((role) => String(role).toLowerCase()) : [];
}

export function glueTargetTracks(snap: ReturnType<MusicInvariantsMemory["snapshot"]>,
  params: Record<string, unknown>): [string, string][] {
  const roles = activeGlueRoles(snap.active_arranger);
  const tracks = Object.entries(snap.role_map ?? {}).filter(([, role]) => roles.includes(role));
  if (params.track_ids === undefined) return tracks;
  if (!Array.isArray(params.track_ids) ||
    !params.track_ids.every((id: unknown) => tracks.some(([track]) => track === id))) return [];
  const requested = new Set(params.track_ids);
  return tracks.filter(([track]) => requested.has(track));
}

function checkGlueLocks(snap: ReturnType<MusicInvariantsMemory["snapshot"]>, tool: string,
  params: Record<string, unknown>): LockViolationResult | undefined {
  const requestedRange = arrangerRange(snap, params);
  const range = requestedRange && (params.section_id !== undefined
    ? snap.sections.filter((section) => section.id === params.section_id).length === 1
    : snap.sections.filter((section) => section.start_bar === requestedRange[0] &&
      section.end_bar === requestedRange[1]).length === 1)
    ? requestedRange : undefined;
  const targets = glueTargetTracks(snap, params);
  const [start, end] = range ?? [0, Math.max(snap.total_bars, ...snap.locked_scopes.map((lock) => lock.end_bar))];
  const locks = snap.locked_scopes.filter((lock) => start < lock.end_bar && end > lock.start_bar &&
    (!range || lock.target === "all" || targets.some(([track, role]) =>
      lock.target === track || role === lock.target.toLowerCase())));
  if (range && targets.length && !locks.length) return undefined;
  return { blocked: true, tool, target: locks[0]?.target ?? activeGlueRoles(snap.active_arranger).join(","), start_bar: start, end_bar: end, locks };
}

function checkArrangementTracks(memory: MusicInvariantsMemory, tool: string, range: [number, number] | undefined,
  params: Record<string, unknown>, delegated: boolean): LockViolationResult | undefined {
  const snap = memory.snapshot();
  const [start, end] = range ?? [0, Math.max(...snap.locked_scopes.map((lock) => lock.end_bar))];
  const overlapping = memory.findOverlappingLocks("all", start, end);
  const explicit = requestedTracks(params);
  const excluded = new Set([...excludedRoles(params), ...(delegated ? ["lead"] : [])]);
  const map = snap.role_map ?? {};
  const mappedTracks = Object.keys(map);
  const candidates = explicit.length ? explicit : (delegated || excluded.size > 0) && mappedTracks.length ? mappedTracks : undefined;
  const locks = overlapping.filter((lock) => {
    if (!range || lock.target === "all" || (!delegated && !excluded.size && !explicit.length)) return true;
    if (!candidates) {
      return true;
    }
    if (!explicit.length && !delegated && !Object.hasOwn(map, lock.target) &&
      !Object.values(map).includes(lock.target.toLowerCase())) return true;
    return candidates.some((track) => {
      const role = Object.hasOwn(map, track) ? map[track] : undefined;
      if (role && excluded.has(role)) return false;
      if (lock.target === track) return true;
      if (!delegated && !excluded.size) return snap.track_roles[track] === lock.target.toLowerCase();
      // An unmapped candidate may belong to any locked role.
      return role === lock.target.toLowerCase() || (!role && !Object.hasOwn(snap.track_roles, lock.target));
    });
  });
  return locks.length ? { blocked: true, tool, target: locks[0]!.target, start_bar: start, end_bar: end, locks } : undefined;
}

export function isMixMutation(name: string, input: Record<string, unknown>): boolean {
  if (name === "music_mix" && input.action === "effect_query") return false;
  if (name === "music_sound") return input.action === "pack_apply" &&
    typeof input.pack_id === "string" && (input.apply_default_mix === true || input.allow_automation === true);
  return ["music_mix", "music_mix_update", "mix_update", "mix_set", "effect_set", "effect_attach", "effect_remove"].includes(name);
}

function isRenameOnly(input: Record<string, unknown>): boolean {
  return input.action === "desktop_edit" && input.edit_action === "apply" &&
    Array.isArray(input.edit_steps) && input.edit_steps.length > 0 &&
    input.edit_steps.every(step => step?.op === "track_rename" && step.destination_track_id === undefined);
}

export function needsRouting(name: string, input: Record<string, unknown>): boolean {
  if (name === "music_revise" && input.action === "vocal_patch") return false;
  if (name === "music_arrange" && isRenameOnly(input)) return false;
  return isMixMutation(name, input) || ["music_revise", "music_midi_edit", "music_midi_range_replace",
    "midi_edit", "midi_range_replace", "music_bind_sound"].includes(name) ||
    name === "music_sound" && ["bind", "pack_apply"].includes(String(input.action)) ||
    name === "music_arrange" && ["edit_midi", "desktop_edit", "adjust_velocity", "expand_chords",
      "apply_bass_preview", "import_audio", "copy_section", "apply_transition", "apply_arranger_stage"].includes(String(input.action));
}

type Routing = Record<string, unknown>;
const lists = ["sends", "returns", "sidechains", "groups", "send_automation"] as const;
const rows = (slots: Routing, key: string): Routing[] => Array.isArray(slots[key]) ? slots[key] : [];

// Only the revision-fenced summary supplies the original graph. The engine
// repeats this check on the actual resulting project before publishing.
export function mixDependencies(value: unknown, tracks?: unknown) {
  const slots = (value && typeof value === "object" ? value : {}) as Routing;
  const forward = new Map<string, string[]>(), owners = new Map<string, string[]>();
  const link = (graph: Map<string, string[]>, src: unknown, dest: unknown) => {
    if (typeof src !== "string" || typeof dest !== "string") return;
    const adjacent = graph.get(src) ?? [];
    adjacent.push(dest);
    graph.set(src, adjacent);
  };
  const members: Routing[] = Array.isArray(tracks) ? tracks : [];
  for (const track of members) {
    link(forward, track.track_id, track.output_bus);
    link(owners, track.output_bus, track.track_id);
  }
  for (const edge of rows(slots, "sends")) {
    const source = edge.track_id ?? edge.source_id;
    link(forward, source, edge.bus_id);
    link(owners, edge.bus_id, source);
  }
  for (const edge of rows(slots, "sidechains"))
    link(forward, edge.source_id ?? edge.source_track_id, edge.target_id ?? edge.target_track_id);
  return { slots, forward, owners, members };
}
type Dependencies = ReturnType<typeof mixDependencies>;

function affectedTracks(ids: string[], graph?: Dependencies, patch: Routing = {}) {
  const affected = new Set(ids);
  const shared = new Map<string, string>();
  if (!graph) return { affected, shared };
  const graphs = [graph];
  const changes = new Map([patch, ...rows(patch, "tracks")].filter(row => row?.output_bus !== undefined)
    .map(row => [row.track_id, row.output_bus]));
  if (changes.size || lists.some(key => patch[key] !== undefined)) {
    const next = mixDependencies({ ...graph.slots, ...patch }, graph.members.map(row =>
      changes.has(row.track_id) ? { ...row, output_bus: changes.get(row.track_id) } : row));
    graphs.push(next);
    for (const key of lists) {
      if (patch[key] === undefined) continue;
      for (const [from, to] of [[graph, next], [next, graph]] as const) {
        const other = rows(to.slots, key);
        for (const row of rows(from.slots, key)) {
          if (other.some(entry => isDeepStrictEqual(row, entry))) continue;
          const id = key === "sidechains" ? row.target_id ?? row.target_track_id : row.bus_id;
          if (typeof id === "string") affected.add(id);
        }
      }
    }
  }
  const direct = [...affected];
  for (const { forward, owners } of graphs) {
    const reached = new Set(direct);
    for (const id of reached) for (const dest of forward.get(id) ?? []) reached.add(dest);
    // Sends and group membership are reversible for lock ownership. Never walk back from Master.
    for (const id of reached) for (const owner of owners.get(id) ?? []) {
      if (!reached.has(owner)) shared.set(owner, id);
      reached.add(owner);
    }
    for (const id of reached) affected.add(id === "master" || id === "master_bus" ? "all" : id);
  }
  return { affected, shared };
}

// Explain only a proven hit. A conservative preflight without an identified
// track or a revision-fenced routing graph must not invent a return bus.
function conflictDetails(locks: readonly LockedMusicScope[], id: string, direct: string[],
    shared: Map<string, string>): ConflictDetails | undefined {
  if (locks.some(l => l.target === "all")) return { conflict_kind: "global_freeze", locked_track_ids: [] };
  if (id === "all") return;
  const locked_track_ids = [id];
  if (direct.includes(id)) return { conflict_kind: "track", locked_track_ids };
  const bus_id = shared.get(id);
  return bus_id ? { conflict_kind: "shared_return", locked_track_ids, bus_id } :
    { conflict_kind: "sidechain", locked_track_ids };
}

const sampleIndex = z.number().int().nonnegative();
const frameRange = z.object({ start_frame: sampleIndex, end_frame: sampleIndex })
  .refine(range => range.start_frame < range.end_frame);
const vocalOverride = frameRange.safeExtend({ gain_db: z.number().optional() });
const localVocalSet = z.object({
  op: z.literal("set"),
  note_overrides: z.array(vocalOverride).max(2048).optional(),
  remove_note_overrides: z.array(frameRange).max(2048).optional(),
}).strict();
const tempo = z.number().min(1).max(1000);
const meter = z.object({
  numerator: sampleIndex.min(1).max(64),
  denominator: sampleIndex.refine(value => [1, 2, 4, 8, 16, 32, 64].includes(value)),
});
const mapBeat = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const orderedMap = (points: { beat: number }[]) => points.every((point, i) =>
  i === 0 ? point.beat === 0 : point.beat > points[i - 1]!.beat);
const vocalTimeline = meter.extend({
  sample_rate: sampleIndex.min(1), bpm: tempo,
  tempo_map: z.array(z.object({ beat: mapBeat, bpm: tempo, curve: z.enum(["step", "linear"]).optional() })).refine(orderedMap).optional(),
  meter_map: z.array(meter.extend({ beat: mapBeat })).refine(orderedMap).optional(),
});
const vocalGeometry = z.object({
  source_frames: sampleIndex.min(1), source_sample_rate: sampleIndex.min(8000).max(192000),
  position_samples: sampleIndex, offset_samples: sampleIndex, length_samples: sampleIndex.min(1),
  has_split_context: z.literal(false),
  vocal_edit: z.object({
    algorithm_version: z.literal(1), base_sample_rate: sampleIndex,
    scale_root: sampleIndex.max(11).optional(), scale_mode: z.string().optional(),
    strength: z.number().min(0).max(1), stability: z.number().min(0).max(1), vibrato_preserve: z.number().min(0).max(1),
    note_overrides: z.array(vocalOverride).max(2048).optional(),
    warp_anchors: z.array(z.object({ src_frame: sampleIndex, dst_frame: sampleIndex })).max(2048).optional(),
    split_frames: z.array(sampleIndex).optional(), merge_ranges: z.array(frameRange).optional(),
  }),
});

export function isLocalVocalPatch(params: Record<string, unknown>): boolean {
  const set = localVocalSet.safeParse(params.patch).data;
  return !!(set?.note_overrides?.length || set?.remove_note_overrides?.length);
}

function vocalLockMapping(params: Record<string, unknown>, trusted: Record<string, unknown>, snap: ReturnType<MusicInvariantsMemory["snapshot"]>) {
  const digest = params.expected_source_sha256 ?? params.source_sha256;
  const revision = params.expected_revision;
  if (!snap.session_id || !sampleIndex.safeParse(revision).success || snap.revision !== revision ||
      params.session_id !== snap.session_id || trusted.view !== "vocal_edits" || trusted.revision !== revision ||
      trusted.project_revision !== revision || !sampleIndex.safeParse(trusted.candidate_revision).success ||
      !sampleIndex.safeParse(trusted.engine_revision).success ||
      (trusted.session_id !== undefined && trusted.session_id !== snap.session_id) ||
      (params.expected_source_sha256 !== undefined && params.source_sha256 !== undefined &&
        params.expected_source_sha256 !== params.source_sha256) ||
      typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(trusted.regions)) return;
  const rows = trusted.regions.filter(row => row?.track_id === params.track_id && row?.region_id === params.region_id);
  if (rows.length !== 1 || rows[0].source_sha256 !== digest) return;
  const timeline = vocalTimeline.safeParse(trusted.timeline).data;
  const region = vocalGeometry.safeParse(rows[0]).data;
  const patch = localVocalSet.safeParse(params.patch).data;
  if (!timeline || !region || !patch || region.vocal_edit.base_sample_rate !== region.source_sample_rate ||
      !Number.isSafeInteger(region.position_samples + region.length_samples) ||
      !Number.isSafeInteger(region.offset_samples + region.length_samples)) return;
  const { source_frames, source_sample_rate, position_samples, length_samples, offset_samples, vocal_edit } = region;
  const anchors = vocal_edit.warp_anchors ?? [];
  if (anchors.length && (anchors.length < 2 || anchors[0]!.src_frame !== 0 || anchors[0]!.dst_frame !== 0 ||
      anchors.at(-1)!.src_frame !== source_frames || anchors.at(-1)!.dst_frame !== source_frames ||
      anchors.slice(1).some((anchor, i) => {
        const src = anchor.src_frame - anchors[i]!.src_frame;
        const dst = anchor.dst_frame - anchors[i]!.dst_frame;
        return src <= 0 || dst <= 0 || BigInt(dst) > 4n * BigInt(src) || BigInt(src) > 4n * BigInt(dst);
      }))) return;
  const upserts = patch.note_overrides ?? [];
  const removes = patch.remove_note_overrides ?? [];
  const ranges = [...upserts, ...removes];
  if (!ranges.length || ranges.some(range => range.end_frame > source_frames)) return;
  const changed = new Set(ranges.map(range => `${range.start_frame}:${range.end_frame}`));
  const overrides = vocal_edit.note_overrides ?? [];
  // Gain can affect WORLD's peak matching across chunks. Removing the last
  // sparse edit can also disable the entire active spec.
  if (upserts.some(row => row.gain_db) || overrides.some(row => row.gain_db && changed.has(`${row.start_frame}:${row.end_frame}`))) return;
  if (!upserts.length && !overrides.some(row => !changed.has(`${row.start_frame}:${row.end_frame}`)) &&
      vocal_edit.scale_root === undefined && vocal_edit.scale_mode === undefined &&
      vocal_edit.strength === 0.8 && vocal_edit.stability === 0 && vocal_edit.vibrato_preserve === 1 &&
      !vocal_edit.split_frames?.length && !vocal_edit.merge_ranges?.length &&
      !anchors.some(anchor => anchor.src_frame !== anchor.dst_frame)) return;

  const rate = BigInt(timeline.sample_rate);
  const sampleAt = (frame: number, roundUp: boolean): number => {
    let native = BigInt(frame);
    let divisor = BigInt(source_sample_rate);
    if (anchors.length) {
      let lo = 0, hi = anchors.length - 1;
      while (hi - lo > 1) {
        const mid = (lo + hi) >>> 1;
        if (anchors[mid]!.src_frame > frame) hi = mid;
        else lo = mid;
      }
      const a = anchors[lo]!, b = anchors[hi]!;
      const width = BigInt(b.src_frame - a.src_frame);
      native = BigInt(a.dst_frame) * width + BigInt(frame - a.src_frame) * BigInt(b.dst_frame - a.dst_frame);
      divisor *= width;
    }
    const sample = (native * rate + (roundUp ? divisor - 1n : 0n)) / divisor - BigInt(offset_samples);
    return position_samples + Number(sample < 0n ? 0n : sample > BigInt(length_samples) ? BigInt(length_samples) : sample);
  };
  return { timeline, ranges: ranges.map(({ start_frame, end_frame }) =>
    [sampleAt(start_frame, false), sampleAt(end_frame, true)] as const).filter(([start, end]) => start < end) };
}

function checkVocalLock(memory: MusicInvariantsMemory, tool: string, params: Record<string, unknown>, trusted?: Record<string, unknown>): LockViolationResult | undefined {
  const snap = memory.snapshot();
  const target = typeof params.track_id === "string" && params.track_id.trim() ? params.track_id : "all";
  const role = Object.hasOwn(snap.track_roles, target) ? snap.track_roles[target] : undefined;
  const locks = [...memory.findOverlappingLocks(target, 0, Infinity)];
  if (!role || role === "unknown") {
    for (const lock of snap.locked_scopes) {
      if (!locks.includes(lock) && (!Object.hasOwn(snap.track_roles, lock.target) ||
          Object.values(snap.track_roles).some(value => value.toLowerCase() === lock.target.toLowerCase()))) locks.push(lock);
    }
  }
  if (!locks.length) return;
  const fallback = { blocked: true, tool, target, start_bar: 0, end_bar: Math.max(...locks.map(lock => lock.end_bar)), locks };
  if (locks.some(wholeTrack)) return fallback;
  // Activating an unedited region starts the default tuning. Splits and
  // merges can change the surrounding note, beyond their supplied frames.
  const mapped = trusted && vocalLockMapping(params, trusted, snap);
  if (!mapped) return fallback;
  const { timeline } = mapped;
  const lockSample = (bar: number) => {
    const sample = beatSeconds(timeline, barBeat(timeline, bar)) * timeline.sample_rate;
    const rounded = Math.round(sample);
    const error = Number.EPSILON * (32 + (timeline.tempo_map?.length ?? 0) * 8) * Math.max(1, sample);
    return Number.isSafeInteger(rounded) && Math.abs(sample - rounded) + error < 0.5 ? rounded : undefined;
  };
  const sampleBar = (sample: number) => {
    const beat = secondsBeat(timeline, sample / timeline.sample_rate);
    const bar = barAt(timeline, beat);
    const start = barBeat(timeline, bar);
    return bar + (beat - start) / (barBeat(timeline, bar + 1) - start);
  };
  try {
    const windows = locks.map(lock => ({ lock, start: lockSample(lock.start_bar), end: lockSample(lock.end_bar) }));
    if (windows.some(({ start, end }) => start === undefined || end === undefined || start >= end)) return fallback;
    for (const [start, end] of mapped.ranges) {
      const hits = windows.filter(window => start < window.end! && end > window.start!).map(window => window.lock);
      if (hits.length) {
        const range = validBarRange(sampleBar(start), sampleBar(end));
        return range ? { ...fallback, start_bar: range[0], end_bar: range[1], locks: hits } : fallback;
      }
    }
  } catch {
    return fallback;
  }
}

function checkSingleMutationLock(
  memory: MusicInvariantsMemory,
  toolName: string,
  params: Record<string, unknown>,
  dependencies?: Dependencies,
  vocalRead?: Record<string, unknown>,
): LockViolationResult | undefined {
  if (toolName === "music_revise" && params.action === "vocal_patch") {
    const keys = Object.keys(params);
    if (keys.some(key => /^(?:start|end)_(?:bar|beat|seconds|sec)$/.test(key)))
      throw new InvalidTimeRange("mixed_time_units");
    if (keys.some(key => /^(?:start|end)_(?:frame|sample|samples)$/.test(key)))
      throw new InvalidTimeRange("invalid_tool_arguments");
    return checkVocalLock(memory, toolName, params, vocalRead);
  }
  const isRevision = toolName === "music_revise" || toolName === "music_midi_range_replace";
  const unit = mutationUnit(params, isRevision);
  if (projectIndependentOperation(toolName, params)) return undefined;
  const snap = memory.snapshot();
  if (dependencies && needsRouting(toolName, params) && !isMixMutation(toolName, params)) {
    const sources = [params.track_id, ...requestedTracks(params),
      ...Object.keys(params.track_role_map ?? {}),
      ...(Array.isArray(params.edit_steps) ? params.edit_steps.map(step => step?.destination_track_id) : [])]
      .filter((id): id is string => typeof id === "string");
    const { affected, shared } = affectedTracks(sources, dependencies);
    for (const target of affected) {
      if (sources.includes(target)) continue; // Direct MIDI writes retain their bar checks below.
      const locks = memory.findOverlappingLocks(target, 0, Infinity);
      if (locks.length) return { blocked: true, tool: toolName, target, start_bar: 0,
        end_bar: Math.max(...locks.map(l => l.end_bar)), locks, details: conflictDetails(locks, target, sources, shared) };
    }
  }
  if (toolName === "music_arrange" && params.action === "apply_arranger_stage" && params.stage === "glue") {
    return checkGlueLocks(snap, toolName, params);
  }
  if (snap.locked_scopes.length === 0 || toolName === "music_arrange" && params.action === "preview_midi") return undefined;
  if (toolName === "music_arrange" && params.action === "import_midi" ||
      toolName === "music_style" && params.action === "import_reference_tracks" &&
      (params.reference_import as { reconcile_only?: boolean } | undefined)?.reconcile_only !== true) {
    return { blocked: true, tool: toolName, target: "all", start_bar: 0,
      end_bar: Math.max(...snap.locked_scopes.map(lock => lock.end_bar)), locks: [...snap.locked_scopes] };
  }
  // A scalar beats/bar cannot prove disjointness after a meter change.
  const timelineWrite = toolName === "music_set_timeline" || toolName === "set_timeline" ||
    toolName === "music_project" && params.action === "set_timeline";
  if ((timelineWrite && (params.tempo_map !== undefined || params.meter_map !== undefined ||
      snap.variable_meter || (params.bpm !== undefined && params.bpm !== snap.bpm))) ||
      (snap.variable_meter && ["music_arrange", "music_revise", "music_midi_edit", "music_midi_range_replace"].includes(toolName)
        && !["desktop_edit","create_track"].includes(String(params.action))))
    return { blocked:true, tool:toolName, target:"all", start_bar:0, end_bar:Math.max(...snap.locked_scopes.map(l => l.end_bar)),
      locks:[...snap.locked_scopes] };
  const beatsPerBar = (snap.meter.numerator || 4) * (4 / (snap.meter.denominator || 4));
  const action = typeof params.action === "string" ? params.action : "";

  if (toolName === "music_arrange" && action === "apply_arranger_stage") {
    return checkArrangementTracks(memory, toolName, arrangerRange(snap, params), params, true);
  }

  if (toolName === "music_arrange" && (action === "desktop_edit" || action === "import_audio")) {
    // A trim, slip or crossfade can alter any locked bar on the track.
    // History and track reordering can affect tracks beyond the supplied anchor.
    const steps = Array.isArray(params.edit_steps) ? params.edit_steps : [];
    const trackScoped = action === "import_audio" || ["apply", "audio_envelope"].includes(String(params.edit_action));
    const targetTrack = typeof params.track_id === "string" && params.track_id.trim() ? params.track_id : "all";
    const targets = !trackScoped || steps.some(step => step?.op === "track_reorder") ? ["all"] :
      [targetTrack, ...steps.flatMap(step => typeof step?.destination_track_id === "string" ? [step.destination_track_id] : [])];
    for (const target of targets) {
      const role = Object.hasOwn(snap.track_roles, target) ? snap.track_roles[target]?.toLowerCase() : undefined;
      const unresolved = target !== "all" && (!role || role === "unknown");
      // A name-only edit cannot change another track's audio. With no resolved
      // role, only an explicit lock on this track or the whole project applies.
      const renameOnly = isRenameOnly(params);
      const locks = renameOnly && unresolved
        ? snap.locked_scopes.filter(lock => lock.target === target || lock.target === "all")
        : [...memory.findOverlappingLocks(target, 0, Infinity)];
      if (unresolved && !renameOnly) {
        // An unresolved track can still belong to a locked role.
        for (const lock of snap.locked_scopes) {
          const possibleRole = !Object.hasOwn(snap.track_roles, lock.target) ||
            Object.values(snap.track_roles).some(value => value.toLowerCase() === lock.target.toLowerCase());
          if (possibleRole && !locks.includes(lock)) locks.push(lock);
        }
      }
      if (locks.length) return { blocked: true, tool: toolName, target, start_bar: 0,
        end_bar: Math.max(...locks.map(lock => lock.end_bar)), locks };
    }
    return undefined;
  }
  const rearrange = toolName === "music_arrange" && action === "rearrange_with_style";
  const restoreArrangement = toolName === "music_project" && action === "checkpoint_restore" && params.rearrangement_only === true;
  if (rearrange || restoreArrangement) {
    const protectLead = restoreArrangement || params.allow_lead_swing !== true;
    const locks = snap.locked_scopes.filter(({ target }) => {
      const role = (snap.role_map?.[target] ?? snap.track_roles[target] ?? target).toLowerCase();
      return !(protectLead && role === "lead");
    });
    if (locks.length) return { blocked: true, tool: toolName, target: locks[0]!.target, start_bar: 0,
      end_bar: Math.max(snap.total_bars, ...locks.map(({ end_bar }) => end_bar)), locks };
    return undefined;
  }

  if (toolName === "music_arrange" && action === "copy_section") {
    return checkArrangementTracks(memory, toolName, copyDestinationRange(params), params, false);
  }

  if (toolName === "music_arrange" && action === "apply_transition") {
    const boundary = typeof params.boundary_bar === "number" ? params.boundary_bar : 0;
    const trBars = typeof params.transition_bars === "number" ? params.transition_bars : 1;
    const kind = typeof params.kind === "string" ? params.kind : "";
    const roundBeat = (beat: number) => Math.round(beat * 10_000) / 10_000;
    const beat = boundary * beatsPerBar;
    const startBar = roundBeat(kind === "cymbal_crash" ? beat : Math.max(0, beat - Math.max(0.5, trBars * beatsPerBar))) / beatsPerBar;
    const endBar = roundBeat(kind === "cymbal_crash" ? beat + 1 : beat) / beatsPerBar;
    if (endBar <= startBar) return undefined;
    const targets = Array.isArray(params.track_ids) ? params.track_ids.map(String) : [];
    if (targets.length) {
      for (const target of targets) {
        const locks = memory.findOverlappingLocks(target, startBar, endBar);
        if (locks.length) return { blocked: true, tool: toolName, target, start_bar: startBar, end_bar: endBar, locks };
      }
      return undefined;
    }
    const locks = memory.findOverlappingLocks("all", startBar, endBar).filter((lock) => {
      const role = snap.track_roles[lock.target] ?? lock.target.toLowerCase();
      return !["drums", "bass", "harmony", "strings", "lead"].includes(role) || transitionAllowsRole(kind, role);
    });
    return locks.length ? { blocked: true, tool: toolName, target: locks[0]!.target, start_bar: startBar, end_bar: endBar, locks } : undefined;
  }

  if (isMixMutation(toolName, params) ||
      toolName === "music_arrange" && action === "setup_from_blueprint") {
    // Until a fenced summary supplies both sides of list replacement,
    // treat routing changes conservatively.
    const tracks = Array.isArray(params.tracks) ? params.tracks : [];
    const global = action === "apply_style_mix" || action === "setup_from_blueprint" ||
      ["master", "dsp", "solo"].some(k => params[k] !== undefined) ||
      !dependencies && lists.some(key => params[key] !== undefined) ||
      tracks.some(t => t?.mix?.solo !== undefined);
    const ids = toolName === "music_sound" ? Object.keys(params.track_role_map ?? {}) :
      [params.track_id, typeof params.node_id === "string" ? params.node_id.replace(/^(group|return):/, "") : undefined, ...tracks.map(t => t?.track_id)].filter((v): v is string => typeof v === "string");
    const { affected, shared } = affectedTracks(ids, dependencies, params);
    const targets = global || !affected.size && !lists.some(key => params[key] !== undefined) ||
      affected.has("master") || affected.has("master_bus") ? ["all"] : affected;
    const hits = new Set<LockedMusicScope>();
    let details: ConflictDetails | undefined;
    for (const id of targets) {
      for (const lock of memory.findOverlappingLocks(id, 0, Infinity)) {
        hits.add(lock);
        if (lock.target === "all") details = { conflict_kind: "global_freeze", locked_track_ids: [] };
        else if (!details && id === "all" && Object.hasOwn(snap.track_roles, lock.target)) {
          if (params.master !== undefined || affected.has("master") || affected.has("master_bus"))
            details = { conflict_kind: "master", locked_track_ids: [lock.target], bus_id: "master" };
          else if (global && !lists.some(k => params[k] !== undefined))
            details = { conflict_kind: "global", locked_track_ids: [lock.target] };
        } else if (!details && Object.hasOwn(snap.track_roles, id))
          details = conflictDetails([lock], id, ids, shared);
        if (details?.conflict_kind === "shared_return" && dependencies &&
            [...rows(dependencies.slots, "groups"), ...rows(params, "groups")].some(g => g.bus_id === details?.bus_id))
          details.conflict_kind = "group";
      }
      if (ids.includes(id) && !Object.hasOwn(snap.track_roles, id)) {
        for (const lock of snap.locked_scopes) if (!Object.hasOwn(snap.track_roles, lock.target)) hits.add(lock);
      }
    }
    const locks = [...hits];
    return locks.length ? { ...(details && { details }), blocked: true, tool: toolName, target: locks[0]!.target, start_bar: 0,
      end_bar: Math.max(...locks.map(lock => lock.end_bar)), locks } : undefined;
  }

  let target: string | undefined;
  if (isRevision || toolName === "music_midi_edit") {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_arrange" && ["edit_midi", "expand_chords", "adjust_velocity", "apply_bass_preview"].includes(action)) {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_project" && action === "cherry_pick") {
    target = typeof params.track_id === "string" ? params.track_id : "all";
  } else if (toolName === "music_project" && action === "checkpoint_restore") {
    target = "all";
  } else {
    return undefined;
  }

  const { startBar, endBar } = snap.variable_tempo && (unit === "seconds" || unit === "sec")
    ? { startBar: 0, endBar: Infinity } : resolveMutationBarRange(params, beatsPerBar, snap.bpm);
  const pitchBendRange = action === "pitch_bend_curve" || params.pitch_bend !== undefined && isRevision;
  const ranges: Array<[number, number, boolean?]> =
    pitchBendRange ? [[Math.round(startBar * beatsPerBar * 1920) / 1920 / beatsPerBar, Infinity]] :
    toolName === "music_midi_edit" || action === "edit_midi" ? midiEventRanges(params, beatsPerBar) :
    (action === "checkpoint_restore" || action === "desktop_edit") ? [[0, Infinity]] :
    action === "expand_chords" ? [chordWriteRange(params, beatsPerBar, snap.bpm)] : [[startBar, endBar]];
  for (const [start, end, point] of ranges) {
    if (!point && end <= start) continue;
    const locks = [...memory.findOverlappingLocks(target, start, end, point)];
    const role = Object.hasOwn(snap.track_roles, target) ? snap.track_roles[target]?.trim().toLowerCase() : undefined;
    if ((isRevision || params.pitch_bend !== undefined) && (!role || role === "unknown")) {
      // An unresolved track can still belong to a locked role.
      for (const lock of snap.locked_scopes) {
        // A role and a track can share a name. Only a distinct track ID
        // proves that the unresolved target cannot be covered by this lock.
        const possibleRole = !Object.hasOwn(snap.track_roles, lock.target) ||
          Object.values(snap.track_roles).some(value => value.toLowerCase() === lock.target.toLowerCase());
        if (!locks.includes(lock) && possibleRole && start < lock.end_bar && end > lock.start_bar) locks.push(lock);
      }
    }
    if (locks.length) return { blocked: true, tool: toolName, target, start_bar: start, end_bar: end === Infinity ? Math.max(...locks.map((lock) => lock.end_bar)) : end, locks };
  }
  return undefined;
}

/**
 * Hard-enforces MusicInvariantsMemory locked scopes before any mutating MCP call is executed,
 * including recursively expanding every step inside `music_batch`.
 */
export function checkLockedScopeViolation(
  memory: MusicInvariantsMemory | undefined,
  toolName: string,
  params: Record<string, unknown>,
  dependencies?: Dependencies,
  vocalRead?: Record<string, unknown>,
): LockViolationResult | undefined {
  if (!memory) return undefined;
  if (toolName === "music_batch") {
    const projected = MusicInvariantsMemory.fromSnapshot(memory.snapshot());
    const walk = (steps: Record<string, unknown>[]): LockViolationResult | undefined => {
      for (const step of steps) {
        const stepTool = String(step.op ?? "");
        const hit = stepTool === "music_batch" ? walk(normalizeBatchSteps(step.steps)) :
          checkSingleMutationLock(memory, stepTool, step, dependencies) ?? checkSingleMutationLock(projected, stepTool, step, dependencies);
        if (hit) return hit;
        if (stepTool === "music_set_timeline" || (stepTool === "music_project" && step.action === "set_timeline")) {
          projected.updateTimeline({
            bpm: Number(step.bpm), numerator: Number(step.numerator), denominator: Number(step.denominator),
            variable_tempo: Array.isArray(step.tempo_map) ? step.tempo_map.length > 0 : undefined,
            variable_meter: Array.isArray(step.meter_map) ? step.meter_map.length > 1 : undefined,
          });
        }
        if (stepTool === "music_arrange" && step.action === "setup_from_blueprint") {
          projected.setSections([]).setRoleMap({});
        }
      }
      return undefined;
    };
    return walk(normalizeBatchSteps(params.steps));
  }
  return checkSingleMutationLock(memory, toolName, params, dependencies, vocalRead);
}

