const test = require("node:test");
const assert = require("node:assert/strict");
const { MAX_PENDING_TAKES, VocalTakeSession } = require("../src/vocal-take-session.ts");

const vocalMetronome = (() => {
  const { outputFiles } = require("esbuild").buildSync({
    entryPoints: [require.resolve("../src/vocal-capture.ts")],
    bundle: true, write: false, platform: "node", format: "cjs",
  });
  const capture = {};
  new Function("module", outputFiles[0].text)(capture);
  return capture.exports.vocalMetronome;
})();

test("metronome follows tempo and meter changes after a fixed four-beat count-in", () => {
  const timeline = {
    bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000,
    tempo_map: [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 60 }],
    meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 },
      { beat: 7, numerator: 3, denominator: 8 }],
  };
  const metro = vocalMetronome({ timeline, startBeat: 0, countIn: true });
  assert.equal(metro.countInSeconds, 2);
  assert.deepEqual(Array.from({ length: 4 }, () => metro.next().seconds), [-2, -1.5, -1, -0.5]);
  const clicks = Array.from({ length: 9 }, () => metro.next());
  assert.equal(clicks[5].seconds, 3.0);
  assert.deepEqual(clicks.map(click => click.seconds), [0, 0.5, 1, 1.5, 2, 3, 4, 5, 5.5]);
  assert.deepEqual(clicks.map(click => click.beat), [1, 2, 3, 4, 1, 2, 3, 1, 2]);
  const midBar = vocalMetronome({ timeline, startBeat: 5.5, countIn: true });
  assert.equal(midBar.countInSeconds, 4);
  for (let i = 0; i < 4; i++) assert.equal(midBar.next().phase, "count-in");
  assert.equal(midBar.next().audible, false);
  assert.deepEqual(midBar.next(), { phase: "recording", seconds: 0.5, beat: 3, beatsPerBar: 3, audible: true });
});

test("recording starts at the 300 BPM 4/32 change with the metronome on or off", () => {
  const timeline = {
    bpm: 120, numerator: 4, denominator: 4, sample_rate: 48000,
    tempo_map: [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 300 }],
    meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 4, denominator: 32 }],
  };
  for (const metronome of [true, false]) {
    const metro = vocalMetronome({ timeline, startBeat: 4, metronome, countIn: false });
    assert.deepEqual(metro.next(), { phase: "recording", seconds: 0, beat: 1, beatsPerBar: 4, audible: true });
    assert.ok(Math.abs(metro.next().seconds - 0.025) < 1e-9);
  }
});

test("metronome accepts both engine beat interval limits", () => {
  for (const [bpm, denominator, seconds] of [[1000, 64, 0.00375], [1, 1, 240]]) {
    const timeline = { bpm, numerator: 4, denominator, sample_rate: 48000 };
    const metro = vocalMetronome({ timeline, startBeat: 0, countIn: true });
    assert.equal(metro.countInSeconds, 4 * seconds);
  }
});

const taskId = "vocal-task";
const placement = { trackId: "vocals", expectedRevision: 7 };
const receipt = {
  track_id: "vocals",
  region_id: "region-1",
  undo_track_id: "vocals",
  revision: 8,
  history_groups: { undo_group_ids: ["audio-import-1"], redo_group_ids: [] },
};

function take(takeId) {
  return {
    takeId, stagedToken: `token-${takeId}`, previewUrl: `master-media://preview/${takeId}`,
    sampleRate: 48000, channels: 1, frames: 72000, durationSec: 1.5, sha256: "a".repeat(64), peakDb: -6,
  };
}

function setup(overrides = {}) {
  const calls = [];
  const session = new VocalTakeSession(taskId, {
    async commitTake(task, input) {
      calls.push(["commit", task, input]);
      return overrides.commitTake ? overrides.commitTake(input) : receipt;
    },
    async discardTake(task, takeId) {
      calls.push(["discard", task, takeId]);
      await overrides.discardTake?.(takeId);
    },
  });
  return { session, calls };
}

function addTakes(session, ...ids) {
  for (const id of ids) assert.equal(session.addTake(take(id)), true);
}

