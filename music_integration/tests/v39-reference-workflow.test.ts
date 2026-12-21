import { encodeMidiBuffer, parseMidiBuffer } from '../packages/core/midi-io.js';
import type { MidiReferenceBundle } from '../packages/core/midi-reference.js';

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isAudioReference, ReferenceBundleLibrary, exportReferenceFactSkillDraft, extractReferenceBundle, validateReferenceBundle } from '../packages/core/reference-bundle.js';
import { rankAudioModes } from '../packages/core/audio-reader.js';
import { suggestReferencePacks } from '../packages/core/reference-palette.js';
import { extractArrangerPatternFromTranscription } from '../packages/core/arranger-learner.js';
import { validateArrangerPatternSpec } from '../packages/core/arranger-pattern-spec.js';
import { StyleLibrary } from '../packages/core/style-engine.js';
import { FormLibrary } from '../packages/core/form-engine.js';
import { ArrangerLibrary } from '../packages/core/arranger-library.js';
import type { AudioReadingReport } from '../packages/core/audio-reader.js';
import type { AudioTranscriptionReport, TranscribedTrackData } from '../packages/core/audio-transcriber.js';
import { MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

import { IntegrationError } from '../packages/core/contracts.js';

const sha = 'a'.repeat(64);
function fixture() {
  const bars = Array.from({ length: 300 }, (_, i) => ({ index: i, start_seconds: i * 2, end_seconds: i * 2 + 2,
    chord: i % 2 ? 'F' : 'C', confidence: 0.9, energy: 0.6, roman_numeral: i % 2 ? 'IV' : 'I' }));
  const sections = Array.from({ length: 12 }, (_, i) => ({ start_bar: i * 25, end_bar: i * 25 + 25, start_seconds: i * 50, end_seconds: i * 50 + 50,
    energy: i % 2 ? 0.8 : 0.3, similarity_group: i % 2, role_confidence: 0.9, boundary_confidence: 0.9,
    role_hint: i % 2 ? 'higher_energy' : 'lower_energy', representative_chords: ['C', 'F'] }));
  const reading = { report_kind: 'audio_reading', schema_version: 1, analyzer_version: 'test-v38', sha256: sha, audio_id: sha.slice(0, 16),
    reading_key: sha + ':0:600:::test', source_ref: 'audio_0:reference.wav', source_format: 'wav', analyzed_range_seconds: { start: 0, end: 600 }, truncated: false,
    facts: { band_energy_ratios: [0.2, 0.3, 0.2, 0.2, 0.1], non_silent: true, percussive_energy_ratio: 0.6, spectral_centroid_hz: 1000, dynamic_range_db: 12 },
    musical: { tempo: { status: 'estimated', bpm: 120, confidence: 0.9 }, meter: { status: 'estimated', numerator: 4, denominator: 4, confidence: 0.9 },
      key: { status: 'estimated', tonic: 'C', mode: 'major', confidence: 0.9 },
      groove: { status: 'estimated', percussive_strength: 0.6, confidence: 0.9, onset_density_per_beat: 2, syncopation: 0.1, swing_offset: 0 },
      sections, bars: bars.slice(0, 256), bars_omitted_count: 44, low_confidence_warnings: [] } } as unknown as AudioReadingReport;
  const tracks: TranscribedTrackData[] = [
    { name: 'Original Vocal', stem_name: 'vocals', role: 'lead', channel: 0, program: 73, confidence: 0.9,
      notes: [{ start: 0.12345678, length: 2.98765432, pitch: 72, velocity: 88, confidence: 0.91 }] },
    { name: 'Bass', stem_name: 'bass', role: 'bass', channel: 1, program: 33, confidence: 0.95,
      notes: Array.from({ length: 300 }, (_, i) => ({ start: i * 4, length: 2, pitch: 36, velocity: 80 })) },
    { name: 'Piano', stem_name: 'piano', role: 'harmony', channel: 2, program: 0, confidence: 0.95,
      notes: Array.from({ length: 300 }, (_, i) => ({ start: i * 4, length: 2, pitch: 60, velocity: 70 })) },
    { name: 'Dubious Guitar', stem_name: 'guitar', role: 'harmony', channel: 3, program: 24, confidence: 0.1,
      notes: [{ start: 0, length: 1, pitch: 100, velocity: 127 }] },
  ];
  const report = { report_kind: 'audio_transcription', schema_version: 1, provider: 'mock_multitrack', provider_version: '2',
    weight_versions: { 'piano.onnx': 'b'.repeat(64) }, transcription_tier: 'ai_stem_multitrack', sha256: sha,
    reading_key: reading.reading_key, analyzed_range_seconds: reading.analyzed_range_seconds, truncated: false, bpm: 120,
    meter: { numerator: 4, denominator: 4 }, tracks: tracks.map(({ notes, ...track }) => ({ ...track, note_count: notes.length, pitch_range: [36, 100] })),
    limitations: [], warnings: [], available_providers: ['mock_multitrack'], upgraded_from_draft: true, provider_details: [], human_audition_required: true,
    audio_id: sha.slice(0, 16), source_ref: reading.source_ref, time_unit: 'quarter_note_beats', time_origin: 'analyzed_range_start',
    midi_sha256: 'c'.repeat(64), midi_bytes: 100 } as AudioTranscriptionReport;
  return { reading, bars, tracks, report };
}
async function workspace(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v39-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
function bundle() {
  const { reading, bars, tracks, report } = fixture();
  return extractReferenceBundle(reading, { tracks, report }, { originalBars: bars });
}

test('lossless skeleton preserves 300 bars, 12 sections and unrounded melody independently of lossy profiles', () => {
  const result = bundle(); const source = fixture();
  assert.deepEqual(result.skeleton.sections, source.reading.musical.sections);
  assert.deepEqual(result.skeleton.bars, source.bars);
  assert.deepEqual(result.skeleton.tracks, source.tracks);
  assert.equal(result.skeleton.time_mapping.bar_beats.at(-1)?.end, 1200);
  assert.equal(result.form.sections.length, 10);
  assert.ok(Object.values(result.style.harmony_progressions).every((progression) => progression.length <= 8));
  assert.deepEqual(result.manifest.amt.weight_versions, source.report.weight_versions);
  assert.deepEqual(validateReferenceBundle(JSON.parse(JSON.stringify(result))), result);
  assert.throws(() => extractReferenceBundle(source.reading, source), /reference_requires_complete_bars/);
  assert.throws(() => extractReferenceBundle(source.reading, source, { originalBars: source.bars.slice(0, 256) }), /reference_requires_complete_bars/);
  assert.throws(() => validateReferenceBundle({ ...result, manifest: { ...result.manifest, style_id: 'wrong' } }), /binding_mismatch/);
});

test('bound arranger filters low-confidence tracks and accepts dotted and legacy IDs', () => {
  const source = fixture();
  const learned = extractArrangerPatternFromTranscription(source.tracks, { bpm: 120, meter: source.report.meter, transcriptionTier: 'ai_stem_multitrack',
    arranger_id: 'audio.arranger_test', supported_styles: ['audio.style_test', 'legacy_style'], supported_forms: ['audio.form_test', 'legacy-form'] });
  assert.equal(learned.excluded_tracks, 1);
  assert.ok(!learned.track_roles.some((track) => track.track_name === 'Dubious Guitar'));
  assert.deepEqual(validateArrangerPatternSpec(learned.spec), learned.spec);
  assert.throws(() => extractArrangerPatternFromTranscription(source.tracks, { bpm: 120, meter: source.report.meter, transcriptionTier: 'ai_stem_multitrack', track_confidence_threshold: 1 }), /no_confident_tracks/);
  assert.ok(bundle().form.sections[0].active_roles.includes('lead'));
  assert.ok(!bundle().form.sections.at(-1)!.active_roles.includes('lead'));
});

test('preview writes nothing; atomic save exposes all assets to fresh libraries', async (t) => {
  const root = await workspace(t); const library = new ReferenceBundleLibrary(root); const preview = library.preview(bundle());
  assert.deepEqual(await fs.readdir(root), []); assert.deepEqual(await library.list(), []);
  await assert.rejects(library.savePreview('unknown'), /preview_required/);
  await assert.rejects(library.savePreview(preview.preview_id, { min_confidence: 1 }), /requires_review/);
  const saved = await library.savePreview(preview.preview_id, { allow_low_confidence_save: true }); assert.ok(isAudioReference(saved.bundle)); const { manifest } = saved.bundle;
  assert.deepEqual(await new ReferenceBundleLibrary(root).get(manifest.bundle_id), saved.bundle);
  assert.equal((await new StyleLibrary(root).get(manifest.style_id)).style_id, manifest.style_id);
  assert.equal((await new FormLibrary(root).get(manifest.form_id)).form_id, manifest.form_id);
  assert.equal((await new ArrangerLibrary(root).get(manifest.arranger_id))?.arranger_id, manifest.arranger_id);
  await assert.rejects(new StyleLibrary(root).save(saved.bundle.style, true), /asset_protected/);
  await assert.rejects(new FormLibrary(root).save(saved.bundle.form, true), /asset_protected/);
  await assert.rejects(new ArrangerLibrary(root).save(saved.bundle.arranger, true), /asset_protected/);
  assert.deepEqual(await fs.readdir(root), ['references']);
  assert.deepEqual(await fs.readdir(path.join(root, 'references')), ['library.json']);
});

test('rename failure and cancellation preserve previous bytes and remove temporary files', async (t) => {
  const root = await workspace(t); const library = new ReferenceBundleLibrary(root); const preview = library.preview(bundle());
  await library.savePreview(preview.preview_id, { allow_low_confidence_save: true });
  const file = path.join(root, 'references/library.json'); const before = await fs.readFile(file);
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('simulated_disk_failure'); });
  await assert.rejects(library.savePreview(preview.preview_id, { overwrite: true, allow_low_confidence_save: true }), /simulated_disk_failure/);
  rename.mock.restore(); assert.deepEqual(await fs.readFile(file), before);
  await assert.rejects(library.savePreview(preview.preview_id, { overwrite: true, allow_low_confidence_save: true, signal: AbortSignal.abort() }), /cancelled/);
  assert.deepEqual(await fs.readFile(file), before); assert.deepEqual(await fs.readdir(path.dirname(file)), ['library.json']);
});

