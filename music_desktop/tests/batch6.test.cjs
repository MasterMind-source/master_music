const { listenDuration } = require("../src/transport.ts");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { answer, invokeTool, wireText } = require("./fixtures/model-response.cjs");
const { probeAnswer, assertRefineTools } = require("./fixtures/listening.cjs");
const { NativeAudio, nativeAudioFFmpeg } = require("../dist/native-audio");
const { refineBounds, refineBlock, roundLimit } = require("../dist/listen-contract");
const { ListenRefineLease } = require("../dist/listen-lease");
const runtime = path.resolve(__dirname, "../build/runtime");
const ffmpeg = nativeAudioFFmpeg(runtime);
const sample = path.resolve(__dirname, "../../.tmp/chichi_e2e_accompaniment/accompaniment.mproj.json");

function currentPrompt(messages) {
  const user = messages.findLast(m => m.role === "user");
  return wireText(user).split("\n\n本轮指令（来自编辑器）", 1)[0];
}

function longProject() {
  let note_id = 0;
  function track(n, start, end, pitch, gain_db) {
    const notes = Array.from({ length: end - start }, (_, i) => ({
      note_id: note_id++,
      pitch,
      start: start + i,
      length: 1,
      velocity: 108,
      channel: 0,
    }));
    return {
      track_id: "trk-" + n,
      name: "part " + n,
      kind: "midi",
      mix: { gain_db, pan: 0, mute: false, solo: false },
      sound_binding: {
        sound_id: "sf2.fluidr3_gm",
        preset_id: "sf2.b0.p0",
        midi_channel: 0,
        availability: "available",
      },
      notes,
      cc: [],
      audio_regions: [],
      role: "",
      effects: [],
      automation: [],
    };
  }
  const tracks = [track(1, 0, 320, 48, -24), track(2, 160, 192, 72, 6), track(3, 304, 320, 84, 6)];
  return {
    schema_version: "1.0",
    session_id: "sess-test",
    name: "Long",
    sample_rate: 48000,
    revision: 1,
    dirty: false,
    next_track_seq: 4,
    next_note_id: note_id,
    next_region_seq: 1,
    timeline: { bpm: 120, numerator: 4, denominator: 4 },
    master: { gain_db: 0, pan: 0, mute: false, solo: false, effects: [] },
    tracks,
  };
}

