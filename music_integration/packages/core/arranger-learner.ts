import { ARRANGER_TRACK_ROLES, ArrangerPatternSpec, ArrangerTrackRole, Meter, PatternTier, STEPS_PER_BEAT,
  arrangerMeterSchema, quarterBeatsPerBar, stepsInBar, validateArrangerPatternSpec } from './arranger-pattern-spec.js';
import { leadRests } from './arranger-phrasing.js';
import { IntegrationError, Note } from './contracts.js';
import { ParsedMidi, ParsedMidiTrack, parseMidiBuffer } from './midi-io.js';

type RoleOverrides = Record<string, ArrangerTrackRole>;
type LearningOptions = {
  arranger_id?: string;
  name?: string;
  tags?: string[];
  supported_styles?: string[];
  supported_forms?: string[];
  role_overrides?: RoleOverrides;
  fill_missing_role_tiers?: boolean;
};

const mean = (values: number[]) => values.reduce((total, value) => total + value, 0) / Math.max(1, values.length);
const rounded = (value: number) => Math.round(value * 1000) / 1000;
const pc = (pitch: number) => ((pitch % 12) + 12) % 12;
const uniqueSorted = (values: number[]) => [...new Set(values)].sort((a, b) => a - b);
const isRole = (value: unknown): value is ArrangerTrackRole => ARRANGER_TRACK_ROLES.some((role) => role === value);

function classifiedRole(track: ParsedMidiTrack, overrides?: RoleOverrides): { role: ArrangerTrackRole; source: 'override' | 'session' | 'name' | 'program' | 'heuristic' } {
  const override = overrides && (Object.hasOwn(overrides, track.name) ? overrides[track.name]
    : Object.hasOwn(overrides, String(track.index)) ? overrides[track.index] : undefined);
  if (isRole(override)) return { role: override, source: 'override' };
  if (isRole(track.role_hint)) return { role: track.role_hint, source: 'session' };
  const name = track.name.toLowerCase();
  if (track.is_drums || track.channel === 9) return { role: 'drums', source: 'name' };
  if (/lead|melody|solo|flute|sax|trumpet|vocal/.test(name)) return { role: 'lead', source: 'name' };
  if (/bass/.test(name)) return { role: 'bass', source: 'name' };
  if (/harmony|chord|comping|accomp|pizzicato/.test(name)) return { role: 'harmony', source: 'name' };
  if (/string|pad|violin|viola|cello_pad|choir/.test(name)) return { role: 'strings', source: 'name' };
  const program = track.program ?? -1;
  const pitches = track.notes.map((note) => note.pitch).sort((a, b) => a - b);
  const median = pitches[Math.floor(pitches.length / 2)] ?? 60;
  const duration = mean(track.notes.map((note) => note.length));
  if (((program >= 40 && program <= 55) || (program >= 88 && program <= 95)) && duration >= 1.25 && median >= 53) {
    return { role: 'strings', source: 'program' };
  }
  if (program >= 32 && program <= 39 || program === 42 && median <= 55) return { role: 'bass', source: 'program' };
  if (program >= 56 && program <= 87) return { role: 'lead', source: 'program' };
  if (program >= 0 && program <= 31 || program >= 40 && program <= 55 ||
      /piano|guitar|keys|organ|rhodes/.test(name)) return { role: 'harmony', source: program >= 0 ? 'program' : 'name' };
  const starts = track.notes.map((note) => note.start).sort((a, b) => a - b);
  const stacked = starts.filter((start, index) => index > 0 && start - starts[index - 1]! < 0.05).length / Math.max(1, starts.length);
  return { role: median <= 52 && stacked < 0.22 ? 'bass' : stacked < 0.22 && median >= 64 ? 'lead' : 'harmony', source: 'heuristic' };
}

export function classifyArrangerTrackRole(track: ParsedMidiTrack, roleOverrides?: RoleOverrides): ArrangerTrackRole {
  return classifiedRole(track, roleOverrides).role;
}

