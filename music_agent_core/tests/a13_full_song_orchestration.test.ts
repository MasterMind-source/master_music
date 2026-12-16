import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { FullSongStateMachine, SectionChunkPlanner } from "../packages/music-domain/src/section-planner.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import {
  buildFullSongContextGuidance,
  checkLockedScopeViolation,
  syncMusicMemoryFromResult,
  v2ToolSchemas,
} from "../packages/pi-core/src/v2-tools-contract.ts";
import { createPiMusicInteractiveSession } from "../packages/pi-core/src/music-tui-runtime.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";

const SAMPLE_48_SECTIONS = [
  { id: "intro", name: "Intro", role: "intro", start_bar: 0, end_bar: 4, energy: 0.25 },
  { id: "verse_1", name: "Verse 1", role: "verse", start_bar: 4, end_bar: 12, energy: 0.48 },
  { id: "chorus_1", name: "Chorus 1", role: "chorus", start_bar: 12, end_bar: 20, energy: 0.90 },
  {
    id: "verse_2",
    name: "Verse 2",
    role: "verse",
    start_bar: 20,
    end_bar: 28,
    energy: 0.56,
    relation_to: { source_section_id: "verse_1", variation_hint: "add_perc" },
  },
  {
    id: "chorus_2",
    name: "Chorus 2",
    role: "chorus",
    start_bar: 28,
    end_bar: 36,
    energy: 0.94,
    relation_to: { source_section_id: "chorus_1", variation_hint: "elevate_octave" },
  },
  { id: "bridge", name: "Bridge", role: "bridge", start_bar: 36, end_bar: 44, energy: 0.62 },
  { id: "outro", name: "Outro", role: "outro", start_bar: 44, end_bar: 48, energy: 0.28 },
];

test("A13-1: SectionChunkPlanner rejects invalid/overlapping/out-of-bounds sections & schedules Anchor-First", () => {
  assert.throws(
    () => new SectionChunkPlanner(16, [{ name: "Bad", start_bar: -1, end_bar: 4 }]),
    /invalid bar range/,
  );
  assert.throws(
    () => new SectionChunkPlanner(16, [{ name: "Overflow", start_bar: 12, end_bar: 20 }]),
    /exceeds totalBars/,
  );
  assert.throws(
    () =>
      new SectionChunkPlanner(16, [
        { name: "A", start_bar: 0, end_bar: 8 },
        { name: "B", start_bar: 6, end_bar: 16 },
      ]),
    /overlapping or out-of-order/,
  );

  const planner = new SectionChunkPlanner(48, SAMPLE_48_SECTIONS, undefined, { anchorSectionId: "chorus_1" });
  assert.equal(planner.anchorSectionId, "chorus_1");

  assert.equal(planner.nextRecommendedChunk()?.chunk.id, "intro");
  // Anchor-first remains available by explicit choice.
  const step1 = planner.nextRecommendedChunk("anchor_first");
  assert.equal(step1?.chunk.id, "chorus_1");
  assert.equal(step1?.recommended_action, "compose_anchor");

  planner.markStatus("chorus_1", "drafted");

  // Once chorus_1 is drafted, independent Intro comes first; once verse_1 is drafted, verse_2 recommends copy_and_vary
  const step2 = planner.nextRecommendedChunk("anchor_first");
  assert.equal(step2?.chunk.id, "intro");
  assert.equal(step2?.recommended_action, "compose_new");

  planner.markStatus("intro", "drafted");
  planner.markStatus("verse_1", "drafted");
  const step4 = planner.nextRecommendedChunk("anchor_first");
  assert.equal(step4?.chunk.id, "verse_2");
  assert.equal(step4?.recommended_action, "copy_and_vary");
  assert.equal(step4?.source_section?.id, "verse_1");
});

