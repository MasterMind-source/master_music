import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { checkLockedScopeViolation } from "../packages/pi-core/src/lock-guard.ts";
import { createMusicToolExecutor, syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";
import { WORKBENCH_COMMANDS, WorkbenchCommands } from "../packages/pi-core/src/workbench-commands.ts";
import { MCP_V2_TOOL_NAMES } from "../packages/integration-port/src/mcp-client.ts";

const source_skeleton = { key: "C", sections: [{ section_id: "verse", start_bar: 0, end_bar: 2, chords: ["C", "F"] }] };
const style_recipe = {
  form_layer: { form_id: "compact_6part" }, harmony_layer: { style_id: "jazz_swing", reharmonize_mode: "keep" },
  arrangement_layers: { drums_groove: "jazz_combo_modular", bass: "generic_default", harmony_comping: "pop_piano_comp_realizer",
    strings_pad: "orchestral_strings_realizer", lead_phrasing: "inherit" },
  instrument_layer: {}, mix_layer: { preset: "live_jazz" },
};
const input = { action: "rearrange_with_style", source_skeleton, style_recipe, skeleton_confirmed: true };

test("V4.0 uses the paired ten-tool surface and rejects nested write batches before dispatch", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  const arrange = v2ToolSchemas.music_arrange.properties as Record<string, any>;
  assert.ok(arrange.action.enum.includes("rearrange_with_style"));
  assert.deepEqual(arrange.skeleton_confirmed, { type: "boolean", const: true });
  assert.deepEqual(arrange.balance_from_bundle_id, { type: "string", minLength: 1 });
  assert.deepEqual(arrange.style_recipe.properties.mix_layer.properties.calibrate_band, { type: "boolean" });
  const style = v2ToolSchemas.music_style.properties as Record<string, any>;
  assert.ok(!style.action.enum.includes("compile_style_recipe"));
  const batch = { steps: [{ op: "music_project", action: "create" }, {
    name: "music_batch", input: { steps: [{ tool_name: "music_arrange", params: input }] },
  }] };
  const result = await createMusicToolExecutor(new MusicInvariantsMemory())("music_batch", batch, { operation: "batch", input: batch },
    async () => assert.fail("standalone write must be rejected before any batch step"));
  assert.equal(result.error_code, "rearrange_with_style_not_supported_in_batch");
});

test("whole-song rearrangement protects Lead, accompaniment, and all-track locks", () => {
  const memory = new MusicInvariantsMemory().setRoleMap({ lead_id: "lead", bass_id: "bass" });
  const lead = memory.lockScope({ target: "lead_id", start_bar: 0, end_bar: 4 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", input), undefined);
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", { ...input, allow_lead_swing: true })?.locks[0]?.scope_id, lead.scope_id);
  assert.equal(checkLockedScopeViolation(memory, "music_project", { action: "checkpoint_restore", rearrangement_only: true }), undefined);
  assert.ok(checkLockedScopeViolation(memory, "music_project", { action: "checkpoint_restore" }));
  memory.lockScope({ target: "bass_id", start_bar: 32, end_bar: 36 });
  assert.ok(checkLockedScopeViolation(memory, "music_arrange", { ...input, start_bar: 0, end_bar: 1, track_ids: ["lead_id"] }));
  assert.ok(checkLockedScopeViolation(memory, "music_project", { action: "checkpoint_restore", rearrangement_only: true }));
  memory.lockScope({ target: "all", start_bar: 0, end_bar: 4 });
  assert.ok(checkLockedScopeViolation(memory, "music_arrange", input)?.locks.some(({ target }) => target === "all"));
});

test("recipe blueprint preview preserves four fixed legacy hashes and injects no recipe defaults", () => {
  const base = { schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [] };
  const sections = [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 }, { id: "later", name: "Later", start_bar: 4, end_bar: 8 }];
  const v25 = { ...base, anchor_section_id: "anchor", session_id: "session-a", revision: 7,
    sections: [{ ...sections[0], status: "verified", accompaniment_done: true, lead_done: true }, { ...sections[1], status: "pending" }],
    active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] } };
  const v30p1 = { ...base, anchor_section_id: "anchor", active_form_id: "form", session_id: "session-a", revision: 7,
    song_stage: "idle", sections: [{ ...sections[0], accompaniment_done: true, lead_done: true }, sections[1]],
    calibration_evidence: { session_id: "session-a", revision: 7, policy_id: "default_balanced", binding_fingerprint: "test-bindings" },
    anchor_gate: { session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4, policy_id: "default_balanced", passed: true, blocking_flags: [] } };
  const v30p2 = { arrangement_spec: { policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
    groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
    section_budgets: [{ section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
      { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] }] } };
  for (const [raw, hash] of [[base, "3505439e6a9f5b85"], [v25, "ff5876b7fb803e6f"], [v30p1, "990e256c1b1dc005"], [v30p2, "a020d70c9271d9d4"]] as const) {
    const memory = MusicInvariantsMemory.fromSnapshot(raw);
    const before = memory.snapshot();
    assert.equal(before.hash, hash);
    assert.equal(syncMusicMemoryFromResult(memory, { revision: 123, blueprint: { bpm: 71 }, arrangement_spec: { style_recipe } },
      "music_style", { action: "blueprint", style_recipe }), false);
    assert.deepEqual(memory.snapshot(), before);
    assert.doesNotMatch(JSON.stringify(memory.snapshot()), /style_recipe/);
  }
});

