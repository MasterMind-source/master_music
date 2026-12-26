const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } = require("node:fs/promises");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { referenceChords } = require("./fixtures/reference-audio.cjs");
const { wireText } = require("./fixtures/model-response.cjs");
const resources = path.resolve(__dirname, "../build/runtime");
async function fixture(t, onToolEvent, onSyncChange) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("桌面 编曲 ");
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
      await rm(root, { force: true, recursive: true, maxRetries: 5 });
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
test("bass candidate previews the same range without writing and applies one scoped, undoable patch", async (t) => {
  const { s } = await fixture(t);
  const { addedTrack: bass } = await s.add("指拨贝斯", "gm.electric_bass_finger");
  const { addedTrack: lead } = await s.add("主旋律", "gm.piano");
  const note = (pitch, start, length = 1) => ({ pitch, start, length, velocity: 80, channel: 0 });
  const clip = (start, length, notes, cc = []) => [
    { op: "clip_create", start, length },
    { op: "clip_notes", clip_id: "@created", notes, cc },
  ];
  await s.edit(bass, "apply", [
    ...clip(16, 16, [note(43, 0)]),
    ...clip(46, 22, [note(39, 1.5), note(42, 4), note(43, 17.5), note(45, 18)], [
      { beat: 1, controller: 64, channel: 0, value: 127 },
      { beat: 18, controller: 64, channel: 0, value: 0 },
    ]),
  ], (await s.summary()).revision);
  await s.edit(lead, "apply", clip(48, 16, [note(67, 2)]), (await s.summary()).revision);
  await s.lockScope({ target: lead, start_bar: 0, end_bar: 16 });
  const before = await s.summary();
  const [bassBefore, leadBefore] = await Promise.all([s.clips(bass), s.clips(lead)]);
  const createCandidate = async (rev = before.revision) => s.previewBass(bass, 12, 16, ["Am", "F", "C", "G"], rev);
  await assert.rejects(s.previewBass(bass, 12, 16, [], before.revision), /bass_preview_requires_chords/);
  const first = await createCandidate();
  assert.equal(first.report.notes_removed, 1);
  assert.ok(first.report.notes_added > 1);
  assert.equal(first.report.harmony_source, "manual");
  assert.equal(first.original.length, first.candidate.length);
  assert.notDeepEqual(first.original, first.candidate);
  await assert.rejects(s.previewBass(lead, 12, 16, ["Am"], before.revision), /bass_preview_requires_bound_bass/);
  assert.deepEqual(await s.summary(), before);
  assert.deepEqual(await s.clips(bass), bassBefore);
  await s.discardBassPreview(first.report.candidate_id);
  assert.equal(s.getSyncState().revision, before.revision);
  await assert.rejects(s.applyBassPreview(first.report.candidate_id), /bass_preview_expired/);
  const preview = await createCandidate();
  const lock = await s.lockScope({ target: bass, start_bar: 12, end_bar: 16 });
  await assert.rejects(s.applyBassPreview(preview.report.candidate_id), /locked_scope_violation/);
  await s.unlockScope(lock.scope_id);
  const applied = await s.applyBassPreview(preview.report.candidate_id);
  assert.equal(applied.revision, before.revision + 1);
  const after = await s.clips(bass);
  assert.deepEqual(after.clips[0], bassBefore.clips[0]);
  assert.deepEqual(after.clips[1].cc, bassBefore.clips[1].cc);
  const originalIds = new Set(bassBefore.clips[1].notes.map(n => n.note_id));
  const preserved = after.clips[1].notes.filter(n => originalIds.has(n.note_id));
  assert.deepEqual(preserved, bassBefore.clips[1].notes.filter(n => n.pitch !== 42));
  const generated = after.clips[1].notes.filter(n => !originalIds.has(n.note_id));
  assert.equal(generated.length, preview.report.notes_added);
  assert.ok(generated.every(n => n.start >= 2 && n.start + n.length <= 18));
  assert.deepEqual((await s.clips(lead)).clips, leadBefore.clips);
  const heard = await s.render(12, 16);
  assert.deepEqual(heard, preview.candidate);
  const undone = await s.edit(bass, "undo", [], applied.revision);
  assert.deepEqual((await s.clips(bass)).clips, bassBefore.clips);
  const stale = await createCandidate(undone.revision);
  const edit = await s.adjustVelocity(bass, 4, 8, -5, undone.revision);
  await assert.rejects(s.applyBassPreview(stale.report.candidate_id), /stale_expected_revision/);
  assert.equal((await s.summary()).revision, edit.revision);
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
  assert.equal(exported.count, 2);
  assert.equal(exported.manifest, "manifest.json");
  const a = await s.render(0, 2);
  assert.equal(a, await s.render(0, 2));
  assert.equal(a, await s.render(0, 2));
  await s.mix(id, "mute", true, (await s.summary()).revision);
  assert.notDeepEqual(Buffer.from(await s.render(0, 2)), Buffer.from(a));
});

