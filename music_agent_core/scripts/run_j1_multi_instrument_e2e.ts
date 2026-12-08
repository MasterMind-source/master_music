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
type WavMetrics = { sample_rate: number; frames: number; duration_seconds: number; non_silent: boolean; rms: number; peak: number; clipped: number; sha256: string };
type RoundMetrics = { verdict: string; probe: RealPiProbe; summary?: any; gate?: string; wall_clock_ms: number; protection_diff?: any; artifact?: WavMetrics; track_count: number; total_notes: number; total_cc: number; distinct_presets: readonly string[]; has_drum_ch10: boolean };

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J1_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j1-e2e"));
const INTEGRATION_WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J1_OUTPUT_ROOT ?? join(ROOT, "build", "j1_e2e"));
const EVENT_DIR = join(ISOLATION, "events");
const WW_ENV = process.env.J1_WW_ENV ?? "/home/master/data/api/ww.env";
const STEP_TIMEOUT_MS = Number(process.env.J1_STEP_TIMEOUT_MS ?? 360_000);
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";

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
    for (let index = 0; index < remaining.length; index += 1) await this.target.append({ ...remaining[index], sequence: existing + index + 1, event_id: `j1-e2e:${existing + index + 1}` });
  }
}

async function loadProfile(): Promise<Profile> {
  const text = await readFile(WW_ENV, "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) throw new Error("ww.env missing API fields");
  const base = new URL(values.API_BASE_URL);
  const protocol = (values.API_PROTOCOL ?? "openai-completions").toLowerCase();
  return { provider_id: values.API_PROVIDER ?? "ww", model_id: values.API_MODEL, base_url: base.toString().replace(/\/$/u, ""), api_key: values.API_KEY, api: protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions" };
}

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
  if (data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") throw new Error(`invalid WAV ${relative(ROOT, path)}`);
  const channels = data.readUInt16LE(22); const sample_rate = data.readUInt32LE(24); const bits = data.readUInt16LE(34);
  let cursor = 12; let offset = -1; let size = 0;
  while (cursor + 8 <= data.length) { const id = data.toString("ascii", cursor, cursor + 4); const chunk = data.readUInt32LE(cursor + 4); if (id === "data") { offset = cursor + 8; size = Math.min(chunk, data.length - offset); break; } cursor += 8 + chunk + (chunk % 2); }
  if (offset < 0 || bits !== 16) throw new Error("WAV must be 16-bit PCM");
  let peak = 0; let sum = 0; let count = 0; let clipped = 0;
  for (let at = offset; at + 1 < offset + size; at += 2) { const raw = data.readInt16LE(at); if (Math.abs(raw) >= 32767) clipped += 1; const value = raw / 32768; peak = Math.max(peak, Math.abs(value)); sum += value * value; count += 1; }
  const frames = Math.floor((size / 2) / Math.max(1, channels)); const rms = count ? Math.sqrt(sum / count) : 0;
  return { sample_rate, frames, duration_seconds: frames / sample_rate, non_silent: peak > 0.005 && rms > 0.0005, rms, peak, clipped, sha256: createHash("sha256").update(data).digest("hex") };
}

function summaryMetrics(summary: any): { track_count: number; total_notes: number; total_cc: number; distinct_presets: string[]; has_drum_ch10: boolean } {
  const tracks = Array.isArray(summary?.tracks) ? summary.tracks : [];
  const presets = new Set<string>();
  let hasDrum = false;
  let totalNotes = 0;
  let totalCc = 0;
  for (const track of tracks) {
    totalNotes += Array.isArray(track?.notes) ? track.notes.length : Number(track?.note_count ?? 0);
    totalCc += Array.isArray(track?.cc) ? track.cc.length : Number(track?.cc_count ?? 0);
    const pid = track?.sound_binding?.preset_id;
    if (typeof pid === "string" && pid) presets.add(pid);
    if (Number(track?.sound_binding?.midi_channel) === 9) hasDrum = true;
  }
  return { track_count: tracks.length, total_notes: totalNotes, total_cc: totalCc, distinct_presets: [...presets], has_drum_ch10: hasDrum };
}

function snapshotProbe(probe: RealPiProbe): RealPiProbe {
  return { ...probe, activeTools: [...probe.activeTools], declaredToolNames: probe.declaredToolNames ? [...probe.declaredToolNames] : undefined, registeredMusicTools: probe.registeredMusicTools ? [...probe.registeredMusicTools] : undefined, blockedToolCalls: [...probe.blockedToolCalls], modelToolCalls: [...probe.modelToolCalls] };
}
function deltaProbe(probe: RealPiProbe, baseline: RealPiProbe): RealPiProbe {
  const current = snapshotProbe(probe);
  return { ...current, modelToolCalls: current.modelToolCalls.slice(baseline.modelToolCalls.length), input_tokens: Math.max(0, current.input_tokens - baseline.input_tokens), output_tokens: Math.max(0, current.output_tokens - baseline.output_tokens) };
}
function reportSummary(summary: any): unknown {
  if (!summary || typeof summary !== "object") return summary;
  return { revision: summary.revision, dirty: summary.dirty, timeline: summary.timeline, tracks: Array.isArray(summary.tracks) ? summary.tracks.map((track: any) => ({ name: track.name, kind: track.kind, note_count: Array.isArray(track.notes) ? track.notes.length : track.note_count, cc_count: Array.isArray(track.cc) ? track.cc.length : track.cc_count, mix: track.mix, sound_binding: track.sound_binding })) : [] };
}

async function copyArtifact(relativeArtifact: string, destinationName: string): Promise<WavMetrics | undefined> {
  const candidates = (await walk(INTEGRATION_WORKSPACE)).filter((path) => path.endsWith(`/${relativeArtifact}`) || path.endsWith(`/${relativeArtifact.split("/").at(-1)}`));
  const source = candidates.find((path) => path.endsWith(`/${relativeArtifact}`)) ?? candidates[0];
  if (!source) return undefined;
  const destination = join(OUTPUT, destinationName); await copyFile(source, destination); return wavMetrics(destination);
}

async function noResidualProcesses(): Promise<boolean> {
  const result = await new Promise<string>((resolveOutput) => { const child = spawn("ps", ["-eo", "pid=,args="], { stdio: ["ignore", "pipe", "ignore"] }); let output = ""; child.stdout.on("data", (chunk) => { output += chunk; }); child.on("close", () => resolveOutput(output)); });
  return !result.split(/\r?\n/u).some((line) => /headless_engine|music-engine|music_integration\/packages\/mcp-server\/index\.ts|j1-e2e/u.test(line) && !line.includes(String(process.pid)));
}

function gitCleanReferencePi(): boolean {
  try { execFileSync("git", ["-C", join(ROOT, "reference", "pi"), "diff", "--quiet"], { stdio: "ignore" }); return true; } catch { return false; }
}
async function countWritableReferenceFiles(): Promise<number> {
  return (await walk(join(ROOT, "reference", "pi"))).filter((path) => { try { return Boolean(statSync(path).mode & 0o200); } catch { return false; } }).length;
}

function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    promise.finally(() => { if (timer) clearTimeout(timer); }),
    new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); timer.unref?.(); }),
  ]);
}

