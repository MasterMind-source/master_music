const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { registerHooks } = require("node:module");
const { pathToFileURL } = require("node:url");
const { buildSync } = require("esbuild");
const composerOptions = require("../src/composer-options.ts");

function loadModelConnection() {
  // Compile the current source in memory so this test can run with a stale or absent dist/.
  const file = path.join(__dirname, "../src/model-connection.ts");
  const source = buildSync({
    entryPoints: [file],
    bundle: true,
    platform: "node",
    format: "cjs",
    packages: "external",
    write: false,
  }).outputFiles[0].text;
  const modelUrl = pathToFileURL(file).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === modelUrl) return { format: "commonjs", source, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    return require(file);
  } finally {
    hooks.deregister();
  }
}
const { modelConnection, PROVIDER_PRESETS } = loadModelConnection();

test("listening and model settings copy avoids blind-test wording", async () => {
  const files = [
    "model-settings.tsx", "provider-model-editor.tsx", "model-popover.tsx",
    "listen-controls.tsx", "listen-lease.ts", "native-audio.ts",
    "reference-setup.tsx", "resource-settings.tsx", "turn-activity.tsx",
    "run-panel.tsx", "project-ipc.ts",
  ];
  for (const file of files) {
    const source = await fs.readFile(path.join(__dirname, "../src", file), "utf8");
    assert.doesNotMatch(source, /盲测/u, file);
  }
});

test("composition model labels leave Astra on its automatic effort", () => {
  const { modelRoleHint, availableEfforts } = composerOptions;
  const astra = modelRoleHint("gpt-6.3-astra");
  assert.equal(astra.badge, "高阶作曲推荐");
  assert.equal(astra.recommended, true);
  assert.equal(modelRoleHint("gpt-6.2-sol").badge, "日常快修");
  for (const protocol of ["openai-completions", "openai-responses"]) {
    assert.deepEqual(availableEfforts(protocol, "gpt-6.3-astra"), ["auto"]);
  }
});

test("ww selects the exact model, persists overrides and rereads credentials without copying them", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "music-model-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "data/api"), { recursive: true });
  const ww = path.join(root, "data/api/ww.env");
  const write = (key) =>
    fs.writeFile(
      ww,
      "API_BASE_URL=https://example.invalid/v1\nAPI_MODEL=gpt-6.1-sol\nAPI_PROTOCOL=openai-chat\nAPI_KEY=" +
        key,
    );
  await write("fake-one");
  const load = () => modelConnection(root, root, {});
  assert.deepEqual((await load().current()).info, {
    source: "ww",
    modelId: "gpt-6.1-sol",
  });
  const preset = PROVIDER_PRESETS.find(p => p.id === "ww");
  const config = (await load().current()).config;
  assert.equal(config.modelId, preset.modelId);
  assert.equal(config.protocol, preset.protocol);
  const astra = "gpt-6.3-astra";
  assert.equal(preset.recommendedAudioModel, astra);
  assert.deepEqual((await load().listState()).providers[0].models, [config.modelId, astra]);
  const picked = (await load().current({ providerId: "ww", modelId: astra, effort: "auto" })).config;
  assert.equal(picked.audioInput, true);
  assert.equal((await load().current()).config.modelId, config.modelId);
  assert.equal(config.effort, "high");
  assert.equal(composerOptions.modelRoleHint(config.modelId).badge, "日常快修");
  await fs.writeFile(ww, "API_BASE_URL=https://example.invalid/v1\nAPI_MODEL=explicit");
  assert.equal((await load().current()).config.modelId, "explicit");
  await write("fake-one");
  await load().setModel("different");
  await write("fake-two");
  assert.equal((await load().current()).config.apiKey, "fake-two");
  assert.equal((await load().current()).info.modelId, "different");
  assert.deepEqual(
    JSON.parse(await fs.readFile(path.join(root, "model-selection.json"))),
    { modelId: "different" },
  );
  const other = path.join(root, "another.env");
  await fs.writeFile(
    other,
    "API_BASE_URL=http://example.invalid\nAPI_MODEL=test",
  );
  await assert.rejects(load().selectFile(other), /HTTPS/);
  assert.equal((await load().current()).info.modelId, "different");
  await fs.writeFile(
    other,
    "API_BASE_URL=http://localhost:8090/v1\nAPI_MODEL=test",
  );
  assert.deepEqual(await load().selectFile(other), {
    source: "another",
    modelId: "test",
  });
  await load().selectWW();
  assert.equal((await load().current()).info.modelId, "gpt-6.1-sol");
});