test("records three numbered takes in order and publishes stable, immutable snapshots", () => {
  const { session, calls } = setup();
  const { getState, subscribe } = session;
  const initial = getState();
  assert.equal(initial.status, "idle");
  assert.strictEqual(getState(), initial);

  const seen = [];
  const unsubscribe = subscribe(() => seen.push(getState()));
  addTakes(session, "a", "b", "c");
  assert.equal(MAX_PENDING_TAKES, 3);
  assert.deepEqual(seen.map(state => state.selectedTakeId), ["a", "b", "c"]);
  assert.deepEqual(seen.map(state => state.takes.length), [1, 2, 3]);
  const full = getState();
  assert.equal(full.status, "ready");
  assert.deepEqual(full.takes, ["a", "b", "c"].map((id, index) => ({
    ...take(id), takeNumber: index + 1, label: `Take ${index + 1}`, status: "pending",
  })));
  assert.equal(session.canAddTake(), false);
  assert.equal(session.addTake(take("d")), false);
  assert.strictEqual(getState(), full);
  assert.ok(Object.isFrozen(full) && Object.isFrozen(full.takes) && Object.isFrozen(full.takes[0]));
  assert.deepEqual(initial.takes, []);
  unsubscribe();
  session.selectTake("a");
  assert.equal(seen.length, 3);
  assert.deepEqual(calls, []);
});

test("switches entire previews with one auditioning take and independent selection", () => {
  const { session, calls } = setup();
  addTakes(session, "a", "b");
  assert.equal(session.setAuditioningTake("a"), true);
  assert.equal(session.getState().auditioningTakeId, "a");
  assert.equal(session.getState().selectedTakeId, "b");
  assert.equal(session.setAuditioningTake("b"), true);
  assert.equal(session.getState().auditioningTakeId, "b");

  const auditioning = session.getState();
  assert.equal(session.setAuditioningTake("missing"), false);
  assert.equal(session.selectTake("missing"), false);
  assert.strictEqual(session.getState(), auditioning);
  assert.equal(session.selectTake("a"), true);
  assert.equal(session.getState().selectedTakeId, "a");
  assert.equal(session.getState().auditioningTakeId, null);
  session.setAuditioningTake("a");
  assert.equal(session.setAuditioningTake(null), true);
  assert.equal(session.getState().auditioningTakeId, null);
  session.setAuditioningTake("a");
  addTakes(session, "c");
  assert.equal(session.getState().selectedTakeId, "c");
  assert.equal(session.getState().auditioningTakeId, null);
  assert.deepEqual(calls, []);
});

test("explicit discard frees capacity and take numbers never repeat", async () => {
  const { session, calls } = setup();
  addTakes(session, "a", "b", "c");
  session.setAuditioningTake("a");
  await session.discardTake("a");
  assert.deepEqual(calls, [["discard", taskId, "a"]]);
  assert.equal(session.getState().auditioningTakeId, null);
  assert.equal(session.getState().selectedTakeId, "c");
  assert.equal(session.canAddTake(), true);
  assert.equal(session.addTake(take("b")), false);
  assert.equal(session.addTake(take("a")), false);
  addTakes(session, "d");
  assert.deepEqual(session.getState().takes.map(entry => entry.label), ["Take 2", "Take 3", "Take 4"]);
  await session.discardTake("d");
  await session.discardTake("d");
  assert.equal(session.getState().selectedTakeId, "c");
  assert.deepEqual(calls, [["discard", taskId, "a"], ["discard", taskId, "d"]]);
});

