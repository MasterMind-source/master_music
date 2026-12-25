// TAP summaries alone cannot distinguish a removed critical test from a pass.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { readFileSync } from "node:fs";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
const binary = process.env.HME_BINARY;
assert.ok(path.isAbsolute(binary));
async function run(cwd, command, args, encoding = "utf8") {
  const label = [cwd, path.basename(command), ...args].join(" ");
  console.log("[10A] Starting", label);
  const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
  // Stream progress while retaining the full TAP/Rust evidence for the gates.
  // The audio-snapshot probe emits binary data and must stay out of the log.
  const chunks = [];
  let bytes = 0;
  child.stdout.on("data", chunk => {
    bytes += chunk.length;
    if (bytes <= 32 << 20) chunks.push(chunk);
    if (encoding) process.stdout.write(chunk);
  });
  const minutes = command === "cargo" ? 25 : 10;
  try {
    const [status] = await once(child, "close", { signal: AbortSignal.timeout(minutes * 60_000) });
    assert.equal(status, 0, label);
  } catch (error) {
    if (error.name !== "AbortError") throw error;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { timeout: 5000, stdio: "inherit" });
      child.kill("SIGKILL");
    }
    child.stdout.destroy();
    child.unref();
    throw Error(`[10A] Timed out after ${minutes} minutes: ${label}`, { cause: error });
  }
  assert.ok(bytes <= 32 << 20, "10A output exceeded 32 MiB");
  const output = Buffer.concat(chunks);
  return encoding ? output.toString(encoding) : output;
}
const rust = await run("music_engine", "cargo", ["test", "--locked"]);
assert.match(rust, /test result: ok\./);
assert.doesNotMatch(rust, /[1-9]\d* (ignored|filtered out)|\.\.\. ignored/);
for (const name of [
  "state::windows::tests::chinese_path_writer_lock_excludes_and_releases",
  "state::windows::tests::atomic_publish_preserves_open_readers",
  "state::windows::tests::audio_snapshot_rejects_reparse_points_and_hard_links",
  "snapshot_cli_reads_the_selected_file_and_checks_size",
  "candidate_title_respects_global_freeze_roundtrips_and_opens_in_v022",
  "unselected_key_changes_envelope_but_zero_crosstalk_on_dry_sends_and_nested_returns",
  "three_minute_mix_with_eq_reverb_and_master_limiter_fits_work_budget",
  "mixed_pack_preview_render_midi_save_and_open",
  "sound_roots_header_checks_and_loop_validation_precede_publication",
]) assert.ok(rust.includes("test " + name + " ... ok"), name);

const sample = path.resolve("music_integration/tests/fixtures/节拍练习.mid");
assert.deepEqual(await run(".", binary, ["audio-snapshot", sample, "16777216"], null), readFileSync(sample));
async function tests(cwd, files, required, pattern) {
  const tap = await run(cwd, process.execPath, [
    ...(cwd === "music_integration" ? ["--import", "tsx"] : []),
    "--test", "--test-concurrency=1", "--test-reporter=tap",
    ...(pattern ? ["--test-name-pattern=" + pattern] : []), ...files,
  ]);
  for (const field of ["fail", "cancelled", "skipped", "todo"])
    assert.ok(tap.split(/\r?\n/).includes("# " + field + " 0"), field);
  const passed = tap.split(/\r?\n/).filter(line => /^ok \d+ - /.test(line) && !/# (SKIP|TODO)/i.test(line));
  for (const name of required) assert.ok(passed.some(line => line.includes(name)), name);
}
await tests("music_integration", ["tests/v35-audio-reading.test.ts", "tests/v38-amt-precision.test.ts"],
  ["audio snapshots bind authorization", "Phase 1A stem quota"], "^(audio snapshots bind authorization|Phase 1A stem quota)");
await tests("music_integration", ["tests/midi-io.test.ts", "tests/midi-import.test.ts", "tests/midi-reference.test.ts"],
  ["SMF benchmark parses all 146", "V2 stdio on real Lite: 节拍练习.mid", "节拍练习 MIDI-only"]);
await tests("music_integration", ["tests/midi-staging.test.ts"], ["private MIDI snapshot rejects aliases"]);
await tests("music_desktop", ["tests/score.test.cjs"], ["MusicXML 3.1", "146 bars"]);
await tests("music_desktop", ["tests/score-print.test.cjs"], ["Electron prints isolated A4 scores"]);
await tests("music_desktop", ["tests/sample-import.test.cjs"], [
  "four real decoders", "sample snapshot denies", "no FFmpeg still imports", "cancel waits for FFmpeg close",
]);
await tests("music_desktop", ["tests/delivery.test.cjs"], [
  "four presets preserve raw float WAV", "96 kHz project", "job cancellation", "selected Returns retain",
], "^(four presets preserve|96 kHz project|job cancellation|selected Returns retain)");
await tests("music_desktop", ["tests/window.test.cjs"], ["top bar rename supports undo and redo"], "^Offline example opens");
await tests("music_desktop", ["tests/backend-exports.test.cjs"],
  ["portable MP3 uses", "MP3 separates", "MP3 removes"], "^(portable MP3 uses|MP3 separates|MP3 removes)");
await tests("music_desktop", ["tests/native-audio.test.cjs", "tests/midi-import.test.cjs", "tests/midi-reference.test.cjs",
  "tests/model-connection.test.cjs", "tests/batch3-sounds.test.cjs"], [
  "FFmpeg enforces duration", "stdout overflow kills the child, and cancellation waits for process exit",
  "Desktop stages private MIDI", "节拍练习 MIDI reference reopens", "concurrent provider updates",
  "shared import, rename", "same-task import aborts ACTIVE",
]);
await tests("music_desktop", ["tests/eq-curve.test.cjs", "tests/mixer-ipc.test.cjs", "tests/mix-evidence.test.cjs",
  "tests/mixer.test.cjs"], [
  "EQ responses match Rust", "preload routes mixer edits", "objective audit admits only physical fields",
  "complete mixer diff", "mix alignment attenuates", "mixer preserves FX chains", "legacy 1.0 reopens",
  "dedicated mix worker", "mix preflight cancels", "mix publication freezes", "indexed FX edits",
  "mono of the current render", "file-backed PCM16 mono", "channel strips receive offline stem loudness",
]);
await tests("music_desktop", ["tests/batch5a.test.cjs"],
  ["nested mix validation precedes track creation", "title changes use candidate history", "desktop rename fences"],
  "^(nested mix validation precedes track creation|title changes use candidate history|desktop rename fences)");
await tests("music_desktop", ["tests/skill-resources.test.cjs"],
  ["all six skill releases", "release skills match the pinned source", "packaging rejects missing, unexpected, nested and modified inputs"]);
console.log("PASS Windows 10A: all critical checks present and zero skipped");
