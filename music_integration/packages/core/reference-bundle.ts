import { midiCalibrationSchema, validateMidiReference, type MidiCalibration, type MidiReferenceBundle } from './midi-reference.js';
import { buildReferenceFacts, referenceFactProfileSchema, type ReferenceFactProfile } from './reference-facts.js';
export { exportReferenceFactSkillDraft } from './reference-facts.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { beatBendSchema, beatCcSchema, rawSecondsSchema, sourceModeSchema, timeMappingVersion, transcriptionSourceSchema } from './amt-protocol.js';
import { IntegrationError } from './contracts.js';
import { audioLearningOverridesSchema, extractFormProfileFromAudioReading, extractStyleProfileFromAudioReading } from './audio-learner.js';
import { normalizedBeatMapper, type AudioReadingReport, type BeatGrid } from './audio-reader.js';
import type { AudioTranscriptionReport, TranscribedTrackData } from './audio-transcriber.js';
import { extractArrangerPatternFromTranscription } from './arranger-learner.js';
import { validateArrangerPatternSpec, type ArrangerPatternSpec } from './arranger-pattern-spec.js';
import { validateStyleProfile, type StyleProfile } from './style-engine.js';
import { validateFormProfile, type FormProfile } from './form-engine.js';
import { encodeMidiBuffer, parseMidiBuffer } from './midi-io.js';

// Asset IDs share the existing Style/Form namespace grammar. Legacy underscore IDs remain valid.
export const referenceIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,63}$/);
const rangeSchema = z.object({ start: z.number().finite().nonnegative(), end: z.number().finite().positive() }).strict()
  .refine(({ start, end }) => end > start);
export const referenceCalibrationSchema = z.object({
  revision: z.number().int().nonnegative(), overrides: audioLearningOverridesSchema,
}).strict();
export type ReferenceCalibration = z.infer<typeof referenceCalibrationSchema>;
const roleSchema = z.enum(['lead', 'harmony', 'bass', 'drums', 'strings']);
export const soundPaletteHintSchema = z.object({
  roles: z.array(z.object({ role: roleSchema, programs: z.array(z.number().int().min(0).max(127)),
    confidence: z.number().min(0).max(1), evidence: z.enum(['transcribed', 'heuristic']) }).strict()),
  preferred_formats: z.array(z.enum(['sf2', 'sfz', 'wavkit'])),
}).strict();
export type SoundPaletteHint = z.infer<typeof soundPaletteHintSchema>;
const finite = z.number().finite();
const confidence = finite.min(0).max(1);
const sectionSchema = z.object({ start_bar: finite.nonnegative(), end_bar: finite.positive(), start_seconds: finite.nonnegative(),
  end_seconds: finite.positive(), energy: finite, similarity_group: finite, role_confidence: confidence,
  boundary_confidence: confidence, role_hint: z.enum(['lower_energy', 'higher_energy', 'undetermined']),
  representative_chords: z.array(z.string()) }).passthrough();
const barSchema = z.object({ index: z.number().int().nonnegative(), start_seconds: finite.nonnegative(), end_seconds: finite.positive(),
  chord: z.string(), confidence, energy: finite, roman_numeral: z.string().optional() }).passthrough();
const trackSchema = z.object({ transcription_source: transcriptionSourceSchema.optional(), name: z.string(), stem_name: z.string().optional(), role: z.enum(['melody', 'lead', 'harmony', 'bass', 'drums', 'strings']),
  channel: z.number().int().min(0).max(15), program: z.number().int().min(0).max(127).optional(), confidence,
  pitch_bend: z.array(beatBendSchema).max(8192).optional(), cc: z.array(beatCcSchema).max(8192).optional(),
  notes: z.array(z.object({ start: finite.nonnegative(), length: finite.positive(), pitch: z.number().int().min(0).max(127),
    velocity: z.number().int().min(1).max(127), confidence: confidence.optional() }).strict()) }).strict();