test("/restyle and /fuse forward confirmed skeletons and announce real checkpoints", async () => {
  assert.ok(WORKBENCH_COMMANDS.restyle && WORKBENCH_COMMANDS.fuse);
  const calls: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  const commands = new WorkbenchCommands({ taskId: "v40", engineKind: "lite", memory: new MusicInvariantsMemory(),
    invoke: async (tool, operation_id, params) => {
      assert.equal(tool, "music_arrange");
      calls.push(params);
      return { operation_id, operationId: operation_id, status: "succeeded", summary: "succeeded", result: { checkpoint_id: "ckpt-v40" } };
    },
  });
  const notify = (message: string) => notices.push(message);
  await commands.run("restyle", "jazz_swing " + JSON.stringify({ source_skeleton, skeleton_confirmed: true, balance_from_bundle_id: "reference.a", calibrate_band: true }), notify);
  await commands.run("fuse", JSON.stringify({ source_skeleton, style_recipe, skeleton_confirmed: true, balance_from_bundle_id: "reference.b" }), notify);
  await commands.run("fuse", JSON.stringify({ style_recipe }), notify);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0]?.source_skeleton, source_skeleton);
  assert.equal(calls[0]?.balance_from_bundle_id, "reference.a");
  assert.equal(calls[0]?.calibrate_band, true);
  assert.equal(calls[1]?.calibrate_band, undefined);
  assert.equal(calls[1]?.balance_from_bundle_id, "reference.b");
  assert.equal((calls[0]?.style_recipe as typeof style_recipe).arrangement_layers.drums_groove, "jazz_combo_modular");
  assert.deepEqual(calls[1]?.style_recipe, style_recipe);
  assert.ok(notices.slice(0, 2).every((message) => message.includes("/checkpoint restore ckpt-v40 --rearrangement")));
  assert.match(notices[2]!, /skeleton_confirmed/);
});

