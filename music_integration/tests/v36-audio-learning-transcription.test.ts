import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';
import { AudioDecodeProcessRegistry, ingestAudio } from '../packages/core/audio-ingest.js';
import { extractFormProfileFromAudioReading, extractStyleProfileFromAudioReading } from '../packages/core/audio-learner.js';
import { FormLibrary } from '../packages/core/form-engine.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';
import { BUILTIN_STYLES, generateStyleBlueprint, StyleLibrary } from '../packages/core/style-engine.js';
import { gridFromTrackedBeats, normalizedBeatMapper, readAudio, readAudioWithBeatGrid, type AudioMeter } from '../packages/core/audio-reader.js';
import { Sandbox } from '../packages/core/sandbox.js';
import { TranscriptionRegistry, type TranscribedTrackData } from '../packages/core/audio-transcriber.js';

import { planTranscriptionImport } from '../packages/core/transcription-timeline.js';
import type { RawSeconds } from '../packages/core/amt-protocol.js';

const RATE = 22050;
function wav(seconds = 8, tone = true): { bytes: Buffer; samples: Float32Array } {
  const samples = new Float32Array(RATE * seconds);
  for (let i = 0; i < samples.length; i++) {
    const pulse = tone && (i % (RATE / 2)) < RATE / 20 ? 0.8 : 0;
    samples[i] = pulse * Math.sin(2 * Math.PI * 440 * i / RATE);
  }
  const dataBytes = samples.length * 2;
  const bytes = Buffer.alloc(44 + dataBytes);
  bytes.write('RIFF'); bytes.writeUInt32LE(36 + dataBytes, 4); bytes.write('WAVE', 8);
  bytes.write('fmt ', 12); bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(RATE, 24); bytes.writeUInt32LE(RATE * 2, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i++) bytes.writeInt16LE(Math.round(samples[i] * 32767), 44 + i * 2);
  return { bytes, samples };
}

