import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createMusicToolExecutor, capabilityResultBody } from "../packages/pi-core/src/tool-executor.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import type { CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";

function fixture(write: Record<string, unknown> = {}, analysis: Record<string, unknown> = {}) {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("s", 3);
  memory.setRoleMap({ flute: "lead", piano: "harmony", low: "bass" });
  const execute = createMusicToolExecutor(memory);
  const calls: CapabilityRequest[] = [];
  const evidence = { session_id: "s", revision: 4, voices: [{ track_id: "piano", attacks: 1 }] };
  let failRead = false;
  let advances = true;
  let confirmed = true;
  const invoke = async (request: CapabilityRequest): Promise<CapabilityResponse> => {
    calls.push(request);
    if (request.operation === "analyze" && failRead) throw Error("offline");
    const input = request.input as Record<string, unknown>;
    if (request.operation === "inspect_view") {
      assert.deepEqual(request.input, { view: "summary", include_notes: false });
      return { operation_id: request.operation_id!, operationId: request.operation_id!, status: "succeeded",
        summary: "routing", revision: memory.snapshot().revision, result: { session_id: "s", mix_buses: null } };
    }
    const revision = request.operation === "analyze" || !advances ? memory.snapshot().revision! : 4;
    const result = request.operation === "analyze" ? {
      phrase_review: evidence, ...analysis, ...(input.mode === "stem_audit" ? {
        balance_option: { revision, candidates: [
          { track_id: "piano", role: "harmony", audition_volume_db: -4 },
          { track_id: "low", role: "bass", audition_volume_db: -5 },
        ] },
      } : {}),
    } : request.operation === "batch" ? {
      ...write, steps: [{ index: 0, response: { revision, notes_written: 1, ...write } }],
    } : { track_id: "piano", notes_written: 1, ...write };
    return { operation_id: request.operation_id!, operationId: request.operation_id!, status: "succeeded", summary: "ok", revision, revision_confirmed: confirmed,
      result: { session_id: "s", ...result } };
  };
  let serial = 0;
  const run = async (operation: "analyze" | "arrange" | "batch" | "revise", input: Record<string, unknown>) => {
    const tool = "music_" + operation;
    const result = await execute(tool, input, { operation, operation_id: "op-" + ++serial, input }, invoke);
    return { result, body: compactToolPayload(tool, capabilityResultBody(result)) };
  };
  return { memory, run, calls, evidence, failRead: () => { failRead = true; }, noAdvance: () => { advances = false; }, inferRevision: () => { confirmed = false; } };
}

const edit = { action: "edit_midi", track_id: "piano", notes: [{ pitch: 60, start: 28, length: 1, velocity: 78 }] };

test("confirmed MIDI writes report the range and locks without starting an analysis", async () => {
  const { run, calls, memory } = fixture();
  memory.lockScope({ target: "lead", start_bar: 7, end_bar: 8 });
  memory.setSections([{ name: "A", start_bar: 0, end_bar: 13 }]);
  const { result, body } = await run("arrange", edit);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(r => r.operation), ["inspect_view", "arrange"]);
  assert.deepEqual(calls[1]?.locked_tracks, ["flute"]);
  assert.deepEqual(body.written_range, { start_bar: 7, end_bar: 8 });
  assert.deepEqual(body.locked_tracks, ["flute"]);
  assert.equal(body.phrase_review, undefined);
  assert.equal(body.phrase_decision, undefined);
  await run("arrange", edit);
  assert.deepEqual(calls.slice(2).map(r => r.operation), ["inspect_view", "arrange"]);
});

test("a batch keeps per-step targets and actual write ranges without an aggregate review", async () => {
  const written_range = { start_bar: 5, end_bar: 33 };
  const { run, calls } = fixture({ written_range, technical_flags: ["static_velocity"], phrase_review: { voices: [{ velocity: { mean: 93 } }] } });
  const { result, body } = await run("batch", { steps: [{ op: "music_arrange", ...edit }] });
  assert.deepEqual(calls.map(r => r.operation), ["batch"]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.revision, 4);
  assert.equal((result.result as any).steps[0].response.notes_written, 1);
  assert.doesNotMatch(JSON.stringify(result), /phrase_review|static_velocity/);
  assert.deepEqual((body.steps as any)[0].written_range, written_range);
  assert.equal((body.steps as any)[0].track_id, "piano");
});

