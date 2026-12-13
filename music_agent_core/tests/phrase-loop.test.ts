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
  let revision = 3;
  const evidence = { session_id: "s", status: "compared", lead_track_id: "flute", backing_track_ids: ["piano", "low"],
    start_bar: 0, split_bar: 4, end_bar: 8, end_beat: 32, lead_relation: "repeat", rests: 4, answered_rests: 0,
    shared_attacks: 8, backing_attacks: 10, shared_attack_pressure:true, options:{ ending: [
      { pitch: 71, start: 28.5, length: 0.45, velocity: 72 }, { pitch: 67, start: 29.5, length: 1.75, velocity: 81 },
    ] } };
  const invoke = async (request: CapabilityRequest): Promise<CapabilityResponse> => {
    calls.push(request);
    if (request.operation === "analyze" && evidence.status === "offline") throw Error("offline");
    return { operation_id: request.operation_id!, operationId: request.operation_id!, status: "succeeded", summary: "ok", revision, result: request.operation === "analyze" ?
      { phrase_review: { ...evidence, revision } } : { track_id: "piano", notes_written: 1, revision } };
  };
  const run = async (operation: "analyze" | "arrange" | "batch" | "revise", input: Record<string, unknown>, rev = 3) => {
    revision = rev;
    const tool = "music_" + operation;
    const result = await execute(tool, input, { operation, operation_id: "op-" + rev, input }, invoke);
    const body = compactToolPayload(tool, capabilityResultBody(result));
    return { result, body, decision: body.phrase_decision as Record<string, any> | undefined };
  };
  return { memory, run, calls, evidence };
}
const edit = { action: "edit_midi", track_id: "piano", notes: [{ pitch: 60, start: 28, length: 1, velocity: 78 }] };

test("same scope: audit, propose, read back once, compare and stop; replay performs no extra read", async () => {
  const { run, calls, evidence } = fixture();
  const first = await run("analyze", { mode: "midi" });
  assert.equal(first.decision?.action, "develop_ending");
  assert.equal(first.decision?.ending_idea[1].start, 29.5);
  assert.equal(first.decision?.backing, "thin_shared_attacks_and_answer_one_rest");
  assert.ok(first.body.phrase_review);
  evidence.lead_relation = "varied_return";
  const second = await run("arrange", edit, 4);
  assert.deepEqual(calls.map(r => r.operation), ["analyze", "arrange", "analyze"]);
  assert.deepEqual(calls.at(-1)?.input, { mode: "midi", session_id: "s", expected_revision: 4, start_bar: 0, end_bar: 8 });
  assert.equal(second.decision?.action, "compare_and_audition");
  assert.equal(second.decision?.before.lead_relation, "repeat");
  assert.equal(second.decision?.ending_idea, undefined);
  await run("arrange", edit, 4);
  assert.equal(calls.length, 4);
});

test("role, track and global locks constrain advice, including scoped reads", async () => {
  const { run, calls, memory } = fixture();
  memory.lockScope({ target: "lead", start_bar: 7, end_bar: 8 });
  memory.lockScope({ target: "piano", start_bar: 4, end_bar: 6 });
  const a = await run("analyze", { mode: "midi", track_id: "flute", start_bar: 4, end_bar: 8 });
  assert.equal(calls.length, 2);
  assert.equal(a.decision?.action, "vary_backing");
  assert.equal(a.decision?.ending_idea, undefined);
  assert.deepEqual(a.decision?.backing_candidates, ["low"]);
  memory.lockScope({ target: "all", start_bar: 4, end_bar: 8 });
  assert.equal((await run("analyze", { mode: "midi" })).decision?.action, "audition");
  assert.equal((await run("arrange", edit, 4)).result.status, "rejected");
  assert.equal(calls.length, 3);
});

test("one joint review per batch with a single read-only retry and no write replay", async () => {
  const { run, calls, evidence } = fixture();
  evidence.status = "offline";
  const batch = await run("batch", { steps: [1, 2].map(() => ({ op: "music_arrange", ...edit })) }, 4);
  assert.deepEqual(calls.map(c => c.operation), ["batch", "analyze", "analyze"]);
  assert.equal(batch.result.status, "succeeded");
  assert.equal(batch.result.revision, 4);
  assert.equal(batch.decision?.action, "refresh_context");
  evidence.status = "compared";
  evidence.session_id = "foreign";
  const next = await run("arrange", edit, 5);
  assert.equal(next.result.status, "succeeded");
  assert.equal(next.body.phrase_review, undefined);
  assert.equal(next.decision?.action, "refresh_context");
});

test("near repeats develop the middle only when unlocked and keep bar boundaries and chord tones", async () => {
  const { run, evidence, memory } = fixture();
  const events = [76, 72, 69].map((pitch, i) => ({ start: 20 + i / 2, length: 0.45, velocity: 70, pitch }));
  evidence.lead_relation = "near_repeat";
  Object.assign(evidence, { options: { development: [{ start_beat: 20, end_beat: 24, events }] } });
  const first = await run("analyze", { mode: "midi" });
  assert.equal(first.decision?.action, "develop_phrase");
  const idea = first.decision?.development_idea[0].events as typeof events;
  assert.deepEqual(idea, events);
  memory.lockScope({ target: "flute", start_bar: 5, end_bar: 6 });
  const locked = await run("analyze", { mode: "midi" });
  assert.equal(locked.decision?.action, "vary_backing");
  assert.equal(locked.decision?.development_idea, undefined);
});

