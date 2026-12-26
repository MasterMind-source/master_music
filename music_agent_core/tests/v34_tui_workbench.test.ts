import assert from "node:assert/strict";
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs, { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { APP_BANNER_LINES, APP_SPACED_TITLE, APP_UPPER_NAME, renderLogoLines, renderMasterMusicHeader, stripAnsi, type MasterMusicHeaderInfo } from "../packages/pi-core/src/branding.ts";
import { buildAllowedSoundDirs, buildTrackRoleMap, discoverHqPacks } from "../packages/pi-core/src/hq-packs.ts";
import { createPiMusicInteractiveSession, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/music-tui-runtime.ts";
import { buildContextWithSystemHook } from "../packages/pi-core/src/pi-session-bridge.ts";
import { syncMusicMemoryFromResult } from "../packages/pi-core/src/v2-tools-contract.ts";
import { WorkbenchCommands } from "../packages/pi-core/src/workbench-commands.ts";
import { LocalAudioPlayer, resolveSafeWorkspaceWav } from "../packages/runtime-core/src/local-player.ts";
import { IsolatedPreferenceStore } from "../packages/runtime-core/src/preferences.ts";
import { ModelRouter } from "../packages/runtime-core/src/resilience.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { defaultWorkbenchRoot, listWorkbenchTasks, WorkbenchStateStore } from "../packages/runtime-core/src/workbench-state.ts";
import { musicEngineEnv, residualMusicProcessIds, resolveTuiEngineConfig } from "../scripts/music-engine-env.ts";

const projectRoot = resolve(import.meta.dirname, "..");
const liteBinary = resolve(projectRoot, "../music_engine/target/release/music-engine");
const exec = promisify(execFile);

const headerInfo: MasterMusicHeaderInfo = {
  taskId: "song-中文 /home/example/private",
  engineKind: "lite", mode: "mcp", toolProfile: "v2",
  audioBackend: "ffplay /etc/private",
  packSummary: "HQ Piano sk-THIS_IS_A_FAKE_123456",
  modelLabel: "offline-preview api_key=fake-secret-value",
};

for (const width of [100, 64, 44]) {
  test(`V3.4 master_music header fits width=${width} and redacts host paths and secrets`, async () => {
    // Use Pi's own terminal width calculation, independently of branding's helper.
    const { visibleWidth } = await import(pathToFileURL(join(projectRoot, "build/pi-v1.7.0/packages/tui/dist/utils.js")).href);
    for (const color of [true, false]) {
      const lines = renderMasterMusicHeader(headerInfo, width, { color });
      assert.equal(lines.length, width >= 76 ? 10 : width >= 54 ? 5 : 2);
      for (const line of lines) assert.ok(visibleWidth(line) <= width, `overflow at ${width}: ${stripAnsi(line)}`);
      const text = stripAnsi(lines.join("\n"));
      if (width >= 88) {
        assert.ok(text.includes(APP_BANNER_LINES[0]!));
      } else if (width >= 54) {
        assert.ok(text.includes(APP_SPACED_TITLE));
        assert.ok(text.replace(/\s/gu, "").includes(APP_UPPER_NAME));
      } else {
        assert.ok(text.includes(APP_UPPER_NAME));
      }
      assert.doesNotMatch(text, /\/home\/example|\/etc\/private|sk-THIS|fake-secret-value/u);
    }
  });
}

test("V3.4 master_music color:false header and logo contain no terminal escape codes", () => {
  for (const width of [100, 64, 44]) {
    const text = renderMasterMusicHeader(headerInfo, width, { color: false }).join("\n");
    assert.doesNotMatch(text, /\x1b/u);
  }
  assert.doesNotMatch(renderLogoLines(false).join("\n"), /\x1b/u);
  assert.match(renderMasterMusicHeader(headerInfo, 100, { color: true }).join("\n"), /\x1b\[/u);
});

test("V3.4 master_music logo asset has the PNG signature", async () => {
  const logo = await readFile(join(projectRoot, "assets/master_music_logo.png"));
  assert.deepEqual(logo.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  assert.equal(logo.toString("ascii", 12, 16), "IHDR");
  assert.ok(logo.readUInt32BE(16) > 0 && logo.readUInt32BE(20) > 0);
});

async function isolatedRoot(t: TestContext): Promise<string> {
  const build = join(projectRoot, "build");
  await mkdir(build, { recursive: true });
  const root = await mkdtemp(join(build, "v34-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function success(result: unknown, revision?: number): CapabilityResponse {
  return { operation_id: "v34", operationId: "v34", status: "succeeded", summary: "ok", result, revision };
}

test("V3.4 engine precedence, legacy helper, preferences, and sound directories", async (t) => {
  const root = await isolatedRoot(t);
  const options = { mode: "mcp" as const, env: { ARDOUR_BINARY: "/ardour-engine" } };
  assert.deepEqual(resolveTuiEngineConfig(options), { kind: "lite", binary: liteBinary, backend: "dummy" });
  const ardour = options.env.ARDOUR_BINARY;
  assert.deepEqual(resolveTuiEngineConfig({ ...options, cliEngine: "ardour", env: { HME_ENGINE_KIND: "lite", ARDOUR_BINARY: ardour } }),
    { kind: "ardour", binary: ardour, backend: "jack" });
  assert.equal(resolveTuiEngineConfig({ ...options, mode: "offline", cliEngine: "ardour" }).backend, "dummy");
  assert.equal(resolveTuiEngineConfig({ ...options, cliEngine: "lite", cliBackend: "jack" }).backend, "jack");
  assert.deepEqual(resolveTuiEngineConfig({ ...options, env: { HME_BINARY: "/override" } }), { kind: "lite", binary: "/override", backend: "dummy" });
  assert.equal(musicEngineEnv({}).HME_ENGINE_KIND, "auto");

  const originalStat = fs.statSync;
  let releaseExists = true;
  const mocked = t.mock.method(fs, "statSync", (path: fs.PathLike, ...args: any[]) => {
    if (path === liteBinary) return releaseExists ? { isFile: () => true } : undefined;
    return Reflect.apply(originalStat, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(resolveTuiEngineConfig({ ...options, cliEngine: "auto" }).kind, "lite");
    releaseExists = false;
    assert.equal(resolveTuiEngineConfig({ ...options, cliEngine: "auto" }).kind, "lite");
  } finally {
    mocked.mock.restore();
    syncBuiltinESMExports();
  }

  const prefs = new IsolatedPreferenceStore(root);
  await writeFile(prefs.filePath, JSON.stringify({ schema_version: 1, default_backend: "dummy" }));
  assert.equal((await prefs.load()).default_engine, undefined);
  await writeFile(prefs.filePath, JSON.stringify({ schema_version: 1, default_backend: "dummy", tool_profile: "compat" }));
  assert.equal((await prefs.load()).tool_profile, "v2");
  assert.equal((await prefs.update({ tool_profile: "compat" })).tool_profile, "v2");
  await prefs.update({ default_engine: "ardour" });
  assert.deepEqual(resolveTuiEngineConfig({ ...options, preferences: await prefs.load() }), { kind: "ardour", binary: ardour, backend: "dummy" });
  assert.equal(resolveTuiEngineConfig({ ...options, preferences: await prefs.load(), env: { HME_ENGINE_KIND: "lite" } }).kind, "lite");

  const roots = buildAllowedSoundDirs(root, { HME_ALLOWED_SOUND_DIRS: ["/usr/share/soundfonts", "/custom", "/custom", root].join(delimiter) });
  assert.deepEqual(roots.split(delimiter), ["/usr/share/soundfonts", "/usr/local/share/soundfonts", "/custom", root]);
  assert.equal(buildAllowedSoundDirs(join(root, "absent"), {}).split(delimiter).length, 2);
});

test("V3.4 WAV paths reject traversal, out-of-project paths, links and directories", async (t) => {
  const root = await isolatedRoot(t);
  const ref = "projects/song";
  const target = join(root, ref, "artifacts", "mix.WAV");
  await mkdir(join(root, ref, "artifacts"), { recursive: true });
  await writeFile(target, "wav");
  assert.equal(resolveSafeWorkspaceWav(root, ref + "/artifacts/mix.WAV", ref), target);
  for (const bad of ["", "  ", target, "../mix.wav", "projects/song/../mix.wav", "projects/song/./mix.wav",
    "projects/song//mix.wav", "C:\\mix.wav", "C:mix.wav", "projects/song/evil\0.wav", "projects/song/mix.mid",
    "projects/song_2/mix.wav", "projects/song", "_packs/clip.wav"]) {
    assert.throws(() => resolveSafeWorkspaceWav(root, bad, ref), bad);
  }
  assert.throws(() => resolveSafeWorkspaceWav(root, ref + "/artifacts/mix.WAV", "../song"));
  await symlink(target, join(root, ref, "link.wav"));
  await symlink(join(root, ref, "artifacts"), join(root, ref, "dir-link"));
  await mkdir(join(root, ref, "directory.wav"));
  for (const bad of ["link.wav", "dir-link/mix.WAV", "directory.wav"]) {
    assert.throws(() => resolveSafeWorkspaceWav(root, ref + "/" + bad, ref), bad);
  }
  await link(target, join(root, ref, "hard.wav"));
  assert.throws(() => resolveSafeWorkspaceWav(root, ref + "/hard.wav", ref));
  assert.throws(() => resolveSafeWorkspaceWav(root, ref + "/artifacts/mix.WAV", ref));
});

function mockPlayer() {
  const probes: string[] = [];
  const launches: Array<{ command: string; args: string[]; opts: any; child: ChildProcess }> = [];
  const signals: Array<[number, string]> = [];
  const player = new LocalAudioPlayer({
    env: { PATH: "/custom", XDG_RUNTIME_DIR: "/audio", PULSE_SERVER: "pipe", HOME: "/unused", API_KEY: "unused" },
    hasCommand: (command) => { probes.push(command); return command === "ffplay"; },
    spawn: (command, args, opts) => {
      const child = Object.assign(new EventEmitter(), { pid: launches.length + 101 }) as ChildProcess;
      launches.push({ command, args, opts, child });
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
    kill: (pid, signal) => { signals.push([pid, signal]); },
  });
  return { player, probes, launches, signals };
}

test("V3.4 local player probes in order, waits before switching and escalates group cleanup", async () => {
  const { player, probes, launches, signals } = mockPlayer();
  assert.deepEqual(probes, ["pw-play", "paplay", "ffplay"]);
  const states: string[] = [];
  const unsubscribe = player.subscribe(() => states.push(player.status.state));
  await player.play("/work/mix.wav");
  assert.deepEqual(launches[0].args, ["-nodisp", "-autoexit", "-loglevel", "quiet", "/work/mix.wav"]);
  assert.deepEqual(launches[0].opts, { detached: true, stdio: "ignore", env: { PATH: "/custom", XDG_RUNTIME_DIR: "/audio", PULSE_SERVER: "pipe" } });
  const switched = player.play("/work/new.wav");
  await setImmediate();
  assert.deepEqual(signals, [[-101, "SIGTERM"]]);
  assert.equal(launches.length, 1);
  launches[0].child.emit("close", null, "SIGTERM");
  await switched;
  const stopped = player.stop();
  await setTimeout(550);
  assert.deepEqual(signals.slice(1), [[-102, "SIGTERM"], [-102, "SIGKILL"]]);
  launches[1].child.emit("close", null, "SIGKILL");
  await stopped;
  assert.equal(player.status.state, "idle");
  assert.deepEqual(states, ["playing", "idle", "playing", "idle"]);
  await player.play("/work/exit.wav");
  player.forceKillSync();
  assert.deepEqual(signals.at(-1), [-103, "SIGKILL"]);
  launches[2].child.emit("close", null, "SIGKILL");
  unsubscribe();
  await player.close();
  await assert.rejects(player.play("/work/late.wav"), /关闭/u);

  const missing: string[] = [];
  const unavailable = new LocalAudioPlayer({ hasCommand: (command) => { missing.push(command); return false; } });
  assert.deepEqual(missing, ["pw-play", "paplay", "ffplay", "aplay"]);
  assert.equal(unavailable.status.state, "unavailable");
  await assert.rejects(unavailable.play("/work/no.wav"), /未找到/u);
});

test("V3.4 awaited local stop reaps a real detached process group", async () => {
  let pid = 0;
  const player = new LocalAudioPlayer({
    hasCommand: () => true,
    spawn: (_command, _args, options) => {
      const child = spawn("/usr/bin/sleep", ["30"], options);
      pid = child.pid!;
      return child;
    },
  });
  try {
    await player.play("/work/unused.wav");
    process.kill(-pid, 0);
    await player.stop();
    assert.throws(() => process.kill(-pid, 0), { code: "ESRCH" });
  } finally {
    await player.close();
  }
});

test("V3.4 state is atomic, private and redacted, with zero drift for four old inv_hash fixtures", async (t) => {
  const root = await isolatedRoot(t);
  const state = new WorkbenchStateStore(root, "state-task", "lite");
  await Promise.all([
    state.update({ active_project_ref: "projects/song", active_project_name: "sk-THIS_IS_A_FAKE_123456 /home/example/private" }),
    state.update({ active_pack_id: "hq-pack", last_exported_revision: 8, last_exported_workspace_artifact: "projects/song/artifacts/main.wav" }),
  ]);
  const reloaded = await new WorkbenchStateStore(root, "state-task", "ardour").load();
  assert.equal(reloaded.engine_kind, "lite");
  assert.equal(reloaded.active_project_name, "[REDACTED] [HOST_PATH]");
  assert.equal(reloaded.last_exported_workspace_artifact, "projects/song/artifacts/main.wav");
  assert.equal(reloaded.active_pack_id, "hq-pack");
  assert.equal(reloaded.last_exported_revision, 8);
  assert.equal((await stat(state.filePath)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(root), ["workbench_state.json"]);

  const sections = [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 }, { id: "later", name: "Later", start_bar: 4, end_bar: 8 }];
  const older = {
    schema_version: 2, key: "C", mode: "major", bpm: 120, meter: { numerator: 4, denominator: 4 }, total_bars: 8,
    song_stage: "anchor_drafted", checkpoints: [], sections: [{ name: "A", start_bar: 0, end_bar: 8, status: "drafted" }],
    motifs: [], track_roles: {}, locked_scopes: [], recent_feedback: [],
  };
  const v25 = { ...older, anchor_section_id: "anchor", session_id: "session-a", revision: 7,
    sections: [{ ...sections[0], status: "verified", accompaniment_done: true, lead_done: true }, { ...sections[1], status: "pending" }],
    active_arranger: { arranger_id: "light_orchestral", mode: "delegate_stage", delegated_stages: ["glue"], glue_roles: ["winds"] } };
  const v30p1 = { ...older, anchor_section_id: "anchor", active_form_id: "form", session_id: "session-a", revision: 7,
    song_stage: "idle", sections: [{ ...sections[0], accompaniment_done: true, lead_done: true }, sections[1]],
    calibration_evidence: { session_id: "session-a", revision: 7, policy_id: "default_balanced", binding_fingerprint: "test-bindings" },
    anchor_gate: { session_id: "session-a", section_id: "anchor", start_bar: 0, end_bar: 4,
      policy_id: "default_balanced", passed: true, blocking_flags: [] } };
  const v30p2 = { arrangement_spec: {
    policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
    groove_grid: { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 },
    section_budgets: [
      { section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
      { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] },
    ],
  } };
  const memoryFile = join(root, "music_invariants.json");
  for (const [snapshot, hash] of [[older, "3505439e6a9f5b85"], [v25, "ff5876b7fb803e6f"],
    [v30p1, "990e256c1b1dc005"], [v30p2, "a020d70c9271d9d4"]] as const) {
    const legacy = MusicInvariantsMemory.fromSnapshot(snapshot);
    assert.equal(legacy.snapshot().hash, hash);
    await legacy.saveToFile(memoryFile);
    const snapshotJson = await readFile(memoryFile, "utf8");
    const memory = await MusicInvariantsMemory.loadFromFile(memoryFile);
    assert.equal(memory.snapshot().hash, hash);
    assert.equal(syncMusicMemoryFromResult(memory, { report_kind: "audio_reading", revision: 999, session_id: "foreign" },
      "music_analyze", { mode: "audio_read" }), false);
    assert.equal(memory.snapshot().hash, hash);
    await state.update({ last_exported_artifact: "artifacts/demo.wav" });
    assert.equal(await readFile(memoryFile, "utf8"), snapshotJson);
    const context = buildContextWithSystemHook({
      memory, instruction: "Stable music instruction", sessionState: () => ({ active_pack: pack }),
    });
    let pack = "piano";
    const messages = [{ role: "system", content: "Pi system" }, { role: "user", content: "Continue" }];
    const first = await context({ messages });
    pack = "strings";
    const switched = await context({ messages: first.messages });
    assert.equal(JSON.stringify(switched.messages[0]), JSON.stringify(first.messages[0]));
    assert.deepEqual(switched.messages.slice(1, -1), messages.slice(1));
    assert.ok(switched.messages.at(-1).content[0].text.includes(JSON.stringify({ active_pack: "strings" })));
    assert.doesNotMatch(JSON.stringify(switched.messages), /"active_pack":"piano"/u);
    assert.equal(memory.snapshot().hash, hash);
    assert.match(memory.toCompactAnchor(), new RegExp("inv_hash=" + hash + "$", "u"));
  }
});

function fakeTerminal() {
  return {
    columns: 78, rows: 30, kittyProtocolActive: false,
    start() {}, stop() {}, write() {}, moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {},
    clearFromCursor() {}, clearScreen() {}, setTitle(_title: string) {}, setProgress() {}, setProgramStatus() {},
    drainInput: async () => {},
  };
}

test("V3.4 real isolated Pi mounts master_music header/title, honors NO_COLOR and redraws playback", async (t) => {
  const root = await isolatedRoot(t);
  const packsRoot = join(root, "packs");
  await mkdir(join(packsRoot, "piano"), { recursive: true });
  await writeFile(join(packsRoot, "piano/sound_pack.json"), JSON.stringify({ pack_id: "piano", name: "HQ Piano" }));
  const terminal = fakeTerminal();
  const setTitle = t.mock.method(terminal, "setTitle");
  const { player, launches } = mockPlayer();
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: root, taskId: "branded", mode: "offline", backend: "dummy", engineKind: "lite", toolProfile: "v2",
    runtime: new RuntimeEngine("branded", "s", "b"), terminal, localPlayer: player, hqPacksRoot: packsRoot,
  });
  t.after(() => handle.close());
  const setHeader = t.mock.method(handle.interactiveMode, "setExtensionHeader");
  await handle.interactiveMode.init();
  assert.ok(setHeader.mock.calls.some((call: { arguments: unknown[] }) => typeof call.arguments[0] === "function"));
  assert.equal(setTitle.mock.calls.at(-1)?.arguments[0], "master_music — branded");
  handle.interactiveMode.updateTerminalTitle();
  assert.equal(setTitle.mock.calls.at(-1)?.arguments[0], "master_music — branded");
  const header = handle.interactiveMode.customHeader;
  assert.equal(typeof header.render, "function");
  assert.equal(typeof header.invalidate, "function");
  assert.doesNotThrow(() => header.invalidate());
  const text = () => stripAnsi(header.render(120).join("\n"));
  assert.match(text(), /branded/u);
  assert.match(text(), /music-engine \(lite\)/u);
  assert.match(text(), /offline \/ v2/u);
  assert.match(text(), /offline-preview/u);
  assert.match(text(), /1 HQ: HQ Piano/u);
  assert.match(text(), /ffplay \(idle\)/u);
  const previousNoColor = process.env.NO_COLOR;
  try {
    process.env.NO_COLOR = "1";
    for (const width of [100, 64, 44]) assert.doesNotMatch(header.render(width).join("\n"), /\x1b/u);
  } finally {
    if (previousNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = previousNoColor;
  }
  const redraw = t.mock.method(handle.interactiveMode.renderer, "requestRender");
  try {
    await player.play("/work/preview.wav");
    assert.match(text(), /ffplay \(playing\)/u);
    assert.ok(redraw.mock.callCount() > 0);
    redraw.mock.resetCalls();
  } finally {
    launches[0]?.child.emit("close", 0, null);
  }
  assert.match(text(), /ffplay \(idle\)/u);
  assert.ok(redraw.mock.callCount() > 0);
});

test("V3.4 Pi continues the task transcript strictly inside pi-sessions", async (t) => {
  const root = await isolatedRoot(t);
  const options = { isolationRoot: root, taskId: "transcript", mode: "offline" as const, backend: "dummy" as const,
    runtime: new RuntimeEngine("transcript", "s", "b"), terminal: fakeTerminal(), persistSession: true };
  const first = await createPiMusicInteractiveSession(options);
  const manager = first.runtimeHost.session.sessionManager;
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "续作标记" }], timestamp: Date.now() });
  const file = manager.getSessionFile();
  assert.equal(resolve(file, ".."), join(root, "pi-sessions"));
  await first.close();
  const second = await createPiMusicInteractiveSession(options);
  try {
    assert.equal(second.runtimeHost.session.sessionManager.getSessionFile(), file);
    assert.ok(second.runtimeHost.session.sessionManager.getEntries().some((entry: any) => entry.message?.content?.[0]?.text === "续作标记"));
  } finally { await second.close(); }
  const separate = await mkdtemp(join(projectRoot, "build", "v34-external-"));
  t.after(() => rm(separate, { recursive: true, force: true }));
  await writeFile(join(separate, "foreign.jsonl"), await readFile(file));
  await symlink(join(separate, "foreign.jsonl"), join(root, "pi-sessions", "foreign.jsonl"));
  const fallback = await createPiMusicInteractiveSession(options);
  try {
    assert.equal(resolve(fallback.runtimeHost.session.sessionManager.getSessionFile(), ".."), join(root, "pi-sessions"));
    assert.equal(fallback.runtimeHost.session.sessionManager.getEntries().filter((entry: any) => entry.type === "message").length, 0);
  } finally { await fallback.close(); }
  const unsafeRoot = await isolatedRoot(t);
  await symlink(separate, join(unsafeRoot, "pi-sessions"));
  await assert.rejects(createPiMusicInteractiveSession({ ...options, isolationRoot: unsafeRoot }), /escapes/u);
});

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await setTimeout(10);
  }
  assert.ok(check(), "expected command effects were not observed");
}

test("V3.4 native Pi /model switches the session before the route and leaves both intact on failure", async (t) => {
  const root = await isolatedRoot(t);
  const provider = "v34-test-provider";
  const baseUrl = "http://127.0.0.1:1";
  const modelRouter = new ModelRouter([
    { role: "planner", providerId: provider, modelId: "plan" },
    { role: "reviser", providerId: provider, modelId: "revise" },
    { role: "fallback", providerId: "v34-no-auth", modelId: "backup" },
  ]);
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: root, taskId: "model", mode: "offline", backend: "dummy", runtime: new RuntimeEngine("model", "s", "b"),
    terminal: fakeTerminal(), modelRouter, wwProfile: { providerId: provider, modelId: "plan", baseUrl, apiKey: "test-only", api: "openai-completions" },
  });
  t.after(() => handle.close());
  await handle.interactiveMode.init();
  const session = handle.runtimeHost.session;
  const headerText = () => stripAnsi(handle.interactiveMode.customHeader.render(120).join("\n"));
  assert.match(headerText(), /model\s+plan/u);
  assert.match(headerText(), /audio\s+dummy/u);
  const calls: unknown[][] = [];
  const original = session.setModel.bind(session);
  let fail = false;
  t.mock.method(session, "setModel", async (model: any, options: any) => {
    calls.push([model.id, options, modelRouter.getActive().role]);
    if (fail) throw new Error("setModel failure");
    await original(model, options);
  });
  const editor = handle.interactiveMode.editor;
  const submit = (command: string) => { editor.setText(command); editor.handleInput("\r"); };
  submit("/model use reviser");
  await waitFor(() => modelRouter.getActive().role === "reviser");
  assert.equal(session.model.id, "revise");
  assert.match(headerText(), /model\s+revise/u);
  submit("/model switch planner revise");
  await waitFor(() => modelRouter.getActive().role === "planner");
  assert.deepEqual(calls, [["revise", { persist: false }, "planner"], ["revise", { persist: false }, "reviser"]]);
  assert.equal(modelRouter.getActive().modelId, "revise");
  const notifications: string[] = [];
  const ctx = { ui: { notify: (message: string) => notifications.push(message) } };
  const model = session.extensionRunner.getCommand("model");
  fail = true;
  await model.handler("switch reviser plan", ctx);
  await model.handler("switch planner unknown", ctx);
  session.modelRuntime.registerProvider("v34-no-auth", {
    baseUrl, api: "openai-completions", models: [{ ...session.model, id: "backup", provider: "v34-no-auth" }],
  });
  await model.handler("use fallback", ctx);
  assert.deepEqual(calls.at(-1), ["plan", { persist: false }, "planner"]);
  assert.equal(calls.length, 3);
  assert.deepEqual(notifications.map((message) => /setModel failure|缺少鉴权/u.test(message)), [true, true, true]);
  assert.equal(modelRouter.getActive().role, "planner");
  assert.equal(modelRouter.list().find((item) => item.role === "reviser")?.modelId, "revise");
  assert.equal(session.model.id, "revise");
});

