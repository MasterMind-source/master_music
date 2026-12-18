import { phraseConnection } from './phrase-connection.js';
import type { ControlChange, Note, SessionSummary, Timeline, TrackSummary } from './contracts.js';
import { leadRests } from './arranger-phrasing.js';
import { barsToBeats, beatsPerBar, validateTimeline } from './time.js';
import { barAt } from './transport.js';

type Event = { trackId: string; role?: string; note: Note };
type Scope = { start_beat?: number; end_beat?: number; sections?: readonly { start_bar: number; end_bar: number }[] };
const tick = (beat: number) => Math.round(beat * 16);

// Small timing edits can leave the same downbeat, attack density and empty half-bar.
// Compare those properties independently of pitch, without labelling an ostinato a mistake.
function reviewRhythm(lead: Note[], start: number, bpb: number, bars: number) {
  if (bars !== 4) return undefined;
  const cells = Array.from({ length: 8 }, (_, i) => {
    const from = start + i * bpb;
    const group = lead.filter(n => n.start >= from && n.start < from + bpb);
    const first = group[0], last = group.at(-1);
    const shape = first && last && group.length >= 2
      ? [group.length, Math.floor((first.start - from + 0.08) * 4 / bpb),
        Math.floor((last.start - from + 0.08) * 2 / bpb)].join('/') : undefined;
    return { from, group, shape };
  });
  const common = cells.find(cell => cell.shape &&
    cells.slice(0, 4).filter(c => c.shape === cell.shape).length >= 3 &&
    cells.slice(4).filter(c => c.shape === cell.shape).length >= 3);
  if (!common) return undefined;
  const repeated_pattern = { bars: cells.filter(c => c.shape === common.shape).length,
    attacks_per_bar: common.group.length, starts_on_downbeat: common.group[0]!.start - common.from < 0.125 };
  return { repeated_pattern };
}

const round = (n: number) => Math.round(n * 1000) / 1000;

function velocitySummary(notes: Note[]) {
  if (!notes.length) return null;
  const values = notes.map(n => n.velocity);
  const counts = new Set(values);
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
  return { min: Math.min(...counts), max: Math.max(...counts), mean: round(mean),
    stddev: round(Math.sqrt(variance)), distinct_values: counts.size };
}

function controllerSummary(events: ControlChange[], from: number, to: number) {
  const controllers = new Map<number, { count: number; min: number; max: number }>();
  for (const { controller, beat, value } of events) {
    if (beat < from || beat >= to) continue;
    const stats = controllers.get(controller) ?? { count: 0, min: value, max: value };
    stats.count++;
    stats.min = Math.min(stats.min, value);
    stats.max = Math.max(stats.max, value);
    controllers.set(controller, stats);
  }
  return [...controllers].sort(([a, x], [b, y]) => y.count - x.count || a - b).slice(0, 8)
    .map(([controller, stats]) => ({ controller, ...stats }));
}

type Register = { start: number; end: number; low: number; high: number; median: number };

export function pitchedNotes(track: TrackSummary) {
  const defaultChannel = track.channel ?? track.sound_binding?.midi_channel;
  const drumTrack = track.is_drums || track.role === 'drums' ||
    track.sound_binding?.preset_id?.toLowerCase().includes('drum');
  const hasDrumChannel = defaultChannel === 9 || track.notes?.some(note => note.channel === 9);
  return (note: Note) => {
    const channel = note.channel ?? defaultChannel;
    return channel !== 9 && (!drumTrack || (hasDrumChannel && channel !== undefined));
  };
}