test("/restyle selects genre presets through V4.4 and honors explicit mix overrides", async () => {
  const calls: Array<Record<string, unknown>> = [];
  const commands = new WorkbenchCommands({ taskId: "v43", engineKind: "lite", memory: new MusicInvariantsMemory(),
    invoke: async (_tool, operation_id, params) => {
      calls.push(params);
      return { operation_id, operationId: operation_id, status: "succeeded", summary: "succeeded", result: { checkpoint_id: "ckpt-v43" } };
    },
  });
  const cases = [
    ["band_rock", "band_rock_anthem", "v32_glued"],
    ["electronic", "electronic_synthwave", "v32_glued"],
    ["guofeng", "guofeng_ensemble", "wide_cinematic"],
    ["mandopop_ballad", "mandopop_ballad_ensemble", "v32_glued"],
    ["cinematic", "orchestral_symphonic", "wide_cinematic"],
    ["light_orchestral", "orchestral_symphonic", "wide_cinematic"],
    ["jazz_swing", "jazz_combo_modular", "live_jazz"],
    ["lofi_jazz", "jazz_combo_modular", "dry_lofi"],
    ["acoustic_folk", "acoustic_folk_idiom", "v32_glued"],
    ["pop_ballad", "pop_ballad_band", "v32_glued"],
    ["guofeng", "guofeng_ensemble", "dry_lofi", "dry_lofi"],
  ] as const;
  for (const [styleId, source, expectedMix, override] of cases) {
    await commands.run("restyle", styleId + " " + JSON.stringify({ source_skeleton, skeleton_confirmed: true, mix_preset: override }),
      (message) => assert.match(message, /ckpt-v43/));
    const recipe = calls.at(-1)?.style_recipe as typeof style_recipe;
    assert.equal(recipe.harmony_layer.style_id, styleId);
    assert.deepEqual(recipe.arrangement_layers,
      { drums_groove: source, bass: source, harmony_comping: source, strings_pad: source, lead_phrasing: "inherit" });
    assert.equal(recipe.mix_layer.preset, expectedMix);
  }
  assert.equal(calls.length, cases.length);
});

const learnedArranger = {
  arranger_id: "audio.arranger_fixture",
  builtin: false,
  supported_styles: ["audio.style_fixture"],
  supported_forms: ["audio.form_fixture"],
  supported_meters: [{ numerator: 6, denominator: 8 }],
  delegatable_stages: ["accompaniment", "glue"],
  glue_roles: ["strings"],
};

function customRestyleFixture(arrangers = [learnedArranger], timeline = {
  numerator: 6, denominator: 8, meter_map: [] as Array<{ numerator: number; denominator: number }>,
}, revision = 12) {
  const calls: Array<{ tool: string; params: Record<string, unknown> }> = [];
  const memory = new MusicInvariantsMemory();
  memory.bindSession("fixture", 12);
  const commands = new WorkbenchCommands({ taskId: "custom-restyle", engineKind: "lite", memory,
    invoke: async (tool, operation_id, params) => {
      calls.push({ tool, params });
      const result = tool === "music_arrange" ? { checkpoint_id: "ckpt-custom" }
        : tool === "music_inspect" ? { timeline, revision }
        : params.action === "arranger_list" ? { arrangers }
        : params.action === "form_get" ? { form: { form_id: params.form_id } }
        : { profile: { style_id: params.style_id } };
      return { operation_id, operationId: operation_id, status: "succeeded", summary: "succeeded", result };
    },
  });
  return { calls, commands, confirmed: { source_skeleton, skeleton_confirmed: true } };
}

test("/restyle resolves distinct learned IDs into a complete five-layer recipe", async () => {
  const { calls, commands, confirmed } = customRestyleFixture();
  const role_sound_overrides = { bass: "fixture-bass" };
  const result = await commands.executeRestyle("style=audio.style_fixture", { ...confirmed, pack_id: "fixture-pack", role_sound_overrides });
  assert.equal(result.status, "succeeded");
  assert.equal(result.data.checkpointId, "ckpt-custom");
  assert.deepEqual(calls[0]?.params, { action: "arranger_list", style_id: "audio.style_fixture" });
  assert.deepEqual(calls[1]?.params, { action: "get", style_id: "audio.style_fixture" });
  assert.deepEqual(calls[3]?.params, { action: "form_get", form_id: "audio.form_fixture" });
  assert.deepEqual(calls.at(-1), { tool: "music_arrange", params: {
    action: "rearrange_with_style", source_skeleton, skeleton_confirmed: true, expected_revision: 12,
    style_recipe: {
      form_layer: { form_id: "audio.form_fixture" },
      harmony_layer: { style_id: "audio.style_fixture", reharmonize_mode: "keep" },
      arrangement_layers: { drums_groove: learnedArranger.arranger_id, bass: learnedArranger.arranger_id,
        harmony_comping: learnedArranger.arranger_id, strings_pad: learnedArranger.arranger_id, lead_phrasing: "inherit" },
      instrument_layer: { pack_id: "fixture-pack", role_sound_overrides },
      mix_layer: { preset: "v32_glued" },
    },
  } });
});

