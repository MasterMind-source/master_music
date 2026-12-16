const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } = require("node:fs/promises");
const { COPYFILE_FICLONE } = require("node:fs").constants;
const tempDirectory = require("./fixtures/temp-directory.cjs");
const path = require("node:path");
const { midiImportFixture } = require("./fixtures/midi-import.cjs");

test("Desktop stages private MIDI, fences previews and replays only a lost response", async t => {
  const { openTask } = await import("../build/runtime/session.mjs");
  const root = await tempDirectory("desktop-midi-");
  const taskRoot = path.join(root, "task");
  const staging = path.join(taskRoot, ".midi-staging");
  const source = path.join(root, "源文件.MIDI");
  const runtime = path.join(root, "runtime");
  const evidence = path.join(root, "midi-requests.jsonl");
  const bindings = path.join(root, "bindings.jsonl");
  let task;
  t.after(async () => {
    try { await task?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  await mkdir(runtime);
  const built = path.resolve(__dirname, "../build/runtime");
  for (const file of [process.platform === "win32" ? "music-engine.exe" : "music-engine", "FluidR3_GM.sf2"])
    await copyFile(path.join(built, file), path.join(runtime, file), COPYFILE_FICLONE);
  // Interpose only the test transport. The real server commits the first
  // write, then the proxy replaces that one reply with a deadline error.
  await writeFile(path.join(runtime, "mcp.mjs"), `
    import { spawn } from "node:child_process";
    import { appendFileSync } from "node:fs";
    import { createInterface } from "node:readline";
    const child = spawn(process.execPath, [${JSON.stringify(path.join(built, "mcp.mjs"))}, ...process.argv.slice(2)],
      { stdio: ["pipe", "pipe", "inherit"] });
    let firstImport;
    createInterface({ input: process.stdin }).on("line", line => {
      const request = JSON.parse(line), args = request.params?.arguments;
      if (request.params?.name === "music_arrange" && ["preview_midi", "import_midi"].includes(args?.action)) {
        appendFileSync(${JSON.stringify(evidence)}, JSON.stringify(args) + "\\n");
        if (args.action === "import_midi") {
          firstImport ??= request.id;
          appendFileSync(${JSON.stringify(bindings)}, JSON.stringify(request.params._meta.desktop) + "\\n");
        }
      }
      child.stdin.write(line + "\\n");
    }).on("close", () => child.stdin.end());
    createInterface({ input: child.stdout }).on("line", line => {
      const reply = JSON.parse(line);
      if (firstImport !== undefined && reply.id === firstImport && !reply.result?.isError) {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: reply.id,
          error: { code: -32000, message: "MCP request deadline exceeded: tools/call" } }) + "\\n");
      } else process.stdout.write(line + "\\n");
    });
    process.on("SIGTERM", () => child.kill("SIGTERM"));
    child.on("exit", code => process.exit(code ?? 0));
  `);
  const data = midiImportFixture();
  await writeFile(source, data);
  task = await openTask(taskRoot, runtime, process.execPath);
  const { preview } = await task.stageMidi(source);
  const ref = preview.staged_ref;
  assert.equal(preview.source_sha256, createHash("sha256").update(data).digest("hex"));
  assert.deepEqual(await readFile(path.join(staging, ref + ".mid")), data);
  if (process.platform !== "win32") {
    assert.equal((await stat(staging)).mode & 0o777, 0o700);
    assert.equal((await stat(path.join(staging, ref + ".mid"))).mode & 0o777, 0o600);
  } else {
    const assertPrivateAcl = require("./fixtures/private-acl.cjs");
    assertPrivateAcl(staging);
    assertPrivateAcl(path.join(staging, ref + ".mid"));
  }
  assert.equal(preview.logical_tracks[0].instrument.preset_id, "sf2.b0.p0");
  assert.equal(preview.logical_tracks[0].instrument.label, "Yamaha Grand Piano");
  assert.equal(preview.logical_tracks[1].instrument.preset_id, "sf2.b128.p0");
  assert.deepEqual(preview.track_indexes, [0, 1]);
  const options = { track_indexes: [0], timeline_policy: "apply", trim_leading_silence: true };
  const selected = await task.previewMidi(ref, options);
  assert.notEqual(selected.preview_id, preview.preview_id);
  await assert.rejects(task.commitMidi(ref, preview.preview_id), /midi_preview_expired/);
  const imported = await task.commitMidi(ref, selected.preview_id);
  assert.equal(imported.status, "succeeded");
  assert.deepEqual(await readdir(staging), []);
  const requests = (await readFile(evidence, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(requests.map(request => request.action), ["preview_midi", "preview_midi", "import_midi", "import_midi"]);
  assert.deepEqual(requests[2], requests[3], "lost response replays the exact request");
  const [first, retry] = (await readFile(bindings, "utf8")).trim().split("\n").map(JSON.parse);
  assert.deepEqual(first, retry);
  assert.equal(first.operation_id, requests[2].import_id);
  assert.ok(first.task_id && first.session_generation);
  assert.equal(first.project_revision, selected.expected_revision);
  assert.ok(Number.isSafeInteger(first.engine_revision));
  for (const request of requests) {
    assert.equal(request.staged_ref, ref);
    assert.equal(request.source_sha256, preview.source_sha256);
    assert.ok(!JSON.stringify(request).includes(source));
    assert.ok(Object.keys(request).every(key => [
      "action", "operation_id", "session_id", "expected_revision", "staged_ref", "source_sha256",
      "import_id", "preview_id", "track_indexes", "timeline_policy", "trim_leading_silence",
    ].includes(key)));
  }
  const summary = await task.summary();
  assert.deepEqual(summary.tracks.map(track => track.track_id), imported.track_ids);
  assert.deepEqual([summary.timeline.bpm, summary.timeline.numerator, summary.timeline.denominator], [100, 7, 8]);
  assert.equal(task.getSyncState().diskReopenRequired, true);
  const persisted = () => readFile(path.join(taskRoot, "music_invariants.json"), "utf8").then(JSON.parse);
  assert.equal((await persisted()).disk_reopen_required, true);
  await assert.rejects(task.saveProject(), /recovery_required/);
  const disk = await task.reopen();
  assert.deepEqual(disk.tracks.map(t => t.track_id), imported.track_ids);
  assert.equal(task.getSyncState().diskReopenRequired, false);
  assert.equal((await persisted()).disk_reopen_required, undefined);
  await task.saveProject();
  const tracks = await task.clips(imported.track_ids[0]);
  assert.equal(tracks.clips[0].notes[0].start, 0);
  assert.equal(tracks.clips[0].notes[1].start, 88);
  await assert.rejects(task.commitMidi(ref, selected.preview_id), /midi_preview_expired/);

  const nonempty = await task.stageMidi(source);
  const locked = await task.previewMidi(nonempty.preview.staged_ref, options);
  assert.equal(locked.timeline_policy, "keep");
  assert.equal(locked.project_track_count, 1);
  await task.discardMidi(nonempty.preview.staged_ref);
  assert.deepEqual(await readdir(staging), []);
  await task.stageMidi(source);
  await task.close();
  task = undefined;
  assert.deepEqual(await readdir(staging), []);
  assert.deepEqual(await readFile(source), data);
});
