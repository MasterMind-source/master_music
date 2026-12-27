import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { MCP_ALL_TOOL_NAMES, MCP_V2_TOOL_NAMES } from "../packages/integration-port/src/mcp-client.ts";
import type { CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { VOCAL_GUIDANCE, VOCAL_MIX_GUIDANCE, vocalGuidanceFor } from "../packages/music-domain/src/composition-guidance.ts";
import { MusicInvariantsMemory, readVocalReceipt } from "../packages/music-domain/src/music-memory.ts";
import { compactToolPayload, isMidiWrite } from "../packages/pi-core/src/context-optimizer.ts";
import { checkLockedScopeViolation, groupLocks } from "../packages/pi-core/src/lock-guard.ts";
import { syncMusicMemoryFromResult } from "../packages/pi-core/src/memory-sync.ts";
import { vocalReadback } from "../packages/pi-core/src/phrase-readback.ts";
import { createCandidateSession } from "../packages/pi-core/src/project-session.ts";
import { buildVocalContextHook } from "../packages/pi-core/src/real-pi.ts";
import { musicSkillTool } from "../packages/pi-core/src/skills.ts";
import { capabilityResultBody } from "../packages/pi-core/src/tool-executor.ts";
import { isReadOnlyMusicTool, isVocalInspection } from "../packages/pi-core/src/tool-read-policy.ts";
import { V2_MUSIC_TOOL_NAMES, v2ToolDeclarationForModel, v2ToolDescriptions, v2ToolSchemas, v2VocalPatchSchemaForModel } from "../packages/pi-core/src/v2-tool-schemas.ts";

const revision = 3;
const session_id = "vocal-session";
const ids = { track_id: "lead-vocal", region_id: "verse-take" };
const source_sha256 = "a".repeat(64);
const identity = { ...ids, source_sha256 };
const hostPath = "/home/fixture/private/raw-take.wav";
const globalSettings = { strength: 0.8, stability: 0, vibrato_preserve: 1 };
const vocalEdit = { ...globalSettings, algorithm_version: 1, base_sample_rate: 24_000 };
const region = {
  ...identity, source_frames: 144_000, source_sample_rate: 24_000,
  position_samples: 24_000, offset_samples: 12_000, length_samples: 250_000,
  has_split_context: false, vocal_edit: vocalEdit,
};
const timeline = {
  sample_rate: 48_000, bpm: 120, numerator: 4, denominator: 4,
  tempo_map: [{ beat: 0, bpm: 120 }, { beat: 4, bpm: 60 }],
  meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 4, numerator: 3, denominator: 4 }],
};
const edits = {
  view: "vocal_edits", session_id, revision, project_revision: revision, engine_revision: 7,
  candidate_revision: 0, timeline, regions: [region],
};
const notesInput = { mode: "vocal_notes", ...ids };
const editsInput = { view: "vocal_edits", ...ids };

function localPatch(start_frame: number, end_frame: number) {
  return { op: "set", note_overrides: [{ start_frame, end_frame, pitch_shift_cents: 40 }] };
}

// Bar 1 covers project samples [96_000, 240_000) under the mapped tempo and meter.
// The source-to-project mapping adds 12_000 samples and doubles native frames.
const outsidePatch = localPatch(114_000, 118_000);
const overlappingPatch = localPatch(100_000, 104_000);
const reviseInput = {
  action: "vocal_patch", ...ids, session_id, expected_revision: revision,
  expected_source_sha256: source_sha256, patch: outsidePatch,
};
const receipt = {
  ...identity, patch_op: "set", changed_note_ranges: [{ start_frame: 114_000, end_frame: 118_000 }],
  warp_anchor_count: 0, global_settings: { scale_root: null, scale_mode: null, ...globalSettings },
  candidate_revision: 1,
};
const staged = { session_id, revision, candidate_revision: 1, staged: true, vocal_receipt: receipt, vocal_edit: vocalEdit };

function lockedMemory() {
  const memory = new MusicInvariantsMemory();
  memory.bindSession(session_id, revision);
  memory.setRoleMap({ [ids.track_id]: "lead" });
  memory.lockScope({ target: ids.track_id, start_bar: 1, end_bar: 2 });
  memory.lockScope({ target: ids.track_id, start_bar: 4, end_bar: 5 });
  return memory;
}

