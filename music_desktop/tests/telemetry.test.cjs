const assert = require("node:assert/strict");
const { once } = require("node:events");
const { createServer } = require("node:http");
const { setTimeout: delay } = require("node:timers/promises");
const test = require("node:test");
const { Telemetry, normalizeModelFamily } = require("../src/telemetry.ts");

async function receiver(t, respond = (_, res) => res.writeHead(204).end()) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", () => {
      const request = { method: req.method, url: req.url, headers: req.headers, at: performance.now(),
        body: Buffer.concat(chunks).toString("utf8") };
      requests.push(request);
      respond(requests.length, res);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    const closed = new Promise(resolve => server.close(resolve));
    server.closeAllConnections();
    return closed;
  });
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1/events` };
}

function client(t, url, options = {}) {
  const telemetry = new Telemetry({
    appVersion: "0.2.8",
    env: { MASTER_MUSIC_TELEMETRY_ENDPOINT: url },
    batchDelayMs: 5,
    retryDelayMs: 35,
    ...options,
  });
  t.after(() => telemetry.dispose());
  return telemetry;
}

async function until(predicate) {
  const deadline = performance.now() + 3000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, "timed out waiting for telemetry");
    await delay(5);
  }
}

function events(request) {
  const body = JSON.parse(request.body);
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/events");
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(request.headers["x-master-music-schema"], "1");
  assert.equal(request.headers.authorization, undefined);
  assert.deepEqual(Object.keys(body).sort(), ["events", "schemaVersion"]);
  assert.equal(body.schemaVersion, 1);
  assert.ok(Buffer.byteLength(request.body) <= 32 * 1024);
  assert.ok(body.events.length >= 1 && body.events.length <= 50);
  return body.events;
}

test("starts OFF and ignores data until explicit opt-in", async t => {
  const { url, requests } = await receiver(t);
  const telemetry = client(t, url);
  assert.equal(telemetry.enabled, false);
  assert.equal(telemetry.capture(), undefined);
  await delay(30);
  assert.equal(requests.length, 0);
  telemetry.setEnabled(true);
  await until(() => requests.length === 1);
  assert.deepEqual(events(requests[0]).map(event => event.eventType), ["app_session"]);
});

test("whitelists event fields and reduces model identifiers to closed families", async t => {
  const { url, requests } = await receiver(t);
  const telemetry = client(t, url);
  const models = [
    ["my-custom-finetune", "other"], ["gpt-5", "gpt"], ["claude-sonnet", "claude"],
    ["deepseek-r1", "deepseek"], ["gemini-2.5", "gemini"], ["qwen-plus", "qwen"], ["", "none"],
  ];
  const injected = {
    prompt: "private prompt", apiKey: "sk-private", path: "/home/user/secret",
    audio: [1, 2], rawNotes: [60, 64], midi: [77, 84], toolArguments: { text: "secret" },
    baseUrl: "https://private-provider.example/v1", modelId: "unprojected private model",
    occurredAt: "fake date", eventId: "persistent-id", appVersion: "fake version",
  };
  telemetry.setEnabled(true);
  const emit = telemetry.capture();
  for (const [id, family] of models) {
    assert.equal(normalizeModelFamily(id), family);
    const sample = { ...injected, eventType: "turn_outcome", modelFamily: id, outputBytes: 41 };
    emit(sample);
    sample.outputBytes = 99;
  }
  emit({ eventType: "truncation_event", modelFamily: "gpt", unifiedErrorCode: "MM-MODEL-OUTPUT-LIMIT",
    outputBytes: 20, toolArgBytes: 7, ptcSourceBytes: 2, effectiveMaxTokens: 0, outputTokens: 5,
    reasoningTokens: 3, durationMs: 110, continued: false, stopReason: "length" });
  emit({ eventType: "style_workflow", workflowKind: "restyle", durationMs: -1, outputTokens: 1.5,
    effectiveMaxTokens: "300", toolArgBytes: Infinity, ptcSourceBytes: { path: "/private" },
    continued: "true", stopReason: "private stop", unifiedErrorCode: "key=private" });
  emit({ eventType: "unknown" });
  await until(() => requests.length === 1);

  const rows = events(requests[0]);
  assert.equal(rows.length, 10);
  assert.deepEqual(rows.slice(1, 8).map(event => event.modelFamily), models.map(([, family]) => family));
  for (const row of rows) {
    assert.match(row.eventId, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u);
    assert.equal(new Date(row.occurredAt).toISOString(), row.occurredAt);
    assert.equal(row.appVersion, "0.2.8");
    assert.equal(row.platform, process.platform);
    assert.equal(row.arch, ["x64", "arm64"].includes(process.arch) ? process.arch : "other");
    for (const key of Object.keys(injected).filter(key => !["occurredAt", "eventId", "appVersion"].includes(key)))
      assert.equal(Object.hasOwn(row, key), false);
  }
  assert.equal(new Set(rows.map(row => row.eventId)).size, rows.length);
  assert.deepEqual(rows.slice(1, 8).map(row => row.outputBytes), Array(7).fill(41));
  const { eventId, occurredAt, appVersion, platform, arch, ...truncation } = rows[8];
  assert.deepEqual(truncation, { eventType: "truncation_event", modelFamily: "gpt", unifiedErrorCode: "MM-MODEL-OUTPUT-LIMIT",
    outputBytes: 20, toolArgBytes: 7, ptcSourceBytes: 2, effectiveMaxTokens: 0, outputTokens: 5,
    reasoningTokens: 3, durationMs: 110, continued: false, stopReason: "length" });
  assert.deepEqual(Object.keys(rows[9]).sort(),
    ["appVersion", "arch", "eventId", "eventType", "modelFamily", "occurredAt", "platform", "workflowKind"]);
  for (const [id] of models.filter(([id]) => id))
    assert.ok(!requests[0].body.includes(id));
});

test("style workflows report structured failures even when the command resolves", async t => {
  const { url, requests } = await receiver(t);
  const telemetry = client(t, url);
  telemetry.setEnabled(true);
  const cases = [
    ["rejected", "error"], ["failed", "error"], ["uncertain", "error"], ["partial_failure", "error"],
    ["cancelled", "aborted"], ["succeeded", "stop"], ["needs_input", "stop"], ["needs_reference", "stop"],
  ];
  for (const [commandStatus] of cases) {
    const result = { commandStatus, phase: "done", message: "stale_expected_revision" };
    assert.equal(await telemetry.observeStyle("restyle", undefined, async () => result), result);
  }
  const job = new AbortController();
  await telemetry.observeStyle("imitate", job.signal, async () => {
    job.abort();
    return { commandStatus: "rejected" };
  });
  await until(() => requests.length === 1);
  const rows = requests.flatMap(events).filter(row => row.eventType === "style_workflow");
  assert.deepEqual(rows.map(row => row.stopReason), [...cases.map(([, reason]) => reason), "aborted"]);
  assert.ok(!requests[0].body.includes("stale_expected_revision"));
});

test("metric limits omit outliers while retaining the event and its siblings", async t => {
  const { url, requests } = await receiver(t);
  const telemetry = client(t, url);
  const limits = {
    effectiveMaxTokens: 10_000_000, outputTokens: 10_000_000, reasoningTokens: 10_000_000,
    outputBytes: 1_073_741_824, toolArgBytes: 1_073_741_824, ptcSourceBytes: 1_073_741_824, durationMs: 86_400_000,
  };
  telemetry.setEnabled(true);
  const emit = telemetry.capture();
  emit({ eventType: "truncation_event", stopReason: "length", outputBytes: 42, effectiveMaxTokens: 10_000_001 });
  emit({ eventType: "turn_outcome", ...limits });
  emit({ eventType: "turn_outcome", ...Object.fromEntries(Object.entries(limits).map(([key, value]) => [key, value + 1])) });
  await until(() => requests.length === 1);
  const rows = events(requests[0]);
  assert.deepEqual(rows.map(row => row.eventType), ["app_session", "truncation_event", "turn_outcome", "turn_outcome"]);
  assert.equal(rows[1].outputBytes, 42);
  assert.ok(!Object.hasOwn(rows[1], "effectiveMaxTokens"));
  for (const [key, limit] of Object.entries(limits)) {
    assert.equal(rows[2][key], limit);
    assert.ok(!Object.hasOwn(rows[3], key));
  }

  // Replay the exact batch when the private Python receiver is available on loopback.
  const port = process.env.MASTER_MUSIC_TEST_TELEMETRY_PORT;
  if (port) {
    assert.match(port, /^\d{1,5}$/u);
    const response = await fetch(`http://127.0.0.1:${port}/v1/events`, {
      method: "POST", redirect: "error", body: requests[0].body,
      headers: { "Content-Type": "application/json", "X-Master-Music-Schema": "1" },
    });
    assert.equal(response.status, 202);
    assert.deepEqual(await response.json(), { ok: true, accepted: rows.length, deduplicated: 0 });
  }
});

