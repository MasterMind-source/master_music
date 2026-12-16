import assert from 'node:assert/strict';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, mkdir, link, readFile, readlink, realpath, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import test from 'node:test';
import { IntegrationError } from '../packages/core/contracts.js';
import { AudioDecodeProcessRegistry, decodeCompressedAudio, ingestAudio, parseStrictWav } from '../packages/core/audio-ingest.js';
import { readAudio, readAudioWithBeatGrid, type AudioMeter } from '../packages/core/audio-reader.js';
import { Sandbox } from '../packages/core/sandbox.js';
import { MusicService, V2_TOOL_NAMES } from '../packages/mcp-server/tools.js';

const rate = 22050;
function wav(samples: Float32Array, channels = 1): Buffer {
  const pcm = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]! * 32767))), i * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22); header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
function goldenSamples(seconds: number, energetic = true): Float32Array {
  const samples = new Float32Array(rate * seconds);
  const progression = [[130.81, 164.81, 196], [196, 246.94, 392], [220, 261.63, 329.63], [174.61, 220, 349.23]];
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    const beat = t % 0.5;
    const bar = Math.floor(t / 2) % 4;
    const gain = energetic && t >= 8 ? 0.42 : 0.12;
    let value = progression[bar]!.reduce((sum, hz) => sum + Math.sin(2 * Math.PI * hz * t), 0) * gain / 3;
    if (beat < 0.035) value += Math.exp(-beat * 70) * (Math.floor(t * 2) % 2 ? 0.5 : 0.8) * (t >= 8 ? 1 : 0.3);
    samples[i] = value;
  }
  return samples;
}
function progressionSamples(progression: number[][], thirdGain = 1): Float32Array {
  return Float32Array.from({ length: rate * 16 }, (_, i) => {
    const t = i / rate;
    const bar = Math.floor(t / 2) % progression.length;
    // A quieter minor third and a full dominant third reproduce the misleading
    // average chroma while leaving audible, identifiable minor tonic/IV chords.
    const harmony = progression[bar].reduce((sum, midi, voice) => sum +
      Math.sin(2 * Math.PI * 440 * 2 ** ((midi - 69) / 12) * t) * (voice === 1 && bar !== 2 ? thirdGain : 1), 0);
    const beat = t % 0.5;
    return harmony * 0.12 / 3 + (beat < 0.035 ? Math.exp(-beat * 70) * (Math.floor(t * 2) % 4 === 0 ? 0.8 : 0.3) : 0);
  });
}
async function run(command: string, args: string[]) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { shell: false, stdio: 'ignore' });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('command_failed')));
  });
}
function snapshot(bytes: Buffer, source_ref = 'audio_0:golden.wav') {
  return { bytes, sha256: 'a'.repeat(64), extension: path.extname(source_ref), source_ref };
}
function getError(error: unknown, code: string) {
  assert.ok(error instanceof IntegrationError);
  assert.equal(error.code, code);
  return true;
}

