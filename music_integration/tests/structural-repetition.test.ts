import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { analyzeFormAudit, analyzeMidiSummary } from '../packages/core/analysis.js';
import type { Note, SessionSummary, Timeline } from '../packages/core/contracts.js';

const expected = { track_id: 'trk-1', bars: [4, 12, 20], notes: 96, velocity_delta: 3 };
function project(notes: Note[], meter_map?: Timeline['meter_map']): SessionSummary {
  return { session_id: 'test', revision: 1, dirty: false,
    timeline: { bpm: 94, numerator: 4, denominator: 4, sample_rate: 48000, meter_map },
    tracks: [{ track_id: 'trk-1', kind: 'midi', notes }] };
}

function checkPair4(summary: SessionSummary) {
  const sections = [{ name: 'A', start_bar: 4, end_bar: 12 }, { name: 'B', start_bar: 12, end_bar: 20 }];
  for (const report of [analyzeMidiSummary(summary), analyzeFormAudit(summary, { sections })]) {
    assert.equal(report.phrase_review.status, 'missing_lead');
    assert.deepEqual(report.phrase_review.structural_repetition, expected);
  }
}

test('Pair 4 slides past the intro and matches all 96 notes across sections in MIDI and form', () => {
  const notes = Array.from({ length: 96 }, (_, i) => ({
    start: 16 + 4 * Math.floor(i / 12) + Math.floor(i % 12 / 4) + (i % 4) * 0.06,
    length: 0.9 - (i % 4) * 0.06, channel: 0, pitch: 50 + Math.floor(i / 12) + (i % 4) * 3, velocity: 60 + i % 6,
  }));
  const copy = notes.map(n => ({ ...n, start: n.start + 32, length: n.length + 1e-10, velocity: n.velocity + 3 }));
  checkPair4(project([...attacks([0, 4, 8, 12]), ...notes, ...copy, ...attacks([80])]));
});

const snapshot = new URL('../../.tmp/v024_blind_eval/runs/pair4_v024/attempt-3/final.mproj.json', import.meta.url);
test('local Pair 4 v0.2.4 snapshot matches the same fact', { skip: !existsSync(snapshot) }, () => {
  const summary: SessionSummary = JSON.parse(readFileSync(snapshot, 'utf8'));
  assert.equal(summary.tracks[0]!.notes!.length, 472);
  checkPair4(summary);
});

function attacks(starts: number[]): Note[] {
  return starts.map((start, i) => ({ start, pitch: 60 + i % 2, length: 0.75, velocity: 80 - i % 2 }));
}

test('exact copies pair unsorted chord tones, unisons and effective channels one-to-one', () => {
  const notes = attacks([0, 4, 8, 12]).flatMap((n, i) => {
    const chord = [n, { ...n, pitch: 68 }, { ...n, channel: 2, length: 1 }, { ...n, velocity: 77 }];
    return i < 2 ? chord : chord.reverse();
  });
  const s = project(notes);
  s.tracks[0]!.channel = 1;
  notes[8]!.channel = 1;
  assert.deepEqual(analyzeMidiSummary(s).phrase_review.structural_repetition,
    { track_id: 'trk-1', bars: [0, 2, 4], notes: 8, velocity_delta: 0 });
  notes[8]!.channel = 2;
  assert.equal(analyzeMidiSummary(s).phrase_review.structural_repetition, undefined);
});

test('complete 3/4 + 4/4 windows can repeat following a shortened pickup', () => {
  const s = project(attacks([1, 4, 8, 11]), [0, 1, 4, 8, 11].map(beat =>
    ({ beat, numerator: beat === 1 || beat === 8 ? 3 : 4, denominator: 4 })));
  const review = analyzeMidiSummary(s, { end_beat: 15 }).phrase_review;
  assert.equal(review.status, 'variable_meter');
  assert.deepEqual(review.structural_repetition, { track_id: 'trk-1', bars: [1, 3, 5], notes: 2, velocity_delta: 0 });
  for (const scope of [{ start_beat: 1.01 }, { end_beat: 14.99 }]) {
    assert.equal(analyzeMidiSummary(s, scope).phrase_review.structural_repetition, undefined);
  }
});

test('two identical pickup fragments cut short by meter changes cannot form complete windows', () => {
  const s = project(attacks([0, 1, 5, 6]), [0, 1, 6].map(beat => ({ beat, numerator: 4, denominator: 4 })));
  assert.equal(analyzeMidiSummary(s).phrase_review.structural_repetition, undefined);
});

test('a nonconstant shift, distinct channel, duration, onset, pitch or missing bar defeats a match', () => {
  const notes = attacks([0, 4, 8, 12]);
  notes[2]!.velocity += 3;
  notes[3]!.velocity += 3;
  for (const change of [{ velocity: 83 }, { channel: 1 }, { length: 0.751 }, { start: 12.001 }, { pitch: 60 }, { start: 16 }]) {
    const s = project([...notes.slice(0, 3), { ...notes[3]!, ...change }]);
    assert.equal('structural_repetition' in analyzeMidiSummary(s).phrase_review, false, JSON.stringify(change));
  }
});

test('longest window wins across all tracks before the 16-voice display limit', () => {
  const notes = attacks([0, 4, 8, 12, 16, 20, 24, 28]);
  for (const n of notes.slice(4)) n.velocity -= 5;
  const s = project(notes);
  s.tracks.unshift(...Array.from({ length: 16 }, (_, i) => ({
    track_id: 'a-' + i, kind: 'midi', notes: attacks([0, 4, 8, 12]),
  })));
  const review = analyzeMidiSummary(s).phrase_review;
  assert.equal(review.voices.length, 16);
  assert.ok(!review.voices.some(v => v.track_id === 'trk-1'));
  assert.deepEqual(review.structural_repetition, { track_id: 'trk-1', bars: [0, 4, 8], notes: 4, velocity_delta: -5 });
});
