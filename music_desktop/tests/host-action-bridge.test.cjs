const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const Module = require("node:module");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { answer, invokeTool, listenModel, wireText } = require("./fixtures/model-response.cjs");
const { finalHostAction, createHostActionBridge, checkSlash } = require("../dist/host-action-bridge");
const runtime = path.resolve(__dirname, "../build/runtime");

const action = { kind: "restyle", params: { styleId: "jazz" } };
const encode = hostAction => JSON.stringify({ hostAction });
const json = encode(action);
const user = { role: "user", content: "提出建议" };
const assistant = content => ({ role: "assistant", content, stopReason: "stop" });
const done = (...messages) => ({ type: "done", current: [user, ...messages] });
const extract = content => finalHostAction(done(assistant(content)), false);
const deliverables = ["master", "instrumental", "vocal_dry", "vocal_wet"];
const bundle = { action: "render_bundle", directory: "output", deliverables, vocal_track_ids: ["lead"] };

test("only a complete, standalone final assistant reply from this worker turn can propose", () => {
  assert.deepEqual(extract([{ type: "thinking" }, { type: "text", text: json }]), action);
  for (const type of ["delta", "thinking", "aborted", "failure", "tool", "history", "ptc"])
    assert.equal(finalHostAction({ ...done(assistant(json)), type, text: json }, false), undefined);
  for (const text of ["> " + json, "    " + json, "\u0060\u0060\u0060json\n" + json + "\n\u0060\u0060\u0060",
    "举例 " + json, JSON.stringify(json), json + "\n" + json, json + " end", json.slice(0, -1)])
    assert.equal(extract(text), undefined);
  const result = { role: "toolResult", toolName: "music_program", content: json };
  for (const event of [
    { ...done(assistant("ok")), history: [assistant(json)], text: json },
    { type: "done", current: [{ ...user, turnId: "old" }, assistant(json)] },
    done(assistant(json), result), done(result, assistant("ok")), done(assistant(json), assistant("ok")),
    done({ ...assistant(json), stopReason: "length" }), done({ ...assistant(json), source: "engine-receipt" }),
    done(assistant([{ type: "toolCall", text: json }])), done(assistant([{ type: "text", text: json }, { type: "toolCall" }])),
    { ...done(assistant(json)), failure: { code: "failed" } }, { type: "done", text: json },
  ]) assert.equal(finalHostAction(event, false), undefined);
  assert.equal(finalHostAction(done(assistant(json)), true), undefined);
});

test("workflow selectors are bounded, canonical and never accept paths or self-authorization", () => {
  for (const [kind, params] of [
    ["reference", { operation: "pick" }], ["reference", { operation: "save", assetId: "preview-1" }],
    ["style", { operation: "blueprint", id: "pop" }], ["blend", { styleIds: ["pop", "folk"] }],
    ["transcribe", {}], ["restyle", { styleId: "pop" }], ["optimizeMix", { targetTrackIds: ["lead"] }],
    ["vocalRetune", { regionId: "take", trackId: "lead" }],
    ["exportVocalBundle", { deliverables, vocalTrackIds: ["lead"], masterTrimDb: -1, tailSeconds: 2 }],
  ]) {
    assert.deepEqual(extract(encode({ kind, params })), { kind, params });
    assert.equal(extract(encode({ kind, params: { ...params, directory: "/tmp" } })), undefined);
    assert.equal(extract(encode({ kind, params, token: randomUUID() })), undefined);
  }
  for (const [kind, params] of [
    ["run", {}], ["restyle", { styleId: "../file" }], ["restyle", { styleId: "jazz", skeleton_confirmed: true }],
    ["optimizeMix", { mixOnly: false }], ["vocalRetune", { trackId: "x" }], ["blend", { styleIds: ["a", "a"] }],
    ["exportVocalBundle", { deliverables, vocalTrackIds: [] }],
    ["exportVocalBundle", { deliverables: ["master", "master"], vocalTrackIds: [] }],
    ["exportVocalBundle", { deliverables, vocalTrackIds: ["lead"], masterTrimDb: 1 }],
    ["exportVocalBundle", { deliverables, vocalTrackIds: ["lead"], tailSeconds: 61 }],
  ]) assert.equal(extract(encode({ kind, params })), undefined);
});