test('calibration invalidates assets and previews across instances, scoped to source and range', async (t) => {
  const root = await workspace(t); const library = new ReferenceBundleLibrary(root); const preview = library.preview(bundle());
  await library.savePreview(preview.preview_id, { allow_low_confidence_save: true });
  const other = new ReferenceBundleLibrary(root); const result = await other.invalidate(sha, { start: 0, end: 600 }, { bpm: 110, key_string: 'D minor' });
  assert.equal(result.calibration.revision, 1);
  const stored = await library.get(preview.bundle.manifest.bundle_id);
  assert.ok(isAudioReference(stored));
  assert.equal(stored.manifest.invalidation?.reason, 'calibration_changed'); assert.equal(stored.manifest.calibration.revision, 0);
  await assert.rejects(library.savePreview(preview.preview_id, { overwrite: true, allow_low_confidence_save: true }), /calibration_changed/);
  await assert.rejects(library.getPreview(preview.preview_id), /calibration_changed/);
  await assert.rejects(new StyleLibrary(root).get(stored.manifest.style_id), /style_not_found/);
  await assert.rejects(new StyleLibrary(root).save(stored.style, true), /asset_protected/);
  await assert.rejects(new FormLibrary(root).update(stored.manifest.form_id, {}), /asset_protected/);
  await assert.rejects(new ArrangerLibrary(root).delete(stored.manifest.arranger_id), /asset_protected/);
  assert.deepEqual(await other.calibration(sha, { start: 0, end: 50 }), { revision: 0, overrides: {} });
});