test('audio snapshots bind authorization, symlink and hardlink checks to opened file descriptors', async (t) => {
  const base = await mkdtemp(path.join(await realpath(os.tmpdir()), 'mi-v35-fd-'));
  const roots = path.join(base, 'authorized');
  const workspace = path.join(base, 'workspace');
  const outside = path.join(base, 'outside');
  await Promise.all([mkdir(roots), mkdir(workspace), mkdir(outside)]);
  t.after(() => rm(base, { recursive: true, force: true }));
  const wavBytes = wav(new Float32Array(rate).fill(0.1));
  await writeFile(path.join(roots, 'sound.wav'), wavBytes);
  const old = process.env.HME_ALLOWED_AUDIO_DIRS;
  process.env.HME_ALLOWED_AUDIO_DIRS = roots;
  t.after(() => { if (old === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = old; });
  // Absolute audio references use slash separators on every platform.
  const ref = (file: string) => file.split(path.sep).join('/');
  const sandbox = new Sandbox(workspace, process.env.HME_BINARY);
  const authorized = await sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://audio_0/sound.wav' });
  await link(path.join(roots, 'sound.wav'), path.join(roots, 'hard.wav'));
  await symlink(path.join(roots, 'sound.wav'), path.join(roots, 'sym.wav'));
  await symlink(outside, path.join(roots, 'dir-link'), 'dir');
  await writeFile(path.join(outside, 'escape.wav'), wavBytes);
  await mkdir(path.join(workspace, 'references'));
  await writeFile(path.join(workspace, 'references', 'reference.wav'), wavBytes);
  assert.equal(authorized.sha256.length, 64);
  assert.equal(authorized.extension, '.wav');
  assert.match(authorized.source_ref, /^audio_0:/);
  assert.deepEqual((await sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://workspace_refs/reference.wav' })).bytes, wavBytes);
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://audio_0/sym.wav' }), (error) => getError(error, 'audio_read_source_unsafe'));
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://audio_0/dir-link/escape.wav' }), (error) => getError(error, 'audio_read_source_unsafe'));
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://audio_0/hard.wav' }), (error) => getError(error, 'audio_read_source_unsafe'));
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: ref(path.join(outside, 'escape.wav')) }), (error) => getError(error, 'audio_read_source_unauthorized'));
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://audio_0/../outside.wav' }), (error) => getError(error, 'audio_read_source_unsafe'));
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: 'ref://workspace_refs/reference.wav' }, 12), (error) => getError(error, 'audio_read_size_limit_exceeded'));
  const clean = path.join(roots, 'absolute.wav');
  await writeFile(clean, wavBytes);
  assert.equal((await sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: ref(clean) })).sha256, authorized.sha256);
  await truncate(clean, 100 * 1024 * 1024 + 1);
  await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: ref(clean) }),
    (error) => getError(error, 'audio_read_size_limit_exceeded'));
  const project = path.join(workspace, 'projects', 'active');
  const other = path.join(workspace, 'projects', 'other');
  await mkdir(project, { recursive: true });
  await mkdir(other);
  await writeFile(path.join(other, 'other.wav'), wavBytes);
  await symlink(other, path.join(project, 'linked'), 'dir');
  sandbox.register('active', project);
  for (const artifact of ['../other/other.wav', 'linked/other.wav', path.join(other, 'other.wav')]) {
    await assert.rejects(sandbox.readAuthorizedAudioSnapshot({ kind: 'artifact', sessionId: 'active', artifact }),
      (error) => getError(error, 'audio_read_source_unsafe'));
  }
  process.env.HME_ALLOWED_AUDIO_DIRS = [workspace, other, base, roots, roots].join(path.delimiter);
  const restrictive = new Sandbox(workspace, process.env.HME_BINARY);
  assert.deepEqual(restrictive.allowedAudioRoots().map(({ alias }) => alias), ['workspace_refs', 'audio_0']);
  await assert.rejects(restrictive.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: ref(path.join(other, 'other.wav')) }),
    (error) => getError(error, 'audio_read_source_unauthorized'));
  const longerPath = path.join(roots, 'x'.repeat(85) + (process.platform === 'win32' ? '\u200b.wav' : '\u001b.wav'));
  await writeFile(longerPath, wavBytes);
  const display = await sandbox.readAuthorizedAudioSnapshot({ kind: 'reference', referencePath: ref(longerPath) });
  assert.equal(display.source_ref.length, 80);
  assert.equal(display.extension, '.wav');
  assert.ok(!JSON.stringify(display).includes(base));
  assert.doesNotMatch(display.source_ref, /[\p{Cc}\p{Cf}]/u);
});

test('strict WAV parser rejects unsupported formats, non-finite samples and truncation', async () => {
  const good = wav(goldenSamples(4));
  assert.equal(parseStrictWav(good).frames, rate * 4);
  const floating = Buffer.alloc(48);
  floating.write('RIFF'); floating.writeUInt32LE(40, 4); floating.write('WAVE', 8); floating.write('fmt ', 12);
  floating.writeUInt32LE(16, 16); floating.writeUInt16LE(3, 20); floating.writeUInt16LE(1, 22);
  floating.writeUInt32LE(rate, 24); floating.writeUInt32LE(rate * 4, 28); floating.writeUInt16LE(4, 32);
  floating.writeUInt16LE(32, 34); floating.write('data', 36); floating.writeUInt32LE(4, 40); floating.writeFloatLE(Infinity, 44);
  const registry = new AudioDecodeProcessRegistry();
  await assert.rejects(ingestAudio(snapshot(floating), registry), (error) => getError(error, 'audio_wav_non_finite_sample'));
  await assert.rejects(ingestAudio(snapshot(good.subarray(0, good.length - 1)), registry), (error) => getError(error, 'audio_wav_truncated'));
  await assert.rejects(ingestAudio(snapshot(good, 'audio_0:wrong.mp3'), registry), (error) => getError(error, 'unsupported_audio_format'));
});

