import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { SectionChunkPlanner, SECTION_REUSE_GUIDANCE } from "../packages/music-domain/src/section-planner.ts";
import { closedToolTurn, compactToolPayload, emptyUsage, foldHistoricalToolMessages } from "../packages/pi-core/src/context-optimizer.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { checkLockedScopeViolation, createMusicToolExecutor } from "../packages/pi-core/src/v2-tools-contract.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { assertIsolatedEnvironment, assertIsolatedPath } from "../packages/runtime-core/src/security.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";

test("V2.3a locks nested batch writes, uses MIDI event positions, and matches half-open structural windows", () => {
  const memory = new MusicInvariantsMemory();
  memory.updateTimeline({ numerator: 6, denominator: 8 });
  memory.registerTrackRole("trk-d", "drums").registerTrackRole("trk-l", "lead");
  memory.lockScope({ target: "Lead", start_bar: 2, end_bar: 3 });
  const edit = { action: "edit_midi", track_id: "trk-l", start_bar: 0, end_bar: 1,
    notes: [{ start: 0, length: 1 }], cc: [{ beat: 6 }] };
  assert.equal(checkLockedScopeViolation(memory, "music_batch", { steps: [
    { tool: "music_batch", args: { steps: [{ name: "music_arrange", arguments: edit }] } },
  ] })?.target, "trk-l");
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", {
    ...edit, cc: [{ beat: 9 }], notes: [{ start: 5.5, length: 1 }],
  })?.blocked, true);
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", { ...edit, cc: [{ beat: 9 }] }), undefined);
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", {
    action: "copy_section", src_start_bar: 2, src_end_bar: 2.5, dst_start_bar: 1.5,
  }), undefined);
  const drum = { action: "apply_transition", kind: "drum_fill", boundary_bar: 3 };
  for (const track_ids of [undefined, []]) {
    assert.equal(checkLockedScopeViolation(memory, "music_arrange", { ...drum, track_ids }), undefined);
  }
  memory.lockScope({ target: "trk-d", start_bar: 3, end_bar: 3.25 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", drum), undefined);
  const crash = { ...drum, kind: "cymbal_crash" };
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", crash)?.end_bar, 10 / 3);
  memory.clearLocks();
  memory.lockScope({ target: "trk-d", start_bar: 3.5, end_bar: 4 });
  assert.equal(checkLockedScopeViolation(memory, "music_arrange", crash), undefined);
});

function harness(memory = new MusicInvariantsMemory()) {
  const execute = createMusicToolExecutor(memory);
  let index = 0;
  const call = (tool: string, operation: CapabilityRequest["operation"], params: Record<string, unknown>, body: Record<string, unknown>, status: CapabilityResponse["status"] = "succeeded", id = String(++index)) =>
    execute(tool, params, { operation, operation_id: id, input: params }, async () => ({ status, operation_id: id, operationId: id, summary: status, result: body }));
  return { execute, call, memory };
}

