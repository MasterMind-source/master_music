const test = require("node:test");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const path = require("node:path");

test(
  "abrupt host exit preserves manual edits and permits continued writing",
  { timeout: 20000 },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "临时 断点续作 "));
    const host = fork(path.join(__dirname, "fixtures/interrupted-task.cjs"), [
      root,
    ]);
    const exit = once(host, "exit");
    let resumed;
    t.after(async () => {
      if (host.exitCode === null && host.signalCode === null)
        host.kill("SIGKILL");
      await exit;
      await resumed?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 5 });
    });
    const [saved] = await Promise.race([
      once(host, "message"),
      exit.then(() => {
        throw Error("fixture exited before acknowledging edit");
      }),
      delay(10000, null, { ref: false }).then(() => {
        throw Error("fixture did not finish editing");
      }),
    ]);
    host.kill("SIGKILL");
    await exit;
    const { openTask } = await import("../build/runtime/session.mjs");
    const resources = path.resolve(__dirname, "../build/runtime");
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        resumed = await openTask(root, resources, process.execPath);
        break;
      } catch (e) {
        if (!/ENGINE_BUSY/.test(e.message) || Date.now() >= deadline) throw e;
        await delay(50);
      }
    }
    assert.deepEqual((await resumed.clips(saved.track)).clips, saved.clips);
    const summary = await resumed.summary();
    assert.equal(summary.tracks[0].name, "断点旋律");
    await resumed.appendNote(saved.track, 67, 9, 1, 90, summary.revision);
    await resumed.close();
    resumed = undefined;
    resumed = await openTask(root, resources, process.execPath);
    assert.equal((await resumed.summary()).tracks[0].note_count, 2);
  },
);
