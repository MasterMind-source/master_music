const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { connect } = require("node:net");
const { tmpdir } = require("node:os");
const { mkdtemp, rm, readFile, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { modelConnection } = require("../dist/model-connection");
const { AttachmentGrants, NativeAudio, nativeAudioFFmpeg } = require("../dist/native-audio");
const { buildDiagnosticBundle } = require("../src/diagnostics.ts");
const { answer } = require("./fixtures/model-response.cjs");

const resources = path.resolve(__dirname, "../build/runtime");
const secret = "fixture-model-secret";
const proxyUser = "fixture-proxy-login";
const proxyPass = "fixture-proxy-secret";
const auth = Buffer.from(proxyUser + ":" + proxyPass).toString("base64");
const safe = data => {
  const text = JSON.stringify(data);
  for (const value of [secret, proxyPass, proxyUser, auth]) assert.ok(!text.includes(value));
};

async function fixture(t, handle, env = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "connection-policy-"));
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const audio = new NativeAudio(nativeAudioFFmpeg(resources), () => models.currentGeneration());
  const models = modelConnection(root, root, env, () => audio.invalidate());
  const baseUrl = "http://127.0.0.1:" + server.address().port;
  const draft = { id: "test", modelId: "fixture", baseUrl, apiKey: secret, audioInput: true };
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { root, server, models, draft, audio };
}

test("Main routes worker chat, model probes, native audio and catalog CONNECT through one policy", async t => {
  const requests = [];
  const { root, server, models, draft, audio } = await fixture(t, async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    requests.push([req.headers.authorization === "Bearer " + secret, !!req.headers["proxy-authorization"]]);
    if (body.stream) return answer(res, "本地回环成功");
    res.end(JSON.stringify({ choices: [{ message: { content: "LLLLH 1" } }] }));
  }, { http_proxy: "bad://unused", no_proxy: "*" });
  const targets = [];
  const proxy = createServer();
  proxy.on("connect", (req, client) => {
    targets.push([req.url, req.headers["proxy-authorization"] === "Basic " + auth]);
    if (req.url !== server.address().address + ":" + server.address().port)
      return client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
    const upstream = connect(server.address().port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(client).pipe(upstream);
    });
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => upstream.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => proxy.close());
  const url = "http://" + proxyUser + ":" + proxyPass + "@127.0.0.1:" + proxy.address().port;
  const state = await models.saveProvider({ ...draft, proxy: { mode: "manual", url } });
  safe(state);
  safe(await models.listState());
  const invalid = await models.testProvider({ ...draft, proxy: { mode: "manual", url: "socks://" + proxyPass } });
  assert.equal(invalid.category, "network");
  safe(invalid);
  const { config } = await models.current();
  safe(buildDiagnosticBundle({ ...config, receipts: [{ status: "failed", config, errorCode: url }],
    errorCode: secret, ledger: { summaryId: url, config }, nested: { proxy: url } }));
  assert.equal((await models.testProvider("test")).ok, true);
  assert.equal((await audio.verifyAudioEndpoint(config, AbortSignal.timeout(8000), 0)).ok, true);
  const project = path.join(root, randomUUID());
  const task = await (await import("../build/runtime/session.mjs")).openTask(project, resources, process.execPath);
  try {
    assert.equal(await task.chat("本地测试", config, () => {}, undefined, undefined,
      { signal: AbortSignal.timeout(12000) }), "本地回环成功");
    await assert.rejects(task.installSound("library.timgm6mb", await models.downloadRoute()), /download_proxy_http_407/);
    assert.deepEqual(requests, Array(3).fill([true, false]));
    assert.deepEqual(targets, [...Array(3).fill([new URL(draft.baseUrl).host, true]), ["raw.githubusercontent.com:443", true]]);
    const { threadId } = task.getSyncState();
    safe(await readFile(path.join(project, "threads", threadId, "desktop-chat.json"), "utf8"));
  } finally { await task.close(); }
  await models.saveProvider({ id: "test", proxy: { mode: "direct" } });
  assert.equal((await models.current()).config.proxyUrl, undefined);
  assert.equal((await models.downloadRoute())(new URL("https://sound.invalid")), undefined);
  assert.equal((await models.testProvider("test")).ok, true);
  assert.equal(targets.length, 4);
});