test("V2.3a shared reducer advances MIDI and batch chords, deduplicates results and binds evidence", async () => {
  const { call, memory } = harness();
  const sections = [{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 },
    { id: "later", name: "Later", start_bar: 4, end_bar: 8 }];
  const audit = { session_id: "project", revision: 1, flag_codes: [], per_section: sections };
  const auditParams = { mode: "form_audit" };
  await call("music_arrange", "arrange", { action: "setup_from_blueprint" }, { session_id: "project", revision: 1,
    blueprint: { total_bars: 8, form_id: "form", anchor_section_id: "anchor", sections } });
  await call("music_analyze", "analyze", auditParams, { ...audit, per_section: [] });
  await call("music_analyze", "analyze", auditParams, audit);
  assert.equal(memory.snapshot().song_stage, "blueprint_loaded");
  assert.equal(memory.snapshot().audit_revision, undefined);
  const edit = { action: "edit_midi", track_id: "lead", notes: [{ start: 0, length: 1 }] };
  await call("music_arrange", "arrange", edit, { revision: 2 }, "succeeded", "edit");
  assert.equal(memory.snapshot().song_stage, "anchor_drafted");
  const chords = { op: "music_arrange", action: "expand_chords", track_id: "piano", start_bar: 4, end_bar: 8, chords: ["C", "F"] };
  await call("music_batch", "batch", { steps: [chords] }, { revision: 3, steps: [{ index: 0, response: { generated_notes: 8 } }] });
  assert.deepEqual(memory.snapshot().sections.map((s) => s.status), ["drafted", "drafted"]);
  const transition = { action: "apply_transition", kind: "drum_fill", boundary_bar: 4 };
  await call("music_arrange", "arrange", transition, { revision: 4, transition_id: "tr-1" });
  await call("music_analyze", "analyze", auditParams, { ...audit, revision: 4 });
  await call("music_audition_render", "audition_render", { action: "export_wav" }, {
    revision: 4, artifact: "artifacts/song.wav", sha256: "abc", non_silent: true,
  });
  assert.equal(memory.snapshot().song_stage, "locked_export");
  assert.equal(memory.snapshot().audit_revision, 4);
  assert.equal(memory.snapshot().export_revision, 4);
  await call("music_arrange", "arrange", transition, { revision: 4, transition_id: "tr-1", idempotent_hit: true });
  await call("music_arrange", "arrange", edit, { revision: 2 }, "succeeded", "edit");
  assert.deepEqual(memory.snapshot().transition_ids, ["tr-1"]);
  assert.equal(memory.snapshot().audit_revision, 4);
  await call("music_arrange", "arrange", edit, { revision: 5 });
  assert.equal(memory.snapshot().song_stage, "form_audit_required");
  assert.equal(memory.snapshot().audit_revision, undefined);
  assert.equal(memory.snapshot().export_revision, undefined);
  await call("music_analyze", "analyze", auditParams, { ...audit, revision: 4 });
  assert.equal(memory.snapshot().revision, 5);
  assert.equal(memory.snapshot().audit_revision, undefined);
  assert.match(SECTION_REUSE_GUIDANCE, /accompaniment track_ids.*exclude the Lead.*unchanged/u);
  assert.ok(new SectionChunkPlanner(8, sections).nextRecommendedChunk());
});

test("V2.3a partial failure and timeout require a current unscoped summary before another write", async () => {
  const { call, execute, memory } = harness();
  await call("music_inspect", "inspect_view", {}, { session_id: "project", revision: 3, tracks: [] });
  const outcome = await call("music_batch", "batch", { steps: [] }, { partial_failure: true, revision: 4, recovery_hint: "inspect" });
  assert.equal(outcome.status, "partial_failure");
  let writes = 0;
  const write = () => execute("music_mix", {}, { operation: "mix", operation_id: "mix" }, async () => {
    writes++;
    throw new Error("MCP request deadline exceeded: tools/call");
  });
  assert.equal((await write()).error_code, "recovery_required");
  assert.equal(writes, 0);
  for (const [params, body] of [
    [{ view: "track_detail" }, { session_id: "project", revision: 4, tracks: [] }],
    [{ track_id: "t1" }, { session_id: "project", revision: 4, tracks: [] }],
    [{ view: "summary", track_ids: ["t1"], include_clips: true },
      { session_id: "project", revision: 4, tracks: [{ track_id: "t1", clips: [] }] }],
    [{ view: "summary", track_name: "Piano" }, { session_id: "project", revision: 4, tracks: [] }],
    [{}, { session_id: "another", revision: 4, tracks: [] }],
    [{}, { session_id: "project", revision: 2, tracks: [] }],
    [{}, { session_id: "project", tracks: [] }],
  ] as const) {
    await call("music_inspect", "inspect_view", params, body);
    assert.equal(memory.snapshot().recovery_required, true);
  }
  assert.equal((await write()).error_code, "recovery_required");
  assert.equal(writes, 0);
  await call("music_inspect", "inspect_view", { view: "summary", include_clips: true },
    { session_id: "project", revision: 4, tracks: [] });
  assert.equal(memory.snapshot().recovery_required, undefined);
  assert.equal((await write()).error_code, "timeout");
  assert.equal((await write()).error_code, "recovery_required");
  assert.equal(writes, 1);
});

