const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, readFile, rm, stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const { tmpdir } = require("node:os");
const resources = path.resolve(__dirname, "../build/runtime");
async function fixture(t, onToolEvent, onSyncChange) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await mkdtemp(path.join(tmpdir(), "桌面 编曲 "));
  let s = await openTask(
    root,
    resources,
    process.execPath,
    undefined,
    undefined,
    onToolEvent,
    onSyncChange,
  );
  t.after(async () => {
    try {
      await s.close();
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
  return {
    root,
    get s() {
      return s;
    },
    async reopen() {
      await s.close();
      s = await openTask(
        root,
        resources,
        process.execPath,
        undefined,
        undefined,
        onToolEvent,
        onSyncChange,
      );
    },
  };
}
test("real project edits survive task restart and replay the selected notes only", async (t) => {
  const f = await fixture(t),
    s = f.s;
  let before = await s.summary();
  await s.preview("gm.piano");
  await s.preview("gm.electric_piano");
  assert.deepEqual(await s.summary(), before);
  const { tracks, revision } = await s.add("和弦", "gm.piano"),
    id = tracks[0].track_id;
  const tx = async (action, steps, rev) => await s.edit(id, action, steps, rev);
  const first = await tx(
      "apply",
      [{ op: "clip_create", start: 32, length: 16 }],
      revision,
    ),
    clip = first.steps[0].clip_id;
  const change = (notes, cc) => ({
    op: "clip_notes",
    clip_id: clip,
    notes,
    cc,
  });
  let r = await tx(
    "apply",
    [
      change(
        [62, 65, 69, 62].map((pitch, i) => ({
          pitch,
          start: 0,
          length: 1,
          velocity: [68, 76, 82, 127][i],
        })),
        [{ beat: 1, value: 60, controller: 11, channel: 0 }],
      ),
    ],
    first.revision,
  );
  const original = (await s.clips(id)).clips[0];
  r = await tx(
    "apply",
    [
      change(
        original.notes
          .filter((n) => n.velocity !== 127)
          .map((n) => ({ ...n, action: "update", velocity: n.velocity + 6 })),
      ),
    ],
    r.revision,
  );
  let modified = (await s.clips(id)).clips[0];
  assert.deepEqual(
    modified.notes.map((n) => n.velocity),
    original.notes.map((n) => (n.velocity === 127 ? 127 : n.velocity + 6)),
  );
  assert.deepEqual(modified.cc, original.cc);
  r = await tx("undo", [], r.revision);
  assert.deepEqual((await s.clips(id)).clips[0], original);
  r = await tx("redo", [], r.revision);
  await assert.rejects(
    tx("apply", [{ op: "track_rename", name: "错误" }], r.revision - 1),
    /stale_expected_revision/,
  );
  await f.reopen();
  assert.deepEqual((await f.s.clips(id)).clips[0], modified);
});
test("source audio stays unchanged after import, trim, undo and repeated range playback", async (t) => {
  const f = await fixture(t),
    s = f.s;
  const data = await s.preview("gm.piano"),
    src = path.join(f.root, "原始 素材.wav");
  await writeFile(src, data);
  const { tracks, revision } = await s.addAudio("音频"),
    id = tracks[0].track_id;
  const region = await s.importAudio(id, src, 12000, revision);
  const original = (await s.regions(id)).regions[0];
  const changed = await s.edit(
    id,
    "apply",
    [
      {
        op: "audio_place",
        region_id: region.region_id,
        position_samples: 48000,
        offset_samples: 2000,
        length_samples: 8000,
      },
    ],
    region.revision,
  );
  const regionAfter = (await s.regions(id, true)).regions[0];
  assert.equal(regionAfter.position_samples, 48000);
  assert.equal(regionAfter.offset_samples, 2000);
  assert.equal(regionAfter.length_samples, 8000);
  assert.ok(
    regionAfter.peaks.length <= 256 && regionAfter.peaks.some((n) => n > 0),
  );
  await s.edit(id, "undo", [], changed.revision);
  assert.deepEqual((await s.regions(id)).regions[0], original);
  const splitAt =
    original.position_samples + Math.floor(original.length_samples / 2);
  const split = await s.edit(
    id,
    "apply",
    [
      {
        op: "audio_split",
        region_id: original.region_id,
        position_samples: splitAt,
      },
    ],
    (await s.summary()).revision,
  );
  const [left, right] = (await s.regions(id)).regions;
  assert.equal(
    left.length_samples + right.length_samples,
    original.length_samples,
  );
  assert.equal(
    left.position_samples + left.length_samples,
    right.position_samples,
  );
  assert.equal(
    right.offset_samples,
    original.offset_samples + left.length_samples,
  );
  const copy = await s.edit(
    id,
    "apply",
    [
      {
        op: "audio_copy",
        region_id: right.region_id,
        position_samples: right.position_samples + right.length_samples,
      },
    ],
    split.revision,
  );
  assert.equal(
    new Set((await s.regions(id)).regions.map((r) => r.region_id)).size,
    3,
  );
  const undoCopy = await s.edit(id, "undo", [], copy.revision);
  await s.edit(id, "undo", [], undoCopy.revision);
  assert.deepEqual((await s.regions(id)).regions, [original]);
  const deleted = await s.edit(
    id,
    "apply",
    [{ op: "audio_delete", region_id: original.region_id }],
    (await s.summary()).revision,
  );
  assert.deepEqual((await s.regions(id)).regions, []);
  await s.edit(id, "undo", [], deleted.revision);
  assert.deepEqual((await s.regions(id)).regions[0], original);
  assert.deepEqual(await readFile(src), Buffer.from(data));
  const exported = await s.exportFiles("stems", f.root, 0, 2);
  assert.equal(exported.count, 1);
  const a = await s.render(0, 2);
  assert.equal(a, await s.render(0, 2));
  assert.equal(a, await s.render(0, 2));
  await s.mix(id, "mute", true, (await s.summary()).revision);
  assert.notDeepEqual(Buffer.from(await s.render(0, 2)), Buffer.from(a));
});

test("isolated Pi uses a local streaming endpoint and routes music tool calls to the task", async (t) => {
  const { createServer } = require("node:http");
  let turns = 0;
  const toolEvents = [],
    syncEvents = [],
    pendingDuringTurn = [];
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    requests.push(body);
    turns++;
    pendingDuringTurn.push((await f.s.getSyncState()).pendingManualEdits);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const chunk = (delta, finish_reason = null) =>
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl-local",
            object: "chat.completion.chunk",
            created: 1,
            model: "test",
            choices: [{ index: 0, delta, finish_reason }],
          }) +
          "\n\n",
      );
    if (turns === 1) {
      chunk({ role: "assistant", reasoning_content: "先建立钢琴轨。" });
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "edit-test",
            type: "function",
            function: {
              name: "music_arrange",
              arguments: JSON.stringify({
                action: "create_track",
                kind: "midi",
                name: "Pi 钢琴",
              }),
            },
          },
        ],
      });
      chunk({}, "tool_calls");
    } else if (turns === 3 || turns === 5) {
      if (turns === 5) {
        const before = await f.s.summary();
        await f.s.gain("trk-1", -9, before.revision);
      }
      chunk({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: "mix-test-" + turns,
            type: "function",
            function: {
              name: "music_mix",
              arguments: JSON.stringify({
                action: "update",
                track_id: "trk-1",
                volume_db: -4,
              }),
            },
          },
        ],
      });
      chunk({}, "tool_calls");
    } else {
      chunk({ role: "assistant", content: "已处理。" });
      chunk({}, "stop");
    }
    res.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const f = await fixture(
    t,
    (e) => toolEvents.push(e),
    (s) => syncEvents.push(s),
  );
  const cfg = {
    modelId: "test",
    baseUrl: "http://127.0.0.1:" + server.address().port + "/v1",
  };
  let deltas = "",
    thinking = "";
  const firstTurn = f.s.chat(
    "添加钢琴",
    cfg,
    (d) => {
      deltas += d;
    },
    (d) => {
      thinking += d;
    },
  );
  await assert.rejects(
    f.s.chat("重复轮次", cfg, () => {}),
    /已有对话/,
  );
  const answer = await firstTurn;
  assert.deepEqual(
    toolEvents.map(({ callId, name, phase }) => [callId, name, phase]),
    [
      ["edit-test", "music_arrange", "start"],
      ["edit-test", "music_arrange", "done"],
    ],
  );
  assert.ok(
    syncEvents.some((e) => e.revision > 0 && !e.pendingManualEdits.length),
  );
  assert.equal(answer, "已处理。");
  assert.equal(deltas, answer);
  assert.equal(thinking, "先建立钢琴轨。");
  assert.equal(toolEvents[0].label, "创建音轨");
  assert.match(toolEvents[0].summary, /Pi 钢琴/);
  assert.equal(toolEvents[0].startedAt, toolEvents[1].startedAt);
  assert.ok(toolEvents[1].durationMs >= 0);
  assert.equal(turns, 2);
  assert.equal(requests[0].tools.length, 10);
  assert.ok(
    requests[0].tools.every((t) => t.function.name.startsWith("music_")),
  );
  assert.equal((await f.s.summary()).tracks[0].name, "Pi 钢琴");
  await f.reopen();
  const manual = await f.s.add("手动贝斯", "gm.piano");
  await f.s.appendNote(manual.addedTrack, 48, 0, 1, 90, manual.revision);
  const latest = await f.s.summary();
  const pending = (await f.s.getSyncState()).pendingManualEdits;
  assert.equal(pending.length, 2);
  assert.ok(
    pending.every(
      (e) => e.trackId === manual.addedTrack && e.summary && e.timestamp,
    ),
  );
  assert.ok(pending[0].seq < pending[1].seq);
  await f.s.chat("将第一轨调到 -4 dB", cfg, () => {});
  assert.equal((await f.s.summary()).tracks[0].mix.volume_db, -4);
  const snapshots = requests[2].messages.flatMap((m) => {
    const text =
      typeof m.content === "string"
        ? m.content
        : Array.isArray(m.content)
          ? m.content.map((x) => x.text).join("")
          : "";
    return text.startsWith("当前工程状态（来自编辑器）\n")
      ? [JSON.parse(text.split("\n")[1])]
      : [];
  });
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].revision, latest.revision);
  assert.deepEqual(snapshots[0].manualEdits, pending);
  for (const field of ["bpm", "numerator", "denominator"])
    assert.equal(snapshots[0].timeline[field], latest.timeline[field]);
  assert.deepEqual(pendingDuringTurn[2], pending);
  assert.deepEqual(pendingDuringTurn[3], pending);
  assert.deepEqual((await f.s.getSyncState()).pendingManualEdits, []);
  const stored = await readFile(path.join(f.root, "desktop-chat.json"), "utf8");
  assert.ok(!stored.includes("当前工程状态（来自编辑器）"));
  assert.ok(
    snapshots[0].tracks.some(
      (t) => t.name === "手动贝斯" && t.note_count === 1,
    ),
  );
  assert.ok(
    requests[2].messages.some(
      (m) =>
        m.role === "user" && JSON.stringify(m.content).includes("添加钢琴"),
    ),
  );
  await f.s.chat("测试并发编辑", cfg, () => {});
  assert.equal((await f.s.summary()).tracks[0].mix.volume_db, -9);
  assert.equal((await f.s.getSyncState()).pendingManualEdits.length, 1);
  assert.ok(
    toolEvents.some((e) => e.callId === "mix-test-5" && e.phase === "error"),
  );
  assert.ok(
    JSON.stringify(requests[5].messages).includes("stale_expected_revision"),
  );

  const systemPrompt = (request) =>
    request.messages.find((message) => message.role === "system").content;
  const [musicRules, defaultStyle] = systemPrompt(requests[0]).split(
    "\n\n回复风格\n",
  );
  assert.match(defaultStyle, /专业音乐制作人/);
  assert.match(musicRules, /遵守锁定范围/);
  assert.match(musicRules, /版本冲突后重新读取 summary/);
  assert.match(musicRules, /确认绑定成功后才能写入音符/);

  for (const [style, instruction] of [
    ["detailed", /展开完整的乐理与编曲解析/],
    ["creative", /配器灵感、段落转折与创意变奏/],
    ["concise", /仅列出实际完成的工程改动与核心参数/],
    ["constructor", /专业音乐制作人/],
  ]) {
    await f.s.chat("检查回复风格", cfg, () => {}, undefined, style);
    const prompt = systemPrompt(requests.at(-1));
    const [rules, selectedStyle] = prompt.split("\n\n回复风格\n");
    assert.equal(rules, musicRules);
    assert.match(selectedStyle, instruction);
    if (style === "constructor")
      assert.equal(prompt, systemPrompt(requests[0]));
  }
});

