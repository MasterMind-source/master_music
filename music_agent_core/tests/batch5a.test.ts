import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createCandidateSession } from "../packages/pi-core/src/project-session.ts";
import { groupLocks } from "../packages/pi-core/src/lock-guard.ts";
import { groupMemory } from "../packages/pi-core/src/memory-sync.ts";

test("candidate session owns role, blueprint, section and cache state, grouped restore preserves live locks", async () => {
  const main = new MusicInvariantsMemory();
  main.resumeSession("s", 3);
  const before = main.snapshot();
  let reads = 0;
  const create = () =>
    createCandidateSession(
      {
        async invoke(request) {
          reads++;
          return {
            operation_id: request.operation_id!,
            operationId: request.operation_id!,
            status: "succeeded",
            summary: "ok",
            revision: 3,
            result: { session_id: "s", revision: 3, staged: true, track_id: "part", role: "bass" },
          };
        },
      },
      main,
    );
  const c = create();
  await c.session.invoke("music_arrange", "add", { action: "create_track", role: "bass", kind: "midi" }, 3);
  c.memory.setActiveStyle("jazz");
  c.memory.setRoleMap({ part: "bass" });
  c.memory.setSections([{ id: "verse", name: "Verse", start_bar: 0, end_bar: 4, status: "pending" }]);
  await c.session.invoke("music_inspect", "discover", { view: "discover" });
  const count = reads;
  await c.session.invoke("music_inspect", "discover2", { view: "discover" });
  assert.equal(reads, count);
  const another = create();
  await another.session.invoke("music_inspect", "discover", { view: "discover" });
  assert.equal(reads, count + 1);
  assert.deepEqual(main.snapshot(), before);
  const after = c.memory.snapshot();
  assert.equal(after.track_roles.part, "bass");
  assert.equal(after.sections[0]?.id, "verse");
  c.session.dispose();
  await assert.rejects(c.session.tracks(), { name: "AbortError" });
  main.lockScope({ target: "bass", start_bar: 1, end_bar: 2, reason: "user" });
  const locked = main.snapshot();
  assert.deepEqual(groupLocks(locked, after), ["part"]);
  main.adoptGroup(groupMemory(main, after, "group", "s", 4));
  assert.equal(main.snapshot().active_style_id, "jazz");
  main.adoptGroup(groupMemory(main, before, "group", "s", 5));
  assert.deepEqual(main.snapshot().locked_scopes, locked.locked_scopes);
  assert.equal(main.snapshot().active_style_id, undefined);
  assert.equal(main.snapshot().revision, 5);
});
