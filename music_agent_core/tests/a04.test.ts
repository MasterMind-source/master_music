import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { checkLockedScopeViolation } from "../packages/pi-core/src/lock-guard.ts";
import { MusicDesignLogWriter } from "../packages/music-domain/src/index.ts";
import { PROTECTION_SCOPES } from "../packages/music-domain/src/index.ts";

test("V2 protection locks preserve seven scopes and half-open boundaries", () => {
  const memory = new MusicInvariantsMemory();
  memory.lockScope({ target: "strings", start_bar: 8, end_bar: 16, reason: "preserve approved section" });
  assert.equal(memory.findOverlappingLocks("strings", 8, 16).length, 1);
  assert.equal(memory.findOverlappingLocks("strings", 16, 20).length, 0);
  assert.equal(checkLockedScopeViolation(memory, "music_revise", { track_id: "strings", start_bar: 8, end_bar: 9 })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_midi_edit", { track_id: "strings", notes: [{ pitch: 60, start: 60, length: 4, velocity: 90 }] })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_midi_edit", { track_id: "strings", notes: [{ pitch: 60, start: 64, length: 4, velocity: 90 }] }), undefined);
  assert.deepEqual(PROTECTION_SCOPES, ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"]);
});

test("V2 feedback remains artifact and revision anchored; design records are append-only", async () => {
  const memory = new MusicInvariantsMemory();
  memory.addFeedback("artifact-v1", "v1: simplify strings");
  memory.addFeedback("artifact-v2", "v2: keep piano unchanged");
  assert.deepEqual(memory.snapshot().recent_feedback.map(({ artifact_id, summary }) => [artifact_id, summary]),
    [["artifact-v1", "v1: simplify strings"], ["artifact-v2", "v2: keep piano unchanged"]]);

  const directory = await mkdtemp(join(tmpdir(), "a04-design-log-"));
  const writer = new MusicDesignLogWriter(directory);
  const record = { task_id: "a04-task", plan_version: 1, intent: "local revision", assumptions: [], rationale: [], diff: "notes only",
    validation: { fact: { passed: true, findings: [] }, heuristic: { findings: [] }, human_required: { status: "unverified" as const, human_listened: false as const, findings: [] }, proof_obligations: [] } };
  await writer.write(record);
  await assert.rejects(() => writer.write(record), /EEXIST/u);
  assert.deepEqual(await readdir(join(directory, "a04-task")), ["v1.md"]);
  assert.match(await readFile(join(directory, "a04-task", "v1.md"), "utf8"), /notes only/u);
});

test("Phase 2 preflight rejects map, automation, and unsafe performance writes in nested batches", async () => {
  const { createMusicToolExecutor } = await import("../packages/pi-core/src/tool-executor.ts");
  const memory = new MusicInvariantsMemory().updateTimeline({ bpm: 120, variable_tempo: true });
  memory.lockScope({ target: "strings", start_bar: 8, end_bar: 16, reason: "approved" });
  const mutations = [
    { op: "music_project", action: "set_timeline", tempo_map: [] },
    { op: "music_mix", action: "update", track_id: "strings", automation: [{ parameter: "gain_db", points: [] }] },
    { op: "music_revise", action: "strum", track_id: "strings", start_bar: 8, end_bar: 9 },
    { op: "music_revise", action: "velocity_curve", track_id: "strings", start_bar: 8, end_bar: 9 },
    { op: "music_revise", action: "groove_shift", track_id: "strings", start_seconds: 64, end_seconds: 65 },
  ];
  for (const mutation of mutations) {
    assert.ok(checkLockedScopeViolation(memory, mutation.op, mutation)?.blocked);
    const params = { steps: [{ op: "music_batch", steps: [{ tool: mutation.op, arguments: mutation }] }] };
    const result = await createMusicToolExecutor(memory)("music_batch", params,
      { operation: "batch", input: params }, async () => assert.fail("a rejected batch must not dispatch"));
    assert.equal(result.error_code, "locked_scope_violation");
  }
  assert.equal(checkLockedScopeViolation(memory, "music_revise",
    { action: "groove_shift", track_id: "strings", start_bar: 16, end_bar: 17 }), undefined);
});