test("provider and history write failures preserve pending edits for the next turn", async (t) => {
  const { createServer } = require("node:http");
  const key = "mock-private-test-key";
  let failRequest = true;
  const paths = [];
  const server = createServer((req, res) => {
    paths.push(new URL(req.url, "http://localhost").pathname);
    if (failRequest) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          error: {
            message: "invalid credential; Authorization: Bearer " + key,
          },
        }),
      );
    } else {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { s, root } = await fixture(t);
  const cfg = {
    modelId: "test",
    baseUrl: "http://127.0.0.1:" + server.address().port,
    apiKey: key,
  };
  await s.addAudio("录音");
  const pending = (await s.getSyncState()).pendingManualEdits;
  for (const [protocol, basePath, route] of [
    ["openai-completions", "/v1", "/v1/chat/completions"],
    ["openai-responses", "/v1", "/v1/responses"],
    ["anthropic-messages", "", "/v1/messages"],
    [
      "google-generative-ai",
      "/v1beta",
      "/v1beta/models/test:streamGenerateContent",
    ],
  ]) {
    const config = { ...cfg, protocol, baseUrl: cfg.baseUrl + basePath };
    await assert.rejects(
      s.chat("失败", config, () => {}),
      (error) => {
        assert.match(error.message, /401|invalid credential/i);
        assert.ok(!error.message.includes(key));
        return true;
      },
    );
    assert.equal(paths.at(-1), route);
    assert.deepEqual((await s.getSyncState()).pendingManualEdits, pending);
  }
  failRequest = false;
  const history = path.join(root, "desktop-chat.json");
  // Create the obstruction after the service reads its history and before rename.
  await assert.rejects(
    s.chat("写入失败", cfg, () =>
      require("node:fs").mkdirSync(history, { recursive: true }),
    ),
    /EISDIR|EPERM|ENOTEMPTY/,
  );
  assert.deepEqual((await s.getSyncState()).pendingManualEdits, pending);
  await rm(history, { recursive: true });
  await s.chat("重试", cfg, () => {});
  assert.deepEqual((await s.getSyncState()).pendingManualEdits, []);
});

