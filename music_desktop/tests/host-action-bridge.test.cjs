const assert = require("node:assert/strict");
const test = require("node:test");
const { createHash, randomUUID } = require("node:crypto");
const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { mkdir, readFile, readdir, writeFile, rm } = require("node:fs/promises");
const path = require("node:path");
const { fileURLToPath, pathToFileURL } = require("node:url");
const Module = require("node:module");
const ts = require("typescript");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { referenceChords } = require("./fixtures/reference-audio.cjs");
const { answer, invokeTool, listenModel, wireText } = require("./fixtures/model-response.cjs");
const { finalHostAction, createHostActionBridge, checkedVocalBundleRequest, checkSlash } = require("../src/host-action-bridge.ts");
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

test("only a complete final assistant reply from this worker turn can propose", () => {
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

test("one standalone proposal block may have bounded prose but no wrappers, duplicate keys or extra fields", () => {
  const blend = { kind: "blend", params: { styleIds: ["pop_ballad", "jazz_swing"] } };
  const save = { kind: "reference", params: { operation: "save", assetId: "preview-1" } };
  assert.deepEqual(extract("先给个方案思路。\n\n请点击确认。\n\n" + encode(blend) + "\n\n可以再调整比例。"), blend);
  assert.deepEqual(extract("将参考预览 `synthetic-motif` 保存到本机。\r\n" + encode(save)), save);
  assert.deepEqual(extract(json + "\n请先确认。"), action);
  const retune = { kind: "vocalRetune", params: { trackId: "lead", regionId: "take" } };
  const explanation = "已核对片段中的第一处持续音，候选只降低该音的音高，保留颤音和伴奏。".repeat(15) + "\n";
  assert.deepEqual(extract(explanation + encode(retune)), retune);
  const boundary = "🎵".repeat(1023) + "。\n";
  assert.deepEqual(extract(boundary + json), action);
  assert.equal(extract(boundary + json + "\n请确认。"), undefined);
  for (const block of [explanation + json + "\n" + encode(save), json + "\n{}", "[\n" + json + "\n]",
    '{"hostAction":' + JSON.stringify(save) + ',' + json.slice(1),
    encode({ ...action, params: { ...action.params, path: "/outside" } }),
    JSON.stringify({ hostAction: action, token: "fake" }), "> " + json, "    " + json,
    "```json\n" + json + "\n```"])
    assert.equal(extract("请确认。\n" + block + "\n等待确认。"), undefined);
});

test("workflow selectors are bounded, canonical and never accept paths or self-authorization", () => {
  for (const [kind, params] of [
    ["reference", { operation: "pick" }], ["reference", { operation: "save", assetId: "preview-1" }],
    ["style", { operation: "blueprint", id: "pop" }], ["blend", { styleIds: ["pop", "folk"] }],
    ["transcribe", {}], ["restyle", { styleId: "pop" }], ["optimizeMix", { targetTrackIds: ["lead"] }],
    ["restyle", { styleId: "fusion", arrangerId: "learned", formId: "compact_6part" }],
    ["vocalRetune", { regionId: "take", trackId: "lead" }],
    ["exportVocalBundle", { deliverables, vocalTrackIds: ["lead"], masterTrimDb: -1, tailSeconds: 2 }],
  ]) {
    assert.deepEqual(extract(encode({ kind, params })), { kind, params });
    assert.equal(extract(encode({ kind, params: { ...params, directory: "/tmp" } })), undefined);
    assert.equal(extract(encode({ kind, params, token: randomUUID() })), undefined);
  }
  for (const [kind, params] of [
    ["run", {}], ["restyle", { styleId: "../file" }], ["restyle", { styleId: "jazz", skeleton_confirmed: true }],
    ["restyle", { styleId: "fusion", arrangerId: "C:\\arbitrary" }], ["transcribe", { assetId: "/tmp/hook.wav" }],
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
  for (const delta of [{ taskId: "q" }, { root: "/q" }, { threadId: "u" }, { turnId: "new" }, { generation: "new" }, { revision: 4 }]) {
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

test("the deadline is checked again after a confirmed action has waited", async t => {
  const bridge = createHostActionBridge();
  const card = bridge.issue(binding, proposal);
  let resume;
  const work = bridge.confirm(card.token, () => binding, async (_, __, check) => {
    await new Promise(resolve => { resume = resolve; });
    check();
    assert.fail("expired action dispatched");
  });
  t.mock.method(Date, "now", () => card.expiresAt);
  resume();
  await assert.rejects(work, /过期/);
  await assert.rejects(bridge.confirm(card.token, () => binding, () => assert.fail("replayed action")), /过期/);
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
    else answer(res, typeof reply === "function" ? reply() : reply);
  });
  return { requests, config: { modelId: "test", baseUrl } };
}

const anchors = { invariants: "", lockedScopes: [] };
const nested = { steps: [{ op: "music_inspect", view: "summary" },
  { tool: "music_batch", args: { steps: [{ name: "music_audition_render", input: bundle }] } }] };
const ptc = args => ["music_program", { code: 'return call("music_audition_render",' + JSON.stringify(args) + ')' }];

async function chatFixture(t, readOnly, steps, reply, { host, vocalTask, text = "核对当前工程" } = {}) {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const { config, requests } = await model(t, steps, reply);
  const root = await tempDirectory("bridge-chat-");
  const calls = [], proposals = [];
  const chat = await createDesktopChat(root, runtime, process.execPath, async (name, params) => {
    calls.push([name, params]);
    return { status: "succeeded", revision: 3 };
  }, async () => ({ revision: 3 }), async () => anchors,
  undefined, undefined, undefined, undefined, undefined, undefined, {
    beginTurn() {}, event() {}, bind: () => ({ session_generation: "g", project_revision: 3 }), ...host,
  });
  t.after(async () => { await chat.close(); await tempDirectory.remove(root); });
  await chat.prompt(text, config, () => {}, undefined, undefined,
    { readOnly, vocalTask, onHostAction: p => proposals.push(p) });
  // A budget reminder can follow the tool result in the same request.
  const receipts = requests.slice(1).map((request, index) =>
    wireText(request.messages.find(message => message.tool_call_id === "step-" + (index + 1))));
  return { calls, proposals, receipts, state: chat.syncState(), requests };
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

test("style and reference reads stay available in advice, including reference queries classified by Core", async t => {
  const reads = [{ action: "list" }, { action: "get", style_id: "pop_ballad" },
    { action: "blueprint", style_id: "pop_ballad" }, { action: "arranger_list" },
    { action: "arranger_get", arranger_id: "jazz_combo" }, { action: "list_reference_bundles" },
    { action: "get_reference_bundle", bundle_id: "midi.reference_fixture" }];
  const gated = [{ action: "blend", style_a: "pop_ballad", style_b: "jazz_swing", new_style_id: "x" },
    { action: "save_reference_bundle", preview_id: "a".repeat(64) }];
  for (const readOnly of [false, true]) {
    const { calls, receipts } = await chatFixture(t, readOnly, [...reads, ...gated].map(input => ["music_style", input]));
    assert.deepEqual(calls.map(([, input]) => input.action), reads.map(input => input.action));
    for (const receipt of receipts.slice(-2)) assert.match(receipt, /confirmation_required|read_only_explanation/);
  }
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

function loadProjectIPC(electron) {
  // The slice builds the service bundle only. Load the current main process
  // graph in memory so this test cannot pass against a stale dist/.
  const source = pathToFileURL(path.resolve(__dirname, "../src") + path.sep).href;
  const hooks = Module.registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL?.startsWith(source) && specifier.startsWith(".") && !specifier.endsWith(".ts")) {
        try { return next(specifier, context); }
        catch (error) {
          if (!["MODULE_NOT_FOUND", "ERR_MODULE_NOT_FOUND"].includes(error.code)) throw error;
          return next(specifier.replace(/\.js$/, "") + ".ts", context);
        }
      }
      return next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith(source) || !url.endsWith(".ts")) return next(url, context);
      const fileName = fileURLToPath(url);
      const { outputText } = ts.transpileModule(readFileSync(fileName, "utf8"), {
        fileName, compilerOptions: { module: ts.ModuleKind.Node16, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
      });
      return { format: "commonjs", source: outputText, shortCircuit: true };
    },
  });
  const original = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === "electron" ? electron : original.call(this, id, ...args);
    };
    const main = require.resolve("../src/project-ipc.ts");
    delete require.cache[main];
    return require(main).installProjects;
  } finally {
    Module._load = original;
    hooks.deregister();
  }
}

async function ipcFixture(t, pick = () => ({ canceled: true, filePaths: [] })) {
  let reply = json;
  const steps = [];
  const { config, requests } = await model(t, steps, () => reply);
  function script(...tools) {
    reply = "已核对";
    steps.length = requests.length;
    steps.push(...tools);
  }
  const profile = await tempDirectory("bridge-ipc-");
  const ui = path.join(runtime, "index.html");
  const handlers = new Map(), cards = [];
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: { url: pathToFileURL(ui).href },
    send(channel, payload) {
      // The renderer expires the pending card on null. Only proposals create cards.
      if (channel === "host-action" && payload !== null) cards.push(payload);
    },
  });
  const event = { sender, senderFrame: sender.mainFrame };
  const install = loadProjectIPC({
    app: { getPath: () => profile }, protocol: { handle() {} },
    dialog: { showOpenDialog: async (_, options) => pick(options) },
    ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
  });
  const close = install(() => ({ webContents: sender, isDestroyed: () => false }), ui);
  t.after(async () => { await close(); await tempDirectory.remove(profile); });
  const id = randomUUID();
  const call = (op, ...args) => handlers.get("desktop-project")(event, id, op, ...args);
  const confirm = async (...args) => handlers.get("confirm-host-action")(event, ...args);
  const ask = (turnId = randomUUID(), readOnly = false) => call("chat", "核对当前工程", undefined, turnId, undefined, readOnly);
  await call("providerSave", { ...config, id: "fixture", name: "local", protocol: "openai-completions" });
  await call("providerActivate", "fixture");
  async function requestProposal(kind, params, text) {
    reply = encode({ kind, params });
    return call("chat", text, undefined, randomUUID(), undefined, false);
  }
  async function propose(kind, params, text = "核对当前工程") {
    const count = cards.length;
    assert.equal(await requestProposal(kind, params, text), reply);
    assert.equal(cards.length, count + 1);
    return cards.at(-1).token;
  }
  return { profile, root: path.join(profile, "tasks", id), call, ask, requestProposal, propose, confirm, handlers, cards, event, id, sender, requests, script };
}

test("trusted IPC issues only after settlement, never on replay, and revokes on navigation or cancellation", async t => {
  const { call, ask, confirm, handlers, cards, event, id, sender, requests } = await ipcFixture(t);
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
  assert.equal((await confirm(token)).code, "restyle_midi_required");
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

test("confirmed style queries, blueprint and fusion reach the library through trusted IPC", async t => {
  const { propose, confirm, call } = await ipcFixture(t, () => assert.fail("style must not open a picker"));
  const run = async (kind, params) => confirm(await propose(kind, params));
  const before = (await call("summary")).revision;
  for (const [operation, id, pattern] of [
    ["list", undefined, /pop_ballad/], ["get", "pop_ballad", /pop_ballad.*BPM/],
    ["blueprint", "pop_ballad", /BPM[\s\S]+（1–/], ["arranger_list", undefined, /jazz_combo/],
    ["arranger_get", "jazz_combo", /jazz_combo[\s\S]+曲式/],
  ]) {
    const result = await run("style", { operation, id });
    assert.equal(result.status, "succeeded");
    assert.match(result.message, pattern);
  }
  const token = await propose("blend", { styleIds: ["pop_ballad", "jazz_swing"] });
  const fused = await confirm(token);
  assert.equal(fused.status, "succeeded");
  const id = fused.message.match(/blend-[a-f0-9-]+/)[0];
  assert.match((await run("style", { operation: "get", id })).message, new RegExp(id));
  await assert.rejects(confirm(token), /过期/);
  assert.equal((await call("summary")).revision, before);
  assert.equal((await run("blend", { styleIds: ["pop_ballad", "jazz_swing", "lofi"] })).status, "needs_input");
});

test("native reference picker reads MIDI staging, verifies SHA, saves a confirmed preview and preserves the separate skill grant", async t => {
  const midi = Buffer.from("4d546864000000060000000101e04d54726b0000000d00903c648360803c0000ff2f00", "hex");
  let file, picks = 0;
  const { profile, root, propose, confirm, call, requests, cards } = await ipcFixture(t, options => {
    picks++;
    assert.deepEqual(options.properties, ["openFile"]);
    assert.ok(options.filters[0].extensions.includes("midi"));
    return { canceled: false, filePaths: [file] };
  });
  file = path.join(profile, "本地 MIDI.mid");
  await writeFile(file, midi);
  const run = async (kind, params) => confirm(await propose(kind, params));
  assert.match((await run("reference", { operation: "list" })).message, /暂无/);
  const token = await propose("transcribe", {});
  assert.equal(picks, 0);
  await assert.rejects(confirm(token, { file }), /无效/);
  const preview = await confirm(token);
  assert.match(preview.message, /MIDI/);
  assert.equal(picks, 1);
  assert.match(preview.asset.previewId, /^[a-f0-9]{64}$/);
  assert.equal((await call("currentReference")).reading_key.split(":")[0], createHash("sha256").update(midi).digest("hex"));
  assert.ok(!(await readdir(root, { recursive: true })).some(name => name.endsWith(".mid")));
  assert.equal((await run("reference", { operation: "save", assetId: "a".repeat(24) })).status, "needs_input");
  const label = createHash("sha256").update("reference\0" + preview.asset.previewId).digest("hex").slice(0, 24);
  assert.ok(JSON.stringify(requests.at(-1).messages).includes(label));
  assert.deepEqual((await run("reference", { operation: "get", assetId: label })).asset, preview.asset);
  const saveToken = await propose("reference", { operation: "save", assetId: label }, "保存刚才的预览");
  assert.equal(cards.at(-1).action.params.assetId, preview.asset.previewId);
  const saved = await confirm(saveToken);
  assert.match(saved.asset.bundleId, /^midi\./);
  const library = JSON.parse(await readFile(path.join(root, "references", "library.json"), "utf8"));
  assert.equal(library.bundles[0].manifest.source_sha256, createHash("sha256").update(midi).digest("hex"));
  assert.match((await run("reference", { operation: "list" })).message, new RegExp(saved.asset.bundleId));
  assert.deepEqual((await run("reference", { operation: "get", assetId: saved.asset.bundleId })).asset, saved.asset);
  assert.deepEqual((await run("transcribe", { assetId: saved.asset.bundleId })).asset, saved.asset);
  assert.equal(picks, 1);
  assert.deepEqual((await call("currentReference")).bundle.bundle_id, saved.asset.bundleId);
  const grant = await call("command", { action: "useReference", asset: saved.asset });
  const withGrant = () => call("chat", "使用 $" + grant.skillId + " 核对素材", undefined, randomUUID(),
    undefined, false, { referenceAction: grant.token });
  assert.equal(typeof await withGrant(), "string");
  const previous = requests.length;
  const reuse = await withGrant();
  assert.equal(typeof reuse, "object");
  assert.equal(requests.length, previous);
  assert.ok(!JSON.stringify(requests).includes(file));
  assert.ok(!JSON.stringify(requests).includes(grant.token));
  assert.ok(!JSON.stringify(requests).includes(preview.asset.previewId));
});

test("audio read hands a pinned reference to transcription, and missing media reopens the picker", async t => {
  let file, picks = 0;
  const { profile, root, propose, confirm, call, requests } = await ipcFixture(t, () => {
    picks++;
    return file ? { canceled: false, filePaths: [file] } : { canceled: true, filePaths: [] };
  });
  const run = async (kind, params) => confirm(await propose(kind, params));
  file = path.join(profile, "私有参考音频.wav");
  const bytes = referenceChords();
  await writeFile(file, bytes);
  const picked = await run("reference", { operation: "pick" });
  assert.equal(picked.status, "succeeded");
  const reading = await call("currentReference");
  assert.equal(picked.asset.referenceId, reading.reference_id);
  assert.equal(reading.reading_key.split(":")[0], createHash("sha256").update(bytes).digest("hex"));
  assert.equal((await run("transcribe", { assetId: "missing.reference" })).status, "needs_input");
  const transcribed = await run("transcribe", { assetId: picked.asset.referenceId });
  assert.equal(transcribed.status, "succeeded");
  assert.match(transcribed.message, /扒谱和曲风提取预览/);
  assert.equal(transcribed.asset.previewId, (await call("currentReference")).preview.preview_id);
  assert.equal(picks, 1);
  await rm(path.join(root, "references", reading.reference_id + ".wav"));
  const privateFile = file;
  file = undefined;
  const cancelled = await run("transcribe", { assetId: picked.asset.referenceId });
  assert.equal(cancelled.status, "cancelled");
  assert.equal(picks, 2);
  assert.ok(!JSON.stringify(requests).includes(privateFile));
  assert.ok(!JSON.stringify(requests).includes("ref://workspace_refs/"));
});

test("navigation while the picker is open invalidates confirmation before any file read", async t => {
  let release, pickerOpened;
  const opened = new Promise(resolve => { pickerOpened = resolve; });
  const { root, propose, confirm, call } = await ipcFixture(t, () => {
    pickerOpened();
    return new Promise(resolve => { release = resolve; });
  });
  const token = await propose("transcribe", {});
  const execution = confirm(token);
  await opened;
  const switched = call("createThread", "另一个线程");
  release({ canceled: false, filePaths: [path.join(root, "never-read.mid")] });
  await assert.rejects(execution, /过期/);
  await switched;
  await assert.rejects(confirm(token), /过期/);
  assert.equal(await call("currentReference"), null);
});

test("restyle checks the stored skeleton, uses the five-layer resolver and protects the locked lead", async t => {
  const { root, call, propose, confirm } = await ipcFixture(t, () => assert.fail("restyle must not open a picker"));
  const run = async (kind, params) => confirm(await propose(kind, params));
  const runRestyle = styleId => run("restyle", { styleId });
  const lead = (await call("add", "Lead melody", "gm.piano")).tracks[0].track_id;
  const withBass = await call("add", "Bass", "gm.acoustic_bass");
  const bass = withBass.tracks.find(track => track.track_id !== lead).track_id;
  const withLead = await call("note", lead, 67, 0.4, 0.75, 108, withBass.revision);
  await call("note", bass, 43, 0, 1, 76, withLead.revision);
  const score = path.join(root, (await readdir(root, { recursive: true })).find(name => path.basename(name) === "project.mproj.json"));
  const readScore = async (file = score) => JSON.parse(await readFile(file, "utf8"));
  const before = await readScore();
  const initial = await runRestyle("jazz_swing");
  assert.equal(initial.status, "needs_input");
  assert.equal(initial.code, "confirmed_skeleton_required");
  assert.deepEqual(initial.missingFields, ["source_skeleton"]);
  assert.ok(!initial.protectionId);
  const checkpoint = path.join(root, "checkpoints", before.session_id);
  await mkdir(checkpoint, { recursive: true });
  const blueprint = { key: "C", sections: [{ id: "verse", name: "Verse", start_bar: 0, end_bar: 2,
    harmony_progression: ["C"] }] };
  const seed = () => writeFile(path.join(checkpoint, "arrangement"), JSON.stringify({ blueprint }));
  await seed();
  assert.equal((await runRestyle("jazz_swing")).code, "confirmed_skeleton_required");
  blueprint.sections[0].harmony_progression.push("G");
  await seed();
  const fused = await run("blend", { styleIds: ["pop_ballad", "jazz_swing"] });
  const styleId = fused.message.match(/blend-[a-f0-9-]+/)[0];
  const unmapped = await runRestyle(styleId);
  assert.equal(unmapped.status, "needs_input");
  assert.deepEqual(unmapped.missingFields, ["arranger_id"]);
  assert.ok(!unmapped.protectionId);

  const tier = { harmony: { mode: "block_comp" }, bass: { mode: "root_pedal" }, drums: { mode: "tacet" } };
  const mapping = {
    schema_version: 1, name: "Fixture arranger", description: "Reference accompaniment fixture",
    tags: [], source: "user_saved", builtin: false, supported_styles: [styleId], supported_forms: ["compact_6part"],
    supported_meters: [{ numerator: 4, denominator: 4 }], glue_roles: ["strings"],
    energy_tiers: { low_max: 0.4, mid_max: 0.68 },
    accompaniment: { low: tier, mid: tier, high: tier },
    glue: { bed_mode: "sustained_pad", response_mode: "lyrical_counter_fill", pickup_mode: "diatonic_swell", onset_steps: [0] },
  };
  await mkdir(path.join(root, "arrangers"));
  await writeFile(path.join(root, "arrangers", "library.json"), JSON.stringify({
    schema_version: 1, arrangers: ["fixture-a", "fixture-b"].map(arranger_id => ({ ...mapping, arranger_id })),
  }));
  const ambiguous = await runRestyle(styleId);
  assert.equal(ambiguous.status, "needs_input");
  assert.equal(ambiguous.code, "restyle_mapping_ambiguous");
  assert.deepEqual(ambiguous.missingFields, ["arranger_id"]);
  assert.ok(!ambiguous.protectionId);

  const applied = await run("restyle", { styleId, arrangerId: "fixture-a", formId: "compact_6part" });
  assert.equal(applied.status, "succeeded", applied.message);
  assert.equal(applied.code, "restyle_applied");
  assert.match(applied.protectionId, /^v-/);
  const versions = await call("listVersions");
  assert.ok(versions.items.some(v => v.id === applied.protectionId && v.kind === "protection" && v.valid));
  const protectedFile = path.join(path.dirname(score), ".checkpoint-" + applied.protectionId.slice(2) + ".json");
  assert.deepEqual(await readScore(protectedFile), before);
  const after = await readScore();
  const track = (score, id) => score.tracks.find(item => item.track_id === id);
  assert.deepEqual(track(after, lead).notes, track(before, lead).notes);
  assert.deepEqual(track(after, lead).clips, track(before, lead).clips);
  assert.notDeepEqual(track(after, bass).clips, track(before, bass).clips);
  const { arrangement_spec } = JSON.parse(await readFile(path.join(checkpoint, "arrangement"), "utf8"));
  assert.deepEqual(arrangement_spec.style_recipe, {
    form_layer: { form_id: "compact_6part" },
    harmony_layer: { style_id: styleId, reharmonize_mode: "keep" },
    arrangement_layers: { drums_groove: "fixture-a", bass: "fixture-a", harmony_comping: "fixture-a",
      strings_pad: "fixture-a", lead_phrasing: "inherit" },
    instrument_layer: {},
    mix_layer: { preset: "v32_glued" },
  });
});

const target = { track_id: "voice", region_id: "take" };
const vocalReads = [
  ["music_inspect", { view: "vocal_edits", ...target }],
  ["music_analyze", { mode: "vocal_notes", ...target }],
];
function patchFor({ track_id, region_id, revision }, digest) {
  return ["music_revise", { action: "vocal_patch", track_id, region_id, operation_id: randomUUID(),
    expected_revision: revision, expected_source_sha256: digest, patch: { op: "set", strength: 0.4 } }];
}

test("vocal consultations use only live reads, including the guided entry and advice mode", async t => {
  for (const [readOnly, vocalTask] of [[false, undefined], [false, "vocal-retune"], [true, undefined]]) {
    let opened = 0;
    const { calls, state, receipts, proposals } = await chatFixture(t, readOnly, [...vocalReads,
      patchFor({ ...target, revision: 3 }, "a".repeat(64))],
      encode({ kind: "vocalRetune", params: { trackId: "voice", regionId: "take" } }), {
      text: vocalTask ? "人声音准怎么样？只说说修音建议。" : "一般应该怎么修音才能自然一些？", vocalTask,
      host: { vocalCandidate: { async begin() { opened++; throw Error("unexpected draft"); } } },
    });
    assert.equal(opened, 0);
    assert.deepEqual(proposals, []);
    assert.equal(state.vocalCandidate, undefined);
    assert.deepEqual(calls.map(([name]) => name), ["music_inspect", "music_analyze"]);
    assert.match(receipts.at(-1), readOnly ? /read_only_explanation/ : /desktop_host_confirmation_required/);
  }
});

test("isolated mix preflight denies live tool, batch and PTC writes before a single proposal", async t => {
  const update = { action: "update", track_id: "voice", volume_db: -2 };
  const mix = { kind: "optimizeMix", params: { targetTrackIds: ["voice"] } };
  const { calls, proposals, receipts, requests } = await chatFixture(t, false, [
    ["music_inspect", { view: "audio_regions", track_id: "voice" }],
    ["music_mix", update],
    ["music_batch", { steps: [{ op: "music_inspect", view: "summary" }, { op: "music_mix", ...update }] }],
    ["music_program", { code: 'return call("music_mix",' + JSON.stringify(update) + ')' }],
  ], "请确认目标主唱轨。\n" + encode(mix), {
    text: "给合成主唱插入温和的 De-esser，再给我等响 A/B 试听的隔离候选。实际加上效果，伴奏保持。",
  });
  assert.match(JSON.stringify(requests[0].messages), /禁止在提议回合用 music_mix/);
  assert.deepEqual(calls.map(([name]) => name), ["music_inspect"]);
  assert.equal(receipts.length, 4);
  for (const receipt of receipts.slice(1)) assert.match(receipt, /desktop_host_confirmation_required/);
  assert.deepEqual(proposals, [{ action: mix, revision: 3, generation: "g" }]);
});

test("prior consent permits vocal analysis but cannot open a draft, even via PTC", async t => {
  const patch = patchFor({ ...target, revision: 3 }, "a".repeat(64));
  const retune = { kind: "vocalRetune", params: { trackId: "voice", regionId: "take" } };
  let opened = 0;
  const { calls, proposals, receipts, state, requests } = await chatFixture(t, false, [
    ...vocalReads, patch, ["music_program", { code: 'return call("music_revise",' + JSON.stringify(patch[1]) + ')' }],
  ], encode(retune), {
    text: "请测第一处持续音，把它轻轻降 25 音分。先让我确认，再做隔离试听候选，我会自己采纳。",
    host: { vocalCandidate: { async begin() { opened++; throw Error("unexpected draft"); } } },
  });
  assert.match(JSON.stringify(requests[0].messages), /直接提议 vocalRetune/);
  assert.equal(opened, 0);
  assert.equal(state.vocalCandidate, undefined);
  assert.deepEqual(calls.map(([name]) => name), ["music_inspect", "music_analyze"]);
  assert.equal(receipts.length, 4);
  for (const receipt of receipts.slice(2)) assert.match(receipt, /desktop_host_confirmation_required/);
  assert.deepEqual(proposals, [{ action: retune, revision: 3, generation: "g" }]);
});

test("a retune opens isolation before staging and never switches to live writes after reconnect", async t => {
  const events = [];
  let generation = "g";
  const patch = patchFor({ ...target, revision: 3 }, "a".repeat(64));
  const { calls, receipts, state } = await chatFixture(t, false, [
    ...vocalReads, patch, ["music_mix", { action: "update", track_id: "voice", volume_db: -6 }],
    patch, ["music_batch", { steps: [{ op: patch[0], ...patch[1] }] }],
    ["music_batch", { steps: [{ op: "music_arrange", action: "desktop_edit", edit_action: "apply",
      edit_steps: [{ op: "vocal_patch", ...target }] }] }],
  ], undefined, { host: {
    bind: () => ({ session_generation: generation, project_revision: 3 }),
    vocalCandidate: {
      async begin(revision) { events.push(["begin", revision]); return { txn_id: "draft" }; },
      active: id => id === "draft" && generation === "g",
      async call(id, tool, args) {
        events.push([id, tool, args.action]);
        generation = "reconnected";
        throw Error("invalid_txn_id");
      },
      async abort(id) { events.push(["abort", id]); },
    },
  } });
  assert.deepEqual(events, [["begin", 3], ["draft", "music_revise", "vocal_patch"], ["abort", "draft"]]);
  assert.deepEqual(calls.map(([name]) => name), ["music_inspect", "music_analyze"]);
  assert.equal(state.vocalCandidate, undefined);
  for (const [index, code] of ["invalid_txn_id", "vocal_candidate_tool_forbidden", "vocal_candidate_unavailable",
    "desktop_host_confirmation_required", "vocal_patch_manual_only"].entries())
    assert.match(receipts[index + 2], new RegExp(code));
});

test("delivery proposals validate forms, track IDs, numeric limits and exclude paths and alternate routing", () => {
  const base = { deliverables, vocalTrackIds: ["lead"] };
  const parse = params => extract(encode({ kind: "exportVocalBundle", params }))?.params;
  assert.deepEqual(parse({ deliverables: ["master"] }).vocalTrackIds, []);
  for (const form of deliverables) assert.deepEqual(parse({ ...base, deliverables: [form] }).deliverables, [form]);
  for (const [masterTrimDb, tailSeconds] of [[-120, 0], [0, 60]]) {
    const params = { ...base, masterTrimDb, tailSeconds };
    assert.deepEqual(parse(params), params);
  }
  for (const invalid of [
    { deliverables: [] }, { deliverables: [...deliverables, "master"] }, { deliverables: ["mix"] },
    { deliverables: ["vocal_wet", "vocal_wet"] }, { vocalTrackIds: undefined }, { vocalTrackIds: [] },
    { vocalTrackIds: ["lead", "lead"] }, { vocalTrackIds: [" "] }, { vocalTrackIds: ["../lead"] },
    { masterTrimDb: -120.01 }, { masterTrimDb: 0.01 }, { masterTrimDb: "0" }, { tailSeconds: -1 },
    { tailSeconds: 60.01 }, { tailSeconds: null }, ...["directory", "destination", "outDir", "output_targets",
      "source_track_ids", "track_ids"].map(key => ({ [key]: "/outside" })),
  ]) assert.equal(parse({ ...base, ...invalid }), undefined);
  for (const value of [NaN, Infinity, -Infinity]) for (const key of ["masterTrimDb", "tailSeconds"])
    assert.throws(() => checkedVocalBundleRequest({ ...base, [key]: value }));
});

async function importVoice({ profile, call }) {
  const file = path.join(profile, "voice.wav");
  const bytes = referenceChords();
  await writeFile(file, bytes);
  const sample = await call("importSample", null, 0, (await call("summary")).revision, [file]);
  return { ...sample, digest: createHash("sha256").update(bytes).digest("hex") };
}

test("a live edit or an already staged vocal cannot be followed by an empty confirmation card", async t => {
  const fixture = await ipcFixture(t);
  const { call, script, requestProposal, cards } = fixture;
  const sample = await importVoice(fixture);
  const { track_id, region_id, revision, digest } = sample;
  script(["music_mix", { action: "update", track_id, volume_db: -2 }]);
  const live = await requestProposal("optimizeMix", { targetTrackIds: [track_id] }, "直接混音，调整主唱电平，不做候选，不需要确认卡。");
  assert.match(live, /已写入实时工程/);
  const after = await call("summary");
  assert.equal(after.revision, revision + 1);
  assert.equal(after.tracks[0].mix.volume_db, -2);
  assert.equal((await call("syncState")).lastTurnOutcome.text, live);
  assert.deepEqual(cards, []);

  script(patchFor({ ...sample, revision: after.revision }, digest));
  const staged = await requestProposal("vocalRetune", { trackId: track_id, regionId: region_id }, "请直接生成隔离修音候选。");
  assert.match(staged, /已暂存修音候选/);
  assert.equal((await call("syncState")).vocalCandidate.state, "pending");
  assert.equal((await call("summary")).revision, after.revision);
  assert.deepEqual(cards, []);
});

test("confirmed mix is mixOnly with owned loudness-matched A/B, adoption binds native four-form delivery", async t => {
  let directory, picks = 0;
  const fixture = await ipcFixture(t, options => {
    assert.deepEqual(options.properties, ["openDirectory", "createDirectory"]);
    picks++;
    return { canceled: false, filePaths: [directory] };
  });
  const { profile, root, call, confirm, propose, script, cards, requests, id, handlers, event } = fixture;
  directory = path.join(profile, "delivery");
  await mkdir(directory);
  const { track_id, revision } = await importVoice(fixture);
  const other = (await call("syncState")).threadId;
  await call("createThread", "混音");
  const ownerThreadId = (await call("syncState")).threadId;
  assert.notEqual(other, ownerThreadId);
  const adjust = volume_db => ["music_mix", { action: "update", track_id, volume_db }];
  script(adjust(-3));
  await fixture.ask();
  const initial = await call("summary");
  assert.ok(initial.revision > revision);
  assert.equal(initial.tracks[0].mix.volume_db, -3);
  assert.equal((await call("syncState")).pendingMix, undefined);
  const project = path.join(root, await readFile(path.join(root, "desktop-project-ref"), "utf8"), "project.mproj.json");
  const before = await readFile(project);
  const intent = "给我一版低频收紧的候选混音";
  script(adjust(-2));
  const token = await propose("optimizeMix", { targetTrackIds: [track_id] }, intent);
  assert.equal(cards.at(-1).revision, initial.revision);
  assert.equal((await call("summary")).revision, initial.revision);
  assert.deepEqual(await readFile(project), before);
  assert.equal((await call("syncState")).candidateOwner, undefined);
  const index = requests.length;
  script(adjust(-9));
  const { mix } = await confirm(token);
  await assert.rejects(confirm(token), /过期/);
  assert.deepEqual(requests[index].tools.map(t => t.function.name).sort(),
    ["music_batch", "music_inspect", "music_mix", "music_skill"]);
  assert.match(JSON.stringify(requests[index].messages), /低频收紧.*target_track_ids/);
  assert.equal(mix.state, "ACTIVE");
  assert.match(mix.before_audio, /^master-media:/);
  assert.match(mix.after_audio, /^master-media:/);
  assert.notEqual(mix.before_audio, mix.after_audio);
  assert.equal(mix.alignment.enabled, true);
  assert.equal(mix.before.integrated_lufs + mix.alignment.before_gain_db,
    mix.after.integrated_lufs + mix.alignment.after_gain_db);
  const { pendingMix, candidateOwner } = await call("syncState");
  assert.deepEqual(candidateOwner, { projectId: id, ownerThreadId });
  assert.equal(pendingMix.txn_id, mix.txn_id);
  assert.equal(pendingMix.audio_digest, mix.audio_digest);
  await assert.rejects(handlers.get("desktop-project")(event, { projectId: id, threadId: other }, "applyMix", pendingMix),
    /candidate_owned_by_another_thread/);
  assert.deepEqual(await readFile(project), before);
  const saved = await call("applyMix", pendingMix);
  assert.equal(saved.revision, initial.revision + 1);
  assert.equal(saved.peak_gate.limit_dbtp, -0.3);
  assert.ok(saved.peak_gate.true_peak_dbtp < -0.3);
  assert.equal((await call("syncState")).revision, saved.revision);

  const params = { deliverables, vocalTrackIds: [track_id], masterTrimDb: -2, tailSeconds: 1 };
  const delivery = await propose("exportVocalBundle", params);
  assert.equal(cards.at(-1).revision, saved.revision);
  await assert.rejects(confirm(delivery, { directory: root }), /无效/);
  assert.equal(picks, 0);
  const { bundle: result } = await confirm(delivery);
  await assert.rejects(confirm(delivery), /过期/);
  assert.equal(picks, 1);
  assert.equal(path.dirname(result.outDir), directory);
  assert.deepEqual(await readdir(directory), [path.basename(result.outDir)]);
  assert.deepEqual((await readdir(result.outDir)).sort(), ["manifest.json", ...deliverables.map(x => x + ".wav")].sort());
  const manifest = JSON.parse(await readFile(result.manifestPath, "utf8"));
  assert.deepEqual(manifest.deliverables, deliverables);
  assert.deepEqual(manifest.vocal_track_ids, [track_id]);
  assert.equal(manifest.master_trim_db, -2);
  assert.equal(manifest.limit_dbtp, -0.3);
  assert.ok(manifest.files.every(file => Number.isFinite(file.true_peak_dbtp) && file.true_peak_dbtp < -0.3));
  assert.equal((await call("summary")).revision, saved.revision);
  assert.ok(!JSON.stringify(requests).includes(directory));
});

test("confirmed retune restricts its target, adoption refreshes the next proposal and picker cancellation burns it", async t => {
  let picks = 0;
  const fixture = await ipcFixture(t, () => { picks++; return { canceled: true, filePaths: [] }; });
  const { root, call, propose, confirm, script, cards, requests } = fixture;
  const sample = await importVoice(fixture);
  const { track_id: trackId, region_id: regionId, revision, digest } = sample;
  const file = path.join(root, await readFile(path.join(root, "desktop-project-ref"), "utf8"), "project.mproj.json");
  const before = await readFile(file);
  script(patchFor(sample, digest));
  const token = await propose("vocalRetune", { trackId, regionId }, "请先确认，再修音并生成试听候选。");
  assert.equal((await call("syncState")).vocalCandidate, undefined);
  assert.equal((await call("syncState")).candidateOwner, undefined);
  assert.deepEqual(await readFile(file), before);
  script(["music_mix", { action: "update", track_id: trackId, volume_db: -9 }],
    patchFor({ ...sample, region_id: "other" }, digest), patchFor(sample, digest));
  const result = await confirm(token);
  assert.equal(result.status, "succeeded");
  await assert.rejects(confirm(token), /过期/);
  assert.match(JSON.stringify(requests.at(-1).messages), /vocal_target_mismatch/);
  const { vocalCandidate: card, lastCommittedTurnId } = await call("syncState");
  const { vocalCardForTurn } = await import("../src/workspace-task.ts");
  const { projectId, threadId, turnId } = cards.at(-1);
  assert.notEqual(card.turnId, turnId);
  assert.equal(card.turnId, lastCommittedTurnId);
  const lookup = (project, thread) => vocalCardForTurn({ [card.turnId]: card }, project, thread, turnId);
  assert.equal(lookup(projectId, threadId), card);
  assert.equal(lookup(randomUUID(), threadId), undefined);
  assert.equal(lookup(projectId, "other"), undefined);
  assert.equal(card.state, "pending");
  assert.equal(card.baseRevision, revision);
  assert.deepEqual(card.targets.map(r => r.region_id), [regionId]);
  assert.deepEqual(await readFile(file), before);
  const scoped = (op, args) => fixture.handlers.get("desktop-project")(fixture.event, { projectId, threadId }, op, args);
  const binding = { txn_id: card.txn_id, candidate_revision: card.candidate_revision };
  const { start_samples, end_samples } = card.targets[0];
  for (const bypass_vocal_edit of [false, true]) {
    const preview = await scoped("previewVocal", { ...binding, start_samples, end_samples, track_ids: [trackId], bypass_vocal_edit });
    assert.equal(preview.txn_id, card.txn_id);
    assert.equal(preview.bypass_vocal_edit, bypass_vocal_edit);
  }
  const accepted = await scoped("applyVocalCandidate", binding);
  assert.equal(accepted.revision, revision + 1);
  const delivery = await propose("exportVocalBundle", { deliverables, vocalTrackIds: [trackId] });
  assert.equal(cards.at(-1).revision, accepted.revision);
  assert.equal((await confirm(delivery)).status, "cancelled");
  await assert.rejects(confirm(delivery), /过期/);
  assert.equal(picks, 1);
});

test("hot candidates cannot be adopted and hot live mixes publish no vocal bundle", async t => {
  let directory;
  const fixture = await ipcFixture(t, () => ({ canceled: false, filePaths: [directory] }));
  const { call, profile, propose, confirm, script, ask } = fixture;
  directory = path.join(profile, "output");
  await mkdir(directory);
  const { track_id, revision } = await importVoice(fixture);
  const hot = ["music_mix", { action: "mix_composite", master: { gain_db: 6 },
    tracks: [{ track_id, mix: { gain_db: 6 } }] }];
  const token = await propose("optimizeMix", {});
  script(hot);
  const { mix } = await confirm(token);
  assert.ok(mix.after.true_peak_dbtp >= -0.3);
  await assert.rejects(call("applyMix", mix), /MM-MIX-TRUE-PEAK/);
  assert.equal((await call("summary")).revision, revision);
  assert.equal((await call("syncState")).candidateOwner, undefined);
  script(hot);
  await ask();
  assert.ok((await call("summary")).revision > revision);
  const delivery = await propose("exportVocalBundle", { deliverables, vocalTrackIds: [track_id] });
  await assert.rejects(confirm(delivery), /MM-MIX-TRUE-PEAK/);
  await assert.rejects(confirm(delivery), /过期/);
  assert.deepEqual(await readdir(directory), []);
});

test("switching thread inside the directory picker revokes the consumed delivery before render", async t => {
  const opened = Promise.withResolvers(), choice = Promise.withResolvers();
  const fixture = await ipcFixture(t, () => { opened.resolve(); return choice.promise; });
  const { call, profile, confirm, propose } = fixture;
  const { track_id } = await importVoice(fixture);
  const directory = path.join(profile, "empty");
  await mkdir(directory);
  const token = await propose("exportVocalBundle", { deliverables, vocalTrackIds: [track_id] });
  const execution = confirm(token);
  await opened.promise;
  const switched = call("createThread", "新线程");
  choice.resolve({ canceled: false, filePaths: [directory] });
  await assert.rejects(execution, /过期/);
  await switched;
  await assert.rejects(confirm(token), /过期/);
  assert.deepEqual(await readdir(directory), []);
});
