import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { activeArrangerOf, discoverArrangers, FullSongOrchestrator, GENERIC_ARRANGER, GenericArrangementStrategy, resolveArrangementStrategy } from "../packages/music-domain/src/full-song-orchestrator.ts";
import { activeGlueRoles, MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { canAuditSections } from "../packages/music-domain/src/section-planner.ts";
import { compactToolPayload, foldHistoricalToolMessages, projectCompletedToolTurns, type CoreContextMessage } from "../packages/pi-core/src/context-optimizer.ts";
import { createPiMusicInteractiveSession } from "../packages/pi-core/src/music-tui-runtime.ts";
import { buildFullSongContextGuidance, checkLockedScopeViolation, createMusicToolExecutor, isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";

const jazz = {
  arranger_id: "jazz_combo", supported_modes: ["augment", "delegate_stage"], delegatable_stages: ["accompaniment", "glue"],
  supported_styles: ["jazz_swing"], supported_forms: ["jazz_aaba"],
};
const learnedPad = {
  ...jazz, arranger_id: "learned_pad", source: "learned_midi", glue_roles: ["pad"],
  supported_styles: ["*"], supported_forms: ["jazz_aaba"], supported_meters: [{ numerator: 6, denominator: 8 }],
};
const blueprint = {
  style_id: "jazz_swing", form_id: "jazz_aaba", anchor_section_id: "chorus", total_bars: 32,
  sections: [
    { id: "intro", name: "Intro", role: "intro", start_bar: 0, end_bar: 8 },
    { id: "chorus", name: "Chorus", role: "chorus", start_bar: 8, end_bar: 16, active_roles: ["bass", "lead", "strings"] },
    { id: "reprise", name: "Reprise", start_bar: 16, end_bar: 24, active_roles: ["bass", "lead"], relation_to: { source_section_id: "chorus" } },
    { id: "solo", name: "Solo", role: "solo", start_bar: 24, end_bar: 32, active_roles: ["bass", "lead"],
      melody_directive: { melody_mode: "improvised_solo" as const, target_rest_ratio: 0.25, register_band: "high" } },
  ],
};
const delegation = { arranger_id: jazz.arranger_id, mode: "delegate_stage", delegated_stages: ["accompaniment", "glue"] } as const;
const roleMap = { "track-bass": "bass", "track-lead": "lead", "track-strings": "strings" };

function response(result: unknown, status: CapabilityResponse["status"] = "succeeded"): CapabilityResponse {
  return { status, operation_id: "stub", operationId: "stub", summary: status, result };
}

const registry = (arrangers: unknown[] = [jazz]): CapabilityPort => ({
  invoke: async (request) => {
    assert.equal(request.operation, "style");
    assert.deepEqual(request.input, { action: "arranger_list" });
    return response({ arrangers });
  },
});

function harness() {
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  let index = 0;
  const call = (tool: string, operation: CapabilityRequest["operation"], input: Record<string, unknown>,
    invoke: (request: CapabilityRequest) => Promise<CapabilityResponse>) =>
    execute(tool, input, { operation, operation_id: `call:${++index}`, input }, invoke);
  const setup = async () => {
    await call("music_arrange", "arrange", { action: "setup_from_blueprint", style_id: "jazz_swing", form_id: "jazz_aaba" }, async (request) => {
      if (request.operation === "style") return registry().invoke(request);
      if (request.operation === "inspect_view") {
        assert.deepEqual(request.input, { view: "summary", include_notes: false });
        return response({ session_id: "project", revision: 4, tracks: [] });
      }
      assert.equal((request.input as Record<string, unknown>).arranger_id, "jazz_combo");
      return response({ revision: 1, blueprint, role_map: roleMap });
    });
  };
  return { memory, call, setup };
}

const stageParams = (section_id = "chorus") => ({
  action: "apply_arranger_stage", stage: "accompaniment", arranger_id: jazz.arranger_id, section_id,
  expected_revision: 4, operation_id: "delegate-four", exclude_roles: ["lead"],
});
const glueParams = (section_id = "chorus") => ({
  action: "apply_arranger_stage", stage: "glue", arranger_id: jazz.arranger_id, section_id,
  expected_revision: 4, operation_id: "glue-four",
});

function prepareCustomGlue(memory: MusicInvariantsMemory, glueRoles: readonly string[] = ["pad"]) {
  memory.setSections([{ ...blueprint.sections[1]!, active_roles: ["bass", "lead", ...glueRoles],
    accompaniment_done: true, lead_done: true }]);
  memory.bindSession("project", 4);
  memory.setActiveArranger({ ...delegation, arranger_id: learnedPad.arranger_id, glue_roles: glueRoles });
  memory.setRoleMap({ ...roleMap, "track-pad": "pad" });
}

test("A15 generic planning uses anchor-first or linear order and keeps section Lead independent of accompaniment reuse", () => {
  const mem = new MusicInvariantsMemory().setSections(blueprint.sections).setActiveForm("jazz_aaba", "chorus");
  const strategy = new GenericArrangementStrategy();
  assert.equal(strategy.planNextStep(mem, "linear")?.section.id, "intro");
  assert.equal(strategy.planNextStep(mem)?.section.id, "intro");
  assert.equal(strategy.planNextStep(mem, "anchor_first")?.section.id, "chorus");
  mem.markSectionPart("chorus", "accompaniment");
  const lead = strategy.planNextStep(mem, "anchor_first");
  assert.equal(lead?.stage, "lead_melody");
  assert.equal(lead?.melody_directive?.melody_mode, "new_theme");
  mem.upsertMotif({ motif_id: "theme", section_id: "chorus", role: "lead", summary: "Rising fourth" });
  assert.equal(strategy.planNextStep(mem, "anchor_first")?.motifs?.[0]?.motif_id, "theme");
  mem.markSectionPart("chorus", "lead");
  mem.updateSectionStatus("intro", "drafted");
  const reuse = strategy.planNextStep(mem);
  assert.equal(reuse?.section.id, "reprise");
  assert.deepEqual(reuse?.params, { action: "copy_section", src_start_bar: 8, src_end_bar: 16, dst_start_bar: 16, exclude_roles: ["lead"] });
  mem.markSectionPart("reprise", "accompaniment");
  assert.equal(strategy.planNextStep(mem)?.melody_directive?.melody_mode, "motif_variation");
  mem.markSectionPart("reprise", "lead");
  mem.markSectionPart("solo", "accompaniment");
  assert.deepEqual(strategy.planNextStep(mem)?.melody_directive, blueprint.sections[3]?.melody_directive);
  mem.markSectionPart("solo", "lead");
  assert.equal(strategy.planNextStep(mem), undefined);
  mem.setSections(mem.snapshot().sections.map((s, i) => ({ ...s, transition_out: i === 1 ? "cc11_swell" : "none" })));
  assert.equal(strategy.planNextStep(mem)?.stage, "transition");
  assert.equal(strategy.planNextStep(mem)?.params?.kind, "cc11_swell");
  assert.equal(strategy.planNextStep(mem)?.params?.boundary_bar, 16);
});

test("A15 discovery resolves explicit and unique style/form matches and falls back on ambiguity or missing metadata", async () => {
  const pair = { style_id: "jazz_swing", form_id: "jazz_aaba" };
  const ambiguous = registry([jazz, { ...jazz, arranger_id: "second" }]);
  assert.equal((await resolveArrangementStrategy(registry(), pair)).mode, "delegate_stage");
  assert.equal((await resolveArrangementStrategy(registry(), { ...pair, allow_delegation: false })).mode, "augment");
  assert.equal((await resolveArrangementStrategy(ambiguous, { ...pair, arranger_id: "jazz_combo", mode: "augment" })).mode, "augment");
  assert.equal((await resolveArrangementStrategy(ambiguous, pair)).mode, "generic");
  assert.equal((await resolveArrangementStrategy(registry(), { style_id: pair.style_id })).mode, "generic");
  assert.equal((await resolveArrangementStrategy(registry(), { ...pair, arranger_id: "absent" })).mode, "generic");
  assert.equal((await resolveArrangementStrategy(registry([{ ...jazz, supported_forms: undefined }]), pair)).mode, "generic");
  assert.equal((await resolveArrangementStrategy({ invoke: async () => { throw new Error("registry unavailable"); } }, pair)).mode, "generic");
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  for (const action of ["arranger_list", "arranger_get"]) assert.equal(isReadOnlyMusicTool("music_style", { action }), true);
  const { call } = harness();
  const unknown = await call("music_style", "style", { action: "not_registered" }, async () => assert.fail("Unknown action reached Integration"));
  assert.equal(unknown.error_code, "unknown_style_action");
});

test("Wave 2 discovery parses metadata and selects exact pairs before wildcard pairs", async () => {
  const pair = { style_id: "jazz_swing", form_id: "jazz_aaba" };
  const allStylesAndForms = { ...learnedPad, arranger_id: "wildcard", supported_forms: ["*"] };
  const otherExact = { ...jazz, arranger_id: "same_pair" };
  const builtin = { ...jazz, source: "builtin", glue_roles: ["strings"] };
  const [discovered] = await discoverArrangers(registry([learnedPad]));
  assert.deepEqual(discovered, learnedPad);
  assert.equal((await resolveArrangementStrategy(registry([jazz, allStylesAndForms]), pair)).arranger_id, jazz.arranger_id);
  assert.equal((await resolveArrangementStrategy(registry([jazz, otherExact, allStylesAndForms]), pair)).mode, "generic");
  assert.equal((await resolveArrangementStrategy(registry([learnedPad, allStylesAndForms]), pair)).mode, "generic");
  assert.equal((await resolveArrangementStrategy(registry([learnedPad]), pair)).arranger_id, learnedPad.arranger_id);
  assert.equal((await resolveArrangementStrategy(registry([allStylesAndForms]), pair)).arranger_id, "wildcard");
  assert.equal((await resolveArrangementStrategy(registry([learnedPad]), { ...pair, form_id: "other" })).mode, "generic");
  assert.deepEqual(activeArrangerOf(await resolveArrangementStrategy(registry([builtin]), pair)), delegation);
  assert.deepEqual(activeArrangerOf(await resolveArrangementStrategy(registry([builtin, learnedPad]), {
    ...pair, arranger_id: learnedPad.arranger_id,
  })).glue_roles, ["pad"]);
});

test("Wave 2 exposes arranger learning and deletion through the 10 v2 tools", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas).sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  const schema = v2ToolSchemas.music_style as { properties: Record<string, unknown>; required: unknown };
  assert.deepEqual(schema.required, ["action"]);
  for (const key of ["reference_paths", "reference_path", "artifact", "from_current_session", "role_overrides", "save_as",
    "save", "overwrite", "allow_low_confidence_save", "style_id", "name", "tags"]) assert.ok(schema.properties[key], key);
  const preview = { action: "learn_arranger", from_current_session: true, role_overrides: { "0": "strings" } };
  const save = { action: "learn_arranger", artifact: "reference.mid", save_as: "learned_pad" };
  const remove = { action: "arranger_delete", arranger_id: "learned_pad" };
  assert.equal(isReadOnlyMusicTool("music_style", preview), true);
  assert.equal(isReadOnlyMusicTool("music_style", save), false);
  assert.equal(isReadOnlyMusicTool("music_style", remove), false);
  const { call } = harness();
  for (const input of [preview, save, remove]) {
    const result = await call("music_style", "style", input, async (request) => {
      assert.deepEqual(request.input, input);
      return response({});
    });
    assert.equal(result.status, "succeeded");
  }
});

