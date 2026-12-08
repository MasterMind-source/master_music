import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

test("V2 revision memory keeps feedback tied to the artifact version and refuses path-shaped references", () => {
  const memory = new MusicInvariantsMemory();
  memory.addFeedback("task:artifact:v1@revision-3", "Make strings lighter; preserve piano and bass.");
  memory.addFeedback("task:artifact:v2@revision-4", "Keep the boundary unchanged.");
  const feedback = memory.snapshot().recent_feedback;
  assert.equal(feedback.length, 2);
  assert.equal(feedback[0]?.artifact_id, "task:artifact:v1@revision-3");
  assert.equal(feedback[1]?.artifact_id, "task:artifact:v2@revision-4");
  assert.doesNotMatch(JSON.stringify(feedback), /\/home\/master|\.\./u);
});

test("V2 executor and public tool surface remain exactly ten named schemas", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  const result = await execute("music_inspect", { view: "discover" },
    { operation: "inspect_view", operation_id: "a05-discover", input: { view: "discover" } },
    async () => ({ operation_id: "a05-discover", operationId: "a05-discover", status: "succeeded", summary: "capabilities", result: { capabilities: [] } }));
  assert.equal(result.status, "succeeded");
});