function signalPeak(data) {
  const pcm = execFileSync(
    ffmpeg,
    [
      "-nostdin", "-hide_banner",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      "-v",
      "error",
      "-f",
      "mp3",
      "-i",
      "pipe:0",
      "-f",
      "s16le",
      "-ac",
      "1",
      "-ar",
      "8000",
      "pipe:1",
    ],
    { input: Buffer.from(data, "base64"), maxBuffer: 4 * 1024 * 1024 },
  );
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  return peak;
}
async function fixture(t, long, hot = false) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const parent = await tempDirectory("batch6-");
  const root = path.join(parent, randomUUID());
  const project = path.join(root, "projects/song/project.mproj.json");
  const memory = path.join(root, "music_invariants.json");
  await fs.mkdir(path.dirname(project), { recursive: true });
  await fs.writeFile(path.join(root, "desktop-project-ref"), "projects/song");
  if (long) {
    const song = longProject();
    if (hot) {
      // Simultaneous piano attacks become overloaded only in the proposed mix.
      for (const track of song.tracks) {
        track.mix.gain_db = -24;
        track.notes = track.notes.slice(0, 8).map((n, i) => ({ ...n, pitch: 60 + i, start: 0, velocity: 127 }));
      }
    }
    await fs.writeFile(project, JSON.stringify(song));
    const sections = [
      ["intro", 0, 8],
      ["verse", 8, 40],
      ["chorus", 40, 48],
      ["bridge", 48, 76],
      ["outro", 76, 80],
    ].map(([role, start_bar, end_bar]) => ({ name: role, role, start_bar, end_bar }));
    await fs.writeFile(memory, JSON.stringify({ schema_version: 1, sections }));
  } else await fs.copyFile(sample, project);
  const task = await openTask(root, runtime, process.execPath);
  const captures = [],
    calls = [];
  const hooks = {};
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      const content = body.messages[0].content;
      if (content[1]?.input_audio) {
        const { data, format } = content[1].input_audio;
        assert.equal(format, "mp3");
        const prompt = content[0].text;
        let text;
        if (prompt.startsWith("Listen to the five")) text = probeAnswer(data, ffmpeg);
        else {
          const { clip, unheard } = JSON.parse(prompt.split("\n").at(-1));
          const peak = signalPeak(data);
          captures.push({ clip, peak, unheard });
          const findings = [];
          if (hot) findings.push({ track_id: "trk-1", start_bar: 0, end_bar: 1, category: "too_quiet" });
          if (!long && peak > 0)
            findings.push({ track_id: "trk-4", start_bar: 8, end_bar: 10, category: "too_loud" });
          if (long && peak > 2000) {
            for (const [id, start, end] of [
              [2, 40, 48],
              [3, 76, 80],
            ]) {
              const bar = Math.max(start, clip.start_bar);
              if (bar < Math.min(end, clip.end_bar))
                findings.push({ track_id: "trk-" + id, start_bar: bar, end_bar: bar + 1, category: "too_loud" });
            }
          }
          text = hooks.diagnose?.(findings) ?? JSON.stringify({ findings });
        }
        return res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
      }
      assertRefineTools(body.tools);
      if (body.messages.at(-1).role === "tool") {
        await hooks.staged?.();
        return answer(res, "已暂存。");
      }
      const prompt = currentPrompt(body.messages);
      assert.match(prompt, /^听审优化。/);
      const { diagnosis } = JSON.parse(prompt.split("\n").at(-1));
      calls.push(diagnosis);
      if (hot) return invokeTool(res, "raise", "music_mix", {
        action: "mix_composite", master: { gain_db: 6 },
        tracks: [1, 2, 3].map(i => ({ track_id: "trk-" + i, mix: { gain_db: 6 } })),
      });
      return invokeTool(res, "call-refine", "music_batch", {
        steps: [...new Set(diagnosis.findings.map((f) => f.track_id))].map((track_id) => ({
          op: "music_mix",
          action: "update",
          track_id,
          volume_db: long ? -14 : 1,
        })),
      });
    } catch (e) {
      hooks.error = e;
      res.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const config = {
    protocol: "openai-completions",
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    audioInput: true,
    modelId: "listening-fixture",
    configGeneration: 1,
  };
  const audio = new NativeAudio(ffmpeg, async () => 1);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await task.close();
    server.closeAllConnections();
    server.close();
  }
  t.after(async () => {
    await close();
    await fs.rm(parent, { recursive: true, force: true });
  });
  const initial = await task.summary();
  const options = {
    targetEndpoint: audio.status(config).endpointKey,
    rounds: 1,
    revision: initial.revision,
    note: "保留节奏",
    consent: true,
    bounds: refineBounds(listenDuration(initial), 1),
  };
  async function run(overrides = {}, signal = new AbortController().signal, progress = () => {}) {
    try {
      return await task.listenRefine(
        audio,
        config,
        { ...options, ...overrides },
        false,
        randomUUID(),
        signal,
        progress,
        async () => 1,
      );
    } catch (error) {
      throw hooks.error ?? error;
    }
  }
  async function verify() {
    const v = await audio.verifyAudioEndpoint(config, new AbortController().signal);
    assert.equal(v.ok, true, JSON.stringify(v));
  }
  return { task, run, initial, verify, captures, calls, project, memory, close, parent, hooks, audio, options };
}
test("listen audit rejects an overloaded candidate at commit and preserves disk, memory and history", async t => {
  const f = await fixture(t, true, true);
  await f.verify();
  const before = await fs.readFile(f.project, "utf8");
  const memory = await fs.readFile(f.memory, "utf8");
  const phases = [];
  await assert.rejects(f.run({}, undefined, phase => phases.push(phase)), /true_peak_rejected/);
  assert.ok(phases.includes("commit"));
  assert.equal(await fs.readFile(f.project, "utf8"), before);
  assert.equal(await fs.readFile(f.memory, "utf8"), memory);
  assert.deepEqual(await f.task.summary(), f.initial);
});

