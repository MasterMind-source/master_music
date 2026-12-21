const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { readFile, rm, writeFile } = require("node:fs/promises");
const Module = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const resources = path.resolve(__dirname, "../build/runtime");
const sampleRate = 48000;
const frames = 24000;
const fundamental = 220;
const hop = 240;

function vocalWave() {
  const wav = Buffer.alloc(44 + 2 * frames);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(2 * sampleRate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2 * frames, 40);
  for (let i = 0; i < frames; i++) {
    const phase = 2 * Math.PI * fundamental * i / sampleRate;
    wav.writeInt16LE(Math.round(10000 * Math.sin(phase) + 2500 * Math.sin(2 * phase)), 44 + 2 * i);
  }
  return wav;
}

async function fixture(t) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("vocal-bridge-");
  const source = path.join(root, "voice.wav");
  const wav = vocalWave();
  const open = () => openTask(root, resources, process.execPath);
  let task;
  t.after(async () => {
    try { await task?.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  await writeFile(source, wav);
  task = await open();
  const { track_id, region_id, revision, source: media } = await task.importSample(null, source, 0, (await task.summary()).revision);
  return {
    root, task, wav, media, revision, target: { track_id, region_id },
    async reopen() {
      await task.saveProject();
      await task.close();
      task = undefined;
      task = await open();
      return task;
    },
  };
}

function region(summary, { track_id, region_id }) {
  return summary.tracks.find(track => track.track_id === track_id).audio_regions.find(item => item.region_id === region_id);
}

function playableWave(preview, start, end) {
  assert.equal(preview.sample_rate, sampleRate);
  assert.equal(preview.channels, 1);
  assert.equal(preview.start_frame, start);
  assert.equal(preview.end_frame, end);
  assert.equal(preview.frames, end - start);
  assert.ok(Number.isFinite(preview.dsp_ms) && preview.dsp_ms >= 0);
  const wav = Buffer.from(preview.wav_base64, "base64");
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.readUInt32LE(4), wav.length - 8);
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(20), 3);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), sampleRate);
  assert.equal(wav.readUInt16LE(34), 32);
  assert.equal(wav.toString("ascii", 36, 40), "data");
  assert.equal(wav.readUInt32LE(40), preview.frames * 4);
  assert.equal(wav.length, 44 + preview.frames * 4);
  assert.equal(createHash("sha256").update(wav).digest("hex"), preview.content_sha256);
  return wav;
}

test("desktop analyzes native frames, pages notes and pitch, and isolates candidate read errors", async t => {
  const { task, target, wav, revision } = await fixture(t);
  const before = await task.summary();
  assert.equal(before.vocal_edit_v1, true);
  assert.equal(before.vocal_analysis_v1, true);
  const analysis = await task.vocalAnalyze(target);
  assert.equal(analysis.sample_rate, sampleRate);
  assert.equal(analysis.total_frames, frames);
  assert.equal(analysis.hop_samples, hop);
  assert.equal(analysis.frame_count, frames / hop);
  assert.equal(analysis.note_count, 1);
  assert.equal(analysis.source_sha256, createHash("sha256").update(wav).digest("hex"));

  const query = { ...target, end_frame: frames, max_notes: 1, max_pitch_frames: 3 };
  const first = await task.vocalQuery(query);
  assert.deepEqual(first.pitch_frames.map(frame => frame.start_frame), [0, hop, 2 * hop]);
  const nextPitch = await task.vocalQuery({ ...query, start_frame: 3 * hop });
  assert.deepEqual(nextPitch.pitch_frames.map(frame => frame.start_frame), [3 * hop, 4 * hop, 5 * hop]);
  const full = await task.vocalQuery({ ...query, max_notes: 64, max_pitch_frames: 4096 });
  assert.equal(full.pitch_frames.length, analysis.frame_count);
  assert.ok(Math.abs(full.pitch_frames[20].f0_hz - fundamental) < 5);

  const { txn_id } = await task.beginCandidate();
  const candidate = { ...query, txn_id, candidate_revision: 0 };
  try {
    await assert.rejects(task.vocalQuery({ ...candidate, candidate_revision: 1 }), /stale_candidate_revision/);
    await assert.rejects(task.vocalQuery({ ...candidate, end_frame: frames + 1 }), /invalid_vocal_query/);
    assert.equal((await task.vocalQuery(candidate)).candidate_revision, 0);
    assert.deepEqual(await task.vocalQuery(query), first);
  } finally {
    await task.abortCandidate(txn_id);
  }
  assert.deepEqual(await task.summary(), before);

  const { track_id, region_id } = target;
  const split = await task.edit(track_id, "vocal_patch", { region_id, patch: { op: "split", split_frames: [8000, 16000] } }, revision);
  assert.equal(split.revision, revision + 1);
  assert.equal((await task.vocalAnalyze(target)).note_count, 3);
  const noteStarts = [];
  let start_frame = 0;
  for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
    const page = await task.vocalQuery({ ...query, start_frame, include_pitch_frames: false });
    assert.deepEqual(page.pitch_frames, []);
    assert.equal(page.notes.length, 1);
    assert.equal(page.has_more_notes, pageIndex < 2);
    noteStarts.push(page.notes[0].start_frame);
    start_frame = page.next_note_start_frame;
  }
  assert.deepEqual(noteStarts.slice(1), [8000, 16000]);
  assert.equal(start_frame, null);
});

