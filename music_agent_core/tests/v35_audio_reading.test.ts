import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { McpCapabilityPort, MCP_V2_TOOL_NAMES, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createPiMusicInteractiveSession } from "../packages/pi-core/src/music-tui-runtime.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { createMusicToolExecutor, isReadOnlyMusicTool, syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";
import { parseReadingOverrides } from "../packages/pi-core/src/audio-reading-card.ts";
import { WorkbenchCommands } from "../packages/pi-core/src/workbench-commands.ts";
import { normalizeAudioPathsInPrompt } from "../packages/runtime-core/src/audio-reference.ts";
import { AudioReadingStore } from "../packages/runtime-core/src/audio-reading-store.ts";
import { WorkbenchStateStore } from "../packages/runtime-core/src/workbench-state.ts";
import { resolveAllowedAudioDirs, toAuthorizedAudioRef } from "../scripts/tui-workbench.ts";

const root = resolve(import.meta.dirname, "..");
const exec = promisify(execFile);
const sha256 = "a".repeat(64);
const readingKey = sha256 + ":0:16:::v3.5.0";
const source = { mode: "audio_read", reference_path: "ref://audio_0/golden.wav" };
const projectRef = "projects/demo";
const mixArtifact = "artifacts/mix.wav";
const section = { start_bar: 0, end_bar: 8, start_seconds: 0, end_seconds: 16, energy: 0.7, representative_chords: ["C", "Am"] };

function report() {
  return {
    report_kind: "audio_reading", schema_version: 1, analyzer_version: "v3.5.0", sha256,
    audio_id: sha256.slice(0, 16), reading_key: readingKey, source_ref: "audio_0:golden.wav", source_format: "wav",
    source_duration_seconds: 16, analyzed_range_seconds: { start: 0, end: 16 }, human_audition_required: true,
    truncated: true, truncation_reason: "user_range", facts: { evidence_layer: "fact", non_silent: true },
    musical: {
      evidence_layer: "inferred", tempo: { status: "estimated", bpm: 120, confidence: 0.9, candidates: [{ bpm: 60 }] },
      meter: { status: "estimated", numerator: 4, denominator: 4 }, key: { status: "estimated", key_string: "C major", candidates: [{ key_string: "A minor" }] },
      groove: { swing_offset: 0 }, sections: [section], low_confidence_warnings: ["ambiguous_key_candidates"],
    },
    transcription: { status: "not_requested", available_providers: [] },
  };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "v35-agent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = join(dir, "mcp-workspace");
  const audio = join(dir, "audio");
  const extra = join(dir, "extra");
  const refs = join(workspace, "references");
  await Promise.all([mkdir(audio), mkdir(extra), mkdir(refs, { recursive: true })]);
  return { dir, workspace, audio, extra, refs };
}

function response(result: unknown, revision?: number): CapabilityResponse {
  return { operation_id: "test", operationId: "test", status: "succeeded", summary: "ok", result, revision };
}

test("V3.5 keeps 10 tools and isolates success, timeout, cancellation and batch rejection from project state", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  const props = v2ToolSchemas.music_analyze.properties as Record<string, { enum?: string[] }>;
  assert.ok(props.mode.enum?.includes("audio_read"));
  for (const name of ["reference_path", "bpm_hint", "meter_hint", "detail_level", "start_seconds", "end_seconds"]) assert.ok(props[name]);
  assert.equal(isReadOnlyMusicTool("music_analyze", { ...source, save_as: "ignored" }), false);
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 7);
  memory.recordEvidence("audit", 7);
  memory.recordEvidence("export", 7);
  let changes = 0;
  const execute = createMusicToolExecutor(memory, () => { changes++; }, () => { changes++; });
  const call = (invoke: () => Promise<CapabilityResponse>, input = source) =>
    execute("music_analyze", input, { operation: "analyze", input }, invoke);
  for (const locked of [false, true]) {
    memory.setRecoveryRequired(locked);
    const before = memory.snapshot();
    const result = { ...report(), session_id: "wrong", revision: 999, tracks: [{ track_id: "foreign" }] };
    assert.equal(syncMusicMemoryFromResult(memory, result), false);
    await call(async () => response(result, 999));
    await call(async () => ({ ...response({ recovery_condition: "RECOVERY_REQUIRED" }, 999), status: "failed", error_code: "audio_decode_timeout" }));
    await call(async () => ({ ...response({}, 999), status: "uncertain", error_code: "timeout" }));
    await call(async () => ({ ...response({}, 999), status: "failed", error_code: "audio_read_timeout" }), { ...source, mode: "audio" });
    const signal = AbortSignal.abort();
    await assert.rejects(call(async () => { signal.throwIfAborted(); return response({}); }), { name: "AbortError" });
    const batch = { steps: [{ op: "music_analyze", ...source }] };
    assert.equal((await execute("music_batch", batch, { operation: "batch", input: batch }, async () => {
      assert.fail("audio_read must never reach the batch provider");
    })).error_code, "audio_read_not_supported_in_batch");
    assert.deepEqual(memory.snapshot(), before);
  }
  assert.equal(changes, 0);
});