async function fixture(t, env = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "music-providers-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const load = () => modelConnection(root, root, env);
  return { root, load, models: load() };
}

test("concurrent provider updates, active selection, origin-bound keys and delete survive reopening", async (t) => {
  const { root, load, models } = await fixture(t);
  const key = "fixture-old-key";
  const draft = {
    id: "first",
    name: "First",
    protocol: "openai-chat",
    baseUrl: "https://example.invalid/v1",
    modelId: "a",
    apiKey: key,
  };
  await Promise.all([
    models.saveProvider(draft),
    load().saveProvider({ id: "second", preset: "ollama" }),
  ]);
  await assert.rejects(models.saveProvider({ ...draft, id: { apiKey: key } }));
  await assert.rejects(
    models.saveProvider({ ...draft, preset: { apiKey: key } }),
  );
  const file = path.join(root, "model-providers.json");
  if (process.platform !== "win32")
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  else require("./fixtures/private-acl.cjs")(file);
  const state = await load().listState();
  assert.equal(state.activeProviderId, "first");
  assert.equal(state.providers.length, 2);
  assert.equal(state.providers[0].protocol, "openai-completions");
  assert.equal(state.providers[0].hasApiKey, true);
  assert.doesNotMatch(JSON.stringify(state), /fixture-old-key|"apiKey"/);
  await models.saveProvider({
    id: "first",
    baseUrl: "https://example.invalid/other",
    modelId: "b",
  });
  assert.deepEqual((await models.listState()).providers[0].models, ["a", "b"]);
  assert.equal((await models.current()).config.apiKey, key);
  await models.saveProvider({
    id: "first",
    baseUrl: "https://elsewhere.invalid",
  });
  assert.equal((await models.current()).config.apiKey, undefined);
  await models.activateProvider("second");
  assert.equal((await load().current()).config.modelId, "llama3.2");
  assert.equal(
    (await load().deleteProvider("second")).activeProviderId,
    "first",
  );
  await models.deleteProvider("first");
  assert.deepEqual(await load().listState(), {
    configGeneration: 1, proxyMode: "system",
    activeProviderId: null,
    providers: [],
  });
  await assert.rejects(models.activateProvider("missing"));
});

test("legacy environment and imported files reread keys without persisting them", async (t) => {
  const env = {
    MASTER_MUSIC_BASE_URL: "https://example.invalid/v1",
    MASTER_MUSIC_MODEL: "legacy",
    MASTER_MUSIC_API_KEY: "fixture-env-key",
  };
  const { models, root, load } = await fixture(t, env);
  assert.deepEqual((await models.current()).info, {
    source: "环境变量",
    modelId: "legacy",
  });
  await models.setModel("override");
  env.MASTER_MUSIC_API_KEY = "fixture-new-key";
  assert.equal(
    (await load().current()).config.apiKey,
    env.MASTER_MUSIC_API_KEY,
  );
  const file = path.join(root, "other.env");
  const write = (key) =>
    fs.writeFile(
      file,
      "API_BASE_URL=https://other.invalid\nAPI_MODEL=claude\nAPI_PROTOCOL=anthropic-messages\nAPI_KEY=" +
        key,
    );
  await write("fixture-imported-key");
  await models.selectFile(file);
  await write("fixture-rotated-key");
  assert.equal((await load().current()).config.apiKey, "fixture-rotated-key");
  const state = await models.listState();
  assert.equal(
    state.providers.find((p) => p.id === state.activeProviderId).envFile,
    file,
  );
  assert.doesNotMatch(JSON.stringify(state), /fixture-|"apiKey"/);
  for (const f of ["model-selection.json", "model-providers.json"])
    assert.doesNotMatch(
      await fs.readFile(path.join(root, f), "utf8"),
      /fixture-|"apiKey"/,
    );
  await fs.writeFile(file, "API_MODEL=foo\nAPI_PROTOCOL=unsupported");
  await assert.rejects(models.selectFile(file));
  assert.equal(
    (await models.listState()).activeProviderId,
    state.activeProviderId,
  );
});