type MeasuredBar = {
  number: number;
  start: number;
  beatsPerBar: number;
  meter: Meter;
  notes: Record<ArrangerTrackRole, Note[]>;
  energy: number;
};

function measureBars(tracks: Array<{ role: ArrangerTrackRole; track: ParsedMidiTrack }>, meter: Meter) {
  const beatsPerBar = quarterBeatsPerBar(meter);
  const maxAnalyzedBars = 256;
  const notes = tracks.flatMap(({ role, track }) => track.notes
    .filter((note) => Number.isFinite(note.start + note.length) && note.start >= 0 && note.length > 0)
    .map((note) => ({ role, note })));
  const firstBar = notes.reduce((first, { note }) => Math.min(first, Math.floor(note.start / beatsPerBar)), Infinity);
  const limit = firstBar + maxAnalyzedBars;
  const bars = new Map<number, MeasuredBar>();
  let truncated = false;
  for (const { role, note } of notes) {
    const first = Math.floor(note.start / beatsPerBar);
    const end = note.start + note.length;
    const last = Math.ceil(end / beatsPerBar);
    if (last > limit) truncated = true;
    for (let number = first; number < Math.min(last, limit); number += 1) {
      const barStart = number * beatsPerBar;
      const start = Math.max(barStart, note.start);
      const length = Math.min(barStart + beatsPerBar, end) - start;
      if (length <= 0) continue;
      let bar = bars.get(number);
      if (!bar) {
        bar = { number, start: barStart, beatsPerBar, meter, notes: { drums: [], bass: [], harmony: [], strings: [], lead: [] }, energy: 0 };
        bars.set(number, bar);
      }
      bar.notes[role].push({ ...note, start, length });
      const attackWeight = number === first ? 0.3 : 0;
      bar.energy += (attackWeight + length / beatsPerBar) * note.velocity / (127 * beatsPerBar);
    }
  }
  return { bars: [...bars.values()].sort((a, b) => a.number - b.number), truncated };
}

const chordTemplates = [[0, 4, 7], [0, 3, 7], [0, 3, 6], [0, 4, 7, 10], [0, 4, 7, 11], [0, 3, 7, 10], [0, 2, 7], [0, 5, 7], [0, 7]];

function inferChord(bar: MeasuredBar) {
  const evidence = bar.notes.harmony.length ? bar.notes.harmony : bar.notes.strings;
  const weights = Array<number>(12).fill(0);
  for (const note of evidence) weights[pc(note.pitch)]! += Math.min(note.length, bar.start + bar.beatsPerBar - note.start);
  const earliestBass = [...bar.notes.bass].sort((a, b) => a.start - b.start)[0];
  let bestScore = -Infinity;
  let best = { root: 0, degrees: chordTemplates[0]! };
  for (let root = 0; root < 12; root += 1) {
    for (const degrees of chordTemplates) {
      const chord = degrees.map((tone) => pc(root + tone));
      const thirdless = degrees.length === 2 || degrees[1] === 2 || degrees[1] === 5;
      if (thirdless && (chord.some((tone) => weights[tone]! === 0) ||
          [3, 4].some((third) => weights[pc(root + third)]! > 0))) continue;
      if (degrees.length === 2 && weights.filter((weight) => weight > 0).length !== 2) continue;
      const score = chord.reduce((sum, pitch) => sum + weights[pitch]!, 0) +
        (weights[root] ?? 0) * 0.17 + (earliestBass && pc(earliestBass.pitch) === root ? 0.5 : 0) - degrees.length * 0.08;
      if (score > bestScore) {
        best = { root, degrees };
        bestScore = score;
      }
    }
  }
  return best;
}

function patternDegree(intervals: number[], index: number) {
  // Pattern degree 2 is the fifth, including when the reference omits a third.
  return intervals.length === 2 && index === 1 ? 2 : Math.max(0, index);
}

