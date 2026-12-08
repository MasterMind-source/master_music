import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ReferenceBundleLibrary, extractReferenceBundle, validateReferenceBundle } from '../packages/core/reference-bundle.js';
import { suggestReferencePacks } from '../packages/core/reference-palette.js';
import { extractArrangerPatternFromTranscription } from '../packages/core/arranger-learner.js';
import { validateArrangerPatternSpec } from '../packages/core/arranger-pattern-spec.js';
import { StyleLibrary } from '../packages/core/style-engine.js';
import { FormLibrary } from '../packages/core/form-engine.js';
import { ArrangerLibrary } from '../packages/core/arranger-library.js';
import type { AudioReadingReport } from '../packages/core/audio-reader.js';
import type { AudioTranscriptionReport, TranscribedTrackData } from '../packages/core/audio-transcriber.js';
import { MusicService, parseToolInput, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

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
  const saved = await library.savePreview(preview.preview_id, { allow_low_confidence_save: true }); const { manifest } = saved.bundle;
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
  assert.equal(stored.manifest.invalidation?.reason, 'calibration_changed'); assert.equal(stored.manifest.calibration.revision, 0);
  await assert.rejects(library.savePreview(preview.preview_id, { overwrite: true, allow_low_confidence_save: true }), /calibration_changed/);
  await assert.rejects(library.getPreview(preview.preview_id), /calibration_changed/);
  await assert.rejects(new StyleLibrary(root).get(stored.manifest.style_id), /style_not_found/);
  await assert.rejects(new StyleLibrary(root).save(stored.style, true), /asset_protected/);
  await assert.rejects(new FormLibrary(root).update(stored.manifest.form_id, {}), /asset_protected/);
  await assert.rejects(new ArrangerLibrary(root).delete(stored.manifest.arranger_id), /asset_protected/);
  assert.deepEqual(await other.calibration(sha, { start: 0, end: 50 }), { revision: 0, overrides: {} });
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
