const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const path = require("node:path");

async function fixture(t) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const parent = await tempDirectory("batch5a-");
  const root = path.join(parent, "task");
  const task = await openTask(root, path.resolve(__dirname, "../build/runtime"), process.execPath);
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await task.close();
    }
  };
  t.after(async () => {
    await close();
    await fs.rm(parent, { recursive: true, force: true });
  });
  const memory = async () => JSON.parse(await fs.readFile(path.join(root, "music_invariants.json"), "utf8"));
  return { task, root, memory, close };
}

async function interceptCommit(t, { afterWrite, disconnect }) {
  const cp = require("node:child_process");
  const spawn = cp.spawn;
  let cut = false, mcp;
  cp.spawn = function (...args) {
    const child = spawn.apply(this, args);
    if (args[1]?.some?.((x) => String(x).endsWith("mcp.mjs"))) {
      mcp = child;
      const delivered = disconnect === "response";
      const stream = delivered ? child.stdout : child.stdin;
      const method = delivered ? "emit" : "write";
      const original = stream[method];
      stream[method] = function (...parts) {
        const match = delivered
          ? parts[0] === "data" && String(parts[1]).includes("COMMITTED")
          : String(parts[0]).includes('"transaction":"txn_commit"');

        if (!cut && match) {
          cut = true;
          if (disconnect) {
            child.stdin.end();
            return true;
          }
          const sent = original.apply(this, parts);
          afterWrite();
          return sent;
        }
        return original.apply(this, parts);
      };
    }
    return child;
  };
  syncBuiltinESMExports();
  try {
    return { ...(await fixture(t)), interrupted: () => cut, mcp };
  } finally {
    cp.spawn = spawn;
    syncBuiltinESMExports();
  }
}