test("a failed instrument binding can retry on the same persisted track", async (t) => {
  const f = await fixture(t);
  const s = await f.s.add("重试音色", "gm.missing");
  assert.ok(s.bindError);
  assert.equal(s.tracks.length, 1);
  const fixed = await f.s.bind(s.addedTrack, "gm.piano", s.revision);
  assert.equal(fixed.tracks.length, 1);
  assert.equal(fixed.tracks[0].track_id, s.addedTrack);
  assert.equal(fixed.tracks[0].sound_binding.preset_id, "gm.piano");
});

test("default GM binding recovers range rendering for unbound MIDI tracks", async (t) => {
  const { s } = await fixture(t);
  const bass = await s.add("原声贝斯", "gm.unknown");
  const populated = await s.appendNote(
    bass.addedTrack,
    48,
    0,
    1,
    90,
    bass.revision,
  );
  assert.ok(populated.revision > bass.revision);
  await s.add("鼓组", "gm.unknown");
  await assert.rejects(s.renderPreview(0, 1), /instrument_missing/);
  const restored = await s.bindDefaults();
  assert.deepEqual(
    restored.tracks.map((track) => track.sound_binding?.preset_id),
    ["gm.acoustic_bass", "gm.drums_standard"],
  );
  assert.equal((await s.bindDefaults()).revision, restored.revision);
  const preview = await s.renderPreview(0, 1);
  assert.equal(preview.revision, restored.revision);
  assert.equal(Buffer.from(preview.bytes.subarray(0, 4)).toString(), "RIFF");
});

