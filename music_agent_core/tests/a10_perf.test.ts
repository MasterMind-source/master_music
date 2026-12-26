import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCacheStableContext,
  compactToolPayload,
  foldHistoricalToolMessages,
  historicalBatchArguments,
  normalizeBatchSteps,
  projectCompletedToolTurns,
} from "../packages/pi-core/src/context-optimizer.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas, v2ToolDescriptions } from "../packages/pi-core/src/v2-tools-contract.ts";
import { ExecutionBudgetTracker } from "../packages/runtime-core/src/budget.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";

test("A10 compactToolPayload slims 28-preset catalog and batch payloads while keeping key invariants", () => {
  const presets = Array.from({ length: 28 }, (_, i) => ({
    preset_id: i === 27 ? "gm.drums_standard" : `gm.inst_${i}`,
    label: `GM Instrument ${i} Long Descriptive Name`,
    category: i === 27 ? "drums" : "keys",
    bank: i === 27 ? 128 : 0,
    program: i,
    midi_channel: i === 27 ? 9 : 0,
    extra_metadata: { manufacturer: "FluidR3", description: "verbose soundfont preset metadata entry" },
  }));
  const rawCatalog = { status: "succeeded", revision: 0,
    sound_catalog: ["sf2.fluidr3_gm", "keys", "guitar", "strings", "brass", "kit"].map(sound_id =>
      ({ sound_id, availability: "available", presets })) };
  const compactedCatalog = compactToolPayload("music_sound_catalog", rawCatalog);
  const beforeBytes = JSON.stringify(rawCatalog).length;
  const afterBytes = JSON.stringify(compactedCatalog).length;
  assert.ok(afterBytes < beforeBytes * 0.45, `expected >55% shrink, got ${afterBytes}/${beforeBytes}`);
  const samples = compactedCatalog.sound_catalog as any[];
  assert.equal(compactedCatalog.total, 6);
  assert.deepEqual(samples.map(sound => sound.sound_id), ["sf2.fluidr3_gm", "keys", "guitar", "strings"]);
  assert.equal(samples[0].preset_count, 28);
  assert.equal(samples[0].presets.length, 4);
  assert.deepEqual(samples[0].presets[0],
    { preset_id: "gm.inst_0", label: "GM Instrument 0 Long Descriptive Name", midi_channel: 0, category: "keys" });
  assert.match(String(compactedCatalog.search_hint), /music_sound\(action="search"\)/u);
  assert.equal(compactedCatalog.next_offset, undefined);
  assert.deepEqual(compactToolPayload("music_sound_catalog", compactedCatalog), compactedCatalog);

  const rawBatch = {
    status: "succeeded",
    revision: 6,
    partial_failure: false,
    steps: [
      { index: 0, response: { status: "succeeded", op: "music_create_track", track_id: "trk-1", revision: 2, notes: Array(50).fill({ pitch: 60, start: 0, length: 1, velocity: 90 }) } },
      { index: 1, response: { status: "succeeded", op: "music_export_artifact", artifact: "artifacts/j4_v1.wav", sha256: "abcdef0123456789abcdef0123456789" } },
    ],
  };
  const compactedBatch = compactToolPayload("music_batch", rawBatch);
  assert.ok(JSON.stringify(compactedBatch).length < JSON.stringify(rawBatch).length * 0.25);
  assert.equal((compactedBatch.steps as any[])[0].track_id, "trk-1");
  assert.equal((compactedBatch.steps as any[])[1].artifact, "artifacts/j4_v1.wav");
});

test("old batch projection keeps step counts, skips small calls and never re-summarizes", () => {
  const step = { op: "music_arrange", action: "edit_midi", track_id: "lead" };
  const small = { steps: [step] };
  assert.equal(historicalBatchArguments(small, 4096), small);
  assert.equal(historicalBatchArguments(small, 1), small); // the wrapper costs more
  const args = { steps: Array.from({ length: 10 }, () => ({ ...step, notes: Array(150).fill({ pitch: 60 }) })) };
  const summary = historicalBatchArguments(args, 4096);
  assert.equal(summary.historical_summary, true);
  assert.equal(summary.steps_count, 10);
  assert.deepEqual((summary.steps as unknown[])[0], { ...step, notes_count: 150 });
  assert.equal(historicalBatchArguments(summary, 1), summary);
  assert.equal(args.steps[0].notes.length, 150);
});