test('golden harmonic WAV reports tempo, C major, progression and rising energy', async () => {
  const registry = new AudioDecodeProcessRegistry();
  const source = snapshot(wav(goldenSamples(16)), 'audio_0:golden.wav');
  const audio = await ingestAudio(source, registry);
  const report = await readAudio(audio, { meter_hint: { numerator: 4, denominator: 4 } });
  assert.equal(report.report_kind, 'audio_reading');
  assert.equal(report.musical.tempo.status, 'estimated');
  assert.ok(Math.abs(report.musical.tempo.bpm - 120) <= 2, JSON.stringify(report.musical.tempo));
  assert.equal(report.musical.key.key_string, 'C major', JSON.stringify(report.musical.key));
  const barRows = report.musical.bars ?? [];
  assert.ok(barRows.some((bar) => bar.chord === 'C'));
  assert.ok(barRows.some((bar) => bar.chord === 'G'));
  assert.ok(barRows.some((bar) => bar.chord === 'Am'));
  assert.ok(barRows.some((bar) => bar.chord === 'F'));
  const quiet = barRows.filter((bar) => bar.start_seconds < 8).reduce((s, bar) => s + bar.energy, 0) / 4;
  const loud = barRows.filter((bar) => bar.start_seconds >= 8).reduce((s, bar) => s + bar.energy, 0) / 4;
  assert.ok(loud > quiet * 1.7);
  assert.equal(report.musical.sections.length, 2);
  assert.ok(report.musical.sections[1].energy > report.musical.sections[0].energy);
  assert.ok(barRows.some((bar) => bar.chord === 'Am' && bar.roman_numeral === 'vi'));
  assert.deepEqual(report, await readAudio(audio, { meter_hint: { numerator: 4, denominator: 4 } }));
});

test('harmonic minor chord evidence corrects a close parallel-major chroma decision before Roman labeling', async () => {
  const registry = new AudioDecodeProcessRegistry();
  const audio = await ingestAudio(snapshot(wav(progressionSamples([
    [48, 51, 55], [53, 56, 60], [55, 59, 62], [48, 51, 55],
  ], 0.45))), registry);
  const options = { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } } as const;
  const report = await readAudio(audio, options);
  assert.equal(report.analyzer_version, 'v3.5.2');
  assert.equal(report.musical.key.key_string, 'C minor', JSON.stringify(report.musical.key));
  assert.equal(report.musical.key.candidates[0].key_string, 'C minor');
  const romans = new Map([['Cm', 'i'], ['Fm', 'iv'], ['G', 'V']]);
  for (const [chord, roman] of romans) {
    assert.ok(report.musical.bars?.some((bar) => bar.chord === chord && bar.roman_numeral === roman));
  }
  for (const bar of report.musical.bars ?? []) {
    if (bar.roman_numeral !== undefined) assert.equal(bar.roman_numeral, romans.get(bar.chord));
  }
  assert.deepEqual((await readAudio(audio, { ...options, detail_level: 'compact' })).musical.key, report.musical.key);
});

test('clear C major, E harmonic minor and A natural minor retain their keys', async () => {
  for (const [expected, progression] of [
    ['C major', [[48, 52, 55], [55, 59, 62], [57, 60, 64], [53, 57, 60]]],
    ['E minor', [[52, 55, 59], [57, 60, 64], [59, 63, 66], [52, 55, 59]]],
    ['A minor', [[57, 60, 64], [62, 65, 69], [64, 67, 71], [57, 60, 64]]],
  ] as const) {
    const audio = await ingestAudio(snapshot(wav(progressionSamples(progression.map((notes) => [...notes])))), new AudioDecodeProcessRegistry());
    const report = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
    assert.equal(report.musical.key.key_string, expected, JSON.stringify(report.musical.key));
  }
});

test('relative-minor calibration uses clear tonic/subdominant evidence and relabels every Roman numeral', async () => {
  const audio = await ingestAudio(snapshot(wav(progressionSamples([
    [60, 64, 67], [67, 71, 74], [62, 65, 69], [57, 60, 64],
  ]))), new AudioDecodeProcessRegistry());
  const report = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  assert.equal(report.musical.key.key_string, 'A minor', JSON.stringify(report.musical.key));
  const romans = new Map([['C', 'bIII'], ['G', 'bVII'], ['Dm', 'iv'], ['Am', 'i']]);
  for (const bar of report.musical.bars ?? []) assert.equal(bar.roman_numeral, romans.get(bar.chord));
});

test('ambiguous or sparse minor-chord evidence leaves the static key unchanged', async () => {
  const audio = await ingestAudio(snapshot(wav(progressionSamples([
    [48, 51, 55], [53, 56, 60], [55, 59, 62], [48, 51, 55],
  ], 0.15))), new AudioDecodeProcessRegistry());
  const report = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  assert.ok(!report.musical.bars?.some((bar) => bar.chord === 'Cm' && bar.confidence >= 0.5));
  assert.equal(report.musical.key.key_string, 'C major', JSON.stringify(report.musical.key));
});