test('a malformed reference record does not hide recoverable bundles or get erased by their updates', async t => {
  const root = await workspace(t);
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' });
  t.after(() => service.close());
  const { preview_id, bundle: saved } = service.referenceBundles.preview(bundle());
  await service.referenceBundles.savePreview(preview_id, { allow_low_confidence_save: true });
  const file = path.join(root, 'references/library.json');
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  const malformed = { manifest: { bundle_id: 'malformed' }, skeleton: null };
  store.bundles.unshift(malformed);
  await fs.writeFile(file, JSON.stringify(store));
  const listing = await service.invoke('music_style', { action: 'list_reference_bundles' });
  assert.deepEqual(listing.bundles.map((manifest: { bundle_id: string }) => manifest.bundle_id), [saved.manifest.bundle_id]);
  assert.ok(isAudioReference(saved));
  assert.equal(listing.bundle_names[saved.manifest.bundle_id], saved.style.name);
  await assert.rejects(service.invoke('music_style', { action: 'get_reference_bundle', bundle_id: 'malformed' }), /invalid_reference_bundle/);
  const get = { action: 'get_reference_bundle', bundle_id: saved.manifest.bundle_id };
  assert.equal((await service.invoke('music_style', get)).bundle.manifest.validity, 'valid');
  await service.referenceBundles.invalidate(sha, { start: 0, end: 600 }, { bpm: 110 });
  const invalidated = (await service.invoke('music_style', get)).bundle;
  assert.equal(invalidated.manifest.validity, 'invalidated');
  assert.deepEqual(invalidated.fact_profile, saved.fact_profile);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')).bundles[0], malformed);
});

test('bass candidates use the selected reference bars and expire after reference calibration', async (t) => {
  const root = await workspace(t);
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary });
  t.after(() => service.close());
  await service.start();
  const withGap = bundle();
  Object.assign(withGap.skeleton.bars[3]!, { chord: 'N', confidence: 0 });
  const { preview_id } = service.referenceBundles.preview(withGap);
  const { bundle: saved } = await service.referenceBundles.savePreview(preview_id, { allow_low_confidence_save: true });
  assert.ok(isAudioReference(saved));
  const { bundle_id } = saved.manifest;
  const listing = { action: 'list_reference_bundles', include_harmony_sources: true };
  assert.deepEqual((await service.invoke('music_style', listing)).harmony_sources, [{
    bundle_id, name: saved.style.name, source_sha256: sha, last_bar: 300, calibration_revision: 0,
    analyzed_range_seconds: { start: 0, end: 600 },
    usable_bar_ranges: [{ start_bar: 0, end_bar: 3 }, { start_bar: 4, end_bar: 300 }],
  }]);
  await service.invoke('music_project', { action: 'create', name: 'Reference bass' });
  await service.invoke('music_arrange', { action: 'setup_from_blueprint', style_id: 'pop_ballad', roles: ['bass'], total_bars: 16 });
  const before = await service.invoke('music_inspect', { view: 'summary' });
  const track_id = before.tracks[0].track_id;
  const scope = { track_id, start_bar: 4, end_bar: 6, expected_revision: before.revision };
  const preview = { action: 'preview_bass_range', ...scope };
  const reference = { bundle_id, calibration_revision: 0, start_bar: 1 };
  assert.throws(() => parseToolInput('music_arrange', {
    ...preview, reference_harmony: reference, chords: ['C'],
  }), /invalid_bass_preview_range/);
  await assert.rejects(service.invoke('music_arrange', {
    ...preview, reference_harmony: { ...reference, start_bar: 299 },
  }), /bass_preview_reference_bars_unavailable/);
  await assert.rejects(service.invoke('music_arrange', {
    ...preview, reference_harmony: { ...reference, start_bar: 2 },
  }), /bass_preview_reference_bars_unavailable/);

  const comparison = await service.invoke('music_arrange', { ...preview, reference_harmony: reference });
  assert.equal(comparison.harmony_source, 'reference');
  assert.equal(comparison.loudness.range.sample_rate, before.timeline.sample_rate);
  assert.ok(comparison.loudness.range.start_sample > 0);
  assert.ok(comparison.loudness.range.end_sample > comparison.loudness.range.start_sample);
  assert.deepEqual(comparison.reference_harmony, {
    ...reference, end_bar: 3, name: saved.style.name, source_sha256: sha, chords: ['F', 'C'], min_confidence: 0.9,
    source_range_seconds: { start: 2, end: 6 },
  });
  assert.ok(comparison.notes_added > 0);
  assert.deepEqual(await service.invoke('music_inspect', { view: 'summary' }), before);
  const applied = await service.invoke('music_arrange', {
    action: 'apply_bass_preview', ...scope, candidate_id: comparison.candidate_id, operation_id: 'use-reference-bass',
  });
  assert.equal(applied.revision, before.revision + 1);
  const live = await service.invoke('music_inspect', { view: 'summary' });
  const nextScope = { ...scope, expected_revision: live.revision };
  const stale = await service.invoke('music_arrange', { ...preview, ...nextScope, reference_harmony: reference });
  await service.invoke('music_style', {
    action: 'invalidate_reference_bundles', source_sha256: sha,
    analyzed_range_seconds: { start: 0, end: 600 }, overrides: { bpm: 110 },
  });
  assert.deepEqual((await service.invoke('music_style', listing)).harmony_sources, []);
  await assert.rejects(service.invoke('music_arrange', {
    action: 'apply_bass_preview', ...nextScope, candidate_id: stale.candidate_id, operation_id: 'use-stale-reference-bass',
  }), /bass_preview_reference_changed/);
  assert.deepEqual(await service.invoke('music_inspect', { view: 'summary' }), live);
});