test("transient drag and dry A/B preview produce playable WAV without changing the project", async t => {
  const { task, target, wav, media, root } = await fixture(t);
  const before = await task.summary();
  const window = {
    ...target, start_frame: 2400, end_frame: 4800,
    vocal_edit: {
      base_sample_rate: sampleRate, algorithm_version: 1, strength: 0, stability: 0, vibrato_preserve: 1,
      note_overrides: [{ start_frame: 0, end_frame: frames, pitch_shift_cents: 400 }],
    },
  };
  const wet = await task.vocalDryPreview(window);
  const dry = await task.vocalDryPreview({ ...window, bypass_edit: true });
  const wetWav = playableWave(wet, window.start_frame, window.end_frame);
  const dryWav = playableWave(dry, window.start_frame, window.end_frame);
  assert.notDeepEqual(wetWav, dryWav);
  assert.equal(dry.dsp_ms, 0);
  for (let i = 0; i < dry.frames; i++) {
    assert.equal(dryWav.readFloatLE(44 + 4 * i), wav.readInt16LE(44 + 2 * (window.start_frame + i)) / 32768);
  }
  assert.deepEqual(await task.summary(), before);
  assert.deepEqual(await readFile(path.join(root, "media", media)), wav);
});

test("manual vocal patch supports every gesture, immediate undo/redo, and reopen", async t => {
  const { task, target, revision, reopen } = await fixture(t);
  const { track_id, region_id } = target;
  let head = revision;
  const patch = async (input, apply = false) => {
    const payload = { region_id, patch: input };
    const result = apply
      ? await task.edit(track_id, "apply", [{ ...payload, op: "vocal_patch", track_id, expected_revision: head }], head)
      : await task.edit(track_id, "vocal_patch", payload, head);
    assert.equal(result.revision, ++head);
    assert.equal(task.getSyncState().revision, head);
    const state = await task.summary();
    assert.equal(state.revision, head);
    assert.deepEqual(result.history_groups, {
      undo_group_ids: state.edit_history.undo_group_ids,
      redo_group_ids: state.edit_history.redo_group_ids,
    });
    const receipt = apply ? result.steps[0] : result;
    assert.equal(receipt.region_id, region_id);
    assert.deepEqual(region(state, target).vocal_edit ?? null, receipt.vocal_edit);
    return receipt.vocal_edit;
  };

  const set = await patch({ op: "set", scale_root: 2, scale_mode: "minor", strength: 0.5 });
  assert.equal(set.base_sample_rate, sampleRate);
  assert.equal(set.scale_mode, "minor");
  assert.equal(set.strength, 0.5);
  const anchors = [{ src_frame: 0, dst_frame: 0 }, { src_frame: 12000, dst_frame: 14000 }, { src_frame: frames, dst_frame: frames }];
  assert.deepEqual((await patch({ op: "warp", warp_anchors: anchors })).warp_anchors, anchors);
  assert.deepEqual((await patch({ op: "split", split_frames: [8000, 16000] }, true)).split_frames, [8000, 16000]);
  const merged = await patch({ op: "merge", merge_ranges: [{ start_frame: 6000, end_frame: 10000 }] });
  assert.deepEqual(merged.split_frames, [16000]);
  assert.deepEqual((await task.regions(track_id)).regions[0].vocal_edit, merged);
  assert.equal(await patch({ op: "reset" }), null);

  const undo = await task.edit(track_id, "undo", [], head);
  assert.equal(undo.revision, ++head);
  assert.deepEqual(region(await task.summary(), target).vocal_edit, merged);
  const redo = await task.edit(track_id, "redo", [], head);
  assert.equal(redo.revision, ++head);
  assert.equal(region(await task.summary(), target).vocal_edit, undefined);
  await task.edit(track_id, "undo", [], head);
  assert.deepEqual(region(await (await reopen()).summary(), target).vocal_edit, merged);
});

