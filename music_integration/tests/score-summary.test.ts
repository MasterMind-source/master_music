import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { MusicService } from '../packages/mcp-server/tools.js';
import { scoreSummary } from '../packages/core/score-summary.js';
import { humanizeNotes } from '../packages/core/music-transforms.js';
import { analyzeStemSignal, auditFrames, concurrentBands, sectionLoudness } from '../packages/core/analysis.js';
import { wavPcm16 } from '../packages/core/amt-providers.js';

const timeline = { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 };
const note = (pitch: number, start: number, length = 1, channel = 0) => ({ pitch, start, length, velocity: 90, channel });
const track = (track_id: string, ...notes: ReturnType<typeof note>[]) => ({ track_id, kind: 'midi', notes, cc: [] });
const inspect = (tracks: Parameters<typeof scoreSummary>[0]['tracks'], start_beat = 400) =>
  scoreSummary({ tracks, timeline, sample_rate: 48000 }, 7, { start_beat, end_beat: start_beat + 4 });

test('counted same-key occupancy, pedal carry across 100 bars and renderer frame order', () => {
  const other = track('b', note(41, 400, 2));
  const a = track('a', note(40, 0, 401), note(40, 399, 0.5));
  assert.equal(inspect([a, other]).low_overlap_below_midi_48, 0.25);
  const sustained = { ...track('a', note(40, 0), note(42, 0, 1, 1)),
    automation: [{ parameter: 'cc', channel: 0, controller: 64, points: [
      { beat: 0, value: 127, curve: 'step' }, { beat: 401, value: 0 }] }] };
  const result = inspect([sustained, other]);
  assert.equal(result.cross_bar_tails, 1);
  assert.equal(result.semitone_overlaps.length, 1);
  assert.equal(result.semitone_overlaps[0].pedal, true);
  assert.equal(result.semitone_overlaps[0].overlap_ms, 500);
  sustained.automation[0].points[0].beat = 1;
  assert.equal(inspect([sustained, other]).semitone_overlaps.length, 0, 'off precedes pedal down');
  sustained.automation[0].points = [{ beat: 0, value: 0 }, { beat: 1.5, value: 127 }];
  assert.equal(inspect([sustained, other]).semitone_overlaps[0].overlap_ms, 1000);
  const sameFrame = { ...sustained, cc: [{ channel: 0, controller: 64, beat: 0, value: 127 }],
    automation: [{ ...sustained.automation[0], points: [{ beat: 0, value: 0 }] }] };
  assert.equal(inspect([sameFrame, other]).cross_bar_tails, 0);
});

test('expanded automation limit reports unknown instead of inventing a carry', () => {
  const points = Array.from({ length: 150 }, (_, beat) => ({ beat, value: 127 * (beat % 2) }));
  const summary = inspect([{ ...track('a', note(40, 0)), automation: [{ parameter: 'cc', controller: 64, channel: 0, points }] }]);
  assert.equal(summary.carry_unknown, true);
  assert.deepEqual(summary.omitted_tracks, [1]);
});

test('64 tracks x 64 beats through Lite music_inspect, next_page and nonblocking edit', async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), 'music-score-'));
  const binary = process.env.HME_BINARY ?? path.resolve(import.meta.dirname, '../../music_engine/target/release/music-engine');
  const service = new MusicService({ workspace, binary, engineKind: 'lite' });
  t.after(async () => { await service.close(); await rm(workspace, { recursive: true, force: true }); });
  await service.start();
  await service.invoke('music_project', { action: 'create', name: 'dense' });
  const tracks = Array.from({ length: 64 }, (_, i) => track('t' + i,
    ...Array.from({ length: 64 }, (_, beat) => note(36 + i, beat + (i % 2) * 0.01, 0.9))));
  await service.adapter.call('project_apply', { project: { tracks } });
  const scope = { view: 'score_summary', start_beat: 0, end_beat: 64 };
  const { revision, session_id, score_summary: first } = await service.invoke('music_inspect', scope);
  assert.equal(first.tracks, 64);
  assert.equal(first.cross_track_onsets, 64);
  assert.equal(first.pocket_max_ms, 5);
  assert.equal(first.carry_unknown, false);
  assert.ok(first.next_page > 0 && first.semitone_overlaps.length === 8);
  let page = first, total = 0;
  for (;;) {
    const bytes = Buffer.byteLength(JSON.stringify(page));
    t.diagnostic('score offset ' + total + ' bytes ' + bytes);
    assert.ok(bytes <= 6144);
    total += page.rows.length;
    if (page.next_page == null) break;
    assert.equal(page.next_page, total);
    page = (await service.invoke('music_inspect', { ...scope, session_id, expected_revision: revision, offset: total })).score_summary;
    assert.equal(page.rows[0].beat, total);
  }
  assert.equal(total, 64);
  const step = { op: 'music_inspect', ...scope };
  const batch = await service.invoke('music_batch', { steps: [step, { op: 'music_batch', steps: [step, step] }] });
  assert.equal(JSON.stringify(batch).match(/"score_summary":/g)?.length, 1);
  assert.equal(batch.steps[1].response.steps[0].response.score_ref.next_page, first.next_page);
  await service.invoke('music_arrange', { action: 'edit_midi', track_id: 't0', notes: [note(38, 0.05)] });
  await assert.rejects(service.invoke('music_inspect', { ...scope, session_id, expected_revision: revision, offset: 1 }), /stale/);
});

test('shared pocket follows absolute onsets across tracks and leaves legacy RNG unchanged', () => {
  const first = [note(50, 1), note(51, 2)], second = [note(75, 2)];
  const opts = { seed: 73, shared_pocket: true };
  assert.equal(humanizeNotes(first, opts)[1].start, humanizeNotes(second, opts)[0].start);
  assert.deepEqual(humanizeNotes(first), humanizeNotes(first, { shared_pocket: false }));
  assert.notEqual(humanizeNotes(first)[1].start, humanizeNotes(second)[0].start);
});

test('aligned stereo FFT evidence, polarity, crest and short-term section contrast', () => {
  const rate = 44100;
  const samples = Float32Array.from({ length: 6 * rate }, (_, i) =>
    (Math.sin(2 * Math.PI * 70 * i / rate) + Math.sin(2 * Math.PI * 890 * i / rate)) * (i < 3 * rate ? 0.1 : 0.2));
  const buffer = wavPcm16({ mono: samples, sampleRate: 22050, stereo: { left: samples, right: samples.map(s => -s), sampleRate: rate } });
  const facts = analyzeStemSignal(buffer, { planned_tacet: false, note_count: 1, windows_seconds: [[0, 6]] });
  assert.equal(facts.phase_correlation, -1);
  assert.ok(facts.crest_factor_db! > 5 && facts.spectral_centroid_hz! > 400);
  const frames = auditFrames(buffer);
  const pairs = concurrentBands(new Map([['a', frames], ['b', frames]]));
  assert.equal(pairs.low_frequency_pairs[0].end_hz, 120);
  assert.equal(pairs.mid_masking_hotspots[0].start_hz, 750);
  const split = frames.map((f, i) => ({ ...f, low: i < frames.length / 2 ? f.low : 0 }));
  assert.deepEqual(concurrentBands(new Map([['a', split], ['b', [...split].reverse().map((f, i) =>
    ({ ...frames[i], low: f.low }))]])).low_frequency_pairs, []);
  const loudness = sectionLoudness(buffer, [{ id: 'a', start: 0, end: 3 * rate }, { id: 'b', start: 3 * rate, end: 6 * rate }]);
  assert.ok(Math.abs(loudness.peak_contrast_lu! - 6.02) < 0.1);
});
