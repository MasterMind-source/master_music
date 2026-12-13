import { phraseConnection } from './phrase-connection.js';
import { phraseOptions } from './phrase-options.js';
import type { Note, SessionSummary } from './contracts.js';
import { leadRests } from './arranger-phrasing.js';
import { barsToBeats, beatsPerBar, validateTimeline } from './time.js';
import { barAt } from './transport.js';

type Event = { trackId: string; role?: string; note: Note };
type Scope = { start_beat?: number; end_beat?: number; sections?: readonly { start_bar: number; end_bar: number }[] };
const tick = (beat: number) => Math.round(beat * 16);

// Small timing edits can leave the same downbeat, attack density and empty half-bar.
// Compare those properties independently of pitch, without labelling an ostinato a mistake.
function reviewRhythm(lead: Note[], backing: Event[], start: number, bpb: number, bars: number) {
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
  // A full replacement idea requires isolated monophonic bars and identifiable, stable triads.
  const answer = cells.slice(4).flatMap(({ from, group }) => {
    const to = from + bpb;
    if (!group.length || group.length > 8 || group.some((n, i) =>
      n.start + n.length > (group[i + 1]?.start ?? to)) ||
      lead.some(n => n.start < from && n.start + n.length > from)) return [];
    const parts = backing.filter(e => e.note.start < to && e.note.start + e.note.length > from);
    const tones = new Set(parts.map(e => e.note.pitch % 12));
    if (tones.size < 2) return [];
    for (const n of group) tones.add(n.pitch % 12);
    if (tones.size !== 3 || ![...tones].some(pc => tones.has((pc + 7) % 12) &&
      (tones.has((pc + 3) % 12) || tones.has((pc + 4) % 12)))) return [];
    return [{ start_beat: from, end_beat: to, pitch_classes: [...tones].sort((a, b) => a - b),
      events: group.map(({ start, length, pitch, velocity, channel }) => ({ start, length, pitch, velocity, channel })) }];
  });
  return { repeated_pattern, ...(answer.length === 4 ? { answer_context: answer } : {}) };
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
  const lead = events.filter(e => e.role === 'lead' && e.note.start < to && e.note.start + e.note.length > from)
    .map(e => e.note).sort((a,b) => a.start - b.start);
  const leadStarts = new Set(lead.map(n => n.start));
  const voices = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([track_id, group]) => {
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
    if (lead.length && group[0]!.role !== 'lead') {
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
        if (near.length >= 3 || ['drums','rhythm'].includes(group[0]!.role ?? '')) continue;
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
    const connection = !['drums','rhythm'].includes(group[0]!.role ?? '')
      ? phraseConnection(group.map(e => e.note),timeline).evidence : undefined;
    return { track_id, connection, ...(interaction ? { interaction } : {}), role: group[0]!.role ?? 'unassigned', attacks: starts.size,
      pitch_range: [low, high], cross_bar_attacks: across, barline_releases,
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
  return { voices: voices.slice(0, 16), omitted_voices: Math.max(0, voices.length - 16), lead_handoffs };
}

// A bounded observation, not a quality score. Preserve absolute beats for locating the evidence.
export function reviewPhrases(summary: SessionSummary, events: Event[], scope: Scope) {
  const identity = { session_id: summary.session_id, revision: summary.revision, evidence_layer: 'heuristic' as const, ...reviewVoices(summary, events, scope) };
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
    // Only expose complete monophonic interior bars over stable backing. No clip or CC replacement.
    const development = bars === 4 && (repeat || near) ? [1, 2].flatMap(offset => {
      const from = split + offset * bpb, to = from + bpb;
      const group = lead.filter(n => n.start < to && n.start + n.length > from);
      if (group.length < 3 || group.length > 8 || group.some((n, i) =>
        n.start < from || n.start + n.length > (group[i + 1]?.start ?? to))) return [];
      const tones = new Set(backing.filter(e => e.note.start < to && e.note.start + e.note.length > from)
        .map(e => e.note.pitch % 12));
      if (tones.size < 2 || tones.size > 4 || group.some(n => !tones.has(n.pitch % 12))) return [];
      return [{ start_beat: from, end_beat: to, events: group.map(({ start, length, pitch, velocity, channel }) =>
        ({ start, length, pitch, velocity, channel })) }];
    }) : [];
    const rhythm = reviewRhythm(lead, backing, start, bpb, bars);
    const attacks = [...new Set(inRange.map(e => tick(e.note.start)))];
    const leadAttacks = new Set([...a, ...b].map(n => tick(n.start)));
    const gaps = leadRests(lead, { start, end }).gaps.filter(g => g.lastPitch !== undefined);
    const answers = gaps.filter(g => attacks.some(t => t >= tick(g.start) && t < tick(g.end)));
    const nearLead = inRange.filter(e => e.role !== 'bass' && b.some(n =>
      Math.abs(n.pitch - e.note.pitch) <= 2 &&
      Math.min(n.start + n.length, e.note.start + e.note.length, end) - Math.max(n.start, e.note.start) >= 0.5));
    const tail = b.slice(-2);
    const isolated = !lead.some(n => !tail.includes(n) && n.start < end && n.start + n.length > tail[0]!.start);
    return {
      start_bar: bar, split_bar: bar + bars, end_bar: bar + 2 * bars, end_beat: end,
      lead_track_id: leads[0]!.trackId, backing_track_ids: [...new Set(inRange.map(e => e.trackId))].slice(0, 8),
      matched_attacks: matched, compared_attacks: count,
      ...(transposed ? { transposed_by: shift } : {}),
      ...rhythm,
      ...(!rhythm?.answer_context && development.length ? { development_bars: development } : {}),
      lead_relation: repeat ? 'repeat' : near ? 'near_repeat' : motif ? 'varied_return' : 'different',
      same_ending: same(a.at(-1)!, b.at(-1)!),
      backing_attacks: attacks.length, shared_attacks: attacks.filter(t => leadAttacks.has(t)).length,
      rests: gaps.length, answered_rests: answers.length,
      near_lead_notes: nearLead.length, near_lead_track_ids: [...new Set(nearLead.map(e => e.trackId))].slice(0, 8),
      open_rest: gaps.find(g => g.start >= split && !answers.includes(g)),
      ...(repeat && isolated && tail[0]!.start + tail[0]!.length <= tail[1]!.start &&
        tail[1]!.start + tail[1]!.length <= end ? { ending: tail.map(({ start, length, pitch, velocity, channel }) =>
          ({ start, length, pitch, velocity, channel })) } : {}),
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
  return { ...comparison, options: phraseOptions(comparison), response_overlap,
    close_register: focus.near_lead_notes >= 2,
    shared_attack_pressure: focus.backing_attacks > 0 && focus.shared_attacks >= focus.backing_attacks / 2 &&
      focus.rests > focus.answered_rests };
}
