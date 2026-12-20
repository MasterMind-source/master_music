const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPlayhead,
  playbackBeat,
  splitPosition,
} = require("../src/arranger-playhead.ts");

const timeline = {
  bpm: 120, sample_rate: 48000, numerator: 4, denominator: 4,
  tempo_map: [{ beat: 0, bpm: 120 }, { beat: 8, bpm: 60 }],
};
const playback = { timeline, seconds: 4 };

test("the playhead starts at the saved location and publishes exact frame and seek positions", () => {
  const head = createPlayhead(2.75);
  assert.equal(head.read(), 2.75);
  const positions = [];
  const unsubscribe = head.subscribe(beat => positions.push(beat));
  head.move(playbackBeat(playback, 0.125));
  head.move(playbackBeat(playback, 0.141));
  head.move(playbackBeat(playback, 0.141));
  head.move(playbackBeat(playback, 1.375));
  assert.deepEqual(positions, [8.125, 8.141, 9.375]);
  assert.equal(head.read(), 9.375);
  unsubscribe();
  head.move(20);
  assert.equal(head.read(), 20);
  assert.equal(positions.length, 3);
});

test("split positions use the media clock through a tempo change at beat and sample precision", () => {
  const head = createPlayhead(0);
  const displayed = [];
  head.subscribeDisplay(() => displayed.push(head.readDisplay()));
  head.show(playbackBeat(playback, 0.125), 0.125, 2);
  const exactBeat = playbackBeat(playback, 0.1733125);
  head.move(exactBeat);
  const { beat: lastDisplayedBeat } = head.readDisplay();
  assert.equal(displayed.length, 1);
  assert.equal(head.read(), exactBeat);
  const clip = { start: 8.15, length: 0.1 };
  const region = { position_samples: 199200, length_samples: 4800 };
  assert.equal(splitPosition(lastDisplayedBeat, clip, undefined, timeline), undefined);
  assert.equal(splitPosition(exactBeat, clip, undefined, timeline), exactBeat);
  assert.equal(splitPosition(lastDisplayedBeat, undefined, region, timeline), undefined);
  assert.equal(splitPosition(exactBeat, undefined, region, timeline), 200319);
  head.show(exactBeat, 0.1733125, 2);
  assert.deepEqual(displayed.at(-1), { beat: exactBeat, time: 0.1733125, duration: 2 });
});

test("clip and region endpoints remain excluded and midpoint fallback stays opt-in", () => {
  const clip = { start: 8, length: 2 };
  const region = { position_samples: 192000, length_samples: 96001 };
  assert.equal(splitPosition(8, clip, undefined, timeline), undefined);
  assert.equal(splitPosition(10, clip, undefined, timeline), undefined);
  assert.equal(splitPosition(8, clip, undefined, timeline, true), 9);
  assert.equal(splitPosition(8, undefined, region, timeline), undefined);
  assert.equal(splitPosition(12, undefined, region, timeline), undefined);
  assert.equal(splitPosition(12, undefined, region, timeline, true), 240000);
  assert.equal(
    splitPosition(12, undefined, { ...region, length_samples: 1 }, timeline, true),
    undefined,
  );
});
