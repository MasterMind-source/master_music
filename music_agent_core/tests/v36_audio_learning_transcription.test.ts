import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { audioRpcDeadlineMs, McpCapabilityPort, MCP_V2_TOOL_NAMES, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { createPiMusicInteractiveSession } from "../packages/pi-core/src/music-tui-runtime.ts";
import { createMusicToolExecutor, isReadOnlyMusicTool, syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";
import { WorkbenchCommands, WORKBENCH_COMMANDS } from "../packages/pi-core/src/workbench-commands.ts";
import { AudioReadingStore } from "../packages/runtime-core/src/audio-reading-store.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";

const root = resolve(import.meta.dirname, "..");
const sha256 = "abcd" + "a".repeat(60);
const reference_path = "ref://audio_0/golden.wav";
const reference = { kind: "reference", reference_path } as const;
const operations = [
  { tool: "music_analyze", operation: "analyze", input: { mode: "audio_read" }, kind: "audio_reading" },
  { tool: "music_analyze", operation: "analyze", input: { mode: "audio_transcribe" }, kind: "audio_transcription" },
  { tool: "music_style", operation: "style", input: { action: "learn_audio" }, kind: "audio_style_learning" },
  { tool: "music_style", operation: "style", input: { action: "learn_form_audio" }, kind: "audio_form_learning" },
] as const;
const response = (result: unknown, status: CapabilityResponse["status"] = "succeeded"): CapabilityResponse =>
  ({ operation_id: "test", operationId: "test", status, summary: "test", result });
function reading(hash = sha256) {
  return { report_kind: "audio_reading", sha256: hash, audio_id: hash.slice(0, 16), reading_key: hash + ":0:16:::v3.5.0",
    source_ref: "audio_0:golden.wav", analyzed_range_seconds: { start: 0, end: 16 }, musical: {} };
}
async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "v36-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "workspace");
  const audio = join(dir, "audio");
  await Promise.all([mkdir(workspace), mkdir(audio)]);
  await writeFile(join(audio, "golden.wav"), "audio");
  const store = new AudioReadingStore(dir, "v36");
  return { dir, workspace, audio, store };
}

test("V3.6 keeps the ten-tool contract and extends paired meter, learning and transcription schemas", () => {
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  const style = v2ToolSchemas.music_style.properties as Record<string, any>;
  const analyze = v2ToolSchemas.music_analyze.properties as Record<string, any>;
  assert.ok(style.action.enum.includes("learn_audio") && style.action.enum.includes("learn_form_audio"));
  assert.ok(style.source.enum.includes("learned_audio"));
  assert.ok(analyze.mode.enum.includes("audio_transcribe"));
  for (const key of ["expected_sha256", "bpm_hint", "meter_hint", "start_seconds", "end_seconds"]) assert.ok(style[key] && analyze[key]);
  for (const key of ["overrides"]) assert.ok(style[key]);
  for (const key of ["provider", "output_artifact", "overwrite"]) assert.ok(analyze[key]);
  assert.deepEqual(style.meter_hint, analyze.meter_hint);
  for (const n of [3, 4, 6]) for (const d of [4, 8]) {
    const allowed = style.meter_hint.oneOf.some((branch: any) =>
      (branch.properties.numerator.enum?.includes(n) ?? branch.properties.numerator.const === n) && branch.properties.denominator.const === d);
    assert.equal(allowed, ["3/4", "4/4", "6/8"].includes(n + "/" + d));
  }
  for (const { tool, input } of operations) {
    assert.equal(isReadOnlyMusicTool(tool, input), true);
    for (const sideEffect of [{ save_as: "profile" }, { save: true }, { output_artifact: "draft.mid" }]) {
      assert.equal(isReadOnlyMusicTool(tool, { ...input, ...sideEffect }), false);
    }
  }
});

test("V3.6 all audio outcomes preserve runtime snapshot, revision, evidence, recovery and workbench tracks", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 7);
  memory.recordEvidence("audit", 7);
  memory.recordEvidence("export", 7);
  let changes = 0;
  const execute = createMusicToolExecutor(memory, () => { changes++; }, () => { changes++; });
  const commands = new WorkbenchCommands({ taskId: "isolation", engineKind: "lite", memory,
    resumedSummary: { revision: 7, tracks: [{ track_id: "project-track", name: "Lead" }] },
    invoke: async () => { throw new Error("unexpected call"); } });
  for (const recovery of [false, true]) {
    memory.setRecoveryRequired(recovery);
    const before = memory.snapshot();
    const status = commands.status;
    for (const { tool, operation, input, kind } of operations) for (const sideEffect of [{}, { save_as: "saved" }, { output_artifact: "draft.mid" }]) {
      const args = { ...input, ...sideEffect, reference_path, expected_revision: 0 };
      const call = (invoke: () => Promise<CapabilityResponse>) => execute(tool, args, { operation, input: args, expected_revision: 0 }, invoke);
      for (const outcome of ["succeeded", "uncertain", "failed"] as const) {
        const body = { report_kind: kind, session_id: "foreign", revision: 999, recovery_condition: "RECOVERY_REQUIRED",
          tracks: [{ name: "Transcribed", note_count: 100 }], ...(outcome === "succeeded" ? {} : { error_code: outcome === "uncertain" ? "timeout" : "audio_transcription_cancelled" }) };
        const result = await call(async () => ({ ...response(body, outcome), revision: 999 }));
        await commands.observe(tool, args, result);
        assert.equal(syncMusicMemoryFromResult(memory, body, tool, args, 999), false);
        assert.deepEqual(memory.snapshot(), before);
        assert.deepEqual(commands.status, status);
      }
      for (const error of [new Error("deadline exceeded"), new Error("uncertain"), new DOMException("Cancelled", "AbortError")]) {
        await assert.rejects(call(async () => { throw error; }), (actual) => actual === error);
        assert.deepEqual(memory.snapshot(), before);
      }
    }
  }
  assert.equal(changes, 0);
});

