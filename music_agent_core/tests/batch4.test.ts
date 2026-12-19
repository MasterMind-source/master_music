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
  const mix = v2ToolSchemas.music_mix.properties as Record<string, any>;
  const track = mix.tracks.items.properties;
  assert.deepEqual([mix.input_trim_db.minimum, mix.input_trim_db.maximum], [-24, 24]);
  assert.deepEqual(track.mix.properties.input_trim_db, mix.input_trim_db);
  for (const bus of [mix.master, mix.returns.items]) assert.equal(bus.properties.input_trim_db, undefined);
  const blend = mix.effect.properties.params.properties.blend;
  assert.deepEqual([blend.minimum, blend.maximum], [0, 1]);
  for (const scope of [track, mix.master.properties, mix.returns.items.properties])
    assert.deepEqual(scope.effects.items.properties.parameters.properties.blend, blend);
  const schema = JSON.stringify(v2ToolSchemas.music_mix);
  for (const key of ["mix_composite", "sends", "returns", "sidechains", "hp_freq", "lp_freq",
    "pre_delay_ms", "damping", "detector_hpf_hz", "saturation", "tone_db", "output_db", "ms_width", "mono_below_hz", "_q", "_type"]) {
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

test("MIDI, clip writes and ordinary history use revision-fenced sidechains and live locks", async () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ kick: "drums", bass: "bass", free: "lead" });
  memory.bindSession("session", 7);
  memory.lockScope({ target: "bass", start_bar: 0, end_bar: 2 });
  const mix_buses = {
    sends: [{ track_id: "bass", bus_id: "room" }],
    returns: [{ bus_id: "room", effects: [] }, { bus_id: "empty", effects: [] }],
    sidechains: [{ source_track_id: "kick", target_track_id: "bass" }],
  };
  const notes = [{ start: 0, length: 1, pitch: 36, velocity: 127 }];
  const write = { action: "edit_midi", track_id: "kick", notes };
  for (const [tool, input, blocked] of [
    ["music_arrange", write, true],
    ["music_batch", { steps: [{ op: "music_arrange", ...write }] }, true],
    ["music_arrange", { action: "desktop_edit", edit_action: "apply", track_id: "kick",
      edit_steps: [{ op: "clip_notes", clip_id: "c", notes }] }, true],
    ["music_mix", { action: "mix_composite", sidechains: [] }, true],
    ["music_mix", { action: "mix_composite", sends: [] }, true],
    ["music_mix", { action: "mix_composite", returns: [{ ...mix_buses.returns[0], gain_db: -3 }] }, true],
    ["music_mix", { action: "mix_composite", returns: [mix_buses.returns[0], { ...mix_buses.returns[1], gain_db: -3 }] }, false],
    ["music_arrange", { ...write, track_id: "free" }, false],
    ["music_arrange", { action: "desktop_edit", edit_action: "undo", track_id: "kick" }, true],
    ["music_arrange", { action: "desktop_edit", edit_action: "redo", track_id: "free" }, false],
  ] as const) {
    let dispatched = false;
    const result = await createMusicToolExecutor(memory)(tool, input, { operation: "arrange", expected_revision: 7, input },
      async request => {
        if (request.operation !== "inspect_view") {
          dispatched = true;
          assert.deepEqual(request.locked_tracks, ["bass"]);
          assert.equal(request.expected_revision, 7);
        }
        return { operation_id: "read", operationId: "read", status: "succeeded", summary: "ok", revision: 7,
          result: { session_id: "session", mix_buses, edit_history: { undo: "kick", undo_track_only: true,
            redo: "free", redo_track_only: true } } };
      });
    assert.equal(dispatched, !blocked, JSON.stringify(input));
    if (blocked) assert.equal(result.error_code, "locked_scope_violation");
    if (blocked && ("returns" in input || "sends" in input))
      assert.deepEqual((result.result as any).details, { conflict_kind: "shared_return", locked_track_ids: ["bass"], bus_id: "room" });
  }
});

test("isolated mix reads and nested receipts cannot register roles or set repair_pending", async () => {
  const memory = new MusicInvariantsMemory().setSections([{ name: "A", start_bar: 0, end_bar: 4 }]);
  memory.bindSession("project", 3);
  memory.registerTrackRole("keys", "harmony");
  const before = memory.snapshot();
  const execute = createMusicToolExecutor(memory, () => assert.fail("memory write"), undefined, { mixOnly: true });
  const injected = { session_id: "project", revision: 3, role_map: { keys: "lead" },
    tracks: [{ track_id: "keys", role: "lead" }, { track_id: "extra", role_hint: "bass" }],
    passed: false, range: { start_bar: 0, end_bar: 4 }, blocking_flags: ["master_clipping"] };
  for (const [name, operation, input] of [
    ["music_inspect", "inspect_view", { view: "summary" }],
    ["music_analyze", "analyze", { mode: "stem_audit" }],
    ["music_batch", "batch", { steps: [{ op: "music_inspect", view: "summary" }] }],
  ] as const) {
    const result = await execute(name, input, { operation, input }, async () => ({
      operation_id: "probe", operationId: "probe", status: "succeeded", summary: "ok", revision: 3,
      result: { ...injected, steps: [{ index: 0, response: injected }] },
    }));
    assert.equal(result.status, "succeeded");
    assert.deepEqual(memory.snapshot(), before);
  }
});

