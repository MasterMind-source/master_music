import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { FullSongOrchestrator } from "../packages/music-domain/src/full-song-orchestrator.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { buildFullSongContextGuidance, createMusicToolExecutor, isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

const sections = [
  { id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4, status: "verified" as const,
    accompaniment_done: true, lead_done: true },
  { id: "later", name: "Later", start_bar: 4, end_bar: 8, status: "pending" as const },
];

function harness(memory = new MusicInvariantsMemory()) {
  const execute = createMusicToolExecutor(memory);
  let nextId = 0;
  const call = (tool: string, params: Record<string, unknown>, body: Record<string, unknown>, status: CapabilityResponse["status"] = "succeeded") => {
    const id = String(++nextId);
    return execute(tool, params, { operation: "analyze", operation_id: id, input: params }, async () =>
      ({ status, operation_id: id, operationId: id, summary: status, result: body }));
  };
  return { memory, call };
}

function memoryWithGate() {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("session-a", 7);
  return memory.updateTimeline({ total_bars: 8 }).setActiveForm("form", "anchor").setSections(sections)
    .setAnchorGate({ session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4,
      midi_revision: 7, audio_revision: 7, policy_id: "default_balanced", passed: true, blocking_flags: [] });
}

test("A16 legacy V2.4.1 and V2.5 snapshots retain fixed inv_hash values and scheduling", async () => {
  const legacy = {
    schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [],
    sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [],
  };
  assert.equal(MusicInvariantsMemory.fromSnapshot(legacy).snapshot().hash, "3505439e6a9f5b85");
  const orchestrator = new FullSongOrchestrator();
  for (const [activeArranger, expected] of [
    [undefined, "739513daa4f0dc21"],
    [{ arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] }, "ff5876b7fb803e6f"],
  ] as const) {
    const memory = MusicInvariantsMemory.fromSnapshot({
      ...legacy, anchor_section_id: "anchor", session_id: "session-a", revision: 7, sections,
      active_arranger: activeArranger,
    });
    const snap = memory.snapshot();
    assert.equal(snap.hash, expected);
    assert.match(memory.toCompactAnchor(), new RegExp(`inv_hash=${expected}$`, "u"));
    assert.equal("calibration_evidence" in snap, false);
    assert.equal("anchor_gate" in snap, false);
    const { call } = harness(memory);
    await call("music_sound", { action: "pack_list" }, { packs: [], revision: 7 });
    await call("music_sound", { action: "pack_get", pack_id: "folk" }, { pack: { pack_id: "folk" }, revision: 7 });
    assert.equal(memory.snapshot().hash, expected);
    for (const order of ["anchor_first", "linear"] as const) {
      assert.equal(orchestrator.planNextStep(memory, order)?.section.id, "later");
      assert.equal(orchestrator.planNextStep(memory, order)?.action, "compose_new");
    }
  }
});

test("Sound Pack application clears anchor and calibration evidence for direct and batch writes, but preserves it on replay", async () => {
  const step = { op: "music_sound", action: "pack_apply", pack_id: "folk" };
  for (const batched of [false, true]) {
    const memory = memoryWithGate().setCalibrationEvidence({ session_id: "session-a", revision: 7,
      policy_id: "p", binding_fingerprint: "f" });
    assert.equal(memory.recordEvidence("audit", 7), true);
    const call = harness(memory).call;
    const apply = (revision: number, replay: boolean) => {
      const body = { revision, idempotent_replay: replay };
      return batched ? call("music_batch", { steps: [step] }, { revision, steps: [{ index: 0, response: body }] }) :
        call("music_sound", step, body);
    };
    const original = memory.snapshot();
    await call("music_sound", { action: "pack_delete", pack_id: "other" }, { deleted: true, revision: 7 });
    await apply(7, true);
    assert.deepEqual(memory.snapshot(), original);
    await apply(8, false);
    assert.equal(memory.snapshot().revision, 8);
    assert.equal(memory.snapshot().calibration_evidence, undefined);
    assert.equal(memory.snapshot().anchor_gate?.passed, false);
  }
});

