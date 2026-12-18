import assert from "node:assert/strict";
import test from "node:test";
import { audioRpcDeadlineMs, McpCapabilityPort, MCP_V2_TOOL_NAMES, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { createMusicToolExecutor, isReadOnlyMusicTool, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";
import { amtProcessEnvironment } from "../scripts/tui-workbench.ts";

test("V3.7 keeps the 10-tool V2 surface and exposes provider query, assist and MIDI digest fields", () => {
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  const analyze = v2ToolSchemas.music_analyze.properties as Record<string, any>;
  const style = v2ToolSchemas.music_style.properties as Record<string, any>;
  assert.deepEqual(analyze.provider.enum, ["auto", "deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"]);
  assert.ok(analyze.list_providers_only);
  assert.deepEqual(style.transcription_assist.enum, ["none", "auto", "basic_pitch_onnx", "demucs_basic_pitch"]);
  assert.ok(style.expected_midi_sha256);
});

test("V3.7 provider discovery never receives or persists a project session or revision", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("project-session", 18);
  memory.setRecoveryRequired(true);
  const before = memory.snapshot();
  const sent: Array<Record<string, unknown>> = [];
  class Client extends StdioMcpClient {
    override async invokeMcpTool(tool: string, args: Record<string, unknown>) {
      sent.push(args);
      if (tool === "music_project") return { session_id: "active", revision: 18 };
      return { report_kind: "audio_transcription_providers", providers: [] };
    }
  }
  const port = new McpCapabilityPort(new Client({ command: "unused" }));
  await port.invoke({ operation: "project", input: { action: "open" } });
  sent.length = 0;
  const execute = createMusicToolExecutor(memory);
  const input = { mode: "audio_transcribe", list_providers_only: true };
  const result = await execute("music_analyze", input,
    { operation: "analyze", expected_revision: 99, input }, (request) => port.invoke(request));
  assert.equal(result.status, "succeeded");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.session_id, undefined);
  assert.equal(sent[0]?.expected_revision, undefined);
  assert.deepEqual(memory.snapshot(), before);
  const rejected = await port.invoke({ operation: "batch", input: { steps: [
    { op: "music_analyze", mode: "audio_transcribe", list_providers_only: true },
  ] } });
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.error_code, "audio_transcription_providers_not_supported_in_batch");
});

test("V3.7 learn_arranger save uncertainty is isolated from project recovery and inv_hash", async () => {
  const snapshots = [
    [{ schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
      song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
      motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [] }, "3505439e6a9f5b85"],
    [{ schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
      song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
      motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [], anchor_section_id: "anchor", session_id: "session-a", revision: 7,
      active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] } }, "ff5876b7fb803e6f"],
  ] as const;
  for (const [snapshot, hash] of snapshots) {
    const memory = MusicInvariantsMemory.fromSnapshot(snapshot);
    memory.setRecoveryRequired(true);
    const before = memory.snapshot();
    const beforeAnchor = memory.toCompactAnchor();
    let recoveryNotifications = 0;
    const execute = createMusicToolExecutor(memory, undefined, () => recoveryNotifications++);
    for (const input of [{ action: "learn_arranger", reference_path: "transcriptions/take.mid", save_as: "learned" },
      { action: "learn_arranger", from_current_session: true, save: true }]) {
      for (const outcome of ["throw", "uncertain", "succeeded"] as const) {
        const result = await execute("music_style", input, { operation: "style", input }, async () => {
          if (outcome === "throw") throw new Error("deadline exceeded");
          return { operation_id: "learn", operationId: "learn", status: outcome, summary: "library", revision: 999,
            result: { session_id: "foreign", revision: 999, tracks: [{ track_id: "foreign" }],
              ...(outcome === "uncertain" ? { error_code: "timeout", recovery_condition: "RECOVERY_REQUIRED" } : {}) } };
        });
        assert.equal(result.status, outcome === "throw" ? "uncertain" : outcome);
        if (outcome === "throw") assert.equal(result.error_code, "learn_arranger_result_pending_check");
        assert.equal(recoveryNotifications, 0);
        assert.deepEqual(memory.snapshot(), before);
      }
    }
    assert.equal(memory.snapshot().hash, before.hash);
    assert.equal(memory.toCompactAnchor(), beforeAnchor);
    assert.ok(hash);
  }
  assert.equal(isReadOnlyMusicTool("music_style", { action: "learn_arranger", save_as: "saved" }), false);
});