test("V2.3a memory orders concurrent saves and retains recoverable corrupt snapshots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "v23a-memory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "memory.json");
  const memory = new MusicInvariantsMemory();
  memory.bindSession("project", 2);
  memory.setSections([{ name: "A", start_bar: 0, end_bar: 4, status: "drafted" }]);
  memory.lockSection("A");
  const locked = memory.saveToFile(file);
  memory.clearLocks();
  await Promise.all([locked, memory.saveToFile(file), memory.saveToFile(file)]);
  const restored = await MusicInvariantsMemory.loadFromFile(file);
  assert.equal(restored.snapshot().sections[0]?.status, "drafted");
  assert.equal(restored.snapshot().revision, 2);
  assert.equal(restored.bindSession("different", 3), false);
  assert.equal(restored.bindSession("project", 1), false);
  const damaged = (await readFile(file, "utf8")).replace('"bpm": 120', '"bpm": 125');
  await writeFile(file, damaged);
  const recovering = await MusicInvariantsMemory.loadFromFile(file);
  assert.equal(recovering.snapshot().snapshot_corrupt, true);
  assert.equal(recovering.snapshot().recovery_required, true);
  await recovering.saveToFile(file);
  const archive = (await readdir(dir)).find((name) => name.startsWith("memory.json.corrupt."));
  assert.ok(archive);
  assert.equal(await readFile(join(dir, archive), "utf8"), damaged);
  assert.equal((await MusicInvariantsMemory.loadFromFile(file)).snapshot().recovery_required, true);
});

test("V2.3a historical Pi calls fold arguments and details while inspect and event facts stay bounded", () => {
  const notes = Array.from({ length: 400 }, () => ({ pitch: 60, length: 1, start: 0, velocity: 90 }));
  const cc = Array.from({ length: 400 }, () => ({ beat: 0, controller: 11, value: 110 }));
  const args = { action: "edit_midi", track_id: "lead", start_bar: 8, notes, cc };
  const block = (name: string, id: string, args: object) => ({ type: "toolCall", name, id, arguments: args });
  const resultFor = (toolName: string, toolCallId: string) => ({
    role: "toolResult", toolName, toolCallId, content: [{ type: "text", text: '{"status":"succeeded","revision":2}' }],
    details: { track_id: "lead", notes, cc },
  });
  const user = { role: "user", content: "Arrange" };
  const old = { role: "assistant", content: [
    block("music_arrange", "old", args), block("music_edit_midi", "legacy", { notes, cc }),
  ] };
  const pending = { role: "assistant", content: [
    block("music_arrange", "recent", { notes }), block("music_arrange", "pending", { notes }),
  ] };
  const messages = [user, old, resultFor("music_arrange", "old"), resultFor("music_edit_midi", "legacy"),
    { role: "assistant", stopReason: "stop", content: "Done" }, user, pending, resultFor("music_arrange", "recent")];
  const result = foldHistoricalToolMessages(messages, { keepRecentToolTurns: 1 });
  const tools = result.messages[1].content;
  assert.deepEqual(tools[0].arguments, { historical_summary: true, op: "music_arrange",
    action: "edit_midi", track_id: "lead", start_bar: 8, notes_count: 400, cc_count: 400,
    status: "succeeded", revision: 2, submitted_beat_range: { start: 0, end: 1 } });
  assert.deepEqual(tools[1].arguments, { notes_count: 400, cc_count: 400 });
  assert.deepEqual(result.messages[1].usage, emptyUsage());
  assert.deepEqual(result.messages[2].details, JSON.parse(result.messages[2].content[0].text));
  assert.equal(result.messages[2].details.notes_count, 400);
  assert.deepEqual(result.messages.slice(5), messages.slice(5));
  assert.equal(old.content[0]!.arguments, args);
  assert.equal(closedToolTurn([...messages.slice(5), messages[4]!]), undefined);
  const inspect = compactToolPayload("music_inspect", { tracks: [{ track_id: "lead", notes, cc }], revision: 2 }) as any;
  assert.equal(inspect.tracks[0].track_id, "lead");
  assert.equal(inspect.tracks[0].notes_count, 400);
  assert.ok(inspect.tracks[0].notes.length < 20);
  const runtime = new RuntimeEngine("t", "s", "b", { maxSteps: 100, maxRemediation: 1, allowedTools: [] });
  for (let index = 0; index < 64; index++) runtime.emit("task_progress", "ACTIVE", { message: `${index} ${"event".repeat(200)}` });
  const facts = runtime.projectWorkingMemory().facts;
  assert.ok(facts.length <= 16 && facts.every((fact) => fact.length <= 160));
  assert.match(facts.at(-1)!, /^63 /u);
});

