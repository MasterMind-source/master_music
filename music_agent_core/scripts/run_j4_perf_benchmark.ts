/**
 * J4 Three-Layer Performance Benchmark (Same Workload vs R02 & J1 Baselines).
 * Runs real isolated Pi (with A10 optimizations) + real music_integration MCP + real Ardour 9.10 + ww model.
 */
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { createRealPiSession, type RealPiProbe } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine, type ProofObligation } from "../packages/runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J4_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j4-e2e"));
const INTEGRATION_WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J4_OUTPUT_ROOT ?? join(ROOT, "build", "j4_e2e"));
const EVENT_DIR = join(ISOLATION, "events");
const WW_ENV = process.env.J4_WW_ENV ?? "/home/master/data/api/ww.env";
const STEP_TIMEOUT_MS = Number(process.env.J4_STEP_TIMEOUT_MS ?? 300_000);
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/develop/msater_music/music_integration";

const BASELINES = {
  r02: { input_tokens: 171_000, wall_clock_ms: 154_000, tool_calls: 20 },
  j1_round1: { input_tokens: 358_385, output_tokens: 5_842, wall_clock_ms: 232_291, tool_calls: 25 },
  j1_round2: { input_tokens: 142_162, output_tokens: 1_154, wall_clock_ms: 50_124, tool_calls: 4 },
  j1_total: { input_tokens: 500_547, output_tokens: 6_996, wall_clock_ms: 282_415, tool_calls: 29 },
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
  let offset = -1;
  let size = 0;
  while (cursor + 8 <= data.length) {
    const id = data.toString("ascii", cursor, cursor + 4);
    const chunk = data.readUInt32LE(cursor + 4);
    if (id === "data") { offset = cursor + 8; size = Math.min(chunk, data.length - offset); break; }
    cursor += 8 + chunk + (chunk % 2);
  }
  assert.ok(offset >= 0 && bits === 16, "WAV must be 16-bit PCM");
  let peak = 0; let sum = 0; let count = 0; let clipped = 0;
  for (let at = offset; at + 1 < offset + size; at += 2) {
    const raw = data.readInt16LE(at);
    if (Math.abs(raw) >= 32767) clipped += 1;
    const v = raw / 32768;
    peak = Math.max(peak, Math.abs(v));
    sum += v * v;
    count += 1;
  }
  const frames = Math.floor((size / 2) / Math.max(1, channels));
  const rms = count ? Math.sqrt(sum / count) : 0;
  return {
    sample_rate,
    channels,
    frames,
    duration_seconds: Number((frames / sample_rate).toFixed(3)),
    non_silent: peak > 0.005 && rms > 0.0005,
    rms: Number(rms.toFixed(6)),
    peak: Number(peak.toFixed(6)),
    clipped,
    sha256: createHash("sha256").update(data).digest("hex"),
  };
}

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        for (const entry of (await readdir(target)).sort()) await walk(join(target, entry));
      } else lines.push(`${target}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch { lines.push(`${target}:MISSING`); }
  };
  for (const t of targets) await walk(t);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function countWritableReferencePiFiles(): Promise<number> {
  const refPi = resolve(ROOT, "..", "reference", "pi");
  if (!existsSync(refPi)) return 0;
  let writable = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && (statSync(p).mode & 0o222) !== 0) writable += 1;
    }
  };
  await walk(refPi);
  return writable;
}

function summaryMetrics(summary: any) {
  const tracks = Array.isArray(summary?.tracks) ? summary.tracks : [];
  const presets = new Set<string>();
  let hasDrum = false;
  let totalNotes = 0;
  let totalCc = 0;
  for (const track of tracks) {
    if (track?.sound_binding?.preset_id) presets.add(String(track.sound_binding.preset_id));
    if (track?.sound_binding?.midi_channel === 9) hasDrum = true;
    totalNotes += Number(track?.note_count ?? (Array.isArray(track?.notes) ? track.notes.length : 0));
    totalCc += Number(track?.cc_count ?? (Array.isArray(track?.cc) ? track.cc.length : 0));
  }
  return { track_count: tracks.length, total_notes: totalNotes, total_cc: totalCc, distinct_presets: [...presets], has_drum_ch10: hasDrum };
}

function pctReduction(before: number, after: number): number {
  if (before <= 0) return 0;
  return Number((((before - after) / before) * 100).toFixed(1));
}

function snapshotProbe(p: RealPiProbe) {
  return {
    input_tokens: p.input_tokens,
    output_tokens: p.output_tokens,
    tool_calls: [...p.modelToolCalls],
    foldedToolResults: p.foldedToolResults ?? 0,
    savedContextChars: p.savedContextChars ?? 0,
    readonlyCacheHits: p.readonlyCacheHits ?? 0,
    readbackSkipped: p.readbackSkipped ?? 0,
    batchCalls: p.batchCalls ?? 0,
    cacheStableSystemPrefix: p.cacheStableSystemPrefix ?? false,
  };
}

async function main(): Promise<void> {
  const hostBefore = await snapshotHostPi();
  const profile = await loadProfile();
  await rm(ISOLATION, { recursive: true, force: true });
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(INTEGRATION_WORKSPACE, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  await mkdir(EVENT_DIR, { recursive: true });
  await mkdir(OUTPUT, { recursive: true });

  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION,
    env: { PATH: "/usr/bin:/bin", ...ENGINE_ENV, WORKSPACE: INTEGRATION_WORKSPACE, HME_AUDIO_BACKEND: "dummy" },
    toolProfile: "v2",
    defaultDeadlineMs: 120_000,
  });
  const tools = await client.connect();
  assert.deepEqual([...tools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  const port = new McpCapabilityPort(client);
  const log = await TaskEventLog.open({ directory: EVENT_DIR, taskId: "j4-benchmark", sessionId: "j4-session", branchId: "main" });
  const runtime = await RuntimeEngine.create("j4-benchmark", "j4-session", "main", log, {
    maxRemediation: 1,
    maxSteps: 512,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });
  let proof: ProofObligation = { id: "j4-init", description: "live MCP ready", verify: () => true };
  runtime.registerProofObligations([proof]);

  const pi = await createRealPiSession(ISOLATION, runtime, {
    providerId: profile.provider_id,
    modelId: profile.model_id,
    baseUrl: profile.base_url,
    apiKey: profile.api_key,
    api: profile.api,
    capabilityPort: port,
    autoSettle: false,
    keepRecentToolTurns: 2,
  });

  const copyArtifact = async (fileName: string): Promise<WavMetrics | undefined> => {
    const wavs = await findFiles(INTEGRATION_WORKSPACE, (p) => p.endsWith(fileName));
    if (!wavs.length) return undefined;
    const dest = join(OUTPUT, fileName);
    await copyFile(wavs[0]!, dest);
    return inspectWav(dest);
  };

  try {
    // Round 1: Same 4-track 8-bar multi-instrument + Ch10 drums + CC workload as J1
    const r1Start = Date.now();
    const prompt1 = `Round 1 (J4 Perf Benchmark - Same Workload as J1).
Create an 8-bar, 108 BPM, 4/4 C-major (I-V-vi-IV repeated twice) 4-track arrangement using ONLY music_* tools in as FEW tool calls as possible by aggressively combining steps with music_batch (each step: {"op":"<tool_name>", ...args}):
Step A: Call music_sound(action="catalog") once if needed, then ONE music_batch containing: music_project(action="create", name="j4-band"), music_project(action="set_timeline", bpm=108,numerator=4,denominator=4), and 4 music_arrange(action="create_track", kind="midi") calls ("Drums", "Electric Bass", "Electric Piano", "Flute Lead").
Step B: Using the returned 4 track_ids, ONE music_batch combining all 4 music_sound(action="bind") calls (sf2.fluidr3_gm with gm.drums_standard, gm.electric_bass_finger, gm.electric_piano, gm.flute), all 4 music_arrange(action="edit_midi") calls (Drums Ch10 Kick=36/Snare=38/HH=42 across 8 bars; Bass 8 bars; Electric Piano chords + CC64 sustain events; Flute Lead melody + CC11 expression events), and all 4 music_mix(action="update") calls (balanced volume_db/pan).
Step C: ONE music_batch with music_project(action="save") and music_audition_render(action="export_wav", artifact="artifacts/j4_v1.wav", start_bar=0, end_bar=8).
Stop right after export succeeds.`;
    await withDeadline(pi.exercise(prompt1), STEP_TIMEOUT_MS, "j4_round1_timeout");
    const r1Ms = Date.now() - r1Start;
    const summary1 = (await port.invoke({ operation: "inspect_view", operation_id: "j4:r1:summary", input: { view: "summary", include_notes: true } })).result;
    const m1 = summaryMetrics(summary1);
    const wav1 = await copyArtifact("j4_v1.wav");
    proof = {
      id: "j4-round1",
      description: "4 tracks, 4 distinct presets incl Ch10 drums, CC expression, non-silent 0-clip WAV",
      verify: () => m1.track_count >= 4 && m1.distinct_presets.length >= 4 && m1.has_drum_ch10 && m1.total_notes > 0 && m1.total_cc > 0 && Boolean(wav1?.non_silent && wav1.clipped === 0),
    };
    runtime.registerProofObligations([proof]);
    const gate1 = await runtime.settle();
    assert.equal(gate1.verdict, "VERIFIED", `Round 1 failed gate: ${JSON.stringify({ m1, hasWav: Boolean(wav1) })}`);
    const p1 = snapshotProbe(pi.probe);

    // Round 2: Same protected local revision + real CC expression diff as J1
    const r2Start = Date.now();
    const prompt2 = `Round 2 (J4 Protected Local Revision). Continue in the SAME project.
1. Call music_inspect(view="track_detail") for the Flute Lead with include_notes=true, start_bar=4, end_bar=8 to inspect ONLY bars [4,8).
2. In ONE music_batch: call music_revise(action="range_replace") on ONLY "Flute Lead" for start_bar=4, end_bar=8 with a brighter higher-register climax melody AND updated CC11 expression events in [16,32), followed by music_project(action="save") and music_audition_render(action="export_wav", artifact="artifacts/j4_v2.wav", start_bar=0, end_bar=8).
Preserve Drums, Bass, Electric Piano (incl CC64), bars [0,4), bindings, mix, timeline, and j4_v1.wav.`;
    await withDeadline(pi.exercise(prompt2), STEP_TIMEOUT_MS, "j4_round2_timeout");
    const r2Ms = Date.now() - r2Start;
    const summary2 = (await port.invoke({ operation: "inspect_view", operation_id: "j4:r2:summary", input: { view: "summary", include_notes: true } })).result;
    const m2 = summaryMetrics(summary2);
    const wav2 = await copyArtifact("j4_v2.wav");

    // Extract protection_diff from either direct music_revise or music_batch step
    let protectionDiff: any;
    for (const entry of [...port.callHistory].reverse()) {
      if (entry.operation === "revise" && Array.isArray((entry.result as any)?.protection_diff)) {
        protectionDiff = (entry.result as any).protection_diff;
        break;
      }
      if (entry.operation === "batch" && Array.isArray((entry.result as any)?.steps)) {
        const step = (entry.result as any).steps.find((s: any) => Array.isArray(s?.response?.protection_diff));
        if (step) { protectionDiff = step.response.protection_diff; break; }
      }
    }
    const allScopesPassed =
      Array.isArray(protectionDiff) &&
      protectionDiff.length === 7 &&
      protectionDiff.every((s: any) => s.passed === true) &&
      /CC expression events preserved/u.test(String(protectionDiff.find((s: any) => s.kind === "expression")?.details ?? ""));
    proof = {
      id: "j4-round2",
      description: "all 7 protection scopes including real CC expression pass and distinct WAV rendered",
      verify: () => allScopesPassed && Boolean(wav2?.non_silent && wav2.clipped === 0 && wav1?.sha256 !== wav2?.sha256),
    };
    runtime.registerProofObligations([proof]);
    const gate2 = await runtime.settle();
    assert.equal(gate2.verdict, "VERIFIED", `Round 2 failed gate: ${JSON.stringify({ allScopesPassed, sameSha: wav1?.sha256 === wav2?.sha256 })}`);

    const pTotal = snapshotProbe(pi.probe);
    const r2Input = pTotal.input_tokens - p1.input_tokens;
    const r2Output = pTotal.output_tokens - p1.output_tokens;
    const r2Calls = pTotal.tool_calls.slice(p1.tool_calls.length);
    const totalMs = r1Ms + r2Ms;

    await pi.close();
    await port.close();
    await runtime.flush();
    await log.close();
    await new Promise((r) => setTimeout(r, 500));

    const residualPids = residualMusicProcessIds();
    const hostAfter = await snapshotHostPi();
    const refWritable = await countWritableReferencePiFiles();

    const report = redactSecretsAndHostPaths({
      j4_status: "PASS",
      model: { provider_id: profile.provider_id, model_id: profile.model_id },
      round1: {
        verdict: gate1.verdict,
        wall_clock_ms: r1Ms,
        input_tokens: p1.input_tokens,
        output_tokens: p1.output_tokens,
        tool_call_count: p1.tool_calls.length,
        tool_calls: p1.tool_calls,
        batch_calls: p1.batchCalls,
        metrics: m1,
        wav: wav1,
      },
      round2: {
        verdict: gate2.verdict,
        wall_clock_ms: r2Ms,
        input_tokens: r2Input,
        output_tokens: r2Output,
        tool_call_count: r2Calls.length,
        tool_calls: r2Calls,
        metrics: m2,
        protection_diff: protectionDiff,
        wav: wav2,
      },
      totals: {
        wall_clock_ms: totalMs,
        input_tokens: pTotal.input_tokens,
        output_tokens: pTotal.output_tokens,
        tool_call_count: pTotal.tool_calls.length,
        batch_calls: pTotal.batchCalls,
        batch_hit_ratio: pTotal.tool_calls.length ? Number((pTotal.batchCalls / pTotal.tool_calls.length).toFixed(4)) : 0,
        folded_tool_results: pTotal.foldedToolResults,
        saved_context_chars: pTotal.savedContextChars,
        readonly_cache_hits: pTotal.readonlyCacheHits,
        readback_skipped: pTotal.readbackSkipped,
        cache_stable_system_prefix: pTotal.cacheStableSystemPrefix,
      },
      comparisons: {
        vs_j1_total: {
          baseline: BASELINES.j1_total,
          input_tokens_reduction_pct: pctReduction(BASELINES.j1_total.input_tokens, pTotal.input_tokens),
          wall_clock_reduction_pct: pctReduction(BASELINES.j1_total.wall_clock_ms, totalMs),
          tool_calls_reduction_pct: pctReduction(BASELINES.j1_total.tool_calls, pTotal.tool_calls.length),
        },
        vs_r02_total: {
          baseline: BASELINES.r02,
          input_tokens_reduction_pct: pctReduction(BASELINES.r02.input_tokens, pTotal.input_tokens),
          wall_clock_reduction_pct: pctReduction(BASELINES.r02.wall_clock_ms, totalMs),
          tool_calls_reduction_pct: pctReduction(BASELINES.r02.tool_calls, pTotal.tool_calls.length),
        },
      },
      gates: {
        HOST_PI_SNAPSHOT_DIFF: hostBefore === hostAfter ? 0 : 1,
        REFERENCE_PI_WRITABLE_FILES: refWritable,
        NO_RESIDUAL_PROCESSES: residualPids.length === 0 ? "PASS" : `FAIL:${residualPids.length}`,
      },
      artifacts_relative: [relative(ROOT, join(OUTPUT, "j4_v1.wav")), relative(ROOT, join(OUTPUT, "j4_v2.wav"))],
    });

    await writeFile(join(OUTPUT, "j4_benchmark.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    try { await pi.close(); } catch {}
    try { await port.close(); } catch {}
    try { await runtime.flush(); } catch {}
    try { await log.close(); } catch {}
    throw err;
  }
}

main().catch((err) => {
  console.error(String(redactSecretsAndHostPaths(String(err))));
  process.exit(1);
});