test("vocal variants stay within the ten Integration v2 tools", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.equal(new Set(MCP_ALL_TOOL_NAMES).size, 27);
  assert.equal(MCP_ALL_TOOL_NAMES.length, 27);
  assert.ok(V2_MUSIC_TOOL_NAMES.every(name => MCP_ALL_TOOL_NAMES.includes(name)));
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES);
  assert.deepEqual(V2_MUSIC_TOOL_NAMES, [
    "music_project", "music_inspect", "music_sound", "music_style", "music_arrange", "music_revise",
    "music_mix", "music_audition_render", "music_analyze", "music_batch",
  ]);
  for (const [tool, field, value] of [
    ["music_analyze", "mode", "vocal_notes"],
    ["music_inspect", "view", "vocal_edits"],
    ["music_revise", "action", "vocal_patch"],
    ["music_audition_render", "action", "preview_vocal"],
  ] as const) {
    const properties = v2ToolSchemas[tool].properties as Record<string, { enum: string[] }>;
    assert.ok(properties[field].enum.includes(value), tool + " is missing " + value);
  }
});

test("vocal delivery keeps Desktop's normal mix and PTC declarations and inline discover schema", async () => {
  const ptcModule = new URL("../../music_desktop/src/ptc.ts", import.meta.url).href;
  const { programTool } = await import(ptcModule);
  const tools = [...V2_MUSIC_TOOL_NAMES.map(name => v2ToolDeclarationForModel(name, { mix: "minimal" })),
    musicSkillTool, programTool];
  assert.equal(tools.length, 12);
  assert.equal(new Set(tools.map(({ name }) => name)).size, 12);
  const mix = v2ToolDeclarationForModel("music_mix", { mix: "minimal" });
  assert.equal(Buffer.byteLength(JSON.stringify(mix)), 1602);
  assert.equal(Buffer.byteLength(JSON.stringify(mix.parameters)), 1341);
  const discover = { tool_schemas: { music_mix: v2ToolDeclarationForModel("music_mix", { mix: "detailed" }).parameters } };
  for (const surface of [discover, tools, v2VocalPatchSchemaForModel()]) {
    assert.doesNotMatch(JSON.stringify(surface), /"\$(?:ref|defs)"\s*:/u);
  }
});

test("render_bundle accepts the ordinary render and validates the strict vocal branch", async () => {
  const schemaModule = new URL("../build/pi-v1.7.0/packages/schema/dist/index.js", import.meta.url).href;
  const { compile } = await import(schemaModule);
  const delivery = { action: "render_bundle", directory: "artifacts/delivery" };
  const master = { ...delivery, deliverables: ["master"] };
  const full = { ...delivery, deliverables: ["vocal_wet", "master", "instrumental", "vocal_dry"],
    vocal_track_ids: ["lead-voice", "backing-voice"], expected_revision: revision, operation_id: "delivery-1" };
  const valid = [
    { ...delivery, source_track_ids: ["lead"], track_ids: "all", output_targets: { group_ids: ["band"] }, start_bar: 0, end_bar: 2 },
    master, { ...master, vocal_track_ids: [] }, { ...full, master_trim_db: -120, tail_seconds: 0 },
    { ...full, master_trim_db: 0, tail_seconds: 60 },
    { ...delivery, deliverables: ["instrumental"], vocal_track_ids: ["lead-voice"] },
    { action: "preview_vocal", operation_id: "preview-1", start_samples: 0, end_samples: 100, track_ids: ["lead-voice"] },
  ];
  const invalid = [
    { ...delivery, vocal_track_ids: ["lead-voice"] },
    { ...master, deliverables: [] }, { ...master, deliverables: ["master", "master"] },
    { ...master, deliverables: ["stems"] }, { ...full, deliverables: [...full.deliverables, "master"] },
    { ...delivery, deliverables: ["instrumental"] }, { ...full, vocal_track_ids: [] },
    { ...full, vocal_track_ids: ["lead-voice", "lead-voice"] }, { ...full, vocal_track_ids: [" "] },
    { ...full, vocal_track_ids: ["lead\nvoice"] }, { ...master, vocal_track_ids: ["dup", "dup"] },
    { ...full, master_trim_db: -120.01 }, { ...full, master_trim_db: 0.01 },
    { ...full, tail_seconds: -0.01 }, { ...full, tail_seconds: 60.01 },
    { ...master, source_track_ids: ["lead-voice"] }, { ...full, output_targets: {} },
    { ...full, track_ids: "all" }, { ...full, start_bar: 0 }, { ...full, artifact: "preview.wav" },
    { ...master, directory: "" }, { ...master, action: "export_wav" },
  ];
  for (const schema of [v2ToolSchemas.music_audition_render, v2ToolDeclarationForModel("music_audition_render").parameters]) {
    const { check } = compile(schema);
    for (const args of valid) assert.equal(check(args), true, JSON.stringify(args));
    for (const args of invalid) assert.equal(check(args), false, JSON.stringify(args));
  }
  assert.match(v2ToolDescriptions.music_audition_render, /vocal_export_v1.*1–4 unique deliverables.*vocal_track_ids.*source_track_ids, output_targets, track_ids/u);
});

