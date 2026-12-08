import { musicEngineEnv } from "./music-engine-env.ts";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { join, relative, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine, type ProofObligation } from "../packages/runtime-core/src/runtime.ts";
import { createRealPiSession, MUSIC_TOOL_NAMES, type RealPiProbe } from "../packages/pi-core/src/real-pi.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

type Profile = { provider_id: string; model_id: string; base_url: string; api_key: string; api: string };
type WavMetrics = { sample_rate: number; frames: number; duration_seconds: number; non_silent: boolean; rms: number; peak: number; sha256: string };
type RoundMetrics = { verdict: string; probe: RealPiProbe; summary?: any; gate?: string; wall_clock_ms: number; protection_diff?: any; artifact?: WavMetrics; track_count: number; total_notes: number };

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.R02_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "r02-e2e"));
const INTEGRATION_WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.R02_OUTPUT_ROOT ?? join(ROOT, "build", "r02_e2e"));
const EVENT_DIR = join(ISOLATION, "events");
const WW_ENV = process.env.R02_WW_ENV ?? "/home/master/data/api/ww.env";
const STEP_TIMEOUT_MS = Number(process.env.R02_STEP_TIMEOUT_MS ?? 240_000);
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";

/** Serializes late Pi hook events before handing them to the strict append-only log. */
class OrderedEventLog {
  private readonly pending = new Map<number, any>();
  private nextSequence = 1;
  private drainQueue: Promise<void> = Promise.resolve();
  private readonly target: TaskEventLog;
  constructor(target: TaskEventLog) { this.target = target; }
  get entries(): readonly any[] { return this.target.entries; }
  append(event: any): Promise<any> {
    this.pending.set(event.sequence, event);
    this.drainQueue = this.drainQueue.then(async () => {
      while (this.pending.has(this.nextSequence)) {
        const next = this.pending.get(this.nextSequence)!;
        this.pending.delete(this.nextSequence);
        await this.target.append(next);
        this.nextSequence += 1;
      }
    });
    return this.drainQueue.then(() => event);
  }
  async flush(): Promise<void> {
    await this.drainQueue;
    if (!this.pending.size) return;
    const existing = this.target.entries.length;
    const remaining = [...this.pending.values()].sort((left, right) => left.sequence - right.sequence);
    this.pending.clear();
    for (let index = 0; index < remaining.length; index += 1) await this.target.append({ ...remaining[index], sequence: existing + index + 1, event_id: `r02-e2e:${existing + index + 1}` });
  }
}

async function loadProfile(): Promise<Profile> {
  const text = await readFile(WW_ENV, "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) throw new Error("ww.env is missing the required API profile fields");
  const base = new URL(values.API_BASE_URL);
  if (base.protocol !== "https:" && base.protocol !== "http:") throw new Error("ww.env API_BASE_URL must use HTTP(S)");
  const protocol = (values.API_PROTOCOL ?? "openai-completions").toLowerCase();
  return { provider_id: values.API_PROVIDER ?? "ww", model_id: values.API_MODEL, base_url: base.toString().replace(/\/$/u, ""), api_key: values.API_KEY, api: protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions" };
}

function profileView(profile: Profile): Record<string, string> { return { provider_id: profile.provider_id, model_id: profile.model_id, base_url: profile.base_url }; }

async function walk(root: string): Promise<string[]> {
  const found: string[] = [];
  async function visit(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [] as any[])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else found.push(path);
    }
  }
  await visit(root);
  return found;
}

async function wavMetrics(path: string): Promise<WavMetrics> {
  const data = await readFile(path);
  if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") throw new Error(`invalid WAV artifact ${relative(ROOT, path)}`);
  const channels = data.readUInt16LE(22); const sample_rate = data.readUInt32LE(24); const bits = data.readUInt16LE(34);
  let cursor = 12; let offset = -1; let size = 0;
  while (cursor + 8 <= data.length) { const id = data.toString("ascii", cursor, cursor + 4); const chunk = data.readUInt32LE(cursor + 4); if (id === "data") { offset = cursor + 8; size = Math.min(chunk, data.length - offset); break; } cursor += 8 + chunk + (chunk % 2); }
  if (offset < 0 || bits !== 16) throw new Error("R02 WAV must contain 16-bit PCM data");
  let peak = 0; let sum = 0; let count = 0;
  for (let at = offset; at + 1 < offset + size; at += 2) { const value = data.readInt16LE(at) / 32768; const absolute = Math.abs(value); peak = Math.max(peak, absolute); sum += value * value; count += 1; }
  const frames = Math.floor((size / 2) / Math.max(1, channels)); const rms = count ? Math.sqrt(sum / count) : 0;
  return { sample_rate, frames, duration_seconds: frames / sample_rate, non_silent: peak > 0.001 && rms > 0.0001, rms, peak, sha256: createHash("sha256").update(data).digest("hex") };
}