test("Pi validates all six Sound Pack actions on the existing ten-tool schema", async () => {
  const schemaModule = new URL("../build/pi-v1.7.0/packages/schema/dist/index.js", import.meta.url).href;
  const { compile } = await import(schemaModule) as {
    compile(schema: unknown): { check(input: unknown): boolean };
  };
  const { check } = compile(v2ToolSchemas.music_sound);
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  const cases = [
    [{ action: "pack_import", path: "sounds", allow_external_paths: false }, { action: "pack_import" }, false],
    [{ action: "pack_list", query: "folk", tag: "acoustic" }, { action: "pack_list", tag: true }, true],
    [{ action: "pack_get", pack_id: "folk" }, { action: "pack_get" }, true],
    [{ action: "pack_apply", pack_id: "folk", track_role_map: { t1: "lead" }, apply_default_mix: true },
      { action: "pack_apply", pack_id: "folk", track_role_map: { t1: 1 } }, false],
    [{ action: "pack_export", pack_id: "folk", path: "exports/folk.json" }, { action: "pack_export" }, false],
    [{ action: "pack_delete", pack_id: "folk" }, { action: "pack_delete", pack_id: "" }, false],
  ] as const;
  for (const [valid, invalid, readOnly] of cases) {
    assert.equal(check(valid), true, valid.action);
    assert.equal(check(invalid), false, invalid.action);
    assert.equal(isReadOnlyMusicTool("music_sound", valid), readOnly, valid.action);
  }
  assert.equal(check({ action: "pack_apply" }), false);
  assert.equal(check({ action: "pack_apply", pack_id: "folk", apply_default_mix: "true" }), false);
  assert.equal(check({ action: "pack_unknown" }), false);
  assert.equal(check({ action: "bind", track_id: "t1", sound_id: "sf2.example" }), true);
  const compact = compactToolPayload("music_batch", { revision: 8, steps: [{ index: 0, response: { revision: 8, idempotent_replay: true } }] });
  assert.deepEqual(compact.steps, [{ index: 0, status: "succeeded", revision: 8, idempotent_replay: true }]);
});

test("A16 evidence round-trips with immutable nested fields", async (t) => {
  await mkdir("build", { recursive: true });
  const dir = await mkdtemp(join("build", "a16-memory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const memory = memoryWithGate().setCalibrationEvidence({ session_id: "session-a", revision: 7,
    policy_id: "default_balanced", binding_fingerprint: "abc123" });
  const saved = await memory.saveToFile(join(dir, "memory.json"));
  const restored = await MusicInvariantsMemory.loadFromFile(join(dir, "memory.json"));
  assert.equal(restored.snapshot().hash, saved.hash);
  assert.ok(Object.isFrozen(restored.snapshot().calibration_evidence));
  assert.ok(Object.isFrozen(restored.snapshot().anchor_gate));
  assert.ok(Object.isFrozen(restored.snapshot().anchor_gate?.blocking_flags));
  assert.deepEqual(restored.snapshot(), saved);
  const flags = ["master_clipping"];
  const rawGate = { ...saved.anchor_gate!, passed: false, blocking_flags: flags };
  const copy = MusicInvariantsMemory.fromSnapshot({ ...saved, anchor_gate: rawGate });
  flags.push("stem_inaudible");
  rawGate.start_bar = 3;
  assert.equal(copy.snapshot().anchor_gate?.start_bar, 0);
  assert.deepEqual(copy.snapshot().anchor_gate?.blocking_flags, ["master_clipping"]);
  assert.throws(() => MusicInvariantsMemory.fromSnapshot({ ...saved, anchor_gate: { ...rawGate, audio_revision: -1 } }), /anchor_gate/u);
  assert.throws(() => MusicInvariantsMemory.fromSnapshot({ ...saved, calibration_evidence: {} }), /calibration_evidence/u);
  restored.invalidateAnchorAudioGate();
  const invalidated = await restored.saveToFile(join(dir, "memory.json"));
  assert.deepEqual((await MusicInvariantsMemory.loadFromFile(join(dir, "memory.json"))).snapshot(), invalidated);
});