test("Pi requires track_id for audio_regions while other inspection views keep their own requirements", () => {
  const inspect = v2ToolSchemas.music_inspect;
  assert.ok(!(inspect.required as string[] | undefined)?.includes("track_id"));
  assert.deepEqual((inspect.allOf as unknown[]).find(branch =>
    (branch as { if: { properties?: { view?: { const: string } } } }).if.properties?.view?.const === "audio_regions"), {
    if: { required: ["view"], properties: { view: { const: "audio_regions" } } },
    then: { required: ["track_id"] },
  });
  assert.match(v2ToolDescriptions.music_inspect, /audio_regions \(requires track_id\)/);
});

test("Pi injects vocal guidance from retuning intent or current audio regions", async () => {
  const intent = "Correct the vocal pitch in the verse.";
  const midiOnly = "Only adjust MIDI pitch bends, do not retune the vocals.";
  const chineseMidiOnly = "纯 MIDI，只改弯音，不做修音。";
  const midiPitch = "纯 MIDI，只调整音高，不做人声修音。";
  const audioTrack = { track_id: ids.track_id, kind: "audio", audio_region_count: 1 };
  const midiTrack = { track_id: "piano", kind: "midi" };
  assert.equal(vocalGuidanceFor(intent), "\n\n" + VOCAL_GUIDANCE);
  assert.equal(vocalGuidanceFor("请修音，保留主唱颤音"), "\n\n" + VOCAL_GUIDANCE);
  assert.equal(vocalGuidanceFor("", [region]), "\n\n" + VOCAL_GUIDANCE);
  for (const prompt of [midiOnly, chineseMidiOnly]) {
    assert.equal(vocalGuidanceFor(prompt, [midiTrack]), "");
  }
  for (const prompt of [midiPitch, "纯 MIDI，只调整音高", "只调整音高，不做人声修音", "不要人声，只调整音高",
    "只调整音高，不修人声", "no vocal, adjust pitch", "adjust pitch, without vocals"]) {
    assert.equal(vocalGuidanceFor(prompt), "", prompt);
    assert.equal(vocalGuidanceFor(prompt, [audioTrack]), "", prompt);
  }
  for (const requirement of [/vocal_edits/, /vocal_notes/, /vocal_patch/, /bypass_vocal_edit=false 和 true/, /严禁自动提交/]) {
    assert.match(VOCAL_GUIDANCE, requirement);
  }
  for (const context of [/伴奏/, /调性/, /音阶/, /速度/, /编曲/]) {
    assert.match(VOCAL_GUIDANCE, context);
  }
  assert.match(VOCAL_GUIDANCE, /自然微调.*流行质感.*颤音保留/);

  const memory = lockedMemory();
  async function instruction(text: string, tracks = [midiTrack], projectRevision = revision) {
    const hook = buildVocalContextHook({ memory, instruction: "Music Agent" },
      () => ({ session_id, revision: projectRevision, tracks }));
    const { messages } = await hook({ messages: [{ role: "user", content: [{ type: "text", text }] }] });
    assert.equal(messages[0].content, "Music Agent");
    return messages.at(-1).content[0].text;
  }
  assert.ok((await instruction(intent)).includes(VOCAL_GUIDANCE));
  assert.ok((await instruction("Check this take.", [audioTrack])).includes(VOCAL_GUIDANCE));
  assert.ok(!(await instruction("Check this take.", [audioTrack], revision - 1)).includes(VOCAL_GUIDANCE));
  assert.ok(!(await instruction(midiOnly)).includes(VOCAL_GUIDANCE));
  assert.ok(!(await instruction(chineseMidiOnly)).includes(VOCAL_GUIDANCE));
  assert.ok(!(await instruction(midiPitch, [audioTrack])).includes(VOCAL_GUIDANCE));
});

