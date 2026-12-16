import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  checkLockedScopeViolation,
  createPiMusicInteractiveSession,
  v2ToolDescriptions,
  v2ToolSchemas,
} from "../packages/pi-core/src/music-tui-runtime.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { IsolatedPreferenceStore } from "../packages/runtime-core/src/preferences.ts";
import { ModelRouter } from "../packages/runtime-core/src/resilience.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";

function makeStubPort(
  handler?: (req: CapabilityRequest, callIndex: number) => Promise<CapabilityResponse>,
): { port: CapabilityPort; calls: CapabilityRequest[] } {
  const calls: CapabilityRequest[] = [];
  const port: CapabilityPort = {
    invoke: async (req) => {
      calls.push(req);
      if (handler) return handler(req, calls.length);
      return {
        operation_id: req.operation_id ?? "op",
        operationId: req.operationId ?? "op",
        status: "succeeded",
        summary: "ok",
        revision: calls.length,
        result: {
          tracks: [{ track_id: "trk-1", name: "Harmony", note_count: 8 }],
          timeline: { bpm: 92, numerator: 4, denominator: 4 },
          state: "stopped",
        },
      };
    },
  };
  return { port, calls };
}

test("A12-1: v2ToolSchemas and v2ToolDescriptions expose complete action parameters for all 10 V2 tools", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  for (const name of V2_MUSIC_TOOL_NAMES) {
    assert.ok(v2ToolDescriptions[name].length > 40, `${name} should have actionable description`);
    assert.ok(!v2ToolDescriptions[name].startsWith("Music capability "), `${name} must not use generic placeholder`);
  }
  const revProps = (v2ToolSchemas.music_revise.properties ?? {}) as Record<string, unknown>;
  for (const key of [
    "notes", "cc", "timing_jitter_beats", "velocity_jitter", "seed", "swing_ratio",
    "semitones", "chords", "pattern", "min_mud_pitch", "lift_semitones",
    "octave_shift", "velocity_scale", "controller", "start_value", "end_value", "step_beats", "shape",
  ]) {
    assert.ok(key in revProps, `music_revise schema missing ${key}`);
  }
  const arrProps = (v2ToolSchemas.music_arrange.properties ?? {}) as Record<string, unknown>;
  for (const key of ["start_bar", "end_bar", "start_beat", "end_beat", "beats_per_chord", "min_pitch", "max_pitch", "bpm", "key", "total_bars", "roles"]) {
    assert.ok(key in arrProps, `music_arrange schema missing ${key}`);
  }
  const sndProps = (v2ToolSchemas.music_sound.properties ?? {}) as Record<string, unknown>;
  for (const key of ["name", "category", "fallback_sound_id", "tags", "presets", "overwrite", "scan_lv2", "auto_register", "duration_seconds"]) {
    assert.ok(key in sndProps, `music_sound schema missing ${key}`);
  }
});

test("A12-2: compactBatchPayload retains V2 keys (tracks, style_id, checkpoint_id, copied_notes, lifted_count, generated_notes, stems)", () => {
  const compacted = compactToolPayload("music_batch", {
    status: "succeeded",
    revision: 5,
    steps: [
      {
        index: 0,
        response: {
          op: "music_arrange",
          action: "setup_from_blueprint",
          style_id: "lofi_jazz",
          bpm: 84,
          tracks: [
            { track_id: "trk-1", role: "drums", name: "Drums", preset_id: "gm.drums_room", huge_notes: [1, 2, 3] },
            { track_id: "trk-2", role: "harmony", name: "Harmony", preset_id: "gm.electric_piano" },
          ],
        },
      },
      {
        index: 1,
        response: {
          op: "music_project",
          checkpoint_id: "ckpt-1",
          copied_notes: 12,
          lifted_count: 3,
          generated_notes: 16,
          stems: [{ track_id: "trk-1", artifact: "stems/01_drums.wav", non_silent: true, raw_blob: "dropme" }],
        },
      },
    ],
  }) as any;

  assert.equal(compacted.step_count, 2);
  assert.equal(compacted.steps[0].style_id, "lofi_jazz");
  assert.equal(compacted.steps[0].bpm, 84);
  assert.equal(compacted.steps[0].tracks.length, 2);
  assert.equal(compacted.steps[0].tracks[0].track_id, "trk-1");
  assert.equal("huge_notes" in compacted.steps[0].tracks[0], false);
  assert.equal(compacted.steps[1].checkpoint_id, "ckpt-1");
  assert.equal(compacted.steps[1].copied_notes, 12);
  assert.equal(compacted.steps[1].lifted_count, 3);
  assert.equal(compacted.steps[1].generated_notes, 16);
  assert.equal(compacted.steps[1].stems[0].artifact, "stems/01_drums.wav");
  assert.equal("raw_blob" in compacted.steps[1].stems[0], false);
});