function harmonicClashes(summary: SessionSummary, events: Event[], scope: Scope) {
  const from = scope.start_beat ?? 0, to = scope.end_beat ?? Infinity;
  const pitched = new Map(summary.tracks.filter(track => track.kind === 'midi')
    .map(track => [track.track_id, pitchedNotes(track)]));
  const notes = events.flatMap(({ trackId, note }) => {
    const start = Math.max(from, note.start), end = Math.min(to, note.start + note.length);
    return end - start >= 0.25 && pitched.get(trackId)?.(note)
      ? [{ start, end, trackId, pitch: note.pitch }] : [];
  }).sort((a, b) => a.start - b.start);
  type Sound = (typeof notes)[number];
  type Clash = { beat: number; overlap_beats: number; interval_semitones: number;
    tracks: [string, string]; pitches: [number, number] };
  const buckets = new Map<number, Set<Sound>>();
  const top: { key: string; clash: Clash }[] = [];
  // Limit candidate visits even when many tracks sustain pitches in the same buckets.
  let remaining = 100_000;
  sweep: for (const note of notes) {
    for (const delta of [-13, -11, -1, 1, 11, 13]) {
      const bucket = buckets.get(note.pitch + delta);
      if (!bucket) continue;
      for (const other of bucket) {
        if (remaining-- === 0) break sweep;
        if (other.end - note.start < 0.25) {
          bucket.delete(other);
          continue;
        }
        if (other.trackId === note.trackId) continue;
        const overlap = Math.min(note.end, other.end) - note.start;
        if (top.length === 8 && overlap <= top[7]!.clash.overlap_beats) continue;
        const [a, b] = delta < 0 ? [other, note] : [note, other];
        const key = JSON.stringify([note.start, overlap, a.trackId, b.trackId, a.pitch, b.pitch]);
        if (top.some(item => item.key === key)) continue;
        top.push({ key, clash: { beat: note.start, overlap_beats: overlap,
          interval_semitones: Math.abs(delta), tracks: [a.trackId, b.trackId], pitches: [a.pitch, b.pitch] } });
        top.sort((x, y) => y.clash.overlap_beats - x.clash.overlap_beats);
        if (top.length > 8) top.pop();
      }
    }
    const bucket = buckets.get(note.pitch) ?? new Set<Sound>();
    bucket.add(note);
    buckets.set(note.pitch, bucket);
  }
  return top.map(({ clash }) => ({ ...clash, beat: round(clash.beat), overlap_beats: round(clash.overlap_beats) }));
}

function soundingRegisters(track: TrackSummary, group: Event[], from: number, to: number): Register[] {
  const changes: { beat: number; pitch: number; delta: number }[] = [];
  const isPitched = pitchedNotes(track);
  for (const { note, role } of group) {
    if (!isPitched(note) || note.channel === undefined && track.channel === undefined &&
      track.sound_binding?.midi_channel === undefined && (role === 'drums' || role === 'rhythm')) continue;
    changes.push({ beat: Math.max(from, note.start), pitch: note.pitch, delta: 1 },
      { beat: Math.min(to, note.start + note.length), pitch: note.pitch, delta: -1 });
  }
  changes.sort((a, b) => a.beat - b.beat);
  const active = new Array<number>(128).fill(0);
  const registers: Register[] = [];
  let count = 0;
  for (const [i, { beat, pitch, delta }] of changes.entries()) {
    active[pitch]! += delta;
    count += delta;
    const end = changes[i + 1]?.beat;
    if (!count || end === undefined || end <= beat) continue;
    let low = -1, high = 0, seen = 0, middleLow = -1, middleHigh = -1;
    for (const [key, n] of active.entries()) {
      if (!n) continue;
      if (low < 0) low = key;
      high = key;
      seen += n;
      if (middleLow < 0 && seen >= Math.ceil(count / 2)) middleLow = key;
      if (middleHigh < 0 && seen > count / 2) middleHigh = key;
    }
    registers.push({ start: beat, end, low, high, median: (middleLow + middleHigh) / 2 });
  }
  return registers;
}

function compareRegisters(left: Register[], right: Register[]) {
  let i = 0, j = 0, shared = 0, overlapping = 0, weightedOverlap = 0;
  const deltas = new Map<number, number>();
  while (i < left.length && j < right.length) {
    const a = left[i]!, b = right[j]!;
    const duration = Math.min(a.end, b.end) - Math.max(a.start, b.start);
    if (duration > 0) {
      shared += duration;
      const intersection = Math.min(a.high, b.high) - Math.max(a.low, b.low) + 1;
      if (intersection > 0) {
        const union = Math.max(a.high, b.high) - Math.min(a.low, b.low) + 1;
        overlapping += duration;
        weightedOverlap += duration * intersection / union;
      }
      const delta = Math.abs(a.median - b.median);
      deltas.set(delta, (deltas.get(delta) ?? 0) + duration);
    }
    if (a.end <= b.end) i++;
    if (b.end <= a.end) j++;
  }
  if (!shared) return;
  let cumulative = 0;
  const median = [...deltas].sort(([a], [b]) => a - b).find(([, duration]) => (cumulative += duration) >= shared / 2);
  return { shared_beats: round(shared), overlapping_beats: round(overlapping),
    overlap_ratio: round(weightedOverlap / shared), median_pitch_delta: median?.[0] ?? 0 };
}