test("commits exactly the selected take and returns the original undo receipt after cleanup", async () => {
  const commit = Promise.withResolvers();
  const staged = new Set(["a", "b", "c"]);
  const { session, calls } = setup({
    commitTake(input) {
      assert.equal(staged.delete(input.takeId), true);
      return commit.promise;
    },
    discardTake(id) {
      assert.equal(staged.delete(id), true);
    },
  });
  addTakes(session, "a", "b", "c");
  session.selectTake("b");
  session.setAuditioningTake("a");
  const pending = session.commitSelectedTake({ ...placement, trackId: null, startSample: 0, latencySamples: 64 });
  const onlyCommit = ["commit", taskId, {
    takeId: "b", stagedToken: "token-b", trackId: null, expectedRevision: 7, startSample: 0, latencySamples: 64,
  }];
  assert.deepEqual(calls, [onlyCommit]);
  assert.equal(session.getState().status, "committing");
  assert.equal(session.getState().auditioningTakeId, null);
  assert.equal(session.getState().committedTakeId, null);
  assert.equal(session.selectTake("a"), false);
  assert.equal(session.setAuditioningTake("a"), false);
  await assert.rejects(session.commitSelectedTake(placement), /recording_take_session_busy/);
  await assert.rejects(session.discardAll(), /recording_take_session_busy/);
  assert.deepEqual(calls, [onlyCommit]);

  commit.resolve(receipt);
  assert.strictEqual(await pending, receipt);
  assert.deepEqual(calls, [onlyCommit, ["discard", taskId, "a"], ["discard", taskId, "c"]]);
  assert.equal(staged.size, 0);
  assert.deepEqual(session.getState(), {
    takes: [{ ...take("b"), takeNumber: 2, label: "Take 2", status: "committed" }],
    selectedTakeId: "b", auditioningTakeId: null, committedTakeId: "b", status: "committed",
    commitError: null, discardErrors: [],
  });
  assert.equal(session.canAddTake(), false);
  await assert.rejects(session.commitSelectedTake(placement), /recording_take_already_committed/);
  await session.discardAll();
  await session.discardTake("b");
  assert.equal(calls.length, 3);
});

test("validates selection and rejects mixed positions before sending a beat-based commit", async () => {
  const { session, calls } = setup();
  await assert.rejects(session.commitSelectedTake(placement), /recording_take_not_selected/);
  addTakes(session, "a");
  await assert.rejects(session.commitSelectedTake({ ...placement, startBeat: 0, startSample: 0 }), /recording_take_position_conflict/);
  assert.deepEqual(calls, []);
  assert.equal(session.getState().status, "ready");
  await session.commitSelectedTake({ ...placement, startBeat: 0, latencySamples: 0 });
  assert.deepEqual(calls, [["commit", taskId, {
    ...placement, takeId: "a", stagedToken: "token-a", startBeat: 0, latencySamples: 0,
  }]]);
});

test("uncertain commit preserves the error and blocks resubmission even after selection changes or cleanup", async () => {
  for (const failure of [
    new Error("Error invoking remote method 'recording:commitTake': Error: recording_commit_uncertain"),
    Object.assign(new Error("Receipt unavailable"), { code: "recording_commit_uncertain" }),
  ]) {
    const { session, calls } = setup({ commitTake() { throw failure; } });
    addTakes(session, "a", "b");
    await assert.rejects(session.commitSelectedTake(placement), error => error === failure);
    const failed = session.getState();
    assert.equal(failed.status, "error");
    assert.equal(failed.committedTakeId, null);
    assert.equal(failed.takes[1].status, "commit-failed");
    assert.equal(failed.commitError.takeId, "b");
    assert.equal(failed.commitError.uncertain, true);
    assert.match(failed.commitError.message, /recording_commit_uncertain/);
    assert.equal(session.canAddTake(), false);
    await assert.rejects(session.commitSelectedTake(placement), /recording_commit_uncertain/);
    assert.equal(session.selectTake("a"), true);
    await assert.rejects(session.commitSelectedTake(placement), /recording_commit_uncertain/);
    await session.discardAll();
    assert.equal(session.getState().commitError, failed.commitError);
    assert.deepEqual(session.getState().takes, []);
    assert.deepEqual(calls, [
      ["commit", taskId, { ...placement, takeId: "b", stagedToken: "token-b" }],
      ["discard", taskId, "a"], ["discard", taskId, "b"],
    ]);
  }
});