test("Wave 2 glue roles normalize compatibly, reject invalid roles, and round-trip immutable state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "a15-glue-roles-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "invariants.json");
  const legacy = {
    schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "idle", checkpoints: [], sections: [], motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [],
    active_arranger: { arranger_id: "jazz_combo", mode: "delegate_stage", delegated_stages: ["glue"] },
  };
  const hash = createHash("sha256").update(JSON.stringify(legacy)).digest("hex").slice(0, 16);
  await writeFile(file, JSON.stringify({ ...legacy, hash }));
  const restored = await MusicInvariantsMemory.loadFromFile(file);
  assert.equal(restored.snapshot().hash, hash);
  assert.match(restored.toCompactAnchor(), new RegExp(`inv_hash=${hash}$`, "u"));
  assert.equal(restored.snapshot().active_arranger?.glue_roles, undefined);
  assert.deepEqual(activeGlueRoles(restored.snapshot().active_arranger), ["strings"]);
  for (const glue_roles of [[], ["strings"], ["strings", "strings"]]) {
    restored.setActiveArranger({ ...restored.snapshot().active_arranger!, glue_roles });
    assert.equal(Object.hasOwn(restored.snapshot().active_arranger!, "glue_roles"), false);
    assert.equal(restored.snapshot().hash, hash);
  }
  const inputRoles = ["pad", "choir", "pad"];
  const custom = new MusicInvariantsMemory().setActiveArranger({
    mode: delegation.mode, glue_roles: inputRoles, delegated_stages: delegation.delegated_stages, arranger_id: delegation.arranger_id,
  });
  inputRoles[0] = "strings";
  const stored = custom.snapshot().active_arranger!;
  assert.deepEqual(stored.glue_roles, ["pad", "choir"]);
  assert.equal(Object.isFrozen(stored), true);
  assert.equal(Object.isFrozen(stored.glue_roles), true);
  const saved = await custom.saveToFile(file);
  const loaded = await MusicInvariantsMemory.loadFromFile(file);
  assert.equal(loaded.snapshot().hash, saved.hash);
  assert.deepEqual(loaded.snapshot().active_arranger?.glue_roles, ["pad", "choir"]);
  assert.equal(Object.isFrozen(loaded.snapshot().active_arranger?.glue_roles), true);
  for (const glue_roles of [["lead"], ["drums"], ["bass"], ["harmony"], ["pad", "lead"], [1], "pad", null]) {
    const invalid = { ...delegation, glue_roles };
    assert.throws(() => custom.setActiveArranger(invalid as typeof stored), /glue_roles/u);
    assert.equal(custom.snapshot().hash, saved.hash);
    assert.throws(() => MusicInvariantsMemory.fromSnapshot({ ...legacy, active_arranger: invalid }), /glue_roles/u);
  }
  const invalidCore = { ...legacy, active_arranger: { ...legacy.active_arranger, glue_roles: ["lead"] } };
  const invalidHash = createHash("sha256").update(JSON.stringify(invalidCore)).digest("hex").slice(0, 16);
  await writeFile(file, JSON.stringify({ ...invalidCore, hash: invalidHash }));
  assert.equal((await MusicInvariantsMemory.loadFromFile(file)).snapshot().snapshot_corrupt, true);
});