test("V3.6 audio operations leave all four fixed legacy inv_hash generations unchanged", async () => {
  const older = { schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [] };
  const sections = [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 }, { id: "later", name: "Later", start_bar: 4, end_bar: 8 }];
  const v25 = { ...older, anchor_section_id: "anchor", session_id: "session-a", revision: 7,
    sections: [{ ...sections[0], status: "verified", accompaniment_done: true, lead_done: true }, { ...sections[1], status: "pending" }],
    active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] } };
  const v30p1 = { ...older, anchor_section_id: "anchor", active_form_id: "form", session_id: "session-a", revision: 7,
    song_stage: "idle", sections: [{ ...sections[0], accompaniment_done: true, lead_done: true }, sections[1]],
    calibration_evidence: { session_id: "session-a", revision: 7, policy_id: "default_balanced", binding_fingerprint: "test-bindings" },
    anchor_gate: { session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4, policy_id: "default_balanced", passed: true, blocking_flags: [] } };
  const v30p2 = { arrangement_spec: { policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
    groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
    section_budgets: [{ section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
      { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] }] } };
  for (const [snapshot, hash] of [[older, "3505439e6a9f5b85"], [v25, "ff5876b7fb803e6f"], [v30p1, "990e256c1b1dc005"], [v30p2, "a020d70c9271d9d4"]] as const) {
    const memory = MusicInvariantsMemory.fromSnapshot(snapshot);
    assert.equal(memory.snapshot().hash, hash);
    const before = memory.snapshot();
    for (const { tool, input, operation } of [...operations,
      { tool: "music_analyze", operation: "analyze" as const, input: { mode: "audio_transcribe", list_providers_only: true } },
      { tool: "music_style", operation: "style" as const, input: { action: "learn_arranger", save_as: "learned", save: true } }]) {
      await createMusicToolExecutor(memory)(tool, input, { operation, input }, async () => response({ session_id: "foreign", revision: 999 }));
      assert.deepEqual(memory.snapshot(), before);
      assert.match(memory.toCompactAnchor(), new RegExp("inv_hash=" + hash + "$", "u"));
    }
  }
});

test("V3.6 rejects nested audio batches before executor, capability port or raw stdio dispatch", async () => {
  let dispatches = 0;
  class Client extends StdioMcpClient {
    override async invokeMcpTool() { dispatches++; return {}; }
  }
  const port = new McpCapabilityPort(new Client({ command: "must-not-launch" }));
  const rawClient = new StdioMcpClient({ command: "must-not-launch" });
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  for (const { tool, input } of operations) for (const envelope of ["arguments", "args", "params", "input"]) {
    const args = { steps: [{ op: "music_project", action: "create" },
      { tool: "music_batch", [envelope]: { steps: [{ tool_name: tool, mode: undefined, action: undefined, [envelope]: input }] } }] };
    const expected = ("mode" in input ? input.mode : input.action) + "_not_supported_in_batch";
    assert.equal((await execute("music_batch", args, { operation: "batch", input: args }, async () => { dispatches++; return response({}); })).error_code, expected);
    assert.equal((await port.invoke({ operation: "batch", input: args })).error_code, expected);
    assert.equal((await rawClient.invokeMcpTool("music_batch", args)).error_code, expected);
  }
  assert.equal(dispatches, 0);
});