test("turning OFF aborts an active POST, clears pending data and invalidates old emitters", async t => {
  let disconnected = false;
  const { url, requests } = await receiver(t, (count, res) => {
    if (count !== 1) return res.writeHead(204).end();
    res.on("close", () => { disconnected = !res.writableEnded; });
  });
  const telemetry = client(t, url);
  telemetry.setEnabled(true);
  const original = telemetry.capture();
  original({ eventType: "turn_outcome", durationMs: 1 });
  await until(() => requests.length === 1);
  original({ eventType: "turn_outcome", durationMs: 2 });
  telemetry.setEnabled(false);
  assert.equal(telemetry.enabled, false);
  assert.equal(telemetry.capture(), undefined);
  await until(() => disconnected);
  await delay(60);
  assert.equal(requests.length, 1);

  telemetry.setEnabled(true);
  original({ eventType: "turn_outcome", durationMs: 3 });
  telemetry.capture()({ eventType: "turn_outcome", durationMs: 4 });
  await until(() => requests.length === 2);
  assert.deepEqual(events(requests[1]).map(event => event.durationMs), [undefined, 4]);
});

test("rejects cross-origin redirects and packaged loopback HTTP overrides", async t => {
  const target = await receiver(t);
  const origin = await receiver(t, (count, res) => count === 1
    ? res.writeHead(307, { Location: target.url }).end()
    : res.writeHead(204).end());
  const packaged = client(t, origin.url, { packaged: true });
  packaged.setEnabled(true);
  const production = client(t, origin.url, {
    env: { NODE_ENV: "production", MASTER_MUSIC_TELEMETRY_ENDPOINT: origin.url },
  });
  production.setEnabled(true);
  await delay(25);
  assert.equal(origin.requests.length, 0);

  const telemetry = client(t, origin.url);
  telemetry.setEnabled(true);
  await until(() => origin.requests.length === 1);
  await delay(80);
  assert.equal(origin.requests.length, 1);
  assert.equal(target.requests.length, 0);
  telemetry.capture()({ eventType: "turn_outcome", durationMs: 5 });
  await until(() => origin.requests.length === 2);
  assert.deepEqual(events(origin.requests[1]).map(event => event.durationMs), [5]);
});