test("V3.4 native workbench commands map packs, scope playback, show tracks and update export state", async (t) => {
  const root = await isolatedRoot(t);
  const workspace = join(root, "mcp-workspace");
  const ref = "projects/song";
  const packsRoot = join(root, "hq");
  const manifest = join(packsRoot, "pop", "sound_pack.json");
  const pack = {
    pack_id: "pop", name: "HQ Pop", roles: { drums: { sound_id: "kit", preset_id: "wavkit.default" },
      lead: { sound_id: "piano", preset_id: "sfz.default" }, strings: { sound_id: "str" } },
    sounds: [{ format: "wavkit", path: "../assets/kit.json" }, { format: "sfz", path: "../assets/piano.sfz" }],
  };
  await mkdir(resolve(manifest, ".."), { recursive: true });
  await writeFile(manifest, JSON.stringify(pack));
  await mkdir(join(workspace, ref, "artifacts"), { recursive: true });
  const found = await discoverHqPacks(packsRoot);
  assert.deepEqual(found.map((item) => [item.pack_id, item.name, item.manifestPath, item.formats, item.roles]),
    [["pop", "HQ Pop", manifest, ["sfz", "wavkit"], pack.roles]]);
  assert.deepEqual(await discoverHqPacks(join(root, "absent")), []);
  const tracks = [
    { track_id: "dr", name: "Drum Kit", kind: "midi", note_count: 5, sound_binding: { sound_id: "kit", preset_id: "wavkit.default" },
      mix: { volume_db: -7, pan: 0.2, mute: false, solo: true } },
    { track_id: "pno", name: "Grand Piano", role: "lead", kind: "midi", note_count: 3 },
    { track_id: "fx", name: "Bass Drums", kind: "audio" },
    { track_id: "ambiguous", name: "Lead Strings", kind: "midi" },
  ];
  const mapping = buildTrackRoleMap(tracks, pack.roles);
  assert.deepEqual(mapping.trackRoleMap, { dr: "drums", pno: "lead" });
  assert.deepEqual(mapping.unmatchedRoles, ["strings"]);
  assert.deepEqual(mapping.unmatchedTracks.map((track) => track.track_id), ["fx", "ambiguous"]);

  let child: ChildProcess | undefined;
  const played: string[] = [];
  const player = new LocalAudioPlayer({
    hasCommand: () => true,
    spawn: (_command, [file]) => {
      played.push(file);
      child = Object.assign(new EventEmitter(), { pid: 301 }) as ChildProcess;
      queueMicrotask(() => child?.emit("spawn"));
      return child;
    },
    kill: (_pid, signal) => { child?.emit("close", null, signal); },
  });
  const store = new WorkbenchStateStore(root, "shortcuts", "lite");
  await store.update({ active_project_ref: ref, active_project_name: "Song" });
  const listRoot = join(root, "workbenches");
  const taskRoot = join(listRoot, "saved");
  await new WorkbenchStateStore(taskRoot, "saved", "lite").update({ active_project_ref: ref });
  await mkdir(join(listRoot, "legacy"));
  await writeFile(join(listRoot, "legacy", "music_invariants.json"), "{}");
  await symlink(taskRoot, join(listRoot, "ignored"));
  assert.equal((await listWorkbenchTasks(listRoot)).length, 2);

  const notifications: string[] = [];
  const statuses: string[] = [];
  const inputs: Array<[string, Record<string, unknown>]> = [];
  let revision = 4;
  let imported = false;
  const port: CapabilityPort = { invoke: async (request: CapabilityRequest) => {
    const input = request.input as Record<string, unknown>;
    inputs.push([request.operation, input]);
    if (request.operation === "inspect_view") return success({ session_id: "s", tracks, timeline: { bpm: 92 } }, revision);
    if (request.operation === "sound" && input.action === "pack_list") return success({ packs: imported ? [pack] : [] });
    if (request.operation === "sound" && input.action === "pack_import") {
      assert.equal(input.path, manifest);
      assert.equal(input.allow_external_paths, true);
      imported = true;
      return success({});
    }
    if (request.operation === "sound" && input.action === "pack_apply") {
      assert.match(notifications.at(-1) ?? "", /drums → Drum Kit.+lead → Grand Piano/su);
      assert.deepEqual(input.track_role_map, { dr: "drums", pno: "lead" });
      assert.equal(input.apply_default_mix, false);
      assert.equal(request.expected_revision, revision);
      return success({}, ++revision);
    }
    if (request.operation === "style") {
      return input.action === "list" ? success({ styles: [{ style_id: "pop" }] }) :
        success({ arrangement_presets: ["one", "two", "three", "four", "five"].map((preset_id) => ({ preset_id })) });
    }
    if (request.operation === "audition_render") {
      const artifact = String(input.artifact ?? input.directory + "/drums.wav");
      const workspace_artifact = ref + "/" + artifact;
      await mkdir(resolve(workspace, workspace_artifact, ".."), { recursive: true });
      await writeFile(join(workspace, workspace_artifact), "audio fixture");
      const file = { artifact, workspace_artifact };
      return success(input.action === "export_all_stems" ? { stem_count: 1, stems: [file] } : file, revision);
    }
    throw new Error("unexpected " + request.operation);
  } };
  const memory = new MusicInvariantsMemory();
  memory.lockScope({ target: "dr", start_bar: 0, end_bar: 2, reason: "keep" });
  const prefs = new IsolatedPreferenceStore(root);
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: root, taskId: "shortcuts", mode: "mcp", backend: "dummy", engineKind: "lite", toolProfile: "v2",
    runtime: new RuntimeEngine("shortcuts", "s", "b"), musicMemory: memory, preferences: prefs, capabilityPort: port, terminal: fakeTerminal(),
    mcpWorkspace: workspace, hqPacksRoot: packsRoot, workbenchStateStore: store, localPlayer: player, workbenchesRoot: listRoot,
    resumedSummary: { session_id: "s", tracks, revision, timeline: { bpm: 92 } },
  });
  t.after(() => handle.close());
  await handle.interactiveMode.init();
  const runner = handle.runtimeHost.session.extensionRunner;
  const headerText = () => stripAnsi(handle.interactiveMode.customHeader.render(120).join("\n"));
  assert.match(headerText(), /pack\s+1 HQ: HQ Pop/u);
  const ctx = { ui: { notify: (message: string) => notifications.push(message),
    setStatus: (_id: string, text: string) => statuses.push(text) } };
  const command = (name: string, args = "") => runner.getCommand(name).handler(args, ctx);
  assert.deepEqual([...handle.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
  const readContext = () => runner.emitContext([{ role: "system", content: "Pi system" }, { role: "user", content: "Continue" }]);
  const tail = (messages: any[]) => {
    assert.equal(messages.at(-1).customType, "music-working-memory");
    return messages.at(-1).content[0].text;
  };
  const beforePack = await readContext();

  assert.deepEqual(await runner.getCommand("pack").getArgumentCompletions("use p"), [{ value: "use pop", label: "use pop" }]);
  await command("pack", "list");
  assert.match(notifications.join("\n"), /pop · HQ Pop \[sfz\/wavkit\]/u);
  await command("pack", "use pop");
  assert.match(headerText(), /pack\s+pop/u);
  assert.equal((await store.load()).active_pack_id, "pop");
  const afterPack = await readContext();
  assert.equal(JSON.stringify(afterPack[0]), JSON.stringify(beforePack[0]));
  assert.ok(tail(afterPack).includes(JSON.stringify({ active_pack: "pop", export_stale: true })));

  await command("pack", "use pop");
  assert.equal(inputs.filter(([, input]) => input.action === "pack_import").length, 1);
  assert.equal(await readFile(manifest, "utf8"), JSON.stringify(pack));
  assert.deepEqual(await readdir(join(workspace, ref)), ["artifacts"]);

  await command("tracks");
  const tracksText = notifications.at(-1)!;
  assert.match(tracksText, /Drum Kit \[dr\].+kit\/wavkit.default.+notes=5.+gain=-7dB.+pan=0.2.+mute=false.+solo=true.+锁定/u);
  assert.doesNotMatch(tracksText.split("\n")[1], /锁定/u);
  assert.ok(inputs.filter(([op]) => op === "inspect_view").every(([, input]) => input.include_notes === false && input.view === "summary"));
  await command("tasks");
  assert.match(notifications.at(-1)!, /music_tui.sh --task 'saved'/u);
  assert.match(notifications.at(-1)!, /legacy/u);
  await command("style", "list");
  assert.match(notifications.at(-1)!, /编曲预设\(5\).*one, two, three, four, five/u);
  await command("prefs", "set default_engine ardour");
  assert.equal((await prefs.load()).default_engine, "ardour");
  assert.deepEqual((v2ToolSchemas.music_project.properties as any).project_ref, { type: "string", minLength: 1 });

  await command("play");
  const latest = join(workspace, ref, "artifacts/_preview_latest.wav");
  assert.equal(played.at(-1), latest);
  const renderCount = inputs.filter(([op]) => op === "audition_render").length;
  await command("audition", "play");
  assert.equal(inputs.filter(([op]) => op === "audition_render").length, renderCount);
  await command("audition", "status");
  assert.match(notifications.at(-1)!, /playing.*0s/u);
  for (const action of ["seek 2", "loop 0 4"]) {
    await command("audition", action);
    assert.match(notifications.at(-1)!, /\/play <start_bar> <end_bar>/u);
  }
  await command("audition", "pause");
  assert.equal(player.status.state, "idle");
  await command("play", "1 3");
  assert.deepEqual(inputs.at(-1)?.[1], { action: "export_wav", artifact: "artifacts/_preview_b1_3.wav", start_bar: 1, end_bar: 3 });
  await command("stop");
  assert.equal(player.status.state, "idle");
  await command("play", "artifacts/_preview_b1_3.wav");
  assert.match(played.at(-1)!, /_preview_b1_3.wav$/u);
  const playedCount = played.length;
  await command("play", "../other/evil.wav");
  await command("play", "3 1");
  assert.equal(played.length, playedCount);
  ++revision;
  await command("play");
  assert.equal(inputs.at(-1)?.[1].artifact, "artifacts/_preview_latest.wav");

  const editor = handle.interactiveMode.editor;
  editor.setText("/export wav release");
  editor.handleInput("\r");
  await waitFor(() => inputs.some(([, input]) => input.artifact === "artifacts/release.wav"));
  for (let attempt = 0; attempt < 50 && (await store.load()).last_exported_artifact !== "artifacts/release.wav"; attempt++) await setTimeout(10);
  assert.equal((await store.load()).last_exported_workspace_artifact, ref + "/artifacts/release.wav");
  await command("export", "midi score");
  assert.equal(inputs.at(-1)?.[1].artifact, "artifacts/score.mid");
  await command("export", "stems parts");
  assert.equal(inputs.at(-1)?.[1].directory, "artifacts/parts");
  assert.equal((await store.load()).last_exported_workspace_artifact, ref + "/artifacts/parts/drums.wav");
  assert.match(tail(await readContext()), /"export_stale":false/u);
  ++revision;
  await command("summary");
  assert.match(tail(await readContext()), /"export_stale":true/u);

  await command("revise", "只修改主旋律");
  await waitFor(() => JSON.stringify(handle.runtimeHost.session.messages).includes("只修改主旋律"));
  const revisionPrompt = JSON.stringify(handle.runtimeHost.session.messages);
  assert.match(revisionPrompt, /music_revise/u);
  assert.match(revisionPrompt, /music_audition_render/u);

  assert.ok(statuses.some((line) => /^♪ master_music shortcuts \| lite \| playing \| t=4 r=\d+ \| - \| pop$/u.test(line)));
});