test("generations revoke grants, connection and listening verification, including ABA changes", async t => {
  const { models, audio, draft } = await fixture(t, (req, res) => {
    req.resume();
    res.end(JSON.stringify(req.url.endsWith("/responses") ? { output: [] } : { choices: [{ message: { content: "LLLLH 1" } }] }));
  });
  await models.saveProvider(draft);
  const first = (await models.current()).config;
  assert.ok((await models.testProvider("test")).ok);
  assert.equal((await models.listState()).providers[0].verifiedModel, draft.modelId);
  assert.ok((await audio.verifyAudioEndpoint(first, AbortSignal.timeout(5000), 0)).ok);
  const grants = new AttachmentGrants();
  const binding = { targetEndpoint: audio.status(first).endpointKey, clipRange: { start: 0, end: 1 },
    projectId: "project", turnId: "turn", sourceKind: "render", sourceSha256: "a".repeat(64), readingKeyOrRevision: 1 };
  const token = grants.issue(binding, first, true);
  let generation = first.configGeneration;
  for (const change of [{ apiKey: "rotated" }, { apiKey: secret }, { proxy: { mode: "direct" } },
    { proxy: { mode: "system" } }, { baseUrl: draft.baseUrl + "/v1" }, { baseUrl: draft.baseUrl },
    { protocol: "openai-responses" }, { protocol: "openai-completions" }, { modelId: "other" }, { modelId: draft.modelId }]) {
    const state = await models.saveProvider({ id: "test", audioInput: true, ...change });
    assert.ok(state.configGeneration > generation);
    assert.equal(state.providers[0].verifiedModel, undefined);
    assert.equal(audio.status(first).verified, false);
    generation = state.configGeneration;
    assert.ok((await models.testProvider("test")).ok);
  }
  const last = (await models.current()).config;
  assert.equal(last.configGeneration, generation);
  assert.equal(audio.status(last).verified, false);
  assert.throws(() => grants.consume(token, binding, last, { configGeneration: first.configGeneration }, Buffer.alloc(1)), { code: "invalid_grant" });
  const stale = await audio.analyze(last, "project", { ...binding, consent: true }, AbortSignal.timeout(2000),
    () => assert.fail("old consent opened audio"));
  assert.equal(stale.code, "invalid_grant");
  const other = await models.current({ providerId: "test", modelId: "pick", effort: "auto" });
  assert.ok(other.config.configGeneration > generation);
  assert.equal((await models.listState()).providers[0].verifiedModel, undefined);
  const changed = await models.saveProvider({ ...draft, id: "second" });
  assert.ok((await models.activateProvider("second")).configGeneration > changed.configGeneration);
});

test("file credential rotation and environment bypass changes invalidate an in-flight result", async t => {
  const env = { http_proxy: "127.0.0.1:1", https_proxy: "127.0.0.1:2", no_proxy: "127.0.0.1,.example.com:443" };
  const { models, draft, root, server } = await fixture(t, undefined, env);
  const file = path.join(root, "import.env");
  const rotate = key => writeFile(file, "API_BASE_URL=" + draft.baseUrl + "\nAPI_MODEL=m\nAPI_KEY=" + key);
  await rotate(secret);
  await models.selectFile(file);
  const initial = await models.current();
  assert.equal(initial.config.proxyUrl, undefined);
  const route = await models.downloadRoute();
  assert.equal(route(new URL("https://assets.example.com")), undefined);
  assert.equal(route(new URL("https://assets.invalid")).port, "2");
  const pending = once(server, "request");
  const probe = models.testProvider((await models.listState()).activeProviderId);
  const [, res] = await pending;
  await rotate("changed");
  res.end(JSON.stringify({ choices: [] }));
  assert.equal((await probe).ok, false);
  const changed = await models.listState();
  assert.ok(changed.configGeneration > initial.config.configGeneration);
  assert.equal(changed.providers[0].verifiedModel, undefined);
  env.no_proxy = "";
  const next = (await models.current()).config;
  assert.ok(next.configGeneration > changed.configGeneration);
  assert.equal(new URL(next.proxyUrl).port, "1");
});