test('audio-learned style/form persist across libraries and compile to a blueprint', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v36-library-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const source = wav();
  const registry = new AudioDecodeProcessRegistry();
  t.after(() => registry.closeAll());
  const audio = await ingestAudio({ bytes: source.bytes, sha256: 'a'.repeat(64), extension: '.wav', source_ref: 'audio:test.wav' }, registry);
  const report = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  const style = extractStyleProfileFromAudioReading(report, { style_id: 'learned.test_style' });
  const form = extractFormProfileFromAudioReading(report, { form_id: 'learned.test_form' });
  const styles = new StyleLibrary(workspace);
  const forms = new FormLibrary(workspace);
  assert.equal((await styles.save(style.profile)).source, 'learned_audio');
  assert.equal((await forms.save(form.profile)).source, 'learned_audio');
  assert.equal((await new StyleLibrary(workspace).list({ source: 'learned_audio' })).length, 1);
  assert.equal((await new FormLibrary(workspace).list({ source: 'learned_audio' })).length, 1);
  const restoredStyle = await new StyleLibrary(workspace).get('learned.test_style');
  const restoredForm = await new FormLibrary(workspace).get('learned.test_form');
  const blueprint = generateStyleBlueprint(restoredStyle, { form: restoredForm });
  assert.ok(blueprint.sections.length >= 1);
  assert.ok(blueprint.sections.every((section) => section.harmony_progression.length > 0));
  const service = new MusicService({
    binary: process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine'),
    workspace, engineKind: 'lite',
  });
  t.after(() => service.close());
  await service.start();
  const compiled = await service.invoke('music_style', {
    action: 'blueprint', style_id: restoredStyle.style_id, form_id: restoredForm.form_id,
  });
  assert.equal(compiled.blueprint.form_id, restoredForm.form_id);
  const project = await service.invoke('music_project', { action: 'create', name: 'Audio learning blueprint' });
  const setup = await service.invoke('music_arrange', {
    action: 'setup_from_blueprint', style_id: restoredStyle.style_id, form_id: restoredForm.form_id,
  });
  assert.equal(setup.blueprint.form_id, restoredForm.form_id);
  assert.equal(setup.tracks.length, 4);
  const revision = service.adapter.getRevision();
  await fs.writeFile(path.join(workspace, project.project_ref, 'source.wav'), source.bytes);
  const projectMidi = await service.invoke('music_analyze', {
    mode: 'audio_transcribe', session_id: project.session_id, artifact: 'source.wav', output_artifact: 'project.mid',
  });
  assert.equal(projectMidi.artifact, 'artifacts/project.mid');
  assert.equal(projectMidi.workspace_artifact, path.join(project.project_ref, projectMidi.artifact));
  assert.equal(parseMidiBuffer(await fs.readFile(path.join(workspace, projectMidi.workspace_artifact))).format, 1);
  assert.equal(service.adapter.getRevision(), revision);
  assert.equal(style.field_provenance.harmony_source, 'heuristic');
  const calibrated = structuredClone(report);
  calibrated.musical.sections = [];
  calibrated.musical.bars = ['C', 'F', 'N', 'Dm'].map((chord, index) => ({
    index, chord, start_seconds: index * 2, end_seconds: (index + 1) * 2, energy: 0.5,
    confidence: index === 3 ? 0.2 : 0.9, roman_numeral: ['I', 'IV', 'N', 'ii'][index],
  }));
  calibrated.musical.groove = { status: 'estimated', percussive_strength: 0.5, confidence: 0.9,
    onset_density_per_beat: 2, syncopation: 0.2, swing_offset: 0.1 };
  calibrated.facts.spectral_centroid_hz = 4000;
  calibrated.facts.dynamic_range_db = 36;
  const rekeyed = extractStyleProfileFromAudioReading(calibrated, { overrides: { key_string: 'D minor' } });
  assert.equal(rekeyed.profile.key_hint, 'D');
  assert.equal(rekeyed.profile.mode_hint, 'minor');
  assert.equal(rekeyed.profile.swing_ratio, 0.2);
  assert.equal(rekeyed.profile.velocity_profile.max, 127);
  assert.deepEqual(rekeyed.profile.harmony_progressions.Verse, ['bVII', 'bIII']);
  assert.equal(rekeyed.field_provenance.harmony_slots.Verse, 'measured');
  assert.equal(rekeyed.field_provenance.harmony_slots.Chorus, 'heuristic');

  const evidence = Array.from({ length: 12 }, (_, i) => ({
    start_bar: i * 4, end_bar: i * 4 + 4, start_seconds: i * 8, end_seconds: i * 8 + 8,
    energy: i % 3 === 0 ? 0.8 : 0.35, similarity_group: i % 3, role_confidence: 0.6,
    boundary_confidence: i === 7 ? 0.1 : i === 4 ? 0.2 : 0.8,
    role_hint: i % 3 === 0 ? 'higher_energy' as const : 'lower_energy' as const, representative_chords: [],
  }));
  calibrated.musical.sections = evidence;
  const merged = extractFormProfileFromAudioReading(calibrated).profile;
  assert.equal(merged.sections.length, 10);
  assert.equal(merged.sections.filter((section) => section.bars_ratio === 1 / 6).length, 2);
  assert.equal(merged.sections.find((section) => section.id === merged.anchor_section_id)?.role, 'chorus');
  assert.ok(Math.abs(merged.sections.reduce((sum, section) => sum + section.bars_ratio!, 0) - 1) < 1e-10);
  assert.equal(merged.default_total_bars, 48);
  assert.ok(merged.sections.every((section) => Object.hasOwn(rekeyed.profile.harmony_progressions, section.harmony_slot)));
  calibrated.musical.sections = evidence.slice(0, 1);
  assert.equal(extractFormProfileFromAudioReading(calibrated).profile.sections[0].role, 'custom');
});