test("V3.4 Ardour /stop also attempts transport stop", async () => {
  const calls: unknown[] = [];
  const player = new LocalAudioPlayer({ hasCommand: () => false });
  const commands = new WorkbenchCommands({
    taskId: "ardour", engineKind: "ardour", player, memory: new MusicInvariantsMemory(),
    initialState: { schema_version: 1, task_id: "ardour", engine_kind: "ardour", active_project_ref: "projects/ardour", updated_at: "" },
    resumedSummary: { revision: 1 },
    invoke: async (tool, _operationId, input) => { calls.push([tool, input]); return success({ state: "stopped" }); },
  });
  await commands.run("stop", "", () => {});
  assert.deepEqual(calls, [["music_audition_render", { action: "audition", transport_action: "stop" }]]);
});

function audioSample(): Buffer {
  const frames = 1024;
  const buffer = Buffer.alloc(44 + frames * 2);
  buffer.write("RIFF");
  buffer.writeUInt32LE(buffer.length - 8, 4);
  buffer.write("WAVEfmt ", 8);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(48_000, 24);
  buffer.writeUInt32LE(96_000, 28);
  buffer.writeUInt16LE(2, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) buffer.writeInt16LE(Math.round(12000 * Math.sin(frame / 12)), 44 + frame * 2);
  return buffer;
}

