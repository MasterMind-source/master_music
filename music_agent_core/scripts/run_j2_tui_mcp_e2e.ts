import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J2_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j2-e2e"));
const OUTPUT = resolve(process.env.J2_OUTPUT_ROOT ?? join(ROOT, "build", "j2_e2e"));
const WW_ENV = process.env.J2_WW_ENV ?? "/home/master/data/api/ww.env";
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";

type WavMetrics = {
  sample_rate: number;
  channels: number;
  frames: number;
  duration_seconds: number;
  non_silent: boolean;
  rms: number;
  peak: number;
  clipped: number;
  sha256: string;
};

async function readSecretKeys(path: string): Promise<string[]> {
  try {
    const raw = await readFile(path, "utf8");
    const keys: string[] = [];
    for (const line of raw.split(/\r?\n/u)) {
      const m = /^\s*API_KEY\s*=\s*(.*?)\s*$/u.exec(line);
      if (m) keys.push(m[1]!.replace(/^['"]|['"]$/gu, ""));
    }
    return keys.filter((k) => k.length >= 8);
  } catch {
    return [];
  }
}

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        for (const entry of (await readdir(target)).sort()) await walk(join(target, entry));
      } else {
        lines.push(`${target}:${st.size}:${Math.trunc(st.mtimeMs)}`);
      }
    } catch {
      lines.push(`${target}:MISSING`);
    }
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
  const buf = await readFile(filePath);
  assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF", "invalid WAV header");
  assert.equal(buf.subarray(8, 12).toString("ascii"), "WAVE", "invalid WAVE header");
  let offset = 12;
  let sampleRate = 0;
  let channels = 0;
  let bitsPerSample = 0;
  let audioFormat = 0;
  let dataStart = 0;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.subarray(offset, offset + 4).toString("ascii");
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      audioFormat = buf.readUInt16LE(body);
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bitsPerSample = buf.readUInt16LE(body + 14);
    } else if (id === "data") {
      dataStart = body;
      dataSize = size;
    }
    offset = body + size + (size % 2);
  }
  assert.ok(sampleRate > 0 && channels > 0 && dataSize > 0, "incomplete WAV chunks");
  const bytesPerSample = bitsPerSample / 8;
  const totalSamples = Math.floor(dataSize / bytesPerSample);
  const frames = Math.floor(totalSamples / channels);
  let sumSq = 0;
  let peak = 0;
  let clipped = 0;
  for (let i = 0; i < totalSamples; i += 1) {
    const pos = dataStart + i * bytesPerSample;
    let s = 0;
    if (audioFormat === 3 && bitsPerSample === 32) s = buf.readFloatLE(pos);
    else if (bitsPerSample === 16) s = buf.readInt16LE(pos) / 32768;
    else if (bitsPerSample === 24) {
      let v = buf[pos]! | (buf[pos + 1]! << 8) | (buf[pos + 2]! << 16);
      if (v & 0x800000) v |= ~0xffffff;
      s = v / 8388608;
    } else if (bitsPerSample === 32) s = buf.readInt32LE(pos) / 2147483648;
    const abs = Math.abs(s);
    if (abs > peak) peak = abs;
    if (abs >= 0.9999) clipped += 1;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
  return {
    sample_rate: sampleRate,
    channels,
    frames,
    duration_seconds: Number((frames / sampleRate).toFixed(3)),
    non_silent: rms > 1e-4,
    rms: Number(rms.toFixed(6)),
    peak: Number(peak.toFixed(6)),
    clipped,
    sha256: createHash("sha256").update(buf).digest("hex"),
  };
}

function runTuiCommand(
  args: string[],
  inputLines: string[],
  envOverrides: NodeJS.ProcessEnv = {},
  timeoutMs = 300_000,
): Promise<{ code: number | null; stdout: string; stderr: string; elapsed_ms: number }> {
  const startedAt = Date.now();
  return new Promise((resolvePromise, reject) => {
    const child = spawn("bash", ["scripts/music_tui.sh", ...args], {
      cwd: ROOT,
      env: { ...process.env, ...envOverrides },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      reject(new Error(`TUI timed out after ${timeoutMs}ms\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`));
    }, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.once("error", (err) => { clearTimeout(timer); reject(err); });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr, elapsed_ms: Date.now() - startedAt });
    });
    child.stdin.end(`${inputLines.join("\n")}\n`);
  });
}