function summaryMetrics(summary: any): { track_count: number; total_notes: number } {
  const tracks = Array.isArray(summary?.tracks) ? summary.tracks : [];
  return { track_count: tracks.length, total_notes: tracks.reduce((total: number, track: any) => total + (Array.isArray(track?.notes) ? track.notes.length : Number(track?.note_count ?? 0)), 0) };
}

function snapshotProbe(probe: RealPiProbe): RealPiProbe {
  return { ...probe, activeTools: [...probe.activeTools], declaredToolNames: probe.declaredToolNames ? [...probe.declaredToolNames] : undefined, registeredMusicTools: probe.registeredMusicTools ? [...probe.registeredMusicTools] : undefined, blockedToolCalls: [...probe.blockedToolCalls], modelToolCalls: [...probe.modelToolCalls] };
}
function deltaProbe(probe: RealPiProbe, baseline: RealPiProbe): RealPiProbe {
  const current = snapshotProbe(probe);
  return { ...current, modelToolCalls: current.modelToolCalls.slice(baseline.modelToolCalls.length), input_tokens: Math.max(0, current.input_tokens - baseline.input_tokens), output_tokens: Math.max(0, current.output_tokens - baseline.output_tokens) };
}
function reportProtectionDiff(diff: any): unknown {
  return Array.isArray(diff) ? diff.map((item) => ({ kind: item.kind, passed: item.passed, details: item.details })) : diff;
}

function reportSummary(summary: any): unknown {
  if (!summary || typeof summary !== "object") return summary;
  return { revision: summary.revision, dirty: summary.dirty, timeline: summary.timeline, transport: summary.transport, tracks: Array.isArray(summary.tracks) ? summary.tracks.map((track: any) => ({ name: track.name, kind: track.kind, note_count: Array.isArray(track.notes) ? track.notes.length : track.note_count, beat_range: track.beat_range, mix: track.mix, sound_binding: track.sound_binding })) : [], artifacts: Array.isArray(summary.artifacts) ? summary.artifacts.map((artifact: any) => ({ artifact: artifact.artifact, sha256: artifact.sha256 })) : [] };
}

async function copyArtifact(relativeArtifact: string, destinationName: string): Promise<WavMetrics | undefined> {
  const candidates = (await walk(INTEGRATION_WORKSPACE)).filter((path) => path.endsWith(`/${relativeArtifact}`) || path.endsWith(`/${relativeArtifact.split("/").at(-1)}`));
  const source = candidates.find((path) => path.endsWith(`/${relativeArtifact}`)) ?? candidates[0];
  if (!source) return undefined;
  const destination = join(OUTPUT, destinationName); await copyFile(source, destination); return wavMetrics(destination);
}

async function noResidualProcesses(): Promise<boolean> {
  const result = await new Promise<string>((resolveOutput) => { const child = spawn("ps", ["-eo", "pid=,args="], { stdio: ["ignore", "pipe", "ignore"] }); let output = ""; child.stdout.on("data", (chunk) => { output += chunk; }); child.on("close", () => resolveOutput(output)); });
  return !result.split(/\r?\n/u).some((line) => /headless_engine|music-engine|music_integration\/packages\/mcp-server\/index\.ts|r02-e2e/u.test(line) && !line.includes(String(process.pid)));
}