test("only candidate validation reads staged MIDI and its bounded review stays internal", async () => {
  const range = { start_beat: 5, end_beat: 100 };
  const { run, calls, noAdvance, evidence } = fixture({ staged: true, candidate_revision: 1, range }, { candidate_revision: 1 });
  noAdvance();
  evidence.revision = 3;
  const { body, result } = await run("revise", { action: "range_replace", track_id: "piano", start_bar: 0, end_bar: 40, notes: [] });
  assert.deepEqual(calls.map(r => r.operation), ["revise", "analyze"]);
  assert.deepEqual(calls[1]?.input, { mode: "midi", session_id: "s", expected_revision: 3, start_beat: 5, end_beat: 69 });
  assert.equal(result.status, "succeeded");
  assert.deepEqual(body.range, range);
  assert.equal(body.candidate_revision, 1);
  assert.equal(body.phrase_review, undefined);
  assert.equal(JSON.stringify(result).includes("voices"), false);
});

for (const mismatch of ["offline", "revision", "session", "candidate"]) {
  test("candidate readback fails closed on " + mismatch, async () => {
    const { run, calls, evidence, failRead } = fixture({ staged: true, candidate_revision: 2 },
      { candidate_revision: mismatch === "candidate" ? 1 : 2 });
    if (mismatch === "offline") failRead();
    if (mismatch === "session") evidence.session_id = "other";
    if (mismatch === "revision") evidence.revision = 3;
    const { result } = await run("arrange", edit);
    assert.equal(result.status, "failed");
    assert.equal(result.error_code, "candidate_readback_failed");
    assert.equal(calls.length, 2);
  });
}

test("no implicit read for unchanged revisions or explicit scoped analysis", async () => {
  const { run, calls, evidence } = fixture();
  const direct = await run("analyze", { mode: "midi", track_id: "piano" });
  assert.equal(direct.body.phrase_review, undefined);
  evidence.revision = 3;
  assert.ok((await run("analyze", { mode: "midi", track_id: "piano" })).body.phrase_review);
  const other = fixture();
  other.noAdvance();
  await other.run("arrange", edit);
  assert.equal(other.calls.length, 1);
  const inferred = fixture();
  inferred.inferRevision();
  await inferred.run("arrange", edit);
  assert.equal(inferred.calls.length, 1);
  assert.equal(calls.length, 2);
});

test("variable meter uses known bars or exact edited beats and retains write lock guards", async () => {
  const bars = fixture();
  bars.memory.updateTimeline({ variable_meter: true });
  const revised = await bars.run("revise", { action: "range_replace", track_id: "piano", start_bar: 3, end_bar: 8, notes: [] });
  assert.deepEqual(revised.body.written_range, { start_bar: 3, end_bar: 8 });
  const beats = fixture();
  beats.memory.updateTimeline({ variable_meter: true });
  assert.deepEqual((await beats.run("arrange", edit)).body.written_range, { start_beat: 28, end_beat: 29 });
  const locked = fixture();
  locked.memory.updateTimeline({ variable_meter: true });
  locked.memory.lockScope({ target: "piano", start_bar: 50, end_bar: 51 });
  assert.equal((await locked.run("arrange", edit)).result.status, "rejected");
  assert.equal(locked.calls.length, 0);
});

test("stem balance passes through only for its current fully unlocked group", async () => {
  const { run, memory, calls } = fixture();
  assert.ok((await run("analyze", { mode: "stem_audit" })).body.backing_balance);
  memory.lockScope({ target: "low", start_bar: 32, end_bar: 33 });
  const locked = await run("analyze", { mode: "stem_audit" });
  assert.equal(locked.body.backing_balance, undefined);
  assert.equal(locked.body.balance_option, undefined);
  assert.equal(calls.length, 2);
  assert.equal(memory.snapshot().revision, 3);
});

test("empty projects distinguish an unspecified key from an explicit choice across restoration", () => {
  const memory = new MusicInvariantsMemory();
  assert.match(MusicInvariantsMemory.fromSnapshot(memory.snapshot()).toCompactAnchor(), /key=unspecified/);
  memory.updateTimeline({key:"C",mode:"major"});
  assert.match(MusicInvariantsMemory.fromSnapshot(memory.snapshot()).toCompactAnchor(), /key=C_major/);
});

