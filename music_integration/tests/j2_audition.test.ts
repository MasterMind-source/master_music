import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MusicService } from '../packages/mcp-server/tools.js';
import { EngineAdapter } from '../packages/core/engine-adapter.js';
import { IntegrationError } from '../packages/core/contracts.js';

const REAL_ENGINE =
  process.env.HME_BINARY ??
  path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');

test('J2 music_audition maps status, seek, loop ranges and Dummy unavailable cleanly', async (t) => {
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'j2-audition-unit-'));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = new MusicService({ binary: REAL_ENGINE, workspace: ws, backend: 'dummy' });
  const calls: Array<{ op: string; body: any }> = [];
  (svc.adapter as any).call = async (op: string, body: any = {}) => {
    calls.push({ op, body });
    if (op === 'session_summary') {
      return {
        session_id: 's-1',
        dirty: false,
        timeline: { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 },
        tracks: [{ track_id: 'trk-1', kind: 'midi', beat_range: { start: 0, end: 8 } }],
      };
    }
    if (op === 'transport_get') {
      return { backend: 'JACK/Pipewire', state: 'stopped', position_samples: 24000 };
    }
    if (op === 'play') {
      throw new IntegrationError('unavailable', 'realtime_backend_unavailable', true, 'restart_with_dummy_or_a_working_jack_pipewire_backend');
    }
    return { state: 'stopped', position_samples: body.position_samples ?? 0 };
  };

  const statusRes = await svc.invoke('music_audition', { action: 'status' });
  assert.equal(statusRes.availability, 'available');
  assert.equal(statusRes.position_samples, 24000);

  await svc.invoke('music_audition', { action: 'seek', start_bar: 1 });
  const seekCall = calls.find((c) => c.op === 'seek');
  assert.equal(seekCall?.body.position_samples, 96000); // 1 bar = 4 beats @ 120 BPM = 2.0s = 96000 samples

  const loopAuto = await svc.invoke('music_audition', { action: 'loop', enabled: true });
  assert.deepEqual(loopAuto.loop, { enabled: true, start_samples: 0, end_samples: 192000 }); // 8 beats = 4.0s
  const loopOff = await svc.invoke('music_audition', { action: 'loop', enabled: false });
  assert.deepEqual(loopOff.loop, { enabled: false });

  const dummyPlay = await svc.invoke('music_audition', { action: 'play' });
  assert.equal(dummyPlay.availability, 'unavailable');
  assert.equal(dummyPlay.error_code, 'realtime_backend_unavailable');
  assert.match(dummyPlay.offline_wav_hint, /music_export_artifact/);
});

test('J2 EngineAdapter fails fast with realtime_backend_unavailable when JACK has no PipeWire server', async (t) => {
  if (!existsSync(REAL_ENGINE)) {
    t.skip('real engine binary missing');
    return;
  }
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'j2-jack-missing-'));
  const emptyRuntime = await fs.mkdtemp(path.join(os.tmpdir(), 'j2-empty-xdg-'));
  const prevXdg = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = emptyRuntime;
  const startedAt = Date.now();
  const adapter = new EngineAdapter({ binary: REAL_ENGINE, workspace: ws, backend: 'jack', timeoutMs: 10000 });
  t.after(async () => {
    await fs.rm(ws, { recursive: true, force: true });
    await fs.rm(emptyRuntime, { recursive: true, force: true });
  });
  try {
    await assert.rejects(
      () => adapter.start(),
      (err: any) =>
        err instanceof IntegrationError &&
        err.category === 'unavailable' &&
        err.code === 'realtime_backend_unavailable',
    );
    assert.ok(Date.now() - startedAt < 8000, 'should fail fast instead of hitting timeout');
  } finally {
    await adapter.close().catch(() => {});
    if (prevXdg === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = prevXdg;
  }
});