test("A13-2: FullSongStateMachine transitions deterministically through anchor -> sections -> transitions -> audit -> repair -> export", () => {
  const mem = new MusicInvariantsMemory();
  const sm = new FullSongStateMachine();
  assert.equal(sm.currentStage, "idle");

  sm.onBlueprintLoaded(
    {
      style_id: "lofi_jazz",
      form_id: "pop_standard",
      anchor_section_id: "chorus_1",
      total_bars: 48,
      key: "F",
      mode: "major",
      bpm: 86,
      sections: SAMPLE_48_SECTIONS,
    },
    mem,
  );
  assert.equal(sm.currentStage, "blueprint_loaded");
  assert.equal(mem.snapshot().active_form_id, "pop_standard");

  sm.onSectionEdited("chorus_1", { memory: mem });
  assert.equal(sm.currentStage, "anchor_drafted");

  for (const sec of SAMPLE_48_SECTIONS) {
    if (sec.id !== "chorus_1") sm.onSectionEdited(sec.id, { memory: mem });
  }
  assert.equal(sm.currentStage, "sections_progressing");

  sm.onTransitionApplied(mem);
  assert.equal(sm.currentStage, "form_audit_required");

  // Legacy aesthetic warnings cannot reopen a complete form.
  sm.onFormAudited(["flat_energy_curve"], mem);
  assert.equal(sm.currentStage, "locked_export");
  assert.deepEqual(sm.snapshot().last_audit_flags, []);
  sm.onFormAudited(["stem_silent_signal", "flat_energy_curve", "binding_mismatch"], mem);
  assert.equal(sm.currentStage, "repair_pending");
  assert.ok(sm.toGuidanceLine()?.includes("repair_flags=[stem_silent_signal,binding_mismatch]"));

  // Repair passes audit -> locked_export
  sm.onFormAudited([], mem);
  assert.equal(sm.currentStage, "locked_export");
  assert.equal(mem.snapshot().sections.every((s) => s.status === "verified"), true);

  // Explicit human/agent repair re-opens a specific section without touching locked sections
  mem.lockSection("chorus_1", "keep_hook");
  sm.requestRepair(["bridge", "chorus_1"], mem);
  assert.equal(sm.currentStage, "repair_pending");
  assert.equal(sm.currentPlanner?.allChunks.find((c) => c.id === "bridge")?.status, "pending");
  assert.equal(sm.currentPlanner?.allChunks.find((c) => c.id === "chorus_1")?.status, "locked");
});

test("A13-3: MusicInvariantsMemory v1 -> v2 migration, motifs cap & compaction hash fidelity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a13-mem-v1-"));
  try {
    const file = join(dir, "music_invariants.json");
    // Write legacy v1 snapshot JSON
    const legacyV1 = {
      schema_version: 1,
      key: "Db",
      mode: "major",
      bpm: 52,
      meter: { numerator: 6, denominator: 8 },
      total_bars: 32,
      active_style_id: "classical_nocturne",
      active_checkpoint_id: "ckpt-legacy",
      checkpoints: ["ckpt-legacy"],
      sections: [{ name: "Theme A", start_bar: 0, end_bar: 16, status: "verified" }],
      track_roles: { trk_piano: "harmony" },
      locked_scopes: [{ scope_id: "trk_piano:0-16", target: "trk_piano", start_bar: 0, end_bar: 16, reason: "keep_theme" }],
      recent_feedback: [{ artifact_id: "a1", summary: "warmer tone", recorded_at: "2026-12-01T00:00:00Z" }],
      hash: "legacy1234567890",
    };
    await writeFile(file, JSON.stringify(legacyV1), "utf8");

    const loaded = await MusicInvariantsMemory.loadFromFile(file);
    const snap = loaded.snapshot();
    assert.equal(snap.schema_version, 2);
    assert.equal(snap.key, "Db");
    assert.deepEqual(snap.meter, { numerator: 6, denominator: 8 });
    assert.equal(snap.sections.length, 1);
    assert.equal(snap.locked_scopes.length, 1);
    assert.equal(snap.checkpoints[0], "ckpt-legacy");
    assert.equal(snap.song_stage, "idle");

    // Motifs capped at 4 and summary capped at 120 chars
    for (let i = 1; i <= 6; i += 1) {
      loaded.upsertMotif({
        motif_id: `m${i}`,
        section_id: "chorus_1",
        role: "lead",
        summary: `motif-${i}-` + "x".repeat(150),
      });
    }
    const snap2 = loaded.snapshot();
    assert.equal(snap2.motifs.length, 4);
    assert.equal(snap2.motifs[0]!.motif_id, "m3");
    assert.ok(snap2.motifs[0]!.summary.length <= 120);

    // Save v2 & reload -> identical inv_hash (compaction hash fidelity)
    await loaded.saveToFile(file);
    const reloaded = await MusicInvariantsMemory.loadFromFile(file);
    assert.equal(reloaded.snapshot().hash, snap2.hash);
    assert.equal(reloaded.toCompactAnchor(), loaded.toCompactAnchor());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A13-4: checkLockedScopeViolation allows copy_section FROM locked source, blocks locked target, multi-track & batch", () => {
  const mem = new MusicInvariantsMemory();
  mem.updateTimeline({ bpm: 90, numerator: 4, denominator: 4, total_bars: 48 });
  mem.registerTrackRole("trk-drums", "drums");
  mem.registerTrackRole("trk-bass", "bass");
  mem.registerTrackRole("trk-lead", "lead");
  mem.setSections(SAMPLE_48_SECTIONS);

  // Lock Chorus 1 (bars 12-20) on all tracks, and lock Bass on bars 28-36
  mem.lockSection("chorus_1", "keep_chorus_1");
  mem.lockScope({ target: "trk-bass", start_bar: 28, end_bar: 36, reason: "keep_bass_chorus2" });

  // 1) Copying FROM locked Chorus 1 [12, 20) TO unlocked Bridge [36, 44) MUST SUCCEED
  const allowedCopy = checkLockedScopeViolation(mem, "music_arrange", {
    action: "copy_section",
    src_start_bar: 12,
    src_end_bar: 20,
    dst_start_bar: 36,
  });
  assert.equal(allowedCopy, undefined, "copy_section reading from a locked source must NOT be blocked");

  // 2) Copying INTO locked Chorus 1 [12, 20) MUST BE BLOCKED
  const blockedCopy = checkLockedScopeViolation(mem, "music_arrange", {
    action: "copy_section",
    src_start_bar: 4,
    src_end_bar: 12,
    dst_start_bar: 12,
  });
  assert.equal(blockedCopy?.blocked, true);
  assert.equal(blockedCopy?.start_bar, 12);
  assert.equal(blockedCopy?.end_bar, 20);

  // 3) Multi-track target lock: copying into [28, 36) on trk-lead only is allowed, but [trk-lead, trk-bass] is blocked
  const leadOnlyAllowed = checkLockedScopeViolation(mem, "music_arrange", {
    action: "copy_section",
    src_start_bar: 12,
    src_end_bar: 20,
    dst_start_bar: 28,
    track_ids: ["trk-lead"],
  });
  assert.equal(leadOnlyAllowed, undefined);

  const multiTrackBlocked = checkLockedScopeViolation(mem, "music_arrange", {
    action: "copy_section",
    src_start_bar: 12,
    src_end_bar: 20,
    dst_start_bar: 28,
    track_ids: ["trk-lead", "trk-bass"],
  });
  assert.equal(multiTrackBlocked?.blocked, true);
  assert.equal(multiTrackBlocked?.target, "trk-bass");

  // 4) apply_transition inside locked Chorus 1 boundary is blocked inside music_batch too
  const batchBlocked = checkLockedScopeViolation(mem, "music_batch", {
    steps: [
      { op: "music_arrange", action: "copy_section", src_start_bar: 12, src_end_bar: 20, dst_start_bar: 36 },
      { op: "music_arrange", action: "apply_transition", boundary_bar: 16, transition_bars: 1, kind: "drum_fill" },
    ],
  });
  assert.equal(batchBlocked?.blocked, true);
  assert.equal(batchBlocked?.tool, "music_arrange");
});