test("the MCP tool rejects direct and apply vocal patches from a non-manual caller", async t => {
  const root = await tempDirectory("vocal-bridge-mcp-");
  const integrationRequire = Module.createRequire(path.resolve(__dirname, "../../music_integration/package.json"));
  const { Client } = integrationRequire("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = integrationRequire("@modelcontextprotocol/sdk/client/stdio.js");
  const client = new Client({ name: "vocal-bridge-test", version: "1.0.0" });
  t.after(async () => {
    try { await client.close(); }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(resources, "mcp.mjs")], env: {
    WORKSPACE: root,
    HME_BINARY: path.join(resources, process.platform === "win32" ? "music-engine.exe" : "music-engine"),
    HME_ENGINE_KIND: "lite", HME_AUDIO_BACKEND: "dummy", MUSIC_MCP_TOOL_PROFILE: "v2",
  } }));
  const edit = { region_id: "region-1", patch: { op: "reset" } };
  for (const input of [
    { edit_action: "vocal_patch", ...edit },
    { edit_action: "apply", edit_steps: [{ op: "vocal_patch", ...edit }] },
  ]) {
    const result = await client.callTool({ name: "music_arrange", arguments: {
      action: "desktop_edit", track_id: "trk-1", expected_revision: 0, ...input,
    } });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.error_code, "vocal_patch_manual_only");
  }
});

test("preload routes vocal requests through trusted Main IPC with strict input validation", async t => {
  const profile = await tempDirectory("vocal-bridge-ipc-");
  const source = path.join(profile, "voice.wav");
  const handlers = new Map();
  const ui = path.resolve(__dirname, "../dist/ui/index.html");
  const senderFrame = { url: pathToFileURL(ui).href };
  const sender = { mainFrame: senderFrame, send() {} };
  let desktop, installProjects, shutdown;
  t.after(async () => {
    try { await shutdown?.(); }
    finally { await rm(profile, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const electron = {
    app: { getPath: () => profile, isPackaged: false },
    protocol: { handle() {} },
    dialog: { showOpenDialog: async () => ({ filePaths: [source] }) },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    contextBridge: { exposeInMainWorld: (_, api) => { desktop = api; } },
    ipcRenderer: { invoke: (channel, ...args) => handlers.get(channel)({ sender, senderFrame }, ...args) },
  };
  const load = Module._load;
  try {
    Module._load = function (name, ...args) {
      return name === "electron" ? electron : load.call(this, name, ...args);
    };
    ({ installProjects } = require("../dist/project-ipc.js"));
    require("../dist/preload.js");
  } finally {
    Module._load = load;
  }
  shutdown = installProjects(() => ({ webContents: sender, isDestroyed: () => false }), ui);
  await writeFile(source, vocalWave());
  const id = randomUUID();
  const { track_id, region_id, revision } = await desktop.importSample(id, null, 0, (await desktop.summary(id)).revision);
  const target = { track_id, region_id };
  assert.equal((await desktop.vocalAnalyze(id, target)).sample_rate, sampleRate);
  assert.equal((await desktop.vocalQuery(id, { ...target, max_notes: 1, max_pitch_frames: 1 })).pitch_frames.length, 1);
  const window = { ...target, start_frame: 0, end_frame: 480, bypass_edit: true };
  playableWave(await desktop.vocalDryPreview(id, window), 0, 480);
  await assert.rejects(handlers.get("desktop-project")({ sender, senderFrame: { url: senderFrame.url } }, id, "vocalDryPreview", window), /无效任务/);

  await assert.rejects(desktop.vocalAnalyze(id, { ...target, track_id: " " }), /invalid_vocal_analyze/);
  await assert.rejects(desktop.vocalAnalyze(id, { ...target, fmin_hz: 500, fmax_hz: 100 }), /invalid_vocal_analyze/);
  for (const invalid of [
    { region_id: "" }, { start_frame: -1 }, { start_frame: 2, end_frame: 1 }, { end_frame: 1.5 },
    { max_notes: 65 }, { max_pitch_frames: 4097 }, { txn_id: "candidate" }, { candidate_revision: 0 },
  ]) await assert.rejects(desktop.vocalQuery(id, { ...target, ...invalid }), /invalid_vocal_query/);
  for (const invalid of [{ end_frame: 0 }, { end_frame: 1536001 }, { output_path: "voice.wav" }, { vocal_edit: {} }])
    await assert.rejects(desktop.vocalDryPreview(id, { ...window, ...invalid }), /invalid_vocal_preview_window/);

  const patch = { region_id, patch: { op: "set", strength: 0.5 } };
  await assert.rejects(desktop.edit(id, track_id, "vocal_patch", { ...patch, track_id }, revision), /invalid_vocal_patch/);
  await assert.rejects(desktop.edit(id, track_id, "apply", [
    { ...patch, op: "vocal_patch", patch: { op: "split", split_frames: [-1] } },
  ], revision), /invalid_vocal_patch/);
  assert.equal((await desktop.edit(id, track_id, "vocal_patch", patch, revision)).vocal_edit.strength, 0.5);
});