test("Wave 2 glue planning and lock checks honor default and custom roles", async () => {
  const defaultMemory = new MusicInvariantsMemory().setSections([{
    ...blueprint.sections[1]!, active_roles: ["bass", "lead", "strings"], accompaniment_done: true, lead_done: true,
  }]).setActiveArranger(delegation).setRoleMap(roleMap);
  defaultMemory.bindSession("project", 4);
  assert.equal(new FullSongOrchestrator().planNextStep(defaultMemory)?.stage, "glue");
  assert.equal(checkLockedScopeViolation(defaultMemory, "music_arrange", glueParams()), undefined);
  assert.equal(checkLockedScopeViolation(defaultMemory, "music_arrange", {
    ...glueParams(), track_ids: ["track-lead"],
  })?.blocked, true);
  const custom = new MusicInvariantsMemory();
  prepareCustomGlue(custom);
  assert.equal(new FullSongOrchestrator().planNextStep(custom)?.stage, "glue");
  const customParams = { ...glueParams(), arranger_id: learnedPad.arranger_id };
  assert.equal(checkLockedScopeViolation(custom, "music_arrange", customParams), undefined);
  custom.lockScope({ target: "strings", start_bar: 8, end_bar: 16 });
  assert.equal(checkLockedScopeViolation(custom, "music_arrange", customParams), undefined);
  custom.lockScope({ target: "pad", start_bar: 8, end_bar: 16 });
  assert.equal(checkLockedScopeViolation(custom, "music_arrange", customParams)?.blocked, true);
  custom.lockSection("chorus");
  assert.notEqual(new FullSongOrchestrator().planNextStep(custom)?.stage, "glue");
  custom.clearLocks();
  prepareCustomGlue(custom, ["pad", "choir"]);
  assert.notEqual(new FullSongOrchestrator().planNextStep(custom)?.stage, "glue");
  custom.setRoleMap({ ...roleMap, "track-pad": "pad", "track-choir": "choir" });
  assert.equal(new FullSongOrchestrator().planNextStep(custom)?.stage, "glue");
});