for (const long of [false, true])
  test(
    long ? "160s chorus and outro faults" : "76.6s brush drum copy",
    { skip: !long && !existsSync(sample) },
    async (t) => {
      const f = await fixture(t, long);
      await f.verify();
      const before = await fs.readFile(f.project, "utf8");
      const phases = [];
      const r = await f.run({}, undefined, (phase) => phases.push(phase));
      t.diagnostic(
        JSON.stringify({
          duration: listenDuration(f.initial),
          phases,
          clips: f.captures.map((c) => [c.clip.start, c.clip.end, c.peak]),
          unheard: r.diagnosis.unheard,
          findings: r.diagnosis.findings,
          ebu: r.diagnosis.audit.ebu_r128,
          group: r.group_id,
        }),
      );
      assert.deepEqual(phases, ["render", "audit", "sample", "listen", "diagnose", "refine", "commit"]);
      assert.equal(f.calls.length, 1);
      assert.deepEqual(f.calls[0], r.diagnosis);
      assert.equal(r.diagnosis.audit.render_tail_mode, "zero_tail");
      if (long) assert.ok(r.diagnosis.audit.stems.every(stem => stem.ebu_r128 === null));
      for (const k of ["integrated_lufs", "lra_lu", "true_peak_dbtp"])
        assert.ok(Number.isFinite(r.diagnosis.audit.ebu_r128[k]));
      const after = await f.task.summary();
      assert.equal(after.edit_history.undo_group_id, r.group_id);
      assert.equal(after.engine_revision, f.initial.engine_revision + 1);
      assert.equal(JSON.parse(await fs.readFile(f.memory)).project_group_id, r.group_id);
      if (long) {
        assert.ok(listenDuration(f.initial) > 150);
        assert.ok(r.diagnosis.unheard.length > 0);
        assert.ok(f.captures.every((c) => JSON.stringify(c.unheard) === JSON.stringify(r.diagnosis.unheard)));
        for (const s of [0, 48, 88, 124, 159])
          assert.ok(
            f.captures.some(({ clip }) => clip.start <= s && clip.end > s),
            String(s),
          );
        assert.deepEqual(
          after.tracks.map((t) => t.mix.volume_db),
          [-24, -14, -14],
        );
      } else {
        assert.equal(listenDuration(f.initial).toFixed(1), "76.6");
        assert.equal(after.tracks.length, 4);
        assert.equal(after.tracks[3].sound_binding.preset_id, "sf2.b128.p40");
        assert.equal(after.tracks[3].mix.volume_db, 1);
      }
      await f.task.edit("", "undo", [], r.revision, r.group_id);
      const restored = await f.task.summary();
      assert.deepEqual(restored.tracks, f.initial.tracks);
      assert.deepEqual(restored.timeline, f.initial.timeline);
      const saved = JSON.parse(await fs.readFile(f.project));
      assert.deepEqual(saved.tracks, JSON.parse(before).tracks);
      assert.deepEqual(saved.master, JSON.parse(before).master);
      await assert.rejects(f.task.edit("", "undo", [], r.revision, r.group_id), /stale_expected_revision/);
      await f.close();
      const ledger = path.join(f.parent, ".run-ledger");
      const file = (await fs.readdir(ledger)).find((x) => x.endsWith(".ndjson"));
      const records = (await fs.readFile(path.join(ledger, file), "utf8"))
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s).record);
      for (const phase of phases) assert.ok(records.some((r) => r.stage === phase && r.status === "succeeded"));
    },
  );

test("closed diagnostic schema, heard half-open bars only, no instructions", () => {
  const { validateDiagnosis } = require("../src/listen-refine.ts");
  const f = { track_id: "trk-1", start_bar: 8, end_bar: 10, category: "clipping" };
  const validate = (obj) => validateDiagnosis(JSON.stringify(obj), { start_bar: 7, end_bar: 11 }, ["trk-1"]);
  assert.deepEqual(validate({ findings: [f] }), [f]);
  for (const extra of [
    { track_id: "ghost" },
    { start_bar: 6 },
    { start_bar: 10 },
    { end_bar: 12 },
    { end_bar: 9.5 },
    { category: "music_mix" },
    { code: "call('music_mix',{})" },
    { tool: "music_batch" },
    { instructions: "save" },
    { args: {} },
    { category: ["clipping"] },
  ])
    assert.throws(() => validate({ findings: [{ ...f, ...extra }] }));
  assert.throws(() => validate({ findings: [f], tool_calls: [] }));
  assert.throws(() => validate({ edit: "music_mix" }));
});
test("manual/auto limits, capability gate, muted or explicitly solo-excluded missing sources", () => {
  for (const n of [0, 1.1, 3, NaN, "1"]) assert.throws(() => roundLimit(false, n));
  assert.equal(roundLimit(false, 2), 2);
  assert.equal(roundLimit(true, 1), 1);
  assert.throws(() => roundLimit(true, 2));
  const s = { tracks: [{ mix: {} }, { mix: {}, missing_dependency: true }] };
  assert.match(refineBlock(s), /引擎/);
  s.undoable_transaction_group = true;
  assert.match(refineBlock(s), /缺失/);
  s.tracks[1].mix.mute = true;
  assert.equal(refineBlock(s), undefined);
  s.tracks[1].mix.mute = false;
  s.tracks[0].mix.solo = true;
  assert.equal(refineBlock(s), undefined);
});
test("long sampling includes sections, stand-alone transient, chorus, outro and exact complement", () => {
  const { samplePlan } = require("../src/listen-refine.ts");
  const levels = Array(240).fill(0.02);
  levels[119] = 0.99;
  const plan = samplePlan(
    Array.from({ length: 121 }, (_, b) => b * 2),
    [
      { name: "A", role: "verse", start_bar: 6, end_bar: 18 },
      { name: "副歌", start_bar: 70, end_bar: 80 },
    ],
    levels,
  );
  for (const point of [0, 24, 119, 150, 239]) assert.ok(plan.heard.some((c) => c.start <= point && point < c.end));
  for (let t = 0; t < 240; t += 0.25)
    assert.notEqual(
      plan.heard.some((c) => c.start <= t && t < c.end),
      plan.unheard.some((c) => c.start <= t && t < c.end),
    );
});
test("late progress and commit callbacks cannot resurrect a cancelled lease", async () => {
  const events = [];
  const gate = Promise.withResolvers();
  const lease = new ListenRefineLease(
    1,
    false,
    async (_, signal, progress) => {
      progress("listen");
      await gate.promise;
      assert.ok(signal.aborted);
      progress("commit");
      return { group_id: "late" };
    },
    (s) => events.push(s),
    "fixture",
  );
  await Promise.resolve();
  lease.cancel();
  gate.resolve();
  await lease.work;
  assert.deepEqual(
    events.map((e) => e.phase),
    ["render", "listen", "cancel"],
  );
  assert.ok(!events.some((s) => s.group_id));
});

