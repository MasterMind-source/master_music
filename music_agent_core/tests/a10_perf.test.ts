import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildCacheStableContext,
  compactToolPayload,
  foldHistoricalToolMessages,
  normalizeBatchSteps,
} from "../packages/pi-core/src/context-optimizer.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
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
  const rawCatalog = { status: "succeeded", revision: 0, sound_catalog: [{ sound_id: "sf2.fluidr3_gm", availability: "available", presets }] };
  const compactedCatalog = compactToolPayload("music_sound_catalog", rawCatalog);
  const beforeBytes = JSON.stringify(rawCatalog).length;
  const afterBytes = JSON.stringify(compactedCatalog).length;
  assert.ok(afterBytes < beforeBytes * 0.45, `expected >55% shrink, got ${afterBytes}/${beforeBytes}`);
  const serialized = JSON.stringify(compactedCatalog);
  assert.match(serialized, /sf2\.fluidr3_gm/u);
  assert.deepEqual((compactedCatalog.sound_catalog as any[])[0].presets.at(-1),
    { preset_id: "gm.drums_standard", midi_channel: 9, category: "drums" });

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

test("A10 buildCacheStableContext preserves static system prefix and folds 35 historical tool results", () => {
  const staticSys = "STATIC_MUSIC_SYSTEM_INSTRUCTION";
  const messages: any[] = [{ role: "user", content: "Create a 4-track piece" }];
  for (let i = 1; i <= 35; i += 1) {
    messages.push({ role: "assistant", content: `step ${i}` });
    messages.push({
      role: "toolResult",
      toolName: "music_midi_edit",
      content: [{ type: "text", text: JSON.stringify({ operation: "midi_edit", status: "succeeded", revision: i, track_id: `trk-${i}`, verbose_blob: "x".repeat(400) }) }],
    });
  }
  messages.push({ role: "user", content: "Revise bar 4" });

  const turn1 = buildCacheStableContext(messages, staticSys, JSON.stringify({ revision: 35, hash: "h1" }), { keepRecentToolTurns: 2 });
  const turn2 = buildCacheStableContext(messages, staticSys, JSON.stringify({ revision: 36, hash: "h2" }), { keepRecentToolTurns: 2 });

  assert.equal(turn1.cacheStableSystemPrefix, true);
  assert.equal(turn1.messages[0].role, "system");
  assert.equal(turn1.messages[0].content, turn2.messages[0].content, "system prefix must remain byte-identical across memory updates");
  assert.ok(!String(turn1.messages[0].content).includes("working_memory"), "dynamic working_memory must not mutate system prefix");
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

test("Wave 1 folds tool history by context usage and honors explicit retention", () => {
  const messages = Array.from({ length: 6 }, (_, revision) => ({
    role: "toolResult",
    toolName: "music_inspect",
    content: JSON.stringify({ revision, debug: "x".repeat(500) }),
  }));
  const chars = JSON.stringify(messages).length;
  for (const [usage, kept] of [[0.34, 4], [0.35, 2], [0.5, 2], [0.65, 2], [0.66, 1]] as const) {
    const result = foldHistoricalToolMessages(messages, { contextWindowChars: chars / usage });
    assert.equal(result.foldedCount, messages.length - kept, `usage=${usage}`);
    assert.deepEqual(result.messages.slice(-kept), messages.slice(-kept));
  }
  for (const contextWindowChars of [undefined, 0, -1]) {
    assert.equal(foldHistoricalToolMessages(messages, { contextWindowChars }).foldedCount, 4);
  }
  for (const keepRecentToolTurns of [0, 1, 2]) {
    assert.equal(foldHistoricalToolMessages(messages, { contextWindowChars: chars * 4, keepRecentToolTurns }).foldedCount,
      messages.length - keepRecentToolTurns);
  }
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
  assert.match(overSnap.remediationHint ?? "", /music_batch/u);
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
    assert.deepEqual([...probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
    assert.equal(probe.compactionHook, true);
    assert.equal(probe.cacheStableSystemPrefix, true);
    assert.ok((probe.readbackSkipped ?? 0) >= 4, `expected skipped redundant readbacks, got ${probe.readbackSkipped}`);
    assert.ok(!invokedOps.includes("inspect"), `redundant full inspect should never be called, ops=${invokedOps.join(",")}`);
    assert.match(probe.compactionSummary ?? "", /a10-32-turns/u);
    assert.match(probe.compactionSummary ?? "", /artifacts\/a10_v1\.wav/u);
  } finally {
    await handle.close();
  }
});