test("/restyle asks for missing, incompatible or ambiguous learned mappings before writing", async () => {
  for (const [arrangers, styleId, code, missingFields] of [
    [[], "audio.style_fixture", "restyle_arranger_required", ["arranger_id"]],
    [[learnedArranger], "blend.fixture", "restyle_arranger_required", ["arranger_id"]],
    [[{ ...learnedArranger, supported_styles: ["*"] }], "blend.fixture", "restyle_arranger_required", ["arranger_id"]],
    [[{ ...learnedArranger, builtin: true }], "audio.style_fixture", "restyle_arranger_required", ["arranger_id"]],
    [[{ ...learnedArranger, supported_forms: ["*"] }], "audio.style_fixture", "restyle_form_required", ["form_id"]],
    [[{ ...learnedArranger, supported_meters: [{ numerator: 4, denominator: 4 }] }], "audio.style_fixture",
      "restyle_arranger_meter_unsupported", ["arranger_id"]],
    [[{ ...learnedArranger, glue_roles: ["winds"] }], "audio.style_fixture", "restyle_arranger_roles_unsupported", ["arranger_id"]],
    [[{ ...learnedArranger, delegatable_stages: ["glue"] }], "audio.style_fixture", "restyle_arranger_roles_unsupported", ["arranger_id"]],
    [[learnedArranger, { ...learnedArranger, arranger_id: "alternate.arranger" }], "audio.style_fixture",
      "restyle_mapping_ambiguous", ["arranger_id"]],
  ] satisfies Array<[typeof learnedArranger[], string, string, string[]]>) {
    const { calls, commands, confirmed } = customRestyleFixture(arrangers);
    const result = await commands.executeRestyle("style=" + styleId, confirmed);
    assert.equal(result.status, "needs_input", code);
    assert.equal(result.code, code);
    assert.deepEqual(result.data.missingFields, missingFields);
    assert.equal(result.data.written, false);
    assert.ok(!calls.some(({ tool }) => tool === "music_arrange"), code);
  }
});

test("/restyle validates mix presets and accepts a compatible explicit form and arranger selection", async () => {
  const alternate = { ...learnedArranger, arranger_id: "alternate.arranger",
    supported_forms: ["audio.form_fixture", "alternate.form"] };
  const { calls, commands, confirmed } = customRestyleFixture([learnedArranger, alternate]);
  const rejected = await commands.executeRestyle("style=audio.style_fixture", { ...confirmed, mix_preset: "unknown" });
  assert.equal(rejected.status, "needs_input");
  assert.deepEqual(rejected.data.missingFields, ["mix_preset"]);
  assert.equal(calls.length, 0);
  const accepted = await commands.executeRestyle("style=audio.style_fixture", {
    ...confirmed, arranger_id: alternate.arranger_id, form_id: "alternate.form", mix_preset: "dry_lofi",
  });
  assert.equal(accepted.status, "succeeded");
  const recipe = calls.at(-1)?.params.style_recipe as typeof style_recipe;
  assert.equal(recipe.arrangement_layers.bass, alternate.arranger_id);
  assert.equal(recipe.form_layer.form_id, "alternate.form");
  assert.equal(recipe.mix_layer.preset, "dry_lofi");
  assert.ok(!Object.hasOwn(recipe, "arranger_id"));
});

test("/restyle stops on variable meter or a changed project revision", async () => {
  for (const [timeline, revision, code] of [
    [{ numerator: 6, denominator: 8, meter_map: [{ numerator: 6, denominator: 8 }, { numerator: 3, denominator: 4 }] },
      12, "restyle_fixed_meter_required"],
    [{ numerator: 6, denominator: 3, meter_map: [] }, 12, "restyle_fixed_meter_required"],
    [{ numerator: 6, denominator: 8, meter_map: [] }, 13, "restyle_revision_changed"],
  ] as const) {
    const { calls, commands, confirmed } = customRestyleFixture([learnedArranger], { ...timeline, meter_map: [...timeline.meter_map] }, revision);
    const result = await commands.executeRestyle("style=audio.style_fixture", confirmed);
    assert.equal(result.status, "needs_input");
    assert.equal(result.code, code);
    assert.ok(!calls.some(({ tool }) => tool === "music_arrange"));
  }
});