test("A16 exact invalidation rules cover binding, anchor MIDI, mix, session changes and recovery", async () => {
  const bound = memoryWithGate().setCalibrationEvidence({ session_id: "session-a", revision: 7,
    policy_id: "p", binding_fingerprint: "f" });
  const { call: bindCall } = harness(bound);
  await bindCall("music_sound", { action: "bind" }, { status: "succeeded", revision: 8 });
  assert.equal(bound.snapshot().calibration_evidence, undefined);
  assert.equal(bound.snapshot().anchor_gate?.passed, false);

  const edited = memoryWithGate();
  const { call: editCall } = harness(edited);
  await editCall("music_arrange", { action: "edit_midi", track_id: "lead", notes: [{ start: 0, length: 1 }] },
    { status: "succeeded", revision: 8 });
  assert.equal(edited.snapshot().anchor_gate?.passed, false);

  const mixed = memoryWithGate();
  const { call: mixCall } = harness(mixed);
  await mixCall("music_mix", { action: "update", track_id: "lead", volume_db: -2 }, { status: "succeeded", revision: 8 });
  assert.equal(mixed.snapshot().anchor_gate?.audio_revision, undefined);
  assert.equal(mixed.snapshot().anchor_gate?.midi_revision, 7);
  assert.equal(mixed.snapshot().anchor_gate?.passed, false);
  assert.equal(mixed.snapshot().anchor_gate?.section_id, "anchor");

  const switched = memoryWithGate().setCalibrationEvidence({ session_id: "session-a", revision: 7,
    policy_id: "p", binding_fingerprint: "f" });
  const { call: switchCall } = harness(switched);
  await switchCall("music_project", { action: "open" }, { status: "succeeded", session_id: "session-b", revision: 1 });
  assert.equal(switched.snapshot().calibration_evidence, undefined);
  assert.equal(switched.snapshot().anchor_gate, undefined);

  const recovering = memoryWithGate().setCalibrationEvidence({ session_id: "session-a", revision: 7,
    policy_id: "p", binding_fingerprint: "f" });
  await harness(recovering).call("music_mix", { action: "update" }, { error_code: "RECOVERY_REQUIRED" }, "failed");
  assert.equal(recovering.snapshot().recovery_required, true);
  assert.equal(recovering.snapshot().calibration_evidence, undefined);
  assert.equal(recovering.snapshot().anchor_gate?.passed, false);
});

test("A16 half-open MIDI, CC, copy and arranger ranges invalidate only Anchor overlap", async () => {
  for (const [tool, params, body, invalidated] of [
    ["music_arrange", { action: "edit_midi", cc: [{ beat: 16 }] }, {}, false],
    ["music_arrange", { action: "edit_midi", cc: [{ beat: 0 }] }, {}, true],
    ["music_arrange", { action: "copy_section", src_start_bar: 4, src_end_bar: 8, dst_start_bar: 0 },
      { dst_start_bar: 0, dst_end_bar: 4 }, true],
    ["music_arrange", { action: "copy_section", src_start_bar: 0, src_end_bar: 4, dst_start_bar: 4 },
      { dst_start_bar: 4, dst_end_bar: 8 }, false],
    ["music_arrange", { action: "apply_arranger_stage", stage: "accompaniment", arranger_id: "jazz_combo",
      expected_revision: 7, operation_id: "accompaniment", section_id: "anchor" }, { section_ids: ["anchor"] }, true],
    ["music_arrange", { action: "apply_arranger_stage", stage: "glue", arranger_id: "jazz_combo",
      expected_revision: 7, operation_id: "glue", section_id: "later" }, { section_ids: ["later"] }, false],
    ["music_revise", { action: "range_replace", track_id: "strings", start_bar: 3, end_bar: 5 }, {}, true],
    ["music_revise", { action: "range_replace", track_id: "strings", start_bar: 4, end_bar: 6 }, {}, false],
  ] as const) {
    const { memory, call } = harness(memoryWithGate().setRoleMap({ strings: "strings" }));
    const result = await call(tool, params, { ...body, revision: 8 });
    assert.equal(result.status, "succeeded", result.error_code);
    assert.equal(memory.snapshot().anchor_gate?.passed, !invalidated, JSON.stringify(params));
  }
});