const binding = { taskId: "p", root: "/p", threadId: "t", turnId: "turn", generation: "g", revision: 3 };
const proposal = { action, generation: "g", revision: 3 };
test("one-shot host binding survives no override, duplicate confirmation, failure or digest drift", async () => {
  const bridge = createHostActionBridge();
  const input = structuredClone(proposal);
  const card = bridge.issue(binding, input);
  assert.equal(card.generation, undefined);
  assert.equal(card.root, undefined);
  input.action.params.styleId = "other";
  card.action.params.styleId = "other";
  const calls = [];
  const execute = async (stored, scope, check) => {
    calls.push(stored);
    assert.deepEqual(scope, binding);
    check();
    return { message: "ok" };
  };
  const confirm = token => bridge.confirm(token, () => binding, execute);
  await assert.rejects(confirm({ token: card.token, action: input.action }), /过期/);
  const first = confirm(card.token);
  await assert.rejects(confirm(card.token), /过期/);
  assert.equal((await first).message, "ok");
  assert.deepEqual(calls, [action]);
  const { token } = bridge.issue(binding, proposal);
  await assert.rejects(bridge.confirm(token, () => binding, async (stored, _, check) => {
    stored.params.styleId = "changed";
    check();
  }), /过期/);
  await assert.rejects(confirm(token), /过期/);
  assert.throws(() => bridge.issue(binding, { ...proposal, revision: 2 }), /过期/);
});

test("switch, turn replacement, reconnect, revision drift, cancel and expiry permanently revoke tokens", async t => {
  const bridge = createHostActionBridge();
  const confirm = (token, live = binding) => bridge.confirm(token, () => live, () => assert.fail("stale execution"));
  for (const delta of [{ taskId: "q" }, { threadId: "u" }, { turnId: "new" }, { generation: "new" }, { revision: 4 }]) {
    const { token } = bridge.issue(binding, proposal);
    await assert.rejects(confirm(token, { ...binding, ...delta }), /过期/);
    await assert.rejects(confirm(token), /过期/);
  }
  const drift = bridge.issue(binding, proposal);
  bridge.observeRevision(binding.taskId, binding.revision + 1);
  await assert.rejects(confirm(drift.token), /过期/);
  const cancelled = bridge.issue(binding, proposal);
  bridge.dismiss(cancelled.token);
  await assert.rejects(confirm(cancelled.token), /过期/);
  const card = bridge.issue(binding, proposal);
  t.mock.method(Date, "now", () => card.expiresAt);
  await assert.rejects(confirm(card.token), /过期/);
});

async function model(t, steps, reply = "已核对") {
  const requests = [];
  const baseUrl = await listenModel(t, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks));
    const step = steps[requests.length];
    requests.push(request);
    if (step) invokeTool(res, "step-" + requests.length, ...step);
    else answer(res, reply);
  });
  return { requests, config: { modelId: "test", baseUrl } };
}

const anchors = { invariants: "", lockedScopes: [] };
const nested = { steps: [{ op: "music_inspect", view: "summary" },
  { tool: "music_batch", args: { steps: [{ name: "music_audition_render", input: bundle }] } }] };
const ptc = args => ["music_program", { code: 'return call("music_audition_render",' + JSON.stringify(args) + ')' }];

