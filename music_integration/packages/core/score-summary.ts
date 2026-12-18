import type { ControlChange, Note, Timeline } from './contracts.js';
import { beatsToSamples, rangeToSamples, validateTimeline } from './time.js';
import { barAt, barBeat } from './transport.js';

const MAX_BYTES = 6144;
const TRACK_EVENTS = 16384;
const TOTAL_EVENTS = 65536;
type Lane = { parameter: string; controller?: number; channel: number;
  points: { beat: number; value: number; curve?: string }[] };
type Midi = { notes: Note[]; cc: ControlChange[] };
type Clip = Midi & { start: number; length: number; source_offset: number };
type Track = Midi & { kind: string; track_id: string; clips?: Clip[]; automation?: Lane[] };
type Event = { frame: number; order: number; channel: number; key: number; beat: number };
type Span = { track: number; channel: number; pitch: number; start: number; beat: number; end: number; pedal: boolean };
type Scope = { start_beat?: number; end_beat?: number; start_bar?: number; end_bar?: number;
  track_ids?: string[]; offset?: number; limit?: number };

// Match Automation::cc_events, including descending half-integer crossings.
function* pedalEvents(points: Lane['points'], end: number) {
  for (const [i, p] of points.entries()) {
    if (p.beat >= end) break;
    yield { beat: p.beat, value: Math.round(p.value) };
    const n = points[i + 1];
    if (!n || p.curve === 'step' || p.value === n.value) continue;
    for (let v = Math.floor(Math.min(p.value, n.value)); v < Math.ceil(Math.max(p.value, n.value)); v++) {
      const f = (v + 0.5 - p.value) / (n.value - p.value);
      const beat = p.beat + f * (n.beat - p.beat);
      if (f > 0 && f < 1 && beat < end) yield { beat, value: n.value > p.value ? v + 1 : v };
    }
  }
}

function trackEvents(track: Track, timeline: Timeline, range: ReturnType<typeof rangeToSamples>,
  budget: { remaining: number; scans: number }) {
  const events: Event[] = [];
  let pre = 0, inside = 0;
  const exhausted = Symbol();
  function scan() { if (--budget.scans < 0) throw exhausted; }
  function add(beat: number, order: number, channel: number, key: number) {
    const frame = beatsToSamples(timeline, beat);
    if (frame >= range.end_samples) return;
    if ((frame < range.start_samples ? ++pre : ++inside) > TRACK_EVENTS || --budget.remaining < 0) throw exhausted;
    events.push({ frame, order, channel, key, beat });
  }
  function source(midi: Midi, clip?: Clip) {
    const lo = clip?.source_offset ?? 0, hi = lo + (clip?.length ?? Infinity);
    const project = (beat: number) => (clip?.start ?? 0) + (beat - lo);
    for (const n of midi.notes) {
      scan();
      const a = Math.max(lo, n.start), b = Math.min(hi, n.start + n.length);
      if (a >= b || project(a) >= range.end_beat) continue;
      if (n.velocity > 0) add(project(a), 2, n.channel ?? 0, n.pitch);
      add(project(n.velocity ? b : a), 0, n.channel ?? 0, n.pitch);
    }
    const prior = new Map<number, ControlChange>(), last = new Map<number, ControlChange>();
    for (const c of midi.cc) {
      scan();
      if (c.controller !== 64 || c.beat >= hi) continue;
      const ch = c.channel ?? 0;
      if (!clip || c.beat > lo) add(project(c.beat), 1, ch, c.value);
      else if ((prior.get(ch)?.beat ?? -1) <= c.beat) prior.set(ch, c);
      if ((last.get(ch)?.beat ?? -1) <= c.beat) last.set(ch, c);
    }
    if (clip) {
      for (const [ch, c] of prior) add(clip.start, 1, ch, c.value);
      for (const [ch, c] of last) if (c.value >= 64) add(clip.start + clip.length, 1, ch, 0);
    }
  }
  try {
    source(track);
    for (const clip of track.clips ?? []) { scan(); if (clip.start < range.end_beat) source(clip, clip); }
    for (const lane of track.automation ?? []) {
      scan();
      if (lane.parameter !== 'cc' || lane.controller !== 64) continue;
      const expanded = [];
      for (const event of pedalEvents(lane.points, range.end_beat)) {
        scan();
        if (expanded.length >= 2 * TRACK_EVENTS) throw exhausted;
        expanded.push(event);
      }
      for (const e of expanded.sort((a, b) => a.beat - b.beat)) add(e.beat, 1, lane.channel, e.value);
    }
  } catch (error) {
    if (error === exhausted) return undefined;
    throw error;
  }
  // Stable renderer order: off, raw CC, automated CC, on.
  return events.sort((a, b) => a.frame - b.frame || a.order - b.order);
}

function occupancy(track: number, events: Event[], from: number, to: number, spans: Span[],
  onsets: Map<number, Map<number, number>>) {
  const channels = new Map<number, { down: boolean; keys: Map<number, { held: number; span: Span }> }>();
  for (const { channel, key, frame, order, beat } of events) {
    if (!channels.has(channel)) channels.set(channel, { down: false, keys: new Map() });
    const ch = channels.get(channel)!;
    if (order === 1) {
      if (ch.down && key < 64) for (const [pitch, voice] of ch.keys) {
        if (!voice.held) { voice.span.end = frame; ch.keys.delete(pitch); }
      }
      ch.down = key >= 64;
      continue;
    }
    const voice = ch.keys.get(key);
    if (order === 0) {
      if (voice && voice.held && --voice.held === 0) {
        if (ch.down) voice.span.pedal = true;
        else { voice.span.end = frame; ch.keys.delete(key); }
      }
      continue;
    }
    if (frame >= from) {
      const bucket = Math.round(beat * 4) / 4;
      if (!onsets.has(bucket)) onsets.set(bucket, new Map());
      const group = onsets.get(bucket)!;
      if (!group.has(track)) group.set(track, frame);
    }
    if (voice) voice.held++;
    else {
      const span = { track, channel, pitch: key, start: frame, beat, end: to, pedal: false };
      spans.push(span);
      ch.keys.set(key, { held: 1, span });
    }
  }
}

