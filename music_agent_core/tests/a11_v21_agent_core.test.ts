import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  ExecutionTracer,
  IsolatedPreferenceStore,
  ModelRouter,
  RuntimeEngine,
  withExponentialBackoff,
} from "../packages/runtime-core/src/index.ts";
import {
  MusicInvariantsMemory,
  SectionChunkPlanner,
  fetchStyleBlueprint,
} from "../packages/music-domain/src/index.ts";
import {
  MCP_V2_TOOL_NAMES,
  McpCapabilityPort,
  StdioMcpClient,
  type CapabilityPort,
  type CapabilityRequest,
  type CapabilityResponse,
} from "../packages/integration-port/src/index.ts";
import { buildCacheStableContext, compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import { createPiMusicInteractiveSession, V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/music-tui-runtime.ts";
import { v2ToolDeclarationForModel, v2ToolSchemas } from "../packages/pi-core/src/v2-tool-schemas.ts";
import { musicEngineEnv } from "../scripts/music-engine-env.ts";

const INTEGRATION = resolve(import.meta.dirname, "../../music_integration");
const MCP_SERVER_ENTRY = join(INTEGRATION, "packages/mcp-server/index.ts");

test("A11 ModelRouter role routing, hot-switching, and withExponentialBackoff retry + failover", async () => {
  const router = new ModelRouter([
    { role: "planner", providerId: "ww", modelId: "gpt-strong", api: "openai-responses" },
    { role: "reviser", providerId: "ww", modelId: "gpt-fast", api: "openai-responses" },
    { role: "fallback", providerId: "backup", modelId: "backup-model", api: "openai-completions" },
  ]);
  assert.equal(router.select("planner").modelId, "gpt-strong");
  assert.equal(router.select("reviser").modelId, "gpt-fast");
  router.hotSwitch("reviser", { providerId: "ww", modelId: "gpt-fast-v2", api: "openai-responses" }, "latency_tuning");
  assert.equal(router.select("reviser").modelId, "gpt-fast-v2");
  assert.ok(router.switchHistory.some((ev) => ev.reason === "latency_tuning" && ev.fromModelId === "gpt-fast"));

  // Retry succeeds after two 429 rate-limit failures
  let calls = 0;
  const retried: number[] = [];
  const ok = await withExponentialBackoff(
    async () => {
      calls += 1;
      if (calls < 3) throw new Error("HTTP 429 rate limit exceeded");
      return "composed";
    },
    {
      maxRetries: 3,
      baseDelayMs: 5,
      maxDelayMs: 20,
      jitter: false,
      onRetry: ({ attempt }) => retried.push(attempt),
    },
  );
  assert.equal(ok.value, "composed");
  assert.equal(ok.attempts, 3);
  assert.equal(ok.retries, 2);
  assert.equal(ok.usedFallback, false);
  assert.deepEqual(retried, [1, 2]);

  // Exhausted retries automatically fail over to backup model
  const failover = await withExponentialBackoff(
    async () => {
      throw new Error("503 service temporarily unavailable");
    },
    {
      maxRetries: 1,
      baseDelayMs: 2,
      jitter: false,
      fallbackFn: async () => `served-by:${router.getFallback()!.modelId}`,
    },
  );
  assert.equal(failover.usedFallback, true);
  assert.equal(failover.value, "served-by:backup-model");
});

test("A11 IsolatedPreferenceStore persists strictly inside isolationRoot and rejects host ~/.pi", async () => {
  assert.throws(() => new IsolatedPreferenceStore(join(homedir(), ".pi")));

  const iso = await mkdtemp(join(tmpdir(), "a11-prefs-"));
  try {
    const store = new IsolatedPreferenceStore(iso);
    const initial = await store.load();
    assert.equal(initial.tool_profile, "v2");
    assert.equal(initial.default_backend, "jack");

    const updated = await store.update({
      default_backend: "dummy",
      default_style_id: "lofi_jazz",
      planner_model: "gpt-strong",
      reviser_model: "gpt-fast",
    });
    assert.equal(updated.default_backend, "dummy");
    assert.equal(updated.default_style_id, "lofi_jazz");

    const reloaded = await new IsolatedPreferenceStore(iso).load();
    assert.equal(reloaded.default_backend, "dummy");
    assert.equal(reloaded.default_style_id, "lofi_jazz");
    assert.equal(reloaded.planner_model, "gpt-strong");
  } finally {
    await rm(iso, { recursive: true, force: true });
  }
});

test("A11 ExecutionTracer summarizes latency/batch/retries and writes sanitized trace inside isolationRoot", async () => {
  const iso = await mkdtemp(join(tmpdir(), "a11-trace-"));
  try {
    const tracer = new ExecutionTracer("a11-demo-task");
    tracer.recordTool({ tool: "music_style", action: "blueprint", status: "succeeded", duration_ms: 42, batched: false, retries: 0 });
    tracer.recordTool({ tool: "music_batch", status: "succeeded", duration_ms: 180, batched: true, retries: 1 });
    tracer.recordTurn({ model_id: "gpt-strong", input_tokens: 12000, output_tokens: 800, cache_read_tokens: 6000, duration_ms: 1400 });
    tracer.recordFailover();

    const summary = tracer.summarize();
    assert.equal(summary.tool_calls, 2);
    assert.equal(summary.batch_calls, 1);
    assert.equal(summary.batch_hit_ratio, 0.5);
    assert.equal(summary.total_retries, 1);
    assert.equal(summary.failovers, 1);
    assert.equal(summary.total_input_tokens, 12000);
    assert.equal(summary.latency_by_tool_ms.music_batch?.avg_ms, 180);

    const savedPath = await tracer.save(iso);
    const content = await readFile(savedPath, "utf8");
    assert.ok(!content.includes("/home/"), "trace file must not leak host /home/ path");
  } finally {
    await rm(iso, { recursive: true, force: true });
  }
});

test("A11 MusicInvariantsMemory & SectionChunkPlanner anchor invariants, respect locked scopes, and verify continuity", async () => {
  const mem = new MusicInvariantsMemory();
  mem
    .updateTimeline({ key: "F", mode: "major", bpm: 92, numerator: 4, denominator: 4, total_bars: 32 })
    .setActiveStyle("user.city_lofi")
    .registerTrackRole("trk-drums", "drums")
    .registerTrackRole("trk-lead", "lead")
    .recordCheckpoint("ver_a")
    .addFeedback("artifacts/v1.wav", "副歌鼓组很好保留，主旋律再明亮一点");
  mem.lockScope({ target: "all", start_bar: 0, end_bar: 4, reason: "intro_approved" });
  mem.lockScope({ target: "drums", start_bar: 12, end_bar: 20, reason: "chorus_groove_locked" });

  assert.equal(mem.isRangeLocked("trk-lead", 0, 4), true);
  assert.equal(mem.isRangeLocked("trk-drums", 12, 20), true);
  assert.equal(mem.isRangeLocked("trk-lead", 12, 20), false);

  const anchor = mem.toCompactAnchor();
  assert.ok(anchor.includes("key=F_major"));
  assert.ok(anchor.includes("bpm=92"));
  assert.ok(anchor.includes("style=user.city_lofi"));
  assert.ok(anchor.includes("LOCKED_DO_NOT_MODIFY"));

  // Cache-stable context keeps system prefix static while injecting <music_invariants>
  const ctx = buildCacheStableContext(
    [{ role: "user", content: "Revise chorus lead" }],
    "STATIC_SYS",
    '{"rev":3}',
    { musicInvariantsAnchor: anchor },
  );
  assert.equal(ctx.cacheStableSystemPrefix, true);
  assert.equal(ctx.messages[0].content, "STATIC_SYS");
  assert.match(ctx.messages.at(-1).content[0].text, /<music_invariants>/u);

  // SectionChunkPlanner fetches blueprint dynamically via CapabilityPort and skips locked intro
  const fakePort: CapabilityPort = {
    async invoke(req: CapabilityRequest): Promise<CapabilityResponse> {
      assert.equal(req.operation, "style");
      return {
        operation_id: req.operation_id ?? "op",
        operationId: req.operation_id ?? "op",
        status: "succeeded",
        summary: "ok",
        result: {
          blueprint: {
            style_id: "user.city_lofi",
            total_bars: 32,
            key: "F",
            mode: "major",
            bpm: 92,
            sections: [
              { name: "Intro", start_bar: 0, end_bar: 4 },
              { name: "Verse", start_bar: 4, end_bar: 12 },
              { name: "Pre-Chorus", start_bar: 12, end_bar: 16 },
              { name: "Chorus", start_bar: 16, end_bar: 24 },
              { name: "Bridge", start_bar: 24, end_bar: 28 },
              { name: "Outro", start_bar: 28, end_bar: 32 },
            ],
          },
        },
      };
    },
  };

  const bp = await fetchStyleBlueprint(fakePort, { style_id: "user.city_lofi", total_bars: 32 });
  const planner = new SectionChunkPlanner(bp.total_bars, bp.sections, mem);
  assert.equal(planner.verifyContinuity().passed, true);
  // Intro (0-4) is locked, so nextPendingChunk jumps directly to Verse (4-12)!
  assert.equal(planner.nextPendingChunk()?.name, "Verse");
  assert.throws(() => planner.markStatus("Intro", "drafted"), /locked/);
  planner.markStatus("Verse", "verified");
  planner.syncToMemory(mem);
  assert.ok(mem.toCompactAnchor().includes("Verse:4-12(verified)"));

  // Discontinuous section plan is caught
  const broken = new SectionChunkPlanner(16, [
    { name: "Intro", start_bar: 0, end_bar: 4 },
    { name: "Chorus", start_bar: 6, end_bar: 16 },
  ]);
  assert.equal(broken.verifyContinuity().passed, false);

  // compactToolPayload slims V2.1 music_revise while preserving protection_passed
  const slimRevise = compactToolPayload("music_revise", {
    action: "humanize",
    track_id: "trk-1",
    notes: [{ pitch: 60, start: 0, length: 1, velocity: 80 }],
    protection_passed: true,
    engine: { added: 4, removed: 4, notes: [{ pitch: 60 }] },
  });
  assert.equal(slimRevise.protection_passed, true);
  assert.equal(slimRevise.notes, undefined);
  assert.equal((slimRevise.engine as any).notes, undefined);
});

test("Pi removes stale and empty markers even when there is no dynamic replacement", () => {
  const system = { role: "system", content: "STATIC_SYS" };
  const user = { role: "user", content: "Inspect <working_memory> as part of this request" };
  const messages = [system,
    { role: "user", content: [{ type: "text", text: "" }], customType: "music-working-memory" }, user,
    { role: "developer", content: " <working_memory></working_memory>\n<session_state /> " },
    { role: "user", content: "<audio_reading_overrides>stale</audio_reading_overrides>" },
    { role: "user", customType: "music-working-memory", content: "old skill instructions" },
  ];
  const empty = buildCacheStableContext(messages, system.content, " ", { skillContext: " " });
  assert.deepEqual(empty.messages, [system, user]);
  const fresh = buildCacheStableContext(messages, system.content, "new");
  assert.deepEqual(fresh.messages.slice(0, -1), [system, user]);
  assert.equal(fresh.messages.at(-1).content[0].text, "<working_memory>new</working_memory>");
  assert.deepEqual(buildCacheStableContext(fresh.messages, system.content, "new"), fresh);
});

test("A11 isolated Pi InteractiveMode with toolProfile=v2 mounts 10 lean composite tools and V2.1 slash commands", async () => {
  const iso = await mkdtemp(join(tmpdir(), "a11-pi-v2-"));
  const runtime = new RuntimeEngine("a11-v2-tui", "sess-a11", "main");
  const musicMemory = new MusicInvariantsMemory().updateTimeline({ key: "C", bpm: 110 }).setActiveStyle("lofi_jazz");
  const preferences = new IsolatedPreferenceStore(iso);
  const tracer = new ExecutionTracer("a11-v2-tui");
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
    taskId: "a11-v2-tui",
    mode: "offline",
    backend: "dummy",
    runtime,
    toolProfile: "v2",
    musicMemory,
    preferences,
    tracer,
    terminal: fakeTerminal,
  });
  try {
    assert.deepEqual([...handle.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
    assert.equal(handle.activeTools.length, 11);
    for (const forbidden of ["bash", "read", "edit", "write", "grep", "find", "ls"]) {
      assert.ok(!handle.activeTools.includes(forbidden), `coding tool ${forbidden} must be excluded`);
    }
    for (const cmd of ["audition", "summary", "style", "checkpoint", "ab", "lock", "prefs", "trace", "music-help"]) {
      assert.ok(handle.registeredCommands.includes(cmd), `expected /${cmd} command registered`);
    }
    await handle.interactiveMode.init();
    assert.ok(written.length > 0, "native Pi InteractiveMode should render cleanly");
    const session = handle.runtimeHost.session;
    const names = ["music_mix", "music_revise", "music_arrange", "music_style"] as const;
    const local: { name: string; parameters: object; description: string }[] = session.agent.state.tools;
    const toolsAdded = local.map(({ name, parameters, description }) => ({ name, parameters, description }));
    const [system] = await session.extensionRunner.emitContext([{ role: "system", content: "Pi", toolsAdded }]);
    for (const name of names) {
      const declaration = system.toolsAdded.find((tool: { name: string }) => tool.name === name);
      assert.deepEqual(declaration, v2ToolDeclarationForModel(name));
      assert.deepEqual(local.find(tool => tool.name === name)?.parameters, v2ToolSchemas[name]);
      assert.ok(Buffer.byteLength(JSON.stringify(declaration.parameters)) < Buffer.byteLength(JSON.stringify(v2ToolSchemas[name])));
    }
  } finally {
    try { handle.interactiveMode.stop?.(); } catch {}
    await handle.close();
    await rm(iso, { recursive: true, force: true });
  }
});

test("A11 live cross-layer MCP toolProfile=v2 exposes 10 tools and serves music_style + music_sound dynamically", async (t) => {
  const engine = musicEngineEnv();
  if (!existsSync(MCP_SERVER_ENTRY) || !existsSync(engine.HME_BINARY)) {
    t.skip("music_integration or configured engine binary missing");
    return;
  }
  const ws = await mkdtemp(join(tmpdir(), "a11-live-mcp-v2-"));
  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["--import", "tsx", MCP_SERVER_ENTRY],
    cwd: INTEGRATION,
    toolProfile: "v2",
    env: {
      ...process.env,
      ...engine,
      WORKSPACE: ws,
      HME_AUDIO_BACKEND: "dummy",
    },
  });
  const port = new McpCapabilityPort(client);
  try {
    const tools = await port.connect();
    assert.equal(tools.length, 10);
    assert.deepEqual([...tools].sort(), [...MCP_V2_TOOL_NAMES].sort());

    const listRes = await port.invoke({ operation: "style", input: { action: "list" } });
    assert.equal(listRes.status, "succeeded");
    const styles = (listRes.result as any)?.styles ?? [];
    assert.ok(styles.some((s: any) => s.style_id === "lofi_jazz"));

    const bp = await fetchStyleBlueprint(port, { style_id: "lofi_jazz", total_bars: 32 });
    assert.equal(bp.total_bars, 32);
    assert.equal(bp.sections.length, 6);
    const planner = new SectionChunkPlanner(bp.total_bars, bp.sections);
    assert.equal(planner.verifyContinuity().passed, true);

    const cat = await port.invoke({ operation: "sound", input: { action: "catalog" } });
    assert.equal(cat.status, "succeeded");
    assert.ok(Array.isArray((cat.result as any)?.resources));
  } finally {
    await port.close();
    await rm(ws, { recursive: true, force: true });
  }
});

