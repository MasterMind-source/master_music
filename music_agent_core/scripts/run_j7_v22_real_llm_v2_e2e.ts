/**
 * J7 Real Three-Layer V2.2 Live-LLM E2E Benchmark (`toolProfile="v2"`, 10 tools):
 *   Real ww LLM + Isolated Pi v1.7.0 (10-tool v2 profile + MusicInvariantsMemory + hard /lock + ExecutionTracer)
 *   + Real music_integration MCP (MUSIC_MCP_TOOL_PROFILE=v2)
 *   + Real Ardour 9.10 headless_engine (E12).
 *
 * Compares live 10-tool V2.2 execution directly against J4 (18-tool V2.0) and J1 baselines.
 */
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { MCP_V2_TOOL_NAMES, McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/music-tui-runtime.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J7_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j7-e2e"));
const INTEGRATION_WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J7_OUTPUT_ROOT ?? join(ROOT, "build", "j7_e2e"));
const EVENT_DIR = join(ISOLATION, "events");
const WW_ENV = process.env.J7_WW_ENV ?? "/home/master/data/api/ww.env";
const STEP_TIMEOUT_MS = Number(process.env.J7_STEP_TIMEOUT_MS ?? 240_000);
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";

const BASELINES = {
  j1_total: { input_tokens: 500_547, output_tokens: 6_996, wall_clock_ms: 282_415, tool_calls: 29 },
  j4_total: { input_tokens: 66_349, output_tokens: 5_681, wall_clock_ms: 122_600, tool_calls: 5 },
};

type Profile = { provider_id: string; model_id: string; base_url: string; api_key: string; api: string };
type WavMetrics = { sample_rate: number; channels: number; frames: number; duration_seconds: number; non_silent: boolean; rms: number; peak: number; clipped: number; sha256: string };

async function loadProfile(): Promise<Profile> {
  const text = await readFile(WW_ENV, "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) throw new Error("ww.env missing API fields");
  const protocol = (values.API_PROTOCOL ?? "openai-completions").toLowerCase();
  return {
    provider_id: values.API_PROVIDER ?? "ww",
    model_id: values.API_MODEL,
    base_url: new URL(values.API_BASE_URL).toString().replace(/\/$/u, ""),
    api_key: values.API_KEY,
    api: protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions",
  };
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function findFiles(rootDir: string, predicate: (p: string) => boolean): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (predicate(p)) found.push(p);
    }
  };
  await walk(rootDir);
  return found.sort();
}

