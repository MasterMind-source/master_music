import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { FullSongOrchestrator } from "../packages/music-domain/src/full-song-orchestrator.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import {
  createMusicToolExecutor, isReadOnlyMusicTool, syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES, v2ToolSchemas,
} from "../packages/pi-core/src/v2-tools-contract.ts";

const sections = [
  { id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 },
  { id: "later", name: "Later", start_bar: 4, end_bar: 8 },
];
const blueprint = { style_id: "test-style", form_id: "form", anchor_section_id: "anchor", total_bars: 8, sections };

function summary() {
  return {
    policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
    groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
    section_budgets: [
      { section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
      { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] },
    ],
  };
}

function wave1Spec(taste = "sparse") {
  const { section_budgets, groove_grid, ...ids } = summary();
  return {
    ...ids, taste_profile_id: taste, schema_version: 1, realizer_ids: {}, soundbox_budget: {},
    groove_grid: { ...groove_grid, steps_per_beat: 4, accent_steps: [0, 4, 8, 12], swing_ratio: 0.5,
      harmonic_change_beats: [0], phrase_breath_bars: [3, 7, 10] },
    section_plans: section_budgets.map(({ foreground, ...budget }) => ({ ...budget, functional_layers: { foreground } })),
  };
}

test("A17 legacy V2.4.1, V2.5 and V3.0-P1 snapshots retain their fixed hashes", () => {
  const legacy = {
    schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [],
  };
  const p1 = {
    ...legacy, anchor_section_id: "anchor", active_form_id: "form", session_id: "session-a", revision: 7,
    song_stage: "idle", sections: [{ ...sections[0], accompaniment_done: true, lead_done: true }, sections[1]],
    calibration_evidence: { session_id: "session-a", revision: 7, policy_id: "default_balanced", binding_fingerprint: "test-bindings" },
    anchor_gate: { session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4,
      policy_id: "default_balanced", passed: true, blocking_flags: [] },
  };
  const v25 = {
    ...legacy, anchor_section_id: "anchor", session_id: "session-a", revision: 7,
    sections: [{ ...sections[0], status: "verified", accompaniment_done: true, lead_done: true }, { ...sections[1], status: "pending" }],
    active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] },
  };
  for (const [raw, hash] of [[legacy, "3505439e6a9f5b85"], [v25, "ff5876b7fb803e6f"], [p1, "990e256c1b1dc005"]] as const) {
    const memory = MusicInvariantsMemory.fromSnapshot(raw);
    assert.equal(Object.hasOwn(memory.snapshot(), "arrangement_spec"), false);
    assert.equal(memory.snapshot().hash, hash);
    assert.match(memory.toCompactAnchor(), new RegExp(`inv_hash=${hash}$`, "u"));
    assert.notEqual(memory.setArrangementSpec(summary()).snapshot().hash, hash);
    assert.equal(memory.clearArrangementSpec().snapshot().hash, hash);
  }
});