test('silence abstains, and isolated reference reads work without an open project session', async (t) => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'mi-v35-mcp-'));
  const allowed = path.join(base, 'audio');
  const workspace = path.join(base, 'workspace');
  await Promise.all([mkdir(allowed), mkdir(workspace)]);
  const pathToAudio = path.join(allowed, 'silence.wav');
  await writeFile(pathToAudio, wav(new Float32Array(rate * 5)));
  const oldRoots = process.env.HME_ALLOWED_AUDIO_DIRS;
  const oldKind = process.env.HME_ENGINE_KIND;
  const oldRegistry = process.env.HME_SOUND_REGISTRY;
  process.env.HME_ALLOWED_AUDIO_DIRS = allowed;
  process.env.HME_ENGINE_KIND = 'lite';
  process.env.HME_SOUND_REGISTRY = path.join(workspace, 'registry.json');
  t.after(async () => {
    if (oldRoots === undefined) delete process.env.HME_ALLOWED_AUDIO_DIRS; else process.env.HME_ALLOWED_AUDIO_DIRS = oldRoots;
    if (oldKind === undefined) delete process.env.HME_ENGINE_KIND; else process.env.HME_ENGINE_KIND = oldKind;
    if (oldRegistry === undefined) delete process.env.HME_SOUND_REGISTRY; else process.env.HME_SOUND_REGISTRY = oldRegistry;
    await rm(base, { recursive: true, force: true });
  });
  const service = new MusicService({ binary: path.resolve('music-engine'), workspace, engineKind: 'lite' });
  t.after(() => service.close());
  const report = await service.invoke('music_analyze', { mode: 'audio_read', reference_path: 'ref://audio_0/silence.wav' });
  assert.equal(report.musical.tempo.status, 'unknown');
  assert.equal(report.musical.key.status, 'unknown');
  assert.ok(!JSON.stringify(report).includes(base));
  assert.equal(V2_TOOL_NAMES.length, 10);
  await assert.rejects(service.invoke('music_analyze', { mode: 'audio_read' }), (error) => getError(error, 'audio_read_source_conflict'));
  await assert.rejects(service.invoke('music_analyze', { mode: 'audio_read', artifact: 'x.wav', reference_path: 'x' }), (error) => getError(error, 'audio_read_source_conflict'));
  await assert.rejects(service.invoke('music_analyze', { mode: 'audio_read', session_id: 'old', reference_path: 'ref://audio_0/silence.wav' }), (error) => getError(error, 'audio_read_reference_forbids_session'));
  await assert.rejects(service.invoke('music_batch', {
    steps: [{ op: 'music_analyze', mode: 'audio_read', reference_path: 'ref://audio_0/silence.wav' }],
  }), (error) => getError(error, 'audio_read_not_supported_in_batch'));
});

test('compressed MP3/FLAC/M4A/OGG round trips preserve audio reading and source metadata', async (t) => {
  await run('ffmpeg', ['-version']);
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mi-v35-codec-'));
  const registry = new AudioDecodeProcessRegistry();
  t.after(async () => { await registry.closeAll(); await rm(directory, { recursive: true, force: true }); });
  const golden = path.join(directory, 'golden.wav');
  const goldenBytes = wav(goldenSamples(16));
  await writeFile(golden, goldenBytes);
  const options = { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } } as const;
  const expected = await readAudio(await ingestAudio(snapshot(goldenBytes), registry), options);
  for (const [format, args] of [
    ['mp3', ['-codec:a', 'libmp3lame', '-b:a', '192k']], ['flac', ['-codec:a', 'flac']],
    ['m4a', ['-codec:a', 'aac']], ['ogg', ['-codec:a', 'libvorbis']],
  ] as const) {
    const output = path.join(directory, `golden.${format}`);
    await run('ffmpeg', ['-v', 'error', '-y', '-i', golden, ...args, output]);
    const bytes = await readFile(output);
    const compressed = await ingestAudio({ bytes, extension: `.${format}`, source_ref: `audio_0:golden.${format}`, sha256: 'b'.repeat(64) }, registry);
    const report = await readAudio(compressed, options);
    assert.equal(report.source_format, format);
    assert.equal(report.facts.source_sample_rate, rate);
    assert.equal(report.facts.source_channels, 1);
    assert.ok(Math.abs(report.source_duration_seconds! - 16) < 0.15, format);
    assert.equal(report.musical.key.key_string, expected.musical.key.key_string, format);
    assert.equal(report.musical.tempo.status, 'estimated', format);
    assert.ok(Math.abs(report.musical.tempo.bpm - 120) <= 2, format);
    // ffmpeg's mono-to-stereo matrix may attenuate each duplicated channel by 3 dB.
    assert.ok(Math.abs(report.facts.rms_dbfs - expected.facts.rms_dbfs) < 3.8, format);
  }
});

