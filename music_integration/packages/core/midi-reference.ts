import { createHash } from 'node:crypto';
import { z } from 'zod';
import { IntegrationError } from './contracts.js';
import { calibrateSmf, type ParsedSmf } from './midi-io.js';

const number = z.number().finite().nonnegative();
const index = number.int();
const data = index.max(127);
const channel = index.max(15);
const ratio = number.max(1);
const bank = z.object({ msb: data, lsb: data });
const event = { tick: number, order: index };
const cc = z.object({ ...event, beat: number, channel, controller: data, value: data });
const position = z.object({ tick: number, beat: number, seconds: number });
const meter = z.object({ numerator: index.positive(), denominator: index.positive() });
const chord = z.string().regex(/^(?:N|[A-G][b#]?(?:m|dim|aug|sus[24]|maj7|m7|7|add9)?)$/);
export const midiOverridesSchema = z.object({
  bpm: number.min(1).max(1000).optional(),
  meter: z.enum(['2/4', '3/4', '4/4', '5/4', '6/8', '7/8', '12/8']).optional(),
  trim_leading_silence: z.enum(['none', 'first_note', 'bar']).optional(),
  chords: z.record(z.string().regex(/^[1-9]\d{0,4}$/), chord).optional(),
}).strict();
export const midiCalibrationSchema = z.object({ revision: index, overrides: midiOverridesSchema }).strict();
export type MidiCalibration = z.infer<typeof midiCalibrationSchema>;

const smf: z.ZodType<ParsedSmf> = z.object({
  format: z.union([z.literal(0), z.literal(1)]), physical_track_count: index.positive(),
  ticks_per_quarter: index.min(1).max(32767), bpm: number.positive(), ...meter.shape, total_beats: number,
  tempo_map: z.array(position.extend({ bpm: number.positive(), microseconds_per_quarter: number.positive() })).min(1),
  meter_map: z.array(position.extend({ ...meter.shape, clocks_per_click: index, notated_32nds_per_quarter: index })).min(1),
  first_note: position, last_note_end: position, trim_offset: position, end_of_track: position,
  meta_text: z.array(z.object({ ...event, physical_track: index, type: index, text: z.string() })),
  bars: z.array(z.object({ number: index.positive(), start: position, end: position, ...meter.shape })).min(1),
  grid_alignment: z.object({ subdivision: z.literal(4), tolerance_ticks: z.literal(10), note_count: index.positive(),
    strict_count: index, within_tolerance_count: index, strict_ratio: ratio, within_tolerance_ratio: ratio }),
  tracks: z.array(z.object({
    index, logical_track: index, physical_track: index, channel, name: z.string(), program: data.nullable(),
    initial_bank: bank, is_drums: z.boolean(), note_count: index, cc_count: index, pitch_bend_count: index,
    pitch_range: z.object({ min: data, max: data }).nullable(), bank_changes: z.array(cc), cc: z.array(cc),
    program_changes: z.array(z.object({ ...event, beat: number, program: data, bank })),
    notes: z.array(z.object({ ...event, end_tick: number, end_order: index.nullable(), channel,
      start: number, length: number, pitch: data, velocity: data.positive() })),
    pitch_bend: z.array(z.object({ ...event, beat: number, channel, value: z.number().int().min(-8192).max(8191) })).optional(),
  }).strict()).min(1),
}).strict();

const midiBundleSchema = z.object({
  manifest: z.object({
    schema_version: z.literal(2), source_type: z.literal('midi'), name: z.string().min(1).max(160),
    bundle_id: z.string().regex(/^midi\.reference_[a-f0-9]{20}$/), source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
    calibration: midiCalibrationSchema, validity: z.enum(['valid', 'invalidated']),
    invalidation: z.object({ reason: z.literal('calibration_changed'), calibration: midiCalibrationSchema }).optional(),
  }).strict(),
  skeleton: smf,
  fact_profile: z.object({
    schema_version: z.literal(2), evidence_layer: z.literal('fact'), event_source: z.literal('midi'),
    bpm: number.positive(), meter, trim_beats: number, duration_seconds: number,
    harmony: z.array(z.object({
      bar: index.positive(), start_beat: number, end_beat: number, pitch_class_beats: z.array(number).length(12),
      bass: data.nullable(), candidate: chord, confidence: ratio, override: chord.optional(),
    }).strict()).min(1),
  }).strict(),
}).strict();
export type MidiReferenceBundle = z.infer<typeof midiBundleSchema>;

export function validateMidiReference(raw: unknown): MidiReferenceBundle {
  const result = midiBundleSchema.safeParse(raw);
  if (!result.success) throw new IntegrationError('invalid_input', 'invalid_midi_reference_bundle');
  const { manifest, skeleton, fact_profile } = result.data;
  const effective = calibrateSmf(skeleton, manifest.calibration.overrides);
  if (effective.bars.length !== fact_profile.harmony.length || effective.bpm !== fact_profile.bpm ||
      effective.numerator !== fact_profile.meter.numerator || effective.denominator !== fact_profile.meter.denominator ||
      effective.trim_offset.beat !== fact_profile.trim_beats ||
      (manifest.validity === 'invalidated') !== !!manifest.invalidation ||
      skeleton.meter_map[0].tick || skeleton.tempo_map[0].tick ||
      skeleton.tracks.some((t, i) => t.index !== i || t.logical_track !== i || t.note_count !== t.notes.length ||
        t.cc_count !== t.cc.length || t.pitch_bend_count !== (t.pitch_bend?.length ?? 0)) ||
      fact_profile.harmony.some((b, i) => b.bar !== i + 1 || b.end_beat <= b.start_beat ||
        b.start_beat !== effective.bars[i].start.beat || b.end_beat !== effective.bars[i].end.beat ||
        b.override !== manifest.calibration.overrides.chords?.[b.bar]))
    throw new IntegrationError('invalid_input', 'midi_reference_binding_mismatch');
  return result.data;
}

const roots = ['C', 'Db', 'D', 'Eb', 'E', 'F', 'Gb', 'G', 'Ab', 'A', 'Bb', 'B'];
function estimateChord(weights: number[]) {
  const total = weights.reduce((a, b) => a + b, 0);
  let candidate = 'N', confidence = 0;
  if (total) for (let root = 0; root < 12; root++) {
    for (const third of [3, 4]) {
      const tones = [root, (root + third) % 12, (root + 7) % 12].map(i => weights[i]);
      if (tones.some(t => !t)) continue;
      const coverage = (tones[0] + tones[1] + tones[2]) / total;
      const score = coverage * 0.75 + 0.75 * Math.min(...tones) / total;
      if (coverage >= 0.5 && score > confidence) {
        candidate = roots[root] + (third === 3 ? 'm' : '');
        confidence = Math.min(1, score);
      }
    }
  }
  return { candidate, confidence };
}

function harmony(midi: ParsedSmf, overrides: MidiCalibration['overrides']) {
  if (Object.keys(overrides.chords ?? {}).some(n => Number(n) > midi.bars.length))
    throw new IntegrationError('invalid_input', 'midi_chord_outside_piece');
  // Integrate the number of sounding keys between boundaries, including ties across bars.
  const events = midi.tracks.filter(t => !t.is_drums).flatMap(t => t.notes.flatMap(n => [
    { tick: n.tick, pitch: n.pitch, delta: 1 }, { tick: n.end_tick, pitch: n.pitch, delta: -1 },
  ])).sort((a, b) => a.tick - b.tick);
  const active = new Int32Array(128);
  const counts = new Int32Array(12);
  let cursor = 0, tick = 0, lowest = 128;
  return midi.bars.map(bar => {
    const pitch_class_beats = Array<number>(12).fill(0);
    let bass = 128;
    const advance = (end: number) => {
      if (end <= tick) return;
      const beats = (end - tick) / midi.ticks_per_quarter;
      for (let i = 0; i < 12; i++) pitch_class_beats[i] += counts[i] * beats;
      bass = Math.min(bass, lowest);
      tick = end;
    };
    while (cursor < events.length && events[cursor].tick < bar.end.tick) {
      const e = events[cursor++];
      advance(e.tick);
      counts[e.pitch % 12] += e.delta;
      active[e.pitch] += e.delta;
      lowest = Math.min(lowest, e.pitch);
      while (lowest < 128 && !active[lowest]) lowest++;
    }
    advance(bar.end.tick);
    const override = overrides.chords?.[bar.number];
    return { bar: bar.number, start_beat: bar.start.beat, end_beat: bar.end.beat, pitch_class_beats,
      bass: bass === 128 ? null : bass, ...estimateChord(pitch_class_beats), ...(override ? { override } : {}) };
  });
}

export function extractMidiReference(skeleton: ParsedSmf, source_sha256: string, name: string,
  calibration: MidiCalibration): MidiReferenceBundle {
  if (!skeleton.first_note) throw new IntegrationError('invalid_input', 'midi_reference_no_notes');
  const midi = calibrateSmf(skeleton, calibration.overrides);
  const id = createHash('sha256').update(JSON.stringify([source_sha256, calibration])).digest('hex').slice(0, 20);
  return {
    manifest: { schema_version: 2, source_type: 'midi', bundle_id: 'midi.reference_' + id, source_sha256,
      name, calibration, validity: 'valid' },
    skeleton, fact_profile: { schema_version: 2, evidence_layer: 'fact', event_source: 'midi',
      bpm: midi.bpm, meter: { numerator: midi.numerator, denominator: midi.denominator },
      trim_beats: midi.trim_offset.beat, duration_seconds: midi.end_of_track.seconds,
      harmony: harmony(midi, calibration.overrides) },
  };
}

export function midiSkillDraft(bundle: MidiReferenceBundle) {
  if (bundle.manifest.validity !== 'valid') throw new IntegrationError('precondition', 'reference_bundle_invalidated');
  const { manifest, skeleton: smf, fact_profile: facts } = bundle;
  const metadata = {
    id: 'midi-reference-' + manifest.source_sha256.slice(0, 20), name: 'MIDI reference facts',
    description: 'Measured MIDI events and bar harmony with calibrated beat positions.',
    category: 'custom' as const, allow_implicit_invocation: false,
  };
  const lines = [
    '# MIDI reference facts', '',
    `PPQ ${smf.ticks_per_quarter}, ${smf.tracks.length} logical tracks, ${smf.grid_alignment.note_count} notes, calibration v${manifest.calibration.revision}.`,
    `Initial ${facts.bpm} BPM, ${facts.meter.numerator}/${facts.meter.denominator}, leading ${smf.first_note!.beat.toFixed(3)} beats, trimmed ${facts.trim_beats.toFixed(3)}.`,
    `Source 16th grid ±10 ticks ${(100 * smf.grid_alignment.within_tolerance_ratio).toFixed(2)}%. ${facts.harmony.length} bars.`,
    'Bar | C through B chromatic duration shares (12 hex bytes, FF=100%) | lowest MIDI key | triad (* manual) | candidate confidence %. N unknown.',
  ];
  for (const b of facts.harmony) {
    if (b.bar % 16 === 1) lines.push('', `## ${b.bar}-${Math.min(b.bar + 15, facts.harmony.length)}`);
    const total = b.pitch_class_beats.reduce((a, v) => a + v, 0);
    const hex = b.pitch_class_beats.map(v => Math.round(255 * v / (total || 1)).toString(16).padStart(2, '0')).join('');
    lines.push([b.bar, hex, b.bass ?? 'N', b.override ? b.override + '*' : b.candidate,
      b.candidate === 'N' ? 'N' : Math.round(b.confidence * 100)].join('|'));
  }
  const body = lines.join('\n') + '\n';
  const markdown = ['---', ...Object.entries(metadata).map(([k,v]) => k + ': ' + JSON.stringify(v)), '---', body].join('\n');
  if (Buffer.byteLength(markdown) > 8192) throw new IntegrationError('precondition', 'reference_fact_draft_size_limit');
  return { ...metadata, body, markdown, bodySha256: createHash('sha256').update(body).digest('hex') };
}