test("Pi discloses the shared vocal patch schema at the tail after a successful current-turn read", async () => {
  const hook = buildVocalContextHook({ memory: lockedMemory(), instruction: "Music Agent", keepRecentToolTurns: 0 });
  const user = { role: "user", content: "Check the take" };
  const followUp = { role: "user", content: "Continue with the MIDI track" };
  const read = (toolName: string, fields: Record<string, string>, isError = false) => ({
    role: "toolResult", toolName, isError,
    details: { ...fields, status: isError ? "failed" : "succeeded" },
    content: [{ type: "text", text: JSON.stringify(fields) }],
  });
  const vocalEdits = read("music_inspect", { view: "vocal_edits" });
  const vocalNotes = read("music_analyze", { mode: "vocal_notes" });
  const failed = read("music_analyze", { mode: "vocal_notes" }, true);
  const initial = await hook({ messages: [user, failed] });
  assert.doesNotMatch(initial.messages.at(-1).content[0].text, /<vocal_patch_schema>/u);
  for (const receipts of [[vocalEdits], [vocalNotes], [vocalEdits, vocalNotes]]) {
    const { messages } = await hook({ messages: [user, ...receipts] });
    assert.deepEqual(messages.slice(2, -1), receipts);
    const marker = messages.at(-1).content[0].text;
    const blocks = [...marker.matchAll(/<vocal_patch_schema>(.*?)<\/vocal_patch_schema>/gu)];
    assert.equal(blocks.length, 1);
    assert.deepEqual(JSON.parse(blocks[0][1]), v2VocalPatchSchemaForModel());
    const next = await hook({ messages: [...messages, followUp] });
    assert.doesNotMatch(JSON.stringify(next.messages), /<vocal_patch_schema>/u);
  }
});

test("vocal mixing guidance covers balance, room, masking and master delivery", () => {
  assert.match(VOCAL_MIX_GUIDANCE, /stem_audit.*LUFS.*干声与伴奏/);
  assert.match(VOCAL_MIX_GUIDANCE, /频率遮蔽.*侧链.*实际增益衰减/);
  assert.match(VOCAL_MIX_GUIDANCE, /短衰减.*room.*较长的 Plate 或 Hall/);
  assert.match(VOCAL_MIX_GUIDANCE, /integrated LUFS.*< -0\.3 dBTP/);
});

test("all twenty official SKILL.md files match the reviewed release bytes", async () => {
  const skills = new URL("../skills/", import.meta.url);
  const entries = await readdir(skills, { withFileTypes: true });
  assert.equal(entries.length, 20);
  assert.ok(entries.every(entry => entry.isDirectory()));
  const pins = Object.fromEntries(await Promise.all(entries.map(entry => entry.name).sort().map(async id => {
    const files = await readdir(new URL(id + "/", skills));
    assert.deepEqual(files, ["SKILL.md"], id);
    const bytes = await readFile(new URL(id + "/SKILL.md", skills));
    return [id, createHash("sha256").update(bytes).digest("hex")];
  })));
  // Aggregate of the reviewed v0.2.5 skill pins in the release resource test.
  assert.equal(createHash("sha256").update(JSON.stringify(pins)).digest("hex"),
    "8d30528ae2f818f31ffe4a075ce43b43cda88c357c7e4d46c74b264135136bac");
});