function structuralRepetition(timeline: Timeline, tracks: Map<string, TrackSummary>, trackIds: string[],
  groups: Map<string, Event[]>, from: number, to: number) {
  const epsilon = 1e-6; // Beat arithmetic only. Do not quantize the performance.
  let best: { track_id: string; bars: [number, number, number]; notes: number; velocity_delta: number } | undefined;
  for (const track_id of trackIds) {
    const group = groups.get(track_id);
    if (!group || group.length < 4) continue;
    const track = tracks.get(track_id)!;
    const channel = (n: Note) => n.channel ?? track.channel ?? track.sound_binding?.midi_channel ?? 0;
    // Only index occupied bars. A meter change can cut the preceding bar short.
    const bars = new Map<number, { start: number; width: number; notes: Note[] }>();
    for (const { note } of group) {
      if (note.start < from) continue;
      const bar = barAt(timeline, note.start);
      let cell = bars.get(bar);
      if (!cell) {
        const start = barsToBeats(timeline, bar), end = barsToBeats(timeline, bar + 1);
        if (start < from || end > to) continue;
        let width = beatsPerBar(timeline);
        for (const meter of timeline.meter_map ?? []) {
          if (meter.beat > start) break;
          width = meter.numerator * 4 / meter.denominator;
        }
        if (Math.abs(end - start - width) > epsilon) continue;
        cell = { start, width, notes: [] };
        bars.set(bar, cell);
      }
      cell.notes.push(note);
    }
    // Canonical order also pairs shuffled chord tones and duplicate pitches one-to-one.
    for (const { notes } of bars.values()) notes.sort((a, b) =>
      channel(a) - channel(b) || a.pitch - b.pitch || a.start - b.start || a.length - b.length || a.velocity - b.velocity);
    for (const span of [8, 4, 2]) {
      if (best && span <= best.bars[1] - best.bars[0]) break;
      candidate: for (const start of bars.keys()) {
        let notes = 0, delta: number | undefined;
        for (let i = 0; i < span; i++) {
          const a = bars.get(start + i), b = bars.get(start + span + i);
          if (!a || !b || a.width !== b.width || a.notes.length !== b.notes.length) continue candidate;
          for (const [j, x] of a.notes.entries()) {
            const y = b.notes[j]!;
            delta ??= y.velocity - x.velocity;
            if (channel(x) !== channel(y) || x.pitch !== y.pitch || y.velocity - x.velocity !== delta ||
              Math.abs((x.start - a.start) - (y.start - b.start)) > epsilon ||
              Math.abs(x.length - y.length) > epsilon) continue candidate;
          }
          notes += a.notes.length;
        }
        best = { track_id, bars: [start, start + span, start + 2 * span], notes, velocity_delta: delta! };
        if (span === 8) return best;
        break;
      }
    }
  }
  return best;
}