test("Wave 2 custom glue completion requires complete role coverage and rejects non-glue targets", async () => {
  const { memory, call } = harness();
  prepareCustomGlue(memory);
  const customParams = { ...glueParams(), arranger_id: learnedPad.arranger_id };
  for (const track_ids of [["track-pad", "track-lead"], ["track-pad", "unresolved"], ["track-pad", ""], []]) {
    const badTrack = await call("music_arrange", "arrange", { ...customParams, track_ids },
      async () => assert.fail("invalid glue targets must be blocked before invocation"));
    assert.equal(badTrack.error_code, "locked_scope_violation");
  }
  const complete = await call("music_arrange", "arrange", { ...customParams, track_ids: ["track-pad"] }, async () => response({
    revision: 5, section_ids: ["chorus"], effective_track_ids: ["track-pad"],
  }));
  assert.equal(complete.status, "succeeded");
  assert.equal(memory.snapshot().sections[0]?.glue_done, true);

  const { memory: partialMemory, call: partialCall } = harness();
  prepareCustomGlue(partialMemory, ["pad", "choir"]);
  const incomplete = await partialCall("music_arrange", "arrange", customParams, async () => response({
    revision: 5, section_ids: ["chorus"], effective_track_ids: ["track-pad"],
  }));
  assert.equal(incomplete.status, "succeeded");
  assert.equal(partialMemory.snapshot().sections[0]?.glue_done, undefined);

  for (const [trackIds, exclusions, written, noOpReason, done] of [
    [["track-pad"], [], ["track-pad"], undefined, undefined],
    [["track-pad"], [], [], "no_glue_events_in_target_range", undefined],
    [undefined, ["choir"], [], "no_glue_events_in_target_range", undefined],
    [undefined, [], ["track-pad"], undefined, undefined],
    [undefined, [], [], "glue_role_inactive_in_target_range", undefined],
    [undefined, [], [], "no_glue_events_in_target_range", true],
    [undefined, [], ["track-pad", "track-choir"], undefined, true],
  ] as const) {
    const { memory: bothRoles, call: execute } = harness();
    prepareCustomGlue(bothRoles, ["pad", "choir"]);
    bothRoles.setRoleMap({ ...roleMap, "track-pad": "pad", "track-choir": "choir" });
    const result = await execute("music_arrange", "arrange", { ...customParams, track_ids: trackIds, exclude_roles: exclusions }, async () => response({
      revision: 5, section_ids: ["chorus"], effective_track_ids: written, no_op_reason: noOpReason,
    }));
    assert.equal(result.status, "succeeded");
    assert.equal(bothRoles.snapshot().sections[0]?.glue_done, done);
  }
});

