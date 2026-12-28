const { randomUUID } = require("node:crypto");
const { mkdtemp, readFile, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { wireText, listenModel } = require("./model-response.cjs");

const resources = path.resolve(__dirname, "../../build/runtime");
const contextManager = () => import("../../src/context-manager.ts");
const runtime = () => import("../../build/runtime/session.mjs");
const memoryModule = () =>
  import("../../../music_agent_core/packages/music-domain/src/music-memory.ts");

async function temp(t, close) {
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "music-context-"));
  t.after(async () => {
    try {
      await close?.();
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  return root;
}
const load = async (root, file = "desktop-chat.json") =>
  JSON.parse(await readFile(path.join(root, file), "utf8"));
const save = (root, file, value) =>
  writeFile(path.join(root, file), JSON.stringify(value));
const snapshotTitle = "工程快照（来自编辑器）";
const isSnapshot = text => text.startsWith(snapshotTitle + "\n");
const currentSnapshot = messages => messages.map(wireText).findLast(isSnapshot);
const currentDirectives = messages => messages.map(wireText).findLast(text => text.includes("\n\n本轮指令（来自编辑器）"));
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const block = (text) => ({ type: "text", text });
const call = (id, name = "music_inspect", args = { view: "summary" }) => ({
  type: "toolCall",
  id,
  name,
  arguments: args,
});
const assistant = (...content) => ({
  role: "assistant",
  content,
  model: "test",
  api: "openai-completions",
  provider: "desktop",
  stopReason: content.some((part) => part.type === "toolCall")
    ? "toolUse"
    : "stop",
  timestamp: 1,
});
const tool = (id, result, isError = false) => ({
  role: "toolResult",
  toolCallId: id,
  toolName: "music_inspect",
  content: [block(JSON.stringify(result))],
  isError,
  timestamp: 1,
});
const anchors = {
  invariants: "key=C_major | LOCKED_DO_NOT_MODIFY=lead@0-4",
  lockedScopes: [{ target: "lead", start_bar: 0, end_bar: 4 }],
};
const long = "音乐编曲🎵".repeat(130);
function historyTurns(count, large = false) {
  return Array.from({ length: count }, (_, n) => [
    user("历史意图 " + n),
    assistant(
      call("older-" + n, "music_inspect", {
        view: "summary",
        ...(large ? { details: [long, long] } : {}),
      }),
    ),
    tool("older-" + n, {
      status: "succeeded",
      revision: n,
      ...(large ? { details: long } : {}),
    }),
    assistant(block("历史回应 " + n)),
  ]).flat();
}

async function modelServer(t, handle) {
  const requests = [];
  const baseUrl = await listenModel(t, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      const entry = {
        request,
        at: Date.now(),
        authorization: req.headers.authorization,
      };
      requests.push(entry);
      await handle(res, request, requests.length);
    } catch (error) {
      res.destroy(error);
    }
  });
  return {
    requests,
    config: {
      modelId: "test",
      baseUrl,
      apiKey: "fixture-token",
    },
  };
}