test('music_analyze ignores attached MJPEG/PNG covers and preserves the audio-only MP3/FLAC/M4A/OGG reading', async (t) => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'mi-v351-covers-'));
  const references = path.join(directory, 'references');
  await mkdir(references);
  const service = new MusicService({ binary: path.resolve('music-engine'), workspace: directory, engineKind: 'lite',
    soundRegistryPath: path.join(directory, 'registry.json') });
  t.after(async () => { await service.close(); await rm(directory, { recursive: true, force: true }); });
  const source = path.join(directory, 'golden.wav');
  await writeFile(source, wav(goldenSamples(16)));
  for (const [extension, codec] of [['jpg', 'mjpeg'], ['png', 'png']] as const) {
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=32x32',
      '-frames:v', '1', '-threads', '1', '-c:v', codec, path.join(directory, `cover.${extension}`)]);
  }
  const analyze = (filename: string) => service.invoke('music_analyze', { mode: 'audio_read',
    reference_path: `ref://workspace_refs/${filename}`, bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  for (const [format, codec] of [['mp3', 'libmp3lame'], ['flac', 'flac'], ['m4a', 'aac'], ['ogg', 'libvorbis']] as const) {
    const plain = path.join(references, `plain.${format}`);
    await run('ffmpeg', ['-v', 'error', '-y', '-i', source, '-c:a', codec, plain]);
    const expected = await analyze(`plain.${format}`);
    for (const [extension, videoCodec] of [['jpg', 'mjpeg'], ['png', 'png']] as const) {
      const cover = path.join(directory, `cover.${extension}`);
      const name = `covered-${extension}.${format}`;
      const output = path.join(references, name);
      if (format === 'ogg') {
        // Ogg Vorbis stores covers as a base64 FLAC picture metadata block.
        const image = await readFile(cover);
        const mime = Buffer.from(`image/${extension === 'jpg' ? 'jpeg' : 'png'}`);
        const picture = Buffer.alloc(32 + mime.length + image.length);
        picture.writeUInt32BE(3, 0); picture.writeUInt32BE(mime.length, 4); mime.copy(picture, 8);
        picture.writeUInt32BE(32, 12 + mime.length); picture.writeUInt32BE(32, 16 + mime.length);
        picture.writeUInt32BE(24, 20 + mime.length); picture.writeUInt32BE(image.length, 28 + mime.length);
        image.copy(picture, 32 + mime.length);
        await run('ffmpeg', ['-v', 'error', '-y', '-i', plain, '-map', '0:a:0', '-c:a', 'copy',
          '-metadata', `METADATA_BLOCK_PICTURE=${picture.toString('base64')}`, output]);
      } else {
        await run('ffmpeg', ['-v', 'error', '-y', '-i', plain, '-i', cover, '-map', '0:a:0', '-map', '1:v:0',
          '-c', 'copy', '-disposition:v:0', 'attached_pic', output]);
      }
      const streams = await new Promise<Array<{ codec_name: string; disposition: { attached_pic: number } }>>((resolve, reject) => {
        execFile('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', output],
          (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout).streams));
      });
      assert.ok(streams.some((stream) => stream.codec_name === videoCodec && stream.disposition.attached_pic === 1), name);
      const actual = await analyze(name);
      assert.deepEqual(actual.musical, expected.musical, name);
      assert.deepEqual(actual.facts, expected.facts, name);
      assert.equal(actual.source_duration_seconds, expected.source_duration_seconds, name);
    }
  }
});

test('picture-only/video-only inputs and unsupported audio codecs are safely rejected', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mi-v351-no-audio-'));
  const registry = new AudioDecodeProcessRegistry();
  t.after(async () => { await registry.closeAll(); await rm(directory, { recursive: true, force: true }); });
  for (const [name, codec] of [['picture.m4a', 'mjpeg'], ['video.m4a', 'mpeg4']] as const) {
    const filename = path.join(directory, name);
    await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=32x32:d=1',
      '-an', '-c:v', codec, '-threads', '1', '-f', 'mp4', filename]);
    const bytes = await readFile(filename);
    await assert.rejects(ingestAudio(snapshot(bytes, `audio_0:${name}`), registry), (error) => getError(error, 'audio_decode_failed'));
    await assert.rejects(ingestAudio(snapshot(bytes, 'audio_0:fake.mp3'), registry), (error) => getError(error, 'unsupported_audio_format'));
  }
  const wrongCodec = path.join(directory, 'mp3-in-m4a.m4a');
  await run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
    '-c:a', 'libmp3lame', '-f', 'mp4', wrongCodec]);
  await assert.rejects(ingestAudio(snapshot(await readFile(wrongCodec), 'audio_0:wrong.m4a'), registry),
    (error) => getError(error, 'audio_decode_failed'));
});

test('non-tonal drums can carry a pulse while key and chords abstain', async () => {
  let state = 12345;
  const samples = Float32Array.from({ length: rate * 16 }, (_, i) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const phase = i / rate % 0.5;
    return (state / 2 ** 32 - 0.5) * Math.exp(-phase * 44);
  });
  const report = await readAudio(await ingestAudio(snapshot(wav(samples)), new AudioDecodeProcessRegistry()));
  assert.equal(report.musical.key.status, 'unknown');
  assert.equal(report.musical.tempo.status, 'estimated');
  assert.ok(report.musical.bars?.every(({ chord }) => chord === 'N'));
});

