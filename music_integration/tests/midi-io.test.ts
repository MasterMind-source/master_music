import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  midiBeatToSeconds, midiSecondsToBeat, midiSecondsToTick, midiTickToSeconds, parseMidiBuffer,
} from '../packages/core/midi-io.js';

function vlq(value: number): number[] {
  const bytes = [value & 0x7f];
  for (let left = value >>> 7; left; left >>>= 7) bytes.unshift((left & 0x7f) | 0x80);
  return bytes;
}

const event = (delta: number, ...data: number[]) => [...vlq(delta), ...data];
const meta = (delta: number, type: number, data: Iterable<number>) => {
  const bytes = [...data];
  return event(delta, 0xff, type, ...vlq(bytes.length), ...bytes);
};
const end = (delta = 0) => meta(delta, 0x2f, []);
const tempo = (delta: number, micros: number) => meta(delta, 0x51, [micros >> 16, (micros >> 8) & 255, micros & 255]);
const meter = (delta: number, numerator: number, denominator: number) =>
  meta(delta, 0x58, [numerator, Math.log2(denominator), 24, 8]);

function smf(format: number, division: number, ...tracks: number[][]): Buffer {
  const header = Buffer.from('4d54686400000006000000000000', 'hex');
  header.writeUInt16BE(format, 8);
  header.writeUInt16BE(tracks.length, 10);
  header.writeUInt16BE(division, 12);
  const chunks = tracks.flatMap(bytes => {
    const chunk = Buffer.alloc(8);
    chunk.write('MTrk');
    chunk.writeUInt32BE(bytes.length, 4);
    return [chunk, Buffer.from(bytes)];
  });
  return Buffer.concat([header, ...chunks]);
}

