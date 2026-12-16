import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { checkLockedScopeViolation, createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

test("mix preflight blocks every protected target before dispatch, including nested batches", async () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ a: "bass", b: "lead" });
  memory.lockScope({ target: "lead", start_bar: 8, end_bar: 12 });
  const execute = createMusicToolExecutor(memory);
  assert.ok(checkLockedScopeViolation(memory, "music_arrange", { action: "setup_from_blueprint", style_id: "pop_ballad" })?.blocked);
  const effect = { action: "attach", effect_id: "reverb" };
  for (const patch of [
    { track_id: "b", volume_db: -1 }, { track_id: "b", pan: 1 }, { track_id: "b", mute: true },
    { track_id: "a", solo: true }, { track_id: "b", effect }, { track_id: "master", effect },
    { action: "apply_style_mix", style_id: "pop_ballad" },
    { action: "mix_composite", tracks: [{ track_id: "a", mix: { pan: 0 } }, { track_id: "b", effects: [] }] },
    { action: "mix_composite", sends: [{ track_id: "b", bus_id: "delay", gain_db: -6 }] },
    { action: "mix_composite", returns: [] }, { action: "mix_composite", master: { effects: [] } },
    { action: "mix_composite", sidechains: [{ source_id: "b", target_id: "a" }] },
  ]) {
    assert.ok(checkLockedScopeViolation(memory, "music_mix", patch)?.blocked);
    const input = { steps: [{ op: "music_mix", track_id: "a", volume_db: -3 },
      { op: "music_batch", steps: [{ tool: "music_mix", arguments: patch }] }] };
    const result = await execute("music_batch", input, { operation: "batch", input },
      async () => assert.fail("no mutation allowed before all locks pass"));
    assert.equal(result.error_code, "locked_scope_violation");
  }
  assert.equal(checkLockedScopeViolation(memory, "music_mix", { track_id: "a", pan: 0.5 }), undefined);
});

test("the ten-tool contract exposes composite routing and all extended parameter descriptions", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.equal(Object.keys(v2ToolSchemas).length, 10);
  const schema = JSON.stringify(v2ToolSchemas.music_mix);
  for (const key of ["mix_composite", "sends", "returns", "sidechains", "hp_freq", "lp_freq",
    "pre_delay_ms", "damping", "detector_hpf_hz", "ms_width", "mono_below_hz", "_q", "_type"]) {
    assert.ok(schema.includes(key), key);
  }
});

test("a gain change cannot indirectly duck a locked track via a return", async () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ a: "bass", b: "lead" });
  memory.bindSession("project", 3);
  memory.lockScope({ target: "b", start_bar: 2, end_bar: 6 });
  const input = { track_id: "a", volume_db: -2 };
  const result = await createMusicToolExecutor(memory)("music_mix", input, { operation: "mix", input }, async request => {
    assert.equal(request.operation, "inspect_view");
    return { operation_id: "read", operationId: "read", status: "succeeded", summary: "routing", revision: 3,
      result: { session_id: "project", mix_buses: {
        sends: [{ track_id: "a", bus_id: "room" }], sidechains: [{ source_id: "room", target_id: "b" }],
      } } };
  });
  assert.equal(result.error_code, "locked_scope_violation");
});

test("pack gain and pan defaults honor locks, binding-only packs keep their old behavior", () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ a: "bass", b: "lead" });
  memory.lockScope({ target: "lead", start_bar: 0, end_bar: 4 });
  const pack = { action: "pack_apply", apply_default_mix: true, pack_id: "band", track_role_map: { b: "lead" } };
  assert.equal(checkLockedScopeViolation(memory, "music_sound", { ...pack, apply_default_mix: undefined }), undefined);
  assert.ok(checkLockedScopeViolation(memory, "music_sound", pack)?.blocked);
  assert.ok(checkLockedScopeViolation(memory, "music_sound", { ...pack, track_role_map: undefined })?.blocked);
  assert.equal(checkLockedScopeViolation(memory, "music_sound", { ...pack, apply_default_mix: false }), undefined);
});

test("mix writes with protected tracks require a matching project head", async () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ a: "bass", b: "lead" });
  memory.bindSession("project", 3);
  memory.lockScope({ target: "b", start_bar: 0, end_bar: 4 });
  const input = { track_id: "a", pan: -0.3 };
  for (const revision of [4, 3]) {
    const calls: string[] = [];
    const result = await createMusicToolExecutor(memory)("music_mix", input, { operation: "mix", input }, async request => {
      calls.push(request.operation);
      if (request.operation === "mix") assert.equal(request.expected_revision, 3);
      return { operation_id: "test", operationId: "test", status: "succeeded", summary: "ok", revision,
        result: { session_id: "project", mix_buses: null } };
    });
    assert.deepEqual(calls, revision === 4 ? ["inspect_view"] : ["inspect_view", "mix"]);
    if (revision === 4) assert.equal(result.error_code, "mix_scope_unverified");
    else assert.equal(result.status, "succeeded");
  }
});