async function chatFixture(t, readOnly, steps, reply) {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { config, requests } = await model(t, steps, reply);
  const root = await tempDirectory("bridge-chat-");
  const calls = [], proposals = [];
  const chat = await createDesktopChat(root, runtime, process.execPath, async (name, params) => {
    calls.push([name, params]);
    return { status: "succeeded", revision: 3 };
  }, async () => ({ revision: 3 }), async () => anchors,
  undefined, undefined, undefined, undefined, undefined, undefined, {
    beginTurn() {}, event() {}, bind: () => ({ session_generation: "g", project_revision: 3 }),
  });
  t.after(async () => { await chat.close(); await tempDirectory.remove(root); });
  await chat.prompt("核对当前工程", config, () => {}, undefined, undefined,
    { readOnly, onHostAction: p => proposals.push(p) });
  // A budget reminder can follow the tool result in the same request.
  const receipts = requests.slice(1).map((request, index) =>
    wireText(request.messages.find(message => message.tool_call_id === "step-" + (index + 1))));
  return { calls, proposals, receipts };
}

test("ordinary, nested batch and real QuickJS calls cannot dispatch delivery or host-only execution", async t => {
  const steps = [
    ["music_audition_render", bundle], ["music_batch", nested], ptc(bundle),
    ["music_batch", { steps: [{ op: "music_export_artifact", artifact: "out.wav" }] }],
    ["music_batch", { steps: [{ op: "music_arrange", action: "rearrange_with_style", skeleton_confirmed: true }] }],
    ["music_program", { code: "return " + json }],
  ];
  const { receipts, calls, proposals } = await chatFixture(t, false, steps);
  assert.deepEqual(calls, []);
  assert.deepEqual(proposals, []);
  assert.equal(receipts.length, steps.length);
  for (const receipt of receipts.slice(0, 4)) assert.match(receipt, /desktop_host_confirmation_required/);
  assert.match(receipts[4], /desktop_skeleton_confirmation_required/);
  assert.match(receipts[5], /hostAction/);
});

test("advice allows queries, denies writes and external jobs even when core classifies them as reads", async t => {
  const steps = [
    ["music_inspect", { view: "summary" }],
    ["music_batch", { steps: [{ op: "music_mix", action: "effect_query" }] }],
    ["music_mix", { action: "update", track_id: "lead", volume_db: -3 }],
    ["music_sound", { action: "calibrate" }],
    ["music_batch", { steps: [{ op: "music_style", action: "learn_arranger", save: true }] }],
    ["music_batch", { steps: [{ op: "music_analyze", mode: "audio_transcribe" }] }],
    ptc({ action: "export_wav", artifact: "out.wav" }),
    ["music_batch", nested],
  ];
  const { calls, proposals, receipts } = await chatFixture(t, true, steps, json);
  assert.deepEqual(calls.map(([name]) => name), ["music_inspect", "music_batch"]);
  assert.deepEqual(proposals, []);
  assert.equal(receipts.length, steps.length);
  for (const receipt of receipts.slice(2)) assert.match(receipt, /read_only_explanation/);
});

test("refine rejects the entire candidate batch before the first dispatch", async t => {
  const { refineWithAgent } = await import("../src/chat-service.ts");
  const root = await tempDirectory("bridge-refine-");
  t.after(() => tempDirectory.remove(root));
  for (const step of [["music_audition_render", bundle], ["music_batch", nested]]) {
    const { config } = await model(t, [step]);
    await assert.rejects(refineWithAgent(root, runtime, process.execPath, config, { revision: 3 }, anchors,
      "检查候选", t.signal, async () => assert.fail("unexpected dispatch")), /desktop_host_confirmation_required/);
  }
});

test("slash permissions keep safe queries available and reject self-confirming or external commands", () => {
  for (const text of ["/help", "/tracks", "/read list", "/transcribe providers", "/pack list"]) checkSlash(text, true);
  for (const text of ["/export wav", "/fuse {}", "/imitate generate", "/imitate save", "/transcribe last out=x.mid"])
    assert.throws(() => checkSlash(text, false), /confirmation/);
  for (const text of ["/read fix last bpm=100", "/read list extra", "/read current", "/play", "/stop", "/pack install x", "/restyle jazz", "/compact"])
    assert.throws(() => checkSlash(text, true), /仅提供建议/);
});