test("A13-5: V2.3 schemas, syncMusicMemoryFromResult, compactToolPayload & conditional full-song director guidance", () => {
  const styleProps = (v2ToolSchemas.music_style.properties ?? {}) as Record<string, any>;
  assert.equal(styleProps.total_bars.maximum, 256);
  assert.ok(styleProps.action.enum.includes("learn_form"));

  const arrProps = (v2ToolSchemas.music_arrange.properties ?? {}) as Record<string, any>;
  assert.ok(arrProps.action.enum.includes("copy_section"));
  assert.ok(arrProps.action.enum.includes("apply_transition"));

  const anaProps = (v2ToolSchemas.music_analyze.properties ?? {}) as Record<string, any>;
  assert.ok(anaProps.mode.enum.includes("form_audit"));

  // Short clip (< 32 bars) produces NO full-song director guidance overhead
  const shortMem = new MusicInvariantsMemory();
  shortMem.updateTimeline({ total_bars: 16 });
  shortMem.setSections([
    { name: "Intro", start_bar: 0, end_bar: 4 },
    { name: "Main", start_bar: 4, end_bar: 16 },
  ]);
  assert.equal(buildFullSongContextGuidance(shortMem), undefined);

  // Full song (>= 32 bars, >= 4 sections) produces Anchor-First guidance
  const fullMem = new MusicInvariantsMemory();
  syncMusicMemoryFromResult(fullMem, {
    blueprint: {
      style_id: "lofi_jazz",
      form_id: "pop_standard",
      anchor_section_id: "chorus_1",
      key: "F",
      mode: "major",
      bpm: 86,
      total_bars: 48,
      sections: SAMPLE_48_SECTIONS,
    },
  });
  const guide = buildFullSongContextGuidance(fullMem);
  assert.ok(guide?.includes("director_stage=blueprint_loaded"));
  assert.doesNotMatch(guide!, /next=|compose_anchor|apply_transition|lead_melody/);
  assert.match(guide!, /跳步.*留白.*做减法.*原样保留.*直接结束/);

  // compactToolPayload preserves form_audit summary & drops pitch_class_histogram
  const compactAudit = compactToolPayload("music_analyze", {
    evidence_layer: "fact",
    section_count: 2,
    texture_contrast: { min_active_tracks: 1, max_active_tracks: 2 },
    wav_analyzed: true,
    flag_codes: ["flat_energy_curve"],
    diagnostic_flags: [{ code: "flat_energy_curve", severity: "warning", message: "flat" }],
    macro_metrics: { instrumentation_change_count: 0 },
    per_section: [
      {
        id: "verse_1",
        name: "Verse 1",
        role: "verse",
        start_bar: 0,
        end_bar: 8,
        notes_per_bar: 3, mean_velocity: 28,
        active_tracks: ["tr1"],
        pitch_class_histogram: [0.1, 0.2, 0.3],
      },
    ],
  }) as any;
  assert.deepEqual(compactAudit.flag_codes, ["flat_energy_curve"]);
  assert.deepEqual(compactAudit.texture_contrast, { min_active_tracks: 1, max_active_tracks: 2 });
  assert.equal("pitch_class_histogram" in compactAudit.per_section[0], false);
  assert.equal(compactAudit.per_section[0].notes_per_bar, 3);
  assert.equal(compactAudit.per_section[0].mean_velocity, 28);
  assert.equal("measured_energy" in compactAudit.per_section[0], false);

  const compactBatch = compactToolPayload("music_batch", {
    status: "succeeded",
    revision: 9,
    steps: [
      {
        index: 0,
        response: {
          op: "music_arrange",
          form_id: "pop_standard",
          copied_notes: 64,
          transition_id: "tr_abc123",
          transition_events: 10,
          idempotent_hit: true,
        },
      },
    ],
  }) as any;
  assert.equal(compactBatch.steps[0].form_id, "pop_standard");
  assert.equal(compactBatch.steps[0].transition_id, "tr_abc123");
  assert.equal(compactBatch.steps[0].idempotent_hit, true);
});