async function continuationFixture(t, respond, { history, config } = {}) {
  const { createDesktopChat } = await import("../../src/chat-service.ts");
  const { bindOperation } = await import("../../src/desktop-ledger.ts");
  const state = { revision: 4, session_id: "session" };
  const live = {}, calls = [], accounting = [], usage = [], checks = [];
  const turnId = randomUUID(), controller = new AbortController();
  let chat;
  const root = await temp(t, () => chat?.close());
  if (history) await save(root, "desktop-chat.json", history);
  const fixture = { state, live, calls, accounting, usage, checks, turnId, controller, root, generation: "generation-a" };
  const host = {
    beginTurn() {},
    bind: (turn, id, rev) => bindOperation("task", fixture.generation, rev, 7, turn + id),
    event(turn, call, step, fields) {
      if (fields.stage === "request_output") accounting.push({ turn, call, step, ...fields });
      if (fields.stage === "usage") usage.push({ turn, call, step, ...fields });
    },
  };
  // Inspect the real worker's private handshake before Main validates it.
  const { ChildProcess } = require("node:child_process");
  const spawn = ChildProcess.prototype.spawn;
  t.mock.method(ChildProcess.prototype, "spawn", function (...args) {
    const result = spawn.apply(this, args);
    this.prependListener("message", message => {
      fixture.onMessage?.(message);
      if (message.type !== "continuation-check") return;
      checks.push(structuredClone(message));
      fixture.changeBinding?.(message.binding);
    });
    return result;
  });
  chat = await createDesktopChat(root, resources, process.execPath, async (name, params, revision, context) => {
    calls.push({ name, params, revision, context });
    if (fixture.receipt) return fixture.receipt;
    if (name === "music_arrange") state.revision++;
    return { status: "succeeded", revision: state.revision };
  }, async () => {
    fixture.onSnapshot?.();
    return { ...state };
  }, async () => anchors, undefined, undefined, undefined, undefined, undefined, undefined, host);
  chat.getSyncState = () => live;
  chat.timeline = async () => fixture.timeline ?? [];
  const model = await modelServer(t, (res, request, n) => respond(res, request, n, fixture));
  const run = (budgetLimits, prompt = "继续编曲") => chat.prompt(prompt, { ...model.config, ...config }, () => {}, undefined, "detailed",
    { turnId, budgetLimits, signal: controller.signal });
  return Object.assign(fixture, { run, chat, requests: model.requests, host });
}

const thinking = (thinking, thinkingSignature) => ({
  type: "thinking", thinking, ...(thinkingSignature !== undefined && { thinkingSignature }),
});

async function flashStream(messages, limits = { contextWindow: 128000, maxTokens: 32768 }, appliedMix, modelId = "deepseek-flash", task = {}, streamOptions) {
  const { createRequestStream } = await import("../../src/pi-worker.mjs");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const { emptyHistory } = await contextManager();
  const model = { id: modelId, api: "openai-completions", provider: "desktop",
    baseUrl: "https://api.deepseek.com", input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits };
  const packets = [];
  const wrapped = createRequestStream((model, context, options) => {
    packets.push(context.messages);
    return streamSimple(model, context, options);
  }, { ...task, config: { modelId: model.id, baseUrl: model.baseUrl },
    history: { ...emptyHistory(), ...task.history, messages }, state: { revision: 1 }, manualEdits: [], anchors: { ...anchors, appliedMix } }, limits, streamOptions);
  const sent = [];
  const current = [{ role: "system", content: "test", timestamp: 0 }, user("继续编曲")];
  const request = (fetch = respond) => wrapped.streamFn(model, { messages: current }, { apiKey: "fixture", fetch }).result();
  function respond(_, init, usage) {
    sent.push(JSON.parse(init.body));
    const data = JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "收到" }, finish_reason: "stop" }], usage });
    return new Response("data: " + data + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
  }
  return { wrapped, sent, current, request, respond, packets };
}

function batchHistory() {
  const args = { steps: [{ op: "music_arrange", action: "edit_midi", track_id: "lead",
    notes: Array(600).fill({ pitch: 60, length: 1 }) }] };
  const body = { status: "succeeded", revision: 11, completed_step_indexes: [0],
    steps: [{ index: 0, status: "succeeded", clip_id: "clip", track_id: "lead", details: long.repeat(10) }] };
  return [{ ...user("批量修改"), turnId: "old-batch" }, assistant(call("batch", "music_batch", args)),
    { ...tool("batch", body), toolName: "music_batch" }, assistant(block("完成"))];
}

module.exports = {
  resources,
  contextManager,
  runtime,
  memoryModule,
  temp,
  load,
  save,
  snapshotTitle,
  isSnapshot,
  currentSnapshot,
  currentDirectives,
  user,
  block,
  call,
  assistant,
  tool,
  anchors,
  long,
  historyTurns,
  modelServer,
  continuationFixture,
  thinking,
  flashStream,
  batchHistory,
};