test("trusted IPC issues only after settlement, never on replay, and revokes on navigation or cancellation", async t => {
  const { config, requests } = await model(t, [], json);
  const profile = await tempDirectory("bridge-ipc-");
  const ui = path.join(runtime, "index.html");
  const handlers = new Map(), cards = [];
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { url: pathToFileURL(ui).href },
    send(channel, payload) { if (channel === "host-action") cards.push(payload); },
  });
  const event = { sender, senderFrame: sender.mainFrame };
  const original = Module._load;
  let install;
  try {
    Module._load = function (id, ...args) {
      if (id === "electron") return {
        app: { getPath: () => profile }, protocol: { handle() {} },
        ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
      };
      return original.call(this, id, ...args);
    };
    install = require("../dist/project-ipc").installProjects;
  } finally { Module._load = original; }
  const close = install(() => ({ webContents: sender, isDestroyed: () => false }), ui);
  t.after(async () => { await close(); await tempDirectory.remove(profile); });
  const id = randomUUID();
  const call = (op, ...args) => handlers.get("desktop-project")(event, id, op, ...args);
  const confirm = async (...args) => handlers.get("confirm-host-action")(event, ...args);
  const ask = (turnId = randomUUID(), readOnly = false) => call("chat", "核对当前工程", undefined, turnId, undefined, readOnly);
  await call("providerSave", { ...config, id: "fixture", name: "local", protocol: "openai-completions" });
  await call("providerActivate", "fixture");
  const turnId = randomUUID();
  assert.equal(await ask(turnId), json);
  assert.equal(cards.length, 1);
  const state = await call("syncState");
  assert.equal(state.activeTurnId, undefined);
  assert.equal(state.lastCommittedTurnId, cards[0].turnId);
  assert.equal(cards[0].threadId, state.threadId);
  assert.equal(cards[0].projectId, id);
  assert.equal(cards[0].turnId, turnId);
  assert.deepEqual(cards[0].action, action);
  const { token } = cards[0];
  assert.ok(!JSON.stringify(state).includes(token));
  for (const channel of ["confirm-host-action", "dismiss-host-action"])
    assert.throws(() => handlers.get(channel)({ ...event, senderFrame: {} }, token), /无效/);
  await assert.rejects(confirm({ token }), /无效/);
  await assert.rejects(confirm(token, { styleId: "other" }), /无效/);
  await assert.rejects(confirm(token), /尚未接入/);
  await assert.rejects(confirm(token), /过期/);
  await ask(turnId);
  assert.equal(requests.length, 1);
  await ask(randomUUID(), true);
  assert.equal(cards.length, 1);
  await ask();
  assert.equal(cards.length, 2);
  await call("cancelChat", cards[1].turnId);
  await assert.rejects(confirm(cards[1].token), /过期/);
  await ask();
  const current = cards.at(-1);
  await call("createThread", "另一条");
  await call("switchThread", current.threadId);
  await assert.rejects(confirm(current.token), /过期/);
  await ask();
  const other = cards.at(-1);
  await handlers.get("desktop-project")(event, randomUUID(), "createThread", "另一作品");
  await call("switchThread", other.threadId);
  await assert.rejects(confirm(other.token), /过期/);
  await ask();
  const beforeEdit = cards.at(-1);
  const edited = await call("add", "lead", "gm.piano");
  assert.ok(edited.revision > beforeEdit.revision);
  await assert.rejects(confirm(beforeEdit.token), /过期/);
  await ask();
  await handlers.get("dismiss-host-action")(event, cards.at(-1).token);
  await assert.rejects(confirm(cards.at(-1).token), /过期/);
  await ask();
  assert.equal(cards.length, 7);
  sender.emit("render-process-gone");
  await assert.rejects(confirm(cards.at(-1).token), /过期/);
  await assert.rejects(call("command", "/export wav"), /confirmation/);
  await assert.rejects(call("command", { action: "start", kind: "transcribe", text: "last out=test.mid" }), /confirmation/);
  await assert.rejects(call("command", "/read fix last bpm=110", true), /仅提供建议/);
});
