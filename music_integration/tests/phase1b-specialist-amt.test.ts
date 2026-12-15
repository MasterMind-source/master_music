import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { readWorkerSeconds, workerResponseSchema, type RawSeconds } from '../packages/core/amt-protocol.js';
import { analyzeHarmonicStems, gridFromTrackedBeats, rankAudioModes, trackedDupleMeter, type BeatGrid } from '../packages/core/audio-reader.js';
import { compressTempoMap, planTranscriptionImport } from '../packages/core/transcription-timeline.js';
import { buildReferenceFacts } from '../packages/core/reference-facts.js';
import { beatSeconds } from '../packages/core/transport.js';

const piano = { name: 'Piano', role: 'harmony', channel: 5, confidence: 0.9, stem_name: 'piano' } as const;
const note = (pitch: number, start_sec: number, duration_sec: number) => ({ start_sec, duration_sec, pitch, velocity: 90 });

test('specialist worker gates bytes, maps named drum classes, and emits physical CC64 intervals', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import hashlib
import pathlib
import sys
import tempfile
from unittest.mock import patch
sys.path.insert(0, 'scripts')
import amt_worker as worker

duration = 4
labels = ["kick", "snare", "hi_hat_closed", "hi_hat_open", "tom_low", "tom_mid", "tom_high", "crash", "ride"]
expected = [36, 38, 42, 46, 45, 47, 50, 49, 51]
notes = worker.drum_class_notes([(i * .2, label, .8) for i, label in enumerate(labels)], duration)
assert [note["pitch"] for note in notes] == expected
try:
    worker.drum_class_notes([(0, 1, .8)], duration)
except ValueError:
    pass
else:
    assert False, "do not guess ordinal checkpoint classes"
with patch.object(worker, 'chunked_drums', return_value=notes):
    assert worker.drums_for('ignored', pathlib.Path('/missing'), {}, {}, None, duration) == (notes, "dsp_drum_onsets", "cpu")

loaded = {}
track, device = worker.piano_for('ignored', 'lead', 0, 'Lead', pathlib.Path('/missing'), {},
    loaded, None, duration, lambda *args: {"notes": notes})
assert track["notes"] == notes and track["transcription_source"] == "basic_pitch"
assert device == "cpu" and not loaded
assert track["cc"] == [{"time_sec": duration, "controller": 64, "value": 0}]

for path in (worker.ADTOF_WEIGHT, worker.PIANO_WEIGHT):
    spec = worker.MANIFEST[path.as_posix()]
    assert spec['optional'] and spec['format'] == 'torchscript_amt_v1'
    with tempfile.TemporaryDirectory() as root:
        root = pathlib.Path(root)
        model = root / path
        model.parent.mkdir()
        model.write_bytes(b'fixture')
        identity = list(map(str, (model.stat().st_dev, model.stat().st_ino, model.stat().st_size)))
        with patch.dict(spec, sha256=hashlib.sha256(b'fixture').hexdigest()):
            assert worker.read_verified(root, path, identity, readonly=False)[0] == b'fixture'
            model.write_bytes(b'tamper!')
            try:
                worker.read_verified(root, path, identity, readonly=False)
            except worker.ModelWeightIdentityError:
                pass
            else:
                assert False, "same inode and size must still be hashed"
            with patch.object(worker, 'read_verified', wraps=worker.read_verified) as verify:
                assert worker.specialist('ignored', path, root, {path.as_posix(): identity}, None, None) is None
                verify.assert_called_once_with(root, path, identity)

envelope = {"offset_semantics": "key_release", "notes": [(.1, .4, 60, 96), (.6, .8, 60, 98)],
            "pedals": [(.2, .9), (.85, 1), (3, 10)]}
notes, cc = worker.piano_events(envelope, duration)
assert [round(note["start_sec"] + note["duration_sec"], 6) for note in notes] == [.4, .8]
assert [(c["time_sec"], c["value"]) for c in cc] == [(.2, 127), (1, 0), (3, 127), (4, 0)]
acoustic, cc = worker.piano_events({**envelope, "offset_semantics": "acoustic_sustain"}, duration)
assert acoustic == notes and cc == [{"time_sec": duration, "controller": 64, "value": 0}]
retriggers, _ = worker.piano_events({**envelope, "notes": [(.1, .7, 60, 80), (.6, .8, 60, 90)]}, duration)
assert retriggers[0]["start_sec"] + retriggers[0]["duration_sec"] == .6
assert worker.piano_events({**envelope, "pedals": []}, duration)[1] == [{"time_sec": 4, "controller": 64, "value": 0}]
_, limited = worker.piano_events({**envelope, "pedals": [(i*.002, i*.002+.001) for i in range(5000)]}, 11)
assert len(limited) <= worker.MAX_CC and limited[-1]["value"] == 0 and limited[-1]["time_sec"] == 11
try:
    worker.piano_events({**envelope, "offset_semantics": "sustain_extended"}, duration)
except ValueError:
    pass
else:
    assert False, "unrecognized offset semantics must be rejected"
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

test('clean harmonic stems distinguish eleven chord qualities and abstain on sequential solo notes', () => {
  const voicings = [
    [0, 4, 7], [0, 3, 7], [0, 3, 6], [0, 4, 8], [0, 2, 7], [0, 5, 7],
    [0, 4, 7, 10], [0, 4, 7, 11], [0, 3, 7, 10], [0, 3, 6, 10], [0, 4, 7, 14],
  ];
  const beats = Array.from({ length: 12 }, (_, i) => i);
  const result = analyzeHarmonicStems([{ ...piano, notes: voicings.flatMap((tones, i) =>
    tones.map((tone) => note(48 + tone, i, 0.95))) }], beats, 11)!;
  assert.deepEqual(result.chords.map(({ quality }) => quality),
    ['maj', 'min', 'dim', 'aug', 'sus2', 'sus4', '7', 'maj7', 'min7', 'm7b5', 'add9']);
  const ninth = analyzeHarmonicStems([{ ...piano, notes: [0, 4, 7, 10, 14].map((tone) => note(48 + tone, 0, 1)) }], [0, 1], 1)!;
  assert.equal(ninth.chords[0].chord, 'C9');
  const solo = analyzeHarmonicStems([{ ...piano, notes: [note(60, 0, 0.25), note(64, 0.25, 0.25), note(67, 0.5, 0.5)] }], [0, 1, 2], 2)!;
  assert.ok(solo.chords.every(({ chord }) => chord === 'N'));
  const dorian = rankAudioModes([1.4, 0, 1, 1, 0, 1, 0, 1, 0, 1, 1, 0]);
  assert.deepEqual(dorian[0], { tonic: 'C', mode: 'dorian', score: 1, evidence_layer: 'fact' });
  assert.equal(new Set(dorian.map(({ mode }) => mode)).size, 9);
  const harmonicProfile = [1.4, 0, 1, 1, 0, 1, 0, 1, 1, 0, 0, 1];
  assert.deepEqual(rankAudioModes(harmonicProfile)[0],
    { tonic: 'C', mode: 'harmonic_minor', score: 1, evidence_layer: 'fact' });
  const mixedProfile = [1.4, 0, 1, 1, 0, 1, 0, 1, 1, 0, 1, 0.9];
  const cadence = ['G7', 'Cm', 'Bdim', 'Cm', 'Bb7', 'Eb'].map(chord => ({ chord, confidence: 0.9 }));
  const cMinorScore = (evidence: typeof cadence) => rankAudioModes(mixedProfile, evidence)
    .find(({ tonic, mode }) => tonic === 'C' && mode === 'harmonic_minor')!.score;
  assert.ok(cMinorScore(cadence) > cMinorScore([]));
  assert.equal(cMinorScore(cadence.map(chord => ({ ...chord, confidence: 0.3 }))), cMinorScore([]));
  assert.ok(dorian.every(({ score }, i) => !i || score <= dorian[i - 1].score));
});

const raw: RawSeconds = {
  mapping_version: 1, beat_source: 'beat_this', beats_sec: [0.25, 1, 1.7, 2.5, 3.3, 4.1, 5].map((time_sec) => ({ time_sec })),
  downbeats_sec: [1, 2.5, 4.1].map((time_sec) => ({ time_sec })),
  tracks: [{ ...piano, transcription_source: 'bytedance_piano', notes: [note(60, 0.25, 0.75)],
    cc: [{ time_sec: 1, controller: 64, value: 127 }, { time_sec: 5, controller: 64, value: 0 }],
    pitch_bend: [{ time_sec: 1, value: 0 }] }],
};

test('compressed timeline maps pickup, sections, notes, pedal and bends in quarter-note units', () => {
  const meter = { numerator: 6, denominator: 8 };
  const grid = gridFromTrackedBeats(raw, 30, 120, meter)!;
  assert.equal(grid.beats[0].quarter, -1.5);
  assert.equal(grid.beats[3].quarter, 3);
  const many: BeatGrid = { ...grid, beats: Array.from({ length: 512 }, (_, i) => ({
    seconds: 30.25 + i * 0.49 + Math.sin(i) * 0.05, quarter: i - 1, confidence: 1, observed: true,
  })) };
  const compressed = compressTempoMap(many, 120);
  assert.ok(compressed.length > 1 && compressed.length <= 128);
  assert.deepEqual(compressed[0], { beat: 0, bpm: 120 });
  assert.deepEqual(compressTempoMap(many, 120), compressed);
  const target = { bpm: 100, numerator: 4, denominator: 4, sample_rate: 48000,
    tempo_map: [{ beat: 0, bpm: 100, curve: 'linear' }, { beat: 5, bpm: 130 }] };
  for (const emptyLite of [true, false]) {
    const plan = planTranscriptionImport(raw, target, { emptyLite, useTempoMap: true, insertBeat: 3.25,
      bpm: 120, meter, grid, originSeconds: 30, sections: [{ start_seconds: 30.25, end_seconds: 31 }] });
    assert.equal(Boolean(plan.timeline), emptyLite);
    assert.equal(Boolean(plan.midi_export), emptyLite);
    const [track] = plan.tracks;
    const [event] = track.notes;
    assert.equal(plan.sections[0].start_beat, event.start);
    assert.equal(plan.sections[0].end_beat, track.cc[0].beat);
    assert.equal(track.pitch_bend[0].beat, track.cc[0].beat);
    const timeline = plan.timeline ?? target;
    assert.ok(Math.abs(beatSeconds(timeline, event.start) - beatSeconds(timeline, 3.25) - 0.25) < 1e-8);
    assert.ok(Math.abs(beatSeconds(timeline, event.start + event.length) - beatSeconds(timeline, 3.25) - 1) < 1e-8);
    assert.ok(Math.abs(beatSeconds(timeline, track.cc[1].beat) - beatSeconds(timeline, 3.25) - 5) < 1e-8);
  }
  assert.equal(planTranscriptionImport(raw, target, { emptyLite: true, insertBeat: 0, bpm: 120, meter, grid,
    sections: [], originSeconds: 30 }).timeline, undefined);
});

test('Protocol v1 converts once and v2 preserves raw CC64, bend and provenance', () => {
  const response = workerResponseSchema.parse({ protocol_version: 1, device: 'cpu',
    tracks: [{ ...piano, notes: [{ start: 1, length: 2, pitch: 60, velocity: 90 }],
      cc: [{ beat: 2, controller: 64, value: 0 }], pitch_bend: [{ beat: 1, value: 123 }] }] });
  const legacy = readWorkerSeconds(response, 120);
  assert.deepEqual(legacy.tracks[0].notes, [note(60, 0.5, 1)]);
  assert.equal(legacy.tracks[0].cc?.[0].time_sec, 1);
  assert.equal(legacy.tracks[0].pitch_bend?.[0].time_sec, 0.5);
  const { mapping_version, ...v2 } = raw;
  assert.deepEqual(readWorkerSeconds(workerResponseSchema.parse({ ...v2, protocol_version: 2,
    device: 'cpu', loaded_weights: { 'bytedance_piano/key_release.pt': 'a'.repeat(64) } }), 120), raw);
});

test('tracked 2/4 keeps isolated fermatas in the map and rejects unstable or weak beat evidence', () => {
  const makeRaw = (times: number[], source: RawSeconds['beat_source'] = 'beat_this'): RawSeconds => ({
    ...raw, beat_source: source, beats_sec: times.map(time_sec => ({ time_sec })),
    downbeats_sec: times.filter((_, i) => i % 2 === 0).map(time_sec => ({ time_sec })),
  });
  const stable = makeRaw([0, 2.9, 3.4, 3.9, 4.4, 4.89, 5.38, 8.28, 8.78, 9.28, 9.78, 10.28]);
  const meter = trackedDupleMeter(stable)!;
  assert.deepEqual(meter, { numerator: 2, denominator: 4 });
  const grid = gridFromTrackedBeats(stable, 0, 120, meter)!;
  assert.ok(grid.confidence > 0.9);
  assert.equal(grid.beats[1].quarter, 1);
  assert.equal(buildReferenceFacts(stable, 11, grid).timing_basis, 'nearest_grid_pulse');
  const target = { bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000 };
  const options = { emptyLite: true, useTempoMap: true, insertBeat: 0, bpm: 120, meter,
    originSeconds: 0, sections: [] };
  const { timeline } = planTranscriptionImport(stable, target, { ...options, grid });
  assert.ok(timeline?.tempo_map?.length);
  assert.equal(timeline.numerator, 2);
  assert.ok(Math.abs(beatSeconds(timeline, 1) - 2.9) < 1e-9);
  assert.ok(Math.abs(beatSeconds(timeline, 7) - 8.28) < 1e-9);

  const withSubdivision = { ...stable, beats_sec: [
    ...stable.beats_sec.slice(0, 3), { time_sec: 3.65 }, ...stable.beats_sec.slice(3),
  ] };
  assert.deepEqual(trackedDupleMeter(withSubdivision), meter);
  assert.deepEqual(gridFromTrackedBeats(withSubdivision, 0, 120, meter)?.beats, grid.beats);

  for (const weak of [
    makeRaw([0, 0.2, 1.6, 1.95, 3.7, 4.1, 4.6, 6.8, 7.1, 7.9, 10.2]),
    makeRaw([0, 0.5, 1, 1.5, 2], 'dsp'),
    makeRaw([0, 2.9, 3.4, 3.9, 4.4]),
  ]) {
    assert.equal(trackedDupleMeter(weak), undefined);
    const weakGrid = gridFromTrackedBeats(weak, 0, 120, meter);
    assert.equal(weakGrid, undefined);
    assert.equal(planTranscriptionImport(weak, target, { ...options, grid: weakGrid }).timeline, undefined);
    assert.equal(buildReferenceFacts(weak, 11, weakGrid).timing_basis, 'unavailable');
  }
});

test('solo piano overtone filtering preserves close ornaments, attacks and physical timing', () => {
  const result = spawnSync('python3', ['-B', '-c', `
import sys
sys.path.insert(0, 'scripts')
from amt_worker import piano_for
from unittest.mock import patch

def note(t, duration, pitch, velocity):
    return dict(start_sec=t, duration_sec=duration, pitch=pitch, velocity=velocity)
spike = note(0.20, 0.014, 79, 29)
octave_spike = note(1.705, 0.009, 90, 78)
notes = [note(0.1, 0.5, 60, 100), spike, note(0.45, 0.013, 84, 35),
         note(0.50, 0.016, 85, 40), note(0.75, 0.025, 91, 28),
         note(1, 0.017, 95, 43), note(1.2, 0.019, 72, 34),
         note(1.4, 0.5, 64, 90), note(1.403, 0.018, 83, 82),
         note(1.7, 0.18, 78, 75), octave_spike, note(2.04, 0.14, 78, 75),
         note(2.07, 0.014, 90, 75)]
cc = [dict(time_sec=3, controller=64, value=0)]
with patch('amt_worker.specialist', return_value=((notes, cc), 'hash', 'cpu')):
    for prune in (False, True):
        result, _ = piano_for(None, 'lead', 0, 'Piano', None, {}, {}, None, 3, None, prune_spikes=prune)
        assert result['notes'] == ([n for n in notes if n not in (spike, octave_spike)] if prune else notes), result
        assert result['cc'] == cc
`], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
