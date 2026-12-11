const test = require("node:test");
const assert = require("node:assert/strict");
const {
  humanizeNotes,
  inScale,
  interpolateVelocityBrush,
  legatoNotes,
  rootFromKey,
  snapBeat,
  snapOptions,
  velocityAt,
} = require("../src/piano-roll-utils.ts");

const note = (note_id, start, length, pitch = 60, velocity = 80) => ({
  note_id,
  start,
  length,
  pitch,
  velocity,
  channel: 0,
});

test("scale membership handles enharmonic roots and the five selectable scales", () => {
  assert.equal(rootFromKey("D♭"), 1);
  assert.equal(rootFromKey("F# minor"), 6);
  assert.equal(rootFromKey("Bb"), 10);
  const members = (root, scale) =>
    Array.from({ length: 12 }, (_, i) => i).filter((i) =>
      inScale(i, root, scale),
    );
  assert.deepEqual(members(0, "major"), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(members(9, "minor"), [0, 2, 4, 5, 7, 9, 11]);
  assert.deepEqual(members(0, "majorPentatonic"), [0, 2, 4, 7, 9]);
  assert.deepEqual(members(0, "minorPentatonic"), [0, 3, 5, 7, 10]);
  assert.deepEqual(members(0, "blues"), [0, 3, 5, 6, 7, 10]);
  assert.equal(inScale(25, 0, "off"), true);
  assert.equal(inScale(24, 11, "major"), false);
});

test("triplet and thirty-second snap use their exact beat steps", () => {
  const grids = Object.fromEntries(
    snapOptions.map(([beats, label]) => [label, beats]),
  );
  assert.equal(grids["1/32"], 0.125);
  assert.equal(snapBeat(0.18, grids["1/32"]), 0.125);
  assert.equal(snapBeat(0.61, grids["1/8T"]), 2 / 3);
  assert.equal(snapBeat(0.46, grids["1/16T"]), 0.5);
  assert.equal(snapBeat(-0.2, grids["1/16T"]), -1 / 6);
});

test("legato extends to the next onset including unselected notes and respects the clip end", () => {
  const notes = [
    note(5, 4, 0.25),
    note(1, 0.5, 0.25),
    note(2, 1.5, 0.25),
    note(3, 1.5, 0.25, 64),
    note(4, 3, 0.25),
  ];
  const edits = legatoNotes(notes, [1, 3, 4, 5], 3.5);
  assert.deepEqual(
    edits.map(({ note_id, length }) => [note_id, length]),
    [
      [1, 1],
      [3, 1.5],
      [4, 0.5],
    ],
  );
  assert.equal(
    edits[0].start + edits[0].length,
    notes.find((n) => n.note_id === 2).start,
  );
  assert.equal(notes[1].length, 0.25);
  assert.deepEqual(
    legatoNotes(
      [note(1, 0, 0.75), note(2, 0, 0.25), note(3, 0.5, 0.1), note(4, 2, 0.25)],
      [1, 2, 3, 4],
      4,
    ),
    [],
  );
});

test("humanize stays within timing, velocity and visible clip bounds", () => {
  const notes = [
    note(1, 1, 0.25, 60, 3),
    note(2, 1.5, 0.25),
    note(3, 1.74, 0.25, 60, 125),
    note(4, 0.8, 0.3),
  ];
  const draws = [0, 0, 0, 0, 1, 1, 0, 1];
  const edits = humanizeNotes(notes, 1, 2, () => draws.shift());
  assert.deepEqual(
    edits.map((n) => n.start),
    [1, 1.47, 1.75, 0.8],
  );
  assert.deepEqual(
    edits.map((n) => n.velocity),
    [1, 74, 127, 86],
  );
  assert.deepEqual(
    edits.map((n) => n.length),
    notes.map((n) => n.length),
  );
  assert.deepEqual(
    humanizeNotes(notes, 1, 2, () => 0.5),
    [],
  );
});

test("velocity brush interpolates every crossed stem in either direction and clamps outlying strokes", () => {
  const stems = [5, 25, 50, 50, 75, 95].map((x, noteId) => ({ noteId, x }));
  const a = { x: 25, y: 75 };
  const b = { x: 75, y: 5 };
  const expected = new Map([
    [1, 1],
    [2, velocityAt(40)],
    [3, velocityAt(40)],
    [4, 127],
  ]);
  assert.deepEqual(interpolateVelocityBrush(stems, a, b), expected);
  assert.deepEqual(interpolateVelocityBrush(stems, b, a), expected);
  assert.deepEqual(
    interpolateVelocityBrush(stems, { x: 50, y: 50 }, { x: 50, y: -50 }),
    new Map([
      [2, 127],
      [3, 127],
    ]),
  );
});