test("V3.6 MCP cache never injects external sessions or supplements audio revisions on any outcome", async () => {
  const sent: Record<string, unknown>[] = [];
  let status = "succeeded";
  class Client extends StdioMcpClient {
    override async invokeMcpTool(tool: string, args: Record<string, unknown>) {
      sent.push(args);
      if (tool === "music_project") return { session_id: "active", revision: 7 };
      if (tool === "music_inspect" || args.mode === "audio") return {};
      return { status, session_id: "foreign", ...(args.artifact ? { revision: 999 } : {}), error_code: status === "succeeded" ? undefined : "timeout" };
    }
  }
  const port = new McpCapabilityPort(new Client({ command: process.execPath }));
  await port.invoke({ operation: "project", input: { action: "open" } });
  for (const op of operations) for (status of ["succeeded", "failed", "uncertain"]) {
    const external = await port.invoke({ operation: op.operation, input: { ...op.input, reference_path } });
    assert.equal(sent.at(-1)?.session_id, undefined);
    assert.equal(external.revision, undefined);
    assert.equal((external.result as any).revision, undefined);
    assert.equal((await port.invoke({ operation: op.operation, input: { ...op.input, artifact: "artifacts/mix.wav" } })).revision, undefined);
    assert.equal(sent.at(-1)?.session_id, "active");
    assert.equal((await port.invoke({ operation: "analyze", input: { mode: "audio" } })).revision, 7);
    assert.equal(sent.at(-1)?.session_id, "active");
  }
});

test("V3.6 transcription and learning compactors preserve metadata and enforce 10 KiB UTF-8 including multibyte overflow", () => {
  const common = { schema_version: 1, audio_id: "abcd", source_ref: "audio_0:中文.wav", bpm: 118, meter: { numerator: 4, denominator: 4 },
    artifact: "transcriptions/draft.mid", workspace_artifact: "transcriptions/draft.mid", limitations: ["草稿层级"], warnings: ["需校准"], human_audition_required: true };
  const cases = [
    { tool: "music_analyze", value: { ...common, report_kind: "audio_transcription", transcription_tier: "draft_chord_and_melody", provider: "deterministic_draft",
      tracks: [{ name: "Melody", role: "lead", channel: 2, note_count: 9, pitch_range: [48, 81], confidence: 0.7 }] } },
    ...["audio_style_learning", "audio_form_learning"].map((report_kind) => ({ tool: "music_style", value: { ...common, report_kind, confidence: 0.8, saved: true,
      style_id: "style", form_id: "form", profile: { style_id: "style", form_id: "form", source: "learned_audio", default_bpm: 118, sections: [{ id: "sec_1", bars_ratio: 1 }] } } })),
  ];
  for (const { tool, value } of cases) {
    const compact = compactToolPayload(tool, { ...value, session_id: "foreign", revision: 999, raw: "drop" });
    assert.deepEqual(compact, value);
    const huge = { ...value, warnings: Array.from({ length: 150 }, () => "警告😀".repeat(150)), limitations: ["草稿😀".repeat(7000)] };
    const before = JSON.stringify(huge);
    const clipped = compactToolPayload(tool, huge);
    assert.ok(Buffer.byteLength(JSON.stringify(clipped)) <= 10 * 1024);
    for (const key of Object.keys(value).filter((key) => !["warnings", "limitations"].includes(key))) assert.deepEqual(clipped[key], (value as any)[key]);
    assert.ok((clipped.warnings as string[]).length && (clipped.limitations as string[]).length);
    assert.equal(clipped.context_truncated, true);
    assert.equal(JSON.stringify(huge), before);
    assert.ok(Buffer.byteLength(JSON.stringify(compactToolPayload(tool, { ...huge, source_ref: "极".repeat(10000) }))) <= 10 * 1024);
  }
});

test("V3.6 source locator, full hash, range and hints persist privately, ambiguous short IDs and legacy reuse fail clearly", async (t) => {
  const { dir, store } = await fixture(t);
  const hints = { bpm_hint: 118, meter_hint: { numerator: 3, denominator: 4 } };
  await store.saveReport(reading(), compactToolPayload("music_analyze", reading()), { source_locator: reference, hints });
  const restarted = new AudioReadingStore(dir, "v36");
  const entry = await restarted.requireSource("last");
  assert.deepEqual(entry.source_locator, reference);
  assert.equal(entry.sha256, sha256);
  assert.deepEqual(entry.analyzed_range_seconds, { start: 0, end: 16 });
  assert.deepEqual(entry.hints, hints);
  assert.equal((await stat(store.filePath)).mode & 0o777, 0o600);
  const other = reading(sha256.slice(0, 16) + "b".repeat(48));
  const artifact = { kind: "artifact", project_ref: "projects/demo", artifact: "artifacts/mix.wav" } as const;
  await store.saveReport(other, compactToolPayload("music_analyze", other), { source_locator: artifact });
  assert.deepEqual((await restarted.requireSource(other.reading_key)).source_locator, artifact);
  for (const short of ["a", "abcd", sha256.slice(0, 16)]) {
    await assert.rejects(restarted.find(short), /歧义/u);
    await assert.rejects(restarted.saveOverrides(short, { bpm: 120 }), /歧义/u);
  }
  assert.equal((await restarted.find(sha256))?.reading_key, reading().reading_key);
  const legacy = reading("e".repeat(64));
  await store.saveReport(legacy, compactToolPayload("music_analyze", legacy));
  const json = JSON.parse(await readFile(store.filePath, "utf8"));
  json.schema_version = 1;
  await writeFile(store.filePath, JSON.stringify(json));
  await assert.rejects(restarted.requireSource("last"), /source_locator.*重新 \/read.*直接传路径/u);
  await assert.rejects(async () => store.saveReport(reading(), reading(), { source_locator: { kind: "reference", reference_path: "/tmp/private.wav" } }), /定位无效/u);
  await store.saveOverrides("last", { notes: "/tmp/private.wav sk-fake_secret_abcd1234" });
  assert.ok(!(await readFile(store.filePath, "utf8")).includes("/tmp/private.wav"));
});