function pitchesIn(notes: Note[], low: number, high: number, floor: number): [number, number] {
  if (!notes.length) return [low, high];
  let min = notes.reduce((value, note) => Math.min(value, note.pitch), 127);
  let max = notes.reduce((value, note) => Math.max(value, note.pitch), 0);
  while (min < floor) { min += 12; max += 12; }
  // Preserve enough register for every chord pitch class after transposition.
  min = Math.min(min, 116);
  max = Math.min(127, Math.max(max, min + 11));
  return [min, max];
}

function stepOf(note: Note, bar: MeasuredBar, stepCount: number) {
  return Math.max(0, Math.min(stepCount - 1, Math.round((note.start - bar.start) * stepCount / bar.beatsPerBar)));
}

function measurePattern(bars: MeasuredBar[], stepCount: number, allBars = bars): PatternTier {
  // A representative active bar preserves simultaneous attacks and kick/snare relationships.
  const representative = (role: ArrangerTrackRole) => {
    // A quiet tier can precede an instrument's entrance. Reuse measured role evidence
    // from the reference instead of accidentally learning a permanent tacet.
    const local = bars.filter((bar) => bar.notes[role].length);
    const active = (local.length ? local : allBars.filter((bar) => bar.notes[role].length))
      .sort((a, b) => a.notes[role].length - b.notes[role].length);
    const fallback = active[Math.floor((active.length - 1) * 0.65)];
    if (local.length < 3 || !fallback) return fallback;
    const sameMeter = local.filter(({ meter }) =>
      meter.numerator === fallback.meter.numerator && meter.denominator === fallback.meter.denominator);
    if (sameMeter.length < 3) return fallback;
    const candidates = sameMeter.map((bar) => {
      const pitchesByStep = new Map<number, Set<number>>();
      for (const note of bar.notes[role]) {
        const step = stepOf(note, bar, stepCount);
        const pitches = pitchesByStep.get(step) ?? new Set<number>();
        pitches.add(note.pitch);
        pitchesByStep.set(step, pitches);
      }
      const features = new Set([...pitchesByStep].flatMap(([step, pitches]) => {
        if (role === 'drums') return [...pitches].map((pitch) => `${step}:${pitch}`);
        const voices = role === 'harmony' ? pitches.size : 1;
        return Array.from({ length: voices }, (_, index) => `${step}:${index}`);
      }));
      return { bar, features };
    });
    const counts = new Map<string, number>();
    for (const { features } of candidates) {
      for (const feature of features) counts.set(feature, (counts.get(feature) ?? 0) + 1);
    }
    const consensus = new Set([...counts].filter(([, count]) => count > candidates.length / 2).map(([feature]) => feature));
    if (!consensus.size) return fallback;
    const ranked = candidates.map(({ bar, features }) => {
      const shared = [...features].filter((feature) => consensus.has(feature)).length;
      return { bar, score: shared / (consensus.size + features.size - shared) };
    }).sort((a, b) => b.score - a.score ||
      Math.abs(a.bar.notes[role].length - fallback.notes[role].length) - Math.abs(b.bar.notes[role].length - fallback.notes[role].length));
    return ranked[0]!.score >= 0.5 ? ranked[0]!.bar : fallback;
  };
  const harmony = representative('harmony');
  const bass = representative('bass');
  const drums = representative('drums');
  const shape = (bar: MeasuredBar, role: 'harmony' | 'bass') => {
    const notes = [...bar.notes[role]].sort((a, b) => a.start - b.start || a.pitch - b.pitch);
    const chord = inferChord(bar);
    const onset_steps = uniqueSorted(notes.map((note) => stepOf(note, bar, stepCount)));
    const chord_degrees = notes.map((note) => patternDegree(chord.degrees, chord.degrees.indexOf(pc(note.pitch - chord.root))));
    const lengths = notes.map((note) => note.length);
    const velocity = Math.max(1, Math.min(127, Math.round(mean(notes.map((note) => note.velocity)))));
    const gate = Math.max(0.1, Math.min(0.98, rounded(mean(lengths) * onset_steps.length / bar.beatsPerBar)));
    return { notes, onset_steps, chord_degrees, velocity, gate };
  };
  let harmonyPattern: PatternTier['harmony'] = { mode: 'tacet' };
  if (harmony) {
    const { notes, chord_degrees, ...pattern } = shape(harmony, 'harmony');
    const onsetCount = pattern.onset_steps.length;
    const notesPerOnset = notes.length / onsetCount;
    const staggeredLetRing = onsetCount >= 4 && notesPerOnset <= 1.5 && mean(notes.map((note) => note.length)) >= 1.25;
    const polyphonic = notesPerOnset > 1.35;
    harmonyPattern = {
      ...pattern, mode: staggeredLetRing ? 'fingerpick_arp'
        : polyphonic ? (pattern.gate > 0.77 ? 'sustained_pad' : 'block_comp') : 'fingerpick_arp',
      chord_degrees: uniqueSorted(chord_degrees), pitch_range: pitchesIn(notes, 55, 76, 55),
    };
  }
  let bassPattern: PatternTier['bass'] = { mode: 'tacet' };
  if (bass) {
    const { notes, chord_degrees, ...pattern } = shape(bass, 'bass');
    const degrees = pattern.onset_steps.map((step) => chord_degrees[notes.findIndex((note) => stepOf(note, bass, stepCount) === step)]!);
    bassPattern = {
      ...pattern, mode: pattern.onset_steps.length === 1 ? 'root_pedal'
        : degrees.every((degree, i) => degree === (i % 2 ? 2 : 0)) ? 'root_fifth'
          : 'grid_pattern',
      chord_degrees: degrees, pitch_range: pitchesIn(notes, 36, 55, 24),
    };
  }
  const hits = new Map<string, NonNullable<PatternTier['drums']['hits']>[number]>();
  for (const note of drums?.notes.drums ?? []) {
    const step = stepOf(note, drums!, stepCount);
    const key = `${step}:${note.pitch}`;
    const hit = hits.get(key);
    if (!hit || hit.velocity < note.velocity) hits.set(key, { step, pitch: note.pitch, velocity: note.velocity });
  }
  return { harmony: harmonyPattern, bass: bassPattern, drums: hits.size
    ? { mode: 'pattern_grid', hits: [...hits.values()].sort((a, b) => a.step - b.step || a.pitch - b.pitch) } : { mode: 'tacet' } };
}