test("trusted tempo, meter, and native-frame mapping respect half-open locked bars", () => {
  const memory = lockedMemory();
  const check = (patch: Record<string, unknown>) =>
    checkLockedScopeViolation(memory, "music_revise", { ...reviseInput, patch }, undefined, edits);
  assert.equal(check(localPatch(40_000, 42_000)), undefined);
  assert.equal(check(outsidePatch), undefined);
  const overlap = check(overlappingPatch);
  assert.equal(overlap?.blocked, true);
  assert.deepEqual(overlap.locks, memory.snapshot().locked_scopes.filter(lock => lock.start_bar === 1));
  assert.ok(overlap.start_bar >= 1 && overlap.end_bar <= 2);
});

test("global changes and missing or invalid lock evidence fall back to all locks on the track", () => {
  const memory = lockedMemory();
  const wholeTrack = {
    blocked: true, tool: "music_revise", target: ids.track_id, start_bar: 0, end_bar: 5,
    locks: memory.snapshot().locked_scopes,
  };
  for (const patch of [
    { ...outsidePatch, strength: 0.4 },
    { op: "warp", warp_anchors: [{ src_frame: 0, dst_frame: 0 }, { src_frame: 144_000, dst_frame: 144_000 }] },
    { op: "split", split_frames: [114_000] },
    { op: "merge", merge_ranges: receipt.changed_note_ranges },
    { op: "reset", scope: "all" },
    { op: "reset", scope: "note_range", note_range: receipt.changed_note_ranges[0] },
  ]) {
    assert.deepEqual(checkLockedScopeViolation(memory, "music_revise", { ...reviseInput, patch }, undefined, edits),
      wholeTrack, JSON.stringify(patch));
  }
  const cases = {
    "absent read": undefined,
    "missing timeline": { ...edits, timeline: undefined },
    "invalid timeline map": { ...edits, timeline: { ...timeline, tempo_map: [{ beat: 4, bpm: 60 }] } },
    "stale timeline revision": { ...edits, project_revision: revision - 1 },
    "missing digest": { ...edits, regions: [{ ...region, source_sha256: undefined }] },
    "mismatched digest": { ...edits, regions: [{ ...region, source_sha256: "b".repeat(64) }] },
  };
  for (const [label, read] of Object.entries(cases)) {
    assert.deepEqual(checkLockedScopeViolation(memory, "music_revise", reviseInput, undefined, read), wholeTrack, label);
  }
});

function response(request: CapabilityRequest, result: Record<string, unknown>, revision_confirmed = true): CapabilityResponse {
  assert.ok(request.operation_id);
  return {
    operation_id: request.operation_id, operationId: request.operation_id, status: "succeeded",
    summary: "Vocal candidate", revision, revision_confirmed, result,
  };
}

test("candidate executor fetches fresh host lock evidence before dispatching a local patch", async () => {
  for (const scenario of [
    { patch: outsidePatch, confirmed: true, allowed: true },
    { patch: overlappingPatch, confirmed: true, allowed: false },
    { patch: outsidePatch, confirmed: false, allowed: false },
  ]) {
    const main = lockedMemory();
    main.recordVocalReceipt(receipt);
    const calls: CapabilityRequest[] = [];
    const { memory, session, vocalLocks } = createCandidateSession({
      async invoke(request) {
        calls.push(request);
        if (request.operation === "inspect_view") return response(request, edits, scenario.confirmed);
        assert.equal(request.operation, "revise");
        return response(request, staged);
      },
    }, main);
    try {
      assert.equal(memory.snapshot().vocal_receipt, undefined);
      const result = await session.invoke("music_revise", "retune", { ...reviseInput, patch: scenario.patch }, revision);
      assert.deepEqual(calls.map(call => call.operation), scenario.allowed ? ["inspect_view", "revise"] : ["inspect_view"]);
      assert.equal(calls[0].expected_revision, revision);
      assert.deepEqual(calls[0].input, { ...editsInput, session_id });
      assert.equal(result.status, scenario.allowed ? "succeeded" : "rejected");
      assert.equal(result.error_code, scenario.allowed ? undefined : "locked_scope_violation");
      assert.equal(vocalLocks.current, undefined);
      assert.equal(vocalLocks.staged.size, scenario.allowed ? 1 : 0);
      if (scenario.allowed) {
        assert.deepEqual(calls[1].locked_tracks, []);
        assert.deepEqual(groupLocks(main.snapshot(), memory.snapshot(), vocalLocks.staged), []);
        main.lockScope({ target: ids.track_id, start_bar: 2, end_bar: 3 });
        assert.deepEqual(groupLocks(main.snapshot(), memory.snapshot(), vocalLocks.staged), [ids.track_id]);
      }
      assert.deepEqual(memory.snapshot().vocal_receipt, scenario.allowed ? receipt : undefined);
      assert.deepEqual(main.snapshot().vocal_receipt, receipt);
    } finally {
      session.dispose();
    }
  }
});