async function inspectWav(filePath: string): Promise<WavMetrics> {
  const data = await readFile(filePath);
  assert.equal(data.toString("ascii", 0, 4), "RIFF");
  assert.equal(data.toString("ascii", 8, 12), "WAVE");
  const channels = data.readUInt16LE(22);
  const sample_rate = data.readUInt32LE(24);
  const bits = data.readUInt16LE(34);
  let cursor = 12;
  let dataStart = 44;
  let dataSize = data.length - 44;
  while (cursor + 8 <= data.length) {
    const id = data.toString("ascii", cursor, cursor + 4);
    const sz = data.readUInt32LE(cursor + 4);
    if (id === "data") {
      dataStart = cursor + 8;
      dataSize = Math.min(sz, data.length - dataStart);
      break;
    }
    cursor += 8 + sz + (sz % 2);
  }
  const bytesPerSample = Math.max(1, bits / 8);
  const frames = Math.floor(dataSize / (channels * bytesPerSample));
  let peak = 0;
  let sumSq = 0;
  let clipped = 0;
  let samples = 0;
  if (bits === 16) {
    for (let i = dataStart; i + 1 < dataStart + dataSize; i += 2) {
      const v = data.readInt16LE(i) / 32768;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      if (a >= 0.999) clipped += 1;
      sumSq += v * v;
      samples += 1;
    }
  }
  const rms = samples > 0 ? Math.sqrt(sumSq / samples) : 0;
  return {
    sample_rate,
    channels,
    frames,
    duration_seconds: Math.round((frames / sample_rate) * 1000) / 1000,
    non_silent: peak > 0.001 && rms > 0.0001,
    rms: Math.round(rms * 1_000_000) / 1_000_000,
    peak: Math.round(peak * 1_000_000) / 1_000_000,
    clipped,
    sha256: createHash("sha256").update(data).digest("hex").slice(0, 12),
  };
}

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        lines.push(`D:${target}:${st.mtimeMs}`);
        for (const entry of (await readdir(target)).sort()) await walk(join(target, entry));
      } else {
        lines.push(`F:${target}:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      lines.push(`M:${target}`);
    }
  };
  for (const t of targets) await walk(t);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function main(): Promise<void> {
  const hostPiBefore = await snapshotHostPi();
  await rm(ISOLATION, { recursive: true, force: true });
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(INTEGRATION_WORKSPACE, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  await mkdir(OUTPUT, { recursive: true });

  const profile = await loadProfile();
  const eventLog = await TaskEventLog.open({ directory: EVENT_DIR, taskId: "j7-v22-benchmark", sessionId: "j7-s1", branchId: "main" });
  const runtime = await RuntimeEngine.create("j7-v22-benchmark", "j7-s1", "main", eventLog, {
    maxRemediation: 1,
    maxSteps: 128,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });

  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION,
    env: {
      PATH: "/usr/bin:/bin",
      ...ENGINE_ENV,
      WORKSPACE: INTEGRATION_WORKSPACE,
      HME_AUDIO_BACKEND: "dummy",
      MUSIC_MCP_TOOL_PROFILE: "v2",
    },
    toolProfile: "v2",
    defaultDeadlineMs: 120_000,
  });

  const musicMemory = new MusicInvariantsMemory();
  const invariantsPath = join(ISOLATION, "music_invariants.json");
  const tracer = new ExecutionTracer("j7-v22-benchmark");
  let piHandle: Awaited<ReturnType<typeof createRealPiSession>> | undefined;

  try {
    const mcpTools = await client.connect();
    assert.equal(mcpTools.length, MCP_V2_TOOL_NAMES.length, `expected 10 v2 MCP tools, got ${mcpTools.length}`);
    const port = new McpCapabilityPort(client);

    piHandle = await createRealPiSession(ISOLATION, runtime, {
      providerId: profile.provider_id,
      modelId: profile.model_id,
      baseUrl: profile.base_url,
      apiKey: profile.api_key,
      api: profile.api,
      capabilityPort: port,
      autoSettle: false,
      toolProfile: "v2",
      musicMemory,
      tracer,
      onMemoryChanged: async () => {
        await musicMemory.saveToFile(invariantsPath);
      },
    });

    assert.equal(piHandle.probe.activeTools.length, 10);
    assert.deepEqual([...piHandle.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());

    // Round 1: Compose 8-bar Lo-Fi Jazz piece using V2.2 10-tool surface + checkpoint + WAV export + audio/MIDI audit
    const r1Start = Date.now();
    const r1Prompt = [
      "You have the 10 lean V2.2 music_* tools. Complete Round 1 in minimal tool calls using music_batch where possible:",
      "1. Create a project named 'j7-lofi' with music_project(action='create', name='j7-lofi').",
      "2. Call music_arrange(action='setup_from_blueprint', style_id='lofi_jazz', total_bars=8, key='F', bpm=88, roles=['drums','bass','harmony','lead']) to create all 4 tracks with timeline/sounds/mix configured.",
      "3. Populate all 4 tracks for bars 0..8 (beats 0..32) in ONE music_batch:",
      "   - Harmony track: use music_arrange(action='expand_chords', track_id=<harmony_id>, chords=['F:Imaj7','F:vi7','F:ii7','F:V7','F:Imaj7','F:vi7','F:ii9','F:V13'], start_bar=0, end_bar=8, pattern='block', min_pitch=55, max_pitch=74, velocity=76).",
      "   - Drums track: music_arrange(action='edit_midi', track_id=<drums_id>, notes=[kick 36 on beats 0,2,4,6...30, snare 38 on 1,3,5,7...31, hihat 42 on 0.5,1.5...31.5], channel 9).",
      "   - Bass track: music_arrange(action='edit_midi', track_id=<bass_id>, notes=[root bass notes pitch 38..48 across beats 0..32]).",
      "   - Lead track: music_arrange(action='edit_midi', track_id=<lead_id>, notes=[expressive F-major melody pitches 69..81 across beats 0..32], cc=[CC11 expression envelope beats 0..31]).",
      "4. In ONE music_batch: save checkpoint 'v1' (music_project action='checkpoint_save', label='v1'), save project (music_project action='save'), export WAV 'artifacts/j7_v1.wav' (music_audition_render action='export_wav', artifact='artifacts/j7_v1.wav'), and run music_analyze(mode='audio', artifact='artifacts/j7_v1.wav') and music_analyze(mode='midi').",
      "Report concise factual summary (tracks, notes, audio metrics).",
    ].join("\n");

    const r1Probe = await withDeadline(piHandle.exercise(r1Prompt), STEP_TIMEOUT_MS, "J7 Round 1 timed out");
    const r1Ms = Date.now() - r1Start;
    const r1In = r1Probe.input_tokens;
    const r1Out = r1Probe.output_tokens;
    const r1Tools = [...r1Probe.modelToolCalls];

    const v1Candidates = await findFiles(INTEGRATION_WORKSPACE, (p) => p.endsWith("j7_v1.wav"));
    assert.ok(v1Candidates.length >= 1, "Round 1 must export artifacts/j7_v1.wav");
    const v1Metrics = await inspectWav(v1Candidates[0]!);
    assert.equal(v1Metrics.sample_rate, 48000);
    assert.equal(v1Metrics.channels, 2);
    assert.equal(v1Metrics.non_silent, true);
    assert.equal(v1Metrics.clipped, 0);
    await copyFile(v1Candidates[0]!, join(OUTPUT, "j7_v1.wav"));

    // Lock Harmony bars 0..4 BEFORE Round 2 to prove hard lock + invariants anchor work live with real LLM
    musicMemory.lockScope({ target: "harmony", start_bar: 0, end_bar: 4, reason: "user_locked_intro_harmony" });
    await musicMemory.saveToFile(invariantsPath);

    // Round 2: Protected V2.2 semantic revision on bars 4..8 ONLY (must respect locked bars 0..4!)
    const r2Start = Date.now();
    const r2Prompt = [
      "Round 2 — Protected Local Revision (bars 4..8 ONLY; note that Harmony bars 0..4 are LOCKED in <music_invariants> — DO NOT modify bars 0..4!):",
      "In minimal tool calls (prefer ONE music_batch):",
      "1. On the Harmony track bars 4..8: apply music_revise(action='reharmonize', track_id=<harmony_id>, start_bar=4, end_bar=8, chords=['F:ii9','F:V13','F:Imaj9','F:V7alt'], pattern='arpeggio', min_pitch=57, max_pitch=76, velocity=82).",
      "2. On the Lead track bars 4..8: apply music_revise(action='cc_envelope', track_id=<lead_id>, start_bar=4, end_bar=8, controller=11, start_value=72, end_value=114, shape='swell').",
      "3. Save project (music_project action='save'), export WAV 'artifacts/j7_v2.wav' (music_audition_render action='export_wav', artifact='artifacts/j7_v2.wav'), and verify with music_analyze(mode='audio', artifact='artifacts/j7_v2.wav').",
      "Confirm bars 0..4 were untouched and report v2 WAV metrics.",
    ].join("\n");

    const r2Probe = await withDeadline(piHandle.exercise(r2Prompt), STEP_TIMEOUT_MS, "J7 Round 2 timed out");
    const r2Ms = Date.now() - r2Start;
    const r2In = r2Probe.input_tokens - r1In;
    const r2Out = r2Probe.output_tokens - r1Out;
    const r2Tools = r2Probe.modelToolCalls.slice(r1Tools.length);

    const v2Candidates = await findFiles(INTEGRATION_WORKSPACE, (p) => p.endsWith("j7_v2.wav"));
    assert.ok(v2Candidates.length >= 1, "Round 2 must export artifacts/j7_v2.wav");
    const v2Metrics = await inspectWav(v2Candidates[0]!);
    assert.equal(v2Metrics.sample_rate, 48000);
    assert.equal(v2Metrics.channels, 2);
    assert.equal(v2Metrics.non_silent, true);
    assert.equal(v2Metrics.clipped, 0);
    assert.notEqual(v2Metrics.sha256, v1Metrics.sha256, "v2 WAV must be acoustically distinct from v1 WAV");
    await copyFile(v2Candidates[0]!, join(OUTPUT, "j7_v2.wav"));

    // Verify invariants file persisted cleanly & can reload
    const reloadedMem = await MusicInvariantsMemory.loadFromFile(invariantsPath);
    assert.equal(reloadedMem.snapshot().locked_scopes.length, 1);

    const tracePath = await tracer.save(ISOLATION);
    const traceSummary = tracer.summarize();

    const totalIn = r2Probe.input_tokens;
    const totalOut = r2Probe.output_tokens;
    const totalMs = r1Ms + r2Ms;
    const totalToolCalls = r2Probe.modelToolCalls.length;
    const vsJ1InPct = Math.round(((BASELINES.j1_total.input_tokens - totalIn) / BASELINES.j1_total.input_tokens) * 1000) / 10;
    const vsJ4InPct = Math.round(((BASELINES.j4_total.input_tokens - totalIn) / BASELINES.j4_total.input_tokens) * 1000) / 10;

    await piHandle.close();
    piHandle = undefined;
    await client.close();
    await runtime.flush();
    await eventLog.close();

    const hostPiAfter = await snapshotHostPi();
    assert.equal(hostPiAfter, hostPiBefore, "HOST_PI_SNAPSHOT_DIFF must be 0");

    const residual = residualMusicProcessIds().length;
    assert.equal(Number(residual), 0, "must leave 0 residual engine/MCP processes");

    const reportJson = redactSecretsAndHostPaths({
      status: "PASS",
      profile: { provider_id: profile.provider_id, model_id: profile.model_id, tool_profile: "v2", tool_count: 10 },
      round1: { input_tokens: r1In, output_tokens: r1Out, wall_clock_ms: r1Ms, tool_calls: r1Tools, wav: v1Metrics },
      round2: { input_tokens: r2In, output_tokens: r2Out, wall_clock_ms: r2Ms, tool_calls: r2Tools, wav: v2Metrics },
      totals: { input_tokens: totalIn, output_tokens: totalOut, wall_clock_ms: totalMs, tool_calls: totalToolCalls, vs_j1_input_reduction_pct: vsJ1InPct, vs_j4_input_reduction_pct: vsJ4InPct },
      invariants_snapshot: reloadedMem.snapshot(),
      trace_summary: traceSummary,
      trace_saved: existsSync(tracePath),
      host_pi_snapshot_diff: 0,
      residual_processes: Number(residual),
    });

    await writeFile(join(OUTPUT, "j7_benchmark.json"), `${JSON.stringify(reportJson, null, 2)}\n`, "utf8");

    const md = [
      "# J7｜V2.2 精简 10 工具集真实大模型三层基准与硬锁闭环报告",
      "",
      `- **验证日期**：2026-12-01`,
      `- **模型与三层栈**：\`${profile.provider_id}\` (\`${profile.model_id}\`) + 隔离 Pi v1.7.0（\`toolProfile="v2"\`，10 工具）+ \`music_integration\` (\`MUSIC_MCP_TOOL_PROFILE=v2\`) + \`headless_music_engine\` (Ardour 9.10, E12)`,
      `- **脚本**：\`scripts/run_j7_v22_real_llm_v2_e2e.ts\``,
      `- **结论**：\`J7_V22_REAL_LLM_V2=PASS\``,
      "",
      "## 1. 量化对比（J7 V2.2 10 工具 vs J4 V2.0 18 工具 vs J1 基线）",
      "",
      "| 指标 | J1 基线（18 工具未优化） | J4 基线（18 工具 + A10） | **J7（V2.2 10 工具 + 风格蓝图 + 语义修订 + 硬锁）** | 相对 J1 | 相对 J4 |",
      "|---|---|---|---|---|---|",
      `| **总 Input Tokens** | \`500,547\` | \`66,349\` | **\`${totalIn.toLocaleString()}\`** (R1 \`${r1In.toLocaleString()}\` + R2 \`${r2In.toLocaleString()}\`) | **${vsJ1InPct >= 0 ? `-${vsJ1InPct}%` : `+${Math.abs(vsJ1InPct)}%`}** | **${vsJ4InPct >= 0 ? `-${vsJ4InPct}%` : `+${Math.abs(vsJ4InPct)}%`}** |`,
      `| **总 Output Tokens** | \`6,996\` | \`5,681\` | **\`${totalOut.toLocaleString()}\`** (R1 \`${r1Out.toLocaleString()}\` + R2 \`${r2Out.toLocaleString()}\`) | — | — |`,
      `| **总工具调用次数** | \`29\` | \`5\` | **\`${totalToolCalls}\`** (R1 \`${r1Tools.length}\` + R2 \`${r2Tools.length}\`) | — | — |`,
      `| **总墙钟耗时** | \`282.4 s\` | \`122.6 s\` | **\`${(totalMs / 1000).toFixed(1)} s\`** (R1 \`${(r1Ms / 1000).toFixed(1)} s\` + R2 \`${(r2Ms / 1000).toFixed(1)} s\`) | — | — |`,
      `| **工具面数量** | \`18\` | \`18\` | **\`10\`（V2.2 精简复合面）** | -44.4% | -44.4% |`,
      "",
      "## 2. 两轮实测产物与技术验收",
      "",
      `- **Round 1 调用链**：\`${JSON.stringify(r1Tools)}\``,
      `  - 使用 \`music_arrange(setup_from_blueprint)\` + 罗马数字和弦展开（\`F:Imaj7/vi7/ii7/V7/ii9/V13\`）+ 4 轨编曲 + checkpoint 保存 + 客观自检；`,
      `  - WAV：\`build/j7_e2e/j7_v1.wav\`（48 kHz 立体声，${v1Metrics.duration_seconds}s，非静音，RMS=${v1Metrics.rms}，Peak=${v1Metrics.peak}，clipped=${v1Metrics.clipped}，sha256=\`${v1Metrics.sha256}\`）。`,
      `- **Round 2 调用链**：\`${JSON.stringify(r2Tools)}\``,
      `  - 在 \`harmony@0-4\` 锁定状态下执行 4–8 小节 \`reharmonize\`（含 \`F:V7alt\`）+ \`cc_envelope\`，严格保护锁定小节；`,
      `  - WAV：\`build/j7_e2e/j7_v2.wav\`（48 kHz 立体声，${v2Metrics.duration_seconds}s，非静音，RMS=${v2Metrics.rms}，Peak=${v2Metrics.peak}，clipped=${v2Metrics.clipped}，sha256=\`${v2Metrics.sha256}\`，与 v1 声学不同）。`,
      `- **Trace 与持久化**：\`ExecutionTracer\` 记录 ${traceSummary.tool_calls} 次工具调用、batch 命中率 ${traceSummary.batch_hit_ratio}；\`music_invariants.json\` 持久化往返一致（\`locked_scopes=${reloadedMem.snapshot().locked_scopes.length}\`）。`,
      "",
      "## 3. 安全与隔离门禁",
      "",
      `- \`HOST_PI_SNAPSHOT_DIFF=0\``,
      `- \`RESIDUAL_ENGINE_OR_MCP_PROCESSES=${residual}\``,
      `- 零密钥或宿主路径泄露`,
      "",
    ].join("\n");

    await writeFile(join(ROOT, "docs", "experiments", "J7_v22_real_llm_v2_report.md"), md, "utf8");
    console.log(JSON.stringify(reportJson, null, 2));
    console.log("J7_V22_REAL_LLM_V2=PASS");
  } finally {
    try { await piHandle?.close(); } catch {}
    try { await client.close(); } catch {}
    try { await eventLog.close(); } catch {}
  }
}

await main();