test("V3.6 shared commands reuse authorized identity/calibration and report partial learning failures", async (t) => {
  const { workspace, audio, store } = await fixture(t);
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 7);
  const notices: string[] = [];
  const calls: Array<{ tool: string; input: Record<string, any> }> = [];
  let failStyle = false;
  const commands = new WorkbenchCommands({ taskId: "v36", engineKind: "lite", memory, workspace, allowedAudioDirs: [audio], audioReadings: store,
    initialState: { schema_version: 1, task_id: "v36", engine_kind: "lite", updated_at: "", active_project_ref: "projects/demo" },
    resumedSummary: { session_id: "active", revision: 7, tracks: [{ track_id: "project-track" }] },
    invoke: async (tool, _id, input) => {
      calls.push({ tool, input });
      if (input.mode === "audio_read") return response(reading());
      if (input.action === "learn_audio" && failStyle) throw new Error("style_save_failed");
      if (input.mode === "audio_transcribe") return response({ report_kind: "audio_transcription", transcription_tier: "draft_chord_and_melody", provider: "deterministic_draft",
        tracks: [{ name: "Melody", note_count: 5, pitch_range: [60, 84] }], workspace_artifact: input.output_artifact && "transcriptions/" + input.output_artifact, limitations: ["草稿"] });
      return response({ saved: !!input.save_as, confidence: 0.8, profile: { style_id: "style", form_id: "form" }, warnings: [] });
    } });
  const run = (command: keyof typeof WORKBENCH_COMMANDS, args: string) => commands.run(command, args, (message) => notices.push(message));
  await run("read", join(audio, "golden.wav"));
  assert.deepEqual((await store.requireSource("last")).source_locator, reference);
  await store.saveOverrides("last", { bpm: 117, key_string: "D minor", meter: { numerator: 3, denominator: 4 }, notes: "private" });
  const before = commands.status;
  await run("learn-audio", "last style=saved-style form=saved-form");
  for (const { input } of calls.slice(-2)) {
    assert.equal(input.expected_sha256, sha256);
    assert.equal(input.reference_path, reference_path);
    assert.equal(input.bpm_hint, 117);
    assert.deepEqual(input.meter_hint, { numerator: 3, denominator: 4 });
    assert.deepEqual(input.overrides, { bpm: 117, key_string: "D minor", meter: { numerator: 3, denominator: 4 } });
    // The original /read used the whole source, so replay the same unbounded decode.
    assert.equal(input.start_seconds, undefined);
    assert.equal(input.end_seconds, undefined);
  }
  assert.equal(calls.at(-2)?.input.save_as, "saved-style");
  assert.equal(calls.at(-1)?.input.save_as, "saved-form");
  assert.match(notices.slice(-2).join("\n"), /风格已保存[\s\S]*曲式已保存/u);
  failStyle = true;
  await run("learn-audio", sha256.slice(0, 16));
  assert.match(notices.at(-2)!, /风格失败.*style_save_failed/u);
  assert.match(notices.at(-1)!, /曲式预览/u);
  await run("transcribe", "last out=draft.mid");
  assert.equal(calls.at(-1)?.input.output_artifact, "draft.mid");
  assert.equal(calls.at(-1)?.input.overrides, undefined);
  assert.match(notices.at(-1)!, /draft_chord_and_melody[\s\S]*音符 5 · 音域 60–84[\s\S]*transcriptions\/draft.mid[\s\S]*局限 草稿/u);
  await run("transcribe", '"' + join(audio, "golden.wav") + '"');
  assert.equal(calls.at(-1)?.input.expected_sha256, undefined);
  assert.equal(calls.at(-1)?.input.output_artifact, undefined);
  assert.deepEqual(commands.status, before);
  const count = calls.length;
  await run("transcribe", "last out=../escape.mid");
  await run("transcribe", "last style=bad");
  assert.equal(calls.length, count);
  await store.saveReport({ ...reading(), reading_key: sha256 + ":1:2:::v3.5.0" }, reading(), {
    source_locator: { kind: "artifact", project_ref: "projects/other", artifact: "artifacts/mix.wav" } });
  await run("transcribe", "last");
  assert.match(notices.at(-1)!, /来源工程与活动工程不一致/u);
  assert.equal(calls.length, count);
  // Reusing an artifact is permitted only while its original project is active.
  await store.saveReport({ ...reading(), reading_key: sha256 + ":2:3:::v3.5.0" }, reading(), {
    source_locator: { kind: "artifact", project_ref: "projects/demo", artifact: "artifacts/mix.wav" } });
  await store.saveOverrides("last", { bpm: NaN, key_string: "bad key", meter: { numerator: 3, denominator: 8 }, notes: "private" });
  await run("learn-audio", "last");
  for (const { input } of calls.slice(-2)) {
    assert.equal(input.artifact, "artifacts/mix.wav");
    assert.equal(input.expected_sha256, sha256);
    assert.equal(input.overrides, undefined);
    assert.equal(input.bpm_hint, undefined);
    assert.equal(input.meter_hint, undefined);
  }
  const afterArtifact = calls.length;
  await rm(join(audio, "golden.wav"));
  await run("transcribe", sha256 + ":0:16:::v3.5.0");
  assert.match(notices.at(-1)!, /授权目录/u);
  assert.equal(calls.length, afterArtifact);
});