test('StyleLibrary serializes writers and keeps the last committed profile after cancellation', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v36-style-writes-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const first = new StyleLibrary(workspace);
  const second = new StyleLibrary(workspace);
  const profile = { ...BUILTIN_STYLES[0], style_id: 'learned.first', source: 'learned_audio' as const };
  await Promise.all([first.save(profile), second.save({ ...profile, style_id: 'learned.second' })]);
  await assert.rejects(second.save({ ...profile, name: 'Uncommitted' }, true, AbortSignal.abort()), { code: 'audio_read_cancelled' });
  assert.equal((await first.get(profile.style_id)).name, profile.name);
  assert.equal((await second.list({ source: 'learned_audio' })).length, 2);
  const directory = path.join(workspace, 'styles');
  assert.deepEqual(await fs.readdir(directory), ['library.json']);
  assert.equal((await fs.stat(path.join(directory, 'library.json'))).mode & 0o777, 0o600);
});

test('audio_transcribe returns an in-memory SMF1 and publishes atomically when requested', async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v36-transcribe-'));
  const allowed = path.join(base, 'audio');
  const workspace = path.join(base, 'workspace');
  await fs.mkdir(allowed); await fs.mkdir(workspace);
  const source = wav();
  await fs.writeFile(path.join(allowed, 'tone.wav'), source.bytes);
  await fs.writeFile(path.join(allowed, 'silence.wav'), wav(8, false).bytes);
  const oldRoots = process.env.HME_ALLOWED_AUDIO_DIRS;
  process.env.HME_ALLOWED_AUDIO_DIRS = allowed;
  t.after(async () => {
    if (oldRoots === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = oldRoots;
    await fs.rm(base, { recursive: true, force: true });
  });
  const service = new MusicService({ binary: '/bin/true', workspace, engineKind: 'lite' });
  t.after(() => service.close());
  const memory = await service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav',
    bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 },
  });
  assert.equal(memory.report_kind, 'audio_transcription');
  assert.equal(memory.human_audition_required, true);
  assert.equal(memory.workspace_artifact, undefined);
  await assert.rejects(fs.stat(path.join(workspace, 'transcriptions')), { code: 'ENOENT' });
  assert.equal(V2_TOOL_NAMES.length, 10);

  const learnedStyle = await service.invoke('music_style', {
    action: 'learn_audio', reference_path: 'ref://audio_0/tone.wav', save_as: 'learned.integration_style',
    overrides: { key_string: 'D minor', bpm: 120, meter: { numerator: 4, denominator: 4 } },
    allow_low_confidence_save: true,
  });
  const learnedForm = await service.invoke('music_style', {
    action: 'learn_form_audio', reference_path: 'ref://audio_0/tone.wav', save_as: 'learned.integration_form',
    allow_low_confidence_save: true,
  });
  assert.equal(learnedStyle.profile.key_hint, 'D');
  assert.equal(learnedStyle.profile.source, 'learned_audio');
  assert.equal(learnedForm.profile.source, 'learned_audio');
  assert.equal((await service.invoke('music_style', { action: 'list', source: 'learned_audio' })).count, 1);
  assert.equal((await service.invoke('music_style', { action: 'form_list', source: 'learned_audio' })).count, 1);
  const reloaded = new MusicService({ binary: '/bin/true', workspace, engineKind: 'lite' });
  t.after(() => reloaded.close());
  assert.equal((await reloaded.invoke('music_style', { action: 'get', style_id: 'learned.integration_style' })).profile.source, 'learned_audio');
  assert.equal((await reloaded.invoke('music_style', { action: 'form_get', form_id: 'learned.integration_form' })).form.source, 'learned_audio');
  const blueprint = await reloaded.invoke('music_style', {
    action: 'blueprint', style_id: learnedStyle.profile.style_id, form_id: learnedForm.profile.form_id,
  });
  assert.equal(blueprint.blueprint.form_id, learnedForm.profile.form_id);
  await assert.rejects(service.invoke('music_style', {
    action: 'learn_audio', reference_path: 'ref://audio_0/silence.wav', save_as: 'learned.silence',
  }), (error: any) => error.code === 'low_confidence_style_requires_review');
  await assert.rejects(service.invoke('music_style', {
    action: 'learn_form_audio', reference_path: 'ref://audio_0/silence.wav', save: true,
  }), { code: 'low_confidence_form_requires_review' });
  await assert.rejects(service.invoke('music_style', {
    action: 'learn_audio', reference_path: 'ref://audio_0/tone.wav',
    overrides: { meter: { numerator: 3, denominator: 8 } },
  }), { code: 'invalid_tool_arguments' });

  const published = await service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav',
    expected_sha256: memory.sha256, output_artifact: 'draft.mid', provider: 'deterministic_draft',
    bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 },
  });
  const midiBytes = await fs.readFile(path.join(workspace, published.workspace_artifact));
  const parsed = parseMidiBuffer(midiBytes);
  assert.equal(parsed.format, 1);
  const melody = parsed.tracks.find((track) => track.name === 'Melody');
  assert.ok(melody);
  assert.equal(melody.channel, 2);
  assert.ok(melody.notes.every((note) => note.pitch === 69 && note.velocity > 0));
  assert.equal((await fs.stat(path.join(workspace, published.workspace_artifact))).mode & 0o777, 0o600);
  assert.equal(published.midi_sha256, memory.midi_sha256);
  await assert.rejects(service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav', output_artifact: 'draft.mid',
  }), (error: any) => error.code === 'artifact_already_exists');
  const replacement = await service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav', output_artifact: 'draft.mid',
    overwrite: true, start_seconds: 1, end_seconds: 3, meter_hint: { numerator: 6, denominator: 8 },
  });
  assert.notEqual(replacement.midi_sha256, published.midi_sha256);
  const replacedMidi = parseMidiBuffer(await fs.readFile(path.join(workspace, replacement.workspace_artifact)));
  assert.equal(replacedMidi.numerator, 6);
  assert.equal(replacedMidi.denominator, 8);
  await assert.rejects(service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav', expected_sha256: '0'.repeat(64),
  }), (error: any) => error.code === 'audio_read_sha256_mismatch');
  await assert.rejects(service.invoke('music_analyze', {
    mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav', output_artifact: '../draft.mid',
  }), { code: 'transcription_filename_invalid' });
  const symlink = path.join(workspace, 'transcriptions', 'linked.mid');
  await fs.symlink(path.join(workspace, published.workspace_artifact), symlink);
  const sandbox = new Sandbox(workspace);
  const scope = sandbox.captureTranscriptionScope({ kind: 'reference', referencePath: 'ref://audio_0/tone.wav' });
  await assert.rejects(sandbox.publishTranscriptionMidi({
    scope, fileName: 'linked.mid', bytes: midiBytes, overwrite: true,
  }), (error: any) => error.code === 'transcription_artifact_unsafe');
  const outputDir = path.join(workspace, 'transcriptions');
  await fs.link(path.join(outputDir, 'draft.mid'), path.join(outputDir, 'hard.mid'));
  await assert.rejects(sandbox.publishTranscriptionMidi({
    scope, fileName: 'hard.mid', bytes: midiBytes, overwrite: true,
  }), { code: 'transcription_artifact_unsafe' });
  await assert.rejects(sandbox.publishTranscriptionMidi({
    scope, fileName: 'draft.mid', bytes: midiBytes, overwrite: true, soundRegistry: path.join(outputDir, 'draft.mid'),
  }), { code: 'transcription_artifact_unsafe' });
  assert.deepEqual((await fs.readdir(outputDir)).sort(), ['draft.mid', 'hard.mid', 'linked.mid']);

  const simultaneous = await Promise.allSettled([false, false].map((overwrite) => sandbox.publishTranscriptionMidi({
    scope, fileName: 'concurrent.mid', bytes: midiBytes, overwrite,
  })));
  assert.equal(simultaneous.filter((result) => result.status === 'fulfilled').length, 1);
  assert.ok(simultaneous.some((result) => result.status === 'rejected' && result.reason.code === 'artifact_already_exists'));

  const running = Promise.allSettled([
    service.invoke('music_analyze', { mode: 'audio_transcribe', reference_path: 'ref://audio_0/tone.wav', output_artifact: 'cancelled.mid' }),
    service.invoke('music_style', { action: 'learn_audio', reference_path: 'ref://audio_0/tone.wav', save_as: 'cancelled' }),
  ]);
  await assert.rejects(service.invoke('music_style', { action: 'learn_form_audio', reference_path: 'ref://audio_0/tone.wav' }),
    { code: 'audio_jobs_busy', retryable: true });
  await service.close();
  assert.ok((await running).every((result) => result.status === 'rejected' && result.reason.code === 'audio_read_cancelled'));
  await assert.rejects(fs.stat(path.join(outputDir, 'cancelled.mid')), { code: 'ENOENT' });
  await fs.rename(outputDir, outputDir + '-pinned');
  await fs.symlink(allowed, outputDir);
  await assert.rejects(sandbox.publishTranscriptionMidi({
    scope, fileName: 'redirected.mid', bytes: midiBytes, overwrite: false,
  }), { code: 'transcription_directory_unsafe' });
  await assert.rejects(fs.stat(path.join(allowed, 'redirected.mid')), { code: 'ENOENT' });
});