test('public matching explains role, instrument, format and resource availability', () => {
  const hint = bundle().manifest.sound_palette_hint; assert.ok(!hint.roles.some((role) => role.programs.includes(24)));
  const candidates = suggestReferencePacks(hint, [
    { pack_id: 'missing', formats: ['sf2'], roles: {} },
    { pack_id: 'available', available: true, formats: ['sf2'], roles: { lead: { sound_id: 'flute', program: 73, available: true }, bass: { sound_id: 'bass', program: 33, available: true } } },
    { pack_id: 'offline', available: false, formats: ['sf2'], roles: { lead: { sound_id: 'bad', program: 73 } } },
    { pack_id: 'unsupported', available: true, formats: ['lv2'], roles: { lead: { sound_id: 'bad-format', available: true, program: 73 } } },
  ]);
  assert.equal(candidates[0].pack_id, 'available');
  assert.ok(candidates[0].matches.find((match) => match.role === 'lead')?.reasons.includes('gm_program_exact'));
  assert.equal(candidates.find((pack) => pack.pack_id === 'offline')?.score, 0);
  assert.equal(candidates.find((pack) => pack.pack_id === 'unsupported')?.score, 0);
});

test('ten-tool schemas reject invalid commits/suggestions and nested batches before writes', async (t) => {
  assert.equal(V2_TOOL_NAMES.length, 10);
  assert.throws(() => parseToolInput('music_style', { action: 'save_reference_bundle' }), /preview_id_required/);
  assert.throws(() => parseToolInput('music_style', { action: 'suggest_reference_packs' }), /bundle_or_preview/);
  assert.throws(() => parseToolInput('music_style', { action: 'learn_reference_bundle', reference_path: 'ref://a/x.wav', save: true }), /invalid_audio_operation_field/);
  const root = await workspace(t); const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' }); t.after(() => service.close());
  for (const envelope of ['arguments', 'args', 'params', 'input']) {
    await assert.rejects(service.invoke('music_batch', { steps: [{ op: 'music_project', action: 'create' },
      { tool: 'music_batch', [envelope]: { steps: [{ tool_name: 'music_style', [envelope]: { action: 'learn_reference_bundle' } }] } }] }), /not_supported_in_batch/);
  }
  assert.deepEqual(await fs.readdir(root), []);
});

function wav() {
  const samples = 22050 * 4; const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write('RIFF'); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(22050, 24); bytes.writeUInt32LE(44100, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) bytes.writeInt16LE(Math.round(Math.sin(i * Math.PI * 880 / 22050) * 12000), 44 + i * 2);
  return bytes;
}

test('reference calibration supplies complete fixed bars without reporting an observed pulse', async t => {
  const root = await workspace(t);
  const audioDir = path.join(root, 'audio');
  await fs.mkdir(audioDir);
  await fs.writeFile(path.join(audioDir, 'ref.wav'), wav());
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS;
  process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' });
  t.after(() => service.close());
  const source = { reference_path: 'ref://audio_0/ref.wav' };
  const learn = { action: 'learn_reference_bundle', provider: 'deterministic_draft', ...source };
  const uncalibrated = await service.invoke('music_style', learn);
  assert.deepEqual(uncalibrated.bundle.skeleton.bars, []);
  const { source_sha256, analyzed_range_seconds } = uncalibrated.bundle.manifest;
  const calibrate = (overrides: Record<string, unknown>) => service.invoke('music_style', {
    action: 'invalidate_reference_bundles', source_sha256, analyzed_range_seconds, overrides,
  });
  const meter = { numerator: 3, denominator: 4 };
  await calibrate({ meter });
  assert.deepEqual((await service.invoke('music_style', learn)).bundle.skeleton.bars, []);
  await calibrate({ bpm: 120, meter });
  const { bundle } = await service.invoke('music_style', { ...learn, overrides: { bpm: 120, meter } });
  assert.equal(bundle.manifest.calibration.revision, 2);
  assert.equal(bundle.skeleton.time_mapping.beat_grid.source, 'manual');
  assert.ok(bundle.skeleton.time_mapping.beat_grid.beats.every((point: { observed: boolean }) => !point.observed));
  assert.deepEqual(bundle.skeleton.time_mapping.bar_beats, [
    { index: 0, start: 0, end: 3 }, { index: 1, start: 3, end: 6 },
  ]);
  assert.deepEqual(bundle.skeleton.bars.map((bar: { start_seconds: number; end_seconds: number }) =>
    [bar.start_seconds, bar.end_seconds]), [[0, 1.5], [1.5, 3]]);
  assert.ok(bundle.warnings.includes('fixed_bar_grid_from_calibration'));
  assert.equal((await service.invoke('music_analyze', { mode: 'audio_read', ...source,
    bpm_hint: 120, meter_hint: meter })).musical.tempo.status, 'unknown');
  await assert.rejects(calibrate({ bpm: 120, meter, downbeat_seconds: 4 }), /reference_downbeat_requires_range_bpm_and_meter/);
  await assert.rejects(calibrate({ meter, downbeat_seconds: 0.075 }), /reference_downbeat_requires_range_bpm_and_meter/);
  const withDownbeat = { bpm: 120, meter, downbeat_seconds: 0.075 };
  await calibrate(withDownbeat);
  const marked = (await service.invoke('music_style', { ...learn, overrides: withDownbeat })).bundle;
  assert.equal(marked.manifest.calibration.revision, 3);
  assert.equal(marked.manifest.calibration.overrides.downbeat_seconds, 0.075);
  assert.notEqual(marked.manifest.reading_key, bundle.manifest.reading_key);
  assert.equal(marked.skeleton.time_mapping.beat_grid.source, 'manual');
  assert.equal(marked.skeleton.time_mapping.beat_grid.beats[0].seconds, 0.075);
  assert.deepEqual(marked.skeleton.bars.map((bar: { start_seconds: number; end_seconds: number }) =>
    [bar.start_seconds, bar.end_seconds]), [[0.075, 1.575], [1.575, 3.075]]);
  assert.deepEqual(await service.referenceBundles.list(), []);
});