test('J2 real Ardour JACK audition supports play/edit-guard/pause/seek/loop/stop', async (t) => {
  const xdg = process.env.XDG_RUNTIME_DIR;
  const ardourBinary = process.env.ARDOUR_BINARY;
  if (!ardourBinary || !existsSync(ardourBinary) || !xdg || !existsSync(path.join(xdg, 'pipewire-0'))) {
    t.skip('real engine binary or live PipeWire socket unavailable');
    return;
  }
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'j2-jack-live-'));
  const svc = new MusicService({ binary: ardourBinary, workspace: ws, backend: 'jack', engineKind: 'ardour' });
  t.after(async () => {
    await svc.close();
    await fs.rm(ws, { recursive: true, force: true });
  });
  try {
    await svc.start();
  } catch (error) {
    if (error instanceof IntegrationError && error.code === 'realtime_backend_unavailable') {
      return t.skip('live JACK/PipeWire backend is unavailable');
    }
    throw error;
  }
  try {
    const created = await svc.invoke('music_create_project', { name: 'j2-jack-smoke' });
    assert.ok(created.session_id);
    const trk = await svc.invoke('music_create_track', { kind: 'midi', name: 'Piano' });
    await svc.invoke('music_bind_sound', { track_id: trk.track_id, sound_id: 'sf2.fluidr3_gm', preset_id: 'gm.piano' });
    await svc.invoke('music_midi_edit', {
      track_id: trk.track_id,
      notes: [
        { pitch: 60, start: 0, length: 1, velocity: 90 },
        { pitch: 64, start: 1, length: 1, velocity: 90 },
        { pitch: 67, start: 2, length: 2, velocity: 95 },
      ],
    });

    const playRes = await svc.invoke('music_audition', { action: 'play' });
    assert.equal(playRes.availability, 'available');
    await new Promise((r) => setTimeout(r, 300));
    const statusPlaying = await svc.invoke('music_audition', { action: 'status' });
    assert.equal(statusPlaying.availability, 'available');
    assert.equal(statusPlaying.state, 'playing');
    assert.ok(Number(statusPlaying.position_samples) > 0, `expected advancing playhead, got ${statusPlaying.position_samples}`);

    // Editing while playing MUST be rejected with edit_while_playing
    await assert.rejects(
      () =>
        svc.invoke('music_midi_edit', {
          track_id: trk.track_id,
          notes: [{ pitch: 72, start: 0, length: 1, velocity: 100 }],
        }),
      (err: any) => err instanceof IntegrationError && err.code === 'edit_while_playing',
    );

    await svc.invoke('music_audition', { action: 'pause' });
    await new Promise((r) => setTimeout(r, 150));
    await svc.invoke('music_audition', { action: 'seek', start_beat: 1 });
    await new Promise((r) => setTimeout(r, 150));
    const afterSeek = await svc.invoke('music_audition', { action: 'status' });
    assert.equal(afterSeek.state, 'stopped');

    const loopOn = await svc.invoke('music_audition', { action: 'loop', enabled: true, start_beat: 0, end_beat: 2 });
    assert.equal(loopOn.loop.enabled, true);
    assert.equal(loopOn.loop.start_samples, 0);
    assert.equal(loopOn.loop.end_samples, 48000);
    await svc.invoke('music_audition', { action: 'loop', enabled: false });
    await svc.invoke('music_audition', { action: 'stop' });
  } finally {
    await svc.adapter.close();
  }
});

test('selected artifact exports validate arguments and refuse an engine without track selection', async (t) => {
  const directory = path.resolve(import.meta.dirname, '../../.tmp');
  await fs.mkdir(directory, { recursive: true });
  const ws = await fs.mkdtemp(path.join(directory, 'export-old-engine-'));
  t.after(() => fs.rm(ws, { recursive: true, force: true }));
  const svc = new MusicService({ binary: REAL_ENGINE, workspace: ws, backend: 'dummy' });
  svc.adapter.getSandbox().register('offline', path.join(ws, 'project'));
  svc.adapter.getSessionId = () => 'offline';
  const calls: string[] = [];
  svc.adapter.call = async (op) => {
    calls.push(op);
    return { session_id: 'offline', timeline: { bpm: 120, numerator: 4, denominator: 4 },
      tracks: [{ track_id: 'lead', kind: 'audio' }] };
  };
  for (const action of ['export_wav', 'export_midi', 'export_all_stems']) {
    await assert.rejects(svc.invoke('music_audition_render', { action, session_id: 'offline', track_ids: ['lead'] }),
      { code: 'export_track_selection_unavailable' });
  }
  await assert.rejects(svc.invoke('music_audition_render', {
    action: 'export_wav', session_id: 'offline', track_id: 'lead', track_ids: ['lead'],
  }), { code: 'invalid_track_ids' });
  assert.ok(calls.every(op => op === 'session_summary'));
});
