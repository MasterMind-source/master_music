import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { InteractiveMusicTui, renderTaskWithPiTui, renderWorkbenchPanel, scanWorkbenchRecovery } from "../packages/runtime-core/src/pi-tui.ts";
import { createPiMusicInteractiveSession } from "../packages/pi-core/src/music-tui-runtime.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";

function runTuiSubprocess(args: string[], input: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "scripts/start_isolated_tui.ts", ...args], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
}

test("A08 parseWorkbenchInput handles all slash commands, natural language, JSONL and invalid inputs", () => {
  const runtime = new RuntimeEngine("a08-parse", "s", "b");
  runtime.emit("task_progress", "ACTIVE", { message: "ready" });
  const tui = new InteractiveMusicTui(runtime);

  assert.deepEqual(tui.parseWorkbenchInput("创作一段温暖的钢琴与大提琴"), { type: "prompt", text: "创作一段温暖的钢琴与大提琴" });
  assert.deepEqual(tui.parseWorkbenchInput("/approve app-1"), { type: "approve", approval_id: "app-1" });
  assert.deepEqual(tui.parseWorkbenchInput("/reject 节奏太快"), { type: "reject", reason: "节奏太快" });
  assert.deepEqual(tui.parseWorkbenchInput("/revise 提高主旋律八度"), { type: "revise", instruction: "提高主旋律八度" });
  assert.deepEqual(tui.parseWorkbenchInput("/adopt cand-b"), { type: "candidate_adopt", candidate_id: "cand-b" });
  assert.deepEqual(tui.parseWorkbenchInput("/audition offline art-v1"), { type: "audition", artifact_id: "art-v1", feedback: "offline" });
  assert.deepEqual(tui.parseWorkbenchInput("/audition status"), { type: "audition", artifact_id: "current", feedback: "status" });
  assert.deepEqual(tui.parseWorkbenchInput("/audition seek 2.5"), { type: "audition", artifact_id: "current", feedback: "seek", audition_args: { start_beat: 2.5 } });
  assert.deepEqual(tui.parseWorkbenchInput("/audition loop"), { type: "audition", artifact_id: "current", feedback: "loop", audition_args: { enabled: true } });
  assert.deepEqual(tui.parseWorkbenchInput("/audition loop off"), { type: "audition", artifact_id: "current", feedback: "loop", audition_args: { enabled: false } });
  assert.deepEqual(tui.parseWorkbenchInput("/audition loop 0 4"), { type: "audition", artifact_id: "current", feedback: "loop", audition_args: { enabled: true, start_beat: 0, end_beat: 4 } });
  assert.deepEqual(tui.parseWorkbenchInput("/feedback art-v1 弦乐偏暗"), { type: "feedback", artifact_id: "art-v1", text: "弦乐偏暗" });
  assert.deepEqual(tui.parseWorkbenchInput("/steer 保持鼓组不变"), { type: "steer", instruction: "保持鼓组不变" });
  assert.deepEqual(tui.parseWorkbenchInput("/abort user_stop"), { type: "abort", reason: "user_stop" });
  assert.deepEqual(tui.parseWorkbenchInput("/recover"), { type: "recovery" });
  assert.deepEqual(tui.parseWorkbenchInput("/summary"), { type: "summary" });
  assert.deepEqual(tui.parseWorkbenchInput("/help"), { type: "help" });
  assert.deepEqual(tui.parseWorkbenchInput("/quit"), { type: "quit" });
  assert.deepEqual(tui.parseWorkbenchInput('{"type":"steer","instruction":"jsonl"}'), { type: "steer", instruction: "jsonl" });

  assert.throws(() => tui.parseWorkbenchInput("   "));
  assert.throws(() => tui.parseWorkbenchInput("/unknown"));
  assert.throws(() => tui.parseWorkbenchInput("/feedback art-v1"));
  assert.throws(() => tui.parseWorkbenchInput("/revise"));
  assert.throws(() => tui.parseWorkbenchInput("/adopt"));
  assert.throws(() => tui.parseWorkbenchInput("/audition bogus art-v1"));
  assert.throws(() => tui.parseWorkbenchInput("/audition seek -1"));
  assert.throws(() => tui.parseWorkbenchInput("/audition loop 4 2"));
});