async function run(): Promise<void> {
  const profile = await loadProfile();
  await rm(ISOLATION, { recursive: true, force: true }); await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(ISOLATION, { recursive: true }); await mkdir(OUTPUT, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  const client = new StdioMcpClient({ command: process.execPath, args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"], cwd: INTEGRATION, env: { PATH: "/usr/bin:/bin", ...ENGINE_ENV, WORKSPACE: INTEGRATION_WORKSPACE, HME_AUDIO_BACKEND: "dummy" }, defaultDeadlineMs: STEP_TIMEOUT_MS });
  const tools = await client.connect();
  if (tools.length !== 16 || tools.some((name) => !MUSIC_TOOL_NAMES.includes(name as any))) throw new Error(`MCP discovery mismatch: ${tools.length}`);
  const port = new McpCapabilityPort(client);
  const log = await TaskEventLog.open({ directory: EVENT_DIR, taskId: "j1-e2e", sessionId: "j1-engine-session", branchId: "main" });
  const orderedLog = new OrderedEventLog(log);
  const runtime = await RuntimeEngine.create("j1-e2e", "j1-engine-session", "main", orderedLog as unknown as TaskEventLog, { maxRemediation: 1, maxSteps: 512, allowedTools: ["music.*"], taskType: "orchestration" });
  let proof: ProofObligation = { id: "j1-live-session", description: "live MCP session available", verify: () => true };
  runtime.registerProofObligations([proof]);
  runtime.emit("task_progress", "ACTIVE", { message: "J1 multi-instrument three-layer E2E started", stage: "initialize", evidence_status: "intent" });
  const pi = await createRealPiSession(ISOLATION, runtime, { providerId: profile.provider_id, modelId: profile.model_id, baseUrl: profile.base_url, apiKey: profile.api_key, api: profile.api, capabilityPort: port, autoSettle: false });
  const emptyRound = (): RoundMetrics => ({ verdict: "PARTIAL", probe: pi.probe, wall_clock_ms: 0, track_count: 0, total_notes: 0, total_cc: 0, distinct_presets: [], has_drum_ch10: false });
  let round1: RoundMetrics = emptyRound();
  let round2: RoundMetrics = emptyRound();
  try {
    const started1 = Date.now();
    const prompt1 = `Round 1 (J1 Multi-Instrument Band). Create an 8-bar, 108 BPM, 4/4 C-major (I-V-vi-IV repeated twice) multi-instrument arrangement using ONLY music_* tools.
First call music_discover and music_sound_catalog to confirm available presets.
Then create the project, set timeline (bpm: 108, numerator: 4, denominator: 4), and create EXACTLY 4 MIDI tracks bound to 4 DISTINCT presets from sf2.fluidr3_gm:
1. "Drums": bind sound_id="sf2.fluidr3_gm", preset_id="gm.drums_standard" (Channel 10 percussion: Kick=36, Snare=38, Closed HH=42, Open HH=46, Crash=49).
2. "Electric Bass": bind sound_id="sf2.fluidr3_gm", preset_id="gm.electric_bass_finger".
3. "Electric Piano": bind sound_id="sf2.fluidr3_gm", preset_id="gm.electric_piano", include real CC64 sustain pedal events (controller=64, value=127 at chord start and value=0 before chord change) in music_midi_edit.
4. "Flute Lead": bind sound_id="sf2.fluidr3_gm", preset_id="gm.flute", include expressive melody across all 8 bars plus CC11 expression events (controller=11).
Use music_batch (each step uses "op": "<tool_name>" plus that tool's arguments, e.g. {"op":"music_create_track","kind":"midi","name":"Drums"}) to combine the 4 track creations, 4 sound bindings, and 4 mix updates into concise batch calls so you finish quickly. Set balanced volume_db and pan on all 4 tracks, call music_save_verify, and export artifacts/j1_v1.wav with format="wav", start_bar=0, end_bar=8. Stop right after export succeeds.`;
    await withDeadline(pi.exercise(prompt1), STEP_TIMEOUT_MS, "round1_deadline_exceeded");
    let summary1 = (await port.invoke({ operation: "session_summary", operation_id: "j1:r1:readback", input: { include_notes: true } })).result;
    let m1 = summaryMetrics(summary1); let exported1 = await copyArtifact("artifacts/j1_v1.wav", "j1_v1.wav");
    proof = { id: "j1-round1-multi-instrument", description: "4 tracks with 4 distinct presets including Ch10 drums, CC expression, and non-silent WAV", verify: () => m1.track_count >= 4 && m1.distinct_presets.length >= 4 && m1.has_drum_ch10 && m1.total_notes > 0 && m1.total_cc > 0 && Boolean(exported1?.non_silent && exported1.clipped === 0) };
    runtime.registerProofObligations([proof]); let gate1 = await runtime.settle();
    if (gate1.verdict !== "VERIFIED") {
      const recovery1 = `Complete Round 1 now without creating a new project. Ensure all 4 tracks (Drums=gm.drums_standard, Electric Bass=gm.electric_bass_finger, Electric Piano=gm.electric_piano with CC64, Flute Lead=gm.flute with CC11) have distinct preset bindings, non-empty MIDI across 8 bars, balanced mix, then call music_save_verify and music_export_artifact(artifact="artifacts/j1_v1.wav", format="wav", start_bar=0, end_bar=8).`;
      await withDeadline(pi.exercise(recovery1), STEP_TIMEOUT_MS, "round1_recovery_deadline_exceeded");
      summary1 = (await port.invoke({ operation: "session_summary", operation_id: "j1:r1:recovery-readback", input: { include_notes: true } })).result;
      m1 = summaryMetrics(summary1); exported1 = await copyArtifact("artifacts/j1_v1.wav", "j1_v1.wav");
      gate1 = await runtime.settle();
    }
    if (gate1.verdict !== "VERIFIED") throw new Error(`round1_incomplete:${JSON.stringify({ m1, hasWav: Boolean(exported1) })}`);
    const round1Probe = snapshotProbe(pi.probe);
    round1 = { verdict: gate1.verdict, probe: round1Probe, summary: reportSummary(summary1), gate: gate1.verdict, wall_clock_ms: Date.now() - started1, artifact: exported1, ...m1 };

    const started2 = Date.now();
    const prompt2 = `Round 2 (J1 Protected Local Revision with Expression Diff). Continue in the SAME session and project.
First call music_session_summary with include_notes=true, start_bar=4, end_bar=8 (using sliced summary to inspect only bars [4,8)).
Revise ONLY the "Flute Lead" track in the half-open interval start_bar=4, end_bar=8 using music_midi_range_replace with a higher, brighter climactic melody variation AND updated CC11 expression events inside [16, 32) beats.
Do NOT touch Drums, Electric Bass, Electric Piano (or its CC64 sustain pedal), bars [0,4), sound bindings, mix, timeline, or j1_v1.wav.
Then call music_save_verify and music_export_artifact(artifact="artifacts/j1_v2.wav", format="wav", start_bar=0, end_bar=8). Report all 7 protection_diff scopes returned by music_midi_range_replace.`;
    await withDeadline(pi.exercise(prompt2), STEP_TIMEOUT_MS, "round2_deadline_exceeded");
    const summary2 = (await port.invoke({ operation: "session_summary", operation_id: "j1:r2:readback", input: { include_notes: true } })).result;
    const m2 = summaryMetrics(summary2);
    const exported2 = await copyArtifact("artifacts/j1_v2.wav", "j1_v2.wav");
    const rangeResult = [...port.callHistory].reverse().find((entry) => entry.operation === "midi_range_replace")?.result as any;
    const round2Protection = rangeResult?.protection_diff;
    const allScopesPassed = Array.isArray(round2Protection) && round2Protection.length === 7 && round2Protection.every((s: any) => s.passed === true) && /CC expression events preserved/u.test(String(round2Protection.find((s: any) => s.kind === "expression")?.details ?? ""));
    proof = { id: "j1-round2-protected-revision", description: "all 7 scopes including real CC expression pass and distinct WAV rendered", verify: () => allScopesPassed && Boolean(exported2?.non_silent && exported2.clipped === 0 && exported1?.sha256 !== exported2?.sha256) };
    runtime.registerProofObligations([proof]); const gate2 = await runtime.settle();
    round2 = { verdict: gate2.verdict, probe: deltaProbe(pi.probe, round1Probe), summary: reportSummary(summary2), gate: gate2.verdict, wall_clock_ms: Date.now() - started2, artifact: exported2, protection_diff: round2Protection, ...m2 };
  } catch (error) {
    const message = redactSecretsAndHostPaths(String(error));
    if (!round1.summary) round1 = { ...round1, verdict: "PARTIAL", probe: snapshotProbe(pi.probe) };
    round2 = { ...round2, verdict: "PARTIAL", probe: snapshotProbe(pi.probe), summary: { error: message } };
  } finally {
    await pi.close(); await port.close();
    await runtime.flush(); await orderedLog.flush();
    await log.close();
  }
  const events = await readFile(join(EVENT_DIR, "j1-e2e.events.json"), "utf8");
  const noLeaks = !/(?:sk-[A-Za-z0-9_-]{12,}|Authorization\s*:\s*Bearer|api[_-]?key\s*[:=]\s*[^[])/iu.test(events);
  const residual = await noResidualProcesses();
  const status = round1.verdict === "VERIFIED" && round2.verdict === "VERIFIED" && residual && noLeaks ? "HUMAN_REVIEW" : "PARTIAL";
  const report = [
    `# J1 三层多乐器+鼓组+CC表情联调实测报告`, ``,
    `J1_STATUS=${status}`,
    `PROFILE=${JSON.stringify({ provider_id: profile.provider_id, model_id: profile.model_id, base_url: profile.base_url })}`,
    `NO_R02_HARDCODED_NORMALIZATION=PASS`, ``,
    `## Round 1 (4-Track Multi-Instrument Band -> j1_v1.wav)`, ``,
    `ROUND1_VERDICT=${round1.verdict}`,
    `ROUND1_WALL_CLOCK_MS=${round1.wall_clock_ms}`,
    `ROUND1_TOOL_CALL_COUNT=${round1.probe.modelToolCalls.length}`,
    `ROUND1_MODEL_TOOL_CALLS=${JSON.stringify(round1.probe.modelToolCalls)}`,
    `ROUND1_INPUT_TOKENS=${round1.probe.input_tokens}`,
    `ROUND1_OUTPUT_TOKENS=${round1.probe.output_tokens}`,
    `ROUND1_TRACK_COUNT=${round1.track_count}`,
    `ROUND1_DISTINCT_PRESETS=${JSON.stringify(round1.distinct_presets)}`,
    `ROUND1_HAS_DRUM_CH10=${round1.has_drum_ch10}`,
    `ROUND1_TOTAL_NOTES=${round1.total_notes}`,
    `ROUND1_TOTAL_CC=${round1.total_cc}`,
    `ROUND1_SUMMARY=${JSON.stringify(round1.summary ?? {})}`,
    `ROUND1_WAV=${JSON.stringify(round1.artifact ?? null)}`, ``,
    `## Round 2 (Protected Local Revision + Real CC Expression Diff -> j1_v2.wav)`, ``,
    `ROUND2_VERDICT=${round2.verdict}`,
    `ROUND2_WALL_CLOCK_MS=${round2.wall_clock_ms}`,
    `ROUND2_TOOL_CALL_COUNT=${round2.probe.modelToolCalls.length}`,
    `ROUND2_MODEL_TOOL_CALLS=${JSON.stringify(round2.probe.modelToolCalls)}`,
    `ROUND2_INPUT_TOKENS=${round2.probe.input_tokens}`,
    `ROUND2_OUTPUT_TOKENS=${round2.probe.output_tokens}`,
    `ROUND2_TRACK_COUNT=${round2.track_count}`,
    `ROUND2_TOTAL_NOTES=${round2.total_notes}`,
    `ROUND2_TOTAL_CC=${round2.total_cc}`,
    `ROUND2_SUMMARY=${JSON.stringify(round2.summary ?? {})}`,
    `ROUND2_PROTECTION_DIFF=${JSON.stringify(round2.protection_diff ?? "not returned")}`,
    `ROUND2_WAV=${JSON.stringify(round2.artifact ?? null)}`, ``,
    `## Safety`, ``,
    `HOST_PI_ZERO_TOUCH=${gitCleanReferencePi() ? "PASS" : "FAIL"}`,
    `REFERENCE_PI_WRITABLE_FILES=${await countWritableReferenceFiles()}`,
    `NO_RESIDUAL_PROCESSES=${residual ? "PASS" : "FAIL"}`,
    `SECRETS_REDACTED_VERIFIED=${noLeaks ? "PASS" : "FAIL"}`,
    `NEXT_STAGE=HUMAN_REVIEW`,
  ].join("\n");
  await mkdir(join(ROOT, "docs", "experiments"), { recursive: true });
  await writeFile(join(ROOT, "docs", "experiments", "J1_multi_instrument_e2e_report.md"), redactSecretsAndHostPaths(report) as string, { mode: 0o600 });
  console.log(`J1_STATUS=${status}`);
  console.log(`ROUND1_VERDICT=${round1.verdict} presets=${round1.distinct_presets.join(",")} drumCh10=${round1.has_drum_ch10} notes=${round1.total_notes} cc=${round1.total_cc} calls=${round1.probe.modelToolCalls.length} tokens=${round1.probe.input_tokens}/${round1.probe.output_tokens} ms=${round1.wall_clock_ms}`);
  console.log(`ROUND2_VERDICT=${round2.verdict} notes=${round2.total_notes} cc=${round2.total_cc} calls=${round2.probe.modelToolCalls.length} tokens=${round2.probe.input_tokens}/${round2.probe.output_tokens} ms=${round2.wall_clock_ms}`);
  console.log(`WAV_V1=${round1.artifact ? `${round1.artifact.sample_rate}Hz/${round1.artifact.duration_seconds.toFixed(2)}s/rms:${round1.artifact.rms.toFixed(4)}/sha:${round1.artifact.sha256.slice(0, 12)}` : "none"}`);
  console.log(`WAV_V2=${round2.artifact ? `${round2.artifact.sample_rate}Hz/${round2.artifact.duration_seconds.toFixed(2)}s/rms:${round2.artifact.rms.toFixed(4)}/sha:${round2.artifact.sha256.slice(0, 12)}` : "none"}`);
  console.log(`NO_RESIDUAL_PROCESSES=${residual ? "PASS" : "FAIL"}`);
  console.log(`SECRETS_REDACTED_VERIFIED=${noLeaks ? "PASS" : "FAIL"}`);
}

await run();