const gridSchema = z.object({ source: z.literal('manual').optional(), originSeconds: finite, anacrusisBeats: finite, confidence,
  secondsPerBeatBefore: finite.positive(), secondsPerBeatAfter: finite.positive(),
  beats: z.array(z.object({ seconds: finite, quarter: finite, confidence, observed: z.boolean() }).strict()),
}).strict();
export const referenceSkeletonSchema = z.object({
  schema_version: z.literal(1), sections: z.array(sectionSchema), bars: z.array(barSchema), tracks: z.array(trackSchema),
  raw_seconds: rawSecondsSchema.optional(),
  harmonic_evidence: z.object({
    schema_version: z.literal(1), evidence_layer: z.literal('fact'),
    chords: z.array(z.object({ start_sec: finite.nonnegative(), end_sec: finite.positive(),
      chord: z.string(), quality: z.enum(['maj', 'min', 'dim', 'aug', 'sus2', 'sus4', '7', 'maj7', 'min7', 'm7b5', 'add9', 'none']), confidence }).strict()),
    mode_candidates: z.array(z.object({ tonic: z.string(), mode: z.string(), score: finite.min(-1).max(1),
      evidence_layer: z.literal('fact') }).strict()).max(108),
  }).strict().optional(),
  time_mapping: z.object({ mapping_version: z.literal(timeMappingVersion).optional(), mode: z.literal('fixed_bpm_normalized'), bpm: finite.positive(),
    meter: z.object({ numerator: z.number().int().positive(), denominator: z.number().int().positive() }).strict(),
    origin_seconds: finite.nonnegative(), beat_grid: gridSchema.optional(),
    bar_beats: z.array(z.object({ index: z.number().int().nonnegative(), start: finite, end: finite }).strict()),
  }).strict(),
}).strict();
export type ReferenceSkeleton = z.infer<typeof referenceSkeletonSchema>;
export const referenceManifestSchema = z.object({
  schema_version: z.literal(1), bundle_id: referenceIdSchema, source_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  reading_key: z.string(), analyzed_range_seconds: rangeSchema, calibration: referenceCalibrationSchema,
  analyzer_version: z.string(), amt: z.object({ provider: z.string(), provider_version: z.string(),
    weight_versions: z.record(z.string()), stem_cache_key: z.string().regex(/^[a-f0-9]{64}$/).optional(), source_mode: sourceModeSchema.optional(), transcription_tier: z.string() }).strict(),
  style_id: referenceIdSchema, form_id: referenceIdSchema, arranger_id: referenceIdSchema,
  sound_palette_hint: soundPaletteHintSchema,
  mix_balance_hint: z.object({
    stem_rms_db: z.record(z.number().finite().min(-120).max(12)),
    role_relative_db: z.record(roleSchema, z.number().finite().min(-120).max(120)),
  }).strict().optional(),
  validity: z.enum(['valid', 'invalidated']),
  invalidation: z.object({ reason: z.literal('calibration_changed'), calibration: referenceCalibrationSchema }).strict().optional(),
}).strict();
export type ReferenceBundle = AudioReferenceBundle | MidiReferenceBundle;
export function isAudioReference(bundle: ReferenceBundle): bundle is AudioReferenceBundle {
  return bundle.manifest.schema_version === 1;
}

export interface AudioReferenceBundle {
  manifest: z.infer<typeof referenceManifestSchema>;
  skeleton: ReferenceSkeleton;
  fact_profile?: ReferenceFactProfile;
  style: StyleProfile;
  form: FormProfile;
  arranger: ArrangerPatternSpec;
  confidence: number;
  warnings: string[];
}

function roleRelativeDb(stemRmsDb: Record<string, number>) {
  const roles: Record<string, string> = { vocals: 'lead', drums: 'drums', bass: 'bass',
    guitar: 'harmony', piano: 'harmony', other: 'harmony', strings: 'strings' };
  const vocalIsReference = (stemRmsDb.vocals ?? -Infinity) >= -45;
  const powers = new Map<string, number>();
  let loudestStemPower = 0;
  for (const [stem, db] of Object.entries(stemRmsDb)) {
    const role = roles[stem];
    if (!role || !Number.isFinite(db) || db <= -100 || (stem === 'vocals' && !vocalIsReference)) continue;
    const power = 10 ** (db / 10);
    powers.set(role, (powers.get(role) ?? 0) + power);
    loudestStemPower = Math.max(loudestStemPower, power);
  }
  const referencePower = vocalIsReference ? powers.get('lead') : loudestStemPower;
  return referencePower ? Object.fromEntries([...powers].map(([role, power]) => [role, 10 * Math.log10(power / referencePower)])) : {};
}