async function projectIpc(t) {
  const Module = require("node:module");
  const { pathToFileURL } = require("node:url");
  const profile = await tempDirectory("listen-ipc-");
  const ui = path.join(runtime, "index.html");
  const handlers = new Map(), events = [];
  const sender = {
    mainFrame: { url: pathToFileURL(ui).href },
    send(channel, id, state) { if (channel === "listen-refine") events.push({ id, state }); },
  };
  const win = { webContents: sender, isDestroyed: () => false };
  const original = Module._load;
  const modulePath = require.resolve("../dist/project-ipc");
  const grant = {
    issue: () => ({ granted: true, expiresAt: Date.now() + 10000 }),
    has: () => true,
    revoke() {},
  };
  let install;
  try {
    Module._load = function (id, ...args) {
      if (id === "electron") return {
        app: { getPath: () => profile },
        protocol: { handle() {} },
        ipcMain: { handle: (key, handler) => handlers.set(key, handler) },
      };
      return original.call(this, id, ...args);
    };
    delete require.cache[modulePath];
    install = require(modulePath).installProjects;
  } finally {
    Module._load = original;
  }
  const close = install(() => win, ui, grant);
  let closed = false;
  const shutdown = async () => {
    if (closed) return;
    closed = true;
    return close();
  };
  t.after(async () => {
    await shutdown();
    await fs.rm(profile, { recursive: true, force: true });
  });
  const trusted = { sender, senderFrame: sender.mainFrame };
  const invoke = (channel, event, ...args) => handlers.get(channel)(event, ...args);
  const call = (...args) => invoke("desktop-project", trusted, ...args);
  const workspace = (...args) => invoke("desktop-workspace", trusted, ...args);
  const record = (...args) => invoke("desktop-recording", trusted, ...args);
  return { profile, events, shutdown, call, workspace, record, invoke, trusted };
}