test('composite extraction reports partial failure without publishing assets', async (t) => {
  const root = await workspace(t); const audioDir = path.join(root, 'audio'); await fs.mkdir(audioDir); await fs.writeFile(path.join(audioDir, 'ref.wav'), wav());
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS; process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' }); t.after(() => service.close());
  const failed = await service.invoke('music_style', { action: 'learn_reference_bundle', reference_path: 'ref://audio_0/ref.wav', provider: 'basic_pitch_onnx' });
  assert.equal(failed.partial_failure, true); assert.equal(failed.saved, false); assert.equal(failed.failed_stage, 'transcription');
  assert.deepEqual(await service.referenceBundles.list(), []); assert.equal(failed.preview_id, undefined);
});

test('composite preview/save binds assets and matches public catalog metadata', async (t) => {
  const root = await workspace(t); const audioDir = path.join(root, 'audio'); await fs.mkdir(audioDir);
  await fs.writeFile(path.join(audioDir, 'ref.wav'), wav());
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS; process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' }); t.after(() => service.close());
  const preview = await service.invoke('music_style', { action: 'learn_reference_bundle', reference_path: 'ref://audio_0/ref.wav', provider: 'deterministic_draft' });
  assert.ok(preview.preview_id, JSON.stringify(preview)); assert.equal(preview.saved, false);
  assert.deepEqual(await service.referenceBundles.list(), []);
  const saved = await service.invoke('music_style', { action: 'save_reference_bundle', preview_id: preview.preview_id, allow_low_confidence_save: true });
  assert.equal(saved.saved, true); assert.equal(saved.bundle.manifest.bundle_id, preview.bundle.manifest.bundle_id);
  assert.equal((await service.styles.get(saved.bundle.manifest.style_id)).style_id, saved.bundle.manifest.style_id);
  const role = preview.bundle.manifest.sound_palette_hint.roles[0]; assert.ok(role);
  t.mock.method(service.adapter, 'call', async (command: string) => command === 'sound_pack_list'
    ? { packs: [{ pack_id: 'registered', roles: { [role.role]: { sound_id: 'sound', preset_id: 'p0' } } }] }
    : { resources: [{ sound_id: 'sound', format: 'sf2', availability: 'available', presets: [{ preset_id: 'p0', program: role.programs[0] ?? 0 }] }] });
  const matches = await service.invoke('music_style', { action: 'suggest_reference_packs', bundle_id: saved.bundle.manifest.bundle_id });
  assert.ok(matches.suggestions[0].score > 0);
  assert.ok(matches.suggestions[0].matches[0].reasons.includes('catalog_available'));
  if (role.programs.length) assert.ok(matches.suggestions[0].matches[0].reasons.includes('gm_program_exact'));
});

test('imported Lite sound packs match available catalog resources and supported formats', async (t) => {
  const root = await workspace(t);
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary });
  t.after(() => service.close());
  await service.start();

  const packId = 'hq_pop_ballad_pack';
  const sounds = [
    { role: 'harmony', sound_id: 'test.ballad_keys', path: 'keys.sfz', format: 'sfz', preset_id: 'sfz.default', pitch: 60 },
    { role: 'drums', sound_id: 'test.ballad_kit', path: 'kit.json', format: 'wavkit', preset_id: 'wavkit.default', pitch: 36 },
  ];
  await fs.writeFile(path.join(root, 'sample.wav'), wav());
  await fs.writeFile(path.join(root, 'keys.sfz'), '<region> sample=sample.wav key=60\n');
  await fs.writeFile(path.join(root, 'kit.json'), JSON.stringify({
    name: 'Ballad Kit', version: 1, zones: [{ note: 36, sample: 'sample.wav' }],
  }));
  await fs.writeFile(path.join(root, 'sound_pack.json'), JSON.stringify({
    pack_id: packId, name: 'HQ Pop Ballad',
    sounds: sounds.map(({ sound_id, path, format }) => ({ sound_id, path, format })),
    roles: Object.fromEntries(sounds.map(({ role, sound_id }) => [role, { sound_id, default_gain_db: -12 }])),
  }));
  const imported = await service.invoke('music_sound', { action: 'pack_import', path: 'sound_pack.json' });
  assert.deepEqual(imported.created_sound_ids, sounds.map(({ sound_id }) => sound_id));
  await service.invoke('music_project', { action: 'create', name: 'V39 Sound Pack' });
  const trackRoles: Record<string, string> = {};
  for (const { role, pitch } of sounds) {
    const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: role });
    trackRoles[track_id] = role;
    await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: [{ pitch, start: 0, length: 1, velocity: 88 }] });
  }
  await service.invoke('music_sound', { action: 'pack_apply', pack_id: packId, track_role_map: trackRoles });
  const audio = await service.invoke('music_audition_render', {
    action: 'export_wav', artifact: 'artifacts/ballad.wav', start_beat: 0, end_beat: 2,
  });
  assert.equal(audio.non_silent, true);

  const reference = bundle();
  reference.manifest.sound_palette_hint.roles.push({ role: 'drums', programs: [], confidence: 0.9, evidence: 'heuristic' });
  const { preview_id } = service.referenceBundles.preview(reference);
  const result = await service.invoke('music_style', { action: 'suggest_reference_packs', preview_id });
  const suggestion = result.suggestions.find((item: { pack_id: string }) => item.pack_id === packId);
  assert.ok(suggestion?.score > 0, JSON.stringify(suggestion));
  for (const { role, sound_id, preset_id } of sounds) {
    const match = suggestion.matches.find((item: { role: string }) => item.role === role);
    assert.ok(match?.score > 0, JSON.stringify(match));
    assert.equal(match.sound_id, sound_id);
    assert.equal(match.preset_id, preset_id);
    assert.ok(match.reasons.includes('role_exact'));
    assert.ok(match.reasons.includes('supported_format'));
    assert.ok(match.reasons.includes('catalog_available'));
  }
});