export function validateReferenceBundle(raw: unknown): ReferenceBundle {
  if ((raw as Partial<ReferenceBundle> | null)?.manifest?.schema_version === 2) return validateMidiReference(raw);
  return validateAudioReference(raw);
}

function validateAudioReference(raw: unknown): AudioReferenceBundle {
  const value = z.object({ manifest: referenceManifestSchema, skeleton: referenceSkeletonSchema,
    fact_profile: referenceFactProfileSchema.optional(), style: z.unknown(), form: z.unknown(), arranger: z.unknown(), confidence, warnings: z.array(z.string()) }).strict().safeParse(raw);
  if (!value.success) throw new IntegrationError('invalid_input', 'invalid_reference_bundle');
  const { manifest, skeleton } = value.data;
  const style = validateStyleProfile(value.data.style);
  const form = validateFormProfile(value.data.form as FormProfile);
  const arranger = validateArrangerPatternSpec(value.data.arranger);
  if (manifest.style_id !== style.style_id || manifest.form_id !== form.form_id || manifest.arranger_id !== arranger.arranger_id ||
    !arranger.supported_styles.includes(style.style_id) || !arranger.supported_forms.includes(form.form_id) ||
    skeleton.raw_seconds?.mapping_version !== skeleton.time_mapping.mapping_version ||
    skeleton.time_mapping.origin_seconds !== manifest.analyzed_range_seconds.start ||
    (manifest.validity === 'invalidated') !== !!manifest.invalidation) {
    throw new IntegrationError('invalid_input', 'reference_bundle_binding_mismatch');
  }
  const mixHint = manifest.mix_balance_hint;
  if (mixHint && (mixHint.stem_rms_db.vocals ?? -Infinity) < -45) {
    mixHint.role_relative_db = roleRelativeDb(mixHint.stem_rms_db);
  }
  return { ...value.data, style, form, arranger };
}