export function extractArrangerPatternFromParsedMidis(midis: readonly ParsedMidi[], options: LearningOptions = {}) {
  if (!midis.length) throw new IntegrationError('invalid_input', 'arranger_reference_midi_required');
  if (options.role_overrides && Object.values(options.role_overrides).some((value) => !isRole(value))) {
    throw new IntegrationError('invalid_input', 'invalid_arranger_role_override');
  }
  const degradation_flags: string[] = [];
  const references = midis.map((midi, reference_index) => {
    const meter = { numerator: midi.numerator, denominator: midi.denominator };
    if (!arrangerMeterSchema.safeParse(meter).success) throw new IntegrationError('invalid_input', 'invalid_arranger_reference_meter');
    const tracks = midi.tracks.filter((track) => track.notes.length).map((track) =>
      ({ track, ...classifiedRole(track, options.role_overrides) }));
    return { reference_index, midi, meter, tracks, ...measureBars(tracks, meter) };
  });
  if (references.some((reference) => reference.truncated)) degradation_flags.push('reference_bar_limit');
  const meters = [...new Map(references.map(({ meter }) => [`${meter.numerator}/${meter.denominator}`, meter])).values()];
  const stepCount = Math.min(...meters.map(stepsInBar));
  if (meters.some((meter) => stepsInBar(meter) !== stepCount)) degradation_flags.push('mixed_meter_grid_normalized');
  const bars = references.flatMap((reference) => reference.bars).sort((a, b) => a.energy - b.energy);
  if (!bars.length) throw new IntegrationError('invalid_input', 'arranger_reference_midi_empty');
  const splitLow = Math.floor(bars.length / 3);
  const splitHigh = Math.floor(2 * bars.length / 3);
  const uniform = bars.length < 6 || bars[splitLow]!.energy >= bars[splitHigh]!.energy * 0.88;
  if (uniform) degradation_flags.push('uniform_energy_tiers');
  const low = measurePattern(uniform ? bars : bars.slice(0, splitLow), stepCount, options.fill_missing_role_tiers ? bars : undefined);
  const mid = uniform ? low : measurePattern(bars.slice(splitLow, splitHigh), stepCount, options.fill_missing_role_tiers ? bars : undefined);
  const high = uniform ? low : measurePattern(bars.slice(splitHigh), stepCount, options.fill_missing_role_tiers ? bars : undefined);
  let glueTracks = references.flatMap(({ tracks }) => tracks.filter(({ role }) => role === 'strings').map(({ track }) => track));
  // Demucs often puts strings inside 'other'/harmony rather than a separate track.
  // Derive a usable pad/arp from that measured rhythm, while labeling the inference.
  const inferredGlue = !glueTracks.length && options.fill_missing_role_tiers;
  if (inferredGlue) {
    glueTracks = references.flatMap(({ tracks }) => tracks.filter(({ role }) => role === 'harmony').map(({ track }) => track));
    if (glueTracks.length) degradation_flags.push('glue_inferred_harmony');
  }
  if (!glueTracks.length) degradation_flags.push('glue_inferred_default');
  const glueNotes = glueTracks.flatMap((track) => track.notes);
  const glueBars = (inferredGlue ? bars.map((bar) => ({ ...bar, notes: { ...bar.notes, strings: bar.notes.harmony } })) : bars)
    .filter((bar) => bar.notes.strings.length).sort((a, b) => a.notes.strings.length - b.notes.strings.length);
  const typicalGlue = glueBars[Math.floor(glueBars.length / 2)];
  const glueChord = typicalGlue && inferChord(typicalGlue);
  const degrees = glueChord && uniqueSorted(typicalGlue.notes.strings.flatMap((note) => {
    const tone = pc(note.pitch - glueChord.root);
    const degree = glueChord.degrees.reduce((best, interval, i, tones) =>
      Math.min(pc(tone - interval), pc(interval - tone)) < Math.min(pc(tone - tones[best]!), pc(tones[best]! - tone)) ? i : best, 0);
    return [patternDegree(glueChord.degrees, degree)];
  }));
  let replies = 0;
  let leadReferences = 0;
  for (const { midi, tracks } of references) {
    const lead = tracks.filter(({ role }) => role === 'lead').flatMap(({ track }) => track.notes);
    if (!lead.length) continue;
    leadReferences += 1;
    const { gaps } = leadRests(lead, { start: 0, end: midi.total_beats });
    for (const { track, role } of tracks) {
      if (role === 'strings') replies += track.notes.filter((note) => note.length < 1.25 &&
        gaps.some((gap) => note.start >= gap.start && note.start + note.length <= gap.end)).length;
    }
  }
  const arches = glueTracks.flatMap((track) => {
    const values = track.cc.filter((event) => event.controller === 11 && (event.channel ?? track.channel) === track.channel)
      .sort((a, b) => a.beat - b.beat).map((event) => event.value);
    return values.length >= 3 ? [[values[0]!, values.reduce((peak, value) => Math.max(peak, value), 0), values.at(-1)!]] : [];
  });
  const expression: [number, number, number] | undefined = arches.length
    ? [0, 1, 2].map((i) => Math.round(mean(arches.map((arch) => arch[i]!)))) as [number, number, number] : undefined;
  const spec = validateArrangerPatternSpec({
    schema_version: 1, arranger_id: options.arranger_id ?? 'learned_arranger', name: options.name ?? 'Learned MIDI Arranger',
    description: 'Accompaniment and midground patterns inferred from reference MIDI.',
    source: 'learned_midi', builtin: false, tags: options.tags ?? ['learned'],
    supported_styles: options.supported_styles ?? ['*'], supported_forms: options.supported_forms ?? ['*'],
    supported_meters: meters, energy_tiers: { low_max: 0.4, mid_max: 0.68 },
    glue_pitch_range: pitchesIn(glueNotes, 57, 72, 48),
    accompaniment: { low, mid, high },
    glue: {
      bed_mode: !glueTracks.length || mean(glueNotes.map((note) => note.length)) >= 1.25 ? 'sustained_pad' : 'arp_shimmer',
      response_mode: replies ? 'lyrical_counter_fill' : leadReferences ? 'none' : 'lyrical_counter_fill',
      pickup_mode: 'none',
      ...(degrees?.length ? { chord_degrees: degrees, onset_steps: uniqueSorted(typicalGlue!.notes.strings.map((note) =>
        stepOf(note, typicalGlue!, stepCount))) } : {}),
      ...(expression ? { expression } : {}),
    },
  });
  const track_roles = references.flatMap(({ reference_index, tracks }) => tracks.map(({ track, role, source }) =>
    ({ reference_index, track_index: track.index, track_name: track.name, role, source, program: track.program })));
  const roles = new Set(track_roles.map((track) => track.role));
  const overall_confidence = rounded(Math.min(1, 0.3 * Math.min(1, bars.length / 8) +
    0.4 * (Number(roles.has('harmony')) + Number(roles.has('bass'))) / 2 +
    0.2 * track_roles.filter((track) => track.source !== 'heuristic').length / Math.max(1, track_roles.length) +
    0.1 * Number(!uniform)));
  const confidence_level = overall_confidence >= 0.8 ? 'high' : overall_confidence >= 0.58 ? 'medium' : 'heuristic_low_confidence';
  return { spec, overall_confidence, confidence_level, degradation_flags, track_roles, measured_bars: bars.length };
}

