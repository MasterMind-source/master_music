import { gmSoundfont } from './fixtures/gm-soundfont.js';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { analyzeWavBuffer } from '../packages/core/analysis.js';
import type { SessionSummary } from '../packages/core/contracts.js';
import { parseMidiBuffer } from '../packages/core/midi-io.js';

const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
const sampleRate = 48000;

function wavHeader(frames: number): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + frames * 2, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(frames * 2, 40);
  return header;
}

function sample(frequency: number, duration: number, amplitude: number): Buffer {
  const frames = Math.round(duration * sampleRate);
  const pcm = Buffer.alloc(frames * 2);
  for (let frame = 0; frame < frames; frame++) {
    const envelope = Math.min(1, frame / 96, (frames - frame) / 480);
    const wave = Math.sin(2 * Math.PI * frequency * frame / sampleRate);
    pcm.writeInt16LE(Math.round(32767 * amplitude * envelope * wave), frame * 2);
  }
  return Buffer.concat([wavHeader(frames), pcm]);
}

async function startMcp(t: TestContext) {
  const engine = await fs.realpath(binary);
  const workspace = await fs.mkdtemp(path.resolve('.tmp-i17-'));
  const registry = path.join(workspace, 'sound_registry.json');
  const client = new Client({ name: 'i17-mixed-sound-pack', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', 'packages/mcp-server/index.ts'],
    env: { ...process.env, HME_BINARY: engine, HME_ENGINE_KIND: 'lite', HME_AUDIO_BACKEND: 'dummy',
      HME_SOUND_REGISTRY: registry, WORKSPACE: workspace, MUSIC_MCP_TOOL_PROFILE: 'v2' },
  });

  // Match the executable and the isolated registry to count the main engine and preview workers.
  async function enginePids() {
    const entries = await fs.readdir('/proc');
    const pids = await Promise.all(entries.filter((entry) => /^\d+$/.test(entry)).map(async (pid) => {
      try {
        if (await fs.readlink(`/proc/${pid}/exe`) !== engine) return undefined;
        const env = await fs.readFile(`/proc/${pid}/environ`, 'utf8');
        return env.split('\0').includes(`HME_SOUND_REGISTRY=${registry}`) ? pid : undefined;
      } catch (error) {
        if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          return undefined;
        }
        throw error;
      }
    }));
    return pids.filter((pid) => pid !== undefined);
  }

  t.after(async () => {
    try {
      await client.close();
      assert.deepEqual(await enginePids(), [], 'residual Lite processes after MCP shutdown');
    } finally {
      await fs.rm(workspace, { recursive: true, force: true });
    }
  });
  await client.connect(transport);

  async function call(tool: string, args: Record<string, unknown>, errorCode?: string): Promise<any> {
    const reply = await client.callTool({ name: tool, arguments: args });
    const result = reply.structuredContent as Record<string, unknown> | undefined;
    assert.equal(Boolean(reply.isError), errorCode !== undefined, JSON.stringify(reply));
    if (errorCode) assert.equal(result?.error_code, errorCode);
    return result;
  }
  const sound = (action: string, args: Record<string, unknown> = {}, errorCode?: string) =>
    call('music_sound', { action, ...args }, errorCode);
  return { workspace, client, call, sound, enginePids };
}

const kit = { sound_id: 'pack.kit', preset_id: 'wavkit.default', midi_channel: 9 };
const keys = { sound_id: 'pack.keys', preset_id: 'sfz.default', midi_channel: 0 };
const lead = { sound_id: 'pack.lead', preset_id: 'sf2.b0.p0', midi_channel: 0 };
const diagnostics = { fil_type: 1, offset: 1 };