test("catalog preserves searchable real names and opaque ids beyond the initial prefix", () => {
  const presets=Array.from({length:217},(_,i)=>({preset_id:"opaque"+i,label:"Sound "+i,midi_channel:0}));
  const out=compactToolPayload("music_sound",{resources:[{sound_id:"local",presets,preset_index:[["Sound 216","opaque216",0]]}]});
  assert.ok((out.sound_catalog as any)[0].preset_index.some((r:any)=>r[0]==="Sound 216" && r[1]==="opaque216"));
  assert.ok(JSON.stringify(out).length<24000);
});

test("a connected phrase cannot bypass a locked range", async () => {
  const { run, memory, calls } = fixture();
  memory.lockScope({ target: "flute", start_bar: 1, end_bar: 2 });
  const { result } = await run("revise", { action: "connect_phrase", track_id: "flute", start_bar: 0, end_bar: 3 });
  assert.equal(result.status, "rejected");
  assert.equal(calls.length, 0);
});

test("unknown track roles keep possible role locks until resolved", () => {
  const { memory } = fixture();
  memory.registerTrackRole("new", "unknown");
  memory.lockScope({ target: "lead", start_bar: 2, end_bar: 3 });
  assert.ok(memory.isRangeLocked("new", 2, 3));
  memory.registerTrackRole("new", "harmony");
  assert.ok(!memory.isRangeLocked("new", 2, 3));
});

test("consume role hints for an unlabelled track without inferring from instrument names", async () => {
  const { syncMusicMemoryFromResult } = await import("../packages/pi-core/src/memory-sync.ts");
  const { memory } = fixture();
  const track = { track_id: "accent", role: "", name: "Lead", role_hint: "harmony" };
  syncMusicMemoryFromResult(memory, { tracks: [track] }, "music_inspect", { view: "summary" }, 3);
  assert.equal(memory.snapshot().track_roles.accent, "harmony");
});

test("long write receipts take precedence over the requested scope and bound the observation", async () => {
  const { phraseWindow } = await import("../packages/pi-core/src/phrase-readback.ts");
  const { memory } = fixture();
  memory.updateTimeline({ variable_meter: true });
  assert.deepEqual(phraseWindow(memory.snapshot(), "music_revise",
    { action: "range_replace", start_bar: 0, end_bar: 70 },
    { range: { start_bar: 3, end_bar: 70 } }), { start_bar: 3, end_bar: 19 });
});

test("write projection excludes analysis fields at both boundaries while explicit MIDI and form retain them", async t => {
  const voice = {
    track_id: "piano", role: "harmony", velocity: { min: 42, mean: 73, max: 104, stddev: 12, distinct_values: 8 },
    cc_summary: [{ controller: 11, count: 8, min: 30, max: 80 }], register_overlap: [{ overlap_ratio: 0.7 }],
    most_repeated_bars: 3, repeated_bar_examples: [1, 2], duration_modes: [{ beats: 1, attacks: 2 }],
    interaction: { simultaneous: 8, near: [1, 2] },
  };
  const analysis = {
    phrase_review: { session_id: "s", revision: 3, voices: [voice], repeated_pattern: [1, 2], shared_attacks: 12,
      unanswered_rests: 2, harmonic_clashes: [{ pitches: [60, 61] }], similar_attacks: 9 },
    technical_flags: ["static_velocity", "no_breathing_rests", "register_overlap_detected"],
    macro_metrics: { section_similarity_matrix: [[1, 0.98], [0.98, 1]] }, section_flow: [{ mean_velocity: 80 }],
  };
  const receipt = { track_id: "piano", written_range: { start_bar: 1, end_bar: 27 }, protection_passed: false,
    protection_diff: [{ kind: "notes", passed: false }], technical_anomalies: ["write_mismatch"] };
  const noisy = { ...receipt, ...analysis, ...voice, breath_hint: "98%", observation: analysis };
  const { run, calls } = fixture(noisy);
  const { body, result } = await run("arrange", edit);
  const expected = { ...receipt, status: "succeeded", revision: 4, session_id: "s", notes_written: 1 };
  assert.deepEqual(body, expected);
  assert.deepEqual(capabilityResultBody(result), expected);
  assert.deepEqual(compactToolPayload("music_revise", noisy), receipt);
  assert.equal(calls.length, 1);
  const measure = (value: unknown) => {
    let numbers = 0;
    const json = JSON.stringify(value, (_, v) => { if (typeof v === "number") numbers++; return v; });
    return { bytes: Buffer.byteLength(json), numbers };
  };
  const before = measure({ ...expected, phrase_review: analysis.phrase_review });
  const after = measure(body);
  t.diagnostic(JSON.stringify({ before, after }));
  assert.ok(after.bytes < before.bytes / 2 && after.numbers < before.numbers / 4);
  for (const mode of ["midi", "form_audit"]) {
    const direct = fixture({}, analysis);
    const deep = (await direct.run("analyze", { mode })).body;
    assert.deepEqual(deep.phrase_review, { ...analysis.phrase_review, locked_tracks: [] });
    assert.deepEqual(deep.technical_flags, analysis.technical_flags);
    assert.deepEqual(deep.macro_metrics, analysis.macro_metrics);
    assert.deepEqual(deep.section_flow, analysis.section_flow);
    assert.equal(direct.calls.length, 1);
  }
});