function reviewVoices(summary: SessionSummary, events: Event[], scope: Scope) {
  const timeline = validateTimeline(summary.timeline);
  const from = scope.start_beat ?? 0;
  const to = scope.end_beat ?? Infinity;
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    if (event.note.start >= to || event.note.start + event.note.length <= from) continue;
    const group = groups.get(event.trackId) ?? [];
    group.push(event);
    groups.set(event.trackId, group);
  }
  const tracks = new Map(summary.tracks.filter(t => t.kind === 'midi').map(t => [t.track_id, t]));
  const trackIds = [...tracks.keys()].sort((a, b) =>
    Number(groups.has(b)) - Number(groups.has(a)) || a.localeCompare(b));
  const repetition = structuralRepetition(timeline, tracks, trackIds, groups, from, to);
  const lead = events.filter(e => e.role === 'lead' && e.note.start < to && e.note.start + e.note.length > from)
    .map(e => e.note).sort((a,b) => a.start - b.start);
  const leadStarts = new Set(lead.map(n => n.start));
  const registers = new Map<string, Register[]>();
  const voices = trackIds.slice(0, 16).map(track_id => {
    const group = groups.get(track_id) ?? [];
    const track = tracks.get(track_id)!;
    const role = group[0]?.role ?? track.role ?? track.role_hint ?? 'unassigned';
    const velocity = velocitySummary(group.map(e => e.note).filter(n => n.start >= from));
    const cc_summary = controllerSummary(track.cc ?? [], from, to);
    registers.set(track_id, soundingRegisters(track, group, from, to));
    const starts = new Map<number, Note[]>();
    const lengths = new Map<number, number>();
    let low = 127, high = 0, across = 0, barline_releases = 0;
    for (const { note } of group) {
      low = Math.min(low, note.pitch);
      high = Math.max(high, note.pitch);
      if (note.start < from) continue;
      const together = starts.get(note.start) ?? [];
      together.push(note);
      starts.set(note.start, together);
    }
    const bars = new Map<number, number[]>();
    for (const group of starts.values()) {
      const start = group[0]!.start;
      // A chord contributes one gesture. Its longest held note describes the release.
      const end = Math.max(...group.map(note => note.start + note.length));
      const duration = tick(end - start);
      lengths.set(duration, (lengths.get(duration) ?? 0) + 1);
      const bar = barAt(timeline, start);
      const offsets = bars.get(bar) ?? [];
      offsets.push(tick(start - barsToBeats(timeline, bar)));
      bars.set(bar, offsets);
      const barline = barsToBeats(timeline, bar + 1);
      if (end > barline + 1 / 32) across++;
      if (Math.abs(end - barline) <= 1 / 32) barline_releases++;
    }
    const patterns = new Map<string, number[]>();
    for (const [bar, offsets] of bars) {
      const pattern = offsets.sort((a, b) => a - b).join('/');
      const similar = patterns.get(pattern) ?? [];
      similar.push(bar);
      patterns.set(pattern, similar);
    }
    const mostRepeated = [...patterns.values()].sort((a, b) => b.length - a.length)[0] ?? [];
    const commonDurations = [...lengths].sort((a, b) => b[1] - a[1]);
    let interaction;
    if (lead.length && group.length && role !== 'lead') {
      const gestures = [...starts.values()].sort((a,b) => a[0]!.start - b[0]!.start);
      let during = 0, simultaneous = 0, cursor = 0;
      const examples: number[] = [];
      const near: { beat: number; semitones: number; overlap: number; next_interval?: number }[] = [];
      for (const notes of gestures) {
        const at = notes[0]!.start;
        while (cursor < lead.length && lead[cursor]!.start + lead[cursor]!.length <= at) cursor++;
        if (leadStarts.has(at)) simultaneous++;
        if (!lead[cursor] || lead[cursor]!.start > at) continue;
        during++;
        if (examples.length < 3) examples.push(at);
        if (near.length >= 3 || ['drums','rhythm'].includes(role)) continue;
        const sounding = lead[cursor]!;
        const n = notes.find(n => Math.abs(n.pitch - sounding.pitch) <= 2);
        if (n) {
          const next = lead[cursor+1];
          near.push({beat:at, semitones:n.pitch - sounding.pitch,
            overlap:Math.min(to, n.start+n.length, sounding.start+sounding.length)-at,
            ...(next && next.start < n.start+n.length ? {next_interval:n.pitch-next.pitch} : {})});
        }
      }
      interaction = { during_lead: during, simultaneous, outside_lead: starts.size-during, examples, near };
    }
    const connection = group.length && !['drums','rhythm'].includes(role)
      ? phraseConnection(group.map(e => e.note),timeline).evidence : undefined;
    return { track_id, connection, ...(interaction ? { interaction } : {}), role, attacks: starts.size,
      velocity, cc_summary, pitch_range: group.length ? [low, high] : null, cross_bar_attacks: across, barline_releases,
      occupied_bars: bars.size, most_repeated_bars: mostRepeated.length,
      repeated_bar_examples: mostRepeated.slice(0, 6),
      duration_modes: commonDurations.slice(0, 2).map(([duration, count]) => ({ beats: duration / 16, attacks: count })),
    };
  });
  const leaders = events.filter(event => event.role === 'lead' && event.note.start >= from && event.note.start < to)
    .sort((a, b) => a.note.start - b.note.start);
  const lead_handoffs = [];
  let prior: Event | undefined;
  for (const event of leaders) {
    if (prior && prior.trackId !== event.trackId && event.note.start >= prior.note.start + prior.note.length) {
      lead_handoffs.push({ from_track_id: prior.trackId, to_track_id: event.trackId, start_beat: event.note.start });
      if (lead_handoffs.length === 8) break;
    }
    if (!prior || prior.note.start + prior.note.length <= event.note.start ||
        prior.trackId === event.trackId && prior.note.start + prior.note.length < event.note.start + event.note.length) prior = event;
  }
  const hasLead = voices.some(v => v.role === 'lead' && registers.get(v.track_id)!.length > 0);
  const pairs = voices.flatMap((a, index) => voices.slice(index + 1).flatMap(b => {
    if (hasLead && a.role !== 'lead' && b.role !== 'lead') return [];
    const metrics = compareRegisters(registers.get(a.track_id)!, registers.get(b.track_id)!);
    if (!metrics) return [];
    const [owner, other] = a.role === 'lead' ? [b, a] : [a, b];
    return [{ owner: owner.track_id, track_id: other.track_id, ...metrics }];
  })).sort((a, b) => b.overlapping_beats - a.overlapping_beats || b.shared_beats - a.shared_beats).slice(0, 4);
  return {
    ...(repetition ? { structural_repetition: repetition } : {}),
    voices: voices.map(voice => ({
      ...voice,
      register_overlap: pairs.filter(pair => pair.owner === voice.track_id).map(({ owner, ...pair }) => pair),
    })),
    omitted_voices: Math.max(0, trackIds.length - voices.length), lead_handoffs,
  };
}