test("Phase 2 diagnostic projections keep 16 tracks and fit the UTF-8 budget", async () => {
  const { compactToolPayload } = await import("../packages/pi-core/src/context-optimizer.ts");
  const tracks = Array.from({ length: 16 }, (_, i) => ({ track_id: `track-${i}`, name: "小提琴".repeat(80),
    notes: Array.from({ length: 100 }, () => ({ start: 0, pitch: 60, length: 1, velocity: 80 })),
    automation_summary: { has_automation: true, active_parameters: ["gain_db"] },
  }));
  const fact = { evidence_layer: "fact", k_weighted_lufs: -20, spectral_centroid_hz: 440 };
  const section_profile = Array.from({ length: 20 }, (_, i) =>
    ({ ...fact, name: "段落".repeat(50), start_bar: i, end_bar: i + 1 }));
  const band_overlap = [{ evidence_layer: "fact", band: "low_mid", start_hz: 250, end_hz: 800, pairs: [] }];
  const cases = [
    ["music_inspect", { tracks, timeline: { tempo_map: Array.from({ length: 128 }, (_, beat) => ({ beat, bpm: 120 })) } }],
    ["music_analyze", { stems: tracks.map(track => ({ ...track, ...fact })), band_overlap, blocking_flags: [], suggested_mix_deltas: [] }],
    ["music_analyze", { per_section: section_profile, section_profile, macro_metrics: { raw: "乐".repeat(30_000) } }],
  ] as const;
  const projected = cases.map(([tool, payload]) => compactToolPayload(tool, payload));
  for (const result of projected) assert.ok(Buffer.byteLength(JSON.stringify(result)) < 24 * 1024);
  assert.equal((projected[0]!.tracks as unknown[]).length, 16);
  assert.equal((projected[0]!.timeline as { tempo_map_count: number }).tempo_map_count, 128);
  assert.equal((projected[1]!.stems as unknown[]).length, 16);
  assert.deepEqual(projected[1]!.band_overlap, band_overlap);
  assert.equal((projected[2]!.section_profile as unknown[]).length, 20);
});

test("pitch bend edits respect locks through nested batches and across held bend state", async () => {
  const { createMusicToolExecutor } = await import("../packages/pi-core/src/tool-executor.ts");
  const memory = new MusicInvariantsMemory();
  memory.lockScope({ target: "lead", start_bar: 2, end_bar: 3, reason: "approved expression" });
  const writes = [
    { op: "music_arrange", action: "edit_midi", track_id: "lead", pitch_bend: [{ beat: 7.9999, value: 4096 }] },
    { op: "music_revise", action: "range_replace", track_id: "lead", start_beat: 8, end_beat: 9, pitch_bend: [] },
    { op: "music_revise", action: "pitch_bend_curve", track_id: "lead", start_beat: 6, end_beat: 7,
      pitch_bend_points: [{ position: 0, value: 0 }, { position: 1, value: 8191 }] },
    { op: "music_arrange", action: "desktop_edit", edit_action: "apply", track_id: "lead",
      edit_steps: [{ op: "clip_notes", clip_id: "clip", pitch_bend: [{ beat: 0, value: 8191 }] }] },
  ];
  for (const write of writes) {
    assert.equal(checkLockedScopeViolation(memory, write.op, write)?.blocked, true);
    const input = { steps: [{ op: "music_batch", steps: [{ op: write.op, arguments: write }] }] };
    const result = await createMusicToolExecutor(memory)("music_batch", input, { operation: "batch", input },
      async () => assert.fail("locked pitch bend write must never dispatch"));
    assert.equal(result.error_code, "locked_scope_violation");
  }
  assert.equal(checkLockedScopeViolation(memory, "music_arrange",
    { action: "edit_midi", track_id: "lead", pitch_bend: [{ beat: 12, value: 0 }] }), undefined);
  const { compactToolPayload } = await import("../packages/pi-core/src/context-optimizer.ts");
  const bend = { beat: 9, value: 4096, channel: 3 };
  assert.deepEqual(compactToolPayload("music_inspect", { report_kind: "midi_event_page", event_kind: "pitch_bend",
    events: [bend], page: { offset: 0, limit: 16, total: 1, next_offset: null } }).events, [bend]);
});