test("A15 direct setup without a known form keeps the generic blueprint, while an explicit augment selection is forwarded", async () => {
  const { call, memory } = harness();
  for (const selection of [{}, { arranger_id: "jazz_combo", arranger_mode: "augment" }]) {
    const params = { action: "setup_from_blueprint", style_id: "jazz_swing", ...selection };
    await call("music_arrange", "arrange", params, async (request) => {
      if (request.operation === "style") return registry().invoke(request);
      const input = request.input as Record<string, unknown>;
      assert.equal(input.arranger_id, selection.arranger_id);
      assert.equal(input.arranger_mode, undefined);
      return response({ session_id: "project", revision: 4, blueprint, role_map: roleMap });
    });
    assert.equal(memory.snapshot().active_arranger?.mode, selection.arranger_mode ?? "generic");
  }
  const outcome = await call("music_arrange", "arrange", stageParams(), async () => assert.fail("Augment cannot delegate accompaniment"));
  assert.equal(outcome.error_code, "arranger_delegation_disabled");
});

test("A15 executor applies authoritative locks, preserves Lead, and derives completion only after successful writes", async () => {
  const { memory, call, setup } = harness();
  await setup();
  assert.deepEqual(memory.snapshot().active_arranger, delegation);
  const next = new FullSongOrchestrator().planNextStep(memory);
  assert.equal(next?.action, "apply_arranger_stage");
  assert.equal(next?.params?.expected_revision, 4);
  const params = stageParams();
  memory.lockSection("chorus");
  const reject = () => call("music_arrange", "arrange", params, async () => assert.fail("Locked call reached Integration"));
  assert.equal((await reject()).error_code, "locked_scope_violation");
  memory.clearLocks();
  memory.lockScope({ target: "track-bass", start_bar: 8, end_bar: 16 });
  assert.equal((await reject()).error_code, "locked_scope_violation");
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", { ...params, section_id: "unknown", track_ids: ["track-lead"] })?.blocked, true);
  memory.clearLocks();
  memory.lockScope({ target: "track-lead", start_bar: 8, end_bar: 16 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", { ...params, section_id: undefined, start_bar: 8, end_bar: 16, track_ids: ["track-bass"] }), undefined);
  const copy = { action: "copy_section", src_start_bar: 0, src_end_bar: 8, dst_start_bar: 8, exclude_roles: ["lead"] };
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", copy), undefined);
  assert.equal(checkLockedScopeViolation(memory, "music_batch", { steps: [
    { op: "music_arrange", action: "setup_from_blueprint" },
    { op: "music_arrange", ...params },
  ] })?.blocked, true);
  const uncertainRoles = new MusicInvariantsMemory().registerTrackRole("track-lead", "lead");
  uncertainRoles.lockScope({ target: "track-lead", start_bar: 8, end_bar: 16 });
  assert.ok(checkLockedScopeViolation(uncertainRoles, "music_arrange", copy));
  const explicitStage = { ...params, section_id: undefined, start_bar: 8, end_bar: 16, track_ids: ["track-bass"] };
  assert.equal(checkLockedScopeViolation(uncertainRoles, "music_arrange", explicitStage), undefined);
  uncertainRoles.lockScope({ target: "bass", start_bar: 8, end_bar: 16 });
  assert.ok(checkLockedScopeViolation(uncertainRoles, "music_arrange", explicitStage));
  await call("music_arrange", "arrange", params, async (request) => {
    if (request.operation === "inspect_view") {
      assert.deepEqual(request.input, { view: "summary", include_notes: false });
      return response({ session_id: "project", revision: 4, mix_buses: null });
    }
    assert.equal(request.operation_id, params.operation_id);
    assert.deepEqual(request.locked_tracks, ["track-lead"]);
    return response({ revision: 5, section_ids: ["chorus"], effective_track_ids: ["track-bass"] });
  });
  let chorus = memory.snapshot().sections[1]!;
  assert.equal(chorus.accompaniment_done, true);
  assert.equal(chorus.lead_done, undefined);
  assert.equal(chorus.status, "pending");
  assert.equal(canAuditSections(memory.snapshot().sections), false);
  assert.doesNotMatch(buildFullSongContextGuidance(memory) ?? "", /lead_melody|next=/u);
  memory.clearLocks();
  await call("music_arrange", "arrange", { action: "edit_midi", track_id: "track-lead", notes: [{ start: 32, length: 1 }] },
    async () => response({ revision: 6, added: 1 }));
  chorus = memory.snapshot().sections[1]!;
  assert.equal(chorus.lead_done, true);
  assert.equal(chorus.status, "drafted");
  await call("music_arrange", "arrange", { ...stageParams("intro"), expected_revision: 6, operation_id: "delegate-six" },
    async () => response({ revision: 7, section_ids: ["intro"], effective_track_ids: ["track-bass"] }));
  assert.equal(memory.snapshot().sections[0]?.melody_directive?.melody_mode, "tacet_rest");
  assert.equal(memory.snapshot().sections[0]?.status, "drafted");
  memory.setSections([{ name: "Instrumental", start_bar: 0, end_bar: 8, active_roles: ["bass"] }]);
  memory.markSectionPart("Instrumental", "accompaniment");
  assert.equal(canAuditSections(memory.snapshot().sections), true);
});

test("A15 uncertain, partial and timed-out delegation require current readback without completing accompaniment", async () => {
  for (const failure of [
    async () => response({ revision: 5, error_category: "partial_failure" }, "failed"),
    async () => response({ revision: 5 }, "uncertain"),
    async () => { throw new Error("MCP request deadline exceeded"); },
  ]) {
    const { memory, call, setup } = harness();
    await setup();
    const outcome = await call("music_arrange", "arrange", stageParams(), failure);
    assert.equal((outcome.result as Record<string, unknown>).recovery_condition, "RECOVERY_REQUIRED");
    assert.equal(memory.snapshot().sections[1]?.accompaniment_done, undefined);
    const denied = await call("music_arrange", "arrange", stageParams(), async () => assert.fail("Write crossed recovery gate"));
    assert.equal(denied.error_code, "recovery_required");
    assert.equal((await call("music_style", "style", { action: "arranger_get", arranger_id: "jazz_combo" }, async () => response({ arranger: jazz }))).status, "succeeded");
    await call("music_inspect", "inspect_view", { view: "summary", track_id: "track-bass" },
      async () => response({ session_id: "project", revision: 5, tracks: [] }));
    assert.equal(memory.snapshot().recovery_required, true);
    await call("music_inspect", "inspect_view", { view: "summary" },
      async () => response({ session_id: "project", revision: 5, tracks: [] }));
    assert.equal(memory.snapshot().recovery_required, outcome.status === "uncertain" ? true : undefined);
    assert.equal(memory.snapshot().sections[1]?.accompaniment_done, undefined);
  }
});

test("A15 glue locks only Strings and conservatively blocks unresolved targets", async () => {
  const { memory, setup } = harness();
  await setup();
  memory.lockSection("chorus");
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", glueParams())?.blocked, true);
  memory.clearLocks();
  memory.lockScope({ target: "track-strings", start_bar: 8, end_bar: 16 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", glueParams())?.blocked, true);
  memory.clearLocks();
  memory.lockScope({ target: "lead", start_bar: 8, end_bar: 16 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", glueParams()), undefined);
  memory.clearLocks();
  assert.equal(checkLockedScopeViolation(new MusicInvariantsMemory().setSections(blueprint.sections),
    "music_arrange", glueParams())?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", {
    ...glueParams(), section_id: undefined, start_bar: undefined, end_bar: undefined,
  })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", {
    ...glueParams(), section_id: undefined, start_bar: 0, end_bar: 16,
  })?.blocked, true);
});

test("A15 glue completion follows completed Lead and skeleton, while strings-only copy is not accompaniment", async () => {
  const { memory, call, setup } = harness();
  await setup();
  memory.markSectionPart("chorus", "accompaniment");
  const early = await call("music_arrange", "arrange", glueParams(), async () => response({
    revision: 5, section_ids: ["chorus"], effective_track_ids: ["track-strings"],
  }));
  assert.equal(early.status, "succeeded");
  assert.equal(memory.snapshot().sections[1]?.glue_done, undefined);
  assert.equal(memory.snapshot().sections[1]?.status, "pending");
  memory.markSectionPart("chorus", "lead");
  assert.equal(new FullSongOrchestrator().planNextStep(memory)?.stage, "glue");
  const completed = await call("music_arrange", "arrange", { ...glueParams(), expected_revision: 5 }, async () => response({
    revision: 6, section_ids: ["chorus"], effective_track_ids: ["track-strings"],
  }));
  assert.equal(completed.status, "succeeded");
  assert.equal(memory.snapshot().sections[1]?.glue_done, true);
  assert.equal(memory.snapshot().sections[1]?.status, "drafted");

  memory.updateSectionStatus("chorus", "pending");
  const copied = await call("music_arrange", "arrange", {
    action: "copy_section", src_start_bar: 0, src_end_bar: 8, dst_start_bar: 8, track_ids: ["track-strings"],
  }, async () => response({
    revision: 7, dst_start_bar: 8, dst_end_bar: 16, copied_notes: 12,
    effective_track_ids: ["track-strings"], tracks_updated: [{ track_id: "track-strings", role: "strings", copied_notes: 12 }],
  }));
  assert.equal(copied.status, "succeeded");
  assert.equal(memory.snapshot().sections[1]?.accompaniment_done, false);
});

test("A15 partial, uncertain and timed-out glue writes require recovery without glue_done", async () => {
  for (const failure of [
    async () => response({ revision: 5, partial_failure: true }, "partial_failure"),
    async () => response({ revision: 5 }, "uncertain"),
    async () => { throw new Error("request deadline exceeded"); },
  ]) {
    const { memory, call, setup } = harness();
    await setup();
    const outcome = await call("music_arrange", "arrange", glueParams(), failure);
    assert.equal((outcome.result as Record<string, unknown>).recovery_condition, "RECOVERY_REQUIRED");
    assert.equal(memory.snapshot().recovery_required, true);
    assert.equal(memory.snapshot().sections[1]?.glue_done, undefined);
  }
});

test("A15 loads a pre-Wave-2 v2 hash unchanged and round-trips the optional arranger state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "a15-snapshot-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "invariants.json");
  const legacy = {
    schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [],
    sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [],
  };
  const hash = createHash("sha256").update(JSON.stringify(legacy)).digest("hex").slice(0, 16);
  await writeFile(file, JSON.stringify({ ...legacy, hash }));
  const memory = await MusicInvariantsMemory.loadFromFile(file);
  assert.equal(memory.snapshot().hash, hash);
  assert.match(memory.toCompactAnchor(), new RegExp(`inv_hash=${hash}$`, "u"));
  assert.equal(memory.snapshot().sections[0]?.status, "drafted");
  memory.setActiveArranger(delegation, true).setRoleMap(roleMap);
  const current = await memory.saveToFile(file);
  assert.deepEqual((await MusicInvariantsMemory.loadFromFile(file)).snapshot(), current);
  await writeFile(file, JSON.stringify({ ...legacy, bpm: 130, hash }));
  assert.equal((await MusicInvariantsMemory.loadFromFile(file)).snapshot().snapshot_corrupt, true);
});

