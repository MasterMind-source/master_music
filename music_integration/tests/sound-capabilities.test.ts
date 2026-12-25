import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { SoundCapabilityIndex } from '../packages/core/sound-capabilities.js';
import type { EngineAdapter } from '../packages/core/engine-adapter.js';
import { MusicService } from '../packages/mcp-server/tools.js';

function note(pitch: number, velocity = 84, start = 0) {
  return { pitch, start, length: 1, velocity };
}

function sample(silent = false) {
  const frames = 4096;
  const wav = Buffer.alloc(44 + 2 * frames);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(2 * frames, 40);
  if (!silent) {
    for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(6000 * Math.sin(i / 32)), 44 + i * 2);
  }
  return wav;
}

test('sound capabilities uses the bound asset, isolates notes, and invalidates measured evidence after replacement', async t => {
  const workspace = await fs.mkdtemp(path.resolve('.tmp-sound-index-'));
  const service = new MusicService({
    binary: process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine'),
    workspace, backend: 'dummy', engineKind: 'lite',
  });
  t.after(async () => {
    try { await service.close(); } finally { await fs.rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  const engineCalls: { known_version?: string; probes?: unknown[] }[] = [];
  const call = service.adapter.call.bind(service.adapter);
  t.mock.method(service.adapter, 'call', (...args: Parameters<EngineAdapter['call']>) => {
    if (args[0] === 'sound_mapping') engineCalls.push(args[1]);
    return call(...args);
  });
  await service.invoke('music_project', { action: 'create', name: 'Bound notes' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Probe' });
  const sf2 = { sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.alto_sax' };
  await service.invoke('music_sound', { action: 'bind', track_id, ...sf2 });
  const revision = service.adapter.getRevision();
  const get = (args: object = {}) => service.invoke('music_sound', {
    action: 'capabilities', track_id, expected_revision: service.adapter.getRevision(), ...args,
  });
  const sax = await get({ probes: [{ pitch: 84, velocity: 84 }, { pitch: 85, velocity: 84 }] });
  assert.deepEqual(sax.measurements.map((m: { status: string }) => m.status), ['measured_audible', 'measured_silent']);
  assert.equal(sax.mapping_type, 'pitched');
  assert.equal(sax.revision, revision);
  await assert.rejects(get({ expected_revision: revision - 1 }), { code: 'stale_expected_revision' });
  await assert.rejects(service.invoke('music_arrange', {
    action: 'edit_midi', track_id, notes: [note(84), note(85)], expected_revision: revision,
  }), { code: 'sound_candidates_unmapped' });
  assert.equal(service.adapter.getRevision(), revision);
  await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: [note(84)] });
  await service.invoke('music_mix', { action: 'update', track_id, mute: true, volume_db: -120 });
  assert.equal((await get({ start_bar: 0, end_bar: 1 })).anomaly_count, 0);
  const wave = path.join(workspace, 'tone.wav');
  await fs.writeFile(wave, sample());
  await fs.writeFile(path.join(workspace, 'gaps.sfz'), [
    '<region> sample=tone.wav key=60 lovel=1 hivel=64',
    '<region> sample=tone.wav key=62 lovel=65 hivel=127',
  ].join('\n'));
  await service.invoke('music_sound', { action: 'register', sound_id: 'fixture.gaps', format: 'sfz', path: 'gaps.sfz' });
  await service.invoke('music_sound', { action: 'bind', track_id, sound_id: 'fixture.gaps', preset_id: 'sfz.default' });
  const probes = [{ pitch: 60, velocity: 50 }, { pitch: 60, velocity: 90 }, { pitch: 62, velocity: 90 }];
  const gaps = await get({ start_bar: 0, end_bar: 1, probes });
  assert.equal(gaps.anomaly_count, 1);
  assert.equal(gaps.examples[0].pitch, 84);
  assert.deepEqual(gaps.velocity_layers, [
    { velocity: [1, 64], pitch_ranges: [[60, 60]] }, { velocity: [65, 127], pitch_ranges: [[62, 62]] },
  ]);
  assert.deepEqual(gaps.measurements.slice(0, 3).map((m: { status: string }) => m.status),
    ['measured_audible', 'measured_silent', 'measured_audible']);
  assert.deepEqual(Object.keys(gaps.key_labels), ['60', '62']);
  assert.equal(gaps.probe_schema_version, 1);
  assert.ok(Number.isFinite(gaps.measurements[0].k_weighted_lufs));
  assert.ok(Number.isFinite(gaps.measurements[0].spectral_centroid_hz));
  assert.ok(Number.isFinite(gaps.measurements[0].rms_dbfs));
  assert.equal(Object.keys(gaps.measurements[0].spectrum_bands).length, 6);
  assert.equal(gaps.measurements[3].pitch, 84);
  const cachedFrom = engineCalls.length;
  assert.deepEqual(await get({ start_bar: 0, end_bar: 1, probes }), gaps);
  assert.equal(engineCalls.length, cachedFrom + 1);
  assert.ok(engineCalls[cachedFrom].known_version);
  assert.equal(engineCalls[cachedFrom].probes, undefined);
  const differentProbes = [{ pitch: 60, velocity: 51 }, { pitch: 61, velocity: 50 }];
  await get({ probes: differentProbes });
  assert.deepEqual(engineCalls.at(-1)?.probes, differentProbes.map(probe => ({ ...probe, channel: undefined })));
  assert.equal(service.adapter.getRevision(), gaps.revision);
  assert.deepEqual((await get()).key_labels, gaps.key_labels);
  await fs.writeFile(wave, sample(true));
  const changed = await get({ probes: probes.slice(0, 1) });
  assert.deepEqual(changed.measurements, []);
  assert.equal(changed.mapping_status, 'unknown');
  await service.invoke('music_sound', { action: 'register', sound_id: 'fixture.gaps',
    format: 'sfz', path: 'gaps.sfz', overwrite: true });
  const replaced = await get({ probes: probes.slice(0, 1) });
  assert.equal(replaced.measurements[0].status, 'measured_silent');
  assert.equal(replaced.revision, gaps.revision);
  const drums = await service.invoke('music_sound', { action: 'capabilities',
    sound_id: sf2.sound_id, preset_id: 'gm.drums_standard' });
  assert.equal(drums.mapping_type, 'discrete');
  assert.ok(drums.velocity_layers.some((layer: { keys: number[] }) => layer.keys.includes(36) && !layer.keys.includes(0)));
  const unknown = await service.invoke('music_sound', {
    action: 'capabilities', sound_id: 'unregistered', preset_id: 'unknown',
  });
  assert.equal(unknown.mapping_status, 'unknown');
});

test('probe cache separates bindings and channels and renders only the probes reported', async () => {
  const rendered: object[][] = [];
  let version = 'v1';
  let replaceOnNextProbe = false;
  const engine = {
    supportsSoundMapping: () => true,
    async call(_op: string, { known_version, probes }: {
      known_version?: string; probes?: { pitch: number; velocity: number; channel?: number }[];
    }) {
      if (probes) {
        rendered.push(probes);
        if (replaceOnNextProbe) {
          replaceOnNextProbe = false;
          version = 'v2';
        }
      }
      return {
        resource_version: version, mapping_type: 'pitched', evidence: 'sampler_zones',
        ...(known_version !== version && { ranges: [[60, 60, 1, 127]] }),
        ...(probes && { measurements: probes.map(probe => ({ ...probe, peak: 0, status: 'measured_silent' })) }),
      };
    },
  } as unknown as EngineAdapter;
  const index = new SoundCapabilityIndex(engine);
  const binding = { sound_id: 'fixture', preset_id: 'default', midi_channel: 0 };
  const notes = Array.from({ length: 17 }, (_, i) => note(61 + i));
  const probes = [{ pitch: 60, velocity: 84, channel: 0 }];
  const first = await index.inspect(binding, notes, probes, true);
  assert.equal(first.measurements.length, 16);
  assert.equal(first.note_counts.unmapped, 2);
  assert.deepEqual(await index.inspect(binding, notes, probes, true), first);
  assert.deepEqual(rendered.map(group => group.length), [16]);
  await index.inspect(binding, [], [{ ...probes[0], channel: 9 }]);
  for (const changed of [{ midi_channel: 9 }, { preset_id: 'second' }, { sound_id: 'replacement' }]) {
    await index.inspect({ ...binding, ...changed }, [], probes);
  }
  assert.deepEqual(rendered.slice(1), [[{ ...probes[0], channel: 9 }], probes, probes, probes]);
  replaceOnNextProbe = true;
  const newProbe = { pitch: 61, velocity: 84, channel: 0 };
  const refreshed = await index.inspect(binding, [], [...probes, newProbe]);
  assert.deepEqual(rendered.slice(-2), [[newProbe], probes]);
  assert.equal(refreshed.measurements.length, 2);
});

test('scoped MIDI revision keeps boundary notes and supports one undo without replaying the write', async t => {
  const workspace = await fs.mkdtemp(path.resolve('.tmp-sound-undo-'));
  const service = new MusicService({
    binary: process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine'),
    workspace, backend: 'dummy', engineKind: 'lite',
  });
  t.after(async () => {
    try { await service.close(); } finally { await fs.rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'Revision' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Notes' });
  const original = [note(62, 82, 3.5), note(64, 90, 5), note(67, 80, 8)];
  await service.invoke('music_arrange', { action: 'edit_midi', track_id, notes: original,
    cc: [{ controller: 11, beat: 5, value: 70 }] });
  const summary = () => service.invoke('music_inspect', { view: 'summary', include_notes: true });
  const before = await summary();
  const args = { action: 'range_replace', track_id, start_bar: 1, end_bar: 2,
    notes: [note(66, 92, 5.5)], expected_revision: before.revision, operation_id: 'local-variation' };
  const change = await service.invoke('music_revise', args);
  assert.ok(change.undoable && change.protection_passed, JSON.stringify(change));
  const after = await summary();
  assert.deepEqual(after.tracks[0].notes.map((n: { pitch: number }) => n.pitch), [62, 66, 67]);
  assert.deepEqual(after.tracks[0].cc, before.tracks[0].cc);
  await service.invoke('music_revise', args);
  assert.equal(service.adapter.getRevision(), after.revision);
  await service.invoke('music_arrange', { action: 'desktop_edit', edit_action: 'undo', track_id,
    session_id: after.session_id, expected_revision: after.revision, operation_id: 'undo-variation', edit_steps: [] });
  const undone = await summary();
  assert.deepEqual(undone.tracks[0].notes, before.tracks[0].notes);
  assert.deepEqual(undone.tracks[0].cc, before.tracks[0].cc);
  const patch={ action:'desktop_edit',edit_action:'apply',track_id,session_id:undone.session_id,expected_revision:undone.revision };
  const n=undone.tracks[0].notes[1];
  const edit=(action?:string)=>service.invoke('music_arrange',{...patch,operation_id:action??'ambiguous',
    edit_steps:[{op:'clip_notes',clip_id:'@legacy',notes:[{...n,pitch:65,...(action ? {action} : {})}]}]});
  await assert.rejects(edit(),{code:'ambiguous_note_action'});
  assert.equal((await summary()).revision,undone.revision);
  await edit('update');
  const updated=await summary();
  assert.deepEqual(updated.tracks[0].notes.map((note:any)=>note.pitch),[62,65,67]);
  assert.deepEqual(updated.tracks[0].cc,undone.tracks[0].cc);
  await service.invoke('music_arrange',{...patch,edit_action:'undo',expected_revision:updated.revision,
    operation_id:'undo-id-patch',edit_steps:[]});
  assert.deepEqual((await summary()).tracks[0].notes,before.tracks[0].notes);
});

test('real stem windows distinguish silent samples from unknown attribution and respect meter changes',async t=>{
  const {inspectNoteWindows} = await import('../packages/core/analysis.js');
  const tl={bpm:100,numerator:3,denominator:4,sample_rate:48000};
  const win={start_beat:0,end_beat:1};
  const suspect=[{start_beat:0,pitch:80}];
  const silent=inspectNoteWindows(sample(true),tl,win,[note(80)],suspect);
  assert.equal(silent.below_threshold,1);
  assert.equal(silent.examples[0]!.mapping_suspect_pitch,80);
  const masked=inspectNoteWindows(sample(),tl,win,[note(80),note(70)],suspect);
  assert.equal(masked.windows,1);
  assert.equal(masked.below_threshold,0);
  assert.equal(masked.attribution,'stem_window_only');
  const workspace = await fs.mkdtemp(path.resolve('.tmp-meter-'));
  const service = new MusicService({ binary:process.env.HME_BINARY ?? path.resolve(import.meta.dirname,'../../music_engine/target/release/music-engine'),
    workspace, backend:'dummy', engineKind:'lite' });
  t.after(async()=>{try{await service.close();}finally{await fs.rm(workspace,{recursive:true,force:true});}});
  await service.start();
  await service.invoke('music_project',{action:'create',name:'Meter changes'});
  const set={action:'set_timeline',bpm:100,numerator:3,denominator:4,meter_map:[
    {beat:0,numerator:3,denominator:4},{beat:6,numerator:5,denominator:8}]};
  await assert.rejects(service.invoke('music_project',{...set,meter_map:set.meter_map.slice(1)}),{code:'invalid_meter_map'});
  await service.invoke('music_project',set);
  const summary=await service.invoke('music_inspect',{view:'summary'});
  assert.deepEqual(summary.timeline.meter_map,set.meter_map);
  const {track_id}=await service.invoke('music_arrange',{action:'create_track',name:'A',kind:'midi'});
  await assert.rejects(service.invoke('music_project',set),{code:'meter_map_requires_empty_lite_project'});
  await service.invoke('music_sound',{action:'bind',track_id,sound_id:'sf2.fluidr3_gm',preset_id:'gm.piano'});
  const written = await service.invoke('music_arrange', {
    action: 'edit_midi', track_id, notes: [note(65), note(70,80,1), note(64,80,6), note(69,80,7)],
  });
  assert.deepEqual(written.written_range, { start_bar: 0, end_bar: 3 });
  const motif_pair=[{track_id,start_bar:0,end_bar:1},{track_id,start_bar:2,end_bar:3}];
  const r=await service.invoke('music_analyze',{mode:'midi',motif_pair});
  assert.equal(r.motif_comparison.intervals,1);
  await assert.rejects(service.invoke('music_analyze',{mode:'midi',motif_pair,track_id}),{code:'motif_pair_requires_full_midi'});
  const stems=await service.invoke('music_analyze',{mode:'stem_audit',phrase_roles:{[track_id]:'lead'},start_bar:2,end_bar:3});
  assert.equal(stems.stems[0].role,'lead');
  assert.equal(stems.stems[0].note_evidence.windows,2);
  assert.equal(stems.stems[0].note_evidence.below_threshold,0);
  assert.equal(stems.revision,r.revision);
});

test('sound mapping caches bounded labels by resource version and projects only validated probe fields', async () => {
  let version = 'v1';
  const known: unknown[] = [];
  const bands = { sub: 0, low: 0.5, low_mid: 0.5, mid: 0, presence: 0, air: 0 };
  const engine = {
    supportsSoundMapping: () => true,
    async call(_op: string, { known_version, probes }: { known_version?: string; probes?: unknown[] }) {
      known.push(known_version);
      return {
        resource_version: version, mapping_type: 'discrete', evidence: 'sampler_zones',
        ...(known_version !== version && { probe_schema_version: version === 'v1' ? 1 : 2,
          key_labels: version === 'v1'
            ? Object.fromEntries(Array.from({ length: 70 }, (_, i) => [69 - i, ['Key ' + (69 - i)]]))
            : { 72: ['Replacement'] },
        }),
        ...(probes && { measurements: [
          { pitch: 60, velocity: 80, channel: null, peak: 0.25, status: 'measured_audible',
            rms_dbfs: -18, k_weighted_lufs: -17, spectral_centroid_hz: 230,
            spectrum_bands: { ...bands, debug: 1 }, internal_path: 'hidden' },
          { pitch: 61, velocity: 80, peak: 0, status: 'measured_silent',
            rms_dbfs: null, k_weighted_lufs: Infinity, spectral_centroid_hz: -8, spectrum_bands: { ...bands, air: 2 } },
        ] }),
      };
    },
  } as unknown as EngineAdapter;
  const index = new SoundCapabilityIndex(engine);
  const binding = { sound_id: 'fixture', preset_id: 'default' };
  const probes = [60, 61].map(pitch => ({ pitch, velocity: 80 }));
  const first = await index.inspect(binding, [], probes);
  assert.deepEqual(Object.keys(first.key_labels!), Array.from({ length: 64 }, (_, i) => String(i)));
  assert.equal(first.omitted_key_labels, 6);
  assert.equal(first.probe_schema_version, 1);
  assert.deepEqual(first.measurements, [
    { ...probes[0], channel: undefined, peak: 0.25, status: 'measured_audible',
      rms_dbfs: -18, k_weighted_lufs: -17, spectral_centroid_hz: 230, spectrum_bands: bands },
    { ...probes[1], channel: undefined, peak: 0, status: 'measured_silent', rms_dbfs: null },
  ]);
  assert.deepEqual(await index.inspect(binding, [], probes), first);
  version = 'v2';
  const next = await index.inspect(binding);
  assert.deepEqual(next.key_labels, { 72: ['Replacement'] });
  assert.equal(next.omitted_key_labels, undefined);
  assert.equal(next.probe_schema_version, 2);
  assert.deepEqual(known, [undefined, 'v1', 'v1', 'v1']);
});

test('v2 catalog resolves IDs before names and aliases, pages presets, and never rebinds by name', async t => {
  const { tmpdir } = await import('node:os');
  const workspace = await fs.mkdtemp(path.join(tmpdir(), 'catalog-v2-'));
  const service = new MusicService({
    binary: process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine'),
    workspace, backend: 'dummy', engineKind: 'lite',
  });
  t.after(async () => {
    try { await service.close(); } finally { await fs.rm(workspace, { recursive: true, force: true }); }
  });
  await service.start();
  const sound = (action: string, args: object = {}) => service.invoke('music_sound', { action, ...args });
  await fs.writeFile(path.join(workspace, 'a.wav'), sample());
  await fs.writeFile(path.join(workspace, 'a.sfz'), '<region> sample=a.wav key=60 vibrato_test=1');
  for (const sound_id of ['one', 'two']) {
    await sound('register', { sound_id, display_name: 'Bells', format: 'sfz', path: 'a.sfz', tags: ['brass'] });
  }
  const catalog = await sound('catalog');
  const gm = catalog.resources.find((resource: any) => resource.sound_id === 'sf2.fluidr3_gm');
  assert.ok(gm.presets.length > 32);
  assert.ok(gm.preset_index.length > 4);
  assert.equal(catalog.next_offset, undefined);
  assert.equal(catalog.search_hint, undefined);
  const page = await sound('search', { query: 'Bells', limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.next_offset, 1);
  assert.equal(page.ambiguous, true);
  assert.equal(page.fallback, false);
  assert.equal((await sound('search', { query: 'Bells', limit: 1, offset: 1 })).matches[0].sound_id, 'two');
  assert.equal(page.matches[0].opcode_report.ignored.vibrato_test, 1);
  const sha = page.matches[0].content_sha256;
  assert.match(sha, /^[a-f0-9]{64}$/);
  assert.equal((await sound('search', { query: sha })).resolution, 'relink');
  const presets = await sound('search', { query: 'sf2.fluidr3_gm', preset_offset: 25, preset_limit: 3 });
  assert.equal(presets.matches[0].matched_presets.length, 3);
  assert.equal(presets.matches[0].next_preset_offset, 28);
  assert.deepEqual(presets.matches[0].matched_presets, gm.presets.slice(25, 28));
  await service.invoke('music_project', { action: 'create', name: 'Catalog' });
  const { track_id } = await service.invoke('music_arrange', { action: 'create_track', kind: 'midi', name: 'Keys' });
  const bind = (sound_id: string) => sound('bind', { track_id, sound_id });
  await assert.rejects(bind('Bells'), (e: any) => e.code === 'ambiguous_sound' && e.details.candidates.length === 2);
  await assert.rejects(bind(sha), /confirm_sound_relink/);
  await assert.rejects(sound('preview', { sound_id: 'Bells' }), (e: any) =>
    e.code === 'ambiguous_sound' && e.details.candidates.length === 2);
  await assert.rejects(sound('preview', { sound_id: 'one', resource_digest: '0'.repeat(64) }), /missing_dependency/);
  await sound('update', { sound_id: 'one', display_name: 'two' });
  assert.equal((await sound('search', { query: 'two' })).matches[0].sound_id, 'two');
  const bound = await bind('Bells');
  assert.equal(bound.binding.sound_id, 'two');
  assert.equal(bound.fallback, true);
  await sound('update', { sound_id: 'two', display_name: 'Chime' });
  await assert.rejects(bind('Chime'), /explicit_sound_id_required/);
  const aliases = await sound('search', { query: 'Bells' });
  assert.equal(aliases.resolution, 'alias');
  assert.equal(aliases.candidates.length, 2);
  const summary = await service.invoke('music_inspect', { view: 'summary' });
  assert.equal(summary.schema_version, '2.0');
  assert.equal(summary.tracks[0].sound_binding.display_name, 'Bells');
  assert.ok(summary.catalog_revision > bound.binding.catalog_revision);
  const checkpoint = await service.invoke('music_project', { action: 'checkpoint_save', label: 'catalog' });
  const sid = service.adapter.getSessionId()!;
  const saved = await service.checkpoints.get(sid, checkpoint.checkpoint_id);
  assert.deepEqual(saved.summary.tracks[0]?.sound_binding, summary.tracks[0].sound_binding);
  await assert.rejects(service.checkpoints.save(sid, { ...summary, schema_version: 'future' }), /unsupported_schema_version/);
});