test("default GM binding matches specific Chinese and English instruments in the real catalog", async (t) => {
  const { s } = await fixture(t);
  const instruments = [
    ["Electronic Drums", "drums_electronic"], ["架子鼓", "drums_standard"],
    ["原声贝斯", "acoustic_bass"], ["Electric Bass", "electric_bass_finger"],
    ["拨片电贝司", "electric_bass_pick"], ["synth-bass", "synth_bass"],
    ["电钢琴", "electric_piano"], ["Bright Acoustic Piano", "bright_piano"],
    ["管风琴", "drawbar_organ"], ["Harpsichord", "harpsichord"],
    ["Nylon Acoustic Guitar", "nylon_guitar"], ["钢弦吉他", "steel_guitar"],
    ["Clean Electric Guitar", "clean_electric_guitar"], ["失真电吉他", "overdriven_guitar"],
    ["Violin I", "violin"], ["大提琴", "cello"], ["Pizzicato Strings", "pizzicato_strings"],
    ["慢弦乐", "slow_strings"], ["弦乐合奏", "string_ensemble"],
    ["Trumpet", "trumpet"], ["铜管组", "brass_section"], ["萨克斯", "alto_sax"],
    ["Flute", "flute"], ["合成器主音", "synth_lead"], ["Warm Pad", "warm_pad"],
    ["Bassoon", "piano"],
  ];
  const expected = new Map();
  for (const [name, preset] of instruments) {
    const added = await s.add(name, "gm.unknown");
    expected.set(added.addedTrack, `gm.${preset}`);
  }
  const custom = await s.add("电钢琴（已绑定）", "gm.flute");
  expected.set(custom.addedTrack, "gm.flute");
  await s.addAudio("Electronic Drums 音频");

  const state = await s.bindDefaults();
  const catalog = new Set((await s.presets()).map((preset) => preset.id));
  for (const track of state.tracks) {
    const preset = track.sound_binding?.preset_id;
    assert.equal(preset, expected.get(track.track_id), track.name);
    if (track.kind === "midi") assert.ok(catalog.has(preset), preset);
  }
  assert.equal(state.tracks.length, instruments.length + 2);
  assert.equal((await s.bindDefaults()).revision, state.revision);
});