test("A10 buildCacheStableContext preserves static system prefix and folds 35 historical tool results", () => {
  const staticSys = "STATIC_MUSIC_SYSTEM_INSTRUCTION";
  const messages: any[] = [{ role: "user", content: "Create a 4-track piece" }];
  for (let i = 1; i <= 35; i += 1) {
    messages.push({ role: "assistant", stopReason: "toolUse",
      content: [{ type: "toolCall", name: "music_midi_edit", id: `step-${i}`, arguments: {} }] });
    messages.push({
      role: "toolResult",
      toolName: "music_midi_edit",
      toolCallId: `step-${i}`,
      content: [{ type: "text", text: JSON.stringify({ operation: "midi_edit", status: "succeeded", revision: i, track_id: `trk-${i}`, verbose_blob: "x".repeat(400) }) }],
    });
  }
  messages.push({ role: "assistant", stopReason: "stop", content: "Arranged" }, { role: "user", content: "Revise bar 4" });

  const turn1 = buildCacheStableContext(messages, staticSys, JSON.stringify({ revision: 35, hash: "h1" }), { keepRecentToolTurns: 2 });
  const turn2 = buildCacheStableContext(messages, staticSys, JSON.stringify({ revision: 36, hash: "h2" }), { keepRecentToolTurns: 2 });

  assert.equal(turn1.cacheStableSystemPrefix, true);
  assert.equal(turn1.messages[0].role, "system");
  assert.equal(turn1.messages[0].content, turn2.messages[0].content, "system prefix must remain byte-identical across memory updates");
  assert.ok(!String(turn1.messages[0].content).includes("working_memory"), "dynamic working_memory must not mutate system prefix");
  assert.equal(turn1.messages.at(-2), messages.at(-1));
  assert.match(turn1.messages.at(-1).content[0].text, /<working_memory>.*h1.*<\/working_memory>/u);
  assert.equal(turn1.foldedCount, 33);
  assert.ok(turn1.savedChars > 10_000, `expected >10000 saved chars, got ${turn1.savedChars}`);

  // Recent 2 toolResult messages stay unfolded
  const toolMsgs = turn1.messages.filter((m) => m.role === "toolResult");
  assert.equal(toolMsgs.length, 35);
  assert.match(toolMsgs[0].content[0].text, /^\[folded music_midi_edit/u);
  assert.doesNotMatch(toolMsgs[34].content[0].text, /^\[folded /u);
  assert.doesNotMatch(toolMsgs[33].content[0].text, /^\[folded /u);

  // Direct foldHistoricalToolMessages sanity
  const direct = foldHistoricalToolMessages(messages, { keepRecentToolTurns: 1 });
  assert.equal(direct.foldedCount, 34);
});

test("Wave 1 folds paired tool history by context usage and honors explicit retention", () => {
  const results = Array.from({ length: 6 }, (_, revision) => ({
    role: "toolResult", toolName: "music_inspect", toolCallId: `inspect-${revision}`,
    content: JSON.stringify({ status: "succeeded", revision, debug: "x".repeat(500) }),
  }));
  const messages = [{ role: "user", content: "Inspect" }, ...results.flatMap(result => [
    { role: "assistant", content: [{ type: "toolCall", name: result.toolName, id: result.toolCallId, arguments: {} }] },
    result,
  ]), { role: "assistant", stopReason: "stop", content: "Done" }, { role: "user", content: "Next" }];
  const chars = JSON.stringify(messages).length;
  for (const [usage, kept] of [[0.34, 4], [0.35, 2], [0.5, 2], [0.65, 2], [0.66, 1]] as const) {
    const result = foldHistoricalToolMessages(messages, { contextWindowChars: chars / usage });
    assert.equal(result.foldedCount, results.length - kept, `usage=${usage}`);
    assert.deepEqual(result.messages.filter(message => message.role === "toolResult").slice(-kept), results.slice(-kept));
  }
  for (const contextWindowChars of [undefined, 0, -1]) {
    assert.equal(foldHistoricalToolMessages(messages, { contextWindowChars }).foldedCount, 4);
  }
  for (const keepRecentToolTurns of [0, 1, 2]) {
    assert.equal(foldHistoricalToolMessages(messages, { contextWindowChars: chars * 4, keepRecentToolTurns }).foldedCount,
      results.length - keepRecentToolTurns);
  }
  assert.equal(foldHistoricalToolMessages(results, { keepRecentToolTurns: 0 }).foldedCount, 0);
});

test("completed-turn stubs count raw UTF-8 across programs and write batches and require net savings", () => {
  const size = (args: object) => Buffer.byteLength(JSON.stringify(args));
  const program = { code: "音".repeat(330) };
  const batch = { steps: [{ op: "music_batch", steps: [
    { tool: "music_arrange", arguments: { action: "edit_midi", track_id: "lead", notes: [{ start: 4, length: 1 }] } },
  ] }], debug: "x" };
  batch.debug = "x".repeat(2048 - size(program) - size(batch) + 1);
  assert.equal(size(program) + size(batch), 2048);
  assert.ok(size(program) < 1500 && size(batch) < 1500);
  const short = { code: "f()" };
  const calls = [program, batch, short].map((args, index) => ({
    type: "toolCall", name: index === 1 ? "music_batch" : "music_program", id: String(index), arguments: args,
  }));
  const programResult = { status: "succeeded", revision: 7, steps: [{ step: 1, tool: "music_arrange", status: "succeeded" }] };
  const batchResult = { status: "succeeded", revision: 8, steps: [{ index: 0, response: {
    op: "music_batch", status: "succeeded", steps: [{ index: 0, response: {
      op: "music_arrange", status: "succeeded", track_id: "lead", notes_written: 1,
    } }],
  } }] };
  const results = calls.map((call, index) => ({
    role: "toolResult", toolName: call.name, toolCallId: call.id,
    content: JSON.stringify(index === 1 ? batchResult : programResult),
  }));
  const user = { role: "user", content: "Write lead" };
  const assistant = { role: "assistant", stopReason: "toolUse", content: calls };
  const reply = { role: "assistant", stopReason: "stop", content: "Lead enters at beat 4" };
  const options = { activeTurn: false, isReadOnly: isReadOnlyMusicTool };
  const withoutBatch = [user, { ...assistant, content: [calls[0]!] }, results[0]!, reply];
  assert.deepEqual(projectCompletedToolTurns(withoutBatch, options).messages, withoutBatch);
  const boundary = [user, { ...assistant, content: calls.slice(0, 2) }, ...results.slice(0, 2), reply];
  assert.ok(projectCompletedToolTurns(boundary, options).messages[1].content.every(
    ({ arguments: args }: any) => args.historical_summary));
  const under = [user, { ...assistant, content: [calls[0]!, {
    ...calls[1]!, arguments: { ...batch, debug: batch.debug.slice(1) },
  }] }, ...results.slice(0, 2), reply];
  assert.deepEqual(projectCompletedToolTurns(under, options).messages, under);
  const history = [user, assistant, results[0]!, results[2]!, results[1]!, reply];
  const unsafe = [...history];
  unsafe[4] = { ...results[1]!, content: JSON.stringify({ ...batchResult,
    steps: [{ index: 0, response: { ...batchResult.steps[0]!.response, completed_step_indexes: [0, 0] } }],
  }) };
  assert.deepEqual(projectCompletedToolTurns(unsafe, options).messages, unsafe);
  const projection = projectCompletedToolTurns(history, options);
  const [programStub, batchStub, untouched] = projection.messages[1].content.map((part: any) => part.arguments);
  assert.ok(size(programStub) < size(program));
  assert.ok(size(batchStub) < size(batch));
  assert.equal(programStub.source_bytes, 990);
  assert.equal(batchStub.steps[0].steps[0].notes_written, 1);
  assert.deepEqual(batchStub.steps[0].steps[0].submitted_beat_range, { start: 4, end: 5 });
  assert.equal(untouched, short);
  assert.deepEqual(projectCompletedToolTurns(projection.messages, options).messages, projection.messages);
  assert.equal(assistant.content[0]!.arguments, program);
  assert.equal(assistant.content[1]!.arguments, batch);
});

test("A10 normalizeBatchSteps flattens nested arguments/params variants into standard {op, ...}", () => {
  const normalized = normalizeBatchSteps([
    { op: "music_create_track", kind: "midi", name: "Drums" },
    { tool: "music_bind_sound", arguments: { track_id: "trk-1", sound_id: "sf2.fluidr3_gm", preset_id: "gm.drums_standard" } },
    { op: "music_mix_update", params: { track_id: "trk-1", volume_db: -6, pan: 0 } },
    { name: "music_save_verify", args: {} },
  ]);
  assert.deepEqual(normalized, [
    { op: "music_create_track", kind: "midi", name: "Drums" },
    { op: "music_bind_sound", track_id: "trk-1", sound_id: "sf2.fluidr3_gm", preset_id: "gm.drums_standard" },
    { op: "music_mix_update", track_id: "trk-1", volume_db: -6, pan: 0 },
    { op: "music_save_verify" },
  ]);
});

test("A10 ExecutionBudgetTracker computes batchHitRatio and flags budget overflows", () => {
  const tracker = new ExecutionBudgetTracker({ maxToolCallsPerRound: 3, maxInputTokensPerRound: 10_000, maxWallClockMs: 5000 }, 1000);
  tracker.recordToolCall("music_discover", { readbackSkipped: true });
  tracker.recordToolCall("music_batch", { readbackSkipped: true });
  tracker.recordToolCall("music_batch", { cacheHit: true, readbackSkipped: true });
  tracker.recordContextFold(5, 4200);
  tracker.recordUsage(4000, 300);

  const okSnap = tracker.snapshot(3000);
  assert.equal(okSnap.withinBudget, true);
  assert.equal(okSnap.batchCalls, 2);
  assert.equal(okSnap.batchHitRatio, 0.6667);
  assert.equal(okSnap.readonlyCacheHits, 1);
  assert.equal(okSnap.readbackSkipped, 3);
  assert.equal(okSnap.savedContextChars, 4200);

  tracker.recordToolCall("music_export_artifact");
  tracker.recordUsage(8000, 400);
  const overSnap = tracker.snapshot(8000);
  assert.equal(overSnap.withinBudget, false);
  assert.equal(overSnap.warnings.length, 3);
  assert.match(overSnap.remediationHint ?? "", /music_batch.*music_inspect\(view=summary\)/u);
  assert.doesNotMatch(overSnap.remediationHint ?? "", /music_session_summary/);
});

test("A10 32-turn isolated Pi long-run preserves compaction invariants and skips redundant readonly inspect", async () => {
  const iso = await mkdtemp(join(tmpdir(), "a10-long-run-"));
  const runtime = new RuntimeEngine("a10-32-turns", "sess-a10", "main", {
    maxRemediation: 1,
    maxSteps: 128,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });
  for (let i = 1; i <= 32; i += 1) {
    runtime.emit("task_progress", "ACTIVE", { message: `turn ${i} progress`, stage: `stage_${i}` }, `op:${i}`, i);
  }
  runtime.emit("artifact_ready", "ACTIVE", {
    artifact_id: "artifacts/a10_v1.wav",
    relative_path: "artifacts/a10_v1.wav",
    evidence_status: "technical_rendered",
    availability: "available",
  });

  const invokedOps: string[] = [];
  const fakePort: CapabilityPort = {
    async invoke(req: CapabilityRequest): Promise<CapabilityResponse> {
      invokedOps.push(req.operation);
      return {
        operation_id: req.operation_id ?? "op",
        operationId: req.operation_id ?? "op",
        status: "succeeded",
        summary: "ok",
        revision: 32,
        result: { status: "succeeded", revision: 32, tracks: [] },
      };
    },
  };

  const handle = await createRealPiSession(iso, runtime, {
    fauxScenario: "orchestration",
    capabilityPort: fakePort,
    autoSettle: false,
  });
  try {
    const probe = await handle.exercise("Run orchestration and compact");
    assert.equal(probe.available, true);
    assert.deepEqual([...probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
    assert.equal(probe.compactionHook, true);
    assert.equal(probe.cacheStableSystemPrefix, true);
    assert.deepEqual(probe.modelToolCalls, Array(5).fill("music_inspect"));
    assert.deepEqual(invokedOps, ["inspect_view"]);
    assert.equal(probe.readonlyCacheHits, 4);
    assert.equal(probe.budget?.readonlyCacheHits, 4);
    assert.equal(probe.readbackSkipped, 5);
    assert.match(probe.compactionSummary ?? "", /a10-32-turns/u);
    assert.match(probe.compactionSummary ?? "", /artifacts\/a10_v1\.wav/u);
  } finally {
    await handle.close();
  }
});

test("Stage 2 compaction preserves every stem, extended probes, and analysis metrics through aliases and batches", () => {
  const bands = { sub: 0.01234, low: 0.12345, low_mid: 0.23234, mid: 0.43187, presence: 0.1, air: 0.1 };
  const audio = { k_weighted_lufs: -19.4, spectrum_bands: bands, spectral_centroid_hz: 1210, stereo_width: 0.61 };
  const note_evidence = {
    attribution: "stem_window_only", windows: 200, below_threshold: 12, unavailable: 2, anomaly_count: 2,
    note_counts: { mapped: 200, measured_audible: 0, measured_silent: 0, unmapped: 2, unknown: 0 },
    examples: Array.from({ length: 12 }, (_, i) => ({
      start_beat: i, peak_dbfs: -45, signal_offset_ms: 2, mapping_suspect_pitch: 71, window_ms: 250,
    })),
  };
  const stems = Array.from({ length: 16 }, (_, i) => ({ track_id: "track-" + i, role: "harmony", status: "under_target",
    sound_binding: { sound_id: "sf2.fixture", preset_id: "gm.piano", midi_channel: 0 },
    note_count: 200, peak_dbfs: -12, rms_dbfs: -30, note_evidence,
    activity_windows_seconds: Array.from({ length: 200 }, (_, j) => [j, j + 0.5]),
    active_lufs: -22, integrated_lufs: -29, spectrum_bands: bands, spectral_centroid_hz: 813, stereo_width: 0.4,
    volume_db: -12, muted: false, solo_active: false, max_safe_boost_db: 6,
    active_rms_dbfs: -24, active_peak_dbfs: -12, comparison_status: "compared", reference_track_id: "track-0",
    relative_rms_db: -18, target_relative_rms_db: -8, suggested_volume_delta_db: 10,
    shared_band_evidence: { start_seconds: 0, end_seconds: 1, overlap: 0.8,
      track: { low_ratio: 0.1, mid_ratio: 0.8, high_ratio: 0.1 }, lead: { low_ratio: 0.2, mid_ratio: 0.6, high_ratio: 0.2 } },
  }));
  const audit = { stems, passed: false, blocking_flags: ["stem_inaudible"], master_audio: audio };
  const sound = { report_kind: "sound_capabilities", probe_schema_version: 1, omitted_key_labels: 3,
    key_labels: Object.fromEntries(Array.from({ length: 64 }, (_, i) => [i, ["Layer A", "Layer B", "Layer C"]])),
    measurements: Array.from({ length: 16 }, (_, pitch) => ({ pitch, velocity: 84, peak: 0.2,
      status: "measured_audible", k_weighted_lufs: -19.4, spectrum_bands: bands, spectral_centroid_hz: 1210, rms_dbfs: -20 })),
  };
  const midi = { concurrent_harmonic_tracks_avg: 2.5, concurrent_harmonic_tracks_max: 4,
    tracks: [{ track_id: "track-0", avg_polyphony: 1.5, sustain_pedal_coverage: 0.25 }] };
  const compact = compactToolPayload("music_analyze", audit) as any;
  assert.deepEqual(compact.stems.map((stem: any) => stem.track_id), stems.map(stem => stem.track_id));
  assert.deepEqual(compact.stems[0].activity_windows, { count: 200, total_seconds: 100 });
  assert.equal(compact.stems[0].note_evidence.examples.length, 1);
  assert.equal(compact.stems[0].spectrum_bands.sub, 0.012);
  assert.equal(compact.stems[0].active_lufs, -22);
  assert.equal(compact.stems[0].integrated_lufs, -29);
  assert.deepEqual(compact.master_audio, audio);
  for (const name of ["music_analyze", "music_analyze_audio", "analyze_audio"]) assert.deepEqual(compactToolPayload(name, audio), audio);
  for (const name of ["music_analyze", "music_analyze_midi", "analyze_midi"]) assert.deepEqual(compactToolPayload(name, midi), midi);
  assert.deepEqual(compactToolPayload("music_sound", sound), sound);
  const batch = compactToolPayload("music_batch", { steps: [audit, sound, audio, midi].map(response => ({ response })) }) as any;
  assert.deepEqual(batch.steps[0].stems, compact.stems);
  assert.deepEqual(batch.steps[1].measurements, sound.measurements);
  assert.deepEqual(batch.steps[1].key_labels, sound.key_labels);
  for (const [key, value] of Object.entries(audio)) assert.deepEqual(batch.steps[2][key], value);
  for (const [key, value] of Object.entries(midi)) assert.deepEqual(batch.steps[3][key], value);
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) < 18 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(sound)) < 10 * 1024);
  assert.ok(Buffer.byteLength(JSON.stringify(batch)) < 23 * 1024,
    `combined batch payload is ${Buffer.byteLength(JSON.stringify(batch))} bytes (${batch.steps.map((step: unknown) => Buffer.byteLength(JSON.stringify(step))).join(", ")})`);
});

test("form audit preserves compact evidence and expanded standard receipts directly and in batches", () => {
  const warnings = Array.from({ length: 240 }, (_, beat) => ({
    code: "lil_actual_warning", beat, track_ids: ["bass", "lower-harmony"], pitches: [48, 49],
    suggested_octave_lift: { track_id: "lower-harmony", semitones: 12, pitch: 49 },
  }));
  const compact = { mode: "form_audit", detail_level: "compact", section_count: 1, blueprint_revision: 7,
    per_section: [{ id: "verse", start_bar: 0, end_bar: 8, mean_velocity: 76, pitch_centroid: 49 }],
    section_flow: [{ start_bar: 0, end_bar: 8, collective_rest: 0.25 }],
    anomaly_counts: { lil_actual_warning: warnings.length }, lil_warnings: warnings.slice(0, 3),
    harmony_metrics_by_section: [{ section_id: "verse", ctnctr: 0.89 }],
    flag_codes: ["all_silent"], diagnostic_flags: [{ code: "all_silent", evidence_layer: "fact" }],
  };
  const standard = { ...compact, detail_level: "standard", lil_warnings: warnings,
    per_section: [{ ...compact.per_section[0], pitch_class_histogram: [1, 2, 0] }],
    macro_metrics: { section_similarity_matrix: [[1]] } };
  assert.ok(Buffer.byteLength(JSON.stringify(standard)) > 24 * 1024);
  for (const receipt of [compact, standard]) {
    assert.deepEqual(compactToolPayload("music_analyze", receipt), receipt);
    const batch = compactToolPayload("music_batch", { steps: [{ response: receipt }] });
    assert.deepEqual(batch.steps, [{ index: 0, status: "succeeded", ...receipt }]);
  }
  const largeCompact = compactToolPayload("music_analyze", { ...compact, section_count: 240,
    per_section: Array.from({ length: 240 }, (_, i) => ({ ...compact.per_section[0], start_bar: i * 8, end_bar: i * 8 + 8 })),
    section_flow: Array(240).fill(compact.section_flow[0]) });
  assert.equal(largeCompact.payload_truncated, true);
  assert.equal(largeCompact.section_count, 240);
  assert.deepEqual((largeCompact.per_section as unknown[])[0], compact.per_section[0]);
  assert.deepEqual(largeCompact.anomaly_counts, compact.anomaly_counts);
  assert.deepEqual(largeCompact.lil_warnings, compact.lil_warnings);
});

test("inspect compaction retains delay parameters for track and master", () => {
  const effect = { effect_id: "delay", bypassed: false,
    parameters: { time_ms: 320, feedback: 0.92, ping_pong: 1, hp_freq: 150, lp_freq: 8000, blend: 0.3, enable: 1 } };
  const response = { tracks: [{ track_id: "lead", effects: [effect] }], master: { effects: [effect] } };
  assert.deepEqual(compactToolPayload("music_inspect", response), response);
  assert.deepEqual(compactToolPayload("music_mix", { effect }), { effect });
});

test("inspect compaction retains chorus parameters for track and master", () => {
  const effect = { effect_id: "chorus", bypassed: false,
    parameters: { rate_hz: 0.8, depth_ms: 3, feedback: 0.15, width: 0.8, blend: 0.35, enable: 1 } };
  const response = { tracks: [{ track_id: "lead", effects: [effect] }], master: { effects: [effect] } };
  assert.deepEqual(compactToolPayload("music_inspect", response), response);
  assert.deepEqual(compactToolPayload("music_mix", { effect }), { effect });
});

test("catalog compaction preserves custom names, aliases, tags and disambiguation receipts on the ten tools", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  const sound = { sound_id: "desktop.1", name: "青铜", display_name: "青铜", aliases: ["老钟"],
    tags: ["钟", "custom"], format: "sfz", resource_digest: "a".repeat(64) };
  const result = compactToolPayload("music_sound", { catalog_revision: 13, resources: [sound] });
  assert.equal(result.catalog_revision, 13);
  const row = (result.sound_catalog as any[])[0];
  for (const [key, value] of Object.entries(sound)) assert.deepEqual(row[key], value);
  const page = { candidates: [sound, { ...sound, sound_id: "desktop.2" }], next_offset: 2,
    total: 3, fallback: false, ambiguous: true, resolution: "alias" };
  assert.deepEqual(compactToolPayload("music_sound", page), page);
});

test("batch catalog samples the index while search retains real sound and preset pages", () => {
  const preset = { preset_id: "felt", label: "Felt Piano", midi_channel: 0 };
  const sound = { sound_id: "keys", availability: "available", display_name: "Piano", resource_digest: "abc" };
  const presets = Array.from({ length: 35 }, (_, i) => ({ ...preset, preset_id: `felt_${i}` }));
  const index = presets.map(item => [item.label, item.preset_id, item.midi_channel]);
  const catalog = { resources: [{ ...sound, presets, preset_index: index,
    index_columns: ["label", "preset_id", "midi_channel"] }], catalog_revision: 3 };
  const search = { resolution: "alias", ambiguous: true, fallback: false, candidates: [sound],
    matches: [{ ...sound, matched_presets: [preset], next_preset_offset: 1, fallback: false }],
    next_offset: 1, match_count: 2 };
  const { steps } = compactToolPayload("music_batch", { steps: [catalog, search].map((response, index) => ({ index, response })) });
  const [list, found] = steps as any[];
  assert.deepEqual(list.resources[0].preset_index, index.slice(0, 4));
  assert.equal(list.resources[0].preset_count, presets.length);
  assert.equal(list.resources[0].presets, undefined);
  assert.equal(list.total, 1);
  assert.equal(list.next_offset, undefined);
  assert.equal(list.next_cursor, undefined);
  assert.match(list.search_hint, /music_sound\(action="search"\)/u);
  assert.equal(list.catalog_revision, 3);
  assert.equal(list.matches, undefined);
  assert.equal(found.resources, undefined);
  for (const [key, value] of Object.entries(search)) assert.deepEqual(found[key], value);
});

test("the ten MCP tools retain their conditional schemas and describe per-track automation", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas).sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  assert.deepEqual(V2_MUSIC_TOOL_NAMES.filter(name => Array.isArray(v2ToolSchemas[name].allOf)).sort(),
    ["music_analyze", "music_arrange", "music_audition_render", "music_inspect", "music_mix",
      "music_revise", "music_sound", "music_style"]);
  assert.match(v2ToolDescriptions.music_mix, /automation.*update.*MIDI\/audio.*never.*master.*master_bus/i);
  assert.match(v2ToolDescriptions.music_mix, /mix_composite.*send_automation.*master\.gain_automation/);
});