test("A16 calibration stores binding evidence and changing balance policy invalidates the gate", async () => {
  const { memory, call } = harness(memoryWithGate());
  const params = { action: "calibrate" };
  const result = { session_id: "session-a", revision: 7, policy_id: "default_balanced",
    probes: [{ binding_fingerprint: "fingerprint-b" }, { binding_fingerprint: "fingerprint-a" }] };
  await call("music_sound", params, result);
  assert.deepEqual(memory.snapshot().calibration_evidence, { session_id: "session-a", revision: 7,
    policy_id: "default_balanced", binding_fingerprint: "fingerprint-a:fingerprint-b" });
  assert.equal(memory.snapshot().anchor_gate?.passed, true);
  await call("music_sound", { ...params, policy_id: "folk_intimate" }, { ...result, policy_id: "folk_intimate" });
  assert.equal(memory.snapshot().calibration_evidence?.policy_id, "folk_intimate");
  assert.equal(memory.snapshot().anchor_gate?.policy_id, "folk_intimate");
  assert.equal(memory.snapshot().anchor_gate?.passed, false);
});

test("A16 stem audit is recovery-gated and successful audits refresh Anchor evidence", async () => {
  const memory = memoryWithGate();
  memory.setRecoveryRequired(true);
  const { call } = harness(memory);
  let invoked = false;
  const blocked = await createMusicToolExecutor(memory)("music_analyze", { mode: "stem_audit" },
    { operation: "analyze", input: { mode: "stem_audit" } }, async () => {
      invoked = true;
      return { status: "succeeded", operation_id: "blocked", operationId: "blocked", summary: "ok", result: {} };
    });
  assert.equal(blocked.error_code, "recovery_required");
  assert.equal(invoked, false);
  await call("music_analyze", { mode: "midi" }, { session_id: "session-a", revision: 7, tracks: [] });
  assert.equal(memory.snapshot().recovery_required, true);
  await call("music_inspect", { view: "summary" }, { session_id: "session-a", revision: 7, tracks: [] });
  assert.equal(memory.snapshot().recovery_required, undefined);
  const auditParams = { mode: "stem_audit", section_id: "anchor" };
  const audit = { session_id: "session-a", revision: 7, policy_id: "default_balanced",
    passed: true, blocking_flags: [], range: { start_bar: 0, end_bar: 4 } };
  await call("music_analyze", auditParams, { error_code: "stem_audit_while_playing" }, "failed");
  assert.equal(memory.snapshot().anchor_gate?.passed, false);
  await call("music_analyze", auditParams, { ...audit, range: { start_bar: 0, end_bar: 2 } });
  assert.equal(memory.snapshot().anchor_gate?.passed, false);
  await call("music_analyze", auditParams, audit);
  assert.equal(memory.snapshot().anchor_gate?.passed, true);
  assert.equal(memory.snapshot().anchor_gate?.audio_revision, 7);
  assert.equal(new FullSongOrchestrator().planNextStep(memory)?.section.id, "later");

  const firstAudit = harness(MusicInvariantsMemory.fromSnapshot({ ...memory.snapshot(), anchor_gate: undefined }));
  await firstAudit.call("music_analyze", auditParams, { ...audit, passed: false, blocking_flags: ["master_clipping"] });
  assert.equal(firstAudit.memory.snapshot().anchor_gate?.passed, false);
  assert.equal(firstAudit.memory.snapshot().song_stage, "repair_pending");
  assert.equal(new FullSongOrchestrator().planNextStep(firstAudit.memory)?.section.id, "later");
  assert.match(buildFullSongContextGuidance(firstAudit.memory) ?? "", /master_clipping/u);
});

