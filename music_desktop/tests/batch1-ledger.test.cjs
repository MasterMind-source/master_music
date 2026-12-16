const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { syncBuiltinESMExports } = require("node:module");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const path = require("node:path");

test("Main reports ledger ENOSPC without blocking project creation, save, undo or disk reopen", async t => {
  const root = await tempDirectory("ledger-desktop-");
  const ledger = path.join(root, ".run-ledger");
  const resources = path.resolve(__dirname, "../build/runtime");
  const original = fs.open;
  let full = true, session;
  t.after(async () => {
    fs.open = original;
    syncBuiltinESMExports();
    try { await session?.close(); } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  fs.open = async (file, ...args) => {
    if (full && typeof file === "string" && path.dirname(file) === ledger && file.endsWith(".ndjson"))
      throw Object.assign(Error("test ledger disk full"), { code: "ENOSPC" });
    return original(file, ...args);
  };
  syncBuiltinESMExports();
  const { openTask } = await import("../build/runtime/session.mjs");
  session = await openTask(path.join(root, "task"), resources, process.execPath);
  const { addedTrack, revision } = await session.add("test", "gm.piano");
  const edit = await session.edit(addedTrack, "apply", [{ op: "clip_create", start: 0, length: 4 }], revision);
  await session.edit(addedTrack, "undo", [], edit.revision);
  await session.saveProject();
  assert.equal((await session.clips(addedTrack)).clips.length, 0);
  assert.equal(session.getSyncState().ledger.gap, "ENOSPC");
  const safe = session.getSyncState().resumePoint;
  assert.ok(safe);
  assert.deepEqual(await session.timeline(), []);
  await session.mix(addedTrack, "mute", true, safe.revision);
  assert.equal((await session.summary()).dirty, true);
  assert.deepEqual(session.getSyncState().resumePoint, safe);
  assert.ok(session.diagnostics().ledger.dropped > 0);
  full = false;
  const restored = await session.reopen();
  assert.equal(restored.tracks[0].track_id, addedTrack);
  assert.deepEqual(session.getSyncState().resumePoint, {
    source: "disk", revision: restored.project_revision, engine: restored.engine_revision,
  });
  for (let i = 0; session.getSyncState().ledger.degraded && i < 100; i++)
    await new Promise(resolve => setTimeout(resolve, 10));
  const { ledger: state } = session.getSyncState();
  assert.equal(state.degraded, false);
  assert.equal(state.gap, "ENOSPC");
  assert.match(session.diagnostics().ledger.summaryId, /^[0-9a-f]{64}$/);
  await session.close();
  session = undefined;
  const segments = (await fs.readdir(ledger)).filter(name => name.endsWith(".ndjson"));
  assert.ok(segments.length);
  const records = (await fs.readFile(path.join(ledger, segments[0]), "utf8")).trim().split("\n").map(s => JSON.parse(s).record);
  assert.ok(records.some(row => row.stage === "integration" && Number.isInteger(row.engine_revision_after)));
  assert.ok(records.some(row => row.stage === "reopen"));
  for (const row of records)
    for (const key of ["task_id", "run_id", "turn_id", "step_id", "call_id", "operation_id"])
      assert.match(row[key], /^[a-f0-9]{64}$/);
});