test("desktop authoritative IDs keep reference audio independent of the open project", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("live", 4);
  const execute = createMusicToolExecutor(memory, undefined, undefined, { authoritativeIds: true });
  const input = { mode: "audio_read", reference_path: "ref://audio/song.wav", session_id: "old" };
  const result = await execute("music_analyze", input, { operation: "analyze", input }, async request => {
    assert.deepEqual(request.input, { mode: "audio_read", reference_path: input.reference_path });
    return { operation_id: "read", operationId: "read", status: "succeeded", summary: "ok" };
  });
  assert.equal(result.status, "succeeded");
});

test("mix executor binds the live session recursively, honors gain aliases and retains explicit null", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("live", 4);
  const execute = createMusicToolExecutor(memory);
  const input = { session_id: "old", action: "mix_composite",
    tracks: [{ track_id: "a", output_bus: null, mix: { session_id: 0, volume_db: -4 } }],
    groups: [{ bus_id: "g", effects: [{ effect_id: "reverb", spatial_mode: "room", session_id: "x" }] }] };
  const response = await execute("music_mix", input, { operation: "mix", input }, async request => {
    assert.deepEqual(request.input, { session_id: "live", action: "mix_composite",
      tracks: [{ track_id: "a", output_bus: null, mix: { gain_db: -4 } }],
      groups: [{ bus_id: "g", effects: [{ effect_id: "reverb", spatial_mode: "room" }] }] });
    return { operation_id: "op", operationId: "op", status: "succeeded", summary: "ok" };
  });
  assert.equal(response.status, "succeeded");
  assert.equal(input.session_id, "old");
  const conflict = { track_id: "a", volume_db: 0, gain_db: -1 };
  const rejected = await execute("music_mix", conflict, { operation: "mix", input: conflict },
    async () => assert.fail("alias conflict must be rejected before dispatch"));
  assert.deepEqual(rejected.result, { field_path: ["gain_db"] });
});

test("group processing and reassignment protect the members of both graphs", async () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ a: "bass", b: "lead" });
  memory.bindSession("live", 1);
  memory.lockScope({ target: "b", start_bar: 0, end_bar: 1 });
  for (const input of [{ action: "effect_set", node_id: "group:band", slot: 0, effect_id: "eq" },
    { action: "mix_composite", tracks: [{ track_id: "a", output_bus: "band" }] }]) {
    const result = await createMusicToolExecutor(memory)("music_mix", input, { operation: "mix", input }, async request => {
      assert.equal(request.operation, "inspect_view");
      return { operation_id: "op", operationId: "op", status: "succeeded", summary: "ok", revision: 1,
        result: { session_id: "live", tracks: [{ track_id: "a" }, { track_id: "b", output_bus: "band" }],
          mix_buses: { groups: [{ bus_id: "band", effects: [{ effect_id: "eq" }] }] } } };
    });
    assert.equal(result.error_code, "locked_scope_violation");
    assert.equal((result.result as any).details.conflict_kind, "group");
  }
});

test("compact mix readback retains group membership, spatial mode and bus envelopes", async () => {
  const { compactToolPayload } = await import("../packages/pi-core/src/context-optimizer.ts");
  const points = [{ beat: 2, value: -6, curve: "step" }];
  const buses = { groups: [{ bus_id: "pad", effects: [{ effect_id: "reverb", spatial_mode: "hall", parameters: {} }] }],
    send_automation: [{ source_id: "a", bus_id: "room", points }], master: { gain_automation: points } };
  const payload = { tracks: [{ track_id: "a", output_bus: "pad" }], mix_buses: buses };
  assert.deepEqual(compactToolPayload("music_inspect", payload), payload);
});

test("objective master peak and trim survive individual, batch and oversized analysis receipts", async () => {
  const { compactToolPayload } = await import("../packages/pi-core/src/context-optimizer.ts");
  const facts = { true_peak_dbtp: 1.2, true_peak_warning: "master_clipping", suggested_master_trim_db: -1.6 };
  for (const name of ["music_mix", "music_batch", "music_export_artifact", "music_audition_render", "music_analyze"]) {
    const result = compactToolPayload(name, { ...facts, steps: [{ index: 0, response: facts }],
      true_peak_location: { bar: 2, beat: 9 }, stems: Array(50).fill({ track_id: "a", name: "长".repeat(1200) }) });
    for (const [key, value] of Object.entries(facts)) assert.equal(result[key], value, name);
    if (name === "music_analyze") assert.deepEqual(result.true_peak_location, { bar: 2, beat: 9 });
  }
});