export function extractReferenceBundle(reading: AudioReadingReport, evidence: {
  tracks: TranscribedTrackData[]; report: AudioTranscriptionReport;
}, options: { originalBars?: NonNullable<AudioReadingReport['musical']['bars']>; beatGrid?: BeatGrid;
  calibration?: ReferenceCalibration; name?: string; track_confidence_threshold?: number } = {}): AudioReferenceBundle {
  const calibration = referenceCalibrationSchema.parse(options.calibration ?? { revision: 0, overrides: {} });
  const report = evidence.report;
  if (report.sha256 !== reading.sha256 || report.reading_key !== reading.reading_key || report.truncated ||
      report.analyzed_range_seconds.start !== reading.analyzed_range_seconds.start || report.analyzed_range_seconds.end !== reading.analyzed_range_seconds.end) {
    throw new IntegrationError('invalid_input', 'reference_evidence_identity_or_range_mismatch');
  }
  if (!options.originalBars && reading.musical.bars_omitted_count) throw new IntegrationError('precondition', 'reference_requires_complete_bars');
  const identity = createHash('sha256').update(JSON.stringify([reading.reading_key, calibration, report.provider, report.provider_version,
    report.weight_versions ?? {}, evidence.tracks, options.track_confidence_threshold ?? 0.5]));
  if (report.stem_rms_db) identity.update(JSON.stringify(report.stem_rms_db));
  if (report.source_mode || report.raw_seconds) {
    identity.update(JSON.stringify([report.source_mode, report.raw_seconds?.mapping_version, report.raw_seconds, 1]));
  }
  if (report.harmonic_evidence) identity.update(JSON.stringify(report.harmonic_evidence));
  const duration = reading.analyzed_range_seconds.end - reading.analyzed_range_seconds.start;
  const facts = buildReferenceFacts(report.raw_seconds, duration, options.beatGrid, report.stem_signals, report.transcription_tier === 'draft_chord_and_melody');
  identity.update(JSON.stringify([facts.schema_version, facts]));
  const suffix = identity.digest('hex').slice(0, 20);
  const ids = { bundle_id: `audio.reference_${suffix}`, style_id: `audio.style_${suffix}`, form_id: `audio.form_${suffix}`, arranger_id: `audio.arranger_${suffix}` };
  const midi = parseMidiBuffer(encodeMidiBuffer({ bpm: report.bpm, ...report.meter, tracks: evidence.tracks.map((track) => ({ ...track, notes: track.notes.map((note) => ({ ...note })) })) }));
  const sourceBars = options.originalBars ?? reading.musical.bars ?? [];
  const origin = reading.analyzed_range_seconds.start;
  const harmonic = report.harmonic_evidence;
  const solo = report.source_mode === 'solo_monophonic' || report.source_mode === 'solo_piano';
  const bars = harmonic || solo ? sourceBars.map(({ roman_numeral, ...bar }) => {
    const best = harmonic?.chords.filter((chord) => chord.chord !== 'N' &&
      origin + chord.start_sec < bar.end_seconds && origin + chord.end_sec > bar.start_seconds)
      .reduce<typeof harmonic.chords[number] | undefined>((winner, chord) =>
        !winner || chord.confidence > winner.confidence ? chord : winner, undefined);
    return { ...bar, chord: best?.chord ?? 'N', confidence: best?.confidence ?? 0 };
  }) : sourceBars;
  const sections = harmonic || solo ? reading.musical.sections.map((section) => ({
    ...section, representative_chords: [...new Set((harmonic?.chords ?? [])
      .filter((chord) => chord.chord !== 'N' && origin + chord.start_sec < section.end_seconds &&
        origin + chord.end_sec > section.start_seconds).map((chord) => chord.chord))].slice(0, 8),
  })) : reading.musical.sections;
  const meter = report.meter.numerator === 2 && report.meter.denominator === 4 &&
      (reading.musical.meter.status === 'unknown' || reading.musical.meter.source === 'inferred')
    ? { status: 'estimated' as const, source: 'inferred' as const, numerator: 2, denominator: 4,
      confidence: options.beatGrid?.confidence ?? 0 }
    : reading.musical.meter;
  const style = extractStyleProfileFromAudioReading({ ...reading, musical: { ...reading.musical, bars, sections, meter } }, {
    evidenceOnlyHarmony: true, style_id: ids.style_id, name: options.name, overrides: calibration.overrides,
    transcribedMidi: midi, transcriptionTracks: report.tracks, transcriptionTier: report.transcription_tier });
  const form = extractFormProfileFromAudioReading(reading, { form_id: ids.form_id, name: options.name, overrides: calibration.overrides,
    transcriptionTracks: evidence.tracks, bpm: report.bpm });
  const arranger = extractArrangerPatternFromTranscription(evidence.tracks, { arranger_id: ids.arranger_id,
    supported_styles: [ids.style_id], supported_forms: [ids.form_id], bpm: report.bpm, meter: report.meter,
    transcriptionTier: report.transcription_tier, track_confidence_threshold: options.track_confidence_threshold });
  if (bars.length !== (reading.musical.bars?.length ?? 0) + (reading.musical.bars_omitted_count ?? 0)) {
    throw new IntegrationError('precondition', 'reference_requires_complete_bars');
  }
  const map = normalizedBeatMapper(report.bpm, options.beatGrid);
  const threshold = options.track_confidence_threshold ?? 0.5;
  const roles = new Map<string, SoundPaletteHint['roles'][number]>();
  for (const track of evidence.tracks) {
    if (track.confidence < threshold || !track.notes.length) continue;
    const role = track.role === 'melody' ? 'lead' : track.role;
    const entry = roles.get(role) ?? { role, programs: [], confidence: track.confidence, evidence: report.transcription_tier === 'draft_chord_and_melody' ? 'heuristic' as const : 'transcribed' as const };
    if (track.program !== undefined && !entry.programs.includes(track.program)) entry.programs.push(track.program);
    entry.confidence = Math.min(entry.confidence, track.confidence);
    roles.set(role, entry);
  }
  const mixHint = report.stem_rms_db ? { stem_rms_db: report.stem_rms_db,
    role_relative_db: roleRelativeDb(report.stem_rms_db) } : undefined;
  return validateAudioReference({
    manifest: { schema_version: 1, ...ids, source_sha256: reading.sha256, reading_key: reading.reading_key,
      analyzed_range_seconds: reading.analyzed_range_seconds, calibration, analyzer_version: reading.analyzer_version,
      amt: { provider: report.provider, provider_version: report.provider_version, weight_versions: report.loaded_weights ?? report.weight_versions ?? {}, ...(report.stem_cache_key ? { stem_cache_key: report.stem_cache_key } : {}), ...(report.source_mode ? { source_mode: report.source_mode } : {}), transcription_tier: report.transcription_tier },
      sound_palette_hint: { roles: [...roles.values()], preferred_formats: ['sf2', 'sfz', 'wavkit'] },
      ...(mixHint ? { mix_balance_hint: mixHint } : {}), validity: 'valid' },
    skeleton: { schema_version: 1, sections: structuredClone(sections), bars: structuredClone(bars), tracks: structuredClone(evidence.tracks),
      ...(report.raw_seconds ? { raw_seconds: report.raw_seconds } : {}),
      ...(harmonic ? { harmonic_evidence: harmonic } : {}),
      time_mapping: { ...(report.raw_seconds ? { mapping_version: report.raw_seconds.mapping_version } : {}), mode: 'fixed_bpm_normalized', bpm: report.bpm, meter: report.meter,
        origin_seconds: reading.analyzed_range_seconds.start, ...(options.beatGrid ? { beat_grid: options.beatGrid } : {}),
        bar_beats: bars.map((bar) => ({ index: bar.index, start: map(bar.start_seconds - reading.analyzed_range_seconds.start), end: map(bar.end_seconds - reading.analyzed_range_seconds.start) })) } },
    fact_profile: facts,
    style: style.profile, form: form.profile, arranger: arranger.spec,
    confidence: Math.min(style.confidence, form.confidence, arranger.overall_confidence),
    warnings: [...new Set([...style.warnings, ...form.warnings, ...arranger.degradation_flags, ...report.limitations])],
  });
}