test("all reference meters are accepted consistently by chat calibration and the tool schema", () => {
  const { meter_hint } = v2ToolSchemas.music_analyze.properties as {
    meter_hint: { oneOf: Array<{ properties: { numerator: { enum: number[] }; denominator: { const: number } } }> };
  };
  const schemaMeters = meter_hint.oneOf.flatMap(({ properties }) =>
    properties.numerator.enum.map(numerator => `${numerator}/${properties.denominator.const}`));
  const meters = ["2/4", "3/4", "4/4", "5/4", "6/8", "7/8", "12/8"];
  assert.deepEqual(schemaMeters, meters);
  for (const meter of meters) {
    const [numerator, denominator] = meter.split("/").map(Number);
    assert.deepEqual(parseReadingOverrides(`meter=${meter}`).meter, { numerator, denominator });
  }
  assert.throws(() => parseReadingOverrides("meter=5/8"), /拍号支持/);
});

test("V3.5 MCP port keeps cache isolated and sends reference calls without session_id", async () => {
  const sent: Record<string, unknown>[] = [];
  class Client extends StdioMcpClient {
    override async invokeMcpTool(tool: string, args: Record<string, unknown>) {
      sent.push(args);
      if (tool === "music_project") return { revision: 7, session_id: "active" };
      if (args.mode === "audio_read") return args.artifact ? { ...report(), revision: 999, session_id: "foreign" } : report();
      return {};
    }
  }
  const port = new McpCapabilityPort(new Client({ command: process.execPath }));
  const read = (input: Record<string, unknown>) => port.invoke({ operation: "analyze", input });
  assert.equal((await read(source)).revision, undefined);
  assert.equal(sent.at(-1)?.session_id, undefined);
  await port.invoke({ operation: "project", input: { action: "open" } });
  const external = await read(source);
  assert.equal(external.revision, undefined);
  assert.equal((external.result as Record<string, unknown>).revision, undefined);
  assert.equal(sent.at(-1)?.session_id, undefined);
  await read({ mode: "audio_read", artifact: mixArtifact });
  assert.equal(sent.at(-1)?.session_id, "active");
  assert.equal((await read({ mode: "audio" })).revision, 7);
  assert.equal(sent.at(-1)?.session_id, "active");
});