test("A15 historical delegation retains its section and scope and form audit retains Lead calibration", () => {
  const args = { ...stageParams(), debug: "x".repeat(1_000) };
  const details = { arranger_id: "jazz_combo", stage: "accompaniment", section_ids: ["chorus"], status: "succeeded", revision: 5, debug: "x".repeat(1_000) };
  const user = { role: "user", content: "Keep the Lead unchanged" };
  const reply = { role: "assistant", stopReason: "stop", content: "Chorus accompaniment only" };
  const { messages } = foldHistoricalToolMessages([
    user,
    { role: "assistant", content: [{ type: "toolCall", id: "one", name: "music_arrange", arguments: args }] },
    { role: "toolResult", toolCallId: "one", toolName: "music_arrange", content: [{ type: "text", text: JSON.stringify(details) }], details },
    reply,
  ], { activeTurn: false, keepRecentToolTurns: 0 });
  assert.deepEqual(messages[1].content[0].arguments.exclude_roles, ["lead"]);
  assert.equal(messages[1].content[0].arguments.section_id, "chorus");
  assert.deepEqual(messages[2].details.section_ids, ["chorus"]);
  assert.match(messages[2].content[0].text, /sections=chorus/u);
  const glueArgs = { ...glueParams(), debug: "x".repeat(1_000) };
  const glueDetails = { arranger_id: "jazz_combo", stage: "glue", section_ids: ["chorus"], status: "succeeded", revision: 6,
    debug: "x".repeat(1_000) };
  const foldedGlue = foldHistoricalToolMessages([
    user,
    { role: "assistant", content: [{ type: "toolCall", id: "glue", name: "music_arrange", arguments: glueArgs }] },
    { role: "toolResult", toolCallId: "glue", toolName: "music_arrange",
      content: [{ type: "text", text: JSON.stringify(glueDetails) }], details: glueDetails },
    reply,
  ], { activeTurn: false, keepRecentToolTurns: 0 });
  assert.match(foldedGlue.messages[2].content[0].text, /stage=glue.*sections=chorus/u);
  assert.equal(messages[0], user);
  assert.equal(messages[3], reply);
  const audit = { lead_checks: [{ code: "lead_no_breathing_phrases", thresholds: { run: 4 } }], thresholds_used: { energy: 0.2 } };
  assert.deepEqual(compactToolPayload("music_analyze", audit), audit);
});

