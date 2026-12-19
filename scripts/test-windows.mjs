// TAP summaries alone cannot distinguish a removed critical test from a pass.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { readFileSync } from "node:fs";

assert.equal(process.platform, "win32");
assert.equal(process.arch, "x64");
const binary = process.env.HME_BINARY;
assert.ok(path.isAbsolute(binary));
function run(cwd, command, args, encoding = "utf8") {
  const result = spawnSync(command, args, { cwd, encoding, stdio: ["ignore", "pipe", "inherit"], maxBuffer: 32 << 20 });
  if (encoding) process.stdout.write(result.stdout || "");
  if (result.error) throw result.error;
  assert.equal(result.status, 0, command);
  return result.stdout;
}
const rust = run("music_engine", "cargo", ["test", "--locked"]);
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
assert.deepEqual(run(".", binary, ["audio-snapshot", sample, "16777216"], null), readFileSync(sample));
function tests(cwd, files, required, pattern) {
  const tap = run(cwd, process.execPath, [
    ...(cwd === "music_integration" ? ["--import", "tsx"] : []),
    "--test", "--test-concurrency=1", "--test-reporter=tap",
    ...(pattern ? ["--test-name-pattern=" + pattern] : []), ...files,
  ]);
  for (const field of ["fail", "cancelled", "skipped", "todo"])
    assert.ok(tap.split(/\r?\n/).includes("# " + field + " 0"), field);
  const passed = tap.split(/\r?\n/).filter(line => /^ok \d+ - /.test(line) && !/# (SKIP|TODO)/i.test(line));
  for (const name of required) assert.ok(passed.some(line => line.includes(name)), name);
}
tests("music_integration", ["tests/v35-audio-reading.test.ts", "tests/v38-amt-precision.test.ts"],
  ["audio snapshots bind authorization", "Phase 1A stem quota"], "^(audio snapshots bind authorization|Phase 1A stem quota)");
tests("music_integration", ["tests/midi-io.test.ts", "tests/midi-import.test.ts", "tests/midi-reference.test.ts"],
  ["SMF benchmark parses all 146", "V2 stdio on real Lite: 节拍练习.mid", "节拍练习 MIDI-only"]);
tests("music_integration", ["tests/midi-staging.test.ts"], ["private MIDI snapshot rejects aliases"]);
tests("music_desktop", ["tests/score.test.cjs"], ["MusicXML 3.1", "146 bars"]);
tests("music_desktop", ["tests/score-print.test.cjs"], ["Electron prints isolated A4 scores"]);
tests("music_desktop", ["tests/sample-import.test.cjs"], [
  "four real decoders", "sample snapshot denies", "no FFmpeg still imports", "cancel waits for FFmpeg close",
]);
tests("music_desktop", ["tests/delivery.test.cjs"], [
  "four presets preserve raw float WAV", "96 kHz project", "job cancellation", "selected Returns retain",
], "^(four presets preserve|96 kHz project|job cancellation|selected Returns retain)");
tests("music_desktop", ["tests/window.test.cjs"], ["top bar rename supports undo and redo"], "^Offline example opens");
tests("music_desktop", ["tests/backend-exports.test.cjs"],
  ["portable MP3 uses", "MP3 separates", "MP3 removes"], "^(portable MP3 uses|MP3 separates|MP3 removes)");
tests("music_desktop", ["tests/native-audio.test.cjs", "tests/midi-import.test.cjs", "tests/midi-reference.test.cjs",
  "tests/model-connection.test.cjs", "tests/batch3-sounds.test.cjs"], [
  "FFmpeg enforces duration", "stdout overflow kills the child, and cancellation waits for process exit",
  "Desktop stages private MIDI", "节拍练习 MIDI reference reopens", "concurrent provider updates",
  "shared import, rename", "same-task import aborts ACTIVE",
]);
tests("music_desktop", ["tests/eq-curve.test.cjs", "tests/mixer-ipc.test.cjs", "tests/mix-evidence.test.cjs",
  "tests/mixer.test.cjs"], [
  "EQ responses match Rust", "preload routes mixer edits", "objective audit admits only physical fields",
  "complete mixer diff", "mix alignment attenuates", "mixer preserves FX chains", "legacy 1.0 reopens",
  "dedicated mix worker", "mix preflight cancels", "mix publication freezes", "indexed FX edits",
  "mono of the current render", "file-backed PCM16 mono", "channel strips receive offline stem loudness",
]);
tests("music_desktop", ["tests/batch5a.test.cjs"],
  ["nested mix validation precedes track creation", "title changes use candidate history", "desktop rename fences"],
  "^(nested mix validation precedes track creation|title changes use candidate history|desktop rename fences)");
tests("music_desktop", ["tests/skill-resources.test.cjs"],
  ["all six skill releases", "release skills match the pinned source", "packaging rejects missing, unexpected, nested and modified inputs"]);
console.log("PASS Windows 10A: all critical checks present and zero skipped");