test('music_batch rejects nested audio operations before executing an earlier write', async (t) => {
  const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'mi-v36-batch-'));
  t.after(() => fs.rm(workspace, { recursive: true, force: true }));
  const service = new MusicService({ binary: '/bin/true', workspace, engineKind: 'lite' });
  t.after(() => service.close());
  for (const [name, field, value] of [
    ['music_analyze', 'mode', 'audio_read'], ['music_analyze', 'mode', 'audio_transcribe'],
    ['music_style', 'action', 'learn_audio'], ['music_style', 'action', 'learn_form_audio'],
  ]) {
    await assert.rejects(service.invoke('music_batch', { stop_on_error: false, steps: [
      { op: 'music_style', action: 'save', profile: { ...BUILTIN_STYLES[0], style_id: 'batch_write', source: 'user_saved' } },
      { tool: 'music_batch', steps: [{ name, [field]: value, reference_path: 'ref://audio_0/tone.wav' }] },
    ] }), { code: value + '_not_supported_in_batch' });
  }
  assert.equal(await fs.access(path.join(workspace, 'styles', 'library.json')).then(() => true, () => false), false);
});

test('transcription host checks provider notes and keeps accompaniment relative to the selection', async () => {
  const decoder = new AudioDecodeProcessRegistry();
  const audio = await ingestAudio({ bytes: wav().bytes, sha256: 'b'.repeat(64), extension: '.wav', source_ref: 'audio:test.wav' },
    decoder, { startSeconds: 2, endSeconds: 6 });
  const reading = await readAudio(audio, { meter_hint: { numerator: 6, denominator: 8 } });
  const registry = new TranscriptionRegistry();
  const signal = new AbortController().signal;
  reading.musical.tempo = { status: 'unknown', abstain_reason: 'test_constant_tempo', candidates: [] };
  reading.musical.bars = [
    { index: 0, start_seconds: 2.5, end_seconds: 4, chord: 'Dm', confidence: 0.9, energy: 0.5 },
    { index: 1, start_seconds: 4, end_seconds: 5.5, chord: 'N', confidence: 0, energy: 0.4 },
  ];
  reading.musical.groove = { status: 'estimated', swing_offset: 0, syncopation: 0, confidence: 0.8,
    onset_density_per_beat: 1, percussive_strength: 0.3 };
  const draft = await registry.transcribe(audio, reading, { signal, bpm_hint: 120 });
  const parsed = parseMidiBuffer(draft.midi);
  const harmony = parsed.tracks.find((track) => track.channel === 0);
  assert.deepEqual(harmony?.notes.map(({ pitch, start, length }) => [pitch, start, length]), [[62, 1, 3], [65, 1, 3], [69, 1, 3]]);
  assert.equal(parsed.tracks.find((track) => track.channel === 1)?.notes[0].pitch, 38);
  assert.equal(parsed.tracks.find((track) => track.channel === 9)?.is_drums, true);
  reading.musical.groove.percussive_strength = 0.29;
  const noDrums = await registry.transcribe(audio, reading, { signal, bpm_hint: 120 });
  assert.ok(noDrums.report.tracks.every((track) => track.channel !== 9));
  registry.register({
    id: 'invalid_note', version: '1', isAvailable: () => true,
    transcribe: async () => [{ name: 'Melody', role: 'melody', channel: 2, confidence: 1,
      notes: [{ pitch: 128, velocity: 100, start: 0, length: 1 }] }],
  });
  await assert.rejects(registry.transcribe(audio, reading, { provider: 'invalid_note', signal }),
    { code: 'invalid_transcription_provider_output' });
  await assert.rejects(registry.transcribe(audio, reading, { signal: AbortSignal.abort() }),
    { code: 'audio_transcription_cancelled' });
  await decoder.closeAll();
});