test('calibration changes during MIR or transcription cannot publish a stale preview', async (t) => {
  const root = await workspace(t); const audioDir = path.join(root, 'audio'); await fs.mkdir(audioDir);
  await fs.writeFile(path.join(audioDir, 'ref.wav'), wav());
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS; process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  for (const during of ['reading', 'transcription']) {
    const service = new MusicService({ workspace: path.join(root, during), engineKind: 'lite', binary: '/not-started' }); t.after(() => service.close());
    const calibration = service.referenceBundles.calibration.bind(service.referenceBundles);
    let first = true;
    if (during === 'reading') t.mock.method(service.referenceBundles, 'calibration', async (source: string, range: { start: number; end: number }) => {
      const captured = await calibration(source, range);
      if (first) { first = false; await service.referenceBundles.invalidate(source, range, { bpm: 110 }); }
      return captured;
    });
    else {
      const registry = (service as any).transcriptions; const transcribe = registry.transcribe.bind(registry);
      t.mock.method(registry, 'transcribe', async (...args: any[]) => {
        await service.referenceBundles.invalidate(args[1].sha256, args[1].analyzed_range_seconds, { bpm: 110 });
        return transcribe(...args);
      });
    }
    const failed = await service.invoke('music_style', { action: 'learn_reference_bundle', reference_path: 'ref://audio_0/ref.wav', provider: 'deterministic_draft' });
    assert.equal(failed.partial_failure, true, JSON.stringify(failed)); assert.equal(failed.error_code, 'reference_calibration_changed');
    assert.equal(failed.preview_id, undefined); assert.equal(failed.saved, false); assert.deepEqual(await service.referenceBundles.list(), []);
  }
});

test('chordless solo saves without inferring a template progression and legacy library IDs survive', async (t) => {
  const root = await workspace(t);
  const library = new ReferenceBundleLibrary(root);
  const legacy = bundle();
  await fs.mkdir(path.join(root, 'references'));
  await fs.writeFile(path.join(root, 'references/library.json'),
    JSON.stringify({ schema_version: 1, bundles: [legacy], calibrations: {} }));
  const { reading, bars, tracks, report } = fixture();
  const solo = extractReferenceBundle(reading, {
    tracks: [tracks[0]], report: { ...report, source_mode: 'solo_monophonic', tracks: [report.tracks[0]] },
  }, { originalBars: bars });
  assert.ok(solo.skeleton.bars.every(({ chord }) => chord === 'N'));
  assert.ok(solo.skeleton.sections.every(({ representative_chords }) => !representative_chords.length));
  assert.deepEqual(solo.style.harmony_progressions, {});
  await library.savePreview(library.preview(solo).preview_id, { allow_low_confidence_save: true });
  assert.deepEqual(await library.get(legacy.manifest.bundle_id), legacy);
  assert.deepEqual(await library.get(solo.manifest.bundle_id), solo);
});

test('audio_transcribe imports raw events in one Lite write and only adopts a tempo map when empty', async (t) => {
  const root = await workspace(t);
  const audioDir = path.join(root, 'audio');
  await fs.mkdir(audioDir);
  await fs.writeFile(path.join(audioDir, 'ref.wav'), wav());
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS;
  process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace: root, engineKind: 'lite', backend: 'dummy', binary });
  t.after(() => service.close());
  await service.start();
  const transcriptions = (service as unknown as { transcriptions: import('../packages/core/audio-transcriber.js').TranscriptionRegistry }).transcriptions;
  const { report } = fixture();
  const times = [0.25, 1, 1.7, 2.5, 3.3];
  const rawTracks = [{ name: 'Piano', role: 'harmony' as const, channel: 5, confidence: 0.9,
    notes: [{ start_sec: 0.25, duration_sec: 0.75, pitch: 60, velocity: 90 }],
    cc: [{ time_sec: 0.25, controller: 64, value: 127 }, { time_sec: 1, controller: 64, value: 0 }],
    pitch_bend: [{ time_sec: 1, value: 0 }] }];
  t.mock.method(transcriptions, 'transcribe', async () => ({
    midi: Buffer.alloc(0), tracks: [], report: { ...report, meter: { numerator: 6, denominator: 8 },
      raw_seconds: { mapping_version: 1, tracks: rawTracks, beat_source: 'beat_this', beats_sec: [],
        downbeats_sec: [] } },
    sourceBeatGrid: { originSeconds: 0, anacrusisBeats: 2, secondsPerBeatBefore: 0.5, secondsPerBeatAfter: 0.5,
      confidence: 0.9, beats: times.map((seconds, i) => ({ seconds, quarter: (i - 1) * 1.5, observed: true, confidence: 1 })) },
  }));
  await service.invoke('music_project', { action: 'create', name: 'Phase 1B Import' });
  const source = { mode: 'audio_transcribe', reference_path: 'ref://audio_0/ref.wav' };
  const before = await service.adapter.call('session_summary', {});
  const revision = service.adapter.getRevision();
  const first = await service.invoke('music_analyze', { ...source, project_import: {
    expected_revision: revision, import_id: 'first', insert_beat: 2.5, use_tempo_map: true,
  } });
  assert.equal(first.project_import.revision, revision + 1);
  assert.equal(first.project_import.tempo_map_applied, true);
  const loaded = (await service.adapter.call('project_dump', {})).project;
  assert.notEqual(loaded.timeline.denominator, before.timeline.denominator);
  assert.deepEqual(loaded.timeline.tempo_map[0], { beat: 0, bpm: 120, curve: 'step' });
  assert.equal(loaded.tracks[0].notes[0].channel, 5);
  assert.equal(loaded.tracks[0].notes[0].start, loaded.tracks[0].cc[0].beat);
  assert.equal(loaded.tracks[0].cc[1].value, 0);
  const second = await service.invoke('music_analyze', { ...source, project_import: {
    expected_revision: revision + 1, import_id: 'second', insert_beat: 4, use_tempo_map: true,
  } });
  assert.equal(second.project_import.tempo_map_applied, false);
  const again = (await service.adapter.call('project_dump', {})).project;
  assert.deepEqual(again.timeline, loaded.timeline);
  assert.equal(again.tracks.length, 2);
  await assert.rejects(service.invoke('music_analyze', { ...source, project_import: {
    expected_revision: revision + 2, import_id: 'second',
  } }), /transcription_import_id_already_used/);
});

