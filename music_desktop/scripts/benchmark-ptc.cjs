// Real-provider benchmark or deterministic loopback replay with --offline.
// Run after npm run resources && npm run build. Pass an unused output filename.
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const { createServer } = require("node:http"),
  { Readable } = require("node:stream"),
  { pipeline } = require("node:stream/promises");
const { createHash, randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { wireText, answer, invokeTool } = require("../tests/fixtures/model-response.cjs");
const resources = path.resolve(__dirname, "../build/runtime");
const cases = {
  selected: "把这条降 3 dB。",
  named: "把电贝斯降 3 dB。",
  multi:
    "先用 music_inspect 的 summary 查询实际音轨，遍历返回的 tracks，仅把名称以「PTC Bass」开头的每一轨音量设为 -11 dB，其他轨道保持原样。能用程序化工具就用它，否则直接调用音乐工具。返回修改轨数。",
  readRetry:
    "请报告工程速度，并用 music_project 的 checkpoint_list 查询检查点数量。只读，不修改工程。",
  writeRetry:
    "以查询到的实时音量为起点，把合成贝斯降低 3 dB，电贝斯保持原样。先用 music_inspect 查当前音量，能用程序化工具就用它，否则直接调用音乐工具。完成后报告修改前后的音量。",
};

function offlineModel(kind, ptc, ids, before) {
  return (res, body) => {
    const request = body.messages.at(-1);
    const call = (id, tool, args) => invokeTool(res, id, tool, args);
    const inspect = () => call("inspect", "music_inspect", { view: "summary" });
    const write = (id, track, db) => call(id, "music_mix", { action: "update", track_id: track, volume_db: db });
    const matches = 't.name.startsWith("PTC Bass")';
    const synth = 't.name === "合成贝斯"';
    if (request.role === "user") {
      assert.ok(JSON.stringify(request.content).includes(cases[kind]));
      if (kind === "selected" || kind === "named") {
        const track = ids[kind === "selected" ? 1 : 0];
        const context = body.messages.map(wireText).findLast(text => text.includes("<requested_gain_edit>"));
        assert.ok(context, "expected the resolved gain target in the model context");
        const target = JSON.parse(context.match(/<requested_gain_edit>\s*([^\n]+)\s*<\/requested_gain_edit>/)[1]);
        assert.equal(target.track_id, track);
        return write("single", target.track_id, target.requested_db);
      }
      if (kind === "readRetry") return call("checkpoints", "music_project", { action: "checkpoint_list" });
      if (!ptc) return inspect();
      const code = `
        const tracks = call("music_inspect", {view:"summary"}).tracks;
        const targets = tracks.filter(t => ${kind === "multi" ? matches : synth});
        for (const t of targets) call("music_mix", {action:"update", track_id:t.track_id,
          volume_db:${kind === "multi" ? "-11" : "t.mix.volume_db - 3"}});
        return {changed:targets.length};
      `;
      return call("program", "music_program", { code });
    }
    assert.equal(request.role, "tool");
    const receipt = JSON.parse(wireText(request));
    assert.equal(receipt.status, "succeeded");
    if (request.tool_call_id === "inspect") {
      const targets = receipt.tracks.filter(t => kind === "multi"
        ? t.name.startsWith("PTC Bass") : t.name === "合成贝斯");
      assert.equal(targets.length, kind === "multi" ? 2 : 1);
      return write("first", targets[0].track_id, kind === "multi" ? -11 : targets[0].mix.volume_db - 3);
    }
    if (kind === "multi" && request.tool_call_id === "first") {
      const query = body.messages.findLast(m => m.tool_call_id === "inspect");
      const targets = JSON.parse(wireText(query)).tracks.filter(t => t.name.startsWith("PTC Bass"));
      return write("second", targets[1].track_id, -11);
    }
    if (request.tool_call_id === "program") assert.equal(receipt.output.changed, kind === "multi" ? 2 : 1);
    return answer(res, kind === "readRetry" ? `工程速度为 ${before.timeline.bpm} BPM。` : "已核对目标轨。");
  };
}
function history(prompt, before, failed) {
  const msg = (role, content, more = {}) => ({
    role,
    content,
    timestamp: 1,
    ...more,
  });
  const a = (content, reason) =>
    msg("assistant", content, {
      model: "test",
      api: "openai-completions",
      provider: "desktop",
      stopReason: reason,
    });
  const txt = (text) => ({ type: "text", text });
  const pair = (id, result) => [
    a(
      [
        {
          type: "toolCall",
          id,
          name: "music_inspect",
          arguments: { view: "summary" },
        },
      ],
      "toolUse",
    ),
    msg("toolResult", [txt(JSON.stringify(result))], {
      toolCallId: id,
      toolName: "music_inspect",
      isError: false,
    }),
  ];
  const records = Array.from({ length: 4 }, (_, i) => [
    msg("user", "历史意图 " + i),
    ...pair(
      "older-" + i,
      i
        ? { status: "succeeded", revision: i }
        : {
            revision: 1,
            tracks: [
              {
                track_id: "fixture",
                notes: Array.from({ length: 2100 }, (_, start) => ({
                  start,
                  pitch: 61,
                  velocity: 70,
                })),
              },
            ],
          },
    ),
    a([txt("历史回应 " + i)], "stop"),
  ]).flat();
  if (failed)
    records.push(
      msg("user", prompt),
      ...pair("known-tempo", {
        status: "succeeded",
        revision: before.revision,
        timeline: { bpm: before.timeline.bpm },
      }),
    );
  return records;
}
async function sample({ round, kind, ptc }, config, openTask, emptyHistory, estimateTokens) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mm-ptc-ab-"));
  let session,
    server,
    capture = false,
    afterWrite = false,
    rejectedHash,
    firstRetry,
    respond,
    start;
  const timing = [],
    events = [],
    progress = [],
    network = [];
  const row = {
    round,
    kind,
    ptc,
    model: config.modelId,
    effort: config.effort || "auto",
    ...(estimateTokens ? { offline: true } : {}),
    ok: false,
  };
  const info = console.info;
  console.info = (key, ...rest) => {
    if (key === "music-chat-timing") {
      if (capture) timing.push(JSON.parse(rest[0]));
    } else info(key, ...rest);
  };
  const open = () =>
    openTask(root, resources, process.execPath, undefined, undefined, (e) => {
      if (!capture) return;
      events.push({ tool: e.name, phase: e.phase, summary: e.summary });
      if (e.phase === "done" && ["music_mix", "music_batch"].includes(e.name))
        afterWrite = true;
    });
  try {
    const url = config.baseUrl?.replace(/\/+$/, "") + "/chat/completions";
    server = createServer(async (req, res) => {
      try {
        assert.equal(req.url, "/v1/chat/completions");
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const raw = Buffer.concat(chunks);
        const body = JSON.parse(raw),
          hash = createHash("sha256")
            .update(JSON.stringify(body.messages))
            .digest("hex");
        const entry = {
          atMs: Date.now() - start,
          ptcOffered: !!body.tools?.some(
            (t) => t.function.name === "music_program",
          ),
        };
        network.push(entry);
        if (
          kind === "writeRetry" &&
          afterWrite &&
          !rejectedHash &&
          body.messages.at(-1)?.role === "tool"
        ) {
          rejectedHash = hash;
          entry.status = 503;
          entry.injected = true;
          return res.writeHead(503, { "content-type": "application/json" }).end(
            JSON.stringify({
              error: { message: "temporary service unavailable (benchmark)" },
            }),
          );
        }
        if (rejectedHash && firstRetry === undefined)
          firstRetry = hash === rejectedHash;
        if (respond) {
          entry.status = 200;
          entry.requestBytes = raw.length;
          entry.estimatedInput = estimateTokens({ messages: body.messages, tools: body.tools });
          return respond(res, body);
        }
        const ac = new AbortController();
        res.once("close", () => ac.abort());
        const up = await fetch(url, {
          method: "POST",
          body: raw,
          headers: {
            "content-type": "application/json",
            accept: "text/event-stream",
            ...(config.apiKey
              ? { authorization: "Bearer " + config.apiKey }
              : {}),
          },
          signal: ac.signal,
          redirect: "error",
        });
        entry.status = up.status;
        res.writeHead(up.status, {
          "content-type": up.headers.get("content-type") || "application/json",
        });
        await pipeline(Readable.fromWeb(up.body), res);
      } catch (error) {
        if (estimateTokens) row.fixtureError = String(error);
        if (!res.headersSent) res.writeHead(502).end();
        else res.destroy();
      }
    });
    await new Promise((yes, no) =>
      server.once("error", no).listen(0, "127.0.0.1", yes),
    );
    session = await open();
    const names =
      kind === "multi"
        ? ["PTC Bass A", "保持原样", "PTC Bass B"]
        : kind === "readRetry"
          ? []
          : ["电贝斯", "合成贝斯"];
    const ids = [];
    for (const [i, name] of names.entries()) {
      const id = (
        await session.add(
          name,
          ["gm.electric_bass_finger", "gm.synth_bass", "gm.piano"][i],
        )
      ).addedTrack;
      ids.push(id);
      await session.gain(id, -6, (await session.summary()).revision);
    }
    if (kind.endsWith("Retry")) {
      const pre = await session.summary();
      const { threadId } = session.getSyncState();
      await session.close();
      const failed = kind === "readRetry";
      const messages = history(cases[kind], pre, failed);
      await fs.writeFile(
        path.join(root, ...(threadId ? ["threads", threadId] : []), "desktop-chat.json"),
        JSON.stringify({
          ...emptyHistory(),
          messages,
          ...(failed
            ? {
                lastTurnOutcome: {
                  status: "failed",
                  text: "",
                  failure: {
                    code: "model_ttfb_timeout",
                    message: "fixture timeout",
                    retryable: true,
                  },
                },
              }
            : {}),
        }),
      );
      session = await open();
    }
    const before = await session.summary();
    if (estimateTokens) respond = offlineModel(kind, ptc, ids, before);
    capture = true;
    start = Date.now();
    const turnId = randomUUID();
    let reply, turnError;
    try {
      reply = await session.chat(
        cases[kind],
        {
          ...config,
          ptc,
          baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
          apiKey: "fixture",
        },
        () => {},
        undefined,
        undefined,
        {
          turnId,
          selection: ["selected", "named"].includes(kind)
            ? { track_id: ids[1], revision: before.revision }
            : undefined,
          signal: AbortSignal.timeout(180000),
          onProgress: (e) => {
            if (e.type === "status") progress.push(e.phase);
          },
        },
      );
    } catch (e) {
      turnError = e;
    }
    row.ms = Date.now() - start;
    capture = false;
    const after = await session.summary(),
      done = timing.filter((t) => t.stage === "model-done");
    const attemptKey = t => JSON.stringify([t.requestNumber, t.attempt]);
    const okHeaders = new Set(timing.filter(t => t.stage === "http-headers" && t.status === 200).map(attemptKey));
    const interruptedStreams = new Set(timing.filter(t => t.stage === "model-error" && okHeaders.has(attemptKey(t))).map(attemptKey));
    const sum = (k) =>
      done.length && done.every((t) => Number.isFinite(t[k]))
        ? done.reduce((v, t) => v + t[k], 0)
        : null;
    Object.assign(row, {
      attempts: network.length,
      upstream: network.filter((x) => !x.injected).length,
      headers200: network.filter(x => x.status === 200).length,
      completedStreams: done.length,
      interruptedStreams: interruptedStreams.size,
      logical: new Set(
        timing
          .filter((t) => t.stage === "model-start")
          .map((x) => x.requestNumber),
      ).size,
      input: sum("inputTokens"),
      output: sum("outputTokens"),
      cached: sum("cacheRead"),
      ...(estimateTokens ? {
        input: null, output: null, cached: null,
        estimatedInput: network.reduce((total, request) => total + (request.estimatedInput ?? 0), 0),
        requestBytes: network.reduce((total, request) => total + (request.requestBytes ?? 0), 0),
        writes: events.filter(e => e.tool === "music_mix" && e.phase === "done").length,
      } : {}),
      revisionDelta: after.revision - before.revision,
      names: after.tracks.map((t) => t.name),
      gains: after.tracks.map((t) => t.mix.volume_db),
      tools: events.filter((e) => e.phase === "done").map((e) => e.tool),
      injected: !!rejectedHash,
      sameRetry: firstRetry ?? null,
      progress,
      events,
      network,
      timing: timing.map(({ turn, ...t }) => t),
    });
    if (kind === "writeRetry") {
      // Reopen then replay the originally committed turn ID. No new HTTP or write is allowed.
      const n = network.length;
      await session.close();
      session = await open();
      const beforeReplay = await session.summary();
      const replayReply = await session.chat(
        cases[kind],
        {
          ...config,
          ptc,
          baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
          apiKey: "fixture",
        },
        () => {},
        undefined,
        undefined,
        { turnId, signal: AbortSignal.timeout(20000) },
      );
      assert.deepEqual(replayReply, reply);
      const replay = await session.summary();
      row.replayRequests = network.length - n;
      row.replayRevisionDelta = replay.revision - beforeReplay.revision;
      assert.equal(row.replayRequests, 0);
      assert.equal(row.replayRevisionDelta, 0);
      assert.deepEqual(replay.tracks, beforeReplay.tracks);
    }
    if (turnError) throw turnError;
    assert.equal(typeof reply, "string");
    assert.ok(network.length);
    assert.ok(network.every((x) => x.ptcOffered === ptc));
    if (estimateTokens) assert.ok(row.estimatedInput > 0 && row.requestBytes > 0);
    else assert.ok(row.input > 0 && row.output > 0);
    if (kind === "selected" || kind === "named") {
      assert.deepEqual(row.gains, kind === "selected" ? [-6, -9] : [-9, -6]);
      assert.equal(row.revisionDelta, 1);
      assert.ok(row.tools.includes("music_mix") && !row.tools.includes("music_program"));
      if (estimateTokens) assert.deepEqual(row.tools, ["music_mix"]);
    }
    if (kind === "multi") {
      assert.deepEqual(row.gains, [-11, -6, -11]);
      assert.deepEqual(after.tracks[1], before.tracks[1]);
      assert.ok(row.tools.includes("music_inspect"));
      assert.equal(row.revisionDelta, 2);
      assert.equal(row.tools.includes("music_program"), ptc);
    }
    if (kind === "readRetry") {
      assert.match(reply, new RegExp(String(before.timeline.bpm)));
      assert.ok(
        events.some(
          (e) =>
            e.phase === "done" &&
            e.tool === "music_project" &&
            e.summary?.includes("checkpoint_list"),
        ),
      );
      assert.equal(row.revisionDelta, 0);
    }
    if (kind === "writeRetry") {
      assert.ok(row.tools.includes("music_inspect"));
      assert.deepEqual(row.names, ["电贝斯", "合成贝斯"]);
      assert.deepEqual(row.gains, [-6, -9]);
      assert.deepEqual(before.tracks[0], after.tracks[0]);
      assert.equal(row.revisionDelta, 1);
      assert.ok(row.injected && row.sameRetry && progress.includes("retrying"));
      assert.equal(
        row.tools.filter((t) => ["music_mix", "music_batch"].includes(t))
          .length,
        1,
      );
    }
    assert.deepEqual(after.tracks, before.tracks.map((track, i) => {
      const db = row.gains[i];
      if (db === track.mix.volume_db) return track;
      const linear = after.tracks[i].mix.gain_linear;
      assert.ok(Math.abs(linear - 10 ** (db / 20)) < 1e-9);
      return { ...track, mix: { ...track.mix, volume_db: db, gain_db: db, gain_linear: linear } };
    }));
    assert.deepEqual(after.timeline, before.timeline);
    if (estimateTokens) {
      assert.equal(row.writes, row.revisionDelta);
      assert.equal(row.tools.includes("music_program"), ptc && (kind === "multi" || kind === "writeRetry"));
    }
    row.unexpectedEdits = 0;
    row.duplicateWrites = 0;
    // A provider can send HTTP 200 headers before the content stream times out.
    assert.ok(done.every(t => okHeaders.has(attemptKey(t))));
    assert.equal(row.completedStreams + row.interruptedStreams, okHeaders.size);
    row.ok = true;
  } catch (e) {
    row.error =
      String(e.code ?? e.name) + ": " + String(e.message).slice(0, 550);
  } finally {
    capture = false;
    console.info = info;
    await session?.close();
    server?.closeAllConnections();
    if (server?.listening) await new Promise((r) => server.close(r));
    await fs.rm(root, { recursive: true, force: true });
  }
  return row;
}
(async () => {
  process.env.MUSIC_CHAT_TIMING = "1";
  const file = process.argv[2],
    rounds = Number(process.argv[3] || 3);
  assert.ok(file && Number.isInteger(rounds) && rounds >= 1);
  const mode = process.argv[4];
  assert.ok(!mode || ["--offline", "--resume"].includes(mode));
  const offline = mode === "--offline";
  let config;
  if (offline) config = { modelId: "ptc-offline-fixture", protocol: "openai-completions" };
  else {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mm-ptc-profile-"));
    try {
      ({ config } = await require("../dist/model-connection.js")
        .modelConnection(os.homedir(), process.env.MUSIC_TEST_MODEL_PROFILE || scratch)
        .current());
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
  assert.equal(config.protocol, "openai-completions");
  const { openTask } = await import("../build/runtime/session.mjs"),
    { emptyHistory, estimateTokens } = await import("../src/context-manager.ts");
  const key = (r) => JSON.stringify([r.round, r.kind, r.ptc]);
  const existing = new Set();
  let failed = 0;
  if (mode === "--resume") {
    for (const line of (await fs.readFile(file, "utf8"))
      .trim()
      .split("\n")
      .filter(Boolean)) {
      const r = JSON.parse(line);
      assert.equal(r.model, config.modelId);
      assert.equal(r.effort, config.effort || "auto");
      if (!r.ok) failed++;
      assert.ok(!existing.has(key(r)));
      existing.add(key(r));
    }
  } else await fs.writeFile(file, "", { flag: "wx" });
  for (let i = 0; i < rounds; i++) {
    const order = Object.keys(cases);
    order.push(...order.splice(0, i % order.length));
    for (const kind of order)
      for (const ptc of (i + Object.keys(cases).indexOf(kind)) % 2
        ? [true, false]
        : [false, true]) {
        if (existing.has(key({ round: i + 1, kind, ptc }))) continue;
        const row = await sample(
          { round: i + 1, kind, ptc },
          config,
          openTask,
          emptyHistory,
          offline ? estimateTokens : undefined,
        );
        await fs.appendFile(file, JSON.stringify(row) + "\n");
        console.log(
          JSON.stringify({
            round: row.round,
            kind,
            ptc,
            ok: row.ok,
            ms: row.ms,
            in: row.input,
            estimatedIn: row.estimatedInput,
            out: row.output,
            attempts: row.attempts,
            error: row.fixtureError ?? row.error,
          }),
        );
        if (!row.ok) failed++;
      }
  }
  if (failed) process.exitCode = 1;
})().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