function near(actual: number, expected: number, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} differs from ${expected}`);
}

test('SMF rejects asynchronous Type 2, SMPTE division, and invalid headers with structured errors', () => {
  assert.throws(() => parseMidiBuffer(smf(2, 480, end())), {
    category: 'invalid_input', code: 'midi_type_2_unsupported', details: { format: 2 },
  });
  assert.throws(() => parseMidiBuffer(smf(1, 0xe728, end())), {
    category: 'invalid_input', code: 'midi_smpte_timecode_unsupported', details: { division: 0xe728 },
  });
  assert.throws(() => parseMidiBuffer(smf(3, 480, end())), { code: 'midi_format_unsupported' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, end(), end())), { code: 'midi_invalid_track_count' });
  assert.throws(() => parseMidiBuffer(smf(1, 0, end())), { code: 'midi_invalid_ppq' });
});

test('SMF rejects truncated chunks, messages, and invalid running status', () => {
  assert.throws(() => parseMidiBuffer(smf(0, 480, end()).subarray(0, -1)), { code: 'midi_truncated_chunk' });
  const missingTrack = smf(1, 480, end());
  missingTrack.writeUInt16BE(2, 10);
  assert.throws(() => parseMidiBuffer(missingTrack), { code: 'midi_missing_track' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, [0x81])), { code: 'midi_truncated_vlq' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, [0x00, 0xff, 0x03, 0x04, 0x65])), { code: 'midi_truncated_event_payload' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, [0x00, 0x90, 0x40])), { code: 'midi_invalid_channel_event' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, event(0, 0x90, 64, 100))), { code: 'midi_missing_end_of_track' });
  assert.throws(() => parseMidiBuffer(smf(0, 480, [...end(), ...end()])), { code: 'midi_invalid_end_of_track' });
  for (const cancellation of [meta(0, 0x01, [65]), event(0, 0xf0, 1, 0xf7)]) {
    const bytes = [...event(0, 0x90, 64, 100), ...cancellation, ...event(1, 64, 0), ...end()];
    assert.throws(() => parseMidiBuffer(smf(0, 480, bytes)), { code: 'midi_missing_running_status' });
  }
});

test('SMF Types 0 and 1 split by physical track and channel and preserve ordered patch changes', () => {
  const performance = [
    ...meta(0, 0x03, Buffer.from('Drum kit and keys')),
    ...event(0, 0x99, 36, 110),
    ...event(0, 0xb2, 32, 4), ...event(0, 0, 3), ...event(0, 0xc2, 11),
    ...event(7, 0x92, 62, 104), ...event(0, 0xc2, 21), ...event(0, 0x92, 60, 99),
    ...event(0, 0xb2, 0, 6), ...event(6, 0xc2, 31), ...event(0, 0x92, 60, 70),
    ...event(0, 0x89, 36, 0), ...event(3, 0x82, 60, 0), ...event(0, 62, 0),
    ...event(2, 60, 0), ...event(0, 0xcf, 37), ...end(),
  ];
  const type0 = parseMidiBuffer(smf(0, 960, performance));
  const type1 = parseMidiBuffer(smf(1, 960, end(), performance, [...event(3, 0xb2, 7, 99), ...end()]));
  const expected = [[0, 2, 0], [0, 9, 1], [0, 15, 2]];
  for (const parsed of [type0, type1]) {
    assert.deepEqual(parsed.tracks.map(track => [track.physical_track, track.channel, track.logical_track]),
      parsed.format === 0 ? expected : [...expected.map(([, ch, index]) => [1, ch, index]), [2, 2, 3]]);
    const [keys, drums, patchOnly] = parsed.tracks;
    assert.equal(keys.index, keys.logical_track);
    assert.equal(keys.name, 'Drum kit and keys');
    assert.equal(keys.is_drums, false);
    assert.equal(drums.is_drums, true);
    assert.equal(patchOnly.program, 37);
    assert.equal(patchOnly.note_count, 0);
    assert.deepEqual([keys.note_count, keys.cc_count, keys.pitch_bend_count, keys.pitch_range], [3, 3, 0, { min: 60, max: 62 }]);
    assert.deepEqual([keys.program, keys.initial_bank], [11, { msb: 3, lsb: 4 }]);
    assert.deepEqual(keys.bank_changes.map(cc => [cc.tick, cc.controller, cc.value]), [[0, 32, 4], [0, 0, 3], [7, 0, 6]]);
    assert.deepEqual(keys.program_changes.map(change => [change.tick, change.program, change.bank.msb, change.bank.lsb]),
      [[0, 11, 3, 4], [7, 21, 3, 4], [13, 31, 6, 4]]);
    assert.deepEqual(keys.notes.map(note => [note.pitch, note.tick, note.end_tick, note.velocity, note.start, note.length]), [
      [60, 7, 16, 99, 7 / 960, 9 / 960], [62, 7, 16, 104, 7 / 960, 9 / 960], [60, 13, 18, 70, 13 / 960, 5 / 960],
    ]);
  }
});

test('SMF decodes UTF-8 first and falls back to GB18030 for track names and other text', () => {
  const chinese = '迟迟🎵';
  // GB18030 includes a four-byte encoding for the supplementary-plane character.
  const gb18030 = Buffer.from('b3d9b3d99439c139', 'hex');
  const midi = parseMidiBuffer(smf(1, 480, [
    ...meta(0, 0x01, gb18030), ...end(),
  ], [
    ...meta(0, 0x03, Buffer.from(chinese, 'utf8')), ...event(0, 0xc0, 7), ...end(),
  ], [
    ...meta(0, 0x03, gb18030), ...event(0, 0xc1, 8), ...end(),
  ]));
  assert.deepEqual(midi.tracks.map(track => track.name), [chinese, chinese]);
  assert.deepEqual(midi.meta_text.map(text => [text.physical_track, text.type, text.text]),
    [[0, 1, chinese], [1, 3, chinese], [2, 3, chinese]]);
});

test('SMF retains all timing changes and computes coordinates through tempo and meter boundaries', () => {
  const midi = parseMidiBuffer(smf(1, 480, [
    ...tempo(240, 600_000), ...tempo(720, 900_000), ...tempo(480, 1_000_000), ...end(),
  ], [
    ...meter(600, 7, 8), ...tempo(360, 300_000),
    ...meter(1320, 5, 4), ...meter(120, 3, 4), ...end(),
  ], [
    ...event(720, 0x90, 60, 99), ...event(3279, 0x90, 60, 0), ...end(1),
  ]));
  assert.equal(midi.bpm, 120);
  assert.deepEqual(midi.tempo_map.map(p => [p.tick, p.beat, p.microseconds_per_quarter]), [
    [0, 0, 500_000], [240, 0.5, 600_000], [960, 2, 900_000], [960, 2, 300_000], [1440, 3, 1_000_000],
  ]);
  assert.deepEqual(midi.meter_map.map(p => [p.tick, p.beat, p.numerator, p.denominator]), [
    [0, 0, 4, 4], [600, 1.25, 7, 8], [2280, 4.75, 5, 4], [2400, 5, 3, 4],
  ]);
  [0, 0.25, 1.15, 1.15, 1.45].forEach((seconds, i) => near(midi.tempo_map[i].seconds, seconds));
  [0, 0.7, 3.2, 3.45].forEach((seconds, i) => near(midi.meter_map[i].seconds, seconds));
  for (const [tick, seconds] of [[0, 0], [120, 0.125], [240, 0.25], [720, 0.85], [960, 1.15], [1200, 1.3], [1440, 1.45], [2400, 3.45], [4000, 1.45 + 2560 / 480]]) {
    near(midiTickToSeconds(midi, tick), seconds);
    near(midiSecondsToTick(midi, seconds), tick);
    near(midiBeatToSeconds(midi, tick / 480), seconds);
    near(midiSecondsToBeat(midi, seconds), tick / 480);
  }
  assert.deepEqual(midi.bars.map(bar => [bar.number, bar.start.tick, bar.end.tick, bar.numerator, bar.denominator]), [
    [1, 0, 600, 4, 4], [2, 600, 2280, 7, 8], [3, 2280, 2400, 5, 4], [4, 2400, 3840, 3, 4], [5, 3840, 5280, 3, 4],
  ]);
  assert.deepEqual(midi.bars[3].start, midi.bars[2].end);
  near(midi.bars[4].start.seconds, 6.45);
  near(midi.first_note!.seconds, 0.85);
  assert.equal(midi.last_note_end?.tick, 3999);
  assert.equal(midi.end_of_track.tick, 4000);
});

test('SMF trim carries active CC and expression state and preserves microtiming and same-tick order', () => {
  const source = smf(0, 480, [
    ...event(0, 0xb0, 7, 100), ...event(0, 10, 42), ...event(0, 0, 1), ...event(0, 0xc0, 5),
    ...event(40, 0xb0, 0, 2), ...event(0, 64, 0), ...event(0, 11, 20),
    ...tempo(960, 625_000), ...event(900, 0xb0, 11, 92), ...event(0, 64, 127),
    ...event(0, 0xe0, 1, 64), ...event(0, 0xb1, 7, 70),
    ...event(29, 0xb0, 7, 110),
    ...tempo(44, 300_000), ...tempo(0, 400_000),
    ...event(0, 0xb0, 91, 17), ...event(0, 11, 83), ...event(0, 64, 1), ...event(0, 64, 127),
    ...event(0, 0x90, 60, 79), ...event(3, 0xb0, 64, 0),
    ...event(6, 0x90, 60, 0), ...event(2, 0xc0, 10), ...end(),
  ]);
  const original = parseMidiBuffer(source);
  const trimmed = parseMidiBuffer(source, { trim_leading_silence: 'first_note' });
  const byBar = parseMidiBuffer(source, { trim_leading_silence: 'bar' });
  assert.equal(original.first_note?.tick, 1973);
  assert.deepEqual(original.tracks[0].cc.slice(0, 3).map(cc => [cc.tick, cc.controller, cc.value]), [[0, 7, 100], [0, 10, 42], [0, 0, 1]]);
  assert.deepEqual(trimmed.trim_offset, original.first_note);
  assert.deepEqual(trimmed.first_note, { tick: 0, beat: 0, seconds: 0 });
  assert.equal(byBar.trim_offset.tick, 1920);
  assert.equal(byBar.first_note?.beat, 53 / 480);
  near(byBar.first_note!.seconds, 53 / 480 * 0.625);
  assert.deepEqual(trimmed.tempo_map.map(p => [p.tick, p.microseconds_per_quarter]), [[0, 300_000], [0, 400_000]]);
  assert.deepEqual(byBar.tempo_map.map(p => [p.tick, p.microseconds_per_quarter]), [[0, 625_000], [53, 300_000], [53, 400_000]]);
  assert.deepEqual(trimmed.grid_alignment, original.grid_alignment);
  const [track, secondChannel] = trimmed.tracks;
  assert.deepEqual(track.cc.map(cc => [cc.tick, cc.controller, cc.value]), [
    [0, 10, 42], [0, 0, 1], [0, 0, 2], [0, 11, 92], [0, 64, 127], [0, 7, 110],
    [0, 91, 17], [0, 11, 83], [0, 64, 1], [0, 64, 127], [3, 64, 0],
  ]);
  assert.equal(track.cc.at(-1)?.beat, 3 / 480);
  assert.ok(track.cc.slice(1).every((cc, i) => cc.order > track.cc[i].order));
  assert.deepEqual(secondChannel.cc.map(cc => [cc.tick, cc.controller, cc.value]), [[0, 7, 70]]);
  assert.deepEqual(track.notes.map(note => [note.start, note.length, note.velocity]), [[0, 9 / 480, 79]]);
  assert.equal(byBar.tracks[0].cc.find(cc => cc.controller === 7 && cc.value === 110)?.beat, 9 / 480);
  assert.deepEqual(track.pitch_bend?.map(bend => [bend.tick, bend.beat, bend.value]), [[0, 0, 1]]);
  assert.deepEqual(track.program_changes.map(p => [p.tick, p.program, p.bank.msb]), [[0, 5, 1], [11, 10, 2]]);
  assert.ok(track.cc[1].order < track.program_changes[0].order && track.program_changes[0].order < track.cc[2].order);
});

test('SMF keeps zero-length notes and a held key through the exact End of Track tick', () => {
  const midi = parseMidiBuffer(smf(0, 961, [
    ...event(1, 0x90, 60, 90), ...event(0, 60, 0),
    ...event(961, 0x90, 64, 91), ...end(3),
  ]));
  assert.deepEqual(midi.tracks[0].notes.map(note => [note.tick, note.end_tick, note.length, note.end_order]), [
    [1, 1, 0, 1], [962, 965, 3 / 961, null],
  ]);
  assert.equal(midi.grid_alignment.strict_count, 0);
  assert.equal(midi.grid_alignment.within_tolerance_count, 2);
  assert.equal(midi.bars.length, 1);
});

test('SMF benchmark parses all 146 source bars of 迟迟(1).mid', async t => {
  let file: Buffer;
  try {
    file = await readFile('/home/master/data/downloads/unsorted/迟迟(1).mid');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    t.skip('External 迟迟(1).mid fixture is absent');
    return;
  }
  const midi = parseMidiBuffer(file);
  assert.deepEqual([midi.format, midi.ticks_per_quarter, midi.physical_track_count, midi.tracks.length], [1, 960, 2, 1]);
  const [track] = midi.tracks;
  assert.deepEqual([track.physical_track, track.logical_track, track.channel, track.program], [1, 0, 0, 0]);
  assert.deepEqual([track.note_count, track.cc_count, track.pitch_bend_count], [1086, 183, 0]);
  assert.equal(track.cc.filter(event => event.controller === 64).length, 181);
  assert.equal(track.cc.filter(event => event.controller === 7).length, 1);
  assert.equal(track.cc.filter(event => event.controller === 10).length, 1);
  assert.deepEqual([midi.bpm, midi.numerator, midi.denominator], [120, 4, 4]);
  assert.equal(midi.first_note?.tick, 7931);
  near(midi.first_note!.beat, 7931 / 960);
  near(midi.first_note!.seconds, 7931 / 1920);
  assert.equal(midi.last_note_end?.tick, 557207);
  near(midi.last_note_end!.beat, 557207 / 960);
  near(midi.last_note_end!.seconds, 557207 / 1920);
  assert.equal(midi.bars.length, 146);
  for (const [i, bar] of midi.bars.entries()) {
    assert.equal(bar.number, i + 1);
    assert.deepEqual(bar.start, { tick: i * 3840, beat: i * 4, seconds: i * 2 });
    assert.deepEqual(bar.end, { tick: (i + 1) * 3840, beat: (i + 1) * 4, seconds: (i + 1) * 2 });
  }
  assert.equal(midi.bars[2].start.tick, 7680);
  const lastBar = midi.bars.at(-1)!;
  assert.equal(midi.last_note_end!.tick - lastBar.start.tick, 407);
  assert.ok(track.notes.some(note => note.tick < lastBar.start.tick && note.end_tick > lastBar.start.tick));
  assert.deepEqual([midi.grid_alignment.strict_count, midi.grid_alignment.within_tolerance_count], [6, 88]);
  near(midi.grid_alignment.strict_ratio, 0.0055, 0.00003);
  near(midi.grid_alignment.within_tolerance_ratio, 0.081, 0.00004);
});