test("mix candidates are passed through only for the current unlocked scope",async()=>{
  const {backingBalance}=await import("../packages/music-domain/src/phrase-loop.ts");
  const {memory}=fixture();
  const report={session_id:"s",revision:3,balance_option:{revision:3,candidates:[
    {track_id:"piano",role:"harmony",audition_volume_db:-4},{track_id:"low",role:"bass",audition_volume_db:-5}]}};
  assert.deepEqual(backingBalance(memory, report),report.balance_option);
  assert.equal(backingBalance(memory,{...report,session_id:"other"}),undefined);
  assert.equal(backingBalance(memory,{...report,revision:4}),undefined);
  memory.lockScope({target:"low",start_bar:32,end_bar:33});
  assert.equal(backingBalance(memory,report),undefined);
  assert.equal(memory.snapshot().revision,3);
});

test("missing candidate from legacy integration never leads to local note generation",async()=>{
  const {run,evidence}=fixture();
  Object.assign(evidence,{options:undefined,ending:[{start:28,length:.5},{start:29,length:.5}]});
  assert.equal((await run("analyze",{mode:"midi"})).decision?.ending_idea,undefined);
});

test("intentional repetition, unresolved lead, and post-revision review drive distinct decisions", async () => {
  const { run, evidence } = fixture();
  const repeat = await run("analyze", { mode: "midi" });
  assert.equal(repeat.decision?.action, "develop_ending");
  assert.equal((await run("analyze", { mode: "midi", phrase_intent: "preserve" })).decision?.action, "preserve");
  evidence.status = "multiple_leads";
  const ambiguous = await run("analyze", { mode: "midi" });
  assert.equal(ambiguous.decision?.action, "need_context");
  const checked = await run("analyze", { mode: "midi", phrase_intent: "verify" });
  assert.equal(checked.decision?.action, "compare_and_audition");
  assert.equal(checked.decision?.evidence_status, "multiple_leads");
});

test("empty projects distinguish an unspecified key from an explicit choice across restoration", () => {
  const memory = new MusicInvariantsMemory();
  assert.match(MusicInvariantsMemory.fromSnapshot(memory.snapshot()).toCompactAnchor(), /key=unspecified/);
  memory.updateTimeline({key:"C",mode:"major"});
  assert.match(MusicInvariantsMemory.fromSnapshot(memory.snapshot()).toCompactAnchor(), /key=C_major/);
});

test("one automatic suggestion round survives new revisions and a lead handoff in the section", async () => {
  const {memory,run,evidence} = fixture();
  memory.setSections([{name:"A",start_bar:0,end_bar:12}]);
  await run("analyze",{mode:"midi"});
  const verified = await run("arrange",edit,4);
  assert.equal(verified.decision?.automatic_rounds_remaining,0);
  evidence.lead_track_id="low";
  assert.equal((await run("arrange",edit,5)).decision?.action,"compare_and_audition");
  assert.equal((await run("analyze",{mode:"midi"},5)).decision?.automatic_rounds_remaining,0);
});

test("response overlap is a question of intent, not an automatic mix edit",async () => {
  const {run,evidence,calls} = fixture();
  Object.assign(evidence,{lead_relation:"different",shared_attacks:0,
    response_overlap:{role:"response",track_id:"piano",attacks:30,interaction:{during_lead:22}}});
  const decision=(await run("analyze",{mode:"midi"})).decision;
  assert.equal(decision?.action,"vary_backing");
  assert.equal(decision?.response_review.during_lead,22);
  assert.equal((await run("analyze",{mode:"midi",phrase_intent:"preserve"})).decision?.action,"preserve");
  assert.ok(calls.every(c=>c.operation==="analyze"));
});

test("sketch feedback distinguishes shared gestures from independent ideas without a write", async () => {
  const memory = new MusicInvariantsMemory();
  memory.bindSession("s", 3);
  const execute = createMusicToolExecutor(memory);
  const input = {mode:"sketch"};
  for (const [contour,focus] of [[1,"reconsider_shared_gesture"],[0,"choose_by_development_and_articulation"]] as const) {
    const sketch_review = {pairs:[{left:0,right:1,contour,rhythm:1,intervals:0}]};
    const result = await execute("music_analyze",input,{operation:"analyze",operation_id:focus,input},async () => ({
      operation_id:focus,operationId:focus,status:"succeeded",summary:"ok",result:{sketch_review,composition_review:{focus}}
    }));
    const payload = compactToolPayload("music_analyze",capabilityResultBody(result));
    assert.equal((payload.composition_review as any).focus,focus);
    assert.deepEqual(payload.sketch_review,sketch_review);
  }
  assert.equal(memory.snapshot().revision,3);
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

test("expose the middleware realization receipt to the model without deriving new material",()=>{
  const realization_review={revision:8,sketch_ref:"idea_012",sections:[{theme:{status:"insufficient_attacks"}}]};
  const payload=compactToolPayload("music_analyze",{status:"succeeded",realization_review});
  assert.deepEqual(payload.realization_review,realization_review);
  assert.equal(payload.phrase_decision,undefined);
});

test("keep origin comparison and the placement receipt without selecting or reordering",()=>{
  const origin_review={profiles:[{origin_ref:"z"},{origin_ref:"a"}],pairs:[{shared_opening_intervals:3}]};
  const placement={origin_ref:"a",sketch_ref:"idea_x",sketch:{pitches:[56,61]}};
  assert.deepEqual(compactToolPayload("music_analyze",{origin_review}).origin_review,origin_review);
  assert.deepEqual(compactToolPayload("music_analyze",{placement}).placement,placement);
});
