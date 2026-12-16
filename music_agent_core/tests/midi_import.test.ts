import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { MCP_V2_TOOL_NAMES } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createMusicToolExecutor, isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

test("MIDI import keeps the ten-tool schema, disables skill discovery and rejects every batch envelope", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  const schema = v2ToolSchemas.music_arrange as Record<string, any>;
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  for (const file of ["real-pi", "music-tui-runtime"]) {
    const source = await readFile(new URL("../packages/pi-core/src/" + file + ".ts", import.meta.url), "utf8");
    assert.match(source, /noSkills:\s*true/);
  }
  for (const field of ["staged_ref", "source_sha256", "track_indexes", "timeline_policy", "trim_leading_silence", "preview_id", "import_id"])
    assert.ok(schema.properties[field]);
  assert.deepEqual(schema.properties.timeline_policy.enum, ["keep", "apply"]);
  assert.equal(new RegExp(schema.properties.staged_ref.pattern).test("/tmp/outside.mid"), false);
  for (const action of ["preview_midi", "import_midi"]) {
    assert.ok(schema.properties.action.enum.includes(action));
    const required = schema.allOf.find((entry: any) => entry.if.properties.action.const === action).then.required;
    assert.deepEqual(required, action === "preview_midi" ? ["staged_ref", "source_sha256"] :
      ["staged_ref", "source_sha256", "preview_id", "import_id", "expected_revision", "track_indexes"]);
    assert.equal(isReadOnlyMusicTool("music_arrange", { action }), action === "preview_midi");
    for (const key of ["arguments", "args", "params", "input"]) {
      const input = { steps: [{ op: "music_project", action: "create" },
        { name: "music_batch", [key]: { steps: [{ tool_name: "music_arrange", [key]: { action } }] } }] };
      const reply = await execute("music_batch", input, { operation: "batch", input }, async () => assert.fail());
      assert.equal(reply.error_code, action + "_not_supported_in_batch");
    }
  }
});

test("preview preserves locks and memory, import refreshes the summary and forwards the original retry fence", async () => {
  const memory = new MusicInvariantsMemory();
  memory.resumeSession("s", 4);
  memory.updateTimeline({ variable_meter: true });
  const lock = memory.lockScope({ target: "lead", start_bar: 0, end_bar: 2 });
  const execute = createMusicToolExecutor(memory);
  const before = memory.snapshot().hash;
  const preview = await execute("music_arrange", { action: "preview_midi" }, { operation: "arrange" },
    async () => ({ operation_id: "p", operationId: "p", status: "succeeded", summary: "preview", result: { revision: 4, tracks: [{ track_id: "fake" }] } }));
  assert.equal(preview.status, "succeeded");
  assert.equal(memory.snapshot().hash, before);
  const input = { action: "import_midi", expected_revision: 4, operation_id: "import-1" };
  const request = { operation: "arrange" as const, expected_revision: 4, input };
  assert.equal((await execute("music_arrange", input, request, async () => assert.fail())).error_code, "locked_scope_violation");
  memory.unlockScope(lock.scope_id);
  for (const replay of [false, true]) {
    const result = await execute("music_arrange", input, { ...request, expected_revision: replay ? 5 : 4 }, async forwarded => {
      assert.equal(forwarded.expected_revision, 4);
      assert.equal(forwarded.operation_id, "import-1");
      return { operation_id: "import-1", operationId: "import-1", status: "succeeded", summary: "ok", revision: 5,
        result: { revision: 5, session_id: "s", idempotent_replay: replay, tracks: [{ track_id: "piano" }],
          timeline: { bpm: 93, numerator: 7, denominator: 8, meter_map: [{ beat: 0 }] } } };
    });
    assert.equal(result.status, "succeeded");
    assert.equal(memory.snapshot().revision, 5);
    assert.equal(memory.snapshot().bpm, 93);
    assert.equal(memory.snapshot().track_roles.piano, "unknown");
    assert.equal(memory.snapshot().variable_meter, undefined);
  }
});