test("project role changes update locks and analysis overrides stay local across zero and multiple leads", async () => {
  const { syncMusicMemoryFromResult } = await import("../packages/pi-core/src/memory-sync.ts");
  const { memory, run } = fixture({}, { phrase_review: { session_id: "s", revision: 3,
    voices: [{ track_id: "piano", role_hint: "bass" }, { track_id: "flute", role_hint: "bass" },
      { track_id: "new", role_hint: "response" }] } });
  syncMusicMemoryFromResult(memory, { tracks: [
    { track_id: "piano", role: " Lead ", role_hint: "bass" },
    { track_id: "flute", role: "unknown", role_hint: "bass" },
    { track_id: "low", role: " ", role_hint: "lead" },
  ] }, "music_inspect", { view: "summary" }, 3);
  assert.equal(memory.snapshot().role_map?.piano, "lead");
  assert.deepEqual(memory.snapshot().track_roles, { piano: "lead", flute: "lead", low: "bass" });
  memory.lockScope({ target: "lead", start_bar: 0, end_bar: 1 });
  const read = async (phrase_roles?: Record<string, string>) =>
    (await run("analyze", { mode: "midi", phrase_roles })).body.phrase_review as any;
  assert.deepEqual((await read()).voices.map((v: any) => v.role), ["lead", "lead", "response"]);
  const unled = await read({ flute: "unassigned", piano: "harmony" });
  assert.deepEqual(unled.voices.map((v: any) => v.role), ["harmony", "unassigned", "response"]);
  assert.deepEqual(unled.locked_tracks.sort(), ["flute", "piano"]);
  assert.equal(memory.snapshot().track_roles.piano, "lead");
  syncMusicMemoryFromResult(memory, { track_id: "extra", role_hint: "lead" }, "music_arrange",
    { action: "create_track", role: "bass" }, 3);
  assert.equal(memory.snapshot().track_roles.extra, "bass");
});

test("oversized explicit analyses keep one structural repetition without restoring write statistics", async () => {
  const structural_repetition = { track_id: "piano", bars: [4, 12, 20], notes: 96, velocity_delta: 3 };
  const identity = { session_id: "s", revision: 3 };
  const voices = Array.from({ length: 200 }, (_, i) => ({
    track_id: "piano-" + i, repeated_bar_examples: [1, 2, 3, 4, 5, 6],
    duration_modes: [{ beats: 1, attacks: 60 }], velocity: { mean: 92, distinct_values: 7 },
  }));
  const analysis = { phrase_review: { ...identity, structural_repetition, voices } };
  assert.ok(Buffer.byteLength(JSON.stringify(analysis)) > 24 * 1024);
  for (const mode of ["midi", "form_audit"]) {
    const { memory, run } = fixture({}, analysis);
    memory.lockScope({ target: "piano", start_bar: 4, end_bar: 12 });
    const { body } = await run("analyze", { mode });
    assert.equal(body.payload_truncated, true);
    assert.deepEqual(body.phrase_review, { ...identity, locked_tracks: ["piano"], structural_repetition });
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 24 * 1024);
    assert.doesNotMatch(JSON.stringify(body), /duration_modes|repeated_bar_examples|distinct_values/);
  }
  const factOnly = { structural_repetition };
  const oversized = "长".repeat(9000);
  for (const phrase_review of [factOnly, { ...factOnly, locked_tracks: [oversized] }]) {
    const body = compactToolPayload("music_analyze", { phrase_review, timeline: { detail: oversized } });
    assert.deepEqual(body.phrase_review, factOnly);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 24 * 1024);
  }
  for (const tool of ["music_arrange", "music_revise"]) {
    assert.deepEqual(compactToolPayload(tool, { ...analysis, notes_written: 96 }), { notes_written: 96 });
  }
});
