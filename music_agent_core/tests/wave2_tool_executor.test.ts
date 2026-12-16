import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/v2-tools-contract.ts";
import { V2_MUSIC_TOOL_NAMES as schemaNames, v2ToolSchemas as schemas } from "../packages/pi-core/src/v2-tool-schemas.ts";
import { V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

const success = (result: Record<string, unknown> = {}) => ({ operation_id: "", operationId: "", summary: "ok", status: "succeeded" as const, result });
const failed = (error_code: string) => ({ operation_id: "", operationId: "", summary: error_code, status: "rejected" as const, error_code, result: { error_code } });

test("Wave 2 barrel preserves V2 schemas and tool names", () => {
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, schemaNames);
  assert.deepEqual(v2ToolSchemas, schemas);
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
});

test("Wave 2 steering signals survive compaction and stay out of successful payloads", () => {
  const error = { error_code: "stale_expected_revision", current_revision: 7,
    next_action: "retry_with_current_revision_or_inspect_summary" };
  assert.deepEqual(compactToolPayload("music_project", error), error);
  const batch = compactToolPayload("music_batch", { steps: [{ index: 0, response: error }] }) as any;
  assert.equal(batch.steps[0].current_revision, 7);
  assert.equal(batch.steps[0].next_action, error.next_action);
  assert.deepEqual(compactToolPayload("music_project", { status: "succeeded", revision: 7 }), { status: "succeeded", revision: 7 });
});

test("Wave 2 cache keys include query params, clones hits, and invalidates on writes", async () => {
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  let calls = 0;
  const invoke = async () => { calls++; return success({ sounds: [{ sound_id: "x" }] }); };
  const call = (params: Record<string, unknown>, operation_id: string) => execute("music_sound", params,
    { operation: "sound", operation_id, input: params }, invoke);
  const first = await call({ action: "catalog" }, "one");
  const second = await call({ action: "catalog" }, "two");
  assert.equal(calls, 1);
  assert.equal(second.operation_id, "two");
  (second.result as any).sounds[0].sound_id = "mutated";
  assert.equal((first.result as any).sounds[0].sound_id, "x");
  await call({ action: "search", tag: "jazz" }, "three");
  assert.equal(calls, 2);
  await execute("music_sound", { action: "register", sound_id: "new" }, { operation: "sound", input: {} }, async () => { calls++; return success(); });
  await call({ action: "catalog" }, "four");
  assert.equal(calls, 4);
  assert.equal(execute.getReadCacheStats().hits, 1);
});

test("Wave 2 repeated identical failures trigger loop steering and success resets it", async () => {
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  const invoke = async () => failed("engine_busy");
  const call = () => execute("music_project", { action: "save" }, { operation: "project", input: {} }, invoke);
  const first = await call();
  const second = await call();
  assert.equal((first.result as any).loop_guard_triggered, undefined);
  assert.equal((second.result as any).loop_guard_triggered, true);
  const blocked = await execute("music_project", { action: "save" }, { operation: "project", input: {} }, async () => assert.fail("circuit open"));
  assert.equal(blocked.error_code, "failure_loop_blocked");
  await execute("music_inspect", { view: "summary" }, { operation: "inspect_view", input: {} }, async () => success());
  const after = await call();
  assert.equal((after.result as any).loop_guard_triggered, undefined);
});

test("Wave 2 executor adds action guidance to stale, locked, transport, arranger, and recovery errors", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("session", 4, true);
  memory.lockScope({ target: "lead", start_bar: 0, end_bar: 2 });
  const execute = createMusicToolExecutor(memory);
  const invokeError = async (code: string) => ({ ...failed(code), result: { error_code: code } });
  const stale = await execute("music_project", { action: "save", expected_revision: 2 },
    { operation: "project", expected_revision: 2, input: {} }, async () => success());
  assert.equal((stale.result as any).current_revision, 4);
  assert.equal((stale.result as any).next_action, "retry_with_current_revision_or_inspect_summary");
  const locked = await execute("music_arrange", { action: "edit_midi", track_id: "lead", notes: [{ start: 0, length: 1 }] },
    { operation: "arrange", input: {} }, async () => success());
  assert.equal((locked.result as any).next_action, "modify_outside_locked_bars_or_ask_user_to_unlock");
  const playing = await execute("music_project", { action: "save" }, { operation: "project", input: {} }, async () => invokeError("edit_while_playing"));
  assert.equal((playing.result as any).next_action, "call music_audition_render(action='audition', transport_action='stop') then retry");
  memory.unlockScope(memory.snapshot().locked_scopes[0]!.scope_id);
  memory.setActiveArranger({ arranger_id: "arranger", mode: "augment", delegated_stages: [] }, true);
  const delegation = await execute("music_arrange", { action: "apply_arranger_stage", arranger_id: "arranger", stage: "accompaniment" },
    { operation: "arrange", input: {} }, async () => success());
  assert.equal((delegation.result as any).next_action, "compose_with_edit_midi_or_switch_arranger");
  assert.deepEqual((delegation.result as any).active_arranger, memory.snapshot().active_arranger);
  memory.setRecoveryRequired(true);
  const recovery = await execute("music_project", { action: "save" }, { operation: "project", input: {} }, async () => success());
  assert.equal((recovery.result as any).next_action, "call music_inspect(view='summary', include_notes=false) to clear recovery gate");
});

test("Wave 2 uncertain query outcomes and nested batch writes clear the read cache", async () => {
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  let calls = 0;
  const query = async () => { calls++; return success({ catalog: calls }); };
  const read = () => execute("music_style", { action: "list", tag: "jazz" }, { operation: "style", input: {} }, query);
  await read();
  await read();
  assert.equal(calls, 1);
  await execute("music_batch", { steps: [{ op: "music_batch", steps: [{ op: "music_sound", action: "register" }] }] },
    { operation: "batch", input: {} }, async () => success());
  await read();
  assert.equal(calls, 2);
  execute.clearReadCache();
  await execute("music_style", { action: "list", tag: "jazz" }, { operation: "style", input: {} }, async () => ({
    operation_id: "", operationId: "", summary: "uncertain", status: "uncertain", result: { error_code: "read_uncertain" },
  }));
  await read();
  assert.equal(calls, 3);
});