test("bounded loopback diagnostics distinguish transport, credentials, protocol, model and quota without echoes", async t => {
  let status, body;
  const { models, draft, server } = await fixture(t, (req, res) => {
    req.resume();
    res.writeHead(status).end(body);
  });
  const echo = JSON.stringify({ error: { message: [secret, proxyPass, proxyUser, auth].join(" ") } });
  for (const [code, response, category, hint] of [
    [407, echo, "network", /代理/], [502, echo, "network", /网络/],
    [401, echo, "auth", /密钥|API Key/], [403, echo, "auth", /权限/],
    [200, "<html>" + secret, "protocol", /协议/], [200, "{}", "protocol", /地址/],
    [200, '{"output":[]}', "protocol", /协议/], [404, "Cannot POST /bad", "protocol", /路径/],
    [404, '{"error":{"code":"route_not_found"}}', "protocol", /路径/],
    [404, echo, "model", /模型 ID/], [400, '{"error":{"code":"model_not_found"}}', "model", /模型/],
    [429, echo, "rate_limit", /额度/],
  ]) {
    status = code;
    body = response;
    const result = await models.testProvider(draft);
    safe(result);
    assert.equal(result.category, category);
    if (code !== 407) assert.equal(result.status, status);
    assert.match(result.message, hint);
  }
  status = 404;
  body = echo;
  assert.equal((await models.fetchModels(draft)).category, "protocol");
  const proxy = createServer();
  proxy.on("connect", (_req, socket) => socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n"));
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const url = "http://" + proxyUser + ":" + proxyPass + "@127.0.0.1:" + proxy.address().port;
  try {
    const result = await models.testProvider({ ...draft, proxy: { mode: "manual", url } });
    assert.equal(result.category, "network");
    safe(result);
  } finally { proxy.close(); }
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.equal((await models.testProvider(draft)).category, "network");
});

test("changing credentials cancels an in-flight listening challenge and cannot restore old consent", async t => {
  const { models, draft, audio, server } = await fixture(t);
  await models.saveProvider(draft);
  const first = (await models.current()).config;
  const pending = once(server, "request", { signal: AbortSignal.timeout(5000) });
  const verification = audio.verifyAudioEndpoint(first, AbortSignal.timeout(8000), 0);
  const [req, res] = await pending;
  req.resume();
  await models.saveProvider({ id: draft.id, apiKey: "rotated" });
  res.end(JSON.stringify({ choices: [{ message: { content: "LLLLH 1" } }] }));
  assert.equal((await verification).ok, false);
  assert.equal(audio.status(first).verified, false);
  assert.equal(audio.status((await models.current()).config).verified, false);
});

test("Main re-reads a changed credential file before the next audio send without reselecting a model", async t => {
  let sends = 0;
  const { models, audio, root, draft } = await fixture(t, (req, res) => {
    sends++;
    req.resume();
    res.end(JSON.stringify({ choices: [{ message: { content: "LLLLH 1" } }] }));
  });
  const file = path.join(root, "gateway.env");
  const configure = value => writeFile(file, "API_BASE_URL=" + draft.baseUrl + "\nAPI_MODEL=default\nAPI_KEY=" + value);
  await configure("one");
  await models.selectFile(file);
  const providerId = (await models.listState()).activeProviderId;
  await models.saveProvider({ id: providerId, modelOptions: [{ id: "selected", audioInput: true }] });
  const { config } = await models.current({ providerId, modelId: "selected", effort: "auto" });
  assert.equal(await models.currentGeneration(), config.configGeneration);
  const signal = AbortSignal.timeout(5000);
  const verification = await audio.verifyAudioEndpoint(config, signal, 0);
  assert.ok(verification.ok);
  const request = { turnId: "turn", source: { kind: "render", revision: 1, startBar: 0, endBar: 1 },
    clipRange: { start: 0, end: 1 }, consent: true, targetEndpoint: verification.status.endpointKey };
  const result = await audio.analyze(config, "project", request, signal, async () => {
    await configure("two");
    return { audio: require("./fixtures/reference-audio.cjs").referenceChords(), contentType: "audio/wav" };
  });
  assert.equal(result.ok, false);
  assert.equal(audio.status(config).verified, false);
  assert.equal(sends, 1);
});