test("track and clip copies allocate IDs and moving between MIDI tracks preserves source IDs", async (t) => {
  const { s } = await fixture(t);
  const first = await s.add("源", "gm.piano"),
    src = first.addedTrack;
  assert.ok((await s.presets()).some((p) => p.id === "gm.electric_piano"));
  const edit = async (id, step) =>
    s.edit(id, "apply", [step], (await s.summary()).revision);
  const orig = (await edit(src, { op: "clip_create", start: 4, length: 2 }))
    .steps[0].clip_id;
  await edit(src, {
    op: "clip_notes",
    clip_id: orig,
    notes: [{ pitch: 60, start: 0, length: 1, velocity: 80 }],
  });
  const dup = (await edit(src, { op: "clip_copy", clip_id: orig, start: 8 }))
    .steps[0].clip_id;
  const dest = (await edit(src, { op: "track_copy" })).steps[0].new_track_id;
  const source = (await s.clips(src)).clips,
    target = (await s.clips(dest)).clips;
  assert.equal(new Set([...source, ...target].map((c) => c.clip_id)).size, 4);
  assert.equal(
    new Set([...source, ...target].map((c) => c.notes[0].note_id)).size,
    4,
  );
  await edit(src, {
    op: "clip_transfer",
    clip_id: dup,
    destination_track_id: dest,
    start: 10,
  });
  assert.equal(
    (await s.clips(dest)).clips.find((c) => c.clip_id === dup).notes[0].note_id,
    source[1].notes[0].note_id,
  );
  const audio = (await s.addAudio("录音")).tracks.find(
    (t) => t.kind === "audio",
  ).track_id;
  await assert.rejects(
    edit(dest, {
      op: "clip_transfer",
      clip_id: dup,
      destination_track_id: audio,
    }),
    /invalid_clip_destination/,
  );
  await edit(audio, { op: "track_delete" });
  await edit(dest, { op: "track_reorder", index: 0 });
  assert.equal((await s.summary()).tracks[0].track_id, dest);
  await edit(src, { op: "track_delete" });
  assert.equal((await s.summary()).tracks.length, 1);
  await s.edit(src, "undo", [], (await s.summary()).revision);
  assert.deepEqual(
    (await s.summary()).tracks.map((t) => t.track_id),
    [dest, src],
  );
});