test("A17 arrangement summary is normalized, detached and deeply frozen across disk round-trip", async (t) => {
  const build = join(process.cwd(), "build");
  await mkdir(build, { recursive: true });
  const directory = await mkdtemp(join(build, "a17-invariants-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "invariants.json");
  const raw = summary();
  raw.policy_id = " default_balanced ";
  const memory = MusicInvariantsMemory.fromSnapshot({ arrangement_spec: raw });
  raw.groove_grid.primary_accents.push(12);
  raw.section_budgets[0]!.foreground[0] = "strings";
  assert.deepEqual(memory.snapshot().arrangement_spec, summary());
  assert.match(memory.toCompactAnchor(), /policy=default_balanced taste=sparse/u);

  syncMusicMemoryFromResult(memory, { blueprint, arrangement_spec: wave1Spec() }, "music_style", { action: "blueprint" });
  const saved = await memory.saveToFile(file);
  const loaded = (await MusicInvariantsMemory.loadFromFile(file)).snapshot();
  assert.equal(loaded.hash, saved.hash);
  assert.deepEqual(loaded, saved);
  const spec = loaded.arrangement_spec!;
  for (const value of [loaded, spec, spec.groove_grid, spec.groove_grid.primary_accents, spec.groove_grid.secondary_accents,
    spec.groove_grid.phrase_breath_bar_positions, spec.section_budgets, ...spec.section_budgets.flatMap((budget) =>
      [budget, budget.foreground, budget.effective_active_roles])]) assert.ok(Object.isFrozen(value));
  assert.throws(() => MusicInvariantsMemory.fromSnapshot({ arrangement_spec: { ...summary(), section_budgets: [
    { ...summary().section_budgets[0], max_active_layers: 1 },
  ] } }), /invalid arrangement_spec\.section_budgets\.max_active_layers/u);
});

test("A17 consumes Wave 1 blueprint and setup results and clears stale plans on reset and session lifecycle", () => {
  const memory = new MusicInvariantsMemory();
  const plan = wave1Spec();
  const style = { action: "blueprint" };
  const setup = { action: "setup_from_blueprint" };
  assert.equal(syncMusicMemoryFromResult(memory, { blueprint, arrangement_spec: plan }, "music_style", style), true);
  const expected = summary();
  assert.deepEqual(memory.snapshot().arrangement_spec, {
    ...expected, groove_grid: { ...expected.groove_grid, phrase_breath_bar_positions: [3, 7, 10] },
  });

  const setupResult = { blueprint, session_id: "session-a", role_map: { t1: "lead" }, arrangement_spec: wave1Spec("setup-taste") };
  assert.equal(syncMusicMemoryFromResult(memory, setupResult, "music_arrange", setup), true);
  assert.equal(memory.snapshot().arrangement_spec?.taste_profile_id, "setup-taste");
  syncMusicMemoryFromResult(memory, { blueprint, arrangement_spec: wave1Spec("preview") }, "music_style", style);
  assert.equal(memory.snapshot().arrangement_spec?.taste_profile_id, "setup-taste");
  syncMusicMemoryFromResult(memory, { ...setupResult, arrangement_spec: undefined }, "music_arrange", setup);
  assert.equal(Object.hasOwn(memory.snapshot(), "arrangement_spec"), false);

  syncMusicMemoryFromResult(memory, setupResult, "music_arrange", setup);
  assert.equal(syncMusicMemoryFromResult(memory, { session_id: "session-b", revision: 1 }, "music_project", { action: "open" }), true);
  assert.equal(memory.snapshot().session_id, "session-b");
  assert.equal(Object.hasOwn(memory.snapshot(), "arrangement_spec"), false);
  memory.setArrangementSpec(expected);
  syncMusicMemoryFromResult(memory, { session_id: "session-b", revision: 1 }, "music_project", { action: "open" });
  assert.equal(Object.hasOwn(memory.snapshot(), "arrangement_spec"), false);
  memory.setArrangementSpec(expected);
  syncMusicMemoryFromResult(memory, {}, "music_project", { action: "close" });
  assert.equal(Object.hasOwn(memory.snapshot(), "arrangement_spec"), false);
});

test("A17 generic and delegated accompaniment and Lead guidance share the arrangement summary", () => {
  const memory = new MusicInvariantsMemory().setSections(sections).setActiveForm("form", "anchor");
  const orchestrator = new FullSongOrchestrator();
  assert.match(orchestrator.planNextStep(memory)!.guidance, /^Compose the accompaniment on the active non-Lead tracks\./u);
  memory.setArrangementSpec(summary());
  const accompaniment = orchestrator.planNextStep(memory);
  assert.equal(accompaniment?.stage, "accompaniment");
  assert.match(accompaniment.guidance, /effective active roles \(lead, bass\).*at most 2 active layers/u);

  memory.bindSession("session-a", 7);
  memory.setRoleMap({ t1: "bass" }).setActiveArranger({ arranger_id: "generic_seam", mode: "delegate_stage", delegated_stages: ["accompaniment"] });
  const delegated = orchestrator.planNextStep(memory);
  assert.equal(delegated?.action, "apply_arranger_stage");
  assert.match(delegated.guidance, /effective active roles \(lead, bass\).*at most 2 active layers/u);

  memory.markSectionPart("anchor", "accompaniment");
  const lead = orchestrator.planNextStep(memory);
  assert.equal(lead?.stage, "lead_melody");
  assert.match(lead.guidance, /primary accents at steps 0, 8.*every 4 bars/u);
  const spec = summary();
  memory.setArrangementSpec({ ...spec, groove_grid: { ...spec.groove_grid, phrase_breath_bar_positions: [3, 7, 10] } });
  assert.match(orchestrator.planNextStep(memory)!.guidance, /bar positions 3, 7, 10/u);
  memory.clearArrangementSpec();
  const withoutGrid = orchestrator.planNextStep(memory)?.guidance ?? "";
  assert.match(withoutGrid, /^Compose Lead independently/u);
  assert.doesNotMatch(withoutGrid, /primary accents|phrase breathing/u);
});

test("A17 v2 exposes ten tools with read-only seam discovery and blueprint preferences", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  for (const tool of ["music_style", "music_arrange"] as const) {
    const schema = v2ToolSchemas[tool] as { properties: Record<string, { enum?: readonly string[] }>; required: readonly string[] };
    assert.ok(schema.properties.taste_profile);
    assert.ok(schema.properties.policy_id);
    assert.ok(!schema.required.includes("taste_profile") && !schema.required.includes("policy_id"));
    if (tool === "music_style") assert.ok(schema.properties.action?.enum?.includes("seam_list"));
  }
  const params = { action: "seam_list" };
  assert.equal(isReadOnlyMusicTool("music_style", params), true);
  const memory = new MusicInvariantsMemory().setArrangementSpec(summary());
  memory.setRecoveryRequired(true);
  const hash = memory.snapshot().hash;
  const result = await createMusicToolExecutor(memory)("music_style", params,
    { operation: "style", operation_id: "seams", input: params }, async (request) => {
      assert.deepEqual(request.input, params);
      return { status: "succeeded", operation_id: "seams", operationId: "seams", summary: "seams", result: {}, revision: 8 };
    });
  assert.equal(result.status, "succeeded");
  assert.equal(memory.snapshot().hash, hash);
});