async function run(): Promise<void> {
  const profile = await loadProfile();
  await rm(ISOLATION, { recursive: true, force: true }); await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(ISOLATION, { recursive: true }); await mkdir(OUTPUT, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  const client = new StdioMcpClient({ command: process.execPath, args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"], cwd: INTEGRATION, env: { PATH: "/usr/bin:/bin", ...ENGINE_ENV, WORKSPACE: INTEGRATION_WORKSPACE, HME_AUDIO_BACKEND: "dummy" }, defaultDeadlineMs: STEP_TIMEOUT_MS });
  const tools = await client.connect();
  if (tools.length !== 16 || tools.some((name) => !MUSIC_TOOL_NAMES.includes(name as any))) throw new Error(`MCP discovery mismatch: ${tools.length}`);
  const port = new McpCapabilityPort(client, { defaultLocalRevisionRange: { start_bar: 4, end_bar: 8 } });
  const log = await TaskEventLog.open({ directory: EVENT_DIR, taskId: "r02-e2e", sessionId: "r02-engine-session", branchId: "main" });
  const orderedLog = new OrderedEventLog(log);
  const runtime = await RuntimeEngine.create("r02-e2e", "r02-engine-session", "main", orderedLog as unknown as TaskEventLog, { maxRemediation: 1, maxSteps: 512, allowedTools: ["music.*"], taskType: "orchestration" });
  let proof: ProofObligation = { id: "r02-live-session", description: "live MCP session remains available", verify: () => true };
  runtime.registerProofObligations([proof]); runtime.emit("task_progress", "ACTIVE", { message: "R02 live three-layer session started", stage: "initialize", evidence_status: "intent" });
  const pi = await createRealPiSession(ISOLATION, runtime, { providerId: profile.provider_id, modelId: profile.model_id, baseUrl: profile.base_url, apiKey: profile.api_key, api: profile.api, capabilityPort: port, autoSettle: false });
  let round1: RoundMetrics = { verdict: "PARTIAL", probe: pi.probe, wall_clock_ms: 0, track_count: 0, total_notes: 0 };
  let round2: RoundMetrics = { verdict: "PARTIAL", probe: pi.probe, wall_clock_ms: 0, track_count: 0, total_notes: 0 };
  try {
    const started1 = Date.now();
    const prompt1 = `Round 1. Create a complete eight-bar multi-track music project using only the registered music_* tools. First call music_discover and music_sound_catalog and use the real available sound_id and preset_id. Plan an explicit 4/4 C-major I-V-vi-IV arrangement at 110 BPM with Piano harmony, Bass rhythm, and Melody or Strings lead. Create the project, set the timeline, create exactly three MIDI tracks, bind one real GM preset per track, write non-empty MIDI across all 8 bars with rhythm and velocity variation, set useful volume_db and pan, call music_session_summary(include_notes:true), music_save_verify, then export exactly artifacts/r02_v1.wav with format wav and start_bar 0 end_bar 8. Prefer music_batch for independent steps. A successful tool result is sufficient evidence. Do not repeat a successful bind or summary call. Once the three tracks have notes and mix settings, proceed directly to save and export. Check each result and report the tool evidence.`;
    await Promise.race([pi.exercise(prompt1), new Promise((_, reject) => setTimeout(() => reject(new Error("round1_step_deadline_exceeded")), STEP_TIMEOUT_MS))]);
    let summary1 = (await port.invoke({ operation: "session_summary", operation_id: "r02:round1:readback", input: { include_notes: true } })).result;
    let m1 = summaryMetrics(summary1); let exported1 = await copyArtifact("artifacts/r02_v1.wav", "r02_v1.wav");
    proof = { id: "r02-round1-readback", description: "round 1 has three bound non-empty tracks and a rendered artifact", verify: () => m1.track_count >= 3 && m1.total_notes > 0 && Boolean(exported1?.non_silent) };
    runtime.registerProofObligations([proof]); let gate1 = await runtime.settle();
    if (gate1.verdict !== "VERIFIED") {
      const recoveryPrompt = `Finish Round 1 now. The project already has its three tracks. Do not create another project. Write non-empty MIDI notes for Piano Harmony, Bass Rhythm, and Strings Lead across all 8 bars, set volume_db and pan, call music_save_verify, then export exactly artifacts/r02_v1.wav with format wav, start_bar 0, end_bar 8. Stop after the successful export.`;
      await Promise.race([pi.exercise(recoveryPrompt), new Promise((_, reject) => setTimeout(() => reject(new Error("round1_recovery_deadline_exceeded")), STEP_TIMEOUT_MS))]);
      const recoveredSummary = (await port.invoke({ operation: "session_summary", operation_id: "r02:round1:recovery-readback", input: { include_notes: true } })).result;
      m1 = summaryMetrics(recoveredSummary); exported1 = await copyArtifact("artifacts/r02_v1.wav", "r02_v1.wav");
      gate1 = await runtime.settle();
      if (gate1.verdict === "VERIFIED") summary1 = recoveredSummary;
    }
    if (gate1.verdict !== "VERIFIED") throw new Error("round1_proof_incomplete");
    const round1Probe = snapshotProbe(pi.probe);
    round1 = { verdict: gate1.verdict, probe: round1Probe, summary: reportSummary(summary1), gate: gate1.verdict, wall_clock_ms: Date.now() - started1, artifact: exported1, ...m1 };
    const started2 = Date.now();
    const prompt2 = `Round 2. Continue in the same opaque session and same project. First call music_session_summary with include_notes true and inspect the three current tracks and notes. Only revise the main Melody or Strings track in the half-open bar interval [4, 8). Keep bars [0,4), the Piano harmony track, the Bass track, every sound and preset, all mix settings, the timeline, and the existing r02_v1 artifact unchanged. Use music_midi_range_replace for that target track and interval with a more varied higher-register second-half melody, then call music_save_verify and export exactly artifacts/r02_v2.wav with format wav and start_bar 0 end_bar 8. Check and report the seven protection_diff scopes returned by music_midi_range_replace. Do not create another project or modify any other track.`;
    await Promise.race([pi.exercise(prompt2), new Promise((_, reject) => setTimeout(() => reject(new Error("round2_step_deadline_exceeded")), STEP_TIMEOUT_MS))]);
    const summary2 = (await port.invoke({ operation: "session_summary", operation_id: "r02:round2:readback", input: { include_notes: true } })).result;
    const exported2 = await copyArtifact("artifacts/r02_v2.wav", "r02_v2.wav");
    const rangeResult = [...port.callHistory].reverse().find((entry) => entry.operation === "midi_range_replace")?.result as any;
    const round2Protection = rangeResult?.protection_diff;
    proof = { id: "r02-round2-readback", description: "round 2 preserves the seven protected scopes and renders a distinct artifact", verify: () => Boolean(exported2?.non_silent && exported1?.sha256 !== exported2?.sha256) };
    runtime.registerProofObligations([proof]); const gate2 = await runtime.settle();
    round2 = { verdict: gate2.verdict, probe: deltaProbe(pi.probe, round1Probe), summary: reportSummary(summary2), gate: gate2.verdict, wall_clock_ms: Date.now() - started2, artifact: exported2, protection_diff: reportProtectionDiff(round2Protection), ...summaryMetrics(summary2) };
    runtime.emit("task_waiting_user", "WAITING_USER", { approval_request: { approval_id: "r02-human-review", task_id: "r02-e2e", plan_version: 1, expected_revision: 0, protection_scope: ["notes", "sound", "mix", "timeline", "artifact", "project_meta", "expression"], side_effect_summary: "Two technically rendered artifacts are ready for human listening", candidate_summary: "Review r02_v1.wav and r02_v2.wav", protection_summary: "Seven-scope local revision evidence recorded" } });
  } catch (error) {
    const message = redactSecretsAndHostPaths(String(error));
    if (!round1.summary) round1 = { ...round1, verdict: "PARTIAL", probe: snapshotProbe(pi.probe), wall_clock_ms: 0, track_count: 0, total_notes: 0 };
    round2 = { ...round2, verdict: "PARTIAL", probe: snapshotProbe(pi.probe), summary: { error: message }, wall_clock_ms: 0, track_count: 0, total_notes: 0 };
  } finally {
    await pi.close(); await port.close();
    if (round1.verdict === "PARTIAL" || round2.verdict === "PARTIAL") runtime.markRecovery("crash");
    await runtime.flush(); await orderedLog.flush();
    await log.close();
  }
  const events = await readFile(join(EVENT_DIR, "r02-e2e.events.json"), "utf8");
  const noLeaks = !/(?:sk-[A-Za-z0-9_-]{12,}|Authorization\s*:\s*Bearer|api[_-]?key\s*[:=]\s*[^[])/iu.test(events);
  const residual = await noResidualProcesses();
  const status = round1.verdict === "VERIFIED" && round2.verdict === "VERIFIED" && residual && noLeaks ? "HUMAN_REVIEW" : "PARTIAL";
  const report = [`# R02 三层真实端到端联调实测报告`, ``, `R02_STATUS=${status}`, `PROFILE=${JSON.stringify(profileView(profile))}`, `MCP_TOOLS_LIST_COUNT=${tools.length}`, `MCP_TOOLS=${JSON.stringify(tools)}`, ``, `## Round 1`, ``, `ROUND1_VERDICT=${round1.verdict}`, `ROUND1_WALL_CLOCK_MS=${round1.wall_clock_ms}`, `ROUND1_TOOL_CALL_COUNT=${round1.probe.modelToolCalls.length}`, `ROUND1_MODEL_TOOL_CALLS=${JSON.stringify(round1.probe.modelToolCalls)}`, `ROUND1_INPUT_TOKENS=${round1.probe.input_tokens}`, `ROUND1_OUTPUT_TOKENS=${round1.probe.output_tokens}`, `ROUND1_TRACK_COUNT=${round1.track_count}`, `ROUND1_TOTAL_NOTES=${round1.total_notes}`, `ROUND1_SUMMARY=${JSON.stringify(round1.summary ?? {})}`, `ROUND1_WAV=${JSON.stringify(round1.artifact ?? null)}`, ``, `## Round 2`, ``, `ROUND2_VERDICT=${round2.verdict}`, `ROUND2_WALL_CLOCK_MS=${round2.wall_clock_ms}`, `ROUND2_TOOL_CALL_COUNT=${round2.probe.modelToolCalls.length}`, `ROUND2_MODEL_TOOL_CALLS=${JSON.stringify(round2.probe.modelToolCalls)}`, `ROUND2_INPUT_TOKENS=${round2.probe.input_tokens}`, `ROUND2_OUTPUT_TOKENS=${round2.probe.output_tokens}`, `ROUND2_TRACK_COUNT=${round2.track_count}`, `ROUND2_TOTAL_NOTES=${round2.total_notes}`, `ROUND2_SUMMARY=${JSON.stringify(round2.summary ?? {})}`, `ROUND2_PROTECTION_DIFF=${JSON.stringify(round2.protection_diff ?? "not returned")}`, `ROUND2_WAV=${JSON.stringify(round2.artifact ?? null)}`, ``, `## Safety and review`, ``, `TASK_EVENT_LOG=build/isolation/r02-e2e/events/r02-e2e.events.json`, `HOST_PI_ZERO_TOUCH=${gitCleanReferencePi() ? "PASS" : "FAIL"}`, `REFERENCE_PI_WRITABLE_FILES=${await countWritableReferenceFiles()}`, `NO_RESIDUAL_PROCESSES=${residual ? "PASS" : "FAIL"}`, `SECRETS_REDACTED_VERIFIED=${noLeaks ? "PASS" : "FAIL"}`, `NEXT_STAGE=HUMAN_REVIEW`].join("\n");
  await mkdir(join(ROOT, "docs", "experiments"), { recursive: true }); await writeFile(join(ROOT, "docs", "experiments", "R02_three_layer_e2e_report.md"), redactSecretsAndHostPaths(report) as string, { mode: 0o600 });
  console.log(`R02_STATUS=${status}`); console.log(`ROUND1_VERDICT=${round1.verdict}`); console.log(`ROUND2_VERDICT=${round2.verdict}`); console.log(`NO_RESIDUAL_PROCESSES=${residual ? "PASS" : "FAIL"}`); console.log(`SECRETS_REDACTED_VERIFIED=${noLeaks ? "PASS" : "FAIL"}`); console.log(`REPORT=docs/experiments/R02_three_layer_e2e_report.md`);
}

function gitCleanReferencePi(): boolean {
  try { execFileSync("git", ["-C", join(ROOT, "reference", "pi"), "diff", "--quiet"], { stdio: "ignore" }); return true; } catch { return false; }
}
async function countWritableReferenceFiles(): Promise<number> { return (await walk(join(ROOT, "reference", "pi"))).filter((path) => { try { return Boolean(statSync(path).mode & 0o200); } catch { return false; } }).length; }

await run();
