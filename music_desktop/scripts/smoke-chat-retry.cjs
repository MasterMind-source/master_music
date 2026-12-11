// Run explicitly with a configured Chat Completions provider. Uses a temporary project.
const os = require("node:os"),
  path = require("node:path"),
  fs = require("node:fs/promises");
const { pathToFileURL } = require("node:url"),
  { createServer } = require("node:http");
const { Readable } = require("node:stream"),
  { pipeline } = require("node:stream/promises");
const assert = require("node:assert/strict");
(async () => {
  const desktop = path.resolve(__dirname, ".."),
    resources = path.join(desktop, "build/runtime");
  const { openTask } = await import(
    pathToFileURL(path.join(resources, "session.mjs"))
  );
  const dir = await fs.mkdtemp(
    path.join(os.tmpdir(), "music-live-turns-project-"),
  );
  let project,
    phase = 0,
    written = false,
    injected = 0,
    retryMatched = false,
    rejectedMessages,
    lastWriteName;
  const events = [],
    progress = [];
  const { config } = await require(
    path.join(desktop, "dist/model-connection.js"),
  )
    .modelConnection(os.homedir(), process.env.MUSIC_TEST_MODEL_PROFILE || dir)
    .current();
  assert.equal(config.protocol, "openai-completions");
  const upstream = config.baseUrl.replace(/\/+$/, "") + "/chat/completions";
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks);
      const body = JSON.parse(raw);
      if (
        phase === 2 &&
        written &&
        !injected &&
        body.messages.at(-1)?.role === "tool"
      ) {
        injected++;
        rejectedMessages = JSON.stringify(body.messages);
        console.log("injected HTTP 503 after confirmed " + lastWriteName);
        response
          .writeHead(503, { "content-type": "application/json" })
          .end(
            JSON.stringify({
              error: { message: "temporary service unavailable (test)" },
            }),
          );
        return;
      }
      if (rejectedMessages !== undefined) {
        retryMatched = JSON.stringify(body.messages) === rejectedMessages;
        rejectedMessages = undefined;
      }
      const ac = new AbortController();
      response.once("close", () => ac.abort());
      const actual = await fetch(upstream, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "text/event-stream",
          ...(config.apiKey
            ? { authorization: "Bearer " + config.apiKey }
            : {}),
        },
        body: raw,
        signal: ac.signal,
        redirect: "error",
      });
      response.writeHead(actual.status, {
        "content-type":
          actual.headers.get("content-type") || "application/json",
      });
      await pipeline(Readable.fromWeb(actual.body), response);
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  try {
    await new Promise((resolve, reject) =>
      server.once("error", reject).listen(0, "127.0.0.1", resolve),
    );
    const localConfig = {
      ...config,
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
      apiKey: "fixture",
    };
    project = await openTask(
      dir,
      resources,
      process.execPath,
      undefined,
      undefined,
      (event) => {
        if (event.phase === "done") {
          events.push({ phase, tool: event.name, label: event.label });
          if (
            phase === 2 &&
            ["music_mix", "music_batch"].includes(event.name)
          ) {
            written = true;
            lastWriteName = event.name;
          }
        }
      },
    );
    const a = (await project.add("电贝斯", "gm.electric_bass_finger"))
      .addedTrack;
    const b = (await project.add("合成贝斯", "gm.synth_bass")).addedTrack;
    for (const id of [a, b])
      await project.gain(id, -6, (await project.summary()).revision);
    const before = await project.summary();
    async function turn(text, selection) {
      const start = Date.now();
      const index = ++phase;
      const reply = await project.chat(
        text,
        localConfig,
        () => {},
        undefined,
        undefined,
        {
          selection,
          signal: AbortSignal.timeout(180000),
          onProgress: (e) => {
            if (e.type === "status") progress.push(e.phase);
          },
        },
      );
      assert.equal(typeof reply, "string");
      const after = await project.summary();
      const gains = [a, b].map(
        (id) => after.tracks.find((t) => t.track_id === id).mix.volume_db,
      );
      console.log(
        JSON.stringify({
          turn: index,
          seconds: +((Date.now() - start) / 1000).toFixed(1),
          reply: reply.slice(0, 400),
          revision: after.revision,
          gains,
          tools: events.filter((e) => e.phase === index),
        }),
      );
      return { after, gains, reply };
    }
    const one = await turn(
      "我把这条轨道叫作“暖色”。这是我们对话中的称呼，不用改轨名或工程，只回复“记住了”。",
      { track_id: b, revision: before.revision },
    );
    assert.equal(one.after.revision, before.revision);
    assert.deepEqual(one.gains, [-6, -6]);
    const two = await turn("把刚才说的“暖色”降低 3 dB，另一条保持不动。");
    console.log(JSON.stringify({ injected, retryMatched, progress }));
    assert.deepEqual(two.gains, [-6, -9]);
    assert.equal(two.after.revision, one.after.revision + 1);
    assert.equal(
      events.filter(
        (e) => e.phase === 2 && ["music_mix", "music_batch"].includes(e.tool),
      ).length,
      1,
    );
    assert.equal(injected, 1);
    assert.equal(retryMatched, true);
    assert.ok(progress.includes("retrying"));
    const three = await turn(
      "刚才改的是哪条轨？现在两条轨各是多少 dB？只回答，不改工程。",
    );
    assert.equal(three.after.revision, two.after.revision);
    assert.deepEqual(three.gains, [-6, -9]);
    assert.match(three.reply, /合成贝斯/);
    assert.match(three.reply, /[-−－]\s*9/);
    assert.match(three.reply, /[-−－]\s*6/);
    console.log(
      "PASS: three real user turns, single injected post-write failure, unchanged readback",
    );
  } finally {
    await project?.close();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error("FAIL:", e.code || e.name, e.message);
  process.exitCode = 1;
});