export function scoreSummary(project: { tracks: Track[]; timeline: Timeline; sample_rate: number }, revision: number, scope: Scope) {
  const timeline = validateTimeline({ ...project.timeline, sample_rate: project.sample_rate });
  const start = scope.start_beat ?? barBeat(timeline, scope.start_bar ?? 0);
  const range = rangeToSamples(timeline, scope.end_bar === undefined && scope.end_beat === undefined
    ? { start_beat: start, end_beat: start + 64 } : scope);
  const { start_samples: from, end_samples: to } = range;
  const budget = { remaining: TOTAL_EVENTS, scans: TOTAL_EVENTS * 4 };
  const spans: Span[] = [], unknown: number[] = [];
  const onsets = new Map<number, Map<number, number>>();
  const ids = scope.track_ids && new Set(scope.track_ids);
  let tracks = 0;
  for (const [i, track] of project.tracks.entries()) {
    if (track.kind !== 'midi' || (ids && !ids.has(track.track_id))) continue;
    const events = ++tracks <= 128 && trackEvents(track, timeline, range, budget);
    if (!events) { unknown.push(i + 1); continue; }
    occupancy(i + 1, events, from, to, spans, onsets);
  }
  const ms = (frames: number) => Math.round(frames * 100000 / timeline.sample_rate) / 100;
  const groups = [...onsets].filter(([, group]) => group.size > 1).sort(([a], [b]) => a - b)
    .map(([beat, group]) => ({ beat, tracks: [...group.keys()],
      spread_ms: ms(Math.max(...group.values()) - Math.min(...group.values())) }));
  const visible = spans.filter(s => s.end > Math.max(from, s.start)).sort((a, b) => a.start - b.start);
  const tails = visible.filter(s => {
    const boundary = barBeat(timeline, barAt(timeline, Math.max(range.start_beat, s.beat)) + 1);
    return s.start < from && barAt(timeline, s.beat) < barAt(timeline, range.start_beat)
      || beatsToSamples(timeline, boundary) < s.end;
  });
  // Intersect only adjacent pitch lists. Cap comparisons even on pathological unison stacks.
  const byPitch = new Map<number, Span[]>();
  const top: { tracks: number[]; pitches: number[]; beat: number; overlap_ms: number; pedal: boolean }[] = [];
  let comparisons = 0;
  for (const s of visible) {
    for (const pitch of [s.pitch - 1, s.pitch + 1]) {
      const list = byPitch.get(pitch);
      if (!list) continue;
      const active = list.filter(o => o.end > s.start);
      byPitch.set(pitch, active);
      for (const o of active) {
        if (++comparisons > 131072) break;
        if (o.track === s.track) continue;
        const overlap_ms = ms(Math.min(s.end, o.end) - Math.max(from, s.start));
        if (top.length === 8 && top[7].overlap_ms >= overlap_ms) continue;
        top.push({ tracks: [o.track, s.track], pitches: [o.pitch, s.pitch],
          beat: Math.max(range.start_beat, s.beat), overlap_ms, pedal: o.pedal || s.pedal });
        top.sort((a, b) => b.overlap_ms - a.overlap_ms);
        if (top.length > 8) top.pop();
      }
    }
    if (comparisons > 131072) break;
    if (!byPitch.has(s.pitch)) byPitch.set(s.pitch, []);
    byPitch.get(s.pitch)!.push(s);
  }
  const low = new Map<number, number>();
  let last = from, overlap = 0;
  for (const [frame, track, delta] of visible.filter(s => s.pitch < 48).flatMap(s =>
    [[Math.max(from, s.start), s.track, 1], [s.end, s.track, -1]]).sort(([a], [b]) => a - b)) {
    if (low.size > 1) overlap += frame - last;
    const count = (low.get(track) ?? 0) + delta;
    if (count) low.set(track, count); else low.delete(track);
    last = frame;
  }
  const rows = [...groups, ...tails.map(s => ({ tail_track: s.track, channel: s.channel,
    pitch: s.pitch, start_beat: s.beat, pedal: s.pedal }))];
  const offset = scope.offset ?? 0;
  const summary = {
    revision, window: { start_beat: range.start_beat, end_beat: range.end_beat },
    evidence_layer: 'fact', track_numbers: '1-based project order', tracks,
    semantics: 'Logical occupancy per track/channel/key, counted repeated attacks until last release and CC64 up. No synth voice inference.',
    carry_unknown: unknown.length > 0, omitted_tracks: unknown.slice(0, 128), omitted_count: unknown.length,
    onset_grid_beats: 0.25, cross_track_onsets: groups.length, pocket_max_ms: Math.max(0, ...groups.map(g => g.spread_ms)),
    semitone_overlaps: top, pairs_truncated: comparisons > 131072,
    cross_bar_tails: tails.length, low_overlap_below_midi_48: Math.round(overlap / (to - from) * 10000) / 10000,
    offset, rows: rows.slice(offset, offset + (scope.limit ?? 128)), next_page: null as number | null,
  };
  do {
    summary.next_page = offset + summary.rows.length < rows.length ? offset + summary.rows.length : null;
    if (Buffer.byteLength(JSON.stringify(summary)) <= MAX_BYTES) return summary;
  } while (summary.rows.pop());
  throw Error('score_metadata_overflow');
}