function goldenWav(): Buffer {
  const rate = 22050;
  const frames = rate * 16;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF"); wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24); wav.writeUInt32LE(rate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write("data", 36); wav.writeUInt32LE(frames * 2, 40);
  const chords = [[130.81, 164.81, 196], [196, 246.94, 392], [220, 261.63, 329.63], [174.61, 220, 349.23]];
  for (let frame = 0; frame < frames; frame++) {
    const seconds = frame / rate;
    const beat = seconds % 0.5;
    const gain = seconds < 8 ? 0.12 : 0.42;
    const tone = chords[Math.floor(seconds / 2) % chords.length].reduce((sum, hz) => sum + Math.sin(2 * Math.PI * hz * seconds), 0);
    const click = beat < 0.035 ? Math.exp(-beat * 70) * (Math.floor(seconds * 2) % 2 ? 0.5 : 0.8) * (seconds < 8 ? 0.3 : 1) : 0;
    wav.writeInt16LE(Math.round(32767 * Math.min(1, gain * tone / 3 + click)), 44 + frame * 2);
  }
  return wav;
}


test("V3.6 Pi mounts both shared commands and isolates all audio model outcomes from project events", async (t) => {
  const { dir, workspace, audio } = await fixture(t);
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 7);
  memory.recordEvidence("audit", 7);
  memory.recordEvidence("export", 7);
  const before = memory.snapshot();
  const runtime = new RuntimeEngine("v36", "session", "main");
  const terminal = { columns: 100, rows: 30, start() {}, stop() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, drainInput: async () => {} };
  let outcome = "succeeded";
  let calls = 0;
  const commandInputs: Array<Record<string, unknown>> = [];
  const handle = await createPiMusicInteractiveSession({ isolationRoot: dir, taskId: "v36", mode: "mcp", backend: "dummy", toolProfile: "v2",
    runtime, musicMemory: memory, terminal, mcpWorkspace: workspace, allowedAudioDirs: [audio],
    capabilityPort: { invoke: async (request, signal) => {
      calls++;
      signal?.throwIfAborted();
      if (outcome === "throw") throw new Error("deadline exceeded");
      const input = request.input as Record<string, unknown>;
      commandInputs.push(input);
      if (input.list_providers_only) return response({ report_kind: "audio_transcription_providers", providers: [
        { id: "basic_pitch_onnx", tier: "ai_polyphonic_solo", available: true, device: "cuda", priority: 200 },
      ] });
      assert.equal(input.reference_path, reference_path);
      if (input.mode === "audio_read") return response(reading());
      const result = input.mode === "audio_transcribe" ? { report_kind: "audio_transcription", transcription_tier: "draft_chord_and_melody",
        provider: "deterministic_draft", tracks: [{ name: "Melody", note_count: 5, pitch_range: [60, 84] }], limitations: ["draft"], warnings: [], human_audition_required: true } :
        { report_kind: input.action === "learn_audio" ? "audio_style_learning" : "audio_form_learning", saved: false, confidence: 0.8, profile: { source: "learned_audio" } };
      return { ...response({ ...result, session_id: "foreign", revision: 999, ...(outcome === "succeeded" ? {} : { error_code: "timeout" }) },
        outcome as CapabilityResponse["status"]), revision: 999 };
    } } });
  try {
    const runner = handle.runtimeHost.session.extensionRunner;
    const notices: string[] = [];
    const ctx = { ui: { notify: (message: string) => notices.push(message) } };
    for (const command of ["read", "learn-audio", "transcribe"]) assert.ok(runner.getCommand(command));
    await runner.getCommand("read").handler(join(audio, "golden.wav"), ctx);
    await runner.getCommand("learn-audio").handler("last", ctx);
    await runner.getCommand("transcribe").handler("last", ctx);
    assert.match(notices.join("\n"), /风格预览[\s\S]*曲式预览[\s\S]*转谱层级/u);
    const piEventsBeforeProviders = [...runtime.eventLog];
    const piMemoryBeforeProviders = memory.snapshot();
    await runner.getCommand("transcribe").handler("providers", ctx);
    assert.match(notices.at(-1)!, /basic_pitch_onnx.*可用[\s\S]*CUDA/u);
    assert.deepEqual(runtime.eventLog, piEventsBeforeProviders);
    assert.deepEqual(memory.snapshot(), piMemoryBeforeProviders);
    assert.deepEqual(commandInputs.at(-1), { mode: "audio_transcribe", list_providers_only: true });
    await runner.getCommand("transcribe").handler("last provider=basic_pitch_onnx", ctx);
    assert.equal(commandInputs.at(-1)?.provider, "basic_pitch_onnx");
    await runner.getCommand("learn-audio").handler("last assist=demucs_basic_pitch", ctx);
    assert.equal(commandInputs.at(-2)?.transcription_assist, "demucs_basic_pitch");
    assert.equal(commandInputs.at(-1)?.transcription_assist, undefined);
    const events = [...runtime.eventLog];
    for (const op of operations.slice(1)) {
      const tool = runner.getToolDefinition(op.tool);
      for (outcome of ["succeeded", "failed", "uncertain", "throw"]) {
        const count = calls;
        const result = await tool.execute("model:" + outcome, { ...op.input, reference_path: join(audio, "golden.wav"),
          ...(op.operation === "style" ? { save_as: "saved" } : { output_artifact: "draft.mid" }) });
        assert.equal(result.isError, outcome !== "succeeded");
        assert.equal(result.details.revision, undefined);
        assert.equal(calls - count, 1);
        assert.deepEqual(memory.snapshot(), before);
        assert.deepEqual(runtime.eventLog, events);
      }
      assert.equal((await tool.execute("cancel", { ...op.input, reference_path }, AbortSignal.abort())).isError, true);
      assert.deepEqual(memory.snapshot(), before);
      assert.deepEqual(runtime.eventLog, events);
    }
  } finally { await handle.close(); }
});