test("V3.4 real Lite + MCP import an original HQ manifest and reopen a saved project across CLI restarts", { timeout: 45_000 }, async (t) => {
  const root = await isolatedRoot(t);
  const workspace = join(root, "mcp-workspace");
  const packRoot = join(root, "hq");
  const manifest = join(packRoot, "v34", "sound_pack.json");
  await mkdir(resolve(manifest, ".."), { recursive: true });
  await mkdir(join(packRoot, "assets"));
  await mkdir(workspace);
  await writeFile(join(packRoot, "assets", "note.wav"), audioSample());
  await writeFile(join(packRoot, "assets", "lead.sfz"), "<region> sample=note.wav lokey=0 hikey=127 pitch_keycenter=60\n");
  await writeFile(manifest, JSON.stringify({
    pack_id: "v34-pack", name: "V3.4 Test", roles: { lead: { sound_id: "v34.lead", preset_id: "sfz.default", midi_channel: 0 } },
    sounds: [{ sound_id: "v34.lead", format: "sfz", path: "../assets/lead.sfz" }],
  }));
  const binary = process.env.HME_ENGINE_KIND === "lite" && process.env.HME_BINARY ? process.env.HME_BINARY : liteBinary;
  assert.ok(existsSync(binary), "build music-engine --release before this test");
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath, args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: resolve(projectRoot, "../music_integration"), toolProfile: "v2", hqPacksRoot: packRoot,
    env: { HOME: root, TMPDIR: root, PATH: "/usr/bin:/bin", WORKSPACE: workspace, HME_ENGINE_KIND: "lite",
      HME_BINARY: binary, HME_AUDIO_BACKEND: "dummy", HME_ALLOWED_SOUND_DIRS: buildAllowedSoundDirs(packRoot, {}) },
  }));
  try {
    const call = async (operation: CapabilityRequest["operation"], input: Record<string, unknown>) => {
      const response = await port.invoke({ operation, input, operation_id: "v34-real:" + JSON.stringify(input) });
      assert.equal(response.status, "succeeded", JSON.stringify(response.result));
      return response.result as Record<string, any>;
    };
    const first = await call("project", { action: "create", name: "v34-real" });
    await call("sound", { action: "pack_import", path: manifest, allow_external_paths: true });
    const lead = await call("arrange", { action: "create_track", kind: "midi", name: "Lead" });
    await call("sound", { action: "pack_apply", pack_id: "v34-pack", track_role_map: { [lead.track_id]: "lead" }, apply_default_mix: false });
    await call("arrange", { action: "edit_midi", track_id: lead.track_id, notes: [{ pitch: 60, start: 0, length: 0.5, velocity: 90, channel: 0 }] });
    await call("project", { action: "save" });
    const wav = await call("audition_render", { action: "export_wav", artifact: "artifacts/first.wav" });
    const midi = await call("audition_render", { action: "export_midi", artifact: "artifacts/first.mid" });
    const stems = await call("audition_render", { action: "export_all_stems", directory: "artifacts/first_stems" });
    assert.equal(wav.workspace_artifact, first.project_ref + "/artifacts/first.wav");
    assert.equal(midi.workspace_artifact, first.project_ref + "/artifacts/first.mid");
    assert.ok(stems.stems[0].workspace_artifact.startsWith(first.project_ref + "/artifacts/first_stems/"));
    assert.equal((await readFile(resolveSafeWorkspaceWav(workspace, wav.workspace_artifact, first.project_ref))).toString("ascii", 0, 4), "RIFF");

    await call("project", { action: "close" });
    const second = await call("project", { action: "create", name: "other" });
    assert.notEqual(second.project_ref, first.project_ref);
    // Close on the wire so the CapabilityPort still has the previous session ID cached.
    await port.client.invokeMcpTool("music_project", { action: "close" });
    const refOpen = await call("project", { action: "open", project_ref: first.project_ref });
    assert.equal(refOpen.project_ref, first.project_ref);

    const store = new WorkbenchStateStore(root, "v34-real", "lite");
    await store.update({ active_project_ref: first.project_ref, active_project_name: "V3.4 Test", active_pack_id: "v34-pack",
      last_exported_artifact: wav.artifact, last_exported_workspace_artifact: wav.workspace_artifact, last_exported_revision: first.revision });
    const memory = new MusicInvariantsMemory();
    memory.bindSession(first.session_id, 20);
    memory.lockScope({ target: lead.track_id, start_bar: 0, end_bar: 1, reason: "续作保留" });
    const memoryPath = join(root, "music_invariants.json");
    await memory.saveToFile(memoryPath);
    await port.close();

    const entry = ["--experimental-strip-types", "scripts/start_isolated_tui.ts", "--mode", "mcp", "--engine", "lite",
      "--tool-profile", "v2", "--task", "v34-real", "--isolation-root", root];
    const cli = async (commands: string) => {
      const child = spawn(process.execPath, entry, {
        cwd: projectRoot, env: { ...process.env, HME_BINARY: binary, HME_ALLOWED_SOUND_DIRS: buildAllowedSoundDirs(packRoot, {}) },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.stdin.end(commands);
      const [code] = await once(child, "close");
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stdout, /自动续开工程失败|TUI_ACTION=REJECTED/u);
      return stdout;
    };
    const resumed = await cli("/summary\n/tracks\n/style list\n/export wav restarted\n/quit\n");
    assert.match(resumed, /MCP summary rev=\d+ tracks=1 BPM=120/u);
    assert.match(resumed, /Lead.*v34.lead\/sfz.default.*notes=1.*锁定/u);
    assert.match(resumed, /pop_ballad_band/u);
    assert.match(resumed, /artifacts\/restarted.wav.*\/play/u);
    const restored = await store.load();
    assert.equal(restored.active_project_ref, first.project_ref);
    assert.equal(restored.last_exported_workspace_artifact, first.project_ref + "/artifacts/restarted.wav");
    assert.ok(existsSync(resolveSafeWorkspaceWav(workspace, restored.last_exported_workspace_artifact!, first.project_ref)));
    assert.match(await cli("/summary\n"), /tracks=1 BPM=120/u);
    assert.equal((await MusicInvariantsMemory.loadFromFile(memoryPath)).snapshot().locked_scopes.length, 1);

    for (const launcher of ["start_pi_music_tui.ts", "start_isolated_tui.ts"]) {
      const listed = await exec(process.execPath, ["--experimental-strip-types", "scripts/" + launcher, "--list-tasks"], { cwd: projectRoot });
      assert.ok(listed.stdout.trim());
    }
  } finally {
    await port.close();
    const surviving = await Promise.all(residualMusicProcessIds().map(async (pid) => {
      const env = await readFile("/proc/" + pid + "/environ", "utf8").catch(() => "");
      return env.split("\0").includes("WORKSPACE=" + workspace) ? pid : null;
    }));
    assert.deepEqual(surviving.filter(Boolean), []);
  }
});