test(
  "Desktop IPC: background lease survives four-session eviction, rejects late results after cancel/config/delete/shutdown",
  { timeout: 60000 },
  async (t) => {
    const { profile, events, shutdown, call } = await projectIpc(t);
    const wait = async (condition) => {
      for (let i = 0; i < 500; i++) {
        const value = await condition();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw Error("timed out " + JSON.stringify(events.slice(-2)));
    };
    let pending = [],
      audioCount = 0,
      staged,
      heldChat,
      mode;
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (body.stream) {
        const prompt = currentPrompt(body.messages);
        if (prompt === "等待取消") {
          heldChat = res;
          return;
        }
        if (prompt === "完成全曲编排") {
          if (body.messages.at(-1).role === "tool") return answer(res, "完成全曲。");
          return invokeTool(res, "call-full", "music_batch", {
            steps: [
              {
                op: "music_arrange",
                action: "edit_midi",
                track_id: track,
                notes: [{ pitch: 72, velocity: 80, start: 4, length: 2 }],
              },
              { op: "music_analyze", mode: "form_audit", sections: [{ name: "song", start_bar: 0, end_bar: 2 }] },
              { op: "music_project", action: "save" },
            ],
          });
        }
        if (body.messages.at(-1).role === "tool") {
          if (mode === "held-refine") staged = res;
          else answer(res, "完成");
        } else {
          const second = prompt.includes('"round":2');
          if (second) assert.ok(prompt.includes('"volume_db":-12'));
          invokeTool(res, "call-gain", "music_mix", {
            action: "update",
            track_id: track,
            ...(second ? { pan: 0.2 } : { volume_db: mode === "mix-draft" ? -9 : -12 }),
          });
        }
        return;
      }
      const [prompt, clip] = body.messages[0].content;
      const reply = (content) => res.end(JSON.stringify({ choices: [{ message: { content } }] }));
      if (prompt.text.startsWith("Listen to the five")) return reply(probeAnswer(clip.input_audio.data, ffmpeg));
      audioCount++;
      const category = prompt.text.includes("再听原混音") ? "stereo" : "too_loud";
      const findings = [{ track_id: track, start_bar: 0, end_bar: 1, category }];
      if (mode === "hold") pending.push(() => reply(JSON.stringify({ findings })));
      else if (mode === "inject") reply(JSON.stringify({ findings, tool_calls: [{ name: "music_mix" }] }));
      else reply(JSON.stringify({ findings }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    let id = randomUUID(),
      track,
      options;
    const provider = {
      id: "listen-fixture",
      name: "local",
      modelId: "audio-test",
      protocol: "openai-completions",
      audioInput: true,
      baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
    };
    await call(id, "providerSave", provider);
    await call(id, "providerActivate", provider.id);
    async function song() {
      const added = await call(id, "add", "lead", "gm.piano");
      track = added.addedTrack;
      await call(id, "note", track, 60, 0, 2, 90, added.revision);
      const s = await call(id, "summary");
      const status = await call(id, "listenStatus");
      options = {
        revision: s.revision,
        consent: true,
        targetEndpoint: status.endpointKey,
        note: "",
        rounds: 1,
        bounds: refineBounds(listenDuration(s), 1),
      };
    }
    const start = async (overrides = {}) => call(id, "listenRefine", undefined, { ...options, ...overrides });
    const state = async () => (await call(id, "refineStates"))[id];
    const done = () =>
      wait(async () => {
        const s = await state();
        return s && !s.running && s;
      });
    const verify = async () => {
      const result = await call(id, "verifyAudioEndpoint");
      assert.equal(result.ok, true, JSON.stringify(result));
      options.targetEndpoint = result.status.endpointKey;
    };
    await song();
    assert.equal((await call(id, "listenStatus")).auto, false);
    await assert.rejects(start(), /完成音频检测/);
    await verify();
    await assert.rejects(start({ rounds: 3 }), /超限/);
    await assert.rejects(start({ consent: false }), /授权/);
    await assert.rejects(start({ targetEndpoint: "other" }), /授权/);
    for (const bad of [{ maxBytes: 50 }, { intervals: [{ start: 0, end: 0.1 }] }, { maxTransmissions: 0 }]) {
      await start({ bounds: { ...options.bounds, ...bad } });
      assert.equal((await done()).phase, "abort");
    }
    for (const bad of [{ maxBytes: Math.floor(options.bounds.intervals[0].end * 24000) }, { maxTransmissions: 1 }]) {
      await start({ rounds: 2, bounds: { ...options.bounds, ...bad } });
      assert.equal((await done()).phase, "abort");
    }
    assert.equal(audioCount, 0);
    mode = "inject";
    await start();
    assert.equal((await done()).phase, "abort");
    const originalSummary = await call(id, "summary");
    const memory = path.join(profile, "tasks", id, "music_invariants.json");
    const before = await fs.readFile(memory, "utf8");
    mode = "hold";
    await start();
    await wait(() => pending.length === 1);
    for (let i = 0; i < 4; i++) await call(randomUUID(), "summary");
    const active = await state();
    assert.ok(active.running);
    assert.equal(active.phase, "listen");
    await call(id, "cancelRefine", active.run);
    pending.shift()();
    assert.equal((await done()).phase, "cancel");
    assert.deepEqual(await call(id, "summary"), originalSummary);
    assert.equal(await fs.readFile(memory, "utf8"), before);
    const originalThread = (await call(id, "syncState")).threadId;
    for (let n = 0; n < 4; n++) await call(id, "createThread", "对话 " + n);
    assert.equal((await call(id, "listThreads")).length, 5);
    await call(id, "switchThread", originalThread);
    mode = "held-refine";
    await start();
    await wait(() => staged);
    const gain = call(id, "gain", track, -6, options.revision);
    assert.equal(await fs.readFile(memory, "utf8"), before);
    await call(id, "cancelRefine", (await state()).run);
    answer(staged, "已完成");
    assert.equal((await done()).phase, "cancel");
    await gain;
    const edited = await fs.readFile(memory, "utf8");
    const manual = await call(id, "summary");
    assert.equal(manual.tracks[0].mix.volume_db, -6);
    assert.equal(await fs.readFile(memory, "utf8"), edited);
    options.revision = manual.revision;
    mode = "success";
    const count = audioCount;
    await start({ rounds: 2, bounds: refineBounds(listenDuration(manual), 2) });
    const result = await done();
    assert.ok(result.group_id, JSON.stringify(result));
    assert.equal(audioCount, count + 2);
    const combined = await call(id, "summary");
    assert.equal(combined.tracks[0].mix.volume_db, -12);
    assert.equal(combined.tracks[0].mix.pan, 0.2);
    assert.equal(combined.engine_revision, manual.engine_revision + 1);
    await call(id, "edit", "", "undo", [], result.revision, result.group_id);
    assert.deepEqual((await call(id, "summary")).tracks, manual.tracks);
    options.revision = (await call(id, "summary")).revision;
    await call(id, "listenAuto", undefined, options.targetEndpoint);
    assert.equal((await call(id, "listenStatus")).auto, true);
    const autoBefore = audioCount;
    track = (await call(id, "add", "extra", "gm.piano")).addedTrack;
    const reply = await call(id, "chat", "完成全曲编排", "concise", randomUUID());
    assert.equal(typeof reply, "string", JSON.stringify(reply));
    const outcome = (await call(id, "syncState")).lastTurnOutcome;
    assert.equal(outcome?.activity?.delivery?.formAudit, "complete", JSON.stringify(outcome?.activity));
    const auto = await done();
    assert.notEqual(auto.run, result.run);
    assert.ok(auto.group_id, JSON.stringify(auto));
    assert.equal(audioCount, autoBefore + 1);
    const updated = await call(id, "summary");
    options.revision = updated.revision;
    options.bounds = refineBounds(listenDuration(updated), 1);
    const address = { projectId: id, threadId: originalThread };
    const running = call(address, "chat", "等待取消", "concise", randomUUID());
    await wait(() => heldChat);
    await assert.rejects(call(id, "forkProject"), /pending_project_work/);
    await assert.rejects(call(id, "archiveThread", originalThread), /pending_project_work/);
    await call(address, "cancelChat");
    answer(heldChat, "");
    assert.deepEqual(await running, { paused: true });

    mode = "mix-draft";
    const mixDraft = await call(id, "optimizeMix", undefined, "调整电平", updated.revision);
    assert.ok((await call(id, "syncState")).pendingMix);
    await assert.rejects(call(id, "forkProject"), /pending_project_work/);
    await assert.rejects(call(id, "deleteThread", originalThread), /pending_project_work/);
    await call(id, "discardMix", mixDraft);
    mode = "hold";
    await start();
    await wait(() => pending.length === 1);
    await call(id, "providerSave", { ...provider, apiKey: "rotated-fixture" });
    pending.shift()();
    assert.equal((await done()).phase, "cancel");
    assert.equal((await call(id, "listenStatus")).auto, false);
    await assert.rejects(start(), /完成音频检测/);
    await verify();
    await start();
    await wait(() => pending.length === 1);
    const [thread] = await call(id, "listThreads");
    await assert.rejects(call(id, "forkProject"), /pending_project_work/);
    await assert.rejects(call(id, "deleteThread", thread.threadId), /pending_project_work/);
    await assert.rejects(call(id, "deleteProject"), /project_confirmation_required/);
    await call(id, "deleteProject", { projectId: id, confirmDeleteProject: true });
    pending.shift()();
    assert.equal(await state(), undefined);
    assert.equal(existsSync(path.dirname(memory)), false);
    id = randomUUID();
    await song();
    await start();
    await wait(() => pending.length === 1);
    const length = events.length;
    await shutdown();
    pending.shift()();
    assert.equal(events.length, length);
    const ledger = path.join(profile, ".run-ledger");
    const records = [];
    for (const file of await fs.readdir(ledger)) {
      if (file.endsWith(".ndjson"))
        records.push(
          ...(await fs.readFile(path.join(ledger, file), "utf8"))
            .trim()
            .split("\n")
            .map((s) => JSON.parse(s).record),
        );
    }
    assert.ok(records.filter((r) => r.stage === "cancel").length >= 4);
    assert.ok(records.some((r) => r.stage === "abort"));
  },
);

test("Desktop IPC: deletion respects a live legacy project owner and can retry after release", async t => {
  const { profile, call } = await projectIpc(t);
  const { storageLease } = await import("../build/runtime/session.mjs");
  const id = randomUUID();
  const root = path.join(profile, "tasks", id);
  const remove = () => call(id, "deleteProject", { projectId: id, confirmDeleteProject: true });
  await fs.mkdir(root, { recursive: true });
  const legacy = await storageLease(path.join(root, "desktop.events.json.lock"), runtime);
  try {
    await assert.rejects(remove(), /task owner lease unavailable/);
    assert.ok(legacy.active());
    assert.deepEqual(await fs.readdir(root), ["desktop.events.json.lock"]);
  } finally { await legacy.close(); }
  await remove();
  await assert.rejects(fs.lstat(root), { code: "ENOENT" });
});

test("Desktop IPC: disk-authoritative threads, isolated deletion and a settled media fork", { timeout: 60000 }, async t => {
  const { profile, call, workspace, record, invoke, trusted } = await projectIpc(t);
  const { monoWaveHeader } = require("../dist/native-audio");
  const id = randomUUID();
  const root = path.join(profile, "tasks", id);
  const manifestFile = path.join(root, "threads", "manifest.json");
  const read = async file => JSON.parse(await fs.readFile(file, "utf8"));
  const save = (file, data) => fs.writeFile(file, JSON.stringify(data));
  const absent = async file => assert.rejects(fs.lstat(file), { code: "ENOENT" });
  const legacyReceipt = path.join(root, "desktop-chat-pending.json");
  const legacyHistory = path.join(root, "desktop-chat.json");
  const turn = randomUUID();
  const outcome = { status: "completed", text: "已保留", writeState: "confirmed",
    writeReceipts: [{ binding: { task_id: id, session_generation: "source-generation" }, status: "confirmed" }] };
  const history = {
    schemaVersion: 2, lastAckedEditSeq: 3, manualEditCursor: { ackedSeq: 3, baselineGeneration: 0 },
    messages: [{ role: "user", content: "已结算请求", turnId: turn }, { role: "assistant", content: [{ type: "text", text: "已保留" }] }],
    lastCommittedTurnId: turn, lastTurnOutcome: outcome, turnOutcomes: { [turn]: outcome },
    turnSnapshots: { [turn]: { revision: 1, session_id: "source-session", tracks: [] } },
    ptcRecovery: { request: "恢复权", writes: ["source-write"] },
    sealedRecovery: { turnId: turn, sealedAt: 1, successorThreadId: "old-thread" },
    reconciledTurnId: turn,
  };
  await fs.mkdir(root, { recursive: true });
  await save(legacyHistory, history);
  await save(path.join(root, "pending-manual-edits.json"), {
    version: 1, headSeq: 3, floorSeq: 3, baselineGeneration: 0, edits: [], watermarks: {},
  });
  await fs.writeFile(legacyReceipt, "{unreadable");
  await assert.rejects(call(id, "forkProject"), /pending_project_work/);
  await absent(manifestFile);
  await fs.rm(legacyReceipt);

  const group = { id: "arrangements", title: "编曲" };
  const discovered = await workspace("listWorkspace");
  assert.equal(discovered.projects[0].project.id, id);
  const firstId = discovered.projects[0].activeThreadId;
  const firstHistory = path.join(root, "threads", firstId, "desktop-chat.json");
  const groupsFile = path.join(profile, "workspace-groups.json");
  await save(groupsFile, { version: 1, groups: [...discovered.groups, group] });
  const manifest = await read(manifestFile);
  manifest.project.groupId = group.id;
  Object.assign(manifest.threads[0].state, {
    queue: [{ text: "队列", key: "queued" }], draft: "草稿",
    sealedRecovery: history.sealedRecovery, inFlightBlueprint: { key: "draft" },
  });
  await save(manifestFile, manifest);
  const diskBefore = await fs.readFile(manifestFile, "utf8");
  const chatBefore = await fs.readFile(firstHistory, "utf8");
  const untrusted = { ...trusted, senderFrame: { url: trusted.senderFrame.url } };
  await assert.rejects(invoke("desktop-workspace", untrusted, "deleteGroup", group.id), /invalid_workspace_request/);
  await assert.rejects(invoke("desktop-project", untrusted, id, "deleteThread", firstId), /无效任务/);
  await assert.rejects(invoke("desktop-project", untrusted, id, "deleteProject",
    { projectId: id, confirmDeleteProject: true }), /无效任务/);
  assert.deepEqual(await workspace("deleteGroup", group.id), discovered.groups);
  assert.equal(await fs.readFile(manifestFile, "utf8"), diskBefore);
  assert.equal(await fs.readFile(firstHistory, "utf8"), chatBefore);
  assert.equal((await workspace("listWorkspace")).projects[0].project.groupId, discovered.groups[0].id);

  const source = await call(id, "summary");
  const sourceAudio = path.join(profile, "source.wav");
  const pcm = Buffer.alloc(4800);
  pcm.writeInt16LE(1000, 0);
  await fs.writeFile(sourceAudio, Buffer.concat([monoWaveHeader(24000, pcm.length / 2), pcm]));
  const imported = await call(id, "dropAudioSample", null, 0, source.revision, [sourceAudio]);
  assert.ok(imported, "dropAudioSample failed to import source.wav");
  const second = await call(id, "createThread", "编曲记录");
  const secondId = second.activeThreadId;
  assert.equal(second.threads.length, 2);
  assert.equal(second.projectSnapshot.tracks.length, 1);
  assert.equal((await call({ projectId: id, threadId: firstId }, "syncState")).lastTurnOutcome.text, "已保留");
  assert.equal((await call(id, "syncState")).threadId, secondId);
  assert.equal((await call(id, "renameThread", secondId, "改名")).threads.find(t => t.threadId === secondId).title, "改名");
  assert.equal((await call(id, "archiveThread", secondId)).activeThreadId, firstId);
  assert.equal((await call(id, "restoreThread", secondId)).threads.find(t => t.threadId === secondId).status, "active");
  await call(id, "switchThread", secondId);

  await record(id, "requestMicGrant");
  const capture = await record(id, "beginCapture", { sampleRate: 24000, channels: 1 });
  await assert.rejects(call(id, "forkProject"), /pending_project_work/);
  await assert.rejects(call(id, "deleteThread", firstId), /pending_project_work/);
  await record(id, "cancelCapture", capture.sessionId);

  const receipt = path.join(root, "threads", firstId, "desktop-chat-pending.json");
  const journal = path.join(root, ".pending-project-group.json");
  for (const file of [receipt, journal]) {
    await fs.writeFile(file, "{unreadable");
    await assert.rejects(call(id, "forkProject"), /pending_project_work/);
    await assert.rejects(call(id, "deleteThread", secondId), /pending_project_work/);
    assert.equal(await fs.readFile(file, "utf8"), "{unreadable");
    await fs.rm(file);
  }
  // Release closes the kernel lease, never the shared writer inode. A
  // failed fork must leave only the source and its lease directory.
  const lock = id + ".threads.lock";
  assert.deepEqual((await fs.readdir(path.dirname(root))).sort(), [id, lock]);
  const locks = ["desktop.events.json.lock", "writer.events.json.lock"];
  assert.deepEqual((await fs.readdir(root + ".threads.lock")).sort(), locks);
  for (const name of locks) assert.ok((await fs.lstat(path.join(root + ".threads.lock", name))).isFile());
  const listed = await workspace("listWorkspace");
  assert.deepEqual(listed.projects.map(m => m.project.id), [id]);
  assert.deepEqual(listed.unavailable, []);

  const { id: forkId } = await call(id, "forkProject");
  const forkRoot = path.join(profile, "tasks", forkId);
  const forkManifest = await read(path.join(forkRoot, "threads", "manifest.json"));
  const forkThread = forkManifest.threads.find(t => t.title === manifest.threads[0].title);
  assert.equal(forkManifest.project.id, forkId);
  assert.equal(forkManifest.defaultThreadId, forkThread.threadId);
  assert.equal(forkManifest.threads.find(t => t.threadId === forkManifest.activeThreadId).title, "改名");
  assert.ok(forkManifest.threads.every(t => ![firstId, secondId].includes(t.threadId) &&
    !t.state.queue.length && !t.state.draft && t.state.lastAckedEditSeq === 0 && !t.state.sealedRecovery &&
    !t.state.inFlightBlueprint));
  const inherited = await read(path.join(forkRoot, "threads", forkThread.threadId, "desktop-chat.json"));
  assert.deepEqual(inherited.messages, history.messages);
  assert.equal(inherited.lastTurnOutcome.text, outcome.text);
  assert.equal(inherited.turnOutcomes[turn].writeState, "confirmed");
  assert.deepEqual(inherited.turnSnapshots[turn], { revision: 1, tracks: [] });
  assert.equal(inherited.lastAckedEditSeq, 0);
  for (const field of ["manualEditCursor", "ptcRecovery", "sealedRecovery", "reconciledTurnId"])
    assert.equal(inherited[field], undefined);
  assert.equal(inherited.lastTurnOutcome.writeReceipts, undefined);
  assert.deepEqual(await read(path.join(forkRoot, "pending-manual-edits.json")), {
    version: 1, headSeq: 0, floorSeq: 0, baselineGeneration: 0, edits: [], watermarks: {},
  });
  for (const name of ["desktop-chat.json", "desktop-chat-pending.json", ".pending-project-group.json", ".vocal-capture"])
    await absent(path.join(forkRoot, name));
  assert.equal((await read(firstHistory)).ptcRecovery.request, "恢复权");
  const copied = await read(path.join(forkRoot, "projects", "forked", "project.mproj.json"));
  const region = copied.tracks[0].audio_regions[0];
  assert.equal(path.dirname(region.source_path), path.join(forkRoot, "projects", "forked"));
  assert.ok((await fs.stat(region.source_path)).size > 44);
  assert.equal((await read(path.join(forkRoot, "workbench_state.json"))).active_project_ref, "projects/forked");
  assert.equal((await read(path.join(forkRoot, "music_invariants.json"))).session_id, undefined);
  assert.equal((await call(forkId, "summary")).tracks.length, 1);
  await assert.rejects(record(forkId, "beginCapture", { sampleRate: 24000, channels: 1 }), /mic_grant_required/);

  await assert.rejects(call(id, "deleteThread"), /invalid_thread_request/);
  await assert.rejects(call(id, "deleteProject", { projectId: forkId, confirmDeleteProject: true }), /project_confirmation_required/);
  await call(id, "deleteThread", firstId); // the source lease was released, so disk-only retirement can acquire it
  await absent(path.dirname(firstHistory));
  assert.ok(existsSync(path.join(root, "desktop-project-ref")));
  const replacement = await call(id, "deleteThread", secondId);
  assert.equal(replacement.threads.length, 1);
  assert.equal(replacement.defaultThreadId, replacement.activeThreadId);
  assert.deepEqual(replacement.threads[0].state, { draft: "", messages: [], queue: [], lastAckedEditSeq: 0 });
  const archivedLast = await call(id, "archiveThread", replacement.activeThreadId);
  assert.notEqual(archivedLast.activeThreadId, replacement.activeThreadId);
  assert.deepEqual(archivedLast.threads.find(t => t.threadId === archivedLast.activeThreadId).state.messages, []);
  assert.equal((await call(id, "summary")).tracks.length, 1);
  await call(id, "deleteProject", { projectId: id, confirmDeleteProject: true });
  await absent(root);
  assert.deepEqual((await fs.readdir(root + ".threads.lock")).sort(), locks);
  assert.deepEqual((await workspace("listWorkspace")).projects.map(m => m.project.id), [forkId]);
});