test("V3.5 compacts by UTF-8 bytes, preserving the audio report and section chords", () => {
  const input = report();
  const bars = Array.from({ length: 256 }, (_, index) => ({ index, chord: "风".repeat(60), energy: 0.5 }));
  const compact = compactToolPayload("music_analyze", { ...input, source_ref: "audio_0:中文.wav",
    musical: { ...input.musical, bars, bars_omitted_count: 8 }, revision: 999 }) as Record<string, any>;
  assert.ok(Buffer.byteLength(JSON.stringify(compact)) <= 10 * 1024);
  const { sha256: _sha, musical, ...expected } = input;
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(compact[key], key === "source_ref" ? "audio_0:中文.wav" : value);
  for (const [key, value] of Object.entries(musical)) assert.deepEqual(compact.musical[key], value);
  assert.equal(compact.musical.bars.length + compact.musical.bars_omitted_count, 264);
  assert.equal(compact.revision, undefined);
  const sections = Array.from({ length: 100 }, (_, index) => ({ ...section, start_seconds: index * 4, end_seconds: (index + 1) * 4 }));
  const dense = compactToolPayload("music_analyze", { ...input, musical: { ...musical, sections } }) as Record<string, any>;
  assert.ok(Buffer.byteLength(JSON.stringify(dense)) <= 10 * 1024);
  const table = dense.musical.sections;
  assert.deepEqual(table.rows.map((row: unknown[]) => row[table.columns.indexOf("representative_chords")]), sections.map((part) => part.representative_chords));
  assert.equal(input.musical.sections.length, 1);
});

test("V3.5 authorizes canonical roots, maps both aliases, and rejects escapes and links", async (t) => {
  const { dir, workspace, audio, extra, refs } = await fixture(t);
  const projects = join(workspace, "projects");
  await mkdir(projects);
  await symlink(audio, join(dir, "audio-alias"));
  const dirs = resolveAllowedAudioDirs(["--audio-dir", join(dir, "audio-alias"), "--audio-dir", extra, "--audio-dir", projects], [workspace, audio].join(delimiter));
  assert.deepEqual(dirs, [workspace, audio, extra, projects]);
  const file = join(audio, "golden track.wav");
  await writeFile(file, "audio");
  await writeFile(join(refs, "local.wav"), "audio");
  await writeFile(join(extra, "other.wav"), "audio");
  assert.equal(toAuthorizedAudioRef(file, dirs, workspace), "ref://audio_0/golden track.wav");
  assert.equal(toAuthorizedAudioRef(join(extra, "other.wav"), dirs, workspace), "ref://audio_1/other.wav");
  assert.equal(toAuthorizedAudioRef(join(refs, "local.wav"), dirs, workspace), "ref://workspace_refs/local.wav");
  const prompt = normalizeAudioPathsInPrompt('请读 "' + file + '" 和 /tmp/foreign.wav', dirs, workspace);
  assert.equal(prompt, '请读 "ref://audio_0/golden track.wav" 和 [未授权音频路径]');
  await symlink(file, join(audio, "linked.wav"));
  await link(file, join(audio, "hard.wav"));
  for (const input of [join(audio, "linked.wav"), file, join(projects, "other.wav"), "ref://audio_0/../other.wav"]) {
    assert.throws(() => toAuthorizedAudioRef(input, dirs, workspace), (error: Error) => !error.message.includes(dir));
  }
  assert.throws(() => resolveAllowedAudioDirs(["--audio-dir"]));
  assert.throws(() => resolveAllowedAudioDirs(["--audio-dir", file]), (error: Error) => !error.message.includes(dir));
});