test("A15 duplicate exploration reads need matching confirmed revision, cursor, project context and result", () => {
  const receipt = { status: "succeeded", session_id: "project", revision: 7, revision_confirmed: true,
    mode: "midi", snapshot: { hash: "snapshot-a" }, lockedScopes: ["lead"], manualEdits: [],
    events: Array.from({ length: 24 }, (_, i) => ({ pitch: 62, start: i })) };
  const args = { view: "midi_events", cursor: { offset: 4, kind: "notes" } };
  const turn = (id: string, params: Record<string, unknown>, body: Record<string, unknown>, context = {}) => {
    const result = { ...body, operation_id: id };
    return [
      { role: "user", content: "Compare lead", ...context },
      { role: "assistant", content: [{ type: "toolCall", name: "music_inspect", id, arguments: params }] },
      { role: "toolResult", toolName: "music_inspect", toolCallId: id, content: [{ type: "text", text: JSON.stringify(result) }],
        details: result, structuredContent: result },
      { role: "assistant", content: "The lead uses the same motif", stopReason: "stop" },
    ];
  };
  const older = turn("old", args, receipt);
  const newer = turn("new", { cursor: { kind: "notes", offset: 4 }, view: "midi_events" }, receipt);
  const options = { activeTurn: false, keepRecentToolTurns: 0, isReadOnly: isReadOnlyMusicTool };
  const input = [...older, ...newer];
  const original = structuredClone(input);
  const projected = projectCompletedToolTurns(input, options);
  assert.equal(projected.foldedCount, 1);
  assert.equal(projected.messages[2].details.duplicate_read, true);
  assert.deepEqual(projected.messages[2].details, JSON.parse(projected.messages[2].content[0].text));
  assert.deepEqual(projected.messages[2].structuredContent, projected.messages[2].details);
  assert.equal(projected.messages[2].details.events, undefined);
  assert.equal(projected.messages[6], newer[2]);
  assert.equal(projected.messages[1], older[1]);
  assert.deepEqual(foldHistoricalToolMessages(input, options).messages, projected.messages);
  assert.deepEqual(input, original);
  for (const changed of [
    { revision_confirmed: false }, { revision_confirmed: undefined }, { session_id: "other" }, { revision: 8 },
    { snapshot: { hash: "snapshot-b" } }, { lockedScopes: ["bass"] }, { manualEdits: [{ track_id: "lead" }] },
    { mode: "audio" }, { events: [{ pitch: 61, start: 0 }] },
  ]) {
    const different = [...older, ...turn("different", args, { ...receipt, ...changed })];
    assert.deepEqual(projectCompletedToolTurns(different, options).messages, different);
  }
  const differentCursor = [...older, ...turn("different", { ...args, cursor: { offset: 8, kind: "notes" } }, receipt)];
  const differentContext = [...older, ...turn("different", args, receipt, { manualEdits: ["lead"] })];
  const disagreeingCopy: CoreContextMessage[] = [...older, ...newer];
  disagreeingCopy[6] = { ...disagreeingCopy[6]!, structuredContent: { ...receipt, events: [] } };
  for (const different of [differentCursor, differentContext, disagreeingCopy])
    assert.deepEqual(projectCompletedToolTurns(different, options).messages, different);
});

