const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const { printInElectron } = require("./fixtures/run-score.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const substituteEncoder = require("./fixtures/encoder.cjs");
const { nativeAudioFFmpeg, encodeNativeAudio } = require("../dist/native-audio.js");
const resources = path.resolve(__dirname, "../build/runtime");
const ffmpeg = nativeAudioFFmpeg(resources);
const readJson = async file => JSON.parse(await fs.readFile(file, "utf8"));
const probe = file => JSON.parse(execFileSync("ffprobe",
  ["-v", "error", "-show_streams", "-show_format", "-of", "json", file], { encoding: "utf8" }));

async function fixture(t, setup, rate = 48000) {
  const base = await tempDirectory("作品导出 ");
  const root = path.join(base, "private"), ref = "projects/song", project = path.join(root, ref);
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(path.join(root, "desktop-project-ref"), ref);
  const song = await readJson(path.join(resources, "tide-letter.mproj.json"));
  song.name = "夏夜 * 星河";
  song.sample_rate = rate;
  song.timeline.bpm = 120;
  song.mix_buses = {};
  song.tracks = [song.tracks[0]];
  song.tracks[0].clips = [];
  song.tracks[0].name = "笛子 | [链接](x)";
  song.tracks[0].notes = [0, 4].map((start, i) => ({ note_id: i + 1, pitch: 72, start, length: 3, velocity: 92, channel: 0 }));
  await setup?.(song, root);
  await fs.writeFile(path.join(project, "project.mproj.json"), JSON.stringify(song));
  const { openTask } = await import("../build/runtime/session.mjs");
  let task;
  t.after(async () => {
    await task?.close();
    await fs.rm(base, { recursive: true, force: true, maxRetries: 5 });
  });
  task = await openTask(root, resources, process.execPath);
  const destination = path.join(base, "output");
  await fs.mkdir(destination);
  const deliver = async (format, ids, preset) => {
    const result = await task.exportFiles(format, destination, 0, 2, ids, undefined, randomUUID(), preset, undefined, printInElectron);
    return { ...result, folder: path.join(destination, result.folder) };
  };
  return { root, base, destination, task, project, deliver, song, openTask };
}

function impulses(frames, offsets, level, channel = 0) {
  const b = Buffer.alloc(44 + frames * 8);
  b.write("RIFF"); b.writeUInt32LE(b.length - 8, 4); b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(3, 20); b.writeUInt16LE(2, 22);
  b.writeUInt32LE(48000, 24); b.writeUInt32LE(48000 * 8, 28);
  b.writeUInt16LE(8, 32); b.writeUInt16LE(32, 34); b.write("data", 36); b.writeUInt32LE(frames * 8, 40);
  for (const at of offsets) b.writeFloatLE(level, 44 + 8 * at + 4 * channel);
  return b;
}

test("four presets preserve raw float WAV, 24-bit FLAC, MP3 320k, AAC 256k and separate Chinese delivery tags from AI", async t => {
  const { root, task, song, deliver } = await fixture(t);
  const meta = { artist: "陈小雨", genre: "流行", comment: "听见 风 & 海；$(echo 你好) -i", composer: "周周" };
  await fs.writeFile(path.join(root, "song-meta.json"), JSON.stringify(meta));
  const preview = Buffer.from(await task.render(0, 2));
  for (const [format, codec] of [["wav","pcm_f32le"], ["flac","flac"], ["mp3","mp3"], ["m4a","aac"]]) {
    const out = await deliver(format);
    const file = path.join(out.folder, "混音." + format);
    const info = probe(file), audio = info.streams[0];
    assert.equal(audio.codec_name, codec);
    assert.equal(audio.sample_rate, "48000");
    assert.equal(out.resample, undefined);
    if (format === "wav") {
      const wav = await fs.readFile(file);
      assert.equal(wav.readUInt32LE(40), 192000 * 8); // Two full bars, including the release after beat 7.
      // Compare every byte without constructing a multi-million-line diff on failure.
      assert.equal(wav.length, preview.length);
      assert.ok(wav.equals(preview), "exported float WAV must match the preview byte for byte");
      continue;
    }
    for (const [key, value] of Object.entries({ title: song.name, ...meta }))
      assert.equal(info.format.tags[key], value, format + " " + key);
    if (format === "flac") {
      assert.equal(audio.bits_per_raw_sample, "24");
      const ai = await encodeNativeAudio(ffmpeg, file, "audio/flac", { start: 0, end: 1 }, AbortSignal.timeout(10000));
      for (const text of [song.name, ...Object.values(meta)]) assert.equal(ai.includes(Buffer.from(text)), false);
      const clip = path.join(root, "ai.mp3");
      await fs.writeFile(clip, ai);
      assert.equal(probe(clip).format.tags, undefined);
    }
    if (format === "mp3") assert.equal(audio.bit_rate, "320000");
    if (format === "m4a") assert.ok(Math.abs(Number(audio.bit_rate) - 256000) < 60000, audio.bit_rate);
  }
});

test("unspecified tonality does not emit a default key signature", async t => {
  const { deliver } = await fixture(t);
  const out = await deliver("musicxml");
  assert.doesNotMatch(await fs.readFile(path.join(out.folder, "曲谱.musicxml"), "utf8"), /<key>/);
});

test("96 kHz project discloses 48 kHz MP3 conversion", async t => {
  const { deliver } = await fixture(t, undefined, 96000);
  const out = await deliver("mp3");
  assert.deepEqual(out.resample, { from: 96000, to: 48000 });
  assert.equal(probe(path.join(out.folder, "混音.mp3")).streams[0].sample_rate, "48000");
});

test("job cancellation waits for encoder close and removes partial publication, snapshot, WAV and marker", async t => {
  const { root, destination, task, project } = await fixture(t);
  const job = randomUUID();
  const fixtureEncoder = substituteEncoder(t, ffmpeg, args => args.includes("-encoders")
    ? "console.log(' A..... flac')" : "require('node:fs').writeFileSync(process.argv.at(-1),'partial');setInterval(()=>{},10000)");
  const work = task.exportFiles("package", destination, 0, 2, undefined, undefined, job, "flac");
  const rejected = assert.rejects(work, { code: "export_cancelled" });
  for (let i = 0; i < 500; i++) {
    if (fixtureEncoder.last?.args.includes("-i") && await fs.stat(fixtureEncoder.last.args.at(-1)).catch(() => false)) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(await fs.readFile(fixtureEncoder.last.args.at(-1), "utf8"), "partial");
  assert.ok((await fs.readdir(destination)).every(name => name.startsWith(".master-export-")));
  await task.cancelExport(randomUUID());
  assert.equal(fixtureEncoder.last.closed, false);
  await task.cancelExport(job);
  assert.equal(fixtureEncoder.last.closed, true);
  await rejected;
  assert.deepEqual(await fs.readdir(destination), []);
  assert.deepEqual(await fs.readdir(path.join(project, ".tmp")), []);
  assert.deepEqual(await fs.readdir(path.join(root, ".tmp", "export-cancel")), []);
  assert.ok(!(await fs.readdir(path.dirname(project))).some(name => name.includes("snapshot-")));
});

test("Markdown escapes each field and accepts only a current full master measurement", async t => {
  const { root, deliver, task, song } = await fixture(t);
  await fs.writeFile(path.join(root, "song-meta.json"), JSON.stringify({ artist: "甲|乙", comment: "一行\n# 标题\n<img src=x> **粗体**" }));
  const brief = async () => fs.readFile(path.join((await deliver("markdown")).folder, "歌曲简介.md"), "utf8");
  const absent = async () => {
    const text = await brief();
    assert.match(text, /暂无当前版本全曲主混音计量/);
    assert.doesNotMatch(text, / LUFS| dBTP/);
  };
  await absent();
  await task.renderPreview(0, 1);
  await task.renderPreview(0, 2, song.tracks[0].track_id);
  await deliver("wav", [song.tracks[0].track_id]);
  await absent();
  const { meter } = await task.renderPreview(0, 2);
  const text = await brief();
  for (const expected of ["夏夜 \\* 星河", "甲\\|乙", "笛子 \\| \\[链接\\]\\(x\\)", "\\# 标题", "&lt;img src\\=x&gt;", "\\*\\*粗体\\*\\*",
    meter.integrated_lufs + " LUFS", meter.true_peak_dbtp + " dBTP"]) assert.ok(text.includes(expected), expected);
  assert.doesNotMatch(text, /\n# 标题|<img/);
  await task.renameProject("新版", (await task.summary()).revision);
  await absent();
});

test("whitelist package moves, reimports and renders offline without the original media or task files", async t => {
  const { root, base, task, deliver, openTask, song } = await fixture(t, async (_, root) => {
    const { MusicInvariantsMemory } = await import("../../music_agent_core/packages/music-domain/src/music-memory.ts");
    await new MusicInvariantsMemory().updateTimeline({ key: "D", mode: "minor" }).saveToFile(path.join(root, "music_invariants.json"));
  });
  const src = path.join(base, "原素材.wav");
  await fs.writeFile(src, impulses(24000, [0, 500], 0.1));
  await task.importSample(null, src, 0, (await task.summary()).revision);
  for (const file of ["desktop-chat.json", "SKILL.md", "api.env", "custom.sf2"])
    await fs.writeFile(path.join(root, file), "PRIVATE_CANARY");
  const thread = path.join(root, "threads", "thread-00000000000000000000000000000001");
  await fs.mkdir(thread, { recursive: true });
  await fs.writeFile(path.join(root, "threads", "manifest.json"), "PRIVATE_CANARY");
  await fs.writeFile(path.join(thread, "desktop-chat.json"), "PRIVATE_CANARY");
  await fs.writeFile(path.join(thread, "desktop-chat-pending.json"), "PRIVATE_CANARY");
  const before = await task.summary();
  const out = await deliver("package", undefined, "flac");
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual((await fs.readdir(out.folder)).sort(), ["manifest.json", "工程", "曲谱.musicxml", "曲谱.pdf", "音源依赖.json", "歌曲简介.md", "混音.flac", "工程.mid"].sort());
  const xml = await fs.readFile(path.join(out.folder, "曲谱.musicxml"), "utf8");
  assert.match(xml, /纯音频轨（无记谱音符）/);
  assert.ok(xml.includes("<key><fifths>-1</fifths><mode>minor</mode></key>"));
  const standalone = await deliver("musicxml");
  assert.equal(await fs.readFile(path.join(standalone.folder, "曲谱.musicxml"), "utf8"), xml);
  assert.equal((await fs.readFile(path.join(out.folder, "曲谱.pdf"))).subarray(0,5).toString(), "%PDF-");
  const entries = await fs.readdir(out.folder, { recursive: true });
  assert.ok(!entries.some(name => name.split(path.sep).includes("threads")));
  assert.equal(out.count, entries.length - 1);
  for (const name of entries.filter(name => name !== "工程")) {
    const bytes = await fs.readFile(path.join(out.folder, name));
    for (const secret of [root, base, "PRIVATE_CANARY", ".sf2"]) assert.equal(bytes.includes(Buffer.from(secret)), false, name);
  }
  assert.deepEqual((await fs.readdir(path.join(out.folder, "工程"))).sort(), ["media-1.wav", "project.mproj.json"]);
  const project = await readJson(path.join(out.folder, "工程/project.mproj.json"));
  assert.equal(project.tracks[1].audio_regions[0].source_path, "media-1.wav");
  const { sound_id, preset_id, resource_digest } = song.tracks[0].sound_binding;
  assert.deepEqual(await readJson(path.join(out.folder, "音源依赖.json")), [{ sound_id, preset_id, resource_digest }]);
  assert.match(await fs.readFile(path.join(out.folder, "歌曲简介.md"), "utf8"), / LUFS .* dBTP/);
  assert.equal(probe(path.join(out.folder, "混音.flac")).streams[0].bits_per_raw_sample, "24");
  const moved = path.join(base, "新位置", "作品"), imported = path.join(base, "新任务");
  await fs.mkdir(path.dirname(moved));
  await fs.rename(out.folder, moved);
  await fs.rename(path.join(root, "media"), path.join(root, "media-disabled"));
  await fs.rm(src);
  await fs.mkdir(path.join(imported, "projects"), { recursive: true });
  const ref = "projects/imported";
  execFileSync(path.join(resources, process.platform === "win32" ? "music-engine.exe" : "music-engine"),
    ["copy-project", path.join(moved, "工程"), path.join(imported, ref)],
    { env: { ...process.env, HME_FLUIDR3_GM_SF2: path.join(resources, "FluidR3_GM.sf2") } });
  await fs.writeFile(path.join(imported, "desktop-project-ref"), ref);
  const reopened = await openTask(imported, resources, process.execPath);
  try {
    assert.equal((await reopened.summary()).tracks.length, 2);
    assert.ok(Buffer.from(await reopened.render(0, 2)).subarray(44).some(byte => byte !== 0));
    assert.ok(Buffer.from((await reopened.renderPreview(0, 1, project.tracks[1].track_id)).bytes).readFloatLE(44) > 0);
  } finally { await reopened.close(); }
});

test("selected Returns retain unselected sidechain PDC across 8192, isolate sends and zero-pad only the tail", async t => {
  const frames = 192000;
  const pulses = [0, 8160, 8400, frames - 1];
  const { deliver, task, song } = await fixture(t, async (song, root) => {
    await fs.mkdir(path.join(root, "media"));
    const audio = async (track_id, bytes) => {
      const source = randomUUID() + ".wav", source_path = path.join(root, "media", source);
      await fs.writeFile(source_path, bytes);
      song.tracks.push({ name: track_id, track_id, kind: "audio", notes: [], cc: [], sound_binding: null,
        mix: { gain_db: 0, pan: 0, mute: false, solo: false }, audio_regions: [{
          region_id: "region-" + song.next_region_seq++, source, source_path, source_sample_rate: 48000,
          source_frames: frames, length_samples: frames, offset_samples: 0, position_samples: 0,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }] });
    };
    song.tracks.push({ ...song.tracks[0], name: "Unselected", track_id: "other", notes: [] });
    await audio("target", impulses(frames, pulses, 0.02));
    await audio("key", impulses(frames, [8160, 9800], 0.9, 1));
    song.master.gain_db = -12; // Leave headroom for the dry key plus its returns without changing the detector input.
    const limiter = { effect_id: "limiter" };
    song.mix_buses = {
      returns: [
        { bus_id: "detector", effects: [limiter] },
        { bus_id: "shared", effects: [{ effect_id: "compressor", parameters: { threshold: -24, attack: 0.1, ratio: 10 } }, limiter] },
        { bus_id: "nested", effects: [{ effect_id: "delay", parameters: { time_ms: 1, feedback: 0, blend: 1 } }] },
        { bus_id: "muted", mute: true, effects: [] },
        { bus_id: "idle", effects: [] },
      ],
      sends: [["shared", "nested"], ["key", "detector"], ["target", "shared"], ["key", "shared"], ["target", "muted"]]
        .map(([track_id, bus_id]) => ({ track_id, bus_id, gain_db: 0 })),
      sidechains: [{ source_id: "detector", target_id: "shared" }],
    };
  });
  const ids = [song.tracks[0].track_id, "target"];
  const out = await deliver("daw", ids);
  const manifest = await readJson(path.join(out.folder, "交接清单.json"));
  const midi = await fs.readFile(path.join(out.folder, "工程.mid"));
  assert.equal(midi.readUInt16BE(10), 2);
  assert.equal(midi.includes(Buffer.from("Unselected")), false);
  assert.deepEqual(manifest.stems.map(s => s.track_id), ids);
  assert.deepEqual(manifest.returns.map(s => s.bus_id), ["shared", "nested"]);
  const outputs = [...manifest.stems, ...manifest.returns];
  const longest = Math.max(...outputs.map(s => s.tail_samples));
  assert.ok(longest >= 48);
  const samples = [];
  for (const entry of outputs) {
    const file = await fs.readFile(path.join(out.folder, entry.filename));
    assert.equal(entry.start_samples, 0);
    assert.equal(entry.frames, frames + longest);
    assert.equal(entry.padding_samples, longest - entry.tail_samples);
    assert.equal(file.length, 44 + entry.frames * 8);
    assert.equal(file.readUInt32LE(4), file.length - 8);
    assert.equal(file.readUInt32LE(40), file.length - 44);
    assert.ok(file.subarray(44 + (frames + entry.tail_samples) * 8).every(x => !x));
    samples.push(new Float32Array(file.buffer, file.byteOffset + 44, entry.frames * 2));
  }
  const [, dry, shared, nested] = samples;
  for (const [buffer, delay] of [[dry, 0], [shared, 0], [nested, 48]]) {
    const hits = [];
    for (let i = 0; i < buffer.length; i++) if (buffer[i]) hits.push(i);
    assert.deepEqual(hits, pulses.map(p => (p + delay) * 2));
  }
  assert.ok(shared[8160 * 2] > 0 && shared[8160 * 2] < dry[8160 * 2] * 0.9);
  const all = await deliver("daw");
  const full = await readJson(path.join(all.folder, "交接清单.json"));
  assert.deepEqual(full.returns.map(s => s.bus_id), ["detector", "shared", "nested"]);
  const mix = await fs.readFile(path.join(all.folder, full.returns[1].filename));
  assert.ok(mix.readFloatLE(44 + 9800 * 8 + 4) > 0);
  await task.mix("key", "solo", true, (await task.summary()).revision);
  const solo = await deliver("daw", ids);
  assert.deepEqual((await readJson(path.join(solo.folder, "交接清单.json"))).returns, []);
});

test("a bound third-party instrument is listed once and its library files never enter the package", async t => {
  const { base, task, deliver } = await fixture(t);
  const sample = path.join(base, "private-kit.wav");
  await fs.writeFile(sample, impulses(24000, [100, 200], 0.3));
  const id = await task.importSound(sample);
  const preset = (await task.presets()).find(p => p.soundId === id);
  assert.ok(preset);
  for (const name of ["Kit A", "Kit B"]) {
    const added = await task.add(name, preset.id);
    assert.equal(added.bindError, undefined);
    await task.appendNote(added.addedTrack, 60, 0, 1, 80, added.revision);
  }
  const { sound_id, preset_id, resource_digest } = (await task.summary()).tracks.at(-1).sound_binding;
  assert.equal(sound_id, id);
  const { folder } = await deliver("package");
  assert.deepEqual(await fs.readdir(path.join(folder, "工程")), ["project.mproj.json"]);
  assert.deepEqual((await fs.readdir(folder)).sort(), ["manifest.json", "工程", "曲谱.musicxml", "曲谱.pdf", "音源依赖.json", "工程.mid", "混音.wav", "歌曲简介.md"].sort());
  const deps = await readJson(path.join(folder, "音源依赖.json"));
  assert.equal(deps.length, 2);
  assert.deepEqual(deps.filter(dep => dep.sound_id === id), [{ sound_id, preset_id, resource_digest }]);
});

test("destination disk check rejects before making render or publication files", async t => {
  const { destination, project, deliver } = await fixture(t);
  const { syncBuiltinESMExports } = require("node:module");
  const statfs = fs.statfs;
  const mock = t.mock.method(fs, "statfs", (dir, ...rest) =>
    dir === destination ? Promise.resolve({ bavail: 0, bsize: 4096 }) : statfs(dir, ...rest));
  syncBuiltinESMExports();
  try {
    await assert.rejects(deliver("wav"), { code: "export_disk_full" });
    assert.deepEqual(await fs.readdir(destination), []);
    assert.ok(!(await fs.readdir(project)).includes(".tmp"));
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test("legacy 1.0 bindings recover the catalog digest without copying the sound library", async t => {
  const { deliver } = await fixture(t, song => {
    song.schema_version = "1.0";
    delete song.mix_buses;
    const binding = song.tracks[0].sound_binding;
    delete binding.resource_digest;
    delete binding.catalog_revision;
    delete binding.display_name;
  });
  const gm = (await readJson(path.join(resources, "tide-letter.mproj.json"))).tracks[0].sound_binding;
  const { folder } = await deliver("package");
  assert.deepEqual(await readJson(path.join(folder, "音源依赖.json")),
    [{ sound_id: gm.sound_id, preset_id: "gm.flute", resource_digest: gm.resource_digest }]);
  assert.deepEqual(await fs.readdir(path.join(folder, "工程")), ["project.mproj.json"]);
});
