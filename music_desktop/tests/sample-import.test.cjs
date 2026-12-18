const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { writeFile, readdir, readFile, rm, symlink, link } = require("node:fs/promises");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const encoder = require("./fixtures/encoder.cjs");
const resources = path.resolve(__dirname, "../build/runtime");
const ffmpeg = require("../dist/native-audio.js").nativeAudioFFmpeg(resources);
async function fixture(t) {
  const root = await tempDirectory("采样 安全 ");
  const { openTask } = await import("../build/runtime/session.mjs");
  const task = await openTask(root, resources, process.execPath);
  t.after(async () => {
    await task.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const files = () => readdir(path.join(root, "media"));
  return { root, task, files };
}
function tone(root, ext, channels = 1, rate = 44100) {
  const file = path.join(root, "声音 " + channels + "-" + rate + "." + ext);
  execFileSync(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error",
    "-f", "lavfi", "-i", "sine=frequency=220:duration=0.25", "-ac", String(channels), "-ar", String(rate),
    "-metadata", "title=PRIVATE_TAG", "-threads", "1", file]);
  return file;
}
test("four real decoders preserve channels/rate, strip tags, and import playable media", async t => {
  const { root, task, files } = await fixture(t);
  for (const ext of ["mp3", "ogg", "m4a", "aiff"]) {
    const channels = ext === "m4a" ? 2 : 1, before = await files().catch(() => []);
    const rev = (await task.summary()).revision;
    const item = await task.importSample(null, tone(root, ext, channels), 0, rev);
    assert.equal(item.revision, rev + 1);
    const [name] = (await files()).filter(f => !before.includes(f));
    assert.match(name, /\.wav$/);
    const data = await readFile(path.join(root, "media", name));
    assert.equal(data.readUInt16LE(22), channels);
    assert.equal(data.readUInt32LE(24), 44100);
    assert.equal(data.readUInt32LE(4), data.length - 8);
    assert.ok(!data.includes("PRIVATE_TAG") && !data.includes("LIST"));
    assert.ok((await task.regions(item.track_id)).regions[0].length_samples > 10000);
  }
  assert.equal((await task.summary()).tracks.length, 4);
});
test("sample snapshot denies linked inputs, rejects unsafe channel count/rate and leaves no staging files", async t => {
  const { root, task, files } = await fixture(t);
  const rev = (await task.summary()).revision;
  const send = file => task.importSample(null, file, 0, rev);
  for (const ext of ["aiff", "wav"]) {
    await assert.rejects(send(tone(root, ext, 3)), /声道|audio_channels_unsupported/);
    await assert.rejects(send(tone(root, ext, 1, 4000)), /8000|audio_budget_exceeded/);
    await assert.rejects(send(tone(root, ext, 1, 200000)), /8000|audio_budget_exceeded/);
  }
  const source = tone(root, "mp3");
  if (process.platform !== "win32") {
    const alias = path.join(root, "alias.mp3");
    await symlink(source, alias);
    await assert.rejects(send(alias), /链接/);
  }
  await link(source, path.join(root, "hard.mp3"));
  await assert.rejects(send(source), /链接/);
  assert.deepEqual(await files(), []);
  assert.equal((await task.summary()).revision, rev);
});
test("no FFmpeg still imports WAV and FLAC byte for byte", async t => {
  const { root, task, files } = await fixture(t);
  const input = ["wav", "flac", "mp3"].map(ext => tone(root, ext));
  const child = require("node:child_process"), spawn = child.spawn;
  const mock = t.mock.method(child, "spawn", (file, args, options) =>
    spawn(file === ffmpeg ? path.join(root, "missing") : file, args, options));
  require("node:module").syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); require("node:module").syncBuiltinESMExports(); });
  for (const src of input.slice(0, 2)) {
    await task.importSample(null, src, 0, (await task.summary()).revision);
    const name = (await files()).find(f => f.endsWith(path.extname(src)));
    assert.deepEqual(await readFile(path.join(root, "media", name)), await readFile(src));
  }
  await assert.rejects(task.importSample(null, input[2], 0, (await task.summary()).revision), /FFmpeg.*WAV.*FLAC/);
  assert.equal((await files()).length, 2);
});
test("actual PCM frame and byte overruns terminate the decoder before cleanup", async t => {
  const { root, task, files } = await fixture(t);
  const src = path.join(root, "bomb.mp3");
  await writeFile(src, "stub");
  const rev = (await task.summary()).revision;
  let channels = 1;
  const fake = encoder(t, ffmpeg, () => `
    const h=Buffer.alloc(44);
    h.write("RIFF"); h.write("WAVEfmt ",8); h.writeUInt32LE(16,16); h.writeUInt16LE(1,20);
    h.writeUInt16LE(${channels},22); h.writeUInt32LE(48000,24); h.writeUInt16LE(${channels*4},32);
    h.writeUInt16LE(32,34); h.write("data",36); process.stdout.write(h);
    const chunk=Buffer.alloc(65536);
    function pump(){while(process.stdout.write(chunk)){} process.stdout.once("drain",pump)}
    pump();
  `);
  for (channels of [1,2]) {
    await assert.rejects(task.importSample(null, src, 0, rev), channels === 1 ? /帧上限/ : /字节数|帧上限/);
    assert.equal(fake.last.closed, true);
    assert.deepEqual(await files(), []);
  }
});
test("cancel waits for FFmpeg close and only ever passes the UUID snapshot", async t => {
  const { root, task, files } = await fixture(t);
  const file = tone(root, "mp3");
  const fake = encoder(t, ffmpeg, () => "setInterval(()=>{},1000)");
  const abort = new AbortController();
  const work = task.importSample(null, file, 0, (await task.summary()).revision, abort.signal);
  for (let n = 0; !fake.last && n < 500; n++) await new Promise(resolve => setTimeout(resolve, 10));
  const { args } = fake.last;
  assert.ok(!args.includes(file));
  const snapshot = args[args.indexOf("-i") + 1];
  assert.match(snapshot, /[a-f0-9-]{36}\.snapshot$/);
  assert.deepEqual(await readFile(snapshot), await readFile(file));
  abort.abort();
  await assert.rejects(work, /abort/i);
  assert.equal(fake.last.closed, true);
  assert.deepEqual(await files(), []);
});