test('I17 MCP renders and audits a mixed SF2, WavKit and SFZ Sound Pack with Lite', async (t) => {
  const controlSf2 = gmSoundfont();
  const { workspace, client, call, sound, enginePids } = await startMcp(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(({ name }) => name).sort(), [
    'music_analyze', 'music_arrange', 'music_audition_render', 'music_batch', 'music_inspect',
    'music_mix', 'music_project', 'music_revise', 'music_sound', 'music_style',
  ]);
  const mainPids = await enginePids();
  assert.equal(mainPids.length, 1);

  const packDir = path.join(workspace, 'mixed');
  await fs.mkdir(path.join(packDir, 'drums'), { recursive: true });
  await Promise.all([
    fs.copyFile(controlSf2, path.join(packDir, 'lead.sf2')),
    fs.writeFile(path.join(packDir, 'drums/a.wav'), sample(104, 0.26, 0.6)),
    fs.writeFile(path.join(packDir, 'drums/b.wav'), sample(149, 0.26, 0.48)),
    fs.writeFile(path.join(packDir, 'drums/kit.json'), JSON.stringify({
      name: 'I17 Kit', version: 1, zones: ['a.wav', 'b.wav'].map((file, index) => ({
        note: 36, sample: file, seq_length: 2, seq_position: index + 1, rr_group: 1,
      })),
    })),
    fs.writeFile(path.join(packDir, 'keys.wav'), sample(262, 1, 0.32)),
    fs.writeFile(path.join(packDir, 'keys.sfz'),
      '<global> fil_type=lpf_2p\n<region> sample=keys.wav lokey=36 hikey=84 pitch_keycenter=c4 offset=10\n'),
  ]);

  for (const [format, source, binding] of [
    ['wavkit', 'drums/kit.json', kit],
    ['sfz', 'keys.sfz', keys],
  ] as const) {
    const { resource } = await sound('register', {
      sound_id: `direct.${format}`, format, path: `mixed/${source}`,
    });
    assert.equal(resource.format, format);
    assert.equal(resource.validation, 'headers_only');
    assert.partialDeepStrictEqual(resource.presets[0], {
      preset_id: binding.preset_id, midi_channel: binding.midi_channel,
    });
    if (format === 'sfz') assert.deepEqual(resource.ignored_opcodes, diagnostics);
  }

  await fs.writeFile(path.join(packDir, 'sound_pack.json'), JSON.stringify({
    pack_id: 'i17-mixed',
    sounds: [
      { sound_id: lead.sound_id, path: 'lead.sf2', format: 'sf2' },
      { sound_id: kit.sound_id, path: 'drums', format: 'wavkit' },
      { sound_id: keys.sound_id, path: 'keys.sfz', format: 'sfz' },
    ],
    roles: {
      lead: { ...lead, default_gain_db: -12 },
      drums: { sound_id: kit.sound_id, default_gain_db: -12 },
      harmony: { sound_id: keys.sound_id, default_gain_db: -12 },
    },
  }));
  const imported = await sound('pack_import', { path: 'mixed' });
  assert.deepEqual(imported.created_sound_ids, [lead.sound_id, kit.sound_id, keys.sound_id]);
  for (const [role, binding] of Object.entries({ lead, drums: kit, harmony: keys })) {
    assert.partialDeepStrictEqual(imported.pack.roles[role], binding);
  }

  const catalog = await sound('catalog');
  assert.deepEqual(catalog.resources.find(({ sound_id }: { sound_id: string }) =>
    sound_id === keys.sound_id).ignored_opcodes, diagnostics);
  const sfzSearch = await sound('search', { format: 'sfz', query: keys.sound_id });
  assert.equal(sfzSearch.match_count, 1);
  assert.deepEqual(sfzSearch.matches[0].ignored_opcodes, diagnostics);

  await call('music_project', { action: 'create', name: 'I17 Mixed Pack' });
  const setup = await call('music_arrange', {
    action: 'setup_from_blueprint', style_id: 'pop_ballad', total_bars: 8, roles: ['lead', 'drums', 'harmony'],
  });
  const ids = new Map<string, string>(setup.tracks.map(({ role, track_id }: { role: string; track_id: string }) =>
    [role, track_id]));
  const roles = [
    { role: 'lead', track_id: ids.get('lead')!, binding: lead },
    { role: 'drums', track_id: ids.get('drums')!, binding: kit },
    { role: 'harmony', track_id: ids.get('harmony')!, binding: keys },
  ];
  for (const [format, track_id, binding] of [
    ['wavkit', ids.get('drums')!, kit],
    ['sfz', ids.get('harmony')!, keys],
  ] as const) {
    const sound_id = `direct.${format}`;
    const bound = await sound('bind', { track_id, sound_id, preset_id: binding.preset_id });
    assert.partialDeepStrictEqual(bound.binding, { ...binding, sound_id });
    const preview = await sound('preview', { sound_id, artifact: `previews/${format}.wav` });
    assert.partialDeepStrictEqual(preview.binding, { ...binding, sound_id });
    const audio = analyzeWavBuffer(await fs.readFile(path.join(workspace, preview.artifact)));
    assert.equal(audio.non_silent, true);
    assert.equal(audio.clipped_samples, 0);
  }
  assert.deepEqual(await enginePids(), mainPids, 'preview workers exited');

  const trackIds = roles.map(({ track_id }) => track_id);
  const applied = await sound('pack_apply', {
    pack_id: 'i17-mixed', apply_default_mix: true,
    track_role_map: Object.fromEntries(roles.map(({ role, track_id }) => [track_id, role])),
  });
  assert.deepEqual([...applied.track_ids].sort(), [...trackIds].sort());
  const summary: SessionSummary = await call('music_inspect', { view: 'summary' });
  for (const { role, track_id, binding } of roles) {
    const track = summary.tracks.find((item) => item.track_id === track_id);
    assert.equal(track?.role, role);
    assert.partialDeepStrictEqual(track?.sound_binding, binding);
    assert.equal(track?.mix?.volume_db, -12);
  }

  const calibration = await sound('calibrate', { track_ids: trackIds, duration_seconds: 0.5 });
  assert.equal(calibration.probe_count, 3);
  for (const { track_id, binding } of roles) {
    const probe = calibration.probes.find(({ track_ids }: { track_ids: string[] }) => track_ids.includes(track_id));
    assert.equal(probe.error_code, undefined, JSON.stringify(probe));
    assert.partialDeepStrictEqual(probe.effective_binding, binding);
    assert.equal(probe.used_fallback, false);
    assert.ok(probe.measured_rms_dbfs > -60, JSON.stringify(probe));
    assert.ok(probe.measured_peak_dbfs < 0, JSON.stringify(probe));
  }
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_calibration')), []);
  assert.deepEqual(await enginePids(), mainPids, 'calibration workers exited');

  const range = { start_bar: 0, end_bar: setup.blueprint.total_bars };
  await call('music_arrange', {
    action: 'edit_midi', track_id: ids.get('lead'),
    notes: Array.from({ length: range.end_bar }, (_, bar) => ({
      pitch: 72, start: bar * 4, length: 1.5, velocity: 80, channel: 0,
    })),
  });
  const stage = await call('music_arrange', {
    action: 'apply_arranger_stage', arranger_id: 'generic_seam', stage: 'accompaniment', ...range,
    operation_id: 'i17-accompaniment', expected_revision: (await call('music_inspect', { view: 'summary' })).revision,
  });
  assert.equal(stage.status, 'succeeded');
  assert.equal(stage.tracks_updated.length, 2);
  assert.ok(stage.omitted_unmapped_accents.some(({ track_id, count }: { track_id: string; count: number }) =>
    track_id === ids.get('drums') && count > 0));

  const artifact = 'artifacts/mixed.wav';
  const wav = await call('music_audition_render', { action: 'export_wav', artifact, ...range });
  const audio = await call('music_analyze', { mode: 'audio', artifact });
  assert.equal(wav.non_silent, true);
  assert.equal(audio.non_silent, true);
  assert.equal(audio.clipped_samples, 0);

  const midi = await call('music_audition_render', { action: 'export_midi', artifact: 'artifacts/mixed.mid' });
  const projectDirs = (await fs.readdir(path.join(workspace, 'projects'), { withFileTypes: true }))
    .filter((entry) => entry.isDirectory());
  assert.equal(projectDirs.length, 1);
  const midiBytes = await fs.readFile(path.join(workspace, 'projects', projectDirs[0]!.name, midi.artifact));
  assert.equal(midiBytes.length, midi.bytes);
  const tracks = parseMidiBuffer(midiBytes).tracks.filter(({ notes }) => notes.length);
  assert.equal(tracks.length, 3);
  assert.equal(new Set(tracks.map(track => track.channel)).size, 3);
  for (const { role } of roles) {
    const track = tracks.find(({ name }) => name.toLowerCase() === role);
    assert.ok(track, role);
    assert.equal(track.channel === 9, role === 'drums');
    assert.ok([...track.notes, ...track.cc].every(({ channel }) => channel === track.channel), role);
    if (role === 'drums') assert.ok(track.notes.filter(({ pitch }) => pitch === 36).length > 1);
  }

  const audit = await call('music_analyze', { mode: 'stem_audit', track_ids: trackIds, ...range });
  assert.equal(audit.passed, true, JSON.stringify(audit));
  assert.equal(audit.stems.length, 3);
  assert.equal(audit.master_audio.sha256, wav.sha256);
  for (const { track_id, binding } of roles) {
    const stem = audit.stems.find((item: { track_id: string }) => item.track_id === track_id);
    assert.partialDeepStrictEqual(stem.sound_binding, binding);
    assert.equal(stem.status, 'audible', JSON.stringify(stem));
    assert.ok(stem.peak_dbfs < 0, JSON.stringify(stem));
  }
  assert.deepEqual(await fs.readdir(path.join(workspace, '.tmp_stem_audit')), []);
  assert.deepEqual(await enginePids(), mainPids);
  t.diagnostic(`Master peak ${audio.peak_dbfs} dBFS, 0 clipped samples, 3 audible stems`);
});

