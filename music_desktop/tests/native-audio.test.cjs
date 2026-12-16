const test = require("node:test");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { mkdtemp, writeFile, readFile, readdir, rm, open } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const {
  AttachmentGrants, NativeAudio, AUDIO_MAX_BYTES, encodeNativeAudio, nativeAudioFFmpeg, resolveNativeAudioCapability,
} = require("../dist/native-audio");
const { PreviewFile } = require("../dist/preview-file");
const ffmpeg = nativeAudioFFmpeg(path.resolve(__dirname, "../build/runtime"));
const official = { baseUrl: "https://api.openai.com/v1", protocol: "openai-completions", modelId: "gpt-audio" };

async function directory(t) {
  const dir = await mkdtemp(path.join(tmpdir(), "native-audio-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function wave(seconds) {
  const result = Buffer.alloc(44 + seconds * 48_000);
  result.write("RIFF");
  result.writeUInt32LE(result.length - 8, 4);
  result.write("WAVEfmt ", 8);
  result.writeUInt32LE(16, 16);
  result.writeUInt16LE(1, 20);
  result.writeUInt16LE(1, 22);
  result.writeUInt32LE(24_000, 24);
  result.writeUInt32LE(48_000, 28);
  result.writeUInt16LE(2, 32);
  result.writeUInt16LE(16, 34);
  result.write("data", 36);
  result.writeUInt32LE(result.length - 44, 40);
  return result;
}

test("capability requires an exact official tuple or explicit opt-in", () => {
  assert.equal(resolveNativeAudioCapability(official), true);
  assert.equal(resolveNativeAudioCapability({ ...official, audioInput: false }), false);
  assert.equal(resolveNativeAudioCapability({ ...official, modelId: "gpt-audio-custom" }), false);
  assert.equal(resolveNativeAudioCapability({ ...official, baseUrl: "https://example.invalid/v1" }), false);
  assert.equal(resolveNativeAudioCapability({ ...official, baseUrl: "https://api.openai.com/v2" }), false);
  assert.equal(resolveNativeAudioCapability({ ...official, protocol: "openai-responses" }), false);
  assert.equal(resolveNativeAudioCapability({ ...official, protocol: "anthropic-messages", audioInput: true }), false);
});

test("grants require consent, expire, and are bound to every field and consumed once", () => {
  const endpoint = { ...official, baseUrl: "https://example.invalid/v1", audioInput: true };
  const targetEndpoint = new NativeAudio(ffmpeg).status(endpoint).endpointKey;
  const binding = {
    projectId: "project", turnId: "turn", sourceKind: "reference", readingKeyOrRevision: "reading",
    sourceSha256: "a".repeat(64), clipRange: { start: 0, end: 1 }, targetEndpoint,
  };
  const bytes = Buffer.from("encoded audio");
  const tx = { format: "mp3", range: binding.clipRange, sha256: createHash("sha256").update(bytes).digest("hex") };
  let now = 100;
  const grants = new AttachmentGrants(() => now);
  assert.throws(() => grants.issue(binding, endpoint, false), { code: "invalid_grant" });
  assert.throws(() => grants.issue(binding, { ...endpoint, audioInput: false }, true), { code: "capability_disabled" });
  for (const key of Object.keys(binding)) {
    const id = grants.issue(binding, endpoint, true);
    const other = { ...binding, [key]: key === "clipRange" ? { start: 0, end: 2 } : "other" };
    assert.throws(() => grants.consume(id, other, endpoint, tx, bytes), { code: "invalid_grant" }, key);
    assert.throws(() => grants.consume(id, binding, endpoint, tx, bytes), { code: "invalid_grant" });
  }
  const used = grants.issue(binding, endpoint, true);
  grants.consume(used, binding, endpoint, tx, bytes);
  assert.throws(() => grants.consume(used, binding, endpoint, tx, bytes), { code: "invalid_grant" });
  const revoked = grants.issue(binding, endpoint, true);
  grants.revoke(revoked);
  assert.throws(() => grants.consume(revoked, binding, endpoint, tx, bytes), { code: "invalid_grant" });
  for (const edit of [{ format: "wav" }, { range: { start: 0, end: 1.1 } }, { configGeneration: 2 }, { sha256: binding.sourceSha256 }]) {
    const id = grants.issue(binding, endpoint, true);
    assert.throws(() => grants.consume(id, binding, endpoint, { ...tx, ...edit }, bytes), { code: "invalid_grant" });
  }
  const tampered = grants.issue(binding, endpoint, true);
  assert.throws(() => grants.consume(tampered, binding, endpoint, tx, Buffer.from("altered")), { code: "invalid_grant" });
  const expired = grants.issue(binding, endpoint, true);
  now += 60_000;
  assert.throws(() => grants.consume(expired, binding, endpoint, tx, bytes), { code: "invalid_grant" });
});

test("FFmpeg enforces duration in the encoded stream and strips metadata", async t => {
  const dir = await directory(t);
  const wav = path.join(dir, "source.wav");
  const flac = path.join(dir, "tagged.flac");
  await writeFile(wav, wave(121));
  execFileSync(ffmpeg, ["-threads", "1", "-filter_threads", "1", "-v", "error", "-i", wav, "-metadata", "title=PRIVATE_FIXTURE", flac]);
  const audio = await encodeNativeAudio(ffmpeg, flac, "audio/flac", { start: 0, end: 120 }, new AbortController().signal);
  assert.ok(audio.length > 1_000_000 && audio.length <= AUDIO_MAX_BYTES);
  assert.equal(audio.includes("PRIVATE_FIXTURE"), false);
  const mp3 = path.join(dir, "result.mp3");
  await writeFile(mp3, audio);
  const ffprobe = path.isAbsolute(ffmpeg) ? path.join(path.dirname(ffmpeg), process.platform === "win32" ? "ffprobe.exe" : "ffprobe") : "ffprobe";
  const duration = Number(execFileSync(ffprobe, ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp3]));
  assert.ok(duration > 119 && duration <= 120, String(duration));
  await assert.rejects(encodeNativeAudio(ffmpeg, flac, "audio/flac", { start: 0, end: 120.001 },
    new AbortController().signal), { code: "encode_cap_exceeded" });
});

test("FFmpeg argv is fixed, stdout overflow kills the child, and cancellation waits for process exit", { skip: process.platform === "win32" }, async t => {
  const dir = await directory(t);
  const fake = path.join(dir, "ffmpeg");
  const argv = path.join(dir, "argv");
  const pid = path.join(dir, "pid");
  const cap = { start: 0, end: 120 };
  await writeFile(fake, `#!/bin/sh
printf '%s\\n' "$@" > '${argv}'
exec head -c 2097153 /dev/zero
`, { mode: 0o700 });
  await assert.rejects(encodeNativeAudio(fake, "unused", "audio/wav", cap, new AbortController().signal), { code: "encode_cap_exceeded" });
  const args = (await readFile(argv, "utf8")).trim().split("\n");
  assert.deepEqual(args.slice(args.indexOf("-map_metadata"), args.indexOf("-map_metadata") + 2), ["-map_metadata", "-1"]);
  assert.deepEqual(args.slice(args.indexOf("-f"), args.indexOf("-f") + 2), ["-f", "wav"]);
  assert.deepEqual(args.slice(-3), ["-f", "mp3", "pipe:1"]);
  await writeFile(fake, `#!/bin/sh
echo "$$" > '${pid}'
sleep 60
`);
  const abort = new AbortController();
  const running = encodeNativeAudio(fake, "unused", "audio/wav", cap, abort.signal);
  const rejected = assert.rejects(running, { code: "aborted" });
  let child;
  for (let i = 0; i < 200 && !child; i++) {
    child = Number(await readFile(pid, "utf8").catch(() => ""));
    if (!child) await new Promise(resolve => setTimeout(resolve, 5));
  }
  abort.abort();
  await rejected;
  assert.ok(child);
  assert.throws(() => process.kill(child, 0), { code: "ESRCH" });
});

async function gateway(t) {
  const calls = [];
  const note = "音色与乐器：柔和钢琴。\n空间与混响：偏干。\n乐句与情绪：缓慢。\n编曲对比与听审：无明显爆音。";
  let responder = note;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const content = body.input?.[0]?.content ?? body.messages?.[0]?.content ?? body.contents?.[0]?.parts;
    const data = content[1].input_audio?.data ?? content[1].inlineData?.data;
    calls.push({ url: req.url, body, data, headers: req.headers });
    const reply = typeof responder === "function" ? responder() : responder;
    if (reply.redirect) return res.writeHead(307, { location: reply.redirect }).end();
    if (typeof reply === "number") {
      const error = reply === 422
        ? { code: "invalid_audio_format", message: data.slice(0, 128) }
        : { code: "fixture_error", message: data };
      res.writeHead(reply).end(JSON.stringify({ error }));
      return;
    }
    const text = reply === "echo" ? data.slice(128, 160) : reply;
    res.setHeader("content-type", "application/json");
    if (body.contents) res.end(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }], usageMetadata: { promptTokenCount: 12 } }));
    else if (body.input) res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text }] }], usage: { input_tokens: 12 } }));
    else res.end(JSON.stringify({ choices: [{ message: { content: text } }], usage: { prompt_tokens: 12 } }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { calls, note, respond: value => { responder = value; }, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

const listeningRequest = targetEndpoint => ({
  turnId: "turn", source: { kind: "render", revision: 1, startBar: 0, endBar: 1 },
  clipRange: { start: 0, end: 1 }, consent: true, targetEndpoint,
});
const source = async () => ({ audio: wave(1), contentType: "audio/wav" });

for (const protocol of ["openai-responses", "openai-completions", "google-generative-ai"]) {
  test(protocol + " uses standalone audio payload, verifies understanding and returns only text and usage", async t => {
    const mock = await gateway(t);
    const service = new NativeAudio(ffmpeg);
    const endpoint = { baseUrl: mock.baseUrl, protocol, modelId: "fixture", audioInput: true, apiKey: "test-key" };
    const signal = new AbortController().signal;
    const request = listeningRequest(service.status(endpoint).endpointKey);
    assert.equal((await service.analyze(endpoint, "project", request, signal, source)).code, "understanding_unverified");
    assert.equal((await service.verifyAudioEndpoint(endpoint, signal, 0)).code, "understanding_unverified");
    assert.equal(service.status(endpoint).mode, "fact-only");
    mock.respond("LLLLH 1");
    assert.equal((await service.verifyAudioEndpoint(endpoint, signal, 0)).ok, true);
    mock.respond(mock.note);
    const result = await service.analyze(endpoint, "project", request, signal, source);
    assert.equal(result.note, mock.note);
    assert.equal(result.usage.inputTokens, 12);
    assert.equal(result.verified, true);
    const { url, body, data, headers } = mock.calls.at(-1);
    assert.ok(Buffer.from(data, "base64").length > 0);
    assert.equal(body.tools, undefined);
    assert.equal(body.previous_response_id, undefined);
    if (protocol === "google-generative-ai") {
      assert.equal(url, "/v1/models/fixture:generateContent");
      assert.equal(headers["x-goog-api-key"], "test-key");
      assert.deepEqual(body.contents[0].parts[1], { inlineData: { mimeType: "audio/mpeg", data } });
    } else {
      assert.equal(url, protocol === "openai-responses" ? "/v1/responses" : "/v1/chat/completions");
      assert.equal(body.store, false);
      const content = body.input?.[0].content ?? body.messages[0].content;
      assert.deepEqual(content[1], { type: "input_audio", input_audio: { data, format: "mp3" } });
    }
    mock.respond("LLLLH 2");
    assert.equal((await service.verifyAudioEndpoint(endpoint, signal, 0)).ok, false);
    assert.equal(service.status(endpoint).verified, false);
  });
}

test("error paths release leases and keep gateway echoes and invalid output out of results", async t => {
  const mock = await gateway(t);
  const service = new NativeAudio(ffmpeg);
  const endpoint = { baseUrl: mock.baseUrl, protocol: "openai-responses", modelId: "fixture", audioInput: true };
  const abort = new AbortController();
  const request = listeningRequest(service.status(endpoint).endpointKey);
  mock.respond("LLLLH 1");
  assert.equal((await service.verifyAudioEndpoint(endpoint, abort.signal, 0)).ok, true);
  assert.equal((await service.analyze(endpoint, "project", { ...request, consent: false }, abort.signal,
    () => assert.fail("opened source without consent"))).code, "invalid_grant");
  assert.equal((await service.analyze(endpoint, "project", { ...request, targetEndpoint: "stale" }, abort.signal,
    () => assert.fail("opened source for a different endpoint"))).code, "invalid_grant");
  for (const [reply, code, message] of [
    [413, "payload_too_large", "音频请求超过端点大小限制，已降级为纯事实模式。"],
    [400, "request_failed", "音频操作失败，已降级为纯事实模式。"],
    [415, "unsupported_audio_format", "端点或本机解码器不支持此音频格式，已降级为纯事实模式。"],
    [422, "unsupported_audio_format", "端点或本机解码器不支持此音频格式，已降级为纯事实模式。"],
    ["echo", "request_failed", "音频操作失败，已降级为纯事实模式。"],
    ["长".repeat(1400), "request_failed", "音频操作失败，已降级为纯事实模式。"],
  ]) {
    mock.respond(reply);
    assert.deepEqual(await service.analyze(endpoint, "project", request, abort.signal, source),
      { ok: false, code, message, mode: "fact-only" });
  }
  const dir = await directory(t);
  const file = path.join(dir, "source.wav");
  const bytes = wave(1);
  await writeFile(file, bytes);
  const handle = await open(file);
  class TrackedPreview extends PreviewFile {
    releases = 0;
    release() { this.releases++; super.release(); }
  }
  const audio = new TrackedPreview(handle, bytes.length);
  const before = (await readdir(tmpdir())).filter(name => name.startsWith("master-audio-")).sort();
  const reply = await service.analyze(endpoint, "project", request, abort.signal, async () => ({
    audio, contentType: "audio/wav",
    expectedSha256: createHash("sha256").update("different audio").digest("hex"),
  }));
  assert.equal(reply.code, "invalid_grant");
  assert.equal(audio.releases, 2);
  assert.deepEqual((await readdir(tmpdir())).filter(name => name.startsWith("master-audio-")).sort(), before);

  const cancelledHandle = await open(file);
  const cancelledAudio = new TrackedPreview(cancelledHandle, bytes.length);
  const cancelled = await service.analyze(endpoint, "project", request, abort.signal, async () => {
    abort.abort();
    return { audio: cancelledAudio, contentType: "audio/wav" };
  });
  assert.equal(cancelled.code, "aborted");
  assert.equal(cancelledAudio.releases, 1);
});

test("compact WAV has a finite PCM16 mono header, exact clip boundaries and a bounded 120 s payload", async t => {
  const file = path.join(await directory(t), "source.wav");
  const input = wave(121);
  input.fill(0x55, 44, 44 + 24000);
  input.fill(0x55, 44 + 36000);
  await writeFile(file, input);
  const encode = (start, end) => encodeNativeAudio(ffmpeg, file, "audio/wav", { start, end }, AbortSignal.timeout(10000), "wav");
  const clip = await encode(0.5, 0.75);
  assert.equal(clip.length, 4044);
  assert.equal(clip.toString("ascii", 0, 4), "RIFF");
  assert.equal(clip.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(clip.readUInt32LE(4), clip.length - 8);
  assert.equal(clip.readUInt16LE(20), 1);
  assert.equal(clip.readUInt16LE(22), 1);
  assert.equal(clip.readUInt32LE(24), 8000);
  assert.equal(clip.readUInt16LE(34), 16);
  assert.equal(clip.readUInt32LE(40), clip.length - 44);
  assert.ok(clip.subarray(44).every(byte => byte === 0), "samples outside the grant must not leak into the clip");
  const long = await encode(1, 121);
  assert.equal(long.length, 1920044);
  assert.ok(long.length <= AUDIO_MAX_BYTES);
});

async function bounded(t, protocol = "openai-completions") {
  const mock = await gateway(t);
  const endpoint = { baseUrl: mock.baseUrl, protocol, modelId: "gpt-6.3-astra", audioInput: true, configGeneration: 7 };
  const main = { generation: 7, checks: 0 };
  const service = new NativeAudio(ffmpeg, async () => {
    main.checks++;
    return main.generation;
  });
  const signal = AbortSignal.timeout(15000);
  mock.respond("LLLLH 1");
  assert.ok((await service.verifyAudioEndpoint(endpoint, signal, 0)).ok);
  mock.calls.length = main.checks = 0;
  mock.respond(mock.note);
  const first = { start: 0, end: 0.25 }, second = { start: 0.75, end: 1 };
  const request = { ...listeningRequest(service.status(endpoint).endpointKey), clipRange: first,
    bounds: { formats: ["mp3", "wav"], intervals: [first, second], maxBytes: 30000, maxTransmissions: 3 } };
  const run = (additional = [], openSource = source) =>
    service.analyzeSegments(endpoint, "project", request, signal, openSource, additional);
  return { service, mock, endpoint, main, signal, request, run, first, second };
}

for (const [protocol, rejection] of [["openai-completions", 413], ["openai-responses", 415], ["google-generative-ai", 415]]) {
  test(protocol + " rebinds actual digests and generation for retry and next segment", async t => {
    const { service, mock, main, run, first, second } = await bounded(t, protocol);
    const attempts = [];
    const consume = service.grants.consume.bind(service.grants);
    t.mock.method(service.grants, "consume", (id, binding, endpoint, tx, bytes) => {
      consume(id, binding, endpoint, tx, bytes);
      attempts.push({ id, ...tx });
    });
    mock.respond(() => mock.calls.length === 1 ? rejection : mock.note);
    const notes = await run([second]);
    assert.deepEqual(notes.map(n => n.note), [mock.note, mock.note]);
    assert.equal(main.checks, 3);
    assert.equal(mock.calls.length, 3);
    assert.equal(new Set(mock.calls.map(c => c.url)).size, 1);
    assert.equal(new Set(attempts.map(tx => tx.id)).size, 1);
    assert.deepEqual(attempts.map(tx => tx.range), [first, first, second]);
    assert.deepEqual(attempts.map(tx => tx.format), ["mp3", "wav", "mp3"]);
    for (const [i, { data, body }] of mock.calls.entries()) {
      assert.equal(attempts[i].sha256, createHash("sha256").update(Buffer.from(data, "base64")).digest("hex"));
      assert.equal(attempts[i].configGeneration, 7);
      const audio = (body.input?.[0].content ?? body.messages?.[0].content ?? body.contents?.[0].parts)[1];
      if (body.contents) assert.equal(audio.inlineData.mimeType, i === 1 ? "audio/wav" : "audio/mpeg");
      else assert.equal(audio.input_audio.format, attempts[i].format);
    }
    assert.notEqual(attempts[0].sha256, attempts[1].sha256);
  });
}

test("malformed consent, endpoints, gaps, segment count and first-payload budget all fail before network", async t => {
  const { mock, request, run, second, endpoint } = await bounded(t);
  const original = structuredClone(request);
  for (const bounds of [null, { formats: ["flac"] }, { formats: [] }, { formats: ["mp3", "mp3"] },
    { intervals: [{ start: 0.01, end: 1 }] }, { intervals: [{ start: 0, end: NaN }] },
    { maxBytes: 1 }, { maxBytes: Infinity }, { maxTransmissions: 0 }, { maxTransmissions: 1.5 }]) {
    request.bounds = bounds && { ...original.bounds, ...bounds };
    assert.equal((await run()).code, "invalid_grant");
  }
  request.bounds = original.bounds;
  assert.equal((await run([{ start: 0.1, end: 0.8 }])).code, "invalid_grant");
  assert.equal((await run([second, second, second])).code, "invalid_grant");
  request.consent = false;
  assert.equal((await run()).code, "invalid_grant");
  request.consent = true;
  endpoint.baseUrl += "/different";
  assert.equal((await run()).code, "invalid_grant");
  assert.equal(mock.calls.length, 0);
});

test("failed transmissions are charged, disallowed retry and excess segments never reach the gateway", async t => {
  const { mock, request, run, second } = await bounded(t);
  const defaults = request.bounds;
  for (const [reply, bounds, additional] of [
    [413, { formats: ["mp3"] }, []], [415, { maxTransmissions: 1 }, []],
    [415, { maxBytes: 8000 }, []], [mock.note, { maxBytes: 8000 }, [second]],
    [422, {}, []], [400, {}, []],
  ]) {
    request.bounds = { ...defaults, ...bounds };
    mock.respond(reply);
    const result = await run(additional);
    assert.equal(result.ok, false);
    assert.equal(mock.calls.length, 1);
    mock.calls.length = 0;
  }
  request.bounds = { ...defaults, formats: ["wav"], maxBytes: 8088, maxTransmissions: 2 };
  mock.respond(mock.note);
  assert.equal((await run([second])).length, 2);
  assert.ok(mock.calls.every(c => Buffer.from(c.data, "base64").length === 4044));
});

test("Main drift, invalidation and revocation between encoding and send cannot transmit", async t => {
  const { service, main, run, mock } = await bounded(t);
  main.generation++;
  assert.equal((await run()).code, "invalid_grant");
  main.generation--;
  const issue = service.grants.issue.bind(service.grants);
  t.mock.method(service.grants, "issue", (...args) => {
    const id = issue(...args);
    service.grants.revoke(id);
    return id;
  });
  assert.equal((await run()).code, "invalid_grant");
  assert.equal((await run([], async () => { service.invalidate(); return source(); })).code, "aborted");
  assert.equal(mock.calls.length, 0);
});

test("config drift or endpoint substitution after 413 cannot authorize a second send", async t => {
  const { main, mock, run, endpoint } = await bounded(t);
  mock.respond(() => { main.generation++; return 413; });
  assert.equal((await run()).code, "invalid_grant");
  assert.equal(mock.calls.length, 1);
  main.generation--;
  const other = await gateway(t);
  mock.respond(() => { endpoint.baseUrl = other.baseUrl; return 415; });
  assert.equal((await run()).ok, false);
  assert.equal(mock.calls.length, 2);
  assert.equal(other.calls.length, 0);
});

test("a WAV-only verification prefers WAV, respects MP3-only consent and refuses redirects", async t => {
  const mock = await gateway(t);
  const endpoint = { baseUrl: mock.baseUrl, protocol: "openai-completions", modelId: "fixture", audioInput: true, configGeneration: 3 };
  const service = new NativeAudio(ffmpeg, async () => 3);
  const signal = AbortSignal.timeout(10000);
  mock.respond(() => mock.calls.length === 1 ? 415 : "LLLLH 1");
  const verified = await service.verifyAudioEndpoint(endpoint, signal, 0);
  assert.equal(verified.ok, true);
  const request = listeningRequest(verified.status.endpointKey);
  request.bounds = { intervals: [request.clipRange], formats: ["mp3", "wav"], maxBytes: 50000, maxTransmissions: 2 };
  mock.respond(mock.note);
  assert.equal((await service.analyze(endpoint, "project", request, signal, source)).ok, true);
  request.bounds.formats = ["mp3"];
  mock.respond(415);
  assert.equal((await service.analyze(endpoint, "project", request, signal, source)).code, "unsupported_audio_format");
  assert.deepEqual(mock.calls.map(c => c.body.messages[0].content[1].input_audio.format), ["mp3", "wav", "wav", "mp3"]);
  request.bounds.formats = ["mp3", "wav"];
  const other = await gateway(t);
  mock.respond({ redirect: other.baseUrl });
  assert.equal((await service.analyze(endpoint, "project", request, signal, source)).code, "request_failed");
  assert.equal(mock.calls.length, 5);
  assert.equal(other.calls.length, 0);
});

test("format retry and segments draw from one count, including the rejected request", async t => {
  const { mock, request, run, second } = await bounded(t);
  request.bounds.maxTransmissions = 2;
  mock.respond(() => mock.calls.length === 1 ? 413 : mock.note);
  assert.equal((await run([second])).code, "invalid_grant");
  assert.equal(mock.calls.length, 2);
});
