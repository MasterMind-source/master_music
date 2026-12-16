import assert from "node:assert/strict";
import test from "node:test";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createMusicToolExecutor, capabilityResultBody } from "../packages/pi-core/src/tool-executor.ts";
import { compactToolPayload } from "../packages/pi-core/src/context-optimizer.ts";
import type { CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";

function fixture() {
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
      phrase_review: evidence, ...(input.mode === "stem_audit" ? {
        balance_option: { revision, candidates: [
          { track_id: "piano", role: "harmony", audition_volume_db: -4 },
          { track_id: "low", role: "bass", audition_volume_db: -5 },
        ] },
      } : {}),
    } : request.operation === "batch" ? {
      steps: [{ index: 0, response: { revision, notes_written: 1 } }],
    } : { track_id: "piano", notes_written: 1 };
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

test("a confirmed MIDI write returns current objective evidence from the actual bar", async () => {
  const { run, calls, memory, evidence } = fixture();
  memory.lockScope({ target: "lead", start_bar: 7, end_bar: 8 });
  memory.setSections([{ name: "A", start_bar: 0, end_bar: 13 }]);
  const { result, body } = await run("arrange", edit);
  assert.equal(result.status, "succeeded");
  assert.deepEqual(calls.map(r => r.operation), ["inspect_view", "arrange", "analyze"]);
  assert.deepEqual(calls[1]?.locked_tracks, ["flute"]);
  assert.deepEqual(calls.at(-1)?.input, { mode: "midi", session_id: "s", expected_revision: 4, start_bar: 7, end_bar: 8 });
  assert.deepEqual(body.phrase_review, { ...evidence, locked_tracks: ["flute"] });
  assert.equal(body.phrase_decision, undefined);
  await run("arrange", edit);
  assert.deepEqual(calls.slice(3).map(r => r.operation), ["inspect_view", "arrange"]);
});

test("a batch readback is attempted once and a read failure leaves the write receipt intact", async () => {
  const { run, calls, failRead } = fixture();
  failRead();
  const { result, body } = await run("batch", { steps: [{ op: "music_arrange", ...edit }] });
  assert.deepEqual(calls.map(r => r.operation), ["batch", "analyze"]);
  assert.equal(result.status, "succeeded");
  assert.equal(result.revision, 4);
  assert.equal(body.phrase_review, undefined);
  assert.equal((result.result as any).steps[0].response.notes_written, 1);
});

for (const mismatch of [{ revision: 3 }, { session_id: "other" }]) {
  test("discard mismatched phrase evidence " + JSON.stringify(mismatch), async () => {
    const { run, calls, evidence } = fixture();
    Object.assign(evidence, mismatch);
    const { result, body } = await run("arrange", edit);
    assert.equal(result.status, "succeeded");
    assert.equal(body.phrase_review, undefined);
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
  await bars.run("revise", { action: "range_replace", track_id: "piano", start_bar: 3, end_bar: 8, notes: [] });
  assert.deepEqual(bars.calls.at(-1)?.input, { mode: "midi", session_id: "s", expected_revision: 4, start_bar: 3, end_bar: 8 });
  const beats = fixture();
  beats.memory.updateTimeline({ variable_meter: true });
  await beats.run("arrange", edit);
  assert.deepEqual(beats.calls.at(-1)?.input, { mode: "midi", session_id: "s", expected_revision: 4, start_beat: 28, end_beat: 29 });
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