test("V3.7 AMT RPC budgets cover providers, assist, caller deadlines and service timeout grace", () => {
  assert.ok(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", provider: "basic_pitch_onnx" }) >= 70_000);
  assert.ok(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", provider: "demucs_basic_pitch" }) >= 215_000);
  assert.ok(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", provider: "auto" }) >= 215_000);
  assert.equal(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", list_providers_only: true }), 30_000);
  assert.ok(audioRpcDeadlineMs("music_style", { action: "learn_audio", transcription_assist: "demucs_basic_pitch" }) >= 215_000);
  assert.equal(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", provider: "demucs_basic_pitch" }, 30_000, 5_000, "300000"), 335_000);
  assert.equal(audioRpcDeadlineMs("music_analyze", { mode: "audio_transcribe", provider: "basic_pitch_onnx" }, 30_000, 90_000), 335_000);
  assert.equal(audioRpcDeadlineMs("music_style", { action: "learn_audio", transcription_assist: "none" }), 30_000);
});

test("V3.7 stdio uses the provider RPC budgets and keeps early cancellation available", async (t) => {
  const service = `const { createInterface } = require('node:readline');
    const tools = ${JSON.stringify(MCP_V2_TOOL_NAMES.map((name) => ({ name })))};
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id === undefined || params?.arguments?.wait) return;
      const result = method === 'initialize' ? {} : method === 'tools/list' ? { tools } : { structuredContent: {} };
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
    });`;
  const client = new StdioMcpClient({ command: process.execPath,
    args: ["--input-type=commonjs", "-e", service], toolProfile: "v2", defaultDeadlineMs: 120_000,
    env: { HME_AMT_TIMEOUT_MS: "300000" } });
  try {
    await client.connect();
    const actualTimeouts: number[] = [];
    const original = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback: (...args: any[]) => void, ms: number, ...args: any[]) => {
      actualTimeouts.push(ms);
      return original(callback, ms, ...args);
    });
    for (const [tool, input] of [["music_analyze", { mode: "audio_transcribe", provider: "basic_pitch_onnx" }],
      ["music_analyze", { mode: "audio_transcribe", provider: "demucs_basic_pitch" }],
      ["music_style", { action: "learn_audio", transcription_assist: "auto" }]] as const) {
      await client.invokeMcpTool(tool, input, undefined, 120_000);
      assert.equal(actualTimeouts.at(-1), 335_000);
    }
    const controller = new AbortController();
    const call = client.invokeMcpTool("music_analyze", { mode: "audio_transcribe", provider: "auto", wait: true }, controller.signal);
    controller.abort();
    await assert.rejects(call, { name: "AbortError" });
  } finally { await client.close(); }
});

test("V3.7 compactors retain provider and transcription evidence under 10 KiB UTF-8", () => {
  const providerReport = compactToolPayload("music_analyze", { report_kind: "audio_transcription_providers", schema_version: 1,
    providers: ["deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"].map((id, i) => ({ id, tier: `tier${i}`,
      priority: 100 + i * 100, available: i === 0, device: i ? "cpu" : "unknown", reason: "音频引擎状态。".repeat(1000),
      install_hint: "/home/example/models/amt " + "挂载说明。".repeat(1000), ignored: "drop" })) });
  const transcription = compactToolPayload("music_analyze", { report_kind: "audio_transcription", schema_version: 1,
    transcription_tier: "ai_polyphonic_solo", provider: "basic_pitch_onnx", upgraded_from_draft: true,
    fallback_reason: "社区模型转录说明。".repeat(1000), provider_details: [{ id: "basic_pitch_onnx", tier: "ai_polyphonic_solo",
      priority: 200, available: true, device: "cpu", reason: "运行状态。".repeat(1000), install_hint: "/home/example/model " + "说明。".repeat(1000) }],
    tracks: [{ name: "lead", note_count: 14 }] });
  for (const result of [providerReport, transcription]) assert.ok(Buffer.byteLength(JSON.stringify(result), "utf8") <= 10 * 1024);
  const providers = providerReport.providers as any[];
  assert.deepEqual(providers.map(({ id, tier, priority, available, device }) => ({ id, tier, priority, available, device })), [
    { id: "deterministic_draft", tier: "tier0", priority: 100, available: true, device: "unknown" },
    { id: "basic_pitch_onnx", tier: "tier1", priority: 200, available: false, device: "cpu" },
    { id: "demucs_basic_pitch", tier: "tier2", priority: 300, available: false, device: "cpu" },
  ]);
  assert.match(JSON.stringify(providerReport), /挂载说明/u);
  assert.doesNotMatch(JSON.stringify(providerReport), /\/home\/example/u);
  assert.equal(transcription.upgraded_from_draft, true);
  assert.ok(transcription.provider_details);
  assert.ok(transcription.fallback_reason);
});

test("V3.7 AMT process environment forwards only configured launch values", () => {
  assert.deepEqual(amtProcessEnvironment({ HME_AMT_PYTHON: "/private/venv/bin/python", HME_AMT_MODEL_DIR: "/private/models",
    HME_AMT_TIMEOUT_MS: "250000", HOME: "/home/example", API_KEY: "secret" }), {
    HME_AMT_PYTHON: "/private/venv/bin/python", HME_AMT_MODEL_DIR: "/private/models", HME_AMT_TIMEOUT_MS: "250000",
  });
});