test('I17 MCP returns a structured Lite resource budget error without host paths', async (t) => {
  const { workspace, call, sound, enginePids } = await startMcp(t);
  // One frame over the instrument's 512 MiB decoded stereo budget. The WAV data is sparse.
  const limit = 512 * 1024 * 1024;
  const frames = limit / 8 + 1;
  const wavFile = path.join(workspace, 'oversize.wav');
  await fs.writeFile(wavFile, wavHeader(frames));
  await fs.truncate(wavFile, 44 + frames * 2);
  await fs.writeFile(path.join(workspace, 'oversize.sfz'), '<region> sample=oversize.wav key=c4\n');
  await sound('register', { sound_id: 'oversize', path: 'oversize.sfz', format: 'sfz' });

  await call('music_project', { action: 'create', name: 'I17 Budget' });
  const mainPids = await enginePids();
  assert.equal(mainPids.length, 1);
  const artifact = 'previews/oversize.wav';
  const failure = await sound('preview', { sound_id: 'oversize', artifact }, 'resource_budget_exceeded');
  assert.deepEqual(failure, {
    status: 'failed',
    error_code: 'resource_budget_exceeded',
    error_category: 'invalid_input',
    retryable: false,
    recovery_hint: 'reduce_sound_residency_or_release_concurrent_renders',
    details: { scope: 'instrument', limit_bytes: limit, requested_bytes: frames * 8 },
  });
  await assert.rejects(fs.stat(path.join(workspace, artifact)), { code: 'ENOENT' });
  assert.deepEqual(await enginePids(), mainPids, 'failed preview worker exited');
});