test("A08 renderWorkbenchPanel and real Pi TuiBase render cleanly at width=60 and width=100 with redaction", async () => {
  const runtime = new RuntimeEngine("a08-render", "s", "b");
  runtime.emit("task_waiting_user", "WAITING_USER", {
    approval_request: {
      approval_id: "plan-v1",
      task_id: "a08-render",
      plan_version: 1,
      expected_revision: 2,
      protection_scope: ["notes", "expression", "sound", "mix", "timeline", "artifact", "project_meta"],
      side_effect_summary: "4 轨编曲；绝不泄露 Authorization: Bearer sk-ABCDEFGHIJKLMNOPQRSTUV /home/example/secret",
    },
  });
  runtime.emit("artifact_ready", "ACTIVE", { artifact_id: "art-v1", evidence_status: "technical_rendered" });
  runtime.emit("task_progress", "ACTIVE", { message: "diff checked", candidate_branch: "cand-a", protection_diff: { passed: true } });

  const tui = new InteractiveMusicTui(runtime);
  const view = tui.state.view;
  const narrow = renderWorkbenchPanel(view, 60);
  const wide = renderWorkbenchPanel(view, 100);
  for (const panel of [narrow, wide]) {
    assert.match(panel, /MusicPlan 审批/u);
    assert.match(panel, /候选 A\/B/u);
    assert.match(panel, /Artifact 试听与反馈/u);
    assert.match(panel, /Protection Diff/u);
    assert.doesNotMatch(panel, /sk-ABCD/u);
    assert.doesNotMatch(panel, /\/home\/example\/secret/u);
  }

  const piNarrow = await renderTaskWithPiTui(view, 60);
  const piWide = await renderTaskWithPiTui(view, 100);
  assert.equal(piNarrow.available, true);
  assert.equal(piNarrow.usedTuiBase, true);
  assert.equal(piWide.available, true);
  assert.equal(piWide.usedTuiBase, true);
  assert.match(piNarrow.snapshot, /a08-render/u);
  assert.match(piWide.snapshot, /art-v1/u);
  for (const snap of [piNarrow.snapshot, piWide.snapshot]) {
    for (const line of snap.split("\n").map((l) => l.trimEnd()).filter(Boolean)) {
      assert.match(line, /^[┌│└].*[┐│┘]$/u, `broken box border line: ${line}`);
    }
  }
});

test("A08 stale artifact feedback triggers WAITING_USER and subscribe notifies listeners", () => {
  const runtime = new RuntimeEngine("a08-feedback", "s", "b");
  runtime.emit("artifact_ready", "ACTIVE", { artifact_id: "art-v2", evidence_status: "technical_rendered" });
  const tui = new InteractiveMusicTui(runtime);
  const seen: string[] = [];
  const unsub = tui.subscribe((state) => seen.push(state.mode));

  const stale = tui.dispatch({ type: "feedback", artifact_id: "art-v1", text: "旧版本听感" });
  assert.equal(stale.mode, "waiting_user");
  assert.equal(stale.view.feedbackStatus, "stale_version_offset");
  assert.match(stale.view.approvalRequest?.approval_id ?? "", /stale-feedback:art-v1/u);

  const fresh = tui.dispatch({ type: "feedback", artifact_id: "art-v2", text: "最新版本音色很棒" });
  assert.equal(fresh.mode, "running");
  assert.equal(fresh.view.feedbackStatus, "submitted");
  assert.deepEqual(seen, ["waiting_user", "running"]);
  unsub();
});

