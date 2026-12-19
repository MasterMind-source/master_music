import assert from "node:assert/strict";
import test from "node:test";
import { createProjectSession } from "../packages/pi-core/src/project-session.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/tool-executor.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import type { CapabilityPort } from "../packages/integration-port/src/index.ts";

test("two command sources share a revision fence and write exactly once", async () => {
  const memory = new MusicInvariantsMemory();
  memory.resumeSession("project-a", 3);
  const execute = createMusicToolExecutor(memory);
  let writes = 0;
  const port: CapabilityPort = {
    invoke: async (request) => {
      assert.deepEqual(request.input, {
        action: "update",
        session_id: "project-a",
        track_id: "trk-1",
        volume_db: -3,
      });
      writes++;
      return {
        operation_id: "op",
        operationId: "op",
        status: "succeeded",
        summary: "ok",
        revision: 4,
        result: { session_id: "project-a", revision: 4 },
      };
    },
  };
  const gui = createProjectSession(port, execute);
  const chat = createProjectSession(port, execute);
  const [first, second] = await Promise.all([
    gui.gain("trk-1", -3, 3),
    chat.gain("trk-1", -6, 3),
  ]);
  assert.equal(first.status, "succeeded");
  assert.equal(second.error_code, "stale_expected_revision");
  assert.equal(writes, 1);
});

test("disposing old task suppresses late results even if provider ignores abort", async () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }
  const started = deferred(),
    release = deferred();
  const old = createProjectSession(
    {
      invoke: async () => {
        started.resolve();
        await release.promise;
        return {
          operation_id: "a",
          operationId: "a",
          status: "succeeded",
          summary: "old",
          result: { tracks: [] },
        };
      },
    },
    createMusicToolExecutor(new MusicInvariantsMemory()),
  );
  const reading = old.tracks();
  await started.promise;
  old.dispose();
  release.resolve();
  await assert.rejects(reading, { name: "AbortError" });
  await assert.rejects(old.tracks(), { name: "AbortError" });
});

test("clip transfer, batch and undo respect locks on destination tracks", async () => {
  const { checkLockedScopeViolation } =
    await import("../packages/pi-core/src/lock-guard.ts");
  const m = new MusicInvariantsMemory();
  m.lockScope({ target: "destination", start_bar: 4, end_bar: 8 });
  const target = {
    action: "desktop_edit",
    track_id: "source",
    edit_action: "apply",
    edit_steps: [
      {
        op: "clip_transfer",
        destination_track_id: "destination",
        clip_id: "clip-1",
        start: 16,
      },
    ],
  };
  assert.ok(checkLockedScopeViolation(m, "music_arrange", target)?.blocked);
  assert.ok(
    checkLockedScopeViolation(m, "music_batch", {
      steps: [{ op: "music_arrange", ...target }],
    })?.blocked,
  );
  assert.ok(
    checkLockedScopeViolation(m, "music_arrange", {
      ...target,
      edit_action: "undo",
      edit_steps: [],
    })?.blocked,
  );
  assert.equal(
    checkLockedScopeViolation(m, "music_arrange", {
      ...target,
      edit_steps: [{ op: "track_rename", name: "弦乐" }],
    }),
    undefined,
  );
});