test("A13-6: TUI /form and /lock section commands work end-to-end with MusicInvariantsMemory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a13-tui-"));
  try {
    const eventLog = await TaskEventLog.open({ directory: join(dir, "events"), taskId: "a13-tui", sessionId: "s1", branchId: "b1" });
    const runtime = await RuntimeEngine.create("a13-tui", "s1", "b1", eventLog);
    const mem = new MusicInvariantsMemory();
    mem.updateTimeline({ key: "F", mode: "major", bpm: 86, total_bars: 48 });
    mem.setActiveForm("hiphop_boom_bap", "chorus_1");
    mem.setSongStage("anchor_drafted");
    mem.setSections(SAMPLE_48_SECTIONS);
    mem.upsertMotif({ motif_id: "hook_main", section_id: "chorus_1", role: "lead", summary: "F5-G5-A5-C6 syncopated motif" });

    const handle = await createPiMusicInteractiveSession({
      taskId: "a13-tui",
      isolationRoot: dir,
      mode: "offline",
      backend: "dummy",
      runtime,
      toolProfile: "v2",
      musicMemory: mem,
    });
    try {
      assert.ok(handle.registeredCommands.includes("form"));
      assert.ok(handle.registeredCommands.includes("lock"));

      const notifications: string[] = [];
      const mockCtx = {
        ui: {
          notify: (msg: string) => notifications.push(msg),
          setStatus: () => {},
        },
      };
      const extRunner = (handle.runtimeHost.session as any)._extensionRunner;
      const formCmd = extRunner.getCommand("form");
      const lockCmd = extRunner.getCommand("lock");
      assert.ok(formCmd, "expected /form command registered");
      assert.ok(lockCmd, "expected /lock command registered");

      await formCmd.handler("", mockCtx);
      assert.ok(notifications.some((n) => n.includes("hiphop_boom_bap") && n.includes("hook_main")));

      await lockCmd.handler('section "Chorus 1" keep_best_hook', mockCtx);
      assert.equal(mem.isRangeLocked("all", 12, 20), true);
      assert.equal(mem.snapshot().sections.find((s) => s.id === "chorus_1")?.status, "locked");
    } finally {
      await handle.close();
      await runtime.flush();
      await eventLog.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A13 sync preserves technical failures but ignores legacy form warnings without any transition", () => {
  const sections = [{ name: "Solo", start_bar: 0, end_bar: 4, status: "drafted" as const }];
  const memory = new MusicInvariantsMemory().setSections(sections);
  const audit = (flag_codes: string[]) => syncMusicMemoryFromResult(memory,
    { session_id: "s", revision: 2, flag_codes, per_section: sections }, "music_analyze", { mode: "form_audit" });
  audit(["all_silent", "chorus_not_elevated"]);
  assert.equal(memory.snapshot().song_stage, "repair_pending");
  audit(["static_instrumentation", "lead_no_breathing_phrases", "stem_inaudible", "unfamiliar_warning"]);
  assert.equal(memory.snapshot().song_stage, "locked_export");
  assert.equal(memory.snapshot().sections[0]?.status, "verified");
});