test("A08 scanWorkbenchRecovery detects orphan temporary files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "a08-scan-"));
  const fresh = await scanWorkbenchRecovery(dir, "task-x");
  assert.equal(fresh.status, "fresh");
  assert.equal(fresh.requiresReadback, false);
  await writeFile(join(dir, "task-x.events.json.tmp-99"), "partial");
  const recovery = await scanWorkbenchRecovery(dir, "task-x");
  assert.equal(recovery.status, "needs_recovery");
  assert.equal(recovery.requiresReadback, true);
});

test("A08 subprocess workbench supports natural language, slash commands, disk persistence and resume", async () => {
  const iso = await mkdtemp(join(tmpdir(), "a08-subproc-"));
  const run1 = await runTuiSubprocess(
    ["--task", "a08-resume-test", "--mode", "offline", "--width", "80", "--isolation-root", iso],
    [
      "写一段 8 小节温暖的电钢与长笛编曲",
      "/approve",
      "/steer 加强副歌节奏",
      "/adopt cand-b",
      "/audition offline art-v1",
      "/feedback art-v1 旋律后半段偏暗",
      "/help",
      "/quit",
      "",
    ].join("\n"),
  );
  assert.equal(run1.code, 0, run1.stderr);
  assert.match(run1.stdout, /MusicPlan 审批/u);
  assert.match(run1.stdout, /cand-b:adopted/u);
  assert.match(run1.stdout, /命令速查/u);

  const logCheck = await TaskEventLog.open({ directory: join(iso, "events"), taskId: "a08-resume-test", sessionId: "tui-session", branchId: "branch-main" });
  const countAfterRun1 = logCheck.entries.length;
  assert.ok(countAfterRun1 >= 6, `expected >=6 persisted events, got ${countAfterRun1}`);
  await logCheck.close();

  const run2 = await runTuiSubprocess(
    ["--task", "a08-resume-test", "--mode", "offline", "--width", "60", "--isolation-root", iso],
    ["/summary", "/recover", "/quit", ""].join("\n"),
  );
  assert.equal(run2.code, 0, run2.stderr);
  assert.match(run2.stdout, /a08-resume-test/u);
  assert.match(run2.stdout, /先只读核对 session_summary/u);
});

test("J2 native Pi InteractiveMode mounts cleanly in isolation with the V2 10 music tools and slash commands", async () => {
  const iso = await mkdtemp(join(tmpdir(), "j2-pi-interactive-"));
  const runtime = new RuntimeEngine("j2-native-pi", "pi-tui-session", "branch-main");
  const written: string[] = [];
  const fakeTerminal = {
    columns: 100,
    rows: 32,
    kittyProtocolActive: false,
    start: () => {},
    stop: () => {},
    drainInput: async () => {},
    write: (data: string) => { written.push(data); },
    moveBy: () => {},
    hideCursor: () => {},
    showCursor: () => {},
    clearLine: () => {},
    clearFromCursor: () => {},
    clearScreen: () => {},
    setTitle: () => {},
    setProgress: () => {},
    setProgramStatus: () => {},
  };
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: iso,
    taskId: "j2-native-pi",
    mode: "offline",
    backend: "dummy",
    runtime,
    terminal: fakeTerminal,
  });
  try {
    assert.equal(handle.activeTools.length, V2_MUSIC_TOOL_NAMES.length + 1);
    assert.deepEqual([...handle.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
    for (const forbidden of ["bash", "read", "edit", "write"]) {
      assert.ok(!handle.activeTools.includes(forbidden), `coding tool leaked: ${forbidden}`);
    }
    for (const cmd of ["audition", "summary", "feedback", "revise", "recover", "style", "checkpoint", "ab", "arranger", "form", "lock", "model", "prefs", "trace", "music-help", "pack", "export"]) {
      assert.ok(handle.registeredCommands.includes(cmd), `missing slash command /${cmd}`);
    }
    await handle.interactiveMode.init();
    assert.ok(written.length > 0, "native Pi InteractiveMode should render to terminal on init()");
  } finally {
    try { handle.interactiveMode.stop?.(); } catch {}
    await handle.close();
  }
});