test("whole-track locks survive projection even for a region beyond bar 512", () => {
  const memory = lockedMemory();
  memory.lockScope({ target: ids.track_id, start_bar: 0, end_bar: 512 });
  const snap = memory.snapshot();
  const late = { ...edits, regions: [{ ...region, position_samples: 100_000_000 }] };
  assert.ok(checkLockedScopeViolation(memory, "music_revise", reviseInput, undefined, late)?.blocked);
  assert.deepEqual(groupLocks(snap, snap), [ids.track_id]);
});

test("candidate session reads, stages, previews and rechecks vocal evidence with compact memory", async t => {
  const page = {
    ...notesInput, ...identity, revision, session_id, candidate_revision: 0,
    start_frame: 0, end_frame: region.source_frames, sample_rate: region.source_sample_rate,
    total_frames: region.source_frames, has_more: true, next_start_frame: 118_000,
    notes: [{ ...receipt.changed_note_ranges[0], center_midi: 57, path: hostPath }], path: hostPath,
  };
  const read = { ...edits, regions: [{ ...region, media_path: hostPath }] };
  const editHead = { ...vocalEdit, note_overrides: outsidePatch.note_overrides };
  const recheck = { ...read, candidate_revision: 1, regions: [{ ...read.regions[0], vocal_edit: editHead }] };
  const previewInput = {
    action: "preview_vocal", start_samples: 240_000, end_samples: 248_000, track_ids: [ids.track_id],
  };
  const main = new MusicInvariantsMemory();
  main.bindSession(session_id, revision);
  const calls: CapabilityRequest[] = [];
  const { memory, session } = createCandidateSession({
    async invoke(request) {
      calls.push(request);
      switch (request.operation) {
        case "inspect_view": return response(request, request.operation_id === "recheck" ? recheck : read);
        case "analyze":
          assert.equal((request.input as Record<string, unknown>).mode, "vocal_notes");
          return response(request, page);
        case "revise": return response(request, { ...staged, vocal_edit: editHead });
        case "audition_render":
          return response(request, {
            ...(request.input as Record<string, unknown>), preview_kind: "vocal",
            revision, candidate_revision: 1, sample_rate: timeline.sample_rate, artifact: hostPath,
          });
        default: assert.fail("Unexpected candidate call: " + request.operation);
      }
    },
  }, main);
  t.after(session.dispose);

  for (const [tool, input] of [["music_inspect", editsInput], ["music_analyze", notesInput]] as const) {
    assert.ok(isVocalInspection(tool, input));
    assert.ok(isReadOnlyMusicTool(tool, input));
    assert.ok(isReadOnlyMusicTool(tool, input, "dedup"));
  }
  assert.equal(isReadOnlyMusicTool("music_revise", reviseInput), false);
  assert.equal(isMidiWrite("music_revise", reviseInput.action), false);
  assert.ok(isReadOnlyMusicTool("music_audition_render", previewInput));

  async function invoke(tool: string, id: string, input: Record<string, unknown>) {
    const result = await session.invoke(tool, id, input, revision);
    assert.equal(result.status, "succeeded");
    const body = capabilityResultBody(result);
    const compact = compactToolPayload(tool, body);
    assert.ok(!JSON.stringify(compact).includes(hostPath));
    return { body, compact };
  }
  const expectedEdits = { revision, candidate_revision: 0, region_count: 1, regions: [{ ...identity, edited: true }] };
  const inspected = await invoke("music_inspect", "inspect", editsInput);
  assert.deepEqual(inspected.body.vocal_readback, expectedEdits);
  assert.deepEqual(memory.snapshot().vocal_edits, expectedEdits);
  assert.deepEqual(inspected.compact.regions, [region]);
  assert.deepEqual((inspected.compact.timeline as { tempo_map: unknown }).tempo_map, timeline.tempo_map);

  const analyzed = await invoke("music_analyze", "analyze", notesInput);
  const expectedPage = {
    ...identity, revision, candidate_revision: 0, start_frame: 0, end_frame: region.source_frames,
    sample_rate: region.source_sample_rate, total_frames: region.source_frames, note_count: 1,
    has_more: true, next_start_frame: page.next_start_frame,
  };
  assert.deepEqual(analyzed.body.vocal_readback, expectedPage);
  assert.deepEqual(memory.snapshot().vocal_notes, expectedPage);
  assert.deepEqual(analyzed.compact.notes, [{ ...receipt.changed_note_ranges[0], center_midi: 57 }]);
  assert.equal(analyzed.compact.next_start_frame, page.next_start_frame);
  assert.equal(memory.snapshot().revision, revision);

  const edited = await invoke("music_revise", "retune", reviseInput);
  assert.deepEqual(edited.body.vocal_readback, {
    ...identity, revision, candidate_revision: 1, patch_op: "set", changed_range_count: 1,
    warp_anchor_count: 0, acceptance_required: true,
  });
  assert.deepEqual(readVocalReceipt(edited.compact.vocal_receipt), receipt);
  assert.equal(edited.compact.acceptance_required, true);
  assert.deepEqual(memory.snapshot().vocal_receipt, receipt);
  assert.equal(memory.snapshot().vocal_edits, undefined);
  assert.equal(memory.snapshot().vocal_notes, undefined);

  for (const bypass_vocal_edit of [false, true]) {
    const { body, compact } = await invoke("music_audition_render",
      bypass_vocal_edit ? "preview-dry" : "preview-edited", { ...previewInput, bypass_vocal_edit });
    assert.deepEqual(body.vocal_readback, {
      revision, candidate_revision: 1, track_ids: previewInput.track_ids, start_samples: previewInput.start_samples,
      end_samples: previewInput.end_samples, sample_rate: timeline.sample_rate, bypass_vocal_edit, acceptance_required: true,
    });
    assert.equal(compact.bypass_vocal_edit, bypass_vocal_edit);
    assert.equal(compact.acceptance_required, true);
    assert.ok(!Object.hasOwn(compact, "artifact"));
  }
  const checked = await invoke("music_inspect", "recheck", editsInput);
  assert.deepEqual(checked.compact.regions, [{ ...region, vocal_edit: editHead }]);
  assert.deepEqual(memory.snapshot().vocal_edits, { ...expectedEdits, candidate_revision: 1 });
  assert.equal(memory.snapshot().revision, revision);
  assert.equal(main.snapshot().vocal_receipt, undefined);
  assert.equal(main.snapshot().vocal_notes, undefined);
  assert.equal(main.snapshot().vocal_edits, undefined);
  assert.deepEqual(calls.map(call => call.operation), [
    "inspect_view", "analyze", "revise", "audition_render", "audition_render", "inspect_view",
  ]);
});

test("invalid and mismatched vocal receipts do not enter candidate memory", () => {
  assert.deepEqual(readVocalReceipt(receipt), receipt);
  const malformed = { ...receipt, changed_note_ranges: [{ start_frame: 5, end_frame: 5 }] };
  assert.equal(readVocalReceipt(malformed), undefined);
  const memory = lockedMemory();
  const before = memory.snapshot();
  for (const result of [
    { ...staged, vocal_receipt: malformed },
    { ...staged, candidate_revision: 2 },
    { ...staged, vocal_receipt: { ...receipt, source_sha256: "b".repeat(64) } },
    { ...staged, staged: false },
  ]) {
    assert.equal(syncMusicMemoryFromResult(memory, result, "music_revise", reviseInput), false);
    assert.deepEqual(memory.snapshot(), before);
  }
  assert.equal(vocalReadback({ ...staged, candidate_revision: 2 }), undefined);
  assert.equal(vocalReadback({ ...staged, error_code: "stale_vocal_analysis" }), undefined);
});