interface Store {
  schema_version: 1;
  bundles: unknown[];
  calibrations: Record<string, unknown>;
  midi_calibrations?: Record<string, unknown>;
}
const queues = new Map<string, Promise<void>>();
const scopeKey = (sha: string, range: { start: number; end: number }) => `${sha}:${range.start}:${range.end}`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const storedBundleId = (raw: unknown) => (raw as Partial<ReferenceBundle> | null)?.manifest?.bundle_id;

// Validate calibration entries only in their own source scope. Keep unrelated bytes on writes.
function audioCalibration(store: Store, key: string) {
  return referenceCalibrationSchema.optional().parse(store.calibrations[key]);
}

function currentMidiCalibration(store: Store, sha: string) {
  return midiCalibrationSchema.optional().parse(store.midi_calibrations?.[sha]);
}

function checkMidiRevision(current: MidiCalibration, next: MidiCalibration) {
  if (next.revision !== current.revision + 1 && digest(current) !== digest(next))
    throw new IntegrationError('conflict', 'reference_calibration_changed');
}

function readStoredBundle(raw: unknown, store: Store) {
  const bundle = validateReferenceBundle(raw);
  if (!isAudioReference(bundle)) {
    const { manifest } = bundle;
    const current = currentMidiCalibration(store, manifest.source_sha256);
    if (current && digest(current) !== digest(manifest.calibration)) {
      manifest.validity = 'invalidated';
      manifest.invalidation = { reason: 'calibration_changed', calibration: current };
    }
    return bundle;
  }
  const { manifest } = bundle;
  const current = audioCalibration(store, scopeKey(manifest.source_sha256, manifest.analyzed_range_seconds));
  if (manifest.validity === 'valid' && current && digest(current) !== digest(manifest.calibration)) {
    manifest.validity = 'invalidated';
    manifest.invalidation = { reason: 'calibration_changed', calibration: current };
  }
  return bundle;
}