test('source ranges are sample-aligned, bounded and included in report identity', async () => {
  const registry = new AudioDecodeProcessRegistry();
  const input = snapshot(wav(goldenSamples(16)));
  const full = await readAudio(await ingestAudio(input, registry));
  const slice = await readAudio(await ingestAudio(input, registry, { startSeconds: 4, endSeconds: 23 }), {
    bpm_hint: 120, meter_hint: { numerator: 6, denominator: 8 }, detail_level: 'compact',
  });
  assert.equal(slice.source_duration_seconds, 16);
  assert.deepEqual(slice.analyzed_range_seconds, { start: 4, end: 16 });
  assert.equal(slice.truncation_reason, 'source_ended');
  assert.notEqual(full.reading_key, slice.reading_key);
  assert.equal(full.sha256, slice.sha256);
  assert.equal(slice.musical.bars, undefined);
  assert.equal(slice.musical.meter.status, 'estimated');
  assert.equal(slice.musical.meter.source, 'hint');
  assert.equal(slice.musical.meter.denominator, 8);
  assert.ok(slice.musical.tempo.status === 'estimated' && slice.musical.tempo.beat_offset_seconds >= 4);
});

function withTimeout<T>(task: Promise<T>, ms = 5000): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([task, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('test_timeout')), ms);
  })]).finally(() => clearTimeout(timer));
}

async function waitForPid(filename: string): Promise<number> {
  const deadline = performance.now() + 3000;
  while (performance.now() < deadline) {
    const pid = Number(await readFile(filename, 'utf8').catch(() => ''));
    if (pid > 0) return pid;
    await delay(10);
  }
  throw new Error('fake_ffmpeg_did_not_start');
}

const fakeDecoder = `#!${process.execPath}
const fs = require('node:fs');
process.on('SIGTERM', () => {});
const args = process.argv.slice(2);
const index = args.indexOf('-i');
const before = args.slice(0, index);
const after = args.slice(index + 2);
if (before[before.indexOf('-protocol_whitelist') + 1] !== 'file' ||
    before[before.indexOf('-codec_whitelist') + 1] !== 'mp3,mp3float' ||
    before[before.indexOf('-f') + 1] !== 'mp3' ||
    after[after.indexOf('-map') + 1] !== '0:a:0' ||
    !['-vn', '-sn', '-dn'].every(flag => before.includes(flag) && after.includes(flag)) ||
    before[before.indexOf('-threads') + 1] !== '1' || after[after.indexOf('-threads') + 1] !== '1') process.exit(3);
const input = process.argv[process.argv.indexOf('-i') + 1];
const stream = fs.statSync(input);
if ((stream.mode & 0o777) !== 0o600 || (fs.statSync(process.cwd()).mode & 0o777) !== 0o700) process.exit(2);
fs.writeFileSync(PID_FILE, String(process.pid));
setInterval(() => {}, 1000);
`;
const fakeProbe = `#!${process.execPath}
const args = process.argv.slice(2);
if (args.includes('-codec_whitelist') || args[args.indexOf('-select_streams') + 1] !== 'a:0' ||
    args[args.indexOf('-protocol_whitelist') + 1] !== 'file' || args[args.indexOf('-threads') + 1] !== '1') process.exit(3);
process.stdout.write(JSON.stringify({ streams: [{ codec_name: 'mp3', sample_rate: '22050', channels: 1, duration: '4' }] }));
`;

test('missing decoder, timeout, cancellation and registry shutdown clean up decoder groups', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mi-v35-fake-decoder-'));
  const oldPath = process.env.PATH;
  process.env.PATH = directory;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(directory, { recursive: true, force: true });
  });
  const bytes = Buffer.from('ID3');
  const registry = new AudioDecodeProcessRegistry();
  await assert.rejects(decodeCompressedAudio(bytes, 'mp3', registry), (error) => {
    assert.ok(error instanceof IntegrationError && error.category === 'precondition');
    assert.equal(error.hint, 'install_ffmpeg_or_provide_wav');
    return getError(error, 'audio_decoder_unavailable');
  });

  const pidFile = path.join(directory, 'pid');
  await writeFile(path.join(directory, 'ffprobe'), fakeProbe, { mode: 0o700 });
  await writeFile(path.join(directory, 'ffmpeg'), fakeDecoder.replace('PID_FILE', JSON.stringify(pidFile)), { mode: 0o700 });
  for (const reason of ['timeout', 'abort', 'close'] as const) {
    await rm(pidFile, { force: true });
    const processes = new AudioDecodeProcessRegistry();
    t.after(() => processes.closeAll());
    const controller = new AbortController();
    const decoded = decodeCompressedAudio(bytes, 'mp3', processes, { signal: controller.signal, timeoutMs: reason === 'timeout' ? 600 : 5000 });
    const failed = assert.rejects(decoded, (error) => getError(error,
      reason === 'timeout' ? 'audio_decode_timeout' : 'audio_decode_cancelled'));
    const pid = await waitForPid(pidFile);
    const cwd = await readlink(`/proc/${pid}/cwd`);
    if (reason === 'abort') controller.abort();
    if (reason === 'close') await processes.closeAll();
    await withTimeout(failed);
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    await assert.rejects(stat(cwd), { code: 'ENOENT' });
  }
});