test("V3.6 stdio cancels all four in-flight audio operations on abort and deadline", async (t) => {
  const service = [
    'const { createInterface } = require("node:readline");',
    'const tools = ' + JSON.stringify(MCP_V2_TOOL_NAMES.map((name) => ({ name }))) + ';',
    'let cancelled = 0;',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    ' const { id, method, params } = JSON.parse(line);',
    ' if (method === "notifications/cancelled") { cancelled++; return; }',
    ' if (id === undefined) return;',
    ' if (params?.name === "music_analyze" || params?.name === "music_style") return;',
    ' const result = method === "initialize" ? {} : method === "tools/list" ? { tools } : { structuredContent: { cancelled } };',
    ' process.stdout.write(JSON.stringify({ id, jsonrpc: "2.0", result }) + "\\n");',
    '});',
  ].join("\n");
  const client = new StdioMcpClient({ command: process.execPath, args: ["--input-type=commonjs", "-e", service], toolProfile: "v2" });
  try {
    await client.connect();
    let count = 0;
    for (const { tool, input } of operations) {
      const controller = new AbortController();
      const call = client.invokeMcpTool(tool, input, controller.signal);
      controller.abort();
      await assert.rejects(call, { name: "AbortError" });
      assert.equal((await client.invokeMcpTool("music_inspect")).cancelled, ++count);
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const deadlineCall = client.invokeMcpTool(tool, input, undefined, 10);
      const rejected = assert.rejects(deadlineCall, /deadline exceeded/u);
      t.mock.timers.tick(audioRpcDeadlineMs(tool, input, 30_000, 10, process.env.HME_AMT_TIMEOUT_MS));
      await rejected;
      t.mock.timers.reset();
      assert.equal((await client.invokeMcpTool("music_inspect")).cancelled, ++count);
    }
  } finally { await client.close(); }
});

function assertMidi(bytes: Buffer) {
  assert.equal(bytes.toString("ascii", 0, 4), "MThd");
  assert.equal(bytes.readUInt32BE(4), 6);
  assert.equal(bytes.readUInt16BE(8), 1);
  const tracks = bytes.readUInt16BE(10);
  assert.ok(tracks > 0);
  assert.ok(bytes.readUInt16BE(12) > 0);
  let offset = 14;
  for (let i = 0; i < tracks; i++) {
    assert.equal(bytes.toString("ascii", offset, offset + 4), "MTrk");
    const length = bytes.readUInt32BE(offset + 4);
    offset += length + 8;
    assert.ok(offset <= bytes.length);
    assert.deepEqual(bytes.subarray(offset - 3, offset), Buffer.from([0xff, 0x2f, 0]));
  }
  assert.equal(offset, bytes.length);
}