test("A12-3: MusicInvariantsMemory persists to disk and reloads cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a12-mem-"));
  try {
    const file = join(dir, "music_invariants.json");
    const mem = new MusicInvariantsMemory();
    mem.updateTimeline({ key: "F", mode: "major", bpm: 84, numerator: 4, denominator: 4, total_bars: 32 });
    mem.setActiveStyle("lofi_jazz");
    mem.registerTrackRole("trk-h", "harmony");
    mem.recordCheckpoint("ckpt-v1");
    mem.lockScope({ target: "harmony", start_bar: 0, end_bar: 8, reason: "keep_intro" });
    mem.addFeedback("artifacts/v1.wav", "piano too loud");

    const saved = await mem.saveToFile(file);
    const reloaded = await MusicInvariantsMemory.loadFromFile(file);
    const snap = reloaded.snapshot();

    assert.equal(snap.hash, saved.hash);
    assert.equal(snap.active_style_id, "lofi_jazz");
    assert.equal(snap.bpm, 84);
    assert.equal(snap.locked_scopes.length, 1);
    assert.equal(snap.recent_feedback.length, 1);
    assert.equal(reloaded.isRangeLocked("trk-h", 2, 6), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("A12-4: v2 slash commands (/audition, /summary, /feedback, /model), /lock hard block, and readonly retry backoff", async () => {
  const root = await mkdtemp(join(tmpdir(), "a12-tui-"));
  const eventLog = await TaskEventLog.open({ directory: join(root, "events"), taskId: "a12-task", sessionId: "s1", branchId: "b1" });
  const runtime = await RuntimeEngine.create("a12-task", "s1", "b1", eventLog);
  const musicMemory = new MusicInvariantsMemory();
  musicMemory.updateTimeline({ key: "C", mode: "major", bpm: 100, numerator: 4, denominator: 4, total_bars: 16 });
  musicMemory.registerTrackRole("trk-1", "harmony");
  musicMemory.lockScope({ target: "harmony", start_bar: 0, end_bar: 4, reason: "user_locked_intro" });

  let transientAttempts = 0;
  let revision = 2;
  let writeTimeout = false;
  const { port, calls } = makeStubPort(async (req) => {
    if (req.operation === "analyze" && (req.input as Record<string, unknown>)?.mode === "stem_audit") {
      throw new Error("MCP request deadline exceeded");
    }
    if (writeTimeout && req.operation === "project") {
      writeTimeout = false;
      throw new Error("MCP request deadline exceeded");
    }
    if (req.operation === "inspect_view" && transientAttempts === 0) {
      transientAttempts += 1;
      throw new Error("503 temporarily unavailable");
    }
    if (req.operation === "audition_render" && (req.input as any)?.action === "export_all_stems") {
      revision = 3;
      return {
        operation_id: req.operation_id ?? "op",
        operationId: req.operationId ?? "op",
        status: "succeeded",
        summary: "stems ok",
        revision,
        result: {
          stem_count: 2,
          stems: [
            { track_id: "trk-1", artifact: "stems/01_harmony.wav", sha256: "abc123", non_silent: true },
            { track_id: "trk-2", artifact: "stems/02_bass.wav", sha256: "def456", non_silent: true },
          ],
        },
      };
    }
    return {
      operation_id: req.operation_id ?? "op",
      operationId: req.operationId ?? "op",
      status: "succeeded",
      summary: "ok",
      revision,
      result: {
        session_id: "project",
        tracks: [{ track_id: "trk-1", name: "Harmony", note_count: 8 }],
        timeline: { bpm: 100, numerator: 4, denominator: 4 },
        state: "stopped",
      },
    };
  });

  const tracer = new ExecutionTracer("a12-task");
  const preferences = new IsolatedPreferenceStore(root);
  const modelRouter = new ModelRouter([
    { role: "planner", providerId: "ww", modelId: "gpt-planner" },
    { role: "reviser", providerId: "ww", modelId: "gpt-reviser" },
  ]);

  let memorySaves = 0;
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: root,
    taskId: "a12-task",
    mode: "mcp",
    backend: "dummy",
    runtime,
    capabilityPort: port,
        musicMemory,
    preferences,
    tracer,
    modelRouter,
    wwProfile: {
      providerId: "ww", modelId: "gpt-planner", baseUrl: "http://127.0.0.1:1",
      apiKey: "fixture-only", api: "openai-completions",
    },
    onMemoryChanged: () => {
      memorySaves += 1;
    },
  });

  try {
    assert.ok(handle.registeredCommands.includes("model"));
    assert.equal(handle.activeTools.length, 11);

    // Inspect registered extension commands and tools from Pi runtimeHost
    const extRunner = (handle.runtimeHost.session as any)._extensionRunner;
    const notifications: string[] = [];
    const uiCtx = { ui: { notify: (msg: string) => notifications.push(msg), setStatus: () => {} } };

    // 1) /audition in v2 mode must call audition_render (NOT legacy audition)
    const auditionCmd = extRunner.getCommand("audition");
    await auditionCmd.handler("status", uiCtx);
    assert.equal(calls.at(-1)?.operation, "audition_render");
    assert.equal((calls.at(-1)?.input as any)?.action, "audition");
    assert.equal((calls.at(-1)?.input as any)?.transport_action, "status");

    // 2) /summary in v2 mode must call inspect_view (NOT legacy session_summary)
    // First attempt fails transiently; next /summary call succeeds
    transientAttempts = 1; // bypass transient for direct slash call
    const summaryCmd = extRunner.getCommand("summary");
    await summaryCmd.handler("", uiCtx);
    assert.equal(calls.at(-1)?.operation, "inspect_view");
    assert.equal((calls.at(-1)?.input as any)?.view, "summary");

    // 3) /feedback must populate musicMemory.recent_feedback
    const fbCmd = extRunner.getCommand("feedback");
    await fbCmd.handler("artifacts/v2.wav bass feels muddy", uiCtx);
    assert.equal(musicMemory.snapshot().recent_feedback.length, 1);
    assert.equal(musicMemory.snapshot().recent_feedback[0]?.artifact_id, "artifacts/v2.wav");
    assert.ok(memorySaves >= 1);

    // 4) /model switches the registered Pi model and its route
    const modelCmd = extRunner.getCommand("model");
    await modelCmd.handler("use reviser", uiCtx);
    assert.equal(modelRouter.getActive().role, "reviser");
    assert.equal(modelRouter.getActive().modelId, "gpt-reviser");
    assert.equal(handle.runtimeHost.session.model.id, "gpt-reviser");

    // 5) Hard lock block on music_revise AND music_batch BEFORE reaching capabilityPort
    const callsBeforeLockTest = calls.length;
    const reviseTool = extRunner.getToolDefinition("music_revise");
    const lockedRes = await reviseTool.execute(
      "call-locked-1",
      { action: "humanize", track_id: "trk-1", start_bar: 1, end_bar: 3 },
      undefined,
      undefined,
      uiCtx,
    );
    assert.equal(lockedRes.isError, true);
    assert.equal(lockedRes.details.error_code, "locked_scope_violation");
    assert.equal(calls.length, callsBeforeLockTest, "locked call must NEVER invoke capabilityPort");

    // Batch containing a locked step must also be blocked in full
    const batchTool = extRunner.getToolDefinition("music_batch");
    const lockedBatchRes = await batchTool.execute(
      "call-locked-batch",
      {
        steps: [
          { op: "music_revise", action: "transpose", track_id: "trk-1", start_beat: 4, end_beat: 12, semitones: 2 },
        ],
      },
      undefined,
      undefined,
      uiCtx,
    );
    assert.equal(lockedBatchRes.isError, true);
    assert.equal(lockedBatchRes.details.error_code, "locked_scope_violation");
    assert.equal(calls.length, callsBeforeLockTest, "locked batch must NEVER invoke capabilityPort");
    await extRunner.getCommand("checkpoint").handler("restore ck-1", uiCtx);
    await extRunner.getCommand("ab").handler("ck-1 trk-1 1 3", uiCtx);
    assert.equal(calls.length, callsBeforeLockTest, "slash commands must share the write guard");
    assert.ok(notifications.filter((msg) => msg.includes("locked_scope_violation")).length >= 2);

    // Non-overlapping range (bars 4-8) MUST succeed
    const allowedRes = await reviseTool.execute(
      "call-allowed-1",
      { action: "humanize", track_id: "trk-1", start_bar: 4, end_bar: 8 },
      undefined,
      undefined,
      uiCtx,
    );
    assert.equal(allowedRes.isError, false);
    assert.deepEqual(calls.slice(callsBeforeLockTest).map(call => call.operation), ["inspect_view", "revise"]);
    assert.deepEqual(calls.at(-1)?.locked_tracks, ["trk-1"]);

    // 6) Readonly tool retry via withExponentialBackoff + tracer retry count
    transientAttempts = 0;
    const inspectTool = extRunner.getToolDefinition("music_inspect");
    const retriedRes = await inspectTool.execute("call-retry-1", { view: "summary" }, undefined, undefined, uiCtx);
    assert.equal(retriedRes.isError, false);
    assert.ok(tracer.summarize().total_retries >= 1, "tracer must record exponential backoff retry");

    // 7) export_all_stems emits artifact_ready for every stem
    const renderTool = extRunner.getToolDefinition("music_audition_render");
    await renderTool.execute("call-stems-1", { action: "export_all_stems" }, undefined, undefined, uiCtx);
    const artifactEvents = runtime.eventLog.filter((e) => e.event_type === "artifact_ready");
    assert.ok(artifactEvents.length >= 2, "export_all_stems must emit artifact_ready for each stem");

    musicMemory.setSections([{ name: "Intro", start_bar: 0, end_bar: 4, status: "drafted" }]);
    await extRunner.getCommand("lock").handler("section Intro", uiCtx);
    assert.equal(musicMemory.snapshot().sections[0]?.status, "locked");
    await extRunner.getCommand("lock").handler("clear", uiCtx);
    assert.equal(musicMemory.snapshot().sections[0]?.status, "drafted");
    writeTimeout = true;
    await extRunner.getCommand("ab").handler("ck-1 trk-1 1 3", uiCtx);
    assert.equal(musicMemory.snapshot().recovery_required, true);
    const callsBeforeRecovery = calls.length;
    await extRunner.getCommand("checkpoint").handler("restore ck-1", uiCtx);
    assert.equal(calls.length, callsBeforeRecovery);
    await summaryCmd.handler("", uiCtx);
    assert.equal(musicMemory.snapshot().disk_reopen_required, true);
    assert.equal(musicMemory.snapshot().recovery_required, true);
    musicMemory.reconcileDiskSession("reopened", revision);
    await extRunner.getCommand("checkpoint").handler("restore ck-1", uiCtx);
    assert.equal(calls.length, callsBeforeRecovery + 2);

    const analyzeTool = extRunner.getToolDefinition("music_analyze");
    const callsBeforeAudit = calls.length;
    const audit = await analyzeTool.execute("audit-timeout", { mode: "stem_audit" }, undefined, undefined, uiCtx);
    assert.equal(audit.details.error_code, "timeout");
    assert.equal(calls.length, callsBeforeAudit + 1);
    assert.equal(musicMemory.snapshot().recovery_required, true);
  } finally {
    await handle.close();
    await runtime.flush();
    await eventLog.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("A12-5: createRealPiSession supports toolProfile='v2' (10 tools) with musicMemory hard lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "a12-realpi-v2-"));
  const eventLog = await TaskEventLog.open({ directory: join(root, "events"), taskId: "a12-v2", sessionId: "s1", branchId: "b1" });
  const runtime = await RuntimeEngine.create("a12-v2", "s1", "b1", eventLog);
  const { port } = makeStubPort();
  const mem = new MusicInvariantsMemory();
  mem.lockScope({ target: "all", start_bar: 0, end_bar: 4, reason: "intro_locked" });

  assert.ok(checkLockedScopeViolation(mem, "music_revise", { action: "demud", track_id: "trk-1", start_bar: 0, end_bar: 4 })?.blocked);
  assert.equal(checkLockedScopeViolation(mem, "music_revise", { action: "demud", track_id: "trk-1", start_bar: 4, end_bar: 8 }), undefined);

  const tracer = new ExecutionTracer("a12-v2");
  const session = await createRealPiSession(root, runtime, {
    capabilityPort: port,
    fauxScenario: "probe",
        musicMemory: mem,
    tracer,
  });
  try {
    assert.equal(session.probe.activeTools.length, 11);
    assert.deepEqual([...session.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
  } finally {
    await session.close();
    await eventLog.close();
    await rm(root, { recursive: true, force: true });
  }
});