test("V3.5 current uses the full mix after MIDI, stems or range exports and calibration stays outside invariants", async (t) => {
  const { dir, workspace, audio } = await fixture(t);
  await writeFile(join(audio, "golden.wav"), "audio");
  const store = new AudioReadingStore(dir, "mix");
  const stateStore = new WorkbenchStateStore(dir, "mix", "lite");
  const state = await stateStore.update({ active_project_ref: projectRef });
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 8);
  memory.recordEvidence("audit", 8);
  memory.recordEvidence("export", 8);
  memory.setRecoveryRequired(true);
  const before = memory.snapshot();
  const invPath = join(dir, "music_invariants.json");
  await memory.saveToFile(invPath);
  const saved = await readFile(invPath, "utf8");
  const notices: string[] = [];
  const calls: Record<string, unknown>[] = [];
  const commands = new WorkbenchCommands({
    taskId: "mix", engineKind: "lite", memory, store: stateStore, initialState: state, audioReadings: store,
    resumedSummary: { revision: 8 }, workspace, allowedAudioDirs: [audio],
    invoke: async (tool, _id, input) => {
      if (tool === "music_style") {
        assert.equal(input.action, "invalidate_reference_bundles");
        assert.equal(input.source_sha256, sha256);
        return response({ report_kind: "reference_bundle_invalidation", invalidated: [] }, 999);
      }
      assert.equal(tool, "music_analyze");
      calls.push(input);
      return response(report(), 999);
    },
  });
  const run = (args: string) => commands.run("read", args, (message) => notices.push(message));
  const artifact = (name: string) => ({ artifact: name, workspace_artifact: projectRef + "/" + name, sha256 });
  await commands.observe("music_audition_render", { action: "export_wav" }, response(artifact(mixArtifact), 7));
  for (const [action, filename] of [["export_midi", "demo.mid"], ["export_stem", "stem.wav"], ["export_all_stems", "all.wav"]]) {
    const body = artifact("artifacts/" + filename);
    await commands.observe("music_audition_render", { action }, response(action === "export_all_stems" ? { stems: [body] } : body, 8));
  }
  await commands.observe("music_audition_render", { action: "export_wav", start_beat: 0, end_beat: 3 }, response(artifact("artifacts/part.wav"), 8));
  const mix = await stateStore.load();
  assert.equal(mix.last_mix_wav_artifact, mixArtifact);
  assert.equal(mix.last_mix_wav_workspace_artifact, projectRef + "/" + mixArtifact);
  assert.equal(mix.last_mix_wav_revision, 7);
  assert.equal(mix.last_mix_wav_sha256, sha256);
  await run(join(audio, "golden.wav"));
  assert.deepEqual(calls.at(-1), source);
  assert.match(notices.at(-1)!, /120.*候选 60[\s\S]*C major[\s\S]*\[#######[\-]{3}\]  C Am/u);
  await run("current");
  assert.deepEqual(calls.at(-1), { mode: "audio_read", artifact: mixArtifact });
  assert.match(notices.at(-2)!, /revision 7.*revision 8/u);
  assert.equal(commands.status.revision, 8);
  await run('fix last bpm=117 key="D minor" meter=7/8');
  assert.match(notices.at(-1)!, /带新的 bpm_hint \/ meter_hint 重读/u);
  await commands.observe("music_analyze", source, response(report(), 1000));
  await run("list");
  assert.match(notices.at(-1)!, /已校准 117 BPM · D minor · 7\/8/u);
  assert.match(await commands.readingOverridesContext() ?? "", /"bpm":117.*"meter":\{"numerator":7,"denominator":8\}/u);
  const entry = await store.find("aaa");
  assert.equal(entry?.user_overrides?.bpm, 117);
  assert.equal((await stat(store.filePath)).mode & 0o777, 0o600);
  assert.deepEqual(memory.snapshot(), before);
  assert.equal(await readFile(invPath, "utf8"), saved);
});

test("V3.5 audio store retains distinct slices, validates task identity and serializes calibration", async (t) => {
  const { dir } = await fixture(t);
  const store = new AudioReadingStore(dir, "limits");
  const inputs = Array.from({ length: 25 }, (_, i) => ({ ...report(), reading_key: sha256 + ":" + i + ":16:::v3.5.0" }));
  await Promise.all(inputs.map((input) => store.saveReport(input, compactToolPayload("music_analyze", input))));
  assert.equal((await store.list()).length, 24);
  assert.equal(await store.find(inputs[0].reading_key), undefined);
  assert.equal((await store.find("last"))?.reading_key, inputs[24].reading_key);
  await Promise.all([store.saveOverrides("last", { bpm: 114 }), store.saveOverrides("last", { notes: "/tmp/private.wav sk-fake_secrets_abcd1234" })]);
  assert.equal((await store.find("last"))?.user_overrides?.bpm, 114);
  assert.equal((await store.find("last"))?.user_overrides?.notes, "[HOST_PATH] [REDACTED]");
  await assert.rejects(new AudioReadingStore(dir, "other").list(), /任务 ID 不匹配/u);
  await writeFile(store.filePath, Buffer.alloc(513 * 1024));
  await assert.rejects(store.list(), /文件大小/u);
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

test("V3.5 native Pi command and model tool share storage, with no project runtime events on failure", async (t) => {
  const { dir, workspace, audio } = await fixture(t);
  const path = join(audio, "golden.wav");
  await writeFile(path, "audio");
  const taskId = "native-audio";
  const memory = new MusicInvariantsMemory();
  memory.bindSession("active", 7);
  memory.recordEvidence("audit", 7);
  memory.recordEvidence("export", 7);
  const before = memory.snapshot();
  const runtime = new RuntimeEngine(taskId, "session", "main");
  const terminal = {
    columns: 100, rows: 30, start() {}, stop() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {},
    clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, drainInput: async () => {},
  };
  let failure = false;
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: dir, taskId, mode: "mcp", backend: "dummy", toolProfile: "v2", runtime, musicMemory: memory, terminal,
    mcpWorkspace: workspace, allowedAudioDirs: [audio],
    capabilityPort: { invoke: async (request, signal) => {
      signal?.throwIfAborted();
      assert.equal(request.operation, "analyze");
      assert.deepEqual(request.input, source);
      return failure ? { ...response({ session_id: "foreign", revision_confirmed: true, project_state: { uncertain: true } }, 999),
        status: "failed", error_code: "audio_decode_timeout" } :
        response({ ...report(), revision: 999, session_id: "foreign" }, 999);
    } },
  });
  try {
    const runner = handle.runtimeHost.session.extensionRunner;
    const notices: string[] = [];
    const context = { ui: { notify: (message: string) => notices.push(message) } };
    const command = runner.getCommand("read");
    assert.equal((await runner.emitInput("请读 " + path, undefined, "interactive")).text, "请读 ref://audio_0/golden.wav");
    await command.handler(path, context);
    assert.match(notices.at(-1)!, /音频阅读 .*golden.wav/u);
    await command.handler('fix last bpm=118 key="C major"', context);
    const tool = runner.getToolDefinition("music_analyze");
    const read = await tool.execute("model-read", { ...source, reference_path: path });
    assert.equal(read.details.report_kind, "audio_reading");
    assert.equal(read.details.revision, undefined);
    assert.equal(read.details.revision_confirmed, undefined);
    assert.equal(read.details.session_id, undefined);
    assert.equal((await new AudioReadingStore(dir, taskId).find("last"))?.user_overrides?.bpm, 118);
    const eventCount = runtime.eventLog.length;
    failure = true;
    const timeout = await tool.execute("model-timeout", source);
    assert.equal(timeout.details.error_code, "audio_decode_timeout");
    assert.equal(timeout.details.revision, undefined);
    assert.equal(timeout.details.revision_confirmed, undefined);
    assert.equal(timeout.details.session_id, undefined);
    assert.equal(timeout.details.project_state, undefined);
    assert.equal((await tool.execute("model-cancelled", source, AbortSignal.abort())).isError, true);
    assert.deepEqual(memory.snapshot(), before);
    assert.equal(runtime.eventLog.length, eventCount);
  } finally {
    await handle.close();
  }
});

test("V3.5 Stdio client sends a cancellation for an in-flight audio read", async () => {
  const service = [
    'const { createInterface } = require("node:readline");',
    'const tools = ' + JSON.stringify(MCP_V2_TOOL_NAMES.map((name) => ({ name }))) + ';',
    'let cancelled, read;',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  const { id, method, params } = JSON.parse(line);',
    '  if (method === "notifications/cancelled") { cancelled = params.requestId; return; }',
    '  if (id === undefined) return;',
    '  if (params?.arguments?.mode === "audio_read") { read = id; return; }',
    '  const result = method === "initialize" ? {} : method === "tools/list" ? { tools } :',
    '    { structuredContent: { cancelled: read !== undefined && read === cancelled } };',
    '  process.stdout.write(JSON.stringify({ id, jsonrpc: "2.0", result }) + "\\n");',
    '});',
  ].join("\n");
  const client = new StdioMcpClient({ command: process.execPath, args: ["--input-type=commonjs", "-e", service], toolProfile: "v2" });
  try {
    await client.connect();
    const controller = new AbortController();
    const reading = client.invokeMcpTool("music_analyze", source, controller.signal);
    controller.abort();
    await assert.rejects(reading, { name: "AbortError" });
    assert.deepEqual(await client.invokeMcpTool("music_inspect", {}), { cancelled: true });
  } finally {
    await client.close();
  }
});

test("V3.5 real Lite MCP and plain TUI read a golden WAV, resume current mix and persist calibration", { timeout: 45_000 }, async (t) => {
  const { dir, workspace, audio, extra } = await fixture(t);
  const wav = goldenWav();
  const golden = join(extra, "golden.wav");
  await writeFile(golden, wav);
  const binary = process.env.HME_ENGINE_KIND === "lite" && process.env.HME_BINARY
    ? process.env.HME_BINARY : resolve(root, "../music_engine/target/release/music-engine");
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath, args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: resolve(root, "../music_integration"), toolProfile: "v2",
    env: { PATH: "/usr/bin:/bin", HOME: dir, WORKSPACE: workspace, HME_BINARY: binary, HME_ENGINE_KIND: "lite",
      HME_AUDIO_BACKEND: "dummy", HME_ALLOWED_AUDIO_DIRS: extra },
  }));
  try {
    assert.deepEqual(await port.connect(), MCP_V2_TOOL_NAMES);
    const read = await port.invoke({ operation: "analyze", input: source });
    assert.equal(read.status, "succeeded", JSON.stringify(read.result));
    const actual = read.result as Record<string, any>;
    assert.equal(actual.sha256, createHash("sha256").update(wav).digest("hex"));
    assert.ok(Math.abs(actual.musical.tempo.bpm - 120) < 3);
    assert.equal(actual.musical.key.key_string, "C major");
    assert.ok(actual.musical.sections.flatMap((item: any) => item.representative_chords).includes("C"));
    const create = await port.invoke({ operation: "project", input: { action: "create", name: "v35-mix" } });
    assert.equal(create.status, "succeeded", JSON.stringify(create.result));
    const { project_ref } = create.result as { project_ref: string };
    const rendered = await port.invoke({ operation: "audition_render", input: { action: "export_wav", artifact: mixArtifact } });
    assert.equal(rendered.status, "succeeded", JSON.stringify(rendered.result));
    const mix = rendered.result as { sha256: string; workspace_artifact: string };
    await port.invoke({ operation: "project", input: { action: "save" } });
    await new WorkbenchStateStore(dir, "v35", "lite").update({ active_project_ref: project_ref,
      last_mix_wav_artifact: mixArtifact, last_mix_wav_workspace_artifact: mix.workspace_artifact,
      last_mix_wav_sha256: mix.sha256, last_mix_wav_revision: rendered.revision });
  } finally {
    await port.close();
  }

  const cli = async (script: string) => {
    const child = exec(process.execPath, ["--experimental-strip-types", "scripts/start_isolated_tui.ts",
      "--mode", "mcp", "--engine", "lite", "--tool-profile", "v2", "--task", "v35", "--isolation-root", dir,
      "--audio-dir", audio, "--audio-dir", extra], {
      cwd: root, env: { ...process.env, HME_BINARY: binary, HME_ALLOWED_AUDIO_DIRS: audio },
    });
    child.child.stdin!.end(script + "\n/quit\n");
    const { stdout, stderr } = await child;
    assert.ok(!stdout.includes(dir) && !stderr.includes(dir));
    return stdout;
  };
  const reading = await cli("/read " + golden + '\n/read fix last bpm=118 key="C major" meter=4/4\n/read current\n/read list');
  assert.match(reading, /音频阅读 .*audio_1:golden\.wav/u);
  assert.match(reading, /调性 C major/u);
  assert.match(reading, /段落与代表和弦/u);
  assert.match(reading, /音频阅读 .*artifact:mix\.wav/u);
  assert.match(reading, /已校准 118 BPM/u);
  assert.match(await cli("/read list"), /已校准 118 BPM/u);
  assert.equal((await new AudioReadingStore(dir, "v35").list()).length, 2);
});