test("probe and model discovery route all protocols, bound response size and refuse redirects", async (t) => {
  const http = require("node:http");
  const { models } = await fixture(t);
  const calls = [];
  let mode = "ok";
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({
      url: req.url,
      method: req.method,
      headers: req.headers,
      body: body && JSON.parse(body),
    });
    if (mode === "astra") return res.end(JSON.stringify({ data: [{ id: "model-1" }, { id: "gpt-6.3-astra" }] }));
    if (mode === "large") return res.end("x".repeat(600000));
    if (mode === "redirect") {
      res.writeHead(307, { location: "/unexpected" });
      return res.end();
    }
    if (mode === "denied") {
      res.writeHead(401);
      return res.end("fixture-secret");
    }
    res.setHeader("content-type", "application/json");
    res.end(
      JSON.stringify(
        req.method === "POST"
          ? req.url.endsWith("/responses") ? { output: [] }
            : req.url.endsWith("/messages") ? { content: [] }
            : req.url.endsWith(":generateContent") ? { candidates: [] } : { choices: [] }
          : req.headers["x-goog-api-key"]
            ? {
                models: [
                  { name: "models/model-1" },
                  { name: "models/fixture-secret" },
                ],
              }
            : { data: [{ id: "model-1" }, { id: "echo-fixture-secret" }] },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = "http://127.0.0.1:" + server.address().port;
  assert.deepEqual(
    await models.fetchModels({ baseUrl: base, apiKey: "fixture-secret" }),
    { models: ["model-1"] },
  );
  mode = "astra";
  assert.deepEqual((await models.fetchModels({ baseUrl: base })).models, ["gpt-6.3-astra", "model-1"]);
  mode = "ok";
  for (const [wire, pathPrefix, route, authHeader] of [
    ["openai-chat", "/v1", "/chat/completions", "authorization"],
    ["openai-responses", "/v1", "/responses", "authorization"],
    ["anthropic-messages", "/v1", "/messages", "x-api-key"],
    [
      "google-generative-ai",
      "/v1beta",
      "/models/model-1:generateContent",
      "x-goog-api-key",
    ],
  ]) {
    const draft = {
      id: "mock",
      name: "Mock",
      baseUrl: base + pathPrefix,
      modelId: "model-1",
      protocol: wire,
      apiKey: "fixture-secret",
    };
    await models.saveProvider(draft);
    assert.deepEqual(await models.fetchModels("mock"), { models: ["model-1"] });
    assert.equal(calls.at(-1).method, "GET");
    assert.equal(calls.at(-1).url, pathPrefix + "/models");
    const probe = await models.testProvider({ id: "mock" });
    assert.equal(probe.ok, true);
    assert.equal(probe.status, 200);
    assert.ok(probe.latencyMs >= 0);
    assert.equal(calls.at(-1).url, pathPrefix + route);
    assert.equal(calls.at(-1).method, "POST");
    for (const call of calls.slice(-2)) {
      assert.equal(
        call.headers[authHeader],
        authHeader === "authorization"
          ? "Bearer fixture-secret"
          : "fixture-secret",
      );
      if (wire === "anthropic-messages")
        assert.equal(call.headers["anthropic-version"], "2023-06-01");
    }
  }
  const n = calls.length;
  mode = "redirect";
  assert.equal((await models.testProvider("mock")).ok, false);
  assert.equal(calls.length, n + 1);
  mode = "denied";
  const denied = await models.testProvider("mock");
  assert.equal(denied.status, 401);
  assert.doesNotMatch(denied.message, /fixture-secret/);
  mode = "large";
  assert.match((await models.fetchModels("mock")).message, /大小/);
});

test("provider context window and output overrides persist, validate and clear independently", async (t) => {
  const { models, load } = await fixture(t);
  await models.saveProvider({
    id: "limits", name: "Limits", modelId: "model", baseUrl: "https://example.invalid/v1",
    contextWindow: 64000, maxTokens: 8000,
  });
  const saved = await load().current();
  assert.equal(saved.config.contextWindow, 64000);
  assert.equal(saved.config.maxTokens, 8000);
  const { providers } = await load().listState();
  assert.equal(providers[0].contextWindow, 64000);
  assert.equal(providers[0].maxTokens, 8000);
  await assert.rejects(models.saveProvider({ id: "limits", maxTokens: 64000 }), /最大输出/);
  await assert.rejects(models.saveProvider({ id: "limits", contextWindow: 1023 }), /上下文窗口/);
  await models.saveProvider({ id: "limits", maxTokens: null });
  assert.equal((await models.current()).config.contextWindow, 64000);
  assert.equal((await models.current()).config.maxTokens, undefined);
  await models.saveProvider({ id: "limits", contextWindow: null });
  assert.equal((await models.current()).config.contextWindow, undefined);
});

test("model catalog parameters override provider defaults only for the selected model", async (t) => {
  const { models, load } = await fixture(t);
  await models.saveProvider({
    id: "catalog", name: "Catalog", modelId: "studio-local", baseUrl: "https://example.invalid/v1",
    contextWindow: 64000, maxTokens: 8000,
    modelOptions: [{ id: "gpt-6.2-sol", label: "细节编曲", contextWindow: 32000,
      maxTokens: 3000, defaultEffort: "high", temperature: 0.3 }],
  });
  const reopened = load();
  assert.equal((await reopened.current()).config.contextWindow, 64000);
  assert.equal((await reopened.current()).config.temperature, undefined);
  const pick = { providerId: "catalog", modelId: "gpt-6.2-sol", effort: "auto", useModelDefault: true };
  const selected = (await reopened.current(pick)).config;
  assert.deepEqual([selected.contextWindow, selected.maxTokens, selected.effort, selected.temperature],
    [32000, 3000, "high", 0.3]);
  assert.equal((await reopened.current({ ...pick, useModelDefault: false, effort: "low" })).config.effort, "low");
  assert.equal((await reopened.current({ ...pick, useModelDefault: false })).config.effort, undefined);
  assert.ok((await reopened.listState()).providers[0].models.includes(pick.modelId));
  await assert.rejects(models.saveProvider({ id: "catalog", modelOptions: [{ id: "studio-local", temperature: 2.1 }] }), /温度/);
  await assert.rejects(models.saveProvider({ id: "catalog", modelOptions: [{ id: "studio-local", contextWindow: 4000 }] }), /最大输出/);
  await models.saveProvider({ id: "catalog", modelOptions: [] });
  assert.equal((await reopened.current(pick)).config.temperature, undefined);
});

test("composer effort options agree with the installed adapter catalog and preserve an unknown gateway's default", async () => {
  const { availableEfforts } = composerOptions;
  const {getSupportedThinkingLevels}=await import("@earendil-works/pi-ai/models");
  for(const [provider,protocol] of [["openai","openai-responses"],["anthropic","anthropic-messages"],["google","google-generative-ai"]]){
    const api=await import("@earendil-works/pi-ai/providers/"+provider);
    for(const m of api[provider+"Provider"]().getModels()){
      assert.deepEqual(availableEfforts(protocol,m.id),["auto",...(m.reasoning ? getSupportedThinkingLevels(m).filter(e=>e!=="off"):[])],m.id);
    }
  }
  assert.deepEqual(availableEfforts("openai-completions","studio-local"),["auto"]);
});

test("provider notes survive editing and never enter the outbound model configuration", async t=>{
  const {models,load}=await fixture(t);
  await models.saveProvider({id:"work",name:"Work",baseUrl:"https://example.invalid/v1",modelId:"demo",notes:"  工作账号  ",apiKey:"fixture-key"});
  const reopened=load();assert.equal((await reopened.listState()).providers[0].notes,"工作账号");
  assert.equal((await reopened.current()).config.notes,undefined);
  await reopened.saveProvider({id:"work",notes:""});
  assert.equal((await reopened.listState()).providers[0].notes,undefined);
  assert.equal((await reopened.current()).config.apiKey,"fixture-key");
  await assert.rejects(reopened.saveProvider({id:"work",notes:"a".repeat(241)}),/备注/);
});

test("inherited effort defaults to high, while manual and configured auto remain omitted", async t => {
  const { defaultEffortForModel } = composerOptions;
  const { models, load } = await fixture(t);
  const protocol = "openai-completions";
  const modelId = "gpt-6.2-sol";
  assert.equal(defaultEffortForModel(protocol, modelId), "high");
  assert.equal(defaultEffortForModel(protocol, modelId, "auto"), "auto");
  assert.equal(defaultEffortForModel(protocol, modelId, "medium"), "medium");
  assert.equal(defaultEffortForModel(protocol, "studio-local"), "auto");
  await models.saveProvider({ id: "inherited", name: "Inherited", baseUrl: "https://example.invalid/v1", modelId });
  const pick = { providerId: "inherited", modelId, effort: "auto" };
  const check = async (selected, effort, effortDefault) => {
    const { config } = await load().current(selected);
    assert.equal(config.effort, effort);
    assert.equal(config.effortDefault, effortDefault);
    assert.equal(Object.hasOwn(config, "effort"), effort !== undefined);
  };
  await check(undefined, "high", true);
  await check(pick, undefined, false);
  await check({ ...pick, effort: "low" }, "low", false);
  await check({ ...pick, useModelDefault: true }, "high", true);
  await check({ ...pick, modelId: "studio-local", effort: "high", useModelDefault: true }, undefined, true);
  await assert.rejects(models.current({ ...pick, modelId: "studio-local", effort: "high" }), /不支持/);
  await models.saveProvider({ id: "inherited", modelOptions: [{ id: modelId, defaultEffort: "auto" }] });
  await check({ ...pick, useModelDefault: true }, undefined, false);
});

test("blueprint groups four basic and seven advanced fields while preserving prompt order", () => {
  const { blueprintAdvancedFieldKeys, blueprintBasicFieldKeys, blueprintEntries, compileBlueprintPrompt } = composerOptions;
  assert.deepEqual(blueprintBasicFieldKeys, ["style", "mood", "duration", "lead"]);
  assert.deepEqual(blueprintAdvancedFieldKeys, ["key", "meter", "bpm", "backing", "space", "structure", "constraints"]);
  const fields = [...blueprintAdvancedFieldKeys, ...blueprintBasicFieldKeys];
  const draft = Object.fromEntries(fields.reverse().map(field => [field, field]));
  assert.deepEqual(blueprintEntries(draft).map(([field]) => field),
    ["style", "mood", "key", "meter", "bpm", "duration", "lead", "backing", "space", "structure", "constraints"]);
  assert.equal(compileBlueprintPrompt({ constraints: " 留白 ", mood: "   ", meter: " 7/8 " }, "  用原声乐器  "),
    "创作蓝图\n\n- 拍号：7/8\n- 特别要求或禁忌：留白\n\n用原声乐器");
  assert.equal(compileBlueprintPrompt({}, " 自由创作 "), "自由创作");
  assert.equal(compileBlueprintPrompt({ bpm: "  " }, " "), "");
  assert.equal(compileBlueprintPrompt({ bpm: "90" }, ""), "创作蓝图\n\n- 速度 BPM：90");
});

test("blueprint key parsing preserves legacy spellings and custom text", () => {
  const { formatBlueprintKey, parseBlueprintKey } = composerOptions;
  for (const [input, root, mode] of [
    [undefined, "", ""],
    [" Bb ", "B♭", ""],
    ["C#/Db和声小调", "C♯/D♭", "和声小调"],
    ["羽调式", "", "羽调式"],
    ["D 多利亚", "D", "多利亚"],
  ]) {
    assert.deepEqual(parseBlueprintKey(input), { root, mode, custom: "", isCustom: false });
    assert.deepEqual(parseBlueprintKey(formatBlueprintKey(root, mode)), parseBlueprintKey(input));
  }
  assert.equal(formatBlueprintKey(" D ", " 多利亚 "), "D 多利亚");
  const custom = " E 弗拉门戈调式 ";
  assert.deepEqual(parseBlueprintKey(custom), { root: "", mode: "", custom, isCustom: true });
});

test("blueprint meter parsing distinguishes presets and custom signatures", () => {
  const { parseBlueprintMeter } = composerOptions;
  assert.deepEqual(parseBlueprintMeter("  "), { preset: "", custom: "", isCustom: false });
  assert.deepEqual(parseBlueprintMeter(" 7/8 "), { preset: "7/8", custom: "", isCustom: false });
  assert.deepEqual(parseBlueprintMeter("变拍"), { preset: "变拍", custom: "", isCustom: false });
  assert.deepEqual(parseBlueprintMeter(" 11/8 "), { preset: "", custom: " 11/8 ", isCustom: true });
});

test("audio opt-ins persist only for the configured endpoint and model", async t => {
  const { load, models } = await fixture(t);
  const provider = {
    id: "audio", name: "Audio", baseUrl: "https://example.invalid/v1",
    protocol: "openai-responses", modelId: "audio-a", audioInput: true,
    modelOptions: [{ id: "audio-b", audioInput: true }, { id: "audio-c", audioInput: false }],
  };
  await models.saveProvider(provider);
  const current = async modelId => (await load().current({
    providerId: provider.id, modelId, effort: "auto", useModelDefault: true,
  })).config.audioInput;
  assert.equal(await current("audio-a"), true);
  assert.equal(await current("audio-b"), true);
  assert.equal(await current("audio-c"), false);
  assert.equal(await current("audio-d"), undefined);
  await models.saveProvider({ id: provider.id, audioInput: false,
    modelOptions: [...provider.modelOptions, { id: "audio-a", audioInput: true }] });
  assert.equal(await current("audio-a"), false);
  await models.saveProvider({ id: provider.id, baseUrl: "https://example.invalid/v2", modelOptions: provider.modelOptions });
  assert.equal(await current("audio-a"), undefined);
  assert.equal(await current("audio-b"), undefined);
  assert.equal(await current("audio-c"), false);
  await assert.rejects(models.saveProvider({ id: provider.id, audioInput: "true" }), /布尔值/);
  await assert.rejects(models.saveProvider({ id: provider.id, modelOptions: [{ id: "audio-a", audioInput: 1 }] }), /布尔值/);
});

test("Astra audio probe eligibility is scoped to ww and honors explicit opt-out", async t => {
  const { models } = await fixture(t);
  const modelId = "gpt-6.3-astra";
  const provider = { id: "gateway", baseUrl: "https://example.invalid/v1", modelId };
  await models.saveProvider(provider);
  assert.equal((await models.current()).config.audioInput, undefined);
  await models.saveProvider({ ...provider, preset: "ww" });
  assert.equal((await models.current()).config.audioInput, true);
  await models.saveProvider({ ...provider, modelOptions: [{ id: modelId, audioInput: false }] });
  assert.equal((await models.current()).config.audioInput, false);
});