async function main(): Promise<void> {
  const hostBefore = await snapshotHostPi();
  const secrets = await readSecretKeys(WW_ENV);
  await rm(ISOLATION, { recursive: true, force: true });
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(ISOLATION, { recursive: true });
  await mkdir(OUTPUT, { recursive: true });

  // Scenario B1: JACK unavailable -> fast auto-fallback to Dummy
  const fallbackIso = join(ISOLATION, "b1-jack-fallback");
  const emptyXdg = await mkdtemp(join(tmpdir(), "j2-empty-xdg-"));
  const b1 = await runTuiCommand(
    ["--mode", "mcp", "--backend", "jack", "--task", "j2-jack-fallback", "--width", "90", "--isolation-root", fallbackIso],
    ["/audition play", "/quit"],
    { XDG_RUNTIME_DIR: emptyXdg },
    30_000,
  );
  assert.equal(b1.code, 0, `B1 failed: ${b1.stderr}`);
  assert.match(b1.stdout, /JACK\/PipeWire 不可用，已安全降级为 Dummy 离线模式/u);
  assert.match(b1.stdout, /fallback_to_dummy/u);
  assert.ok(b1.elapsed_ms < 15_000, `B1 fallback took too long: ${b1.elapsed_ms}ms`);

  // Scenario B2: Real PipeWire/JACK live audition + edit_while_playing guard + pause/seek/loop/stop
  const xdg = process.env.XDG_RUNTIME_DIR;
  let b2Report: Record<string, unknown> = { skipped: true, reason: "pipewire-0 unavailable" };
  if (xdg && existsSync(join(xdg, "pipewire-0"))) {
    const b2Ws = join(ISOLATION, "b2-jack-live-ws");
    await mkdir(b2Ws, { recursive: true });
    const mcpClient = new StdioMcpClient({
      command: process.execPath,
      args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
      cwd: INTEGRATION,
      env: {
        PATH: "/usr/bin:/bin",
        ...ENGINE_ENV,
        WORKSPACE: b2Ws,
        HME_AUDIO_BACKEND: "jack",
        XDG_RUNTIME_DIR: xdg,
      },
      defaultDeadlineMs: 60_000,
    });
    const port = new McpCapabilityPort(mcpClient);
    await port.connect();
    try {
      const created = await port.invoke({ operation: "create_project", input: { name: "j2-jack-live" } });
      assert.equal(created.status, "succeeded");
      const trk = await port.invoke({ operation: "create_track", input: { kind: "midi", name: "Electric Piano" } });
      const trackId = String((trk.result as any).track_id);
      await port.invoke({ operation: "bind_sound", track_id: trackId, input: { sound_id: "sf2.fluidr3_gm", preset_id: "gm.electric_piano" } });
      await port.invoke({
        operation: "midi_edit",
        track_id: trackId,
        notes: [
          { pitch: 60, start: 0, length: 1, velocity: 88 },
          { pitch: 64, start: 1, length: 1, velocity: 90 },
          { pitch: 67, start: 2, length: 1, velocity: 92 },
          { pitch: 72, start: 3, length: 1, velocity: 95 },
        ],
      });
      const playRes = await port.invoke({ operation: "audition", input: { action: "play" } });
      assert.equal((playRes.result as any).availability, "available");
      await new Promise((r) => setTimeout(r, 350));
      const status1 = await port.invoke({ operation: "audition", input: { action: "status" } });
      const pos1 = Number((status1.result as any).position_samples ?? 0);
      assert.equal((status1.result as any).state, "playing");
      assert.ok(pos1 > 0, `expected advancing JACK position_samples > 0, got ${pos1}`);

      // Verify edit_while_playing guard while transport is playing
      let editBlockedCode = "";
      try {
        await port.invoke({
          operation: "midi_edit",
          track_id: trackId,
          notes: [{ pitch: 76, start: 0, length: 1, velocity: 100 }],
        });
      } catch (err) {
        editBlockedCode = String(err);
      }
      assert.match(editBlockedCode, /edit_while_playing/u, `expected edit_while_playing, got: ${editBlockedCode}`);

      await port.invoke({ operation: "audition", input: { action: "pause" } });
      await new Promise((r) => setTimeout(r, 150));
      await port.invoke({ operation: "audition", input: { action: "seek", start_beat: 1 } });
      await new Promise((r) => setTimeout(r, 150));
      const statusPaused = await port.invoke({ operation: "audition", input: { action: "status" } });
      assert.equal((statusPaused.result as any).state, "stopped");

      const loopOn = await port.invoke({ operation: "audition", input: { action: "loop", enabled: true, start_beat: 0, end_beat: 2 } });
      assert.equal((loopOn.result as any).loop?.enabled, true);
      const loopOff = await port.invoke({ operation: "audition", input: { action: "loop", enabled: false } });
      assert.equal((loopOff.result as any).loop?.enabled, false);
      await port.invoke({ operation: "audition", input: { action: "stop" } });

      b2Report = {
        skipped: false,
        play_state: (status1.result as any).state,
        position_samples_after_350ms: pos1,
        edit_while_playing_blocked: true,
        paused_state: (statusPaused.result as any).state,
        loop_range_samples: [(loopOn.result as any).loop?.start_samples, (loopOn.result as any).loop?.end_samples],
        loop_disabled: (loopOff.result as any).loop?.enabled === false,
      };
    } finally {
      await port.close();
    }
  }

  // Scenario A: Real TUI + real ww + real MCP + real Ardour (Dummy) + v1/v2 WAV + audition unavailable + crash recovery
  const dummyIso = join(ISOLATION, "a-dummy-live");
  const round1Prompt = [
    "请使用已连接的音乐 MCP 工具直接完成以下任务并尽量使用 music_batch 减少轮次：",
    "1. 新建工程 j2-tui-demo，设置 120 BPM 4/4；",
    "2. 创建 2 条 MIDI 轨：Drums（绑定 sf2.fluidr3_gm / gm.drums_standard，4 小节基础节奏）和 Electric Piano（绑定 sf2.fluidr3_gm / gm.electric_piano，4 小节温暖和弦与旋律）；",
    "3. 保存工程并导出前 4 小节全混音 WAV 到相对路径 artifacts/j2_v1.wav（start_bar=0, end_bar=4）；",
    "4. 完成后简短总结即可。",
  ].join(" ");
  const round2Revise = [
    "/revise 请对 Electric Piano 轨使用 music_midi_range_replace 局部修改第 2 到 4 小节（start_bar=2, end_bar=4）为更明亮的高八度旋律，保持 Drums 轨完全不变，然后保存并导出前 4 小节到相对路径 artifacts/j2_v2.wav（start_bar=0, end_bar=4）。",
  ].join(" ");

  const aRun = await runTuiCommand(
    [
      "--mode", "mcp",
      "--backend", "dummy",
      "--ww-env", WW_ENV,
      "--task", "j2-live-dummy",
      "--width", "100",
      "--isolation-root", dummyIso,
    ],
    [
      round1Prompt,
      "/audition play",
      "/feedback artifacts/j2_v1.wav 整体不错，希望后半段电钢旋律更明亮一点",
      round2Revise,
      "/summary",
      "/quit",
    ],
    {},
    360_000,
  );
  assert.equal(aRun.code, 0, `Scenario A failed: ${aRun.stderr}`);
  assert.match(aRun.stdout, /artifacts\/j2_v1\.wav/u, "TUI should surface j2_v1.wav");
  assert.match(aRun.stdout, /实时试听不可用/u, "Dummy /audition play should report honest unavailability");
  assert.match(aRun.stdout, /artifacts\/j2_v2\.wav/u, "TUI should surface j2_v2.wav");

  const wavFiles = await findFiles(join(dummyIso, "mcp-workspace"), (p) => p.endsWith(".wav"));
  const v1Source = wavFiles.find((p) => p.endsWith("j2_v1.wav"));
  const v2Source = wavFiles.find((p) => p.endsWith("j2_v2.wav"));
  assert.ok(v1Source, `j2_v1.wav not found in ${join(dummyIso, "mcp-workspace")}`);
  assert.ok(v2Source, `j2_v2.wav not found in ${join(dummyIso, "mcp-workspace")}`);
  const v1Out = join(OUTPUT, "j2_v1.wav");
  const v2Out = join(OUTPUT, "j2_v2.wav");
  await copyFile(v1Source, v1Out);
  await copyFile(v2Source, v2Out);
  const v1Metrics = await inspectWav(v1Out);
  const v2Metrics = await inspectWav(v2Out);
  assert.equal(v1Metrics.sample_rate, 48000);
  assert.equal(v2Metrics.sample_rate, 48000);
  assert.equal(v1Metrics.non_silent, true, "j2_v1.wav must be non-silent");
  assert.equal(v2Metrics.non_silent, true, "j2_v2.wav must be non-silent");
  assert.notEqual(v1Metrics.sha256, v2Metrics.sha256, "j2_v2.wav must differ acoustically from j2_v1.wav");

  // Simulate abrupt crash (orphan tmp file) and verify resume via same --task
  await writeFile(join(dummyIso, "events", "j2-live-dummy.events.json.tmp-sigkill"), "partial-crash");
  const aResume = await runTuiCommand(
    ["--mode", "mcp", "--backend", "dummy", "--task", "j2-live-dummy", "--width", "90", "--isolation-root", dummyIso],
    ["/summary", "/recover", "/quit"],
    {},
    30_000,
  );
  assert.equal(aResume.code, 0, `Scenario A resume failed: ${aResume.stderr}`);
  assert.match(aResume.stdout, /resumed task j2-live-dummy|先只读核对 session_summary/u);
  const logCheck = await TaskEventLog.open({
    directory: join(dummyIso, "events"),
    taskId: "j2-live-dummy",
    sessionId: "tui-session",
    branchId: "branch-main",
  });
  const totalPersistedEvents = logCheck.entries.length;
  await logCheck.close();
  assert.ok(totalPersistedEvents >= 6, `expected >= 6 persisted events after resume, got ${totalPersistedEvents}`);

  // Wait briefly for child teardown then verify zero residuals and zero host Pi diff
  await new Promise((r) => setTimeout(r, 500));
  const residualPids = residualMusicProcessIds();
  const lockCandidates = await findFiles(ISOLATION, (p) => p.endsWith(".lock") || p.endsWith(".headless_active_op.json"));
  const activeLocks: string[] = [];
  for (const lp of lockCandidates) {
    if (lp.endsWith(".headless_engine.lock") || lp.endsWith(".headless_active_op.json")) {
      activeLocks.push(lp);
      continue;
    }
    try {
      execFileSync("flock", ["-n", lp, "-c", "true"], { stdio: "ignore" });
    } catch {
      activeLocks.push(lp);
    }
  }
  const hostAfter = await snapshotHostPi();
  const refWritable = await countWritableReferencePiFiles();

  // Secret leak check across all captured output
  const allCaptured = `${b1.stdout}\n${b1.stderr}\n${aRun.stdout}\n${aRun.stderr}\n${aResume.stdout}\n${aResume.stderr}`;
  for (const key of secrets) {
    assert.ok(!allCaptured.includes(key), "raw API key leaked in TUI output");
  }

  const summary = {
    j2_status: "PASS",
    scenario_a_dummy_live: {
      elapsed_ms: aRun.elapsed_ms,
      j2_v1: v1Metrics,
      j2_v2: v2Metrics,
      dummy_audition_degraded_honestly: true,
      crash_resume_verified: true,
      persisted_events: totalPersistedEvents,
    },
    scenario_b1_jack_fallback: {
      elapsed_ms: b1.elapsed_ms,
      fallback_to_dummy: true,
    },
    scenario_b2_jack_live: b2Report,
    gates: {
      HOST_PI_SNAPSHOT_DIFF: hostBefore === hostAfter ? 0 : 1,
      REFERENCE_PI_WRITABLE_FILES: refWritable,
      NO_RESIDUAL_PROCESSES: residualPids.length === 0 ? "PASS" : `FAIL:${residualPids.length}`,
      NO_RESIDUAL_LOCKS: activeLocks.length === 0 ? "PASS" : `FAIL:${activeLocks.length}`,
      SECRET_LEAK_CHECK: "PASS",
      TUI_MANUAL_CHECKLIST_COMPLETED: "NO",
    },
    artifacts_relative: [relative(ROOT, v1Out), relative(ROOT, v2Out)],
  };

  assert.equal(summary.gates.HOST_PI_SNAPSHOT_DIFF, 0);
  assert.equal(summary.gates.REFERENCE_PI_WRITABLE_FILES, 0);
  assert.equal(summary.gates.NO_RESIDUAL_PROCESSES, "PASS");
  assert.equal(summary.gates.NO_RESIDUAL_LOCKS, "PASS");

  const sanitizedSummary = redactSecretsAndHostPaths(summary);
  await writeFile(join(OUTPUT, "j2_summary.json"), `${JSON.stringify(sanitizedSummary, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(sanitizedSummary, null, 2));
}

main().catch((err) => {
  console.error(String(redactSecretsAndHostPaths(String(err))));
  process.exit(1);
});