export function extractArrangerPatternFromMidi(input: Buffer | readonly Buffer[], options: LearningOptions = {}) {
  const buffers = Buffer.isBuffer(input) ? [input] : input;
  return extractArrangerPatternFromParsedMidis(buffers.map(buffer => parseMidiBuffer(buffer)), options);
}

/** Track identities, programs and roles come from the same transcription, never channel guesses. */
export function extractArrangerPatternFromTranscription(
  tracks: readonly import('./audio-transcriber.js').TranscribedTrackData[],
  options: LearningOptions & { bpm: number; meter: Meter; transcriptionTier: import('./audio-transcriber.js').TranscriptionTier;
    track_confidence_threshold?: number },
) {
  const threshold = options.track_confidence_threshold ?? 0.5;
  if (!Number.isFinite(threshold) || threshold < 0 || threshold > 1) throw new IntegrationError('invalid_input', 'invalid_track_confidence_threshold');
  const accepted = tracks.filter((track) => track.confidence >= threshold && track.notes.length);
  if (!accepted.length) throw new IntegrationError('precondition', 'reference_no_confident_tracks');
  const midi: ParsedMidi = { format: 1, bpm: options.bpm, ...options.meter, ticks_per_quarter: 480,
    total_beats: Math.max(...accepted.flatMap((track) => track.notes.map((note) => note.start + note.length))),
    tracks: accepted.map((track, index) => ({ index, name: track.name, channel: track.channel, program: track.program ?? null,
      is_drums: track.role === 'drums', role_hint: track.role === 'melody' ? 'lead' : track.role,
      notes: track.notes.map(({ confidence: _confidence, ...note }) => ({ ...note, channel: track.channel })), cc: [] })) };
  const learned = extractArrangerPatternFromParsedMidis([midi], { ...options, fill_missing_role_tiers: true });
  if (accepted.length < tracks.length) learned.degradation_flags.push('low_confidence_tracks_excluded');
  if (!['ai_stem_multitrack', 'ai_e2e_multitrack'].includes(options.transcriptionTier)) {
    learned.degradation_flags.push('arranger_not_measured_multitrack');
    learned.overall_confidence = Math.min(learned.overall_confidence, 0.35);
    learned.confidence_level = 'heuristic_low_confidence';
  }
  return { ...learned, accepted_tracks: accepted.length, excluded_tracks: tracks.length - accepted.length };
}