test("preload picker and drag submit serial successes around a rejected file, reporting each item", async t => {
  const root = await tempDirectory("音频选取 ");
  const ui = path.resolve(__dirname, "../dist/ui/index.html");
  const senderFrame = { url: require("node:url").pathToFileURL(ui).href }, handlers = new Map(), items = [];
  const sender = { mainFrame: senderFrame, send: (event, id, item) => { if (event === "sample-progress") items.push(item); } };
  const files = [tone(root, "mp3"), path.join(root, "坏.wav"), tone(root, "flac")];
  await writeFile(files[1], "bad");
  let desktop, installProjects, shutdown;
  const electron = {
    app: { getPath: () => root, isPackaged: false }, protocol: { handle() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    contextBridge: { exposeInMainWorld: (_, api) => { desktop = api; } },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)({ sender, senderFrame }, ...args) },
    dialog: { showOpenDialog: async (_, opts) => {
      assert.ok(opts.properties.includes("multiSelections"));
      return { filePaths: files };
    } },
    webUtils: { getPathForFile: f => f.name },
  };
  t.after(async () => { await shutdown?.(); await rm(root, { recursive: true, force: true }); });
  const Module = require("node:module"), original = Module._load;
  try {
    Module._load = function (name, ...args) { return name === "electron" ? electron : original.call(this, name, ...args); };
    ({ installProjects } = require("../dist/project-ipc.js"));
    require("../dist/preload.js");
  } finally { Module._load = original; }
  shutdown = installProjects(() => ({ isDestroyed: () => false, webContents: sender }), ui);
  const task = randomUUID();
  for (const drag of [false, true]) {
    items.length = 0;
    const rev = (await desktop.summary(task)).revision;
    if (drag) await desktop.dropAudioSample(task, files.map(name => ({ name })), null, 1, rev);
    else await desktop.importSample(task, null, 1, rev);
    assert.deepEqual(items.map(i => i.status), ["导入中","已导入","导入中","失败","导入中","已导入"]);
    assert.equal((await desktop.summary(task)).revision, rev + 2);
  }
});