// A bounded observation, not a quality score. Preserve absolute beats for locating the evidence.
export function reviewPhrases(summary: SessionSummary, events: Event[], scope: Scope) {
  const identity = { session_id: summary.session_id, revision: summary.revision, evidence_layer: 'heuristic' as const, ...reviewVoices(summary, events, scope),
    harmonic_clashes: harmonicClashes(summary, events, scope) };
  const timeline = validateTimeline(summary.timeline);
  const bpb = beatsPerBar(timeline);
  if ((timeline.meter_map?.length ?? 0) > 1) return { ...identity, status: 'variable_meter' };
  const leads = events.filter(e => e.role === 'lead');
  const ids = new Set(leads.map(e => e.trackId));
  if (ids.size !== 1) return { ...identity, status: ids.size ? 'multiple_leads' : 'missing_lead' };
  const lead = leads.map(e => e.note).sort((a, b) => a.start - b.start || a.pitch - b.pitch);
  const backing = events.filter(e => ['bass', 'harmony', 'strings', 'response'].includes(e.role ?? ''));
  const first = Math.ceil((scope.start_beat ?? 0) / bpb);
  const last = scope.end_beat === undefined
    ? Math.ceil(events.reduce((max, e) => Math.max(max, e.note.start + e.note.length), 0) / bpb)
    : Math.floor(scope.end_beat / bpb);
  const sections = scope.sections?.length ? scope.sections : [{ start_bar: first, end_bar: last }];
  const compare = (bar: number, bars: number) => {
    const start = bar * bpb, split = start + bars * bpb, end = split + bars * bpb;
    const a = lead.filter(n => n.start >= start && n.start < split);
    const b = lead.filter(n => n.start >= split && n.start < end);
    if (a.length < 2 || b.length < 2) return;
    const same = (x: Note, y: Note) => x.pitch === y.pitch && tick(x.start - start) === tick(y.start - split)
      && tick(x.length) === tick(y.length);
    const repeat = a.length === b.length && a.every((x, i) => same(x, b[i]!));
    const shift = b[0]!.pitch - a[0]!.pitch;
    const transposed = shift !== 0 && a.length === b.length && a.every((x, i) =>
      same({ ...x, pitch: x.pitch + shift }, b[i]!));
    // Match attacks by pitch and relative beat, ignoring dynamics and note-offs.
    // Consume each attack once even if one phrase has an extra ornament.
    const byPitch = new Map<number, number[]>();
    for (const n of b) {
      const times = byPitch.get(n.pitch) ?? [];
      times.push(n.start - split);
      byPitch.set(n.pitch, times);
    }
    const cursors = new Map<number, number>();
    let matched = 0;
    for (const n of a) {
      const times = byPitch.get(n.pitch) ?? [];
      let i = cursors.get(n.pitch) ?? 0;
      while (i < times.length && times[i]! < n.start - start - 0.125) i++;
      if (i < times.length && times[i]! <= n.start - start + 0.125) { matched++; i++; }
      cursors.set(n.pitch, i);
    }
    const count = Math.max(a.length, b.length);
    const near = !repeat && count >= 4 && matched / count >= 0.75;
    const motif = same(a[0]!, b[0]!) && same(a[1]!, b[1]!);
    const inRange = backing.filter(e => e.note.start >= start && e.note.start < end);
    const rhythm = reviewRhythm(lead, start, bpb, bars);
    const attacks = [...new Set(inRange.map(e => tick(e.note.start)))];
    const leadAttacks = new Set([...a, ...b].map(n => tick(n.start)));
    const gaps = leadRests(lead, { start, end }).gaps.filter(g => g.lastPitch !== undefined);
    const answers = gaps.filter(g => attacks.some(t => t >= tick(g.start) && t < tick(g.end)));
    const nearLead = inRange.filter(e => e.role !== 'bass' && b.some(n =>
      Math.abs(n.pitch - e.note.pitch) <= 2 &&
      Math.min(n.start + n.length, e.note.start + e.note.length, end) - Math.max(n.start, e.note.start) >= 0.5));
    return {
      start_bar: bar, split_bar: bar + bars, end_bar: bar + 2 * bars, end_beat: end,
      lead_track_id: leads[0]!.trackId, backing_track_ids: [...new Set(inRange.map(e => e.trackId))].slice(0, 8),
      matched_attacks: matched, compared_attacks: count,
      ...(transposed ? { transposed_by: shift } : {}),
      ...rhythm,
      lead_relation: repeat ? 'repeat' : near ? 'near_repeat' : motif ? 'varied_return' : 'different',
      same_ending: same(a.at(-1)!, b.at(-1)!),
      backing_attacks: attacks.length, shared_attacks: attacks.filter(t => leadAttacks.has(t)).length,
      rests: gaps.length, answered_rests: answers.length,
      near_lead_notes: nearLead.length, near_lead_track_ids: [...new Set(nearLead.map(e => e.trackId))].slice(0, 8),
      open_rest: gaps.find(g => g.start >= split && !answers.includes(g)),
    };
  };
  let focus: ReturnType<typeof compare>;
  let remaining = 16;
  // Only scan occupied windows, even when a project contains long stretches of silence.
  for (const section of sections) {
    const from = Math.max(first, section.start_bar), to = Math.min(last, section.end_bar);
    const windows = new Set(lead.filter(n => n.start >= from * bpb && n.start < to * bpb)
      .map(n => from + Math.floor((n.start / bpb - from) / 8) * 8));
    for (const bar of windows) {
      if (!remaining) break;
      if (bar + 4 > to) continue;
      remaining--;
      const pair = compare(bar, bar + 8 <= to ? 4 : 2);
      if (pair && (!focus || pair.lead_relation === 'repeat' ||
          pair.lead_relation === 'near_repeat' && focus.lead_relation !== 'near_repeat' ||
          pair.repeated_pattern && !focus.repeated_pattern && focus.lead_relation !== 'near_repeat')) focus = pair;
      if (focus?.lead_relation === 'repeat') break;
    }
    if (!remaining || focus?.lead_relation === 'repeat') break;
  }
  if (!focus) return { ...identity, status: 'insufficient_phrases' };
  const comparison = { ...identity, status: 'compared' as const, ...focus };
  const response_overlap = identity.voices.find(v => v.role === 'response' && v.attacks >= 2 &&
    v.interaction && v.interaction.during_lead > v.attacks / 2 && comparison.backing_track_ids.includes(v.track_id));
  return { ...comparison, response_overlap,
    close_register: focus.near_lead_notes >= 2,
    shared_attack_pressure: focus.backing_attacks > 0 && focus.shared_attacks >= focus.backing_attacks / 2 &&
      focus.rests > focus.answered_rests };
}