test('compressed seek shortfall inside a known recording is not source truncation', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'mi-v35-short-seek-'));
  const oldPath = process.env.PATH;
  const registry = new AudioDecodeProcessRegistry();
  process.env.PATH = directory;
  t.after(async () => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await registry.closeAll();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(path.join(directory, 'ffprobe'), fakeProbe, { mode: 0o700 });
  const frames = rate - 128;
  await writeFile(path.join(directory, 'ffmpeg'), `#!${process.execPath}\nprocess.stdout.write(Buffer.alloc(${frames * 8}));\n`, { mode: 0o700 });
  const source = snapshot(Buffer.from('ID3'), 'audio_0:slice.mp3');
  const inside = await ingestAudio(source, registry, { startSeconds: 2, endSeconds: 3 });
  assert.equal(inside.range.end, 2 + frames / rate);
  assert.equal(inside.truncated, false);
  const pastEnd = await ingestAudio(source, registry, { startSeconds: 3, endSeconds: 4.5 });
  assert.equal(pastEnd.truncation_reason, 'source_ended');
});

test('MCP stdio audio_read uses active artifacts and shutdown reaps the decoder on EOF or signal', async (t) => {
  const directory = await mkdtemp(path.join(await realpath(os.tmpdir()), 'mi-v35-stdio-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspace = path.join(directory, 'workspace');
  const codec = path.join(directory, 'ffmpeg');
  const pidFile = path.join(directory, 'pid');
  await writeFile(path.join(directory, 'ffprobe'), fakeProbe, { mode: 0o700 });
  await writeFile(codec, fakeDecoder.replace('PID_FILE', JSON.stringify(pidFile)), { mode: 0o700 });
  const referenceDir = path.join(workspace, 'references');
  await mkdir(referenceDir, { recursive: true });
  await writeFile(path.join(referenceDir, 'stall.mp3'), Buffer.from('ID3'));
  await writeFile(path.join(referenceDir, 'reference.wav'), wav(goldenSamples(4)));
  const engine = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const env = { ...process.env, PATH: directory + path.delimiter + process.env.PATH,
    WORKSPACE: workspace, HME_BINARY: engine, HME_ENGINE_KIND: 'lite',
    HME_SOUND_REGISTRY: path.join(workspace, 'registry.json'), MUSIC_MCP_TOOL_PROFILE: 'v2' };
  const entry = ['--import', 'tsx', 'packages/mcp-server/index.ts'];
  const client = new Client({ name: 'v35-audio-reading', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: entry, env }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      assert.ok(!JSON.stringify(result).includes(directory));
      return result.structuredContent as Record<string, unknown>;
    };
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(({ name }) => name).sort(), [...V2_TOOL_NAMES].sort());
    const independent = await call('music_analyze', { mode: 'audio_read', reference_path: 'ref://workspace_refs/reference.wav' });
    assert.equal(independent.report_kind, 'audio_reading');
    const created = await call('music_project', { action: 'create', name: 'V35 audio' });
    const before = await call('music_inspect', { view: 'summary' });
    const mix = path.join(workspace, String(created.project_ref), 'mix.wav');
    await writeFile(mix, wav(goldenSamples(4)));
    const report = await call('music_analyze', { mode: 'audio_read', session_id: created.session_id, artifact: 'mix.wav' });
    assert.equal(report.report_kind, 'audio_reading');
    assert.equal(report.source_ref, 'artifact:mix.wav');
    assert.equal(report.revision, undefined);
    assert.equal((await call('music_analyze', { mode: 'audio_read', session_id: 'old', artifact: 'mix.wav' })).error_code, 'session_mismatch');
    const abort = new AbortController();
    const reading = assert.rejects(client.callTool({ name: 'music_analyze',
      arguments: { mode: 'audio_read', reference_path: 'ref://workspace_refs/stall.mp3' } }, undefined, { signal: abort.signal }));
    const pid = await waitForPid(pidFile);
    assert.deepEqual(await withTimeout(call('music_inspect', { view: 'summary' }), 2000), before);
    abort.abort();
    await reading;
    const deadline = performance.now() + 2000;
    while (performance.now() < deadline) {
      try { process.kill(-pid, 0); } catch { break; }
      await delay(20);
    }
    assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    assert.deepEqual(await call('music_inspect', { view: 'summary' }), before);
  } finally { await client.close(); }

  for (const signal of [undefined, 'SIGTERM'] as const) {
    await rm(pidFile, { force: true });
    const child: ChildProcess = spawn(process.execPath, entry, {
      env, stdio: ['pipe', 'ignore', 'ignore'],
    });
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    try {
      const send = (message: object) => child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
      send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'eof', version: '1' }, capabilities: {} } });
      send({ method: 'notifications/initialized' });
      send({ id: 2, method: 'tools/call', params: { name: 'music_analyze',
        arguments: { mode: 'audio_read', reference_path: 'ref://workspace_refs/stall.mp3' } } });
      const pid = await waitForPid(pidFile);
      if (signal) child.kill(signal);
      else child.stdin!.end();
      assert.equal(await withTimeout(closed), 0);
      assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await closed;
    }
  }
});

