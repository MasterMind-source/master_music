import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { musicEngineEnv } from "../scripts/music-engine-env.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { checkLockedScopeViolation, resolveMutationBarRange } from "../packages/pi-core/src/lock-guard.ts";
import { createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

const properties = v2ToolSchemas.music_revise.properties as Record<string, any>;
const actions: string[] = properties.action.enum;
const nested = (input: Record<string, unknown>) => ({
  steps: [{ op: "music_batch", steps: [{ tool_name: "music_revise", arguments: input }] }],
});

test("revision schema publishes runtime limits, aliases and nonblank IDs", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.equal(new Set(actions).size, 14);
  for (const key of ["session_id", "track_id", "operation_id", "clip_id"]) {
    assert.equal(properties[key].minLength, 1);
    assert.equal(new RegExp(properties[key].pattern).test("   "), false);
  }
  for (const [key, min, max] of [
    ["swing_ratio", 0, 0.35], ["timing_jitter_beats", 0, 0.15], ["velocity_jitter", 0, 30],
    ["velocity", 1, 127], ["octave_shift", -24, 24], ["lift_semitones", 1, 24], ["steps", 2, 128],
  ] as const) assert.deepEqual([properties[key].minimum, properties[key].maximum], [min, max]);
  assert.equal(properties.velocity.type, "integer");
  assert.equal(properties.swing_ratio.default, 0.16);
  assert.equal(properties.seed.default, 20261201);
  for (const key of ["curve", "step_beats", "min_mud_pitch", "skip_drums", "grid_beats", "strum_beats", "control_changes"])
    assert.ok(properties[key], key);
});

const options: Record<string, Record<string, unknown>> = {
  range_replace: { notes: [] },
  pitch_bend_curve: { pitch_bend_points: [{ position: 0, value: 0 }, { position: 1, value: 400 }] },
  connect_phrase: { breath_after: [] },
  humanize: { shared_pocket: true, strum_beats: 0.01, seed: 0 },
  swing: { swing_ratio: 0.35, grid_beats: 0.25 },
  transpose: { semitones: 3, skip_drums: true },
  demud: { min_mud_pitch: 60, lift_semitones: 7 },
  double_octave: { octave_shift: -24, velocity_scale: 0.7 },
  reharmonize: { chords: ["C"], velocity: 80, channel: 1 },
  cc_envelope: { shape: "linear", step_beats: 1, start_value: 96, end_value: 118 },
  velocity_curve: { shape: "swell" },
  strum: { spread_ms: 10 },
  groove_shift: { shift_beats: 0.1, pitches: [60] },
  vocal_patch: {
    region_id: "take", operation_id: "retune", expected_source_sha256: "a".repeat(64),
    patch: { op: "set", note_overrides: [{ start_frame: 2400, end_frame: 14400, pitch_shift_cents: 100 }] },
  },
};

function revisionExample(action: string, midiRange: Record<string, number>) {
  return { action, ...options[action], ...(action === "vocal_patch" ? {} : midiRange) };
}

test("Pi validates each revision action and rejects unrelated or conflicting options", async () => {
  const module = new URL("../build/pi-v1.7.0/packages/schema/dist/index.js", import.meta.url).href;
  const { compile } = await import(module);
  const { check } = compile(v2ToolSchemas.music_revise);
  const beats = { start_beat: 0, end_beat: 8 };
  const scope = { track_id: "t", expected_revision: 7 };
  assert.deepEqual(Object.keys(options).sort(), [...actions].sort());
  for (const action of actions) {
    const input = { ...scope, ...revisionExample(action, beats) };
    assert.ok(check(input), action);
    assert.equal(check({ ...input, end_sec: 3 }), false);
    assert.equal(check({ ...input, operation_id: " " }), false);
  }
  for (const args of [{ action: "cc_envelope", step_beats: 4, steps: 2 }, { action: "transpose" },
    { action: "strum", spread_beats: 0.1, spread_ms: 1 }, { action: "velocity_curve", curve: "linear" },
    { action: "swing", swing_ratio: 0.36 }, { action: "demud", min_pitch: 54, min_mud_pitch: 55 }])
    assert.equal(check({ ...scope, ...beats, ...args }), false, args.action);
});

test("all 14 edits recheck live role locks on replay and enforce batch restrictions", async () => {
  for (const action of actions) for (const track_id of ["missing", "unresolved"]) {
    const memory = new MusicInvariantsMemory().setRoleMap({ bass1: "bass", melody: "lead", unresolved: "unknown" });
    const execute = createMusicToolExecutor(memory);
    const input = { ...revisionExample(action, { start_bar: 2, end_bar: 3 }), track_id,
      operation_id: "retry-" + action, expected_revision: 7 };
    const request = { operation: "revise" as const, operation_id: "generated", input };
    const first = await execute("music_revise", input, request, async forwarded => {
      assert.equal(forwarded.operation_id, input.operation_id);
      assert.equal(forwarded.expected_revision, 7);
      return { status: "succeeded", operation_id: input.operation_id, operationId: input.operation_id, revision: 8, summary: "ok" };
    });
    assert.equal(first.status, "succeeded");
    memory.lockScope({ target: "lead", start_bar: 2, end_bar: 4 });
    const fail = async () => assert.fail(action + " reached the capability port");
    assert.ok(checkLockedScopeViolation(memory, "music_revise", input)?.blocked, action);
    assert.equal((await execute("music_revise", input, request, fail)).error_code, "locked_scope_violation");
    const batch = nested(input);
    assert.equal((await execute("music_batch", batch, { operation: "batch", input: batch }, fail)).error_code,
      action === "vocal_patch" ? "vocal_tool_not_supported_in_batch" : "locked_scope_violation");
    const restored = MusicInvariantsMemory.fromSnapshot(memory.snapshot());
    assert.ok(checkLockedScopeViolation(restored, "music_batch", batch)?.blocked);
    assert.equal(checkLockedScopeViolation(restored, "music_revise", { ...input, track_id: "bass1" }), undefined);
    const later = { ...input, start_bar: 4, end_bar: 5 };
    if (action === "vocal_patch") {
      assert.throws(() => checkLockedScopeViolation(restored, "music_revise", later), /mixed_time_units/);
    } else {
      assert.equal(checkLockedScopeViolation(restored, "music_revise", later), undefined);
    }
  }
  const memory = new MusicInvariantsMemory().registerTrackRole("lead1", "lead");
  memory.lockScope({ target: "lead1", start_bar: 0, end_bar: 1 });
  const range = { track_id: "unregistered", start_bar: 0, end_bar: 1 };
  assert.equal(checkLockedScopeViolation(memory, "music_revise", range), undefined);
  memory.lockScope({ target: "lead", start_bar: 0, end_bar: 1 });
  assert.ok(checkLockedScopeViolation(memory, "music_midi_range_replace", range)?.blocked);
  memory.registerTrackRole("lead", "lead");
  assert.ok(checkLockedScopeViolation(memory, "music_revise", { ...range, action: "humanize" })?.blocked);
});