test("A15 real isolated TUI lists and switches arrangers, displays /form, and guards switching", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "a15-tui-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = await TaskEventLog.open({ directory: join(dir, "events"), taskId: "a15", sessionId: "s1", branchId: "b1" });
  const runtime = await RuntimeEngine.create("a15", "s1", "b1", log);
  const memory = new MusicInvariantsMemory().setSections(blueprint.sections).setActiveForm("jazz_aaba");
  memory.markSectionPart("solo", "accompaniment");
  const handle = await createPiMusicInteractiveSession({
    taskId: "a15", isolationRoot: dir, mode: "offline", backend: "dummy", runtime, toolProfile: "v2",
    musicMemory: memory, capabilityPort: registry([{ ...jazz, source: "builtin", glue_roles: ["strings"] }, learnedPad]),
  });
  try {
    const messages: string[] = [];
    const ctx = { ui: { notify: (message: string) => messages.push(message), setStatus: () => {} } };
    const runner = handle.runtimeHost.session._extensionRunner;
    const arranger = runner.getCommand("arranger");
    await arranger.handler("", ctx);
    assert.match(messages.at(-1)!, /generic.*jazz_combo.*augment\/delegate_stage/u);
    assert.match(messages.at(-1)!, /jazz_combo.*source=builtin, glue_roles=strings/u);
    assert.match(messages.at(-1)!, /learned_pad.*source=learned, glue_roles=pad/u);
    await arranger.handler("use jazz_combo augment", ctx);
    assert.equal(memory.snapshot().active_arranger?.mode, "augment");
    await runner.getCommand("form").handler("", ctx);
    assert.match(messages.at(-1)!, /jazz_combo \(augment\).*improvised_solo.*accompaniment_done=true/u);
    memory.setRecoveryRequired(true);
    await arranger.handler("generic", ctx);
    assert.match(messages.at(-1)!, /暂不能切换/u);
    await arranger.handler("list", ctx);
    assert.match(messages.at(-1)!, /jazz_combo/u);
    assert.equal(memory.snapshot().active_arranger?.mode, "augment");
    memory.setRecoveryRequired(false);
    await arranger.handler("generic", ctx);
    assert.deepEqual(memory.snapshot().active_arranger, GENERIC_ARRANGER);
    assert.equal(memory.snapshot().sections[3]?.accompaniment_done, true);
  } finally {
    await handle.close();
    await runtime.flush();
    await log.close();
  }
});

test("A15 an in-flight write blocks arranger switching until the executor settles", async () => {
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const write = execute("music_arrange", { action: "edit_midi" }, { operation: "arrange", operation_id: "write" }, async () => {
    await pending;
    return response({});
  });
  assert.equal(await execute.switchArranger(delegation), false);
  release();
  await write;
  assert.equal(await execute.switchArranger(delegation), true);
});

test("A15 lead can precede accompaniment and a solo needs no backing", () => {
  const director = new FullSongOrchestrator();
  const section = { id: "a", name: "Solo", start_bar: 0, end_bar: 4 };
  const memory = new MusicInvariantsMemory().setSections([{ ...section, active_roles: ["lead", "bass"] }]);
  assert.equal(director.planNextStep(memory)?.stage, "lead_melody");
  memory.markSectionPart("a", "lead");
  assert.equal(director.planNextStep(memory)?.stage, "accompaniment");
  memory.setSections([{ ...section, active_roles: ["lead"] }]);
  memory.markSectionPart("a", "lead");
  assert.ok(canAuditSections(memory.snapshot().sections));
  assert.equal(director.planNextStep(memory), undefined);
});