async function failMemoryRename(root, run) {
  const rename = fs.rename;
  let inject = true;
  try {
    fs.rename = async (from, to) => {
      if (inject && to === path.join(root, "music_invariants.json")) {
        inject = false;
        throw Object.assign(Error("simulated ENOSPC"), { code: "ENOSPC" });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(run(), /ENOSPC/);
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
}
const track = { action: "create_track", name: "Bass", kind: "midi" };
const tempo = { action: "set_timeline", bpm: 136, numerator: 4, denominator: 4 };

test("ordinary reads stay on main, candidate batch and PTC see staged tracks, manual write preempts", async (t) => {
  const { task: s, memory } = await fixture(t);
  const before = await s.summary(),
    initial = await memory();
  assert.equal(before.undoable_transaction_group, true);
  const { txn_id: id } = await s.beginCandidate();
  const result = await s.candidateCall(id, "music_batch", {
    steps: [
      { op: "music_arrange", ...track },
      { op: "music_inspect", view: "summary", include_clips: true },
    ],
  });
  assert.equal(result.staged, true);
  const row = result.steps[1].response.tracks[0];
  const ptc = await s.candidateCall(id, "music_program", {
    code: `
    const track=call("music_inspect",{view:"summary"}).tracks[0];
    call("music_mix",{action:"update",track_id:track.track_id,pan:0.25});
    return call("music_inspect",{view:"summary",include_clips:true}).tracks[0];
  `,
  });
  assert.equal(ptc.result.track_id, row.track_id);
  assert.equal(ptc.result.mix.pan, 0.25);
  assert.equal(ptc.candidate_revision, 2);
  assert.deepEqual(await s.summary(), before);
  assert.deepEqual(await memory(), initial);
  await s.setTimeline(130, 4, 4, before.revision);
  await assert.rejects(s.candidateCall(id, "music_inspect", {}), /invalid_txn_id/);
  await assert.rejects(s.commitCandidate(id), /invalid_txn_id/);
  const main = await s.summary();
  assert.equal(main.timeline.bpm, 130);
  assert.deepEqual(main.tracks, []);
  assert.deepEqual((await memory()).track_roles, {});
});

test("PTC error, forbidden substep, cancellation, and task deletion discard ACTIVE without saving memory", async (t) => {
  const { task: s, root, close, memory } = await fixture(t);
  const initial = await memory();
  for (const code of [
    'call("music_project",{action:"save"})',
    'call("music_batch",{steps:[{op:"music_project",action:"checkpoint_save"}]})',
    'throw Error("failure")',
    'for(let i=0;i<65;i++)call("music_inspect",{view:"summary"})',
  ]) {
    const { txn_id: id } = await s.beginCandidate();
    await s.candidateCall(id, "music_arrange", track);
    await assert.rejects(s.candidateCall(id, "music_program", { code }));
    await assert.rejects(s.commitCandidate(id), /invalid_txn_id/);
    assert.deepEqual(await memory(), initial);
  }
  const { txn_id: id } = await s.beginCandidate();
  await assert.rejects(s.candidateCall(id, "music_arrange", track, AbortSignal.abort()));
  await assert.rejects(s.commitCandidate(id), /invalid_txn_id/);
  const pending = await s.beginCandidate();
  const late = s.candidateCall(pending.txn_id, "music_arrange", track);
  const closing = close();
  await assert.rejects(late, /task_closed|Abort/);
  await closing;
  await fs.rm(root, { recursive: true, force: true });
  await assert.rejects(s.commitCandidate(pending.txn_id), /task_closed/);
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
});

test("trackless groups, stale cards, no-op, duplicate commit, legacy gestures and locks", async (t) => {
  const { task: s, memory } = await fixture(t);
  const original = await s.summary();
  const { txn_id: first } = await s.beginCandidate();
  await s.candidateCall(first, "music_project", tempo);
  await s.candidateCall(first, "music_mix", {
    action: "mix_composite",
    master: { gain_db: -4 },
    returns: [{ bus_id: "room", effects: [] }],
  });
  const receipt = await s.commitCandidate(first);
  assert.equal(receipt.saved, true);
  assert.deepEqual(await s.commitCandidate(first), receipt);
  assert.equal((await s.abortCandidate(first)).state, "COMMITTED");
  assert.equal((await s.summary()).edit_history.undo_group_id, first);
  const undo = await s.edit("", "undo", [], receipt.revision, first);
  assert.equal((await s.summary()).timeline.bpm, original.timeline.bpm);
  const noop = await s.commitCandidate((await s.beginCandidate()).txn_id);
  assert.equal(noop.no_op, true);
  assert.equal(noop.revision, undo.revision);
  await s.edit("", "redo", [], undo.revision, first);
  await assert.rejects(s.edit("", "undo", [], receipt.revision, first), /stale_expected_revision/);
  const { txn_id: second } = await s.beginCandidate();
  const row = await s.candidateCall(second, "music_arrange", track);
  const committed = await s.commitCandidate(second);
  assert.equal((await memory()).project_group_id, second);
  assert.ok((await memory()).track_roles[row.track_id]);
  const edit = await s.edit(row.track_id, "apply", [{ op: "clip_create", start: 0, length: 4 }], committed.revision);
  const plain = await s.edit(row.track_id, "undo", [], edit.revision);
  const lock = await s.lockScope({ target: row.track_id, start_bar: 0, end_bar: 1, reason: "user" });
  await assert.rejects(s.edit("", "undo", [], plain.revision, second), /locked_scope/);
  assert.equal((await memory()).locked_scopes[0].scope_id, lock.scope_id);
  await s.unlockScope(lock.scope_id);
  const back = await s.edit("", "undo", [], plain.revision, second);
  assert.deepEqual((await memory()).track_roles, {});
  const all = await s.lockScope({ target: "all", start_bar: 0, end_bar: 1, reason: "protect" });
  await assert.rejects(s.edit("", "redo", [], back.revision, second), /locked_scope/);
  await s.unlockScope(all.scope_id);
  const forward = await s.edit("", "redo", [], back.revision, second);
  await s.edit(row.track_id, "redo", [], forward.revision);
  assert.equal((await s.clips(row.track_id)).clips.length, 1);
  const { txn_id: third } = await s.beginCandidate();
  await s.candidateCall(third, "music_mix", { action: "update", track_id: row.track_id, pan: 0.6 });
  await s.lockScope({ target: row.track_id, start_bar: 0, end_bar: 1, reason: "late" });
  await assert.rejects(s.commitCandidate(third), /locked_scope/);
  assert.equal((await s.summary()).tracks[0].mix.pan, 0);
  assert.equal((await memory()).locked_scopes[0].reason, "late");
});

test("memory rename failure freezes all writes through summary and reconciles by commit identity on reopen", async (t) => {
  const { task: s, memory, root } = await fixture(t);
  const { txn_id: id } = await s.beginCandidate();
  const row = await s.candidateCall(id, "music_arrange", track);
  await failMemoryRename(root, () => s.commitCandidate(id));
  assert.equal(s.getSyncState().diskReopenRequired, true);
  await s.summary();
  await assert.rejects(s.saveProject(), /recovery_required/);
  await assert.rejects(s.lockScope({ target: "all", start_bar: 0, end_bar: 1, reason: "frozen" }), /recovery_required/);
  const restored = await s.reopen();
  assert.equal(restored.tracks.length, 1);
  assert.equal(restored.edit_history.undo_group_id, null);
  assert.equal(s.getSyncState().diskReopenRequired, false);
  assert.equal((await memory()).project_group_id, id);
  assert.ok((await memory()).track_roles[row.track_id]);
  assert.equal((await s.commitCandidate(id)).group_id, id);
  await assert.rejects(fs.stat(path.join(root, ".pending-project-group.json")), { code: "ENOENT" });
});

test("cancellation after commit dispatch requires disk reconciliation, never a second write", async (t) => {
  const cancel = new AbortController();
  const { task: s } = await interceptCommit(t, { afterWrite: () => cancel.abort() });
  const { txn_id: id } = await s.beginCandidate();
  await s.candidateCall(id, "music_project", tempo);
  await assert.rejects(s.commitCandidate(id, cancel.signal), /commit_unconfirmed/);
  assert.equal(cancel.signal.aborted, true);
  assert.equal(s.getSyncState().diskReopenRequired, true);
  await assert.rejects(s.abortCandidate(id), /recovery_required/);
  const restored = await s.reopen();
  assert.equal(restored.timeline.bpm, 136);
  assert.equal((await s.commitCandidate(id)).engine_revision, restored.engine_revision);
  assert.equal((await s.summary()).engine_revision, restored.engine_revision);
});

test("setup readbacks keep roles, sections and blueprint isolated, then restore by group", async (t) => {
  const { task: s, memory } = await fixture(t);
  const original = await memory();
  const setup = {
    action: "setup_from_blueprint",
    style_id: "pop_ballad",
    form_id: "compact_6part",
    total_bars: 16,
    roles: ["bass", "lead"],
  };
  for (const abort of [true, false]) {
    const { txn_id: id } = await s.beginCandidate();
    const staged = await s.candidateCall(id, "music_arrange", setup);
    assert.equal(staged.staged, true);
    assert.equal(staged.tracks.length, 2);
    assert.equal((await s.candidateCall(id, "music_inspect", { view: "summary" })).tracks.length, 2);
    assert.deepEqual(await memory(), original);
    if (abort) {
      await s.abortCandidate(id);
      assert.deepEqual(await memory(), original);
      continue;
    }
    const saved = await s.commitCandidate(id);
    const after = await memory();
    assert.ok(after.sections.length);
    assert.equal(after.active_style_id, setup.style_id);
    assert.deepEqual(after.role_map, staged.role_map);
    const undone = await s.edit("", "undo", [], saved.revision, id);
    assert.deepEqual((await memory()).sections, original.sections);
    await s.edit("", "redo", [], undone.revision, id);
    assert.deepEqual((await memory()).role_map, after.role_map);
    assert.deepEqual((await memory()).sections, after.sections);
  }
});

test("a newer lock outside the group survives a successful commit, undo and redo", async (t) => {
  const { task: s, memory } = await fixture(t);
  const a = (await s.add("Lead", "gm.piano")).addedTrack;
  const b = (await s.add("Bass", "gm.piano")).addedTrack;
  const { txn_id: id } = await s.beginCandidate();
  await s.candidateCall(id, "music_mix", { action: "update", track_id: a, pan: 0.4 });
  const lock = await s.lockScope({ target: b, start_bar: 0, end_bar: 1, reason: "unrelated" });
  const saved = await s.commitCandidate(id);
  assert.equal((await memory()).locked_scopes[0].scope_id, lock.scope_id);
  const undo = await s.edit("", "undo", [], saved.revision, id);
  assert.equal((await memory()).locked_scopes[0].scope_id, lock.scope_id);
  await s.edit("", "redo", [], undo.revision, id);
  assert.equal((await memory()).locked_scopes[0].scope_id, lock.scope_id);
});

for (const delivered of [false, true]) {
  test(
    "MCP disconnect " + (delivered ? "hides a durable receipt" : "before engine receives commit") + " and reopen",
    async (t) => {
      const { task, memory, root, interrupted } = await interceptCommit(t, {
        disconnect: delivered ? "response" : "request",
      });
      const before = await task.summary();
      const { txn_id: id } = await task.beginCandidate();
      const row = await task.candidateCall(id, "music_arrange", track);
      await assert.rejects(task.commitCandidate(id));
      assert.ok(interrupted());
      assert.equal(task.getSyncState().diskReopenRequired, true);
      await assert.rejects(task.saveProject(), /recovery_required/);
      const state = await task.reopen();
      assert.equal(state.tracks.length, Number(delivered));
      assert.equal(state.engine_revision, before.engine_revision + Number(delivered));
      assert.equal(!!(await memory()).track_roles[row.track_id], delivered);
      assert.equal(task.getSyncState().diskReopenRequired, false);
      await assert.rejects(fs.stat(path.join(root, ".pending-project-group.json")), { code: "ENOENT" });
      if (delivered) {
        const receipt = await task.commitCandidate(id);
        await task.reopen();
        assert.deepEqual((await task.commitCandidate(id)).commit_identity, receipt.commit_identity);
      } else {
        await assert.rejects(task.commitCandidate(id), /invalid_txn_id/);
      }
    },
  );
}

test("candidate host deduplicates stable operation IDs and aborts on changed payload", async (t) => {
  const { task: s } = await fixture(t);
  const { txn_id: id } = await s.beginCandidate();
  const params = { operation_id: "create-once", ...track };
  const row = await s.candidateCall(id, "music_arrange", params);
  assert.deepEqual(await s.candidateCall(id, "music_arrange", { ...track, operation_id: "create-once" }), row);
  await assert.rejects(s.candidateCall(id, "music_arrange", { ...params, name: "different" }), /operation_id_conflict/);
  await assert.rejects(s.commitCandidate(id), /invalid_txn_id/);
  assert.deepEqual((await s.summary()).tracks, []);
});

for (const action of ["undo", "redo"]) {
  test(
    "memory write failure after grouped " + action + " preserves the receipt and user locks on reopen",
    async (t) => {
      const { task: s, memory, root } = await fixture(t);
      const other = (await s.add("Lead", "gm.piano")).addedTrack;
      const { txn_id: id } = await s.beginCandidate();
      const row = await s.candidateCall(id, "music_arrange", track);
      const saved = await s.commitCandidate(id);
      const lock = await s.lockScope({ target: other, start_bar: 0, end_bar: 2, reason: "preserve" });
      const state = action === "redo" ? await s.edit("", "undo", [], saved.revision, id) : saved;
      await failMemoryRename(root, () => s.edit("", action, [], state.revision, id));
      assert.equal(s.getSyncState().diskReopenRequired, true);
      await assert.rejects(s.beginCandidate(), /recovery_required/);
      const disk = await s.reopen();
      assert.equal(disk.commit_identity.action, action);
      assert.equal(disk.commit_identity.group_id, id);
      assert.equal(
        disk.tracks.some((t) => t.track_id === row.track_id),
        action === "redo",
      );
      assert.equal(!!(await memory()).track_roles[row.track_id], action === "redo");
      assert.equal((await memory()).locked_scopes[0].scope_id, lock.scope_id);
    },
  );
}

test("task deletion waits for COMMITTING and drops the late response without reviving the task", async (t) => {
  let closing;
  const { task, close, root } = await interceptCommit(t, {
    afterWrite: () => {
      closing = close();
    },
  });
  const { txn_id: id } = await task.beginCandidate();
  await task.candidateCall(id, "music_project", tempo);
  await assert.rejects(task.commitCandidate(id), /commit_unconfirmed/);
  assert.ok(closing);
  await closing;
  await fs.rm(root, { recursive: true, force: true });
  await assert.rejects(task.commitCandidate(id), /task_closed/);
  await assert.rejects(fs.stat(root), { code: "ENOENT" });
});

test("a disconnected ACTIVE view cannot serve a cached reply or a local program", async (t) => {
  const { task, mcp } = await interceptCommit(t, {});
  const { txn_id } = await task.beginCandidate();
  const query = { operation_id: "cached", view: "discover" };
  await task.candidateCall(txn_id, "music_inspect", query);
  const exited = new Promise((resolve) => mcp.once("close", resolve));
  mcp.stdin.end();
  await exited;
  await assert.rejects(task.candidateCall(txn_id, "music_inspect", query), /invalid_txn_id/);
  await assert.rejects(task.candidateCall(txn_id, "music_program", { code: "return 1" }), /invalid_txn_id/);
  await task.reopen();
  const next = await task.beginCandidate();
  assert.notEqual(next.txn_id, txn_id);
  await task.abortCandidate(next.txn_id);
});

test("PTC validates outer revision and transaction fields even if the program makes no calls", async (t) => {
  const { task } = await fixture(t);
  for (const input of [null, { expected_revision: -1 }, { txn_id: "spoof" }]) {
    const { txn_id } = await task.beginCandidate();
    await task.candidateCall(txn_id, "music_arrange", track);
    await assert.rejects(task.candidateCall(txn_id, "music_program", input && { ...input, code: "return 1" }),
      /invalid_arguments|stale_expected_revision|untrusted_transaction_fields/);
    await assert.rejects(task.commitCandidate(txn_id), /invalid_txn_id/);
  }
  assert.deepEqual((await task.summary()).tracks, []);
});

test("deleting the last track updates role memory only when its group is published", async (t) => {
  const { task, memory } = await fixture(t);
  const { txn_id: create } = await task.beginCandidate();
  const row = await task.candidateCall(create, "music_arrange", track);
  await task.commitCandidate(create);
  const initial = await memory();
  assert.ok(initial.track_roles[row.track_id]);
  const { txn_id } = await task.beginCandidate();
  await task.candidateCall(txn_id, "music_arrange", {
    action: "desktop_edit", edit_action: "apply", track_id: row.track_id, edit_steps: [{ op: "track_delete" }],
  });
  assert.deepEqual(await memory(), initial);
  const receipt = await task.commitCandidate(txn_id);
  assert.deepEqual((await task.summary()).tracks, []);
  assert.deepEqual((await memory()).track_roles, {});
  const undo = await task.edit("", "undo", [], receipt.revision, txn_id);
  assert.deepEqual((await memory()).track_roles, initial.track_roles);
  const redo = await task.edit("", "redo", [], undo.revision, txn_id);
  assert.deepEqual((await memory()).track_roles, {});
  assert.equal((await memory()).project_operation_id, redo.commit_identity.operation_id);
});

test("missing journal cannot unfreeze an incomplete undo by matching the group alone", async (t) => {
  const { task, root } = await fixture(t);
  const { txn_id } = await task.beginCandidate();
  await task.candidateCall(txn_id, "music_arrange", track);
  const saved = await task.commitCandidate(txn_id);
  await failMemoryRename(root, () => task.edit("", "undo", [], saved.revision, txn_id));
  const journal = path.join(root, ".pending-project-group.json");
  await fs.rename(journal, journal + ".bak");
  await assert.rejects(task.reopen(), /group_memory_mismatch/);
  assert.equal(task.getSyncState().diskReopenRequired, true);
  await assert.rejects(task.importSound("missing.wav"), /recovery_required/);
  await fs.rename(journal + ".bak", journal);
  assert.deepEqual((await task.reopen()).tracks, []);
  assert.equal(task.getSyncState().diskReopenRequired, false);
});

test("candidate validation keeps staged MIDI private until explicit analysis", async (t) => {
  const { task } = await fixture(t);
  const lead = (await task.add("Lead", "gm.piano")).addedTrack;
  const before = await task.summary();
  const { txn_id } = await task.beginCandidate();
  const receipt = await task.candidateCall(txn_id, "music_arrange", {
    action: "edit_midi", track_id: lead,
    notes: [{ start: 0, pitch: 70, length: 1, velocity: 72 }],
  });
  assert.equal(receipt.staged, true);
  assert.equal(receipt.candidate_revision, 1);
  assert.equal(receipt.phrase_review, undefined);
  assert.deepEqual(receipt.written_range, { start_bar: 0, end_bar: 1 });
  const analysis = await task.candidateCall(txn_id, "music_analyze", { mode: "midi" });
  assert.equal(analysis.phrase_review.revision, before.revision);
  assert.equal(analysis.phrase_review.voices.find(v => v.track_id === lead).velocity.mean, 72);
  const program = await task.candidateCall(txn_id, "music_program", {
    code: `call("music_arrange", {action: "edit_midi", track_id: ${JSON.stringify(lead)},
      notes: [{start: 4, pitch: 72, length: 1, velocity: 80}]}); return {done: true};`,
  });
  assert.deepEqual(program, { staged: true, candidate_revision: 2, result: { done: true } });
  assert.deepEqual(await task.summary(), before);
  await task.abortCandidate(txn_id);
  assert.deepEqual(await task.summary(), before);
});

test("Desktop rejects candidate startup when the host summary lacks group capability", async (t) => {
  const { task, mcp } = await interceptCommit(t, {});
  const stream = mcp.stdout;
  const original = stream.emit;
  stream.emit = function (event, ...args) {
    if (event === "data")
      args[0] = Buffer.from(String(args[0]).replaceAll("undoable_transaction_group", "no_group_support"));
    return original.call(this, event, ...args);
  };
  try {
    await assert.rejects(task.beginCandidate(), /candidate_unavailable/);
  } finally {
    stream.emit = original;
  }
  const next = await task.beginCandidate();
  await task.abortCandidate(next.txn_id);
});

test("candidate-project true peak rejection leaves the writer usable without recovery", async (t) => {
  const { task, root, memory } = await fixture(t);
  const audio = path.join(root, "peak.wav");
  await fs.writeFile(audio, require("./fixtures/reference-audio.cjs").referenceChords());
  const { tracks, revision } = await task.addAudio("peak");
  await task.importAudio(tracks[0].track_id, audio, 0, revision);
  const before = await task.summary(), initial = await memory();
  const { txn_id } = await task.beginCandidate();
  await task.candidateCall(txn_id, "music_mix", {
    action: "mix_composite", master: { gain_db: 6 },
    tracks: [{ track_id: tracks[0].track_id, mix: { gain_db: 6 } }],
  });
  await assert.rejects(task.commitCandidate(txn_id, undefined, { verify_true_peak_before_commit: true }), /true_peak_rejected/);
  assert.equal(task.getSyncState().diskReopenRequired, false);
  assert.deepEqual(await memory(), initial);
  assert.deepEqual(await task.summary(), before);
  assert.ok(!(await fs.readdir(root)).includes(".pending-project-group.json"));
  const next = await task.beginCandidate();
  await task.abortCandidate(next.txn_id);
});

test("ordinary edits recheck live locks for detector MIDI, Solo and independent undo/redo", async (t) => {
  const { task } = await fixture(t);
  const kick = (await task.add("Kick", "gm.piano")).addedTrack;
  const bass = (await task.add("Bass", "gm.piano")).addedTrack;
  const free = (await task.add("Lead", "gm.piano")).addedTrack;
  const { txn_id } = await task.beginCandidate();
  await task.candidateCall(txn_id, "music_mix", {
    action: "mix_composite",
    tracks: [{ track_id: bass, effects: [{ effect_id: "saturation" }, { effect_id: "compressor" }] }],
    sidechains: [{ source_id: kick, target_id: bass }],
  });
  const { revision } = await task.commitCandidate(txn_id);
  await task.lockScope({ target: bass, start_bar: 0, end_bar: 1 });
  const before = await task.summary();
  await assert.rejects(task.appendNote(kick, 36, 0, 1, 96, revision), /locked_scope/);
  await assert.rejects(task.mix(free, "solo", true, revision), /locked_scope/);
  assert.deepEqual(await task.summary(), before);
  const adjusted = await task.gain(free, -5, revision);
  const undo = await task.edit(free, "undo", [], adjusted.revision);
  const lock = await task.lockScope({ target: free, start_bar: 0, end_bar: 1 });
  await assert.rejects(task.edit(free, "redo", [], undo.revision), /locked_scope/);
  await task.unlockScope(lock.scope_id);
  await task.edit(free, "redo", [], undo.revision);
  assert.deepEqual((await task.summary()).tracks, adjusted.tracks);
});

test("nested mix validation precedes track creation and prevents an uncorrected commit", async t => {
  const { task, memory } = await fixture(t);
  const before = await task.summary(), initial = await memory();
  assert.equal(before.mix_v022_fx_v1, true);
  const { txn_id } = await task.beginCandidate();
  const invalid = { op: "music_mix", action: "mix_composite",
    master: { effects: [{ effect_id: "compressor", parameters: { blend: 1.1 } }] } };
  const failure = await task.candidateCall(txn_id, "music_batch", { stop_on_error: false, steps: [
    { op: "music_arrange", ...track }, { op: "music_batch", steps: [invalid] },
  ] });
  assert.equal(failure.error_code, "effect_parameter_range");
  assert.equal(failure.details.state, "ACTIVE");
  assert.deepEqual(failure.field_path, ["steps", 1, "steps", 0, "master", "effects", 0, "parameters", "blend"]);
  const unchanged = await task.candidateCall(txn_id, "music_inspect", { view: "summary" });
  assert.equal(unchanged.candidate_revision, 0);
  assert.equal(unchanged.tracks.length, before.tracks.length);
  await assert.rejects(task.commitCandidate(txn_id), /steps\[1\]\.steps\[0\] effect_parameter_range master\.effects\.0\.parameters\.blend/);
  await assert.rejects(task.commitCandidate(txn_id), /invalid_txn_id/);
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual(await memory(), initial);
  const empty = await task.beginCandidate();
  await task.candidateCall(empty.txn_id, "music_batch", { steps: [] });
  const receipt = await task.commitCandidate(empty.txn_id);
  assert.equal(receipt.no_op, true);
  assert.equal(receipt.revision, before.revision);
  assert.deepEqual((await task.summary()).edit_history, before.edit_history);
});


test("title changes use candidate history and retain lock evidence across MCP", async t => {
  const { task: s } = await fixture(t);
  const target = (await s.add("Lead", "gm.piano")).addedTrack;
  const before = await s.summary();
  const lock = await s.lockScope({ target, start_bar: 0, end_bar: 1, reason: "local" });
  const { txn_id: id } = await s.beginCandidate();
  const rename = { action: "rename", project: { name: "山间 · 夜雨" } };
  await s.candidateCall(id, "music_project", rename);
  assert.equal((await s.summary()).name, before.name);
  const saved = await s.commitCandidate(id);
  assert.equal((await s.summary()).name, rename.project.name);
  const undo = await s.edit("", "undo", [], saved.revision, id);
  assert.equal((await s.summary()).name, before.name);
  assert.deepEqual((await s.summary()).edit_history.redo_group_ids, [id]);
  await s.edit("", "redo", [], undo.revision, id);
  await s.unlockScope(lock.scope_id);
  const next = await s.beginCandidate();
  await s.candidateCall(next.txn_id, "music_project", { action: "rename", project: { name: "blocked" } });
  await s.lockScope({ target: "all", start_bar: 0, end_bar: 1, reason: "freeze" });
  await assert.rejects(s.commitCandidate(next.txn_id), {
    code: "locked_scope", details: { conflict_kind: "global_freeze", locked_track_ids: [] },
  });
  assert.equal((await s.summary()).name, rename.project.name);
});


test("late shared Return lock supplies the bus and protected sender", async t => {
  const { task: s } = await fixture(t);
  const target = (await s.add("Voice", "gm.piano")).addedTrack;
  const route = await s.beginCandidate();
  await s.candidateCall(route.txn_id, "music_mix", {
    action: "mix_composite", returns: [{ bus_id: "room", effects: [] }],
    sends: [{ track_id: target, bus_id: "room", gain_db: -6 }],
  });
  await s.commitCandidate(route.txn_id);
  const edit = await s.beginCandidate();
  await s.candidateCall(edit.txn_id, "music_mix", { action: "mix_composite", sends: [] });
  await s.lockScope({ target, start_bar: 0, end_bar: 1, reason: "local" });
  await assert.rejects(s.commitCandidate(edit.txn_id), {
    code: "locked_scope",
    details: { conflict_kind: "shared_return", bus_id: "room", locked_track_ids: [target] },
  });
  assert.equal((await s.summary()).mix_buses.sends.length, 1);
});

test("desktop rename fences stale revisions and reconciles a lost commit reply", async t => {
  const { task, interrupted } = await interceptCommit(t, { disconnect: "response" });
  const before = await task.summary();
  await assert.rejects(task.renameProject("旧修订", before.revision + 1), /stale_expected_revision/);
  assert.equal((await task.summary()).name, before.name);
  await assert.rejects(task.renameProject("断线后的曲名", before.revision));
  assert.ok(interrupted());
  assert.equal(task.getSyncState().diskReopenRequired, true);
  assert.equal((await task.reopen()).name, "断线后的曲名");
  assert.equal(task.getSyncState().diskReopenRequired, false);
});

test("candidate host overrides every supplied session and returns actionable errors before staging", async t => {
  const { task, memory } = await fixture(t);
  const before = await task.summary(), saved = await memory();
  const { txn_id } = await task.beginCandidate();
  const call = args => task.candidateCall(txn_id, "music_mix", { session_id: "wrong", ...args });
  const invalid = { operation_id: "bad", action: "mix_composite", master: { gain_db: -2, volume_db: -3 } };
  const first = await call(invalid);
  assert.equal(first.error_code, "conflicting_gain_aliases");
  assert.deepEqual(first.field_path, ["master", "volume_db"]);
  assert.equal(first.details.candidate_revision, 0);
  assert.deepEqual(await call(invalid), first);
  const second = await call({ operation_id: "retry", action: "mix_composite",
    groups: [{ bus_id: "strings", effects: [{ effect_id: "reverb", spatial_mode: "invalid" }] }] });
  assert.equal(second.details.retries_remaining, 1);
  assert.deepEqual(second.field_path, ["groups", 0, "effects", 0, "spatial_mode"]);
  assert.deepEqual(await memory(), saved);
  assert.deepEqual(await task.summary(), before);
  const ok = await call({ operation_id: "last", action: "mix_composite",
    groups: [{ session_id: 0, bus_id: "strings", effects: [{ session_id: {}, effect_id: "reverb", spatial_mode: "room" }] }],
    master: { mix: { session_id: false, volume_db: -3 } } });
  assert.equal(ok.candidate_revision, 1);
  await task.commitCandidate(txn_id);
  const state = await task.summary();
  assert.equal(state.master.mix.gain_db, -3);
  assert.equal(state.mix_buses.groups[0].effects[0].spatial_mode, "room");
});

test("removing one compressor keeps the surviving detector on its shifted slot", async t => {
  const { task } = await fixture(t);
  const id = (await task.add("Voice", "gm.piano")).addedTrack;
  const source_id = (await task.add("Key", "gm.piano")).addedTrack;
  const { txn_id } = await task.beginCandidate();
  const compressor = { effect_id: "compressor" };
  await task.candidateCall(txn_id, "music_mix", { action: "mix_composite",
    tracks: [{ track_id: id, effects: [compressor, compressor] }],
    sidechains: [0, 1].map(target_slot => ({ source_id, target_id: id, target_slot })) });
  await task.commitCandidate(txn_id);
  await task.mixerEdit({ target: "track", id, action: "remove", index: 0 }, (await task.summary()).revision);
  assert.deepEqual((await task.summary()).mix_buses.sidechains, [{ source_id, target_id: id, target_slot: 0 }]);
});