test("V2.3a real path validation catches symlink escapes before Pi loading and trace writes", async (t) => {
  const fixtureRoot = join(process.cwd(), "build");
  const root = await mkdtemp(join(fixtureRoot, "v23a-root-"));
  const outside = await mkdtemp(join(fixtureRoot, "v23a-outside-"));
  t.after(() => Promise.all([root, outside].map((dir) => rm(dir, { recursive: true, force: true }))));
  await symlink(outside, join(root, "traces"), "dir");
  assert.throws(() => assertIsolatedPath(root, join(root, "traces", "missing.json")), /symlink/u);
  await assert.rejects(new ExecutionTracer("test").save(root), /symlink/u);
  assert.deepEqual(await readdir(outside), []);
  const env = { HOME: root, XDG_CONFIG_HOME: join(root, "traces"), XDG_DATA_HOME: root,
    XDG_STATE_HOME: root, XDG_CACHE_HOME: root, PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: root };
  assert.throws(() => assertIsolatedEnvironment(root, env), /XDG_CONFIG_HOME/u);
  const old = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = outside;
    await assert.rejects(createRealPiSession(root), /isolation:/u);
    assert.deepEqual(await readdir(root), ["traces"]);
  } finally {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
  }
});

test("partial write evidence survives the initial MIDI and batch receipt projection", () => {
  const failed = { status: "succeeded", action: "edit_midi", partial_write: true, writeState: "unknown" };
  const midi = compactToolPayload("music_arrange", failed);
  assert.equal(midi.partial_write, true);
  assert.equal(midi.writeState, "unknown");
  const batch = compactToolPayload("music_batch", { status: "succeeded", steps: [{ index: 0, response: failed }] });
  assert.equal((batch.steps as Record<string, unknown>[])[0]!.partial_write, true);
});

test("nested batch completion requires unique step indexes at each depth and respects injected recovery", () => {
  const steps = [{ tool: "music_batch", arguments: { steps: [{ op: "music_arrange" }, { op: "music_mix" }] } }];
  const call = { role: "assistant", content: [{ type: "toolCall", name: "music_batch", id: "batch", arguments: { steps } }] };
  const turn = (completed_step_indexes: number[], extra = {}) => [
    { role: "user", content: "Mix" }, call,
    { role: "toolResult", toolName: "music_batch", toolCallId: "batch", content: JSON.stringify({
      status: "succeeded", steps: [{ index: 0, response: { status: "succeeded", completed_step_indexes, ...extra } }],
    }) }, { role: "assistant", content: "Done", stopReason: "stop" },
  ];
  const good = turn([1, 0]);
  assert.equal(closedToolTurn(good)?.[0]?.calls[0]?.args.steps, steps);
  for (const indexes of [[1], [0, 0], [1, 2]]) assert.equal(closedToolTurn(turn(indexes)), undefined);
  assert.equal(closedToolTurn(turn([1, 0], { partial_write: true })), undefined);
  assert.equal(closedToolTurn(turn([1, 0], { hostRecovery: true }), { needsRecovery: body => !!body.hostRecovery }), undefined);
  assert.deepEqual(foldHistoricalToolMessages(good, { activeTurn: false, keepRecentToolTurns: 0 }).messages, good);
});