test("distinct task names keep separate default workspaces and resume identified legacy tasks", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "task-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = (name: string) => defaultWorkbenchRoot(root, name);
  const names = ["春雨", "秋雨", "music-tui", "a b", "a_b", "_a_b_"];
  assert.equal(new Set(await Promise.all(names.map(directory))).size, names.length);
  assert.equal(await directory("a_b"), join(root, "a_b"));
  // Before V4.4 alignment, all Chinese-only names used music-tui.
  const legacy = join(root, "music-tui");
  await new WorkbenchStateStore(legacy, "春雨", "lite").update({ active_project_ref: "projects/spring" });
  assert.equal(await directory("春雨"), legacy);
  assert.notEqual(await directory("秋雨"), legacy);
  assert.notEqual(await directory("music-tui"), legacy);
});

test("V3.4 TUI meters outer retry through agent_settled and blocks a tool on cumulative miss overage", async t => {
  const root = await isolatedRoot(t);
  const requests: string[] = [];
  const operations: string[] = [];
  const baseUrl = "https://tui-budget.test/v1";
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), `${baseUrl}/chat/completions`);
    requests.push(String(init?.body));
    if (requests.length === 2) {
      return new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), {
        status: 429, headers: { "Content-Type": "application/json", "Retry-After": "0" },
      });
    }
    assert.ok(requests.length <= 4);
    const first = requests.length === 1;
    const tool = requests.length !== 4;
    const delta = tool ? { tool_calls: [{ index: 0, id: first ? "inspect" : "blocked", type: "function",
      function: { name: "music_inspect", arguments: '{"view":"summary"}' } }] } : { content: "Done" };
    const usage = first ? { prompt_tokens: 40_000 } : tool ?
      { prompt_tokens: 160_000, prompt_tokens_details: { cached_tokens: 10_000 } } : { prompt_tokens: 150_000 };
    const chunk = { id: "budget-test", model: "gpt-4.1", object: "chat.completion.chunk",
      choices: [{ index: 0, delta, finish_reason: tool ? "tool_calls" : "stop" }], usage };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  });
  const handle = await createPiMusicInteractiveSession({
    isolationRoot: root, taskId: "tui-budget", mode: "mcp", backend: "dummy", terminal: fakeTerminal(),
    runtime: new RuntimeEngine("tui-budget", "s", "b"),
    wwProfile: { providerId: "tui-budget", modelId: "gpt-4.1", api: "openai-completions", baseUrl, apiKey: "test-only" },
    capabilityPort: { async invoke(request) {
      operations.push(request.operation);
      return { operation_id: request.operation_id!, operationId: request.operation_id!, summary: "session",
        status: "succeeded", revision: 1, result: { session_id: "s", revision: 1, tracks: [] } };
    } },
  });
  t.after(() => handle.close());
  const session = handle.runtimeHost.session;
  session.settingsManager.applyOverrides({ retry: { baseDelayMs: 1, provider: { maxRetries: 3 } } });
  await handle.interactiveMode.init();
  const events: string[] = [];
  session.subscribe((event: { type: string }) => events.push(event.type));
  await session.prompt("Inspect the project");
  assert.deepEqual(operations, ["inspect_view"]);
  assert.equal(requests.length, 3);
  assert.deepEqual(events.filter(event => ["agent_start", "auto_retry_start", "agent_settled"].includes(event)),
    ["agent_start", "auto_retry_start", "agent_start", "agent_settled"]);
  const notifications: string[] = [];
  const trace = () => session.extensionRunner.getCommand("trace").handler("", {
    ui: { notify: (message: string) => notifications.push(message) },
  });
  await trace();
  assert.match(notifications.at(-1)!, /raw_input=200000\/2000000 miss_input=190000\/180000/u);
  await session.prompt("Report current status");
  await trace();
  assert.equal(requests.length, 4);
  assert.match(requests[3]!, /Input budget is nearly exhausted/u);
  assert.match(notifications.at(-1)!, /raw_input=150000\/2000000 miss_input=150000\/180000/u);

  await session.prompt("Review these notes: " + "x".repeat(requests[3]!.length));
  await trace();
  assert.equal(requests.length, 4);
  assert.match(notifications.at(-1)!, /raw_input=0\/2000000 miss_input=0\/180000/u);
  assert.match(notifications.at(-2)!, /已达到本轮模型输入预算/u);
});