/** One rename publishes all four bound assets. No partially visible Style/Form/Arranger files. */
export class ReferenceBundleLibrary {
  private readonly file: string;
  private readonly previews = new Map<string, ReferenceBundle>();
  constructor(root: string) { this.file = path.join(path.resolve(root), 'references', 'library.json'); }
  private async read(): Promise<Store> {
    let raw: string;
    try { raw = await fs.readFile(this.file, 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema_version: 1, bundles: [], calibrations: {} }; throw error; }
    const data = JSON.parse(raw);
    if (data.schema_version !== 1 || !Array.isArray(data.bundles)) throw new IntegrationError('execution_failed', 'invalid_reference_library');
    return { schema_version: 1, bundles: data.bundles,
      calibrations: z.record(z.unknown()).parse(data.calibrations),
      midi_calibrations: z.record(z.unknown()).optional().parse(data.midi_calibrations) };
  }
  private async transaction<T>(apply: (store: Store) => T, signal?: AbortSignal): Promise<T> {
    const run = (queues.get(this.file) ?? Promise.resolve()).then(async () => {
      const store = await this.read();
      const result = apply(store);
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'reference_save_cancelled');
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${randomUUID()}.tmp`;
      try {
        const file = await fs.open(tmp, 'wx', 0o600);
        try { await file.writeFile(JSON.stringify(store) + '\n'); await file.sync(); } finally { await file.close(); }
        if (signal?.aborted) throw new IntegrationError('execution_failed', 'reference_save_cancelled');
        await fs.rename(tmp, this.file);
      } finally { await fs.rm(tmp, { force: true }); }
      return result;
    });
    const settled = run.then(() => {}, () => {});
    queues.set(this.file, settled);
    try { return await run; } finally { if (queues.get(this.file) === settled) queues.delete(this.file); }
  }
  async calibration(sha: string, range: { start: number; end: number }) {
    return audioCalibration(await this.read(), scopeKey(sha, range)) ?? { revision: 0, overrides: {} };
  }
  async midiCalibration(sha: string): Promise<MidiCalibration> {
    return currentMidiCalibration(await this.read(), sha) ?? { revision: 0, overrides: {} };
  }
  preview(input: ReferenceBundle) {
    const bundle = validateReferenceBundle(input);
    const preview_id = digest(bundle);
    // Bounded, process-local previews; restart requires a fresh extraction.
    if (this.previews.size >= 16) this.previews.delete(this.previews.keys().next().value!);
    this.previews.set(preview_id, structuredClone(bundle));
    return { report_kind: 'reference_bundle_preview', schema_version: 1, saved: false, preview_id, bundle, human_audition_required: true };
  }
  async getPreview(id: string) {
    const bundle = this.previews.get(id);
    if (!bundle) throw new IntegrationError('precondition', 'reference_preview_required');
    if (!isAudioReference(bundle)) {
      const current = await this.midiCalibration(bundle.manifest.source_sha256);
      checkMidiRevision(current, bundle.manifest.calibration);
      return structuredClone(bundle);
    }
    const current = await this.calibration(bundle.manifest.source_sha256, bundle.manifest.analyzed_range_seconds);
    if (digest(current) !== digest(bundle.manifest.calibration)) throw new IntegrationError('conflict', 'reference_calibration_changed');
    return structuredClone(bundle);
  }
  async savePreview(previewId: string, options: { overwrite?: boolean; allow_low_confidence_save?: boolean; min_confidence?: number; signal?: AbortSignal } = {}) {
    const bundle = this.previews.get(previewId);
    if (!bundle) throw new IntegrationError('precondition', 'reference_preview_required');
    if (isAudioReference(bundle) && bundle.confidence < (options.min_confidence ?? 0.5) && !options.allow_low_confidence_save) {
      throw new IntegrationError('precondition', 'low_confidence_reference_requires_review');
    }
    const saved = await this.transaction((store) => {
      const sha = bundle.manifest.source_sha256;
      if (isAudioReference(bundle)) {
        const key = scopeKey(sha, bundle.manifest.analyzed_range_seconds);
        const current = audioCalibration(store, key);
        if (current && digest(current) !== digest(bundle.manifest.calibration)) throw new IntegrationError('conflict', 'reference_calibration_changed');
        store.calibrations[key] = bundle.manifest.calibration;
      } else {
        const current = currentMidiCalibration(store, sha) ?? { revision: 0, overrides: {} };
        const next = bundle.manifest.calibration;
        checkMidiRevision(current, next);
        (store.midi_calibrations ??= {})[sha] = next;
      }
      const index = store.bundles.findIndex((item) => storedBundleId(item) === bundle.manifest.bundle_id);
      if (index >= 0 && !options.overwrite) throw new IntegrationError('conflict', 'reference_bundle_exists');
      if (index >= 0) store.bundles[index] = structuredClone(bundle); else store.bundles.push(structuredClone(bundle));
      return structuredClone(bundle);
    }, options.signal);
    return { report_kind: 'reference_bundle_saved', schema_version: 1, saved: true, bundle: saved };
  }
  async list() {
    const store = await this.read();
    // Leave unreadable records in the library so valid neighboring assets remain recoverable.
    return store.bundles.flatMap(raw => {
      try { return [readStoredBundle(raw, store)]; } catch { return []; }
    });
  }
  async get(id: string) {
    const store = await this.read();
    const bundle = store.bundles.find((item) => storedBundleId(item) === id);
    if (!bundle) throw new IntegrationError('invalid_input', 'reference_bundle_not_found');
    return readStoredBundle(bundle, store);
  }
  async invalidate(sha: string, range: { start: number; end: number }, overrides: ReferenceCalibration['overrides']) {
    const parsed = audioLearningOverridesSchema.parse(overrides);
    rangeSchema.parse(range);
    const downbeat = parsed.downbeat_seconds;
    if (downbeat !== undefined && (downbeat < range.start || downbeat >= range.end ||
      parsed.bpm === undefined || parsed.meter === undefined)) {
      throw new IntegrationError('invalid_input', 'reference_downbeat_requires_range_bpm_and_meter');
    }
    if (!/^[a-f0-9]{64}$/.test(sha)) throw new IntegrationError('invalid_input', 'invalid_reference_source_hash');
    return this.transaction((store) => {
      const key = scopeKey(sha, range);
      const previous = audioCalibration(store, key) ?? { revision: 0, overrides: {} };
      const calibration = { revision: previous.revision + 1, overrides: parsed };
      store.calibrations[key] = calibration;
      for (const [id, preview] of this.previews) {
        if (isAudioReference(preview) && scopeKey(preview.manifest.source_sha256, preview.manifest.analyzed_range_seconds) === key) this.previews.delete(id);
      }
      const invalidated: string[] = [];
      store.bundles = store.bundles.map(raw => {
        let bundle: ReferenceBundle;
        try { bundle = validateReferenceBundle(raw); } catch { return raw; }
        if (!isAudioReference(bundle) || scopeKey(bundle.manifest.source_sha256, bundle.manifest.analyzed_range_seconds) !== key) return raw;
        bundle.manifest.validity = 'invalidated';
        bundle.manifest.invalidation = { reason: 'calibration_changed', calibration };
        invalidated.push(bundle.manifest.bundle_id);
        return bundle;
      });
      return { report_kind: 'reference_bundle_invalidation', calibration, invalidated };
    });
  }
}

export async function audioReferenceAssets(root: string) {
  return (await new ReferenceBundleLibrary(root).list()).filter(isAudioReference).filter((bundle) => bundle.manifest.validity === 'valid');
}

/** Bound assets, including invalidated ones, must only change through the bundle transaction. */
export async function assertReferenceAssetWritable(root: string, kind: 'style' | 'form' | 'arranger', id: string) {
  const key = `${kind}_id` as 'style_id' | 'form_id' | 'arranger_id';
  if ((await new ReferenceBundleLibrary(root).list()).filter(isAudioReference).some((bundle) => bundle.manifest[key] === id)) {
    throw new IntegrationError('conflict', 'reference_bundle_asset_protected');
  }
}