test("V3.6 real Lite MCP commands learn golden WAV profiles, publish SMF1 and reject changed source identity", { timeout: 45_000 }, async (t) => {
  const { dir, workspace, audio, store } = await fixture(t);
  const wav = goldenWav();
  await writeFile(join(audio, "golden.wav"), wav);
  const binary = process.env.HME_ENGINE_KIND === "lite" && process.env.HME_BINARY ? process.env.HME_BINARY : resolve(root, "../music_engine/target/release/music-engine");
  const port = new McpCapabilityPort(new StdioMcpClient({ command: process.execPath,
    args: ["--import", "tsx", "packages/mcp-server/index.ts"], cwd: resolve(root, "../music_integration"), toolProfile: "v2",
    env: { PATH: "/usr/bin:/bin", HOME: dir, WORKSPACE: workspace, HME_BINARY: binary, HME_ENGINE_KIND: "lite", HME_AUDIO_BACKEND: "dummy", HME_ALLOWED_AUDIO_DIRS: audio } }));
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  const invoke = (tool: string, id: string, input: Record<string, unknown>) => execute(tool, input,
    { operation: (tool === "music_style" ? "style" : "analyze"), operation_id: id, input }, (request) => port.invoke(request));
  const notices: Array<{ message: string; level?: string }> = [];
  try {
    assert.deepEqual(await port.connect(), MCP_V2_TOOL_NAMES);
    const created = await port.invoke({ operation: "project", input: { action: "create", name: "v36" } });
    assert.equal(created.status, "succeeded", JSON.stringify(created.result));
    const summary = await port.invoke({ operation: "inspect_view", input: { view: "summary" } });
    memory.bindSession((summary.result as any).session_id, summary.revision);
    memory.recordEvidence("audit", summary.revision!);
    memory.recordEvidence("export", summary.revision!);
    const before = memory.snapshot();
    const commands = new WorkbenchCommands({ taskId: "v36", engineKind: "lite", memory, workspace, allowedAudioDirs: [audio], audioReadings: store, invoke,
      resumedSummary: summary.result as any });
    const run = (command: keyof typeof WORKBENCH_COMMANDS, args: string) => commands.run(command, args, (message, level) => notices.push({ message, level }));
    await run("transcribe", "providers");
    assert.match(notices.at(-1)!.message, /demucs_basic_pitch.*不可用[\s\S]*挂载指引[\s\S]*basic_pitch_onnx.*不可用[\s\S]*deterministic_draft.*可用/u);
    const listed = await port.invoke({ operation: "analyze", input: { mode: "audio_transcribe", list_providers_only: true } });
    assert.equal((listed.result as any).revision, undefined);
    const providers = (listed.result as any).providers;
    assert.deepEqual(providers.map((item: any) => [item.id, item.available]), [
      ["demucs_basic_pitch", false], ["basic_pitch_onnx", false], ["deterministic_draft", true],
    ]);
    assert.doesNotMatch(JSON.stringify(listed.result), /\/(?:home|tmp|opt|mnt)\//u);
    await run("read", join(audio, "golden.wav"));
    const entry = await store.requireSource("last");
    assert.equal(entry.sha256, createHash("sha256").update(wav).digest("hex"));
    await run("read", 'fix last bpm=120 key="C major" meter=4/4');
    await run("learn-audio", "last style=golden-style assist=auto");
    assert.ok(!notices.some((item) => item.level === "error"), JSON.stringify(notices));
    assert.match(notices.at(-1)!.message, /曲式预览/u);
    const learnedStyle = await port.invoke({ operation: "style", input: { action: "get", style_id: "golden-style" } });
    assert.equal(learnedStyle.status, "succeeded", JSON.stringify(learnedStyle.result));
    assert.equal((learnedStyle.result as any).source ?? (learnedStyle.result as any).profile?.source, "learned_audio");
    const learnedForm = await port.invoke({ operation: "style", input: { action: "learn_form_audio", reference_path,
      expected_sha256: entry.sha256, bpm_hint: 120, meter_hint: { numerator: 4, denominator: 4 } } });
    assert.equal(learnedForm.status, "succeeded", JSON.stringify(learnedForm.result));
    assert.equal((learnedForm.result as any).profile.source, "learned_audio");
    assert.equal((learnedForm.result as any).saved, false);
    await run("learn-audio", "last form=golden-form");
    assert.match(notices.at(-2)!.message, /风格预览/u);
    assert.match(notices.at(-1)!.message, /曲式已保存 golden-form[\s\S]*fixed_bar_grid_from_calibration/u);
    const strictForm = await port.invoke({ operation: "style", input: { action: "learn_form_audio", reference_path,
      expected_sha256: entry.sha256, overrides: { bpm: 120, meter: { numerator: 4, denominator: 4 } },
      save_as: "strict-form", min_confidence: 1 } });
    assert.equal(strictForm.status, "failed");
    assert.equal(strictForm.error_code, "low_confidence_form_requires_review");
    notices.length = 0;
    await run("transcribe", "last provider=auto");
    await assert.rejects(stat(join(workspace, "transcriptions")), { code: "ENOENT" });
    await run("transcribe", "last provider=deterministic_draft out=golden.mid");
    assert.ok(!notices.some((item) => item.level === "error"), JSON.stringify(notices));
    assert.match(notices.at(-1)!.message, /draft_chord_and_melody[\s\S]*音符 [1-9][\s\S]*音域[\s\S]*transcriptions\/golden.mid[\s\S]*局限/u);
    const midi = await readFile(join(workspace, "transcriptions", "golden.mid"));
    assertMidi(midi);
    assert.equal((await stat(join(workspace, "transcriptions", "golden.mid"))).mode & 0o777, 0o600);
    await run("transcribe", "last out=golden.mid");
    assert.match(notices.at(-1)!.message, /artifact_already_exists/u);
    await writeFile(join(audio, "golden.wav"), Buffer.concat([wav, Buffer.from([0])]));
    await run("transcribe", "last out=changed.mid");
    assert.match(notices.at(-1)!.message, /sha256/u);
    await assert.rejects(stat(join(workspace, "transcriptions", "changed.mid")), { code: "ENOENT" });
    await writeFile(join(audio, "golden.wav"), wav);
    assert.deepEqual(memory.snapshot(), before);
    assert.equal(commands.status.tracks, (summary.result as any).tracks.length);
    for (const provider of ["basic_pitch_onnx", "demucs_basic_pitch"]) {
      await run("transcribe", `"${join(audio, "golden.wav")}" provider=${provider}`);
      assert.match(notices.at(-1)!.message, /transcription_provider_unavailable/u);
    }
    const after = await port.invoke({ operation: "inspect_view", input: { view: "summary" } });
    assert.equal(after.revision, summary.revision);
    assert.deepEqual((after.result as any).tracks, (summary.result as any).tracks);
  } finally { await port.close(); }
});

test("V3.6 plain CLI shares learning/transcription commands and can reuse persisted audio after restart", { timeout: 45_000 }, async (t) => {
  const { dir, audio } = await fixture(t);
  await writeFile(join(audio, "golden.wav"), goldenWav());
  const exec = promisify(execFile);
  const binary = process.env.HME_ENGINE_KIND === "lite" && process.env.HME_BINARY ? process.env.HME_BINARY : resolve(root, "../music_engine/target/release/music-engine");
  const cli = async (script: string) => {
    const child = exec(process.execPath, ["--experimental-strip-types", "scripts/start_isolated_tui.ts", "--mode", "mcp", "--engine", "lite",
      "--tool-profile", "v2", "--task", "v36", "--isolation-root", dir, "--audio-dir", audio], { cwd: root, env: { ...process.env, HME_BINARY: binary } });
    child.child.stdin!.end(script + "\n/quit\n");
    const { stdout, stderr } = await child;
    assert.ok(!stdout.includes(dir) && !stderr.includes(dir));
    return stdout;
  };
  assert.match(await cli('/read "' + join(audio, "golden.wav") + '"\n/read fix last bpm=120 key="C major" meter=4/4'), /已校准/u);
  const result = await cli("/transcribe providers\n/learn-audio last style=cli-style assist=auto\n/transcribe last provider=deterministic_draft out=cli.mid");
  assert.match(result, /demucs_basic_pitch.*不可用[\s\S]*basic_pitch_onnx.*不可用[\s\S]*deterministic_draft.*可用/u);
  assert.match(result, /风格已保存[\s\S]*曲式预览[\s\S]*draft_chord_and_melody[\s\S]*transcriptions\/cli.mid/u);
  assertMidi(await readFile(join(dir, "mcp-workspace", "transcriptions", "cli.mid")));
});

test("Phase 1B imports are classified as writes and advance the capability revision", async () => {
  const input = { mode: "audio_transcribe", reference_path: "ref://audio_0/solo.wav",
    project_import: { import_id: "take1", expected_revision: 4, use_tempo_map: true } };
  assert.equal(isReadOnlyMusicTool("music_analyze", input), false);
  class Client extends StdioMcpClient {
    override async invokeMcpTool(name: string, args: Record<string, unknown>) {
      if (name === "music_create_project") return { session_id: "active", revision: 4 };
      assert.equal(name, "music_analyze");
      assert.equal(args.session_id, undefined);
      assert.deepEqual(args.project_import, input.project_import);
      return { report_kind: "audio_transcription", session_id: "active", revision: 5, project_import: {
        import_id: "take1", track_ids: ["amt-first"], revision: 5, tempo_map_applied: true,
      } };
    }
  }
  const port = new McpCapabilityPort(new Client({ command: "must-not-launch" }));
  await port.invoke({ operation: "create_project", input: { name: "Active" } });
  const result = await port.invoke({ operation: "analyze", input });
  assert.equal(result.revision, 5);
  assert.equal(result.revision_confirmed, undefined);
  assert.deepEqual(compactToolPayload("music_analyze", result.result as Record<string, unknown>).project_import,
    { import_id: "take1", track_ids: ["amt-first"], revision: 5, tempo_map_applied: true });
});