test("Pi applies the shared score budgets after a saved checkpoint", async () => {
  const { buildContextWithSystemHook } = await import("../packages/pi-core/src/pi-session-bridge.ts");
  const hook = buildContextWithSystemHook({ instruction: "Arrange", memory: new MusicInvariantsMemory() });
  const checkpoint = { role: "compactionSummary", summary: "Use the existing chorus" };
  const user = (content: string) => ({ role: "user", content });
  const page = (revision: number) => {
    const id = `score-${revision}`;
    const details = { status: "succeeded", session_id: "session", revision, revision_confirmed: true,
      score_summary: { revision, notes: "x".repeat(5500) } };
    return [
      { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "music_inspect", id,
        arguments: { view: "summary" } }] },
      { role: "toolResult", toolName: "music_inspect", toolCallId: id, content: JSON.stringify(details), details },
    ];
  };
  const final = { role: "assistant", stopReason: "stop", content: "Retain the bridge" };
  const history = [checkpoint, user("Check past score"), ...page(1), ...page(2), final, user("Inspect current score"),
    ...[3, 4, 5, 6, 7].flatMap(page)];
  const before = structuredClone(history);
  const { messages } = await hook({ messages: history });
  assert.equal(messages[1], checkpoint);
  const scores = messages.filter(message => message.role === "toolResult")
    .map(message => JSON.parse(message.content));
  assert.equal(scores[0].score_ref.revision, 1);
  assert.equal(scores[1].score_summary.revision, 2);
  assert.deepEqual(scores.slice(2, 6).map(score => score.score_summary.revision), [3, 4, 5, 6]);
  assert.equal(scores[6].score_ref.revision, 7);
  assert.equal(messages.at(-1).customType, "music-working-memory");
  assert.deepEqual(history, before);
});