test("DAW handoff exports the named stems and selected MIDI with one shared origin", async (t) => {
  const { root, s } = await fixture(t);
  const { addedTrack: lead } = await s.add("胡琴/主奏", "gm.violin");
  await s.appendNote(lead, 60, 4, 1, 72, (await s.summary()).revision);
  const { addedTrack: bass } = await s.add("胡琴/主奏", "gm.acoustic_bass");
  await s.appendNote(bass, 36, 6, 1, 80, (await s.summary()).revision);
  const before = await s.summary();
  const result = await s.exportFiles("daw", root, 1, 2);
  assert.equal(result.count, 5);
  const directory = path.join(root, result.folder);
  const peaks = JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8"));
  assert.deepEqual(peaks.peak_gate, result.peak_gate);
  assert.ok(peaks.peak_gate.true_peak_dbtp < -0.3);
  const manifest = JSON.parse(await readFile(path.join(directory, "交接清单.json"), "utf8"));
  assert.deepEqual(peaks.files.map(file => file.filename), manifest.stems.map(stem => stem.filename));
  assert.match(manifest.note, /不保证复现非线性 Master/);
  assert.deepEqual(manifest, {
    note: manifest.note, returns: [],
    schema_version: 1, midi: "工程.mid", sample_rate: 48000, origin_samples: 0,
    source_range: { start_bar: 1, end_bar: 2, start_samples: 96000, end_samples: 192000, revision: before.revision },
    stems: [
      { filename: "01 胡琴-主奏.wav", track_id: lead, track_name: "胡琴/主奏", start_samples: 96000, frames: 96000, tail_samples: 0, padding_samples: 0 },
      { filename: "02 胡琴-主奏.wav", track_id: bass, track_name: "胡琴/主奏", start_samples: 96000, frames: 96000, tail_samples: 0, padding_samples: 0 },
    ],
  });
  const midi = await readFile(path.join(directory, manifest.midi));
  assert.equal(midi.toString("ascii", 0, 4), "MThd");
  const full = await s.exportFiles("midi", root, 1, 2);
  assert.equal(full.count, 1);
  assert.notDeepEqual(await readFile(path.join(root, full.folder, manifest.midi)), midi);
  for (const file of manifest.stems) {
    const wav = await readFile(path.join(directory, file.filename));
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(24), manifest.sample_rate);
  }
  assert.deepEqual(await s.summary(), before);
});