test("a selected WAV becomes a task-scoped reference that can be read and calibrated", async (t) => {
  const f = await fixture(t),
    file = path.join(f.root, "参考.wav");
  await writeFile(file, await f.s.preview("gm.piano"));
  const ref = await f.s.reference(file);
  assert.match(ref, /^ref:\/\/workspace_refs\//);
  const report = await f.s.command("/read " + ref);
  assert.doesNotMatch(report, /失败|无效|不可用|outside|failed/u);
  const entries = await f.s.command("/read list");
  assert.match(entries, /未校准/);
  assert.match(await f.s.command("/read fix last bpm=120"), /已校准/);
  await f.reopen();
  assert.match(await f.s.command("/read list"), /已校准/);
});

test("cancelled range rendering keeps the previously cached preview usable", async (t) => {
  const { s } = await fixture(t);
  const added = await s.add("钢琴", "gm.piano");
  await s.appendNote(added.addedTrack, 60, 0, 1, 80, added.revision);
  const original = await s.render(0, 1);
  const next = s.render(0, 32);
  s.cancelPreview();
  await assert.rejects(next, /render_cancelled/);
  assert.equal(await s.render(0, 1), original);
});

test("transport maps the start of a later bar and seeks through tempo changes", async () => {
  const { barAt, barBeat, beatSeconds, secondsBeat } =
    await import("../src/transport.ts");
  const t = {
    bpm: 120,
    numerator: 3,
    denominator: 4,
    tempo_map: [
      { beat: 0, bpm: 120 },
      { beat: 3, bpm: 60 },
    ],
    meter_map: [
      { beat: 0, numerator: 3, denominator: 4 },
      { beat: 3, numerator: 4, denominator: 4 },
    ],
  };
  assert.equal(barBeat(t, 2), 7);
  assert.equal(beatSeconds(t, 7), 5.5);
  assert.equal(secondsBeat(t, 4.5), 6);
  t.meter_map[1].beat = 1; // A mid-bar meter change starts the next bar.
  assert.equal(barAt(t, 1), 1);
  assert.equal(barBeat(t, 1), 1);
  assert.equal(barBeat(t, 0.5), 0.5);
  assert.equal(barBeat(t, 2), 5);
  t.tempo_map[0].curve = "linear";
  assert.ok(Math.abs(beatSeconds(t, 3) - 3 * Math.log(2)) < 1e-9);
  assert.ok(Math.abs(secondsBeat(t, beatSeconds(t, 2.25)) - 2.25) < 1e-9);
});

test("a native checkpoint restores clips, deleted audio tracks and the timeline after reopen", async (t) => {
  const f = await fixture(t);
  const s = f.s;
  const source = path.join(f.root, "片段.wav");
  await writeFile(source, await s.preview("gm.piano"));
  const midi = await s.add("编曲", "gm.piano");
  const track = midi.tracks[0].track_id;
  await s.edit(
    track,
    "apply",
    [{ op: "clip_create", start: 4, length: 2 }],
    midi.revision,
  );
  const initial = await s.summary();
  const audio = await s.importSample(null, source, 5.25, initial.revision);
  const region = (await s.regions(audio.track_id)).regions[0];
  assert.equal(region.start_beat, 5.25);
  assert.equal(region.position_samples, 126000);
  const saved = await s.checkpoints("save", "完整编曲");
  const afterSave = await s.summary();
  const adjusted = await s.setTimeline(90, 3, 8, afterSave.revision);
  assert.equal(adjusted.timeline.bpm, 90);
  assert.equal(adjusted.timeline.numerator, 3);
  assert.equal(adjusted.timeline.denominator, 8);
  await assert.rejects(
    s.setTimeline(96, 4, 4, afterSave.revision),
    /stale_expected_revision/,
  );
  const afterDeletion = await s.edit(
    audio.track_id,
    "apply",
    [{ op: "track_delete" }],
    adjusted.revision,
  );
  const clip = (await s.clips(track)).clips[0];
  await s.edit(
    track,
    "apply",
    [{ op: "clip_delete", clip_id: clip.clip_id }],
    afterDeletion.revision,
  );
  await f.reopen();
  const reopened = f.s;
  assert.ok(
    (await reopened.checkpoints("list")).checkpoints.some(
      (c) => c.checkpoint_id === saved.checkpoint_id,
    ),
  );
  await reopened.checkpoints("restore", saved.checkpoint_id);
  assert.deepEqual((await reopened.clips(track)).clips, [clip]);
  assert.deepEqual((await reopened.regions(audio.track_id)).regions, [region]);
  assert.deepEqual((await reopened.summary()).timeline, initial.timeline);
});

test("a failed sample import leaves the arrangement and track list intact", async (t) => {
  const { root, s } = await fixture(t);
  const source = path.join(root, "invalid.wav");
  await writeFile(source, "invalid audio");
  const before = await s.summary();
  await assert.rejects(s.importSample(null, source, 3, before.revision));
  assert.deepEqual(await s.summary(), before);
});

test("stem preview isolates an unbound track and ignores the target track's mute and solo switches", async (t) => {
  const { s } = await fixture(t);
  const bound = await s.add("可试听", "gm.piano");
  const track = bound.addedTrack;
  await s.appendNote(track, 60, 0, 1, 90, bound.revision);
  const unbound = await s.add("缺音色", "gm.unknown");
  const populated = await s.appendNote(
    unbound.addedTrack,
    48,
    0,
    1,
    90,
    unbound.revision,
  );
  await assert.rejects(s.renderPreview(0, 4), /instrument_missing/);
  const muted = await s.mix(
    unbound.addedTrack,
    "mute",
    true,
    populated.revision,
  );
  const master = await s.renderPreview(0, 4);
  const stem = await s.renderPreview(0, 4, track);
  assert.notEqual(stem.bytes, master.bytes);
  assert.equal(Buffer.from(stem.bytes.subarray(0, 4)).toString(), "RIFF");
  assert.ok(stem.bytes.subarray(44).some((byte) => byte !== 0));
  assert.equal((await s.renderPreview(0, 4)).bytes, master.bytes);
  assert.equal((await s.renderPreview(0, 4, track)).bytes, stem.bytes);
  assert.deepEqual(await s.summary(), muted);
  const targetMuted = await s.mix(track, "mute", true, muted.revision);
  const soloed = await s.mix(
    unbound.addedTrack,
    "solo",
    true,
    targetMuted.revision,
  );
  assert.deepEqual((await s.renderPreview(0, 4, track)).bytes, stem.bytes);
  assert.deepEqual(await s.summary(), soloed);
});

test("pan is clamped and persistent; context reset preserves the project", async (t) => {
  const f = await fixture(t);
  const added = await f.s.add("声像", "gm.piano");
  const mixed = await f.s.pan(added.addedTrack, -1.5, added.revision);
  assert.equal(mixed.tracks[0].mix.pan, -1);
  const history = path.join(f.root, "desktop-chat.json");
  await writeFile(
    history,
    JSON.stringify([{ role: "user", content: "旧上下文" }]),
  );
  await f.s.resetChat();
  await assert.rejects(stat(history), { code: "ENOENT" });
  await f.s.resetChat();
  assert.deepEqual(await f.s.summary(), mixed);
  await f.reopen();
  assert.equal((await f.s.summary()).tracks[0].mix.pan, -1);
  assert.deepEqual((await f.s.summary()).tracks, mixed.tracks);
});