test("mixed ranges and empty IDs are rejected before dispatch even without locks", async () => {
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  const fail = async () => assert.fail("malformed request reached the capability port");
  for (const range of [{ start_sec: 0, end_beat: 4 }, { start_beat: 0, end_sec: 2 },
    { start_seconds: 0, end_beat: 4 }, { start_beat: 0, end_seconds: 2 }, { start_bar: 0, end_beat: 4 },
    { start_seconds: 0, end_seconds: 2, start_beat: 0, end_beat: 4 }]) {
    const input = { track_id: "a", action: "humanize", ...range };
    assert.throws(() => resolveMutationBarRange(input, 4, 120), /mixed_time_units/);
    assert.throws(() => checkLockedScopeViolation(memory, "music_revise", input), /mixed_time_units/);
    assert.equal((await execute("music_revise", input, { operation: "revise", input }, fail)).error_code, "mixed_time_units");
    const batch = nested(input);
    assert.equal((await execute("music_batch", batch, { operation: "batch", input: batch }, fail)).error_code, "mixed_time_units");
  }
  for (const key of ["track_id", "clip_id", "operation_id", "session_id"]) {
    const input = { action: "range_replace", track_id: "a", start_bar: 0, end_bar: 1, [key]: "" };
    assert.equal((await execute("music_revise", input, { operation: "revise", input }, fail)).error_category, "invalid_input");
  }
  assert.deepEqual(resolveMutationBarRange({ start_sec: 2, end_sec: 4 }, 4, 120), { startBar: 1, endBar: 2 });
});

test("Agent → stdio MCP → Lite stores explicit ramp spacing and checks locks before replay", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "revise-mcp-"));
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath, args: ["--import", "tsx", "packages/mcp-server/index.ts"], toolProfile: "v2",
    cwd: resolve(import.meta.dirname, "../../music_integration"),
    env: { PATH: "/usr/bin:/bin", ...musicEngineEnv(), WORKSPACE: workspace, HME_AUDIO_BACKEND: "dummy",
      TMPDIR: tmpdir(), CARGO_BUILD_JOBS: "2", RUST_TEST_THREADS: "1", MUSIC_SINGLE_ELECTRON: "1",
      RAYON_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", OMP_THREAD_LIMIT: "1" },
  }));
  t.after(async () => { try { await port.close(); } finally { await rm(workspace, { recursive: true, force: true }); } });
  assert.equal((await port.connect()).length, 10);
  await port.invoke({ operation: "project", operation_id: "create", input: { action: "create", name: "Ramp" } });
  const track = await port.invoke({ operation: "arrange", operation_id: "track", input: { action: "create_track", kind: "midi", name: "A" } });
  const { track_id } = track.result as { track_id: string };
  const input = { track_id, action: "cc_envelope", start_beat: 0, end_beat: 12, controller: 11,
    shape: "linear", step_beats: 4, start_value: 96, end_value: 118, operation_id: "linear", expected_revision: track.revision };
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  const run = () => execute("music_revise", input, { operation: "revise", input, operation_id: "generated" }, req => port.invoke(req));
  const result = await run();
  assert.equal(result.status, "succeeded", JSON.stringify(result));
  memory.lockScope({ target: "lead", start_bar: 0, end_bar: 3 });
  const calls = port.callHistory.length;
  assert.equal((await run()).error_code, "locked_scope_violation");
  for (const role of [undefined, "unknown"]) {
    if (role) memory.registerTrackRole(track_id, role);
    for (const action of actions) {
      const edit = { track_id, ...revisionExample(action, { start_beat: 0, end_beat: 4 }), expected_revision: result.revision };
      const direct = await execute("music_revise", edit, { operation: "revise", input: edit }, req => port.invoke(req));
      assert.equal(direct.error_code, "locked_scope_violation", action);
      const batch = nested(edit);
      const grouped = await execute("music_batch", batch, { operation: "batch", input: batch }, req => port.invoke(req));
      assert.equal(grouped.error_code, action === "vocal_patch" ? "vocal_tool_not_supported_in_batch" : "locked_scope_violation", action);
    }
  }
  assert.equal(port.callHistory.length, calls);
  const read = await port.invoke({ operation: "inspect_view", operation_id: "verify", input: { view: "summary", include_notes: true } });
  assert.equal(read.revision, result.revision);
  assert.deepEqual((read.result as any).tracks[0].cc.map((e: any) => [e.beat, e.value]), [[0, 96], [4, 107], [8, 118]]);
});