test('reference facts measure raw seconds on the supplied beat grid and remain compatible with legacy bundles', () => {
  const { reading, bars, tracks, report } = fixture();
  const raw = { mapping_version: 1 as const, beats_sec: [], downbeats_sec: [], beat_source: 'dsp' as const,
    tracks: [{ name: 'Solo', role: 'lead' as const, channel: 0, confidence: 0.95,
      notes: [{ start_sec: 0.19, duration_sec: 0.1, pitch: 72, velocity: 70 },
        { start_sec: 0.71, duration_sec: 0.1, pitch: 76, velocity: 110 }] }] };
  const grid = { originSeconds: 0, anacrusisBeats: 0.4, secondsPerBeatBefore: 0.5, secondsPerBeatAfter: 0.5,
    confidence: 0.99, beats: [0.2, 0.7, 1.2].map((seconds, quarter) => ({ seconds, quarter, confidence: 1, observed: true })) };
  const mode_candidates = rankAudioModes([1.4, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1]);
  const learned = extractReferenceBundle(reading, { tracks, report: { ...report, source_mode: 'solo_monophonic', raw_seconds: raw,
    harmonic_evidence: { schema_version: 1, evidence_layer: 'fact', chords: [], mode_candidates } } },
    { originalBars: bars, beatGrid: grid });
  assert.equal(learned.skeleton.harmonic_evidence?.mode_candidates.length, 108);
  assert.equal(learned.skeleton.harmonic_evidence?.mode_candidates[0].mode, 'harmonic_minor');
  assert.equal(learned.fact_profile!.evidence_layer, 'fact');
  assert.deepEqual(learned.fact_profile!.tracks[0].onset_offset_ms, { mean: 0, std: 10, p10: -8, p90: 8 });
  assert.deepEqual(learned.fact_profile!.roles.lead?.velocity, { p10: 74, p50: 90, p90: 106 });
  assert.deepEqual(learned.style.harmony_progressions, {});
  const draft = exportReferenceFactSkillDraft(learned);
  assert.deepEqual(exportReferenceFactSkillDraft(learned), draft);
  assert.ok(Buffer.byteLength(draft.markdown) <= 8192);
  assert.match(draft.markdown, /category: custom\nallow_implicit_invocation: false/u);
  assert.equal(draft.bodySha256, createHash('sha256').update(draft.body).digest('hex'));
  const { fact_profile: _, ...legacy } = learned;
  assert.equal(validateReferenceBundle(legacy).manifest.bundle_id, legacy.manifest.bundle_id);
  assert.throws(() => validateReferenceBundle({ ...learned, fact_profile: { ...learned.fact_profile, schema_version: 99 } }), /invalid_reference_bundle/);
});

test('selective reference import reconciles an uncertain Lite write from actual notes, CC and pitch bend', async (t) => {
  const root = await workspace(t);
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace: root, engineKind: 'lite', backend: 'dummy', binary });
  await service.start();
  t.after(() => service.close());
  const { reading, bars, tracks, report } = fixture();
  const raw = { mapping_version: 1 as const, beats_sec: [], downbeats_sec: [], beat_source: 'dsp' as const,
    tracks: tracks.slice(0, 2).map(({ notes, ...track }) => ({ ...track,
      notes: notes.slice(0, 1).map(({ start, length, ...note }) => ({ ...note, start_sec: start / 2, duration_sec: length / 2 })),
      cc: [{ time_sec: 0.25, controller: 64, value: 127 }, { time_sec: 1, controller: 64, value: 0 }],
      pitch_bend: [{ time_sec: 0.251, value: 23 }, { time_sec: 1, value: 0 }],
    })) };
  const grid = { originSeconds: 0, anacrusisBeats: 0, secondsPerBeatBefore: 0.5, secondsPerBeatAfter: 0.5,
    confidence: 0.99, beats: [0, 0.5, 1.1, 1.7].map((seconds, quarter) => ({ seconds, quarter, confidence: 1, observed: true })) };
  const learned = extractReferenceBundle(reading, { tracks, report: { ...report, raw_seconds: raw } }, { originalBars: bars, beatGrid: grid });
  const library = new ReferenceBundleLibrary(root);
  const { preview_id } = library.preview(learned);
  await library.savePreview(preview_id, { allow_low_confidence_save: true });
  await service.invoke('music_project', { action: 'create', name: 'Reference import' });
  const revision = service.adapter.getRevision();
  const args = { action: 'import_reference_tracks', operation_id: 'selective-op', bundle_id: learned.manifest.bundle_id, expected_revision: revision,
    reference_import: { import_id: 'selective-a', track_indexes: [1], apply_tempo_map: true, insert_beat: 2 } };
  const engineCall = service.adapter.call.bind(service.adapter);
  const stub = t.mock.method(service.adapter, 'call', async (...args: Parameters<typeof engineCall>) => {
    const result = await engineCall(...args);
    if (args[0] === 'project_apply') throw new IntegrationError('uncertain', 'fixture_lost_reply');
    return result;
  });
  const receipt = await service.invoke('music_style', args);
  assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt));
  assert.equal(receipt.tempo_map_applied, true);
  const committed = (await engineCall('project_dump')).project;
  assert.deepEqual(committed.tracks.map((track: { name: string }) => track.name), ['Bass']);
  assert.equal(committed.tracks[0].cc.length, 2);
  assert.equal(committed.tracks[0].pitch_bend.length, 2);
  assert.equal((await service.invoke('music_style', args)).idempotent_replay, true);
  await assert.rejects(service.invoke('music_style', { ...args, operation_id: 'selective-op-b', expected_revision: receipt.revision,
    reference_import: { ...args.reference_import, import_id: 'selective-b' } }), /requires_empty_project/);
  stub.mock.restore();
  await engineCall('project_apply', { mode: 'merge', project: { tracks: [
    { track_id: receipt.track_ids[0], cc: [] },
  ] } });
  assert.equal((await service.invoke('music_style', args)).status, 'partial');
  assert.equal((await service.invoke('music_style', { ...args, operation_id: 'other-op' })).status, 'partial');
  const rechecked = await service.invoke('music_style', { ...args, reference_import: { ...args.reference_import, reconcile_only: true } });
  assert.equal(rechecked.status, 'partial');
  assert.deepEqual(rechecked.track_ids, []);
});