test("uses the fixed HTTPS endpoint unless the explicit environment variable selects an allowed URL", async t => {
  const endpoints = [];
  const options = {
    request: async (url, init) => {
      endpoints.push(url);
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 204 });
    },
  };
  client(t, undefined, { ...options, env: { API_BASE_URL: "https://model.example/v1" } }).setEnabled(true);
  await until(() => endpoints.length === 1);
  assert.equal(endpoints[0], "https://imastermind.cn/_t/music/v1/events");

  client(t, "https://staging.example/v1/events", { ...options, packaged: true }).setEnabled(true);
  await until(() => endpoints.length === 2);
  assert.equal(endpoints[1], "https://staging.example/v1/events");

  for (const url of ["http://external.example/v1/events", "http://user:key@localhost/v1/events", "http://127.1/v1/events"])
    client(t, url, options).setEnabled(true);
  await delay(30);
  assert.equal(endpoints.length, 2);
});

test("keeps the newest 200 events and respects batch count and byte bounds", async t => {
  const { url, requests } = await receiver(t);
  const telemetry = client(t, url, { appVersion: "1.2.3-rc.1+12345678901234567890" });
  telemetry.setEnabled(true);
  const emit = telemetry.capture();
  for (let i = 0; i < 205; i++) {
    emit({ eventType: "turn_outcome", modelFamily: "deepseek", durationMs: i, stopReason: "tool_calls",
      unifiedErrorCode: "MM-MODEL-FIRST-RESPONSE-TIMEOUT", workflowKind: "transcribe", continued: true,
      effectiveMaxTokens: Number.MAX_SAFE_INTEGER, outputBytes: Number.MAX_SAFE_INTEGER, toolArgBytes: Number.MAX_SAFE_INTEGER,
      ptcSourceBytes: Number.MAX_SAFE_INTEGER, outputTokens: Number.MAX_SAFE_INTEGER, reasoningTokens: Number.MAX_SAFE_INTEGER });
  }
  await until(() => requests.reduce((count, request) => count + JSON.parse(request.body).events.length, 0) >= 200);
  const rows = requests.flatMap(events);
  assert.deepEqual(rows.map(event => event.durationMs), Array.from({ length: 200 }, (_, i) => i + 5));
});

test("retries transient responses with exponential backoff and stable event IDs", async t => {
  const { url, requests } = await receiver(t, (count, res) =>
    res.writeHead(count === 1 ? 503 : count === 2 ? 429 : 204).end());
  const telemetry = client(t, url);
  telemetry.setEnabled(true);
  await until(() => requests.length === 3);
  assert.equal(requests[1].body, requests[0].body);
  assert.equal(requests[2].body, requests[0].body);
  assert.ok(requests[1].at - requests[0].at >= 30);
  assert.ok(requests[2].at - requests[1].at >= 65);
  await delay(85);
  assert.equal(requests.length, 3);
});

test("dispose returns synchronously and aborts a POST with no receiver response", async t => {
  let disconnected = false;
  const { url, requests } = await receiver(t, (_, res) => {
    res.on("close", () => { disconnected = !res.writableEnded; });
  });
  const telemetry = client(t, url);
  telemetry.setEnabled(true);
  const emit = telemetry.capture();
  await until(() => requests.length === 1);
  emit({ eventType: "turn_outcome" });
  assert.equal(telemetry.dispose(), undefined);
  assert.equal(telemetry.enabled, false);
  telemetry.setEnabled(true);
  emit({ eventType: "turn_outcome" });
  assert.equal(telemetry.capture(), undefined);
  await until(() => disconnected);
  await delay(60);
  assert.equal(requests.length, 1);
});
