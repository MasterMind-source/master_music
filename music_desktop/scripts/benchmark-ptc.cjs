// Explicit real-provider benchmark. Each sample owns its project and loopback fault injector.
// Run after npm run resources && npm run build. Pass an unused output filename.
const fs = require("node:fs/promises"),
  os = require("node:os"),
  path = require("node:path");
const { createServer } = require("node:http"),
  { Readable } = require("node:stream"),
  { pipeline } = require("node:stream/promises");
const { createHash, randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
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
async function sample({ round, kind, ptc }, config, openTask, emptyHistory) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mm-ptc-ab-"));
  let session,
    server,
    capture = false,
    afterWrite = false,
    rejectedHash,
    firstRetry,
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
    const url = config.baseUrl.replace(/\/+$/, "") + "/chat/completions";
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
      } catch {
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
      await session.close();
      const failed = kind === "readRetry";
      const messages = history(cases[kind], pre, failed);
      await fs.writeFile(
        path.join(root, "desktop-chat.json"),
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
    const sum = (k) =>
      done.length && done.every((t) => Number.isFinite(t[k]))
        ? done.reduce((v, t) => v + t[k], 0)
        : null;
    Object.assign(row, {
      attempts: network.length,
      upstream: network.filter((x) => !x.injected).length,
      logical: new Set(
        timing
          .filter((t) => t.stage === "model-start")
          .map((x) => x.requestNumber),
      ).size,
      input: sum("inputTokens"),
      output: sum("outputTokens"),
      cached: sum("cacheRead"),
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
    assert.ok(row.input > 0 && row.output > 0);
    assert.equal(done.length, network.filter((x) => x.status === 200).length);
    if (kind === "selected" || kind === "named") {
      assert.deepEqual(row.gains, kind === "selected" ? [-6, -9] : [-9, -6]);
      assert.equal(row.revisionDelta, 1);
    }
    if (kind === "multi") {
      assert.deepEqual(row.gains, [-11, -6, -11]);
      assert.deepEqual(after.tracks[1], before.tracks[1]);
      assert.ok(row.tools.includes("music_inspect"));
      assert.equal(row.revisionDelta, 2);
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
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "mm-ptc-profile-"));
  let config;
  try {
    ({ config } = await require("../dist/model-connection.js")
      .modelConnection(
        os.homedir(),
        process.env.MUSIC_TEST_MODEL_PROFILE || scratch,
      )
      .current());
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
  assert.equal(config.protocol, "openai-completions");
  const { openTask } = await import("../build/runtime/session.mjs"),
    { emptyHistory } = await import("../src/context-manager.ts");
  const key = (r) => JSON.stringify([r.round, r.kind, r.ptc]);
  const existing = new Set();
  let failed = 0;
  if (process.argv[4] === "--resume") {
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
            out: row.output,
            attempts: row.attempts,
            error: row.error,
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