test('manual extended-meter grid takes precedence over a confident four-beat AMT tracker', async (t) => {
  const decoder = new AudioDecodeProcessRegistry();
  t.after(() => decoder.closeAll());
  const audio = await ingestAudio({ bytes: wav(12).bytes, sha256: 'a'.repeat(64), extension: '.wav',
    source_ref: 'audio:meter.wav' }, decoder);
  const registry = new TranscriptionRegistry();
  const track = { name: 'Melody', role: 'melody', channel: 2, confidence: 1 } as const;
  const meters: AudioMeter[] = [
    { numerator: 5, denominator: 4 }, { numerator: 7, denominator: 8 }, { numerator: 12, denominator: 8 },
  ];
  for (const meter of meters) {
    const quarters = meter.numerator * 4 / meter.denominator;
    const time = quarters / 2;
    const raw: RawSeconds = {
      mapping_version: 1, beat_source: 'beat_this',
      beats_sec: Array.from({ length: 24 }, (_, i) => ({ time_sec: i * 0.5 })),
      downbeats_sec: Array.from({ length: 6 }, (_, i) => ({ time_sec: i * 2 })),
      tracks: [{ ...track, notes: [{ pitch: 64, velocity: 90, start_sec: time, duration_sec: 0.25 }],
        cc: [{ time_sec: time, controller: 64, value: 127 }], pitch_bend: [{ time_sec: time, value: 0 }] }],
    };
    const provider = `tracker_${meter.numerator}_${meter.denominator}`;
    registry.register({ id: provider, version: '1', isAvailable: () => true, transcribe: async () => Object.assign(
      [{ ...track, notes: [{ pitch: 64, velocity: 90, start: quarters, length: 0.5 }] } satisfies TranscribedTrackData],
      { raw_seconds: raw },
    ) });
    if (meter.numerator === 7) {
      const tracked = gridFromTrackedBeats(raw, 0, 120, meter);
      assert.ok(tracked);
      assert.equal(normalizedBeatMapper(120, tracked)(1.75), 3.0625);
    }
    const { report, beatGrid, originalBars } = await readAudioWithBeatGrid(audio, { calibrated_bar_grid: { bpm: 120, meter } });
    const result = await registry.transcribe(audio, report, { provider, beatGrid, signal: new AbortController().signal });
    assert.equal(result.sourceBeatGrid, beatGrid);
    assert.deepEqual(result.report.meter, meter);
    assert.equal(result.report.bpm, 120);
    assert.equal(originalBars[1].start_seconds, time);
    assert.equal(result.tracks[0].notes[0].start, quarters);
    assert.equal(result.tracks[0].cc?.[0].beat, quarters);
    assert.equal(result.tracks[0].pitch_bend?.[0].beat, quarters);
    const midi = parseMidiBuffer(result.midi);
    assert.deepEqual([midi.numerator, midi.denominator, midi.tracks[0].notes[0].start],
      [meter.numerator, meter.denominator, quarters]);
    const plan = planTranscriptionImport(raw, { bpm: 100, numerator: 4, denominator: 4, sample_rate: 48000 }, {
      emptyLite: true, useTempoMap: true, insertBeat: 0, bpm: result.report.bpm, meter,
      grid: result.sourceBeatGrid, originSeconds: 0, sections: originalBars,
    });
    assert.deepEqual(plan.timeline?.tempo_map, [{ beat: 0, bpm: 120 }]);
    assert.equal(plan.sections[1].start_beat, quarters);
    assert.equal(plan.tracks[0].notes[0].start, quarters);
    assert.equal(plan.tracks[0].cc[0].beat, quarters);
    assert.equal(plan.tracks[0].pitch_bend[0].beat, quarters);
  }
});