test('stemless solo references measure the stereo full mix and export it in the fact draft', async t => {
  const root = await workspace(t);
  const audioDir = path.join(root, 'audio');
  await fs.mkdir(audioDir);
  const mono = wav();
  const stereo = Buffer.alloc(44 + (mono.length - 44) * 2);
  mono.copy(stereo, 0, 0, 44);
  stereo.writeUInt32LE(stereo.length - 8, 4);
  stereo.writeUInt16LE(2, 22);
  stereo.writeUInt32LE(88200, 28);
  stereo.writeUInt16LE(4, 32);
  stereo.writeUInt32LE(stereo.length - 44, 40);
  for (let i = 44, j = 44; i < mono.length; i += 2, j += 4) {
    const sample = mono.readInt16LE(i);
    stereo.writeInt16LE(sample, j);
    stereo.writeInt16LE(Math.round(sample / 3), j + 2);
  }
  await fs.writeFile(path.join(audioDir, 'solo.wav'), stereo);
  const previous = process.env.HME_ALLOWED_AUDIO_DIRS;
  process.env.HME_ALLOWED_AUDIO_DIRS = audioDir;
  t.after(() => { if (previous === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = previous; });
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' });
  t.after(() => service.close());
  for (const source_mode of ['solo_piano', 'solo_monophonic']) {
    const preview = await service.invoke('music_style', { action: 'learn_reference_bundle',
      reference_path: 'ref://audio_0/solo.wav', provider: 'deterministic_draft', source_mode });
    const { bundle } = preview;
    assert.deepEqual(Object.keys(bundle.fact_profile.stems), ['mix']);
    const mix = bundle.fact_profile.stems.mix;
    assert.ok(Number.isFinite(mix.integrated_lufs));
    assert.ok(mix.spectral_centroid_hz > 400 && mix.spectral_centroid_hz < 500);
    assert.ok(mix.stereo_width > 0.4);
    assert.deepEqual(Object.keys(mix.spectrum_bands), ['sub', 'low', 'low_mid', 'mid', 'presence', 'air']);
    const draft = await service.invoke('music_style', { action: 'export_reference_fact_draft', preview_id: preview.preview_id });
    assert.match(draft.markdown, /## Stem measurements\n- mix: .*K-weighted LUFS/);
  }
});

test('v1 and v2 share storage and enumeration, never audio bindings or calibration scopes', async t => {
  const root = await workspace(t);
  const service = new MusicService({ workspace: root, engineKind: 'lite', binary: '/not-started' });
  t.after(() => service.close());
  const library = service.referenceBundles;
  const audio = bundle();
  const midi: MidiReferenceBundle = {
    manifest: { schema_version: 2, source_type: 'midi', name: 'Piano', validity: 'valid',
      bundle_id: 'midi.reference_12345678901234567890', source_sha256: sha, calibration: { revision: 0, overrides: {} } },
    skeleton: parseMidiBuffer(encodeMidiBuffer({ bpm: 120, tracks: [{ notes: [{ pitch: 60, velocity: 90, start: 0, length: 1 }] }] })),
    fact_profile: { schema_version: 2, evidence_layer: 'fact', event_source: 'midi', bpm: 120,
      meter: { numerator: 4, denominator: 4 }, trim_beats: 0, duration_seconds: 0.5,
      harmony: [{ bar: 1, start_beat: 0, end_beat: 4, pitch_class_beats: [1,0,0,0,0,0,0,0,0,0,0,0],
        bass: 60, candidate: 'N', confidence: 0 }] },
  };
  for (const asset of [audio, midi]) await library.savePreview(library.preview(asset).preview_id, { allow_low_confidence_save: true });
  const listed = await service.invoke('music_style', { action: 'list_reference_bundles', include_harmony_sources: true });
  assert.equal(listed.bundles.length, 2);
  assert.equal(listed.bundle_names[midi.manifest.bundle_id], 'Piano');
  assert.deepEqual(listed.harmony_sources.map((x: any) => x.bundle_id), [audio.manifest.bundle_id]);
  for (const asset of [audio, midi]) {
    const read = await service.invoke('music_style', { action: 'get_reference_bundle', bundle_id: asset.manifest.bundle_id });
    assert.deepEqual(read.bundle.manifest, asset.manifest);
  }
  await assert.rejects(service.invoke('music_style', { action: 'suggest_reference_packs', bundle_id: midi.manifest.bundle_id }), /audio_reference_required/);
  assert.deepEqual(await service.styles.get(audio.manifest.style_id), audio.style);
  assert.deepEqual(await new FormLibrary(root).get(audio.manifest.form_id), audio.form);
  assert.deepEqual(await new ArrangerLibrary(root).get(audio.manifest.arranger_id), audio.arranger);
  await library.invalidate(sha, { start: 0, end: 600 }, { bpm: 100 });
  assert.deepEqual(await library.get(midi.manifest.bundle_id), midi);
  assert.equal((await library.get(audio.manifest.bundle_id)).manifest.validity, 'invalidated');
  assert.throws(() => validateReferenceBundle({ ...midi, skeleton: {} }), /invalid_midi_reference_bundle/);
  const file = path.join(root, 'references/library.json');
  const store = JSON.parse(await fs.readFile(file, 'utf8'));
  store.midi_calibrations[sha] = { revision: 'corrupt' };
  await fs.writeFile(file, JSON.stringify(store));
  assert.deepEqual((await library.list()).map(b => b.manifest.bundle_id), [audio.manifest.bundle_id]);
  store.midi_calibrations[sha] = midi.manifest.calibration;
  store.calibrations[sha + ':0:600'] = null;
  await fs.writeFile(file, JSON.stringify(store));
  assert.deepEqual(await library.list(), [midi]);
});