test("isolated Pi routes arrangement calls and separates the reply selector from the static system table", async (t) => {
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
  assert.equal(requests[0].tools.length, 12);
  const instructions = JSON.stringify(requests[0].messages[0].content);
  assert.match(instructions, /咨询、假设或索要建议.*只读/);
  assert.match(instructions, /唯一确定轨道就直接执行.*多个可能目标才问/);
  assert.match(requests[0].tools.find(t => t.function.name === "music_arrange").function.description, /exact track_ids/);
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
    return text.startsWith("工程快照（来自编辑器）\n")
      ? [JSON.parse(text.split("\n")[1])]
      : [];
  });
  assert.equal(snapshots.length, 2);
  const snapshot = snapshots.at(-1);
  assert.equal(snapshot.revision, latest.revision);
  assert.deepEqual(snapshot.manualEdits, pending);
  for (const field of ["bpm", "numerator", "denominator"])
    assert.equal(snapshot.timeline[field], latest.timeline[field]);
  assert.deepEqual(pendingDuringTurn[2], pending);
  assert.deepEqual(pendingDuringTurn[3], pending);
  assert.deepEqual((await f.s.getSyncState()).pendingManualEdits, []);
  const stored = await readFile(path.join(f.root, "desktop-chat.json"), "utf8");
  assert.ok(!stored.includes("工程快照（来自编辑器）"));
  assert.ok(
    snapshot.tracks.some(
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
  const conflict = JSON.parse(wireText(requests[5].messages.find(m => m.tool_call_id === "mix-test-5")));
  assert.equal(conflict.error_code, "stale_expected_revision");
  assert.equal(conflict.current_revision, (await f.s.summary()).revision);
  const context = request => request.messages.map(wireText).findLast(text => text.startsWith("工程快照（来自编辑器）"));
  assert.equal(context(requests[5]), context(requests[4]));
  assert.ok(JSON.parse(context(requests[5]).split("\n")[1]).revision < conflict.current_revision);

  const systemPrompt = (request) =>
    request.messages.find((message) => message.role === "system").content;
  const musicRules = systemPrompt(requests[0]);
  const { REPLY_STYLES } = await import("../src/reply-styles.ts");
  for (const { id, instruction } of Object.values(REPLY_STYLES))
    assert.ok(musicRules.includes(id + " · " + instruction));
  assert.match(musicRules, /仅最后一份工程快照及其之后的工具回执是当前工程状态的权威依据/);
  const replyStyle = request => wireText(request.messages.find(m => wireText(m).includes("\n\n本轮指令")))
    .match(/<reply_style>\n(\w+)\n<\/reply_style>/)?.[1];
  const defaultStyle = replyStyle(requests[0]);
  assert.equal(defaultStyle, "producer");
  assert.match(musicRules, /遵守锁定范围/);
  assert.match(musicRules, /版本冲突后重新读取 summary/);
  assert.match(musicRules, /确认绑定成功后才能写入音符/);

  for (const style of ["detailed", "creative", "concise", "constructor"]) {
    await f.s.chat("检查回复风格", cfg, () => {}, undefined, style);
    assert.equal(systemPrompt(requests.at(-1)), musicRules);
    const selectedStyle = replyStyle(requests.at(-1));
    assert.equal(selectedStyle, style === "constructor" ? defaultStyle : style);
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
  const backup = history + ".fixture-backup";
  // Provider failures now persist an outcome. Preserve that file while blocking the next commit.
  await rename(history, backup);
  await mkdir(history);
  try {
    await assert.rejects(s.chat("写入失败", cfg, () => {}), /EISDIR|EPERM|ENOTEMPTY/);
  } finally {
    await rmdir(history);
    await rename(backup, history);
  }
  assert.deepEqual((await s.getSyncState()).pendingManualEdits, pending);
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

test("a fixed reference drives a scoped, cancellable A/B comparison with protected lead and one undo", async t => {
  const f = await fixture(t), s = f.s;
  const { addedTrack: bass } = await s.add("指拨贝斯", "gm.electric_bass_finger");
  const { addedTrack: lead } = await s.add("主旋律", "gm.piano");
  const clip = (track, pitches, cc, revision) => s.edit(track, "apply", [
    { op: "clip_create", start: 0, length: 16 },
    { op: "clip_notes", clip_id: "@created", notes: pitches.map((pitch, i) => ({
      pitch, start: i * 4, length: 1, velocity: 80, channel: 0,
    })), cc },
  ], revision);
  const bassEdit = await clip(bass, [40, 43, 45, 47], [{ beat: 5, controller: 11, channel: 0, value: 92 }], (await s.summary()).revision);
  await clip(lead, [64, 67, 72, 76], [{ beat: 3, controller: 11, channel: 0, value: 95 }], bassEdit.revision);
  const lock = await s.lockScope({ target: lead, start_bar: 0, end_bar: 4, reason: "保留主旋律与表情" });
  const before = await s.summary();
  const [bassBefore, leadBefore] = await Promise.all([s.clips(bass), s.clips(lead)]);
  const file = path.join(f.root, "固定参考.wav");
  await writeFile(file, referenceChords());
  const reading = await s.readReference(file);
  assert.equal(reading.name, "固定参考");
  assert.deepEqual(reading.range, { start: 0, end: 10 });
  const draft = await s.extractReference(reading.reading_key, { bpm: 120, meter: "4/4" });
  assert.equal(draft.calibration_bpm, 120);
  assert.ok(Math.abs(draft.bpm - 120) < 1, String(draft.bpm));
  assert.deepEqual(draft.meter, { numerator: 4, denominator: 4 });
  assert.equal(draft.calibration_revision, 1);
  assert.deepEqual(draft.first_bars.slice(0, 2).map(bar => bar.chord), ["C", "C"]);
  assert.deepEqual(await s.referenceHarmonySources(), []);
  await assert.rejects(s.saveReference("0".repeat(64), true), /参考预览已变更/);
  if (draft.confidence < 0.5) await assert.rejects(s.saveReference(draft.preview_id, false), /low_confidence_reference_requires_review/);
  const pickedAgain = await s.readReference(file);
  await assert.rejects(s.saveReference(draft.preview_id, true), /参考预览已变更/);
  const currentDraft = await s.extractReference(pickedAgain.reading_key, {});
  assert.equal(currentDraft.calibration_revision, draft.calibration_revision);
  const bundle = await s.saveReference(currentDraft.preview_id, true);
  const stateFile = path.join(f.root, "workbench_state.json");
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).reference_bundle_id, bundle);
  assert.equal((await s.referenceHarmonySources()).find(source => source.bundle_id === bundle).name, "固定参考");
  assert.deepEqual(await s.summary(), before);
  const input = { bundle_id: bundle, start_bar: 0, calibration_revision: draft.calibration_revision };
  const preview = (revision) => s.previewBass(bass, 1, 3, [], revision, input);
  const pending = preview(before.revision);
  s.cancelPreview();
  await assert.rejects(pending, /render_cancelled/);
  assert.deepEqual(await s.summary(), before);
  const rendered = await preview(before.revision);
  assert.equal(rendered.report.harmony_source, "reference");
  assert.deepEqual(rendered.report.reference_harmony.chords, ["C", "C"]);
  assert.deepEqual(rendered.original, await s.render(1, 3));
  assert.equal(rendered.original.length, rendered.candidate.length);
  assert.notDeepEqual(rendered.candidate, rendered.original);
  assert.deepEqual(await s.summary(), before);
  const applied = await s.applyBassPreview(rendered.report.candidate_id);
  assert.equal(applied.revision, before.revision + 1);
  assert.deepEqual(await s.render(1, 3), rendered.candidate);
  const [revised] = (await s.clips(bass)).clips;
  assert.deepEqual(revised.notes.filter(n => n.start < 4 || n.start >= 12),
    bassBefore.clips[0].notes.filter(n => n.start < 4 || n.start >= 12));
  assert.deepEqual(revised.cc, bassBefore.clips[0].cc);
  assert.deepEqual((await s.clips(lead)).clips, leadBefore.clips);
  const undone = await s.edit(bass, "undo", [], applied.revision);
  assert.deepEqual((await s.clips(bass)).clips, bassBefore.clips);
  assert.deepEqual(await s.render(1, 3), rendered.original);
  assert.equal((await s.summary()).edit_history.redo, bass);
  const stale = await preview(undone.revision);
  const manual = await s.adjustVelocity(bass, 0, 1, -5, undone.revision);
  await assert.rejects(s.applyBassPreview(stale.report.candidate_id), /stale_expected_revision/);
  assert.equal((await s.summary()).revision, manual.revision);
  assert.deepEqual((await s.clips(lead)).clips, leadBefore.clips);
  await f.reopen();
  const restored = await f.s.currentReference();
  assert.equal(restored.saved, true);
  assert.equal(restored.bundle.bundle_id, bundle);
  assert.equal(restored.bundle.validity, "valid");
  assert.deepEqual(restored.bundle.first_bars, currentDraft.first_bars);
  assert.deepEqual(restored.bundle.fact_profile, currentDraft.fact_profile);
  assert.deepEqual(restored.calibration, currentDraft.calibration);
  assert.equal((await f.s.referenceHarmonySources())[0].bundle_id, bundle);
  assert.equal(f.s.getSyncState().invariants.lockedScopes[0].scope_id, lock.scope_id);
});

test("a committed reference is recoverable after a pointer write failure or mismatch and reading cache eviction", async t => {
  const f = await fixture(t);
  const { AudioReadingStore } = await import("../../music_agent_core/packages/runtime-core/src/audio-reading-store.ts");
  const file = path.join(f.root, "来源.wav");
  const state = path.join(f.root, "workbench_state.json");
  const bytes = referenceChords();
  await writeFile(file, bytes);
  const original = await f.s.readReference(file);
  const reading = await f.s.readReferenceRange(original.reference_id, { start: 0.5, end: 8 });
  const draft = await f.s.extractReference(reading.reading_key, { bpm: 120, meter: "4/4" }, "solo_monophonic");
  const workbench = JSON.parse(await readFile(state, "utf8"));
  await rm(state);
  await mkdir(state);
  await assert.rejects(f.s.saveReference(draft.preview_id, true), /参考资产已保存，工作台绑定失败/);
  const [listed] = await f.s.listReferenceBundles();
  assert.ok(listed.bundle_id.includes("."));
  assert.equal(listed.name, "来源");
  assert.deepEqual(listed.analyzed_range_seconds, reading.range);
  assert.equal(listed.validity, "valid");
  await f.reopen();
  assert.equal(await f.s.currentReference(), null);
  const duringFailure = await f.s.selectReferenceBundle(listed.bundle_id);
  assert.equal(duringFailure.saved, true);
  assert.equal(duringFailure.binding_pending, true);
  await rmdir(state);
  await writeFile(state, JSON.stringify({ ...workbench, reference_bundle_id: "missing.bundle" }));
  await rename(file, path.join(f.root, "移走.wav"));

  const readings = new AudioReadingStore(f.root, path.basename(f.root));
  for (let index = 1; index <= 24; index++) {
    const sha256 = index.toString(16).padStart(64, "0");
    const report = { report_kind: "audio_reading", audio_id: sha256.slice(0, 16), sha256,
      reading_key: sha256 + ":other", source_ref: "fixture" };
    await readings.saveReport(report, report);
  }
  assert.equal((await readings.list()).length, 24);
  assert.equal(await readings.find(reading.reading_key), undefined);

  await f.reopen();
  assert.equal(await f.s.currentReference(), null);
  assert.deepEqual(await f.s.listReferenceBundles(), [listed]);
  const selected = await f.s.selectReferenceBundle(listed.bundle_id);
  assert.equal(selected.binding_pending, undefined);
  assert.equal(selected.reference_id, original.reference_id);
  assert.equal(JSON.parse(await readFile(state, "utf8")).reference_bundle_id, listed.bundle_id);
  await f.reopen();
  const restored = await f.s.currentReference();
  assert.equal(restored.saved, true);
  assert.equal(restored.segment, true);
  assert.deepEqual(restored.range, reading.range);
  const { audio } = await f.s.referenceAudio(restored.reference_id);
  try {
    assert.deepEqual(Buffer.from(await new Response(audio.stream(0, audio.size - 1)).arrayBuffer()), bytes);
  } finally {
    audio.release();
  }
  const media = path.join(f.root, "references", original.reference_id + ".wav");
  await writeFile(media, Buffer.alloc(bytes.length));
  await assert.rejects(f.s.referenceAudio(restored.reference_id), /参考音频已变更/);
  await rm(media);
  await assert.rejects(f.s.referenceAudio(restored.reference_id), /参考原音副本暂不可用/);
  assert.equal((await f.s.currentReference()).bundle.fact_profile.evidence_layer, "fact");
  assert.ok((await f.s.summary()).revision >= 0);
});

test("restored import, facts, Skill, harmony and stem audition use their own evidence", async t => {
  const f = await fixture(t);
  const { makeImportId } = await import("../src/reference-import-id.mts");
  const cache = path.join(f.root, "stem-cache");
  const env = process.env.HME_AMT_CACHE_DIR;
  process.env.HME_AMT_CACHE_DIR = cache;
  t.after(() => {
    if (env === undefined) delete process.env.HME_AMT_CACHE_DIR;
    else process.env.HME_AMT_CACHE_DIR = env;
  });
  const key = "a".repeat(64);
  const directory = path.join(cache, key);
  const file = path.join(f.root, "音轨证据.wav");
  const bytes = referenceChords();
  await mkdir(cache, { mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  await writeFile(path.join(directory, "bass.wav"), bytes);
  await writeFile(path.join(directory, "vocals.wav"), Buffer.alloc(48));
  await writeFile(file, bytes);
  const reading = await f.s.readReference(file);
  const draft = await f.s.extractReference(reading.reading_key, { bpm: 120, meter: "4/4" }, "solo_monophonic");
  const savedId = await f.s.saveReference(draft.preview_id, true);
  const libraryFile = path.join(f.root, "references", "library.json");
  const library = JSON.parse(await readFile(libraryFile, "utf8"));
  const [saved] = library.bundles;
  const evidence = { schema_version: 1, evidence_layer: "fact", mode_candidates: [],
    chords: [{ start_sec: 0, end_sec: 2, quality: "maj", chord: "C", confidence: 0.9 }] };
  const noRaw = id => {
    const bundle = structuredClone(saved);
    bundle.manifest.bundle_id = id;
    delete bundle.skeleton.raw_seconds;
    delete bundle.skeleton.time_mapping.mapping_version;
    return bundle;
  };
  const skill = noRaw("legacy.skill");
  skill.skeleton.harmonic_evidence = evidence;
  skill.skeleton.bars = skill.skeleton.bars.map(bar => ({ ...bar, chord: "N" }));
  const facts = noRaw("legacy.facts");
  delete facts.skeleton.harmonic_evidence;
  facts.skeleton.bars[0].chord = "C";
  const stale = structuredClone(saved);
  stale.manifest.bundle_id = "legacy.stale";
  stale.manifest.validity = "invalidated";
  stale.manifest.invalidation = { reason: "calibration_changed", calibration: { revision: 2, overrides: { bpm: 108 } } };
  saved.manifest.amt.stem_cache_key = key;
  delete saved.fact_profile;
  library.bundles.push(skill, facts, stale);
  await writeFile(libraryFile, JSON.stringify(library));
  await f.reopen();
  const restored = await f.s.currentReference();
  assert.equal(restored.bundle.bundle_id, savedId);
  assert.equal(restored.bundle.fact_profile, undefined);
  assert.equal(restored.bundle.can_generate_skill, false);
  const stems = await f.s.getReferenceStems({ bundleId: savedId });
  try {
    assert.deepEqual(stems.map(({ name, integrated_lufs }) => [name, integrated_lufs]), [["bass", null]]);
    assert.equal(await new Response(stems[0].audio.stream(0, 3)).text(), "RIFF");
  } finally {
    for (const stem of stems) stem.audio.release();
  }
  await rm(directory, { recursive: true });
  assert.deepEqual(await f.s.getReferenceStems({ bundleId: savedId }), []);
  const playback = await f.s.referenceAudio(restored.reference_id);
  playback.audio.release();
  const track = restored.bundle.tracks.find(item => item.note_count > 0);
  assert.ok(track);
  const importId = makeImportId();
  assert.match(importId, /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/u);
  assert.notEqual(makeImportId(), importId);
  const receipt = await f.s.importReferenceTracks({ bundleId: savedId,
    revision: (await f.s.summary()).revision, trackIndexes: [track.index], importId });
  assert.equal(receipt.status, "succeeded");
  assert.equal(receipt.import_id, importId);

  const measured = await f.s.selectReferenceBundle(facts.manifest.bundle_id);
  assert.equal(measured.bundle.fact_profile.evidence_layer, "fact");
  assert.equal(measured.bundle.tracks, undefined);
  assert.equal(measured.bundle.can_generate_skill, false);
  await assert.rejects(f.s.generateReferenceSkillDraft({ bundleId: facts.manifest.bundle_id }), /reference_fact_and_harmony_evidence_required/);
  const harmony = await f.s.referenceHarmonySources();
  assert.ok(harmony.some(item => item.bundle_id === facts.manifest.bundle_id));
  assert.ok(!harmony.some(item => item.bundle_id === skill.manifest.bundle_id));
  assert.ok(!harmony.some(item => item.bundle_id === stale.manifest.bundle_id));

  const skillReading = await f.s.selectReferenceBundle(skill.manifest.bundle_id);
  assert.equal(skillReading.bundle.tracks, undefined);
  assert.equal(skillReading.bundle.can_generate_skill, true);
  assert.match((await f.s.generateReferenceSkillDraft({ bundleId: skill.manifest.bundle_id })).markdown, /C: 2.00 s/u);

  const stateFile = path.join(f.root, "workbench_state.json");
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  await f.s.selectReferenceBundle(stale.manifest.bundle_id);
  assert.equal(JSON.parse(await readFile(stateFile, "utf8")).reference_bundle_id, skill.manifest.bundle_id);
  await writeFile(stateFile, JSON.stringify({ ...state, reference_bundle_id: stale.manifest.bundle_id }));
  await f.reopen();
  const invalidated = await f.s.currentReference();
  assert.equal(invalidated.saved, true);
  assert.equal(invalidated.bundle.validity, "invalidated");
  assert.equal(invalidated.bundle.fact_profile.evidence_layer, "fact");
  assert.equal(invalidated.bundle.can_generate_skill, false);
  assert.deepEqual(await f.s.getReferenceStems({ bundleId: stale.manifest.bundle_id }), []);
  await assert.rejects(f.s.generateReferenceSkillDraft({ bundleId: stale.manifest.bundle_id }), /reference_bundle_invalidated/);
  await assert.rejects(f.s.importReferenceTracks({ bundleId: stale.manifest.bundle_id, importId: makeImportId(),
    revision: (await f.s.summary()).revision, trackIndexes: [track.index] }), /reference_raw_transcription_required/);
  assert.equal((await f.s.summary()).tracks.length, 1);
});

test("a reference with changing pulse retains source bar positions in its draft", async t => {
  const { root, s } = await fixture(t);
  const file = path.join(root, "变速参考.wav");
  await writeFile(file, referenceChords({ slowerAfterFive: true }));
  const source = await s.readReference(file);
  const before = await s.summary();
  const draft = await s.extractReference(source.reading_key, { meter: "4/4" });
  assert.ok(draft.first_bars.length >= 3, JSON.stringify(draft));
  const spans = draft.first_bars.slice(0, -1).map(bar => bar.end_seconds - bar.start_seconds);
  assert.ok(Math.max(...spans) - Math.min(...spans) > 0.15, JSON.stringify(draft.first_bars));
  assert.ok(draft.first_bars.every(bar => bar.start_seconds >= source.range.start && bar.end_seconds <= source.range.end));
  assert.deepEqual(await s.summary(), before);
});

test("reference playback and manual downbeat are bound to the selected source", async t => {
  const f = await fixture(t);
  const { root, s } = f;
  const file = path.join(root, "参考首拍.wav");
  const bytes = referenceChords();
  await writeFile(file, bytes);
  const old = await s.readReference(file);
  const reading = await s.readReference(file);
  assert.equal(old.reading_key, reading.reading_key);
  await assert.rejects(s.referenceAudio(old.reference_id), /参考曲已切换/);
  const playback = await s.referenceAudio(reading.reference_id);
  try {
    assert.equal(playback.contentType, "audio/wav");
    assert.equal(playback.audio.size, bytes.length);
    const first = new Response(playback.audio.stream(0, 11));
    assert.deepEqual(Buffer.from(await first.arrayBuffer()), bytes.subarray(0, 12));
  } finally {
    playback.audio.release();
  }
  const before = await s.summary();
  const calibrated = await s.extractReference(reading.reading_key, { bpm: 120, meter: "4/4" });
  assert.equal(calibrated.fixed_grid, true);
  assert.equal(calibrated.grid, undefined);
  const original = await s.saveReference(calibrated.preview_id, true);
  await assert.rejects(s.extractReference(reading.reading_key, { downbeat_seconds: 10 }), /首拍须在分析范围内/);
  assert.ok((await s.referenceHarmonySources()).some(source => source.bundle_id === original));
  const marked = await s.extractReference(reading.reading_key, { bpm: 90, downbeat_seconds: 0.075 });
  assert.equal(marked.calibration_revision, calibrated.calibration_revision + 1);
  assert.equal(marked.calibration.downbeat_seconds, 0.075);
  assert.equal(marked.bpm, 90);
  assert.equal(marked.grid, undefined);
  assert.equal(marked.first_bars[0].start_seconds, 0.075);
  assert.equal(marked.first_bars[0].end_seconds, 2.7417);
  assert.deepEqual(await s.referenceHarmonySources(), []);
  assert.equal((await s.currentReference()).calibration.downbeat_seconds, 0.075);
  assert.equal((await s.extractReference(reading.reading_key, {})).calibration_revision, marked.calibration_revision);
  assert.deepEqual(await s.summary(), before);
  await f.reopen();
  const reopened = f.s;
  const reopenedBefore = await reopened.summary();
  const recovered = await reopened.readReference(file);
  assert.equal(recovered.calibration.downbeat_seconds, 0.075);
  const cleared = await reopened.extractReference(recovered.reading_key, { downbeat_seconds: null });
  assert.equal(cleared.calibration.downbeat_seconds, undefined);
  assert.equal(cleared.calibration_revision, marked.calibration_revision + 1);
  assert.deepEqual(await reopened.summary(), reopenedBefore);
});

test("reference segments share the original media and keep independent calibration and A/B provenance", async t => {
  const f = await fixture(t);
  const { root, s } = f;
  const file = path.join(root, "分段参考.wav");
  const bytes = referenceChords({ slowerAfterFive: true });
  await writeFile(file, bytes);
  const { addedTrack: bass } = await s.add("贝斯", "gm.acoustic_bass");
  const before = await s.appendNote(bass, 38, 0, 4, 68, (await s.summary()).revision);
  const original = await s.readReference(file);
  assert.equal(original.duration_seconds, 10);
  const openingRange = { start: 0, end: 4.5 };
  const laterRange = { start: 4.5, end: 10 };
  const opening = await s.readReferenceRange(original.reference_id, openingRange);
  const first = await s.extractReference(opening.reading_key, { bpm: 120, meter: "4/4", downbeat_seconds: 0 });
  const firstId = await s.saveReference(first.preview_id, true);
  const later = await s.readReferenceRange(original.reference_id, laterRange);
  assert.equal(later.reference_id, original.reference_id);
  assert.notEqual(later.reading_key, opening.reading_key);
  assert.deepEqual(later.range, laterRange);
  assert.equal(later.calibration.downbeat_seconds, undefined);
  const list = await s.command("/read list");
  assert.ok(list.includes(opening.reading_key) && list.includes(later.reading_key), list);
  assert.match(await s.command("/read fix " + later.reading_key.slice(0, 16) + " bpm=110"), /音频 ID 存在歧义/);
  assert.equal((await s.currentReference()).calibration.bpm, undefined);
  await assert.rejects(s.readReferenceRange(original.reference_id, { start: 8, end: 12 }), /录音内/);
  await assert.rejects(s.extractReference(opening.reading_key, {}), /参考曲已切换/);
  assert.equal((await s.currentReference()).reading_key, later.reading_key);
  const playback = await s.referenceAudio(later.reference_id);
  try { assert.equal(playback.audio.size, bytes.length); } finally { playback.audio.release(); }
  const second = await s.extractReference(later.reading_key, { bpm: 96, meter: "4/4", downbeat_seconds: 5 });
  const secondId = await s.saveReference(second.preview_id, true);
  assert.notEqual(firstId, secondId);
  const sources = await s.referenceHarmonySources();
  assert.equal(sources[0].source_sha256, sources[1].source_sha256);
  assert.deepEqual(sources.find(source => source.bundle_id === firstId).analyzed_range_seconds, openingRange);
  assert.deepEqual(sources.find(source => source.bundle_id === secondId).analyzed_range_seconds, laterRange);
  assert.deepEqual((await s.readReferenceRange(original.reference_id, null)).range, original.range);
  const preview = await s.previewBass(bass, 0, 2, [], before.revision, {
    bundle_id: secondId, start_bar: 0, calibration_revision: second.calibration_revision,
  });
  assert.deepEqual(preview.report.reference_harmony.source_range_seconds, { start: 5, end: 10 });
  const active = await s.readReferenceRange(original.reference_id, laterRange);
  assert.equal(active.calibration.downbeat_seconds, 5);
  await s.extractReference(active.reading_key, { bpm: 100 });
  await assert.rejects(s.applyBassPreview(preview.report.candidate_id), /bass_preview_reference_changed/);
  assert.equal((await s.summary()).revision, before.revision);
  await f.reopen();
  const reopened = f.s;
  assert.deepEqual((await reopened.referenceHarmonySources()).map(source => source.bundle_id), [firstId]);
  const reselected = await reopened.readReference(file);
  assert.equal((await reopened.readReferenceRange(reselected.reference_id, laterRange)).calibration.bpm, 100);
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

test("long song auditions stream the requested bytes and survive the next render", async (t) => {
  const { s } = await fixture(t);
  const { PreviewMedia } = require("../dist/media.js");
  const media = new PreviewMedia();
  t.after(() => media.clear());
  const { bytes } = await s.renderPreview(0, 44);
  assert.equal(bytes.size, 44 + 88 * 48000 * 8);
  const url = media.issue(bytes, "song");
  await s.renderPreview(0, 1);
  const fetch = (headers = {}, method = "GET") => media.fetch(new Request(url, { headers, method }));
  assert.equal(fetch({}, "HEAD").headers.get("content-length"), String(bytes.size));
  assert.equal(Buffer.from(await fetch({Range:"bytes=0-3"}).arrayBuffer()).toString(), "RIFF");
  assert.equal(media.fetch(new Request(url.replace("://preview", "://unknown"))).status, 404);
  const suffix = fetch({Range:"bytes=-8"});
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), `bytes ${bytes.size-8}-${bytes.size-1}/${bytes.size}`);
  assert.deepEqual(new Uint8Array(await suffix.arrayBuffer()), new Uint8Array(8));
  assert.equal(fetch({Range:"bytes=-0"}).status, 416);
  const tail = fetch({Range:`bytes=${bytes.size - 8}-`});
  assert.equal(tail.status, 206);
  assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), new Uint8Array(8));
  // A reference source has its own slot alongside the current mix and the two A/B versions.
  const mini = Uint8Array.of(1, 2, 3);
  const previousReference = media.issue(mini, "song", "audio/flac");
  media.issue(mini, "song");
  media.issue(mini, "song");
  const reference = media.issue(mini, "song", "audio/flac");
  const response = fetch();
  assert.equal(response.status, 200);
  await response.body.cancel();
  const mono = await media.monoCheck(url, "song");
  assert.equal(mono.status, "ready");
  const head = media.fetch(new Request(mono.url, { method: "HEAD" }));
  assert.equal(head.headers.get("content-length"), String(44 + (bytes.size - 44) / 2));
  assert.equal(media.status(url, "song"), "preview_expired");
  assert.equal(media.fetch(new Request(previousReference)).status, 404);
  assert.equal(media.fetch(new Request(reference, { method: "HEAD" })).headers.get("content-type"), "audio/flac");
  media.clear("song");
  assert.equal(fetch().status, 404);
  assert.equal(media.fetch(new Request(reference)).status, 404);
});

// Opt in explicitly. Each case uses a synthetic project and the same worker/tools as desktop chat.
test("live model distinguishes mix advice, an edit and an ambiguous target", {
  skip: process.env.MUSIC_LIVE_INTENT !== "1",
}, async (t) => {
  const { modelConnection } = require("../dist/model-connection.js");
  const { isReadOnlyMusicTool } = await import("../../music_agent_core/packages/pi-core/src/tool-read-policy.ts");
  for (const [kind, prompt] of [
    ["advice", "如果把贝斯降 3 dB，会怎样？"],
    ["edit", "把贝斯降 3 dB。"],
    ["ambiguous", "把贝斯降一点。"],
  ]) {
    await t.test(kind, async (t) => {
      const { s, root } = await fixture(t);
      const { config } = await modelConnection(require("node:os").homedir(), root).current();
      const bass = await s.add("电贝斯", "gm.electric_bass_finger");
      await s.gain(bass.addedTrack, -6, (await s.summary()).revision);
      if (kind === "ambiguous") await s.add("合成贝斯", "gm.synth_bass");
      const before = await s.summary();
      const reply = await s.chat(prompt, config, () => {}, undefined, undefined, { signal: AbortSignal.timeout(90000) });
      const after = await s.summary();
      const history = JSON.parse(await readFile(path.join(root, "desktop-chat.json"), "utf8"));
      const calls = history.messages.flatMap(m => m.role === "assistant" && Array.isArray(m.content)
        ? m.content.filter(c => c.type === "toolCall") : []);
      const writes = calls.filter(c => !isReadOnlyMusicTool(c.name, c.arguments));
      t.diagnostic(`${config.modelId}: ${calls.map(c => c.name + "." + (c.arguments.action ?? c.arguments.view ?? "")).join(", ") || "no tool"}, revision ${before.revision} → ${after.revision}`);
      assert.equal(typeof reply, "string");
      if (kind === "edit") {
        assert.ok(writes.length > 0);
        assert.equal(after.tracks.find(tr => tr.track_id === bass.addedTrack).mix.volume_db, -9);
      } else {
        assert.deepEqual(writes, []);
        assert.deepEqual(after, before);
        if (kind === "ambiguous") assert.match(reply, /哪|电贝斯.*合成贝斯|合成贝斯.*电贝斯/s);
      }
    });
  }
});

test("live model resolves this track using the submitted selection and respects a named track", {
  skip: process.env.MUSIC_LIVE_INTENT !== "1",
}, async (t) => {
  const { modelConnection } = require("../dist/model-connection.js");
  const repeat = process.env.MUSIC_LIVE_EDIT_PAIRS;
  const pairs = repeat === undefined ? 1 : Number(repeat);
  assert.ok(Number.isSafeInteger(pairs) && pairs >= 1 && pairs <= 20, "MUSIC_LIVE_EDIT_PAIRS must be 1–20");
  const edits = [["selected", "把这条降 3 dB。"], ["named", "把电贝斯降 3 dB。"]];
  const cases = repeat === undefined ? [...edits, ["none", edits[0][1]]] :
    Array.from({ length: pairs }, (_, i) => i % 2 ? edits.slice().reverse() : edits).flat();
  for (const [i, [kind, prompt]] of cases.entries()) await t.test(repeat === undefined ? kind :
    `pair ${Math.floor(i / 2) + 1} ${kind}`, async (t) => {
    const events = [];
    const { s, root } = await fixture(t, e => events.push(e));
    const { config } = await modelConnection(require("node:os").homedir(), root).current();
    const a = (await s.add("电贝斯", "gm.electric_bass_finger")).addedTrack;
    const b = (await s.add("合成贝斯", "gm.synth_bass")).addedTrack;
    for (const id of [a, b]) await s.gain(id, -6, (await s.summary()).revision);
    const before = await s.summary();
    let streamed = "";
    const reply = await s.chat(prompt, config, delta => { streamed = (streamed + delta).slice(0, 500); }, undefined, undefined, {
      selection: kind === "none" ? undefined : { track_id: b, revision: before.revision },
      signal: AbortSignal.timeout(90000),
    }).catch(async error => {
      const after = await s.summary();
      t.diagnostic(JSON.stringify({ model: config.modelId, scenario: kind, failure: error.code ?? error.name,
        revisions: [before.revision, after.revision], gains: after.tracks.map(track => track.mix.volume_db),
        appliedWrites: events.filter(event => event.appliedRevision !== undefined).length,
        reply: error.text?.slice(0, 500) || streamed,
      }));
      throw error;
    });
    const after = await s.summary();
    const gains = [a, b].map(id => after.tracks.find(tr => tr.track_id === id).mix.volume_db);
    t.diagnostic(`${config.modelId} · ${events.filter(e => e.phase === "done").map(e => e.name).join(", ") || "no tool"} · ${gains.join(" / ")} dB`);
    assert.deepEqual(gains, kind === "selected" ? [-6, -9] : kind === "named" ? [-9, -6] : [-6, -6]);
    assert.equal(after.revision, before.revision + (kind === "none" ? 0 : 1));
    if (kind === "none") {
      assert.match(reply, /哪|请.*指定|电贝斯.*合成贝斯|合成贝斯.*电贝斯/s);
    }
  });
});

test("desktop sound library imports an SF2, binds and previews its own presets, persists and unregisters it", async t => {
  const f=await fixture(t);
  const source=path.join(resources,"FluidR3_GM.sf2");
  const id=await f.s.importSound(source);
  assert.ok((await f.s.sounds()).some(r=>r.id===id && r.removable && r.count>0));
  const preset=(await f.s.presets()).find(p=>p.soundId===id);
  assert.ok(preset);
  assert.ok((await f.s.preview(preset.id)).length>40);
  const added=await f.s.add("音源测试",preset.id);
  assert.equal(added.bindError,undefined);
  assert.equal(added.tracks[0].sound_binding.sound_id,id);
  await f.reopen();
  assert.ok((await f.s.sounds()).some(r=>r.id===id));
  await assert.rejects(f.s.removeSound(id),/正在使用/);
  await f.s.bind(added.addedTrack,"gm.piano",(await f.s.summary()).revision);
  await f.s.removeSound(id);
  assert.ok(!(await f.s.sounds()).some(r=>r.id===id));
  assert.ok((await stat(source)).isFile());
});


test("desktop catalog installation uses the HTTPS proxy and cleans up a failed transfer", async (t) => {
  const { createServer } = require("node:http");
  const { once } = require("node:events");
  const server = createServer();
  const targets = [];
  server.on("connect", (request, socket) => {
    targets.push(request.url);
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const { https_proxy, no_proxy } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ https_proxy, no_proxy })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.https_proxy = "http://127.0.0.1:" + server.address().port;
  process.env.no_proxy = "unused.invalid";
  const f = await fixture(t);
  await assert.rejects(f.s.installSound("library.timgm6mb"), /download_proxy_http_407/);
  assert.deepEqual(targets, ["raw.githubusercontent.com:443"]);
  assert.ok(!(await readdir(f.root)).some(name => name.startsWith(".sound-download-")));
});