test('synthetic 3/5/10 minute WAV analysis latency and peak RSS', async (t) => {
  for (const seconds of [180, 300, 600]) {
    const { stdout } = await new Promise<{ stdout: string }>((resolve, reject) => {
      execFile(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
        import { ingestAudio, AudioDecodeProcessRegistry } from './packages/core/audio-ingest.ts';
        import { readAudio } from './packages/core/audio-reader.ts';
        const rate = 22050;
        const generate = ${goldenSamples.toString()};
        const wav = ${wav.toString()};
        const bytes = wav(generate(${seconds}, false));
        const start = performance.now();
        const audio = await ingestAudio({ bytes, sha256: 'c'.repeat(64), source_ref: 'benchmark.wav', extension: '.wav' }, new AudioDecodeProcessRegistry());
        const ingest = performance.now();
        const report = await readAudio(audio, { detail_level: 'compact' });
        if (report.musical.tempo.status !== 'estimated') throw new Error('benchmark_tempo_unknown');
        console.log(JSON.stringify({ seconds: ${seconds}, ingest_ms: Math.round(ingest - start),
          mir_ms: Math.round(performance.now() - ingest), peak_rss_mib: Math.round(process.resourceUsage().maxRSS / 1024) }));
      `], { timeout: 30_000 }, (error, stdout) => error ? reject(error) : resolve({ stdout }));
    });
    t.diagnostic(stdout.trim());
  }
});

test('C minor with dominant-seventh and leading-tone cadences retains the key across Eb major', async () => {
  const audio = await ingestAudio(snapshot(wav(progressionSamples([
    [48, 51, 55], [55, 59, 62, 65], [48, 51, 55], [47, 50, 53],
    [48, 51, 55], [46, 50, 53, 56], [51, 55, 58], [51, 55, 58],
  ]))), new AudioDecodeProcessRegistry());
  const report = await readAudio(audio, { bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } });
  assert.equal(report.musical.key.key_string, 'C minor', JSON.stringify([report.musical.key, report.musical.bars?.map(({ chord, confidence }) => [chord, confidence])]));
  assert.ok(report.musical.bars?.some(({ chord, roman_numeral }) => chord === 'G7' && roman_numeral === 'V7'));
  assert.ok(report.musical.bars?.some(({ chord }) => chord === 'Bdim'));
});


test('extended meter hints create continuous quarter-note bars, including fractional 7/8 boundaries', async () => {
  const decoder = new AudioDecodeProcessRegistry();
  const audio = await ingestAudio({ bytes: wav(goldenSamples(16)), sha256: 'a'.repeat(64), extension: '.wav',
    source_ref: 'audio:meters.wav' }, decoder);
  const meters: AudioMeter[] = [
    { numerator: 5, denominator: 4 }, { numerator: 7, denominator: 8 }, { numerator: 12, denominator: 8 },
  ];
  for (const meter of meters) {
    const { report, originalBars } = await readAudioWithBeatGrid(audio, { bpm_hint: 120, meter_hint: meter });
    assert.deepEqual(report.musical.meter, { ...meter, status: 'estimated', source: 'hint', confidence: 1 });
    assert.ok(originalBars.length >= 4);
    const duration = originalBars[0].end_seconds - originalBars[0].start_seconds;
    assert.ok(Math.abs(duration - meter.numerator * 2 / meter.denominator) < 0.12, String(duration));
    const calibrated = await readAudioWithBeatGrid(audio, {
      calibrated_bar_grid: { bpm: 120, meter, downbeat_seconds: 0.25 },
    });
    assert.equal(calibrated.beatGrid?.source, 'manual');
    assert.deepEqual(calibrated.originalBars.slice(0, 2).map(({ start_seconds }) => start_seconds),
      [0.25, 0.25 + meter.numerator * 2 / meter.denominator]);
  }
  await decoder.closeAll();
});