test("a definite commit failure guards that take while allowing another selection", async () => {
  const failure = new Error("stale_expected_revision");
  const { session, calls } = setup({ commitTake(input) {
    if (input.takeId === "b") throw failure;
    return receipt;
  } });
  addTakes(session, "a", "b");
  await assert.rejects(session.commitSelectedTake(placement), error => error === failure);
  assert.deepEqual(session.getState().commitError, { takeId: "b", message: "stale_expected_revision", uncertain: false });
  assert.deepEqual(calls.map(([operation]) => operation), ["commit"]);
  session.selectTake("a");
  session.selectTake("b");
  await assert.rejects(session.commitSelectedTake(placement), /recording_take_already_submitted/);
  session.selectTake("a");
  assert.strictEqual(await session.commitSelectedTake(placement), receipt);
  assert.deepEqual(calls.map(([operation, , input]) => [operation, input.takeId ?? input]), [
    ["commit", "b"], ["commit", "a"], ["discard", "b"],
  ]);
  assert.equal(session.getState().commitError, null);
});

test("cleanup failures leave the successful commit intact and let the caller retry cleanup", async () => {
  let discardAttempts = 0;
  const { session, calls } = setup({ discardTake(id) {
    if (id === "a" && ++discardAttempts === 1) throw new Error("recording_take_already_gone");
  } });
  addTakes(session, "a", "b", "c");
  assert.strictEqual(await session.commitSelectedTake(placement), receipt);
  assert.equal(session.getState().committedTakeId, "c");
  assert.equal(session.getState().status, "committed");
  assert.deepEqual(session.getState().discardErrors, [{ takeId: "a", message: "recording_take_already_gone" }]);
  assert.deepEqual(session.getState().takes.map(entry => entry.takeId), ["a", "c"]);
  await session.discardAll();
  assert.deepEqual(session.getState().takes.map(entry => entry.takeId), ["c"]);
  assert.deepEqual(session.getState().discardErrors, []);
  assert.deepEqual(calls.slice(1), [["discard", taskId, "a"], ["discard", taskId, "b"], ["discard", taskId, "a"]]);
});

test("cancel cleans every pending take and resets selection and audition without committing", async () => {
  const { session, calls } = setup();
  addTakes(session, "a", "b", "c");
  session.setAuditioningTake("b");
  await session.discardAll();
  assert.deepEqual(session.getState(), {
    takes: [], selectedTakeId: null, auditioningTakeId: null, committedTakeId: null, status: "idle",
    commitError: null, discardErrors: [],
  });
  await session.discardAll();
  assert.deepEqual(calls, ["a", "b", "c"].map(id => ["discard", taskId, id]));
  addTakes(session, "d");
  assert.equal(session.getState().takes[0].takeNumber, 4);
});

test("cancel attempts remaining discards after a failure and retains only failed takes for retry", async () => {
  const discard = Promise.withResolvers();
  let first = true;
  const { session, calls } = setup({ discardTake(id) {
    if (id === "a" && first) {
      first = false;
      return discard.promise;
    }
  } });
  addTakes(session, "a", "b");
  session.setAuditioningTake("b");
  const cancel = session.discardAll();
  assert.equal(session.getState().status, "discarding");
  assert.equal(session.getState().auditioningTakeId, null);
  assert.equal(session.canAddTake(), false);
  assert.equal(session.addTake(take("c")), false);
  await assert.rejects(session.discardTake("a"), /recording_take_session_busy/);
  await assert.rejects(session.commitSelectedTake(placement), /recording_take_session_busy/);
  discard.reject(new Error("staging_unavailable"));
  await assert.rejects(cancel, /recording_discard_failed: staging_unavailable/);
  assert.equal(session.getState().status, "error");
  assert.equal(session.getState().selectedTakeId, "a");
  assert.deepEqual(session.getState().takes.map(entry => entry.takeId), ["a"]);
  assert.deepEqual(session.getState().discardErrors, [{ takeId: "a", message: "staging_unavailable" }]);
  await session.discardAll();
  assert.equal(session.getState().status, "idle");
  assert.deepEqual(calls, ["a", "b", "a"].map(id => ["discard", taskId, id]));
});