test("A16 batched audits retain evidence and expose the verdict to the model", async () => {
  const { memory, call } = harness(memoryWithGate());
  const audit = { session_id: "session-a", revision: 7, policy_id: "default_balanced",
    passed: false, blocking_flags: ["master_clipping"], warnings: ["stem_hot_headroom"],
    range: { start_bar: 0, end_bar: 4 }, stems: [{ track_id: "lead", status: "audible" }] };
  const params = { steps: [{ op: "music_analyze", mode: "stem_audit", section_id: "anchor" }] };
  const batch = { revision: 7, steps: [{ index: 0, response: audit }] };
  await call("music_batch", params, batch);
  assert.equal(memory.snapshot().anchor_gate?.passed, false);
  assert.deepEqual(memory.snapshot().anchor_gate?.blocking_flags, audit.blocking_flags);
  assert.deepEqual(compactToolPayload("music_analyze", audit).blocking_flags, audit.blocking_flags);
  const compacted = compactToolPayload("music_batch", batch).steps as Record<string, unknown>[];
  assert.equal(compacted[0]?.passed, false);
  assert.deepEqual(compacted[0]?.stems, audit.stems);
});

test("A16 MIDI evidence warnings do not create repair_pending and tool surface stays at ten", async () => {
  const memory = memoryWithGate();
  memory.bindSession("session-a", 8);
  const { call } = harness(memory);
  await call("music_analyze", { mode: "midi", track_id: "lead" }, {
    revision: 8, lil_warnings: ["lil_actual_warning"], warnings: ["evidence"],
  });
  assert.notEqual(memory.snapshot().song_stage, "repair_pending");
  assert.equal(memory.snapshot().anchor_gate?.midi_revision, 8);
  assert.equal(memory.snapshot().anchor_gate?.audio_revision, 7);
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  const sound = v2ToolSchemas.music_sound.properties as Record<string, { enum?: string[] }>;
  const analyze = v2ToolSchemas.music_analyze.properties as Record<string, { enum?: string[] }>;
  assert.ok(sound.action?.enum?.includes("calibrate"));
  assert.ok(analyze.mode?.enum?.includes("stem_audit"));
  for (const key of ["track_ids", "policy_id", "balance_policy", "target_rms_dbfs", "duration_seconds"]) assert.ok(sound[key]);
  for (const key of ["start_bar", "end_bar", "section_id", "track_ids", "policy_id", "balance_policy"]) assert.ok(analyze[key]);
  assert.equal(isReadOnlyMusicTool("music_analyze", { mode: "stem_audit" }), false);
  assert.equal(isReadOnlyMusicTool("music_sound", { action: "calibrate" }), true);
});

test("A16 failed or stale Anchor evidence never dictates section order", () => {
  const memory = memoryWithGate();
  memory.setAnchorGate({ ...memory.snapshot().anchor_gate!, passed: false, blocking_flags: ["master_clipping"] });
  const director = new FullSongOrchestrator();
  assert.equal(director.planNextStep(memory)?.section.id, "later");
  assert.match(buildFullSongContextGuidance(memory)!, /master_clipping/u);
  memory.bindSession("session-a", 8);
  assert.equal(director.planNextStep(memory)?.section.id, "later");
  assert.doesNotMatch(buildFullSongContextGuidance(memory)!, /master_clipping|stem_audit|next=/u);
  memory.setAnchorGate({ ...memory.snapshot().anchor_gate!, midi_revision: 8, audio_revision: 8, session_id: "another-session" });
  assert.equal(director.planNextStep(memory)?.section.id, "later");
  assert.doesNotMatch(buildFullSongContextGuidance(memory)!, /master_clipping/u);
});

test("A16 legacy quiet-stem verdicts are advisory, silent signal remains a repair", async () => {
  const { memory, call } = harness(memoryWithGate());
  const audit = (flag: string) => call("music_analyze", { mode: "stem_audit" },
    { session_id: "session-a", revision: 7, passed: false, blocking_flags: [flag], range: { start_bar: 0, end_bar: 4 } });
  await audit("stem_inaudible");
  assert.notEqual(memory.snapshot().song_stage, "repair_pending");
  assert.deepEqual(memory.snapshot().anchor_gate?.blocking_flags, []);
  await audit("stem_silent_signal");
  assert.equal(memory.snapshot().song_stage, "repair_pending");
  assert.match(buildFullSongContextGuidance(memory)!, /stem_silent_signal/u);
});
