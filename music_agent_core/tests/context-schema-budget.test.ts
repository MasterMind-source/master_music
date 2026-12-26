import assert from "node:assert/strict";
import test from "node:test";
import {
  compactToolPayload, ExecutionBudgetTracker, measureAttemptUsage, projectMidiEventPage, shouldWrapUpBeforeRequest,
  v2ToolDeclarationForModel, v2ToolDescriptions, v2ToolSchemas, v2VocalPatchSchemaForModel,
} from "../index.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/index.ts";

const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

test("model declarations meet the byte budgets and keep inline discovery surfaces", t => {
  const names = V2_MUSIC_TOOL_NAMES;
  assert.equal(names.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...names]);
  const egress = Object.fromEntries(names.map(name => [name, v2ToolDeclarationForModel(name)]));
  const mix = egress.music_mix;
  const minimalMix = v2ToolDeclarationForModel("music_mix", { mix: "minimal" });
  const patch = v2VocalPatchSchemaForModel();
  for (const schema of [...Object.values(egress).map(declaration => declaration.parameters), minimalMix.parameters, patch]) {
    assert.doesNotMatch(JSON.stringify(schema), /"\$(?:defs|ref)"\s*:/);
  }
  const localDeclaration = (name: typeof names[number]) =>
    ({ name, description: v2ToolDescriptions[name], parameters: v2ToolSchemas[name] });
  const saved = (["music_revise", "music_style", "music_arrange"] as const).reduce((total, name) =>
    total + jsonBytes(localDeclaration(name)) - jsonBytes(egress[name]), 0);
  t.diagnostic(`music_mix ${jsonBytes(localDeclaration("music_mix"))} → ${jsonBytes(mix)} B, minimal ${jsonBytes(minimalMix)} B, revise/style/arrange save ${saved} B`);
  assert.ok(jsonBytes(mix.parameters) >= 13_000 && jsonBytes(mix.parameters) <= 15_000);
  assert.ok(jsonBytes(mix) >= 13_000 && jsonBytes(mix) <= 15_500);
  assert.equal(jsonBytes(minimalMix), 1602);
  assert.ok(saved >= 11_000 && saved <= 13_500);
  for (const name of ["music_mix", "music_revise", "music_arrange", "music_style"] as const) {
    assert.doesNotMatch(JSON.stringify(egress[name].parameters), /"allOf"\s*:/);
    const local = v2ToolSchemas[name].properties as Record<string, any>;
    const wire = egress[name].parameters.properties as Record<string, any>;
    assert.deepEqual(wire.action.enum, local.action.enum);
    assert.ok(Object.keys(local).every(key => Object.hasOwn(wire, key)));
  }
  const mixProps = mix.parameters.properties as Record<string, any>;
  assert.match(mix.description, /Never pass tracks to update/);
  assert.match(mixProps.tracks.description, /Requires action=mix_composite/);
  assert.deepEqual(mixProps.tracks.items.required, ["track_id"]);
  assert.deepEqual(mixProps.tracks.items.properties.automation, mixProps.automation);
  assert.deepEqual(mixProps.gain_db, mixProps.volume_db);
  assert.deepEqual([mixProps.input_trim_db.minimum, mixProps.input_trim_db.maximum], [-24, 24]);
  assert.deepEqual(mixProps.tracks.items.properties.effects.items.properties.parameters.properties.blend,
    { type: "number", minimum: 0, maximum: 1 });
  assert.match(mixProps.parameters.description, /deesser.*frequency_hz 4000\.\.10000/);
  assert.match(mixProps.parameters.description, /pre_delay_ms 0\.\.100/);
  assert.match(JSON.stringify(minimalMix), /view=discover/);
  assert.match(JSON.stringify(egress.music_inspect), /"discover"/);
  assert.match(JSON.stringify(egress.music_revise), /view=vocal_edits.*mode=vocal_notes/);
  assert.equal((egress.music_revise.parameters.properties as Record<string, any>).patch.oneOf, undefined);
  assert.ok((patch.properties as Record<string, any>).patch.oneOf.some(
    (operation: any) => operation.properties.op.const === "warp"));
});

test("model declarations are isolated from full local validation", async () => {
  const module = new URL("../build/pi-v1.7.0/packages/schema/dist/index.js", import.meta.url).href;
  const { compile } = await import(module);
  const mix = compile(v2ToolSchemas.music_mix).check;
  const insert = (parameters: object) => ({ action: "mix_composite",
    returns: [{ bus_id: "voice", effects: [{ effect_id: "deesser", parameters }] }] });
  assert.ok(mix(insert({ frequency_hz: 6000, ratio: 4 })));
  assert.equal(mix(insert({ frequency_hz: 1200 })), false);
  const localRevise = compile(v2ToolSchemas.music_revise).check;
  const revision = { action: "transpose", track_id: "lead", start_beat: 0, end_beat: 4 };
  assert.ok(localRevise({ ...revision, semitones: 1 }));
  assert.equal(localRevise(revision), false);
  assert.equal(localRevise({ ...revision, semitones: 1, timing_jitter_beats: 0.1 }), false);
  const localPatch = { action: "vocal_patch", track_id: "vocal", region_id: "take", operation_id: "patch-1",
    expected_revision: 6, source_sha256: "1".repeat(64), patch: { op: "split", split_frames: [100] } };
  assert.ok(localRevise(localPatch));
  assert.equal(localRevise({ ...localPatch, patch: { op: "split", split_frames: [0] } }), false);
  const arrange = compile(v2ToolSchemas.music_arrange).check;
  const preview = { action: "preview_midi", staged_ref: "11111111-1111-4111-8111-111111111111", source_sha256: "1".repeat(64) };
  assert.ok(arrange(preview));
  assert.equal(arrange({ action: "preview_midi", staged_ref: preview.staged_ref }), false);
  const style = compile(v2ToolSchemas.music_style).check;
  assert.ok(style({ action: "save_reference_bundle", preview_id: "2".repeat(64) }));
  assert.equal(style({ action: "save_reference_bundle" }), false);

  const wire = v2ToolDeclarationForModel("music_revise").parameters;
  (wire.properties as Record<string, any>).action.enum.length = 0;
  const disclosed = v2VocalPatchSchemaForModel();
  (disclosed.properties as Record<string, any>).patch.oneOf.length = 0;
  assert.ok((v2ToolDeclarationForModel("music_revise").parameters.properties as Record<string, any>).action.enum.includes("transpose"));
  assert.ok(compile(v2ToolSchemas.music_revise).check(localPatch));
});

test("pre-request wrap-up accounts for the calibrated packet and leaves the raw hard cap in force", () => {
  assert.equal(shouldWrapUpBeforeRequest(100_000, 79_999), false);
  assert.equal(shouldWrapUpBeforeRequest(100_000, 80_000), false);
  assert.equal(shouldWrapUpBeforeRequest(100_000, 80_000.01), true);
  assert.equal(shouldWrapUpBeforeRequest(145_000, 1000), false);
  assert.equal(shouldWrapUpBeforeRequest(180_000, 0), true);
  assert.equal(shouldWrapUpBeforeRequest(0, 180_001), true);
  assert.equal(shouldWrapUpBeforeRequest(900, 101, 1000), true);
  assert.equal(shouldWrapUpBeforeRequest(900, 100, 1000), false);
  assert.equal(shouldWrapUpBeforeRequest(250_000, 90_000, "unlimited"), false);
  assert.equal(shouldWrapUpBeforeRequest(0, NaN), true);
  assert.equal(shouldWrapUpBeforeRequest(-1, 1), true);
  assert.equal(shouldWrapUpBeforeRequest(0, 1, 0), true);

  const tracker = new ExecutionBudgetTracker();
  const { input, cacheRead, cacheWrite } = { input: 20_000, cacheRead: 150_000, cacheWrite: 10_000 };
  tracker.recordUsage(input + cacheRead + cacheWrite, 123);
  assert.equal(tracker.snapshot().inputTokens, 180_000);
  assert.equal(tracker.snapshot().withinBudget, true);
  tracker.recordUsage(1, 0);
  assert.throws(() => tracker.check(), /input_tokens_exceeded/);
});

test("Scheme B measures provider input and falls back conservatively on incomplete cache splits", () => {
  const usage = { input: 200, cacheRead: 800, cacheWrite: 50, output: 120, totalTokens: 1170 };
  const measured = measureAttemptUsage({ state: "measured", terminal: true, usage });
  assert.deepEqual([measured.raw, measured.miss, measured.output, measured.cacheBreakdownReliable], [1050, 250, 120, true]);
  for (const [fields, expected] of [
    [{ ...usage, cacheBreakdownReliable: false }, 1050],
    [{ ...usage, cacheWrite: undefined }, 1000],
    [{ ...usage, cacheRead: undefined }, 250],
    [{ ...usage, cacheRead: 0 }, 250],
    [{ ...usage, cacheRead: 0, cacheWrite: 0, input: 1050 }, 1050],
  ] as const) {
    const fallback = measureAttemptUsage({ state: "measured", terminal: true, usage: fields });
    assert.deepEqual([fallback.raw, fallback.miss, fallback.cacheBreakdownReliable], [expected, expected, false]);
  }
});

test("Scheme B distinguishes initial, missing, pre-send failure and rejected usage", () => {
  const tracker = new ExecutionBudgetTracker();
  const initial = tracker.recordAttemptUsage("request", 1, { state: "initial", predictedRaw: 120 });
  assert.deepEqual([initial.state, initial.raw, initial.miss, initial.estimated, initial.terminal], ["initial", 0, 0, false, false]);
  for (const [attempt, state] of [[1, "failed_before_send"], [2, "rejected"]] as const) {
    const outcome = tracker.recordAttemptUsage("request", attempt, { state });
    assert.deepEqual([outcome.state, outcome.raw, outcome.miss, outcome.estimated, outcome.terminal], [state, 0, 0, false, true]);
  }
  const missing = tracker.recordAttemptUsage("request", 3, { state: "missing_usage", terminal: true, predictedRaw: 135 });
  assert.deepEqual([missing.state, missing.raw, missing.miss, missing.estimated, missing.terminal], ["missing_usage", 135, 135, true, true]);
  const refusal = tracker.recordAttemptUsage("request", 4, { state: "rejected", usage: { input: 10, output: 2 } });
  assert.deepEqual([refusal.state, refusal.raw, refusal.output, refusal.estimated], ["rejected", 10, 2, false]);
  assert.equal(tracker.snapshot().settledMissInputTokens, 145);
});

test("Scheme B replaces each attempt as one sample and keeps cumulative spend across retries", () => {
  const tracker = new ExecutionBudgetTracker({ missCap: 60, rawCap: 180 });
  const record = (requestId: string, attempt: number, input: number, cacheRead: number, output: number, terminal: boolean) =>
    tracker.recordAttemptUsage(requestId, attempt, { state: "measured", terminal, usage: { input, cacheRead, cacheWrite: 5, output } });
  const totals = () => {
    const snapshot = tracker.snapshot();
    return [snapshot.rawInputTokens, snapshot.missInputTokens, snapshot.settledMissInputTokens, snapshot.outputTokens];
  };
  record("request", 1, 90, 5, 2, false);
  assert.deepEqual(totals(), [100, 95, 0, 2]);
  assert.equal(tracker.snapshot().withinBudget, true);
  tracker.check();
  assert.deepEqual(tracker.prepareRequest(1), { raw: 1, miss: 1, wrapUp: false });
  record("request", 1, 10, 115, 3, false);
  assert.deepEqual(totals(), [130, 15, 0, 3]);
  record("request", 1, 15, 105, 4, true);
  record("request", 1, 90, 5, 2, false);
  record("request", 1, 15, 105, 4, true);
  assert.deepEqual(totals(), [125, 20, 20, 4]);
  record("request", 2, 10, 10, 5, true);
  record("another", 1, 10, 5, 6, true);
  assert.deepEqual(totals(), [170, 50, 50, 15]);
  tracker.reserve("music_mix");
  tracker.recordAttemptUsage("another", 2, { state: "missing_usage", terminal: true, predictedRaw: 11 });
  assert.deepEqual(totals(), [181, 61, 61, 15]);
  assert.equal(tracker.signal.aborted, true);
});

test("Scheme B aborts on provisional raw excess and adjudicates miss at settlement or tool dispatch", () => {
  const rawBound = new ExecutionBudgetTracker({ rawCap: 100, missCap: 40 });
  const usage = { input: 10, cacheRead: 90, cacheWrite: 0 };
  rawBound.recordAttemptUsage("raw", 1, { state: "measured", usage, terminal: false });
  assert.equal(rawBound.signal.aborted, false);
  rawBound.recordAttemptUsage("raw", 1, { state: "measured", usage: { ...usage, cacheRead: 91 }, terminal: false });
  assert.equal(rawBound.signal.aborted, true);
  assert.throws(() => rawBound.check(), /input_tokens_exceeded/);

  for (const boundary of ["terminal", "tool"] as const) {
    const limited = new ExecutionBudgetTracker({ rawCap: 100, missCap: 40 });
    limited.recordAttemptUsage("miss", 1, { state: "missing_usage", terminal: false, predictedRaw: 41 });
    limited.check();
    assert.equal(limited.signal.aborted, false);
    if (boundary === "terminal") {
      limited.recordAttemptUsage("miss", 1, { state: "measured", usage: { input: 41 }, terminal: true });
    }
    assert.throws(() => limited.reserve("music_mix"), /input_tokens_exceeded/);
    assert.equal(limited.snapshot().toolCalls, 0);
  }

  const defaults = new ExecutionBudgetTracker();
  defaults.recordAttemptUsage("exact", 1, {
    state: "measured", terminal: true, usage: { input: 175_000, cacheRead: 1_820_000, cacheWrite: 5_000 },
  });
  defaults.checkBeforeTool();
  assert.equal(defaults.snapshot().missCap, 180_000);
  assert.equal(defaults.snapshot().rawCap, 2_000_000);
  assert.throws(() => defaults.prepareRequest(0), /input_tokens_exceeded/);
});

test("Scheme B honors both legacy cap spellings and explicit unlimited mode", () => {
  for (const limits of [{ maxInputTokensPerRound: 100 }, { maxInputTokens: 100 }]) {
    const legacy = new ExecutionBudgetTracker(limits);
    legacy.recordAttemptUsage("request", 1, {
      state: "measured", terminal: true, usage: { input: 5, cacheRead: 95, cacheWrite: 0 },
    });
    legacy.check();
    legacy.recordUsage(1, 3);
    assert.equal(legacy.snapshot().inputTokens, 101);
    assert.equal(legacy.snapshot().outputTokens, 3);
    assert.throws(() => legacy.check(), /input_tokens_exceeded/);
  }
  const dual = new ExecutionBudgetTracker({ maxInputTokensPerRound: 100, rawCap: 500 });
  assert.equal(dual.caps.raw, 500);
  assert.equal(dual.caps.miss, 180_000);

  const unlimited = new ExecutionBudgetTracker({ maxInputTokensPerRound: "unlimited" });
  unlimited.recordUsage(3_000_000, 10);
  assert.deepEqual(unlimited.prepareRequest(3_000_000), { raw: 3_000_000, miss: 3_000_000, wrapUp: false });
});

test("Scheme B prediction calibrates raw, discounts only the previous prefix, and clears the discount", () => {
  const tracker = new ExecutionBudgetTracker();
  const settle = (id: string) => {
    tracker.recordAttemptUsage(id, 1, { state: "initial", predictedRaw: tracker.prepareRequest(100).raw });
    const usage = { input: 20, cacheRead: 75, cacheWrite: 5 };
    tracker.recordAttemptUsage(id, 1, { state: "measured", terminal: false, usage });
    tracker.recordAttemptUsage(id, 1, { state: "measured", terminal: true, usage });
  };
  settle("first");
  assert.deepEqual(tracker.prepareRequest(100.2, 1.2), { raw: 121, miss: 46, wrapUp: false });
  assert.deepEqual(tracker.prepareRequest(19), { raw: 19, miss: 5, wrapUp: false });

  tracker.resetCachePrediction();
  assert.deepEqual(tracker.prepareRequest(19), { raw: 19, miss: 19, wrapUp: false });
  settle("rebuilt");
  tracker.recordAttemptUsage("masked", 1, {
    state: "measured", terminal: true, predictedRaw: 100, usage: { input: 100, cacheRead: 0, cacheWrite: 0 },
  });
  assert.equal(tracker.prepareRequest(19).miss, 19);

  settle("after-masked");
  assert.equal(tracker.prepareRequest(19).miss, 5);
  tracker.beginTurn();
  assert.equal(tracker.prepareRequest(19).miss, 19);
  tracker.dispose();
});

test("Scheme B preflight intercepts either cap and advises wrap-up at most once with re-estimation", () => {
  for (const limits of [{ rawCap: 100, missCap: 1000 }, { rawCap: 1000, missCap: 100 }]) {
    const tracker = new ExecutionBudgetTracker(limits);
    tracker.recordUsage(60, 0);
    assert.equal(tracker.prepareRequest(20).wrapUp, false);
    assert.equal(tracker.prepareRequest(21).wrapUp, true);
    assert.deepEqual(tracker.prepareRequest(40), { raw: 40, miss: 40, wrapUp: false });
    assert.throws(() => tracker.prepareRequest(40.1), /input_tokens_exceeded/);
    assert.equal(tracker.signal.aborted, true);
    tracker.beginTurn();
    assert.equal(tracker.prepareRequest(55).wrapUp, true);
    tracker.dispose();
  }
});

const note = (index: number) => ({
  note_id: `note-${index}`, pitch: 60, start: index / 16, length: 0.125, velocity: 75, channel: index % 3,
});

function midiPage(offset: number, count: number, total = offset + count) {
  return {
    report_kind: "midi_event_page", event_kind: "notes", session_id: "session", revision: 3,
    track_id: "track-a", name: "弦乐 🎻", track_number: 3, clip_id: "clip-a",
    beat_range: { start: 0, end: 32 }, bar_range: { start_bar: 0, end_bar: 8 },
    events: Array.from({ length: count }, (_, index) => note(offset + index)),
    page: { offset, limit: count || 16, total, next_offset: offset + count < total ? offset + count : null },
  };
}

function projected(page: Record<string, unknown>, limit?: number) {
  const projection = projectMidiEventPage(page, limit);
  assert.ok(projection.ok, JSON.stringify(projection));
  return projection.payload;
}

test("Core keeps 24, 25, 64 and 128 event pages at the default cap", () => {
  for (const count of [24, 25, 64, 128]) {
    const raw = midiPage(7, count, 200);
    const wire = projected(raw);
    assert.deepEqual(compactToolPayload("music_inspect", raw), wire);
    assert.deepEqual(wire.page, { ...raw.page, has_more: true });
    assert.deepEqual(wire.events.map(event => event.note_id), raw.events.map(event => event.note_id));
    assert.ok(wire.events.every((event, i) =>
      raw.events[i]!.channel === 0 ? !Object.hasOwn(event, "channel") : event.channel === raw.events[i]!.channel));
    assert.equal(raw.events[2]!.channel, 0);
    for (const key of ["session_id", "revision", "track_id", "name", "track_number", "clip_id", "beat_range", "bar_range"] as const) {
      assert.deepEqual(wire[key], raw[key]);
    }
  }
  const raw = midiPage(100, 28);
  assert.deepEqual(projected(raw).page, { ...raw.page, has_more: false });
  assert.deepEqual(projected(midiPage(128, 0)).page,
    { offset: 128, limit: 16, total: 128, next_offset: null, has_more: false });
});

test("projection respects the final UTF-8 size and uses the exact next offset after clipping", () => {
  const raw = { ...midiPage(96, 32), name: '🎼中文\"\\'.repeat(80) };
  const prefix = projected({ ...raw, events: raw.events.slice(0, 4) });
  const cap = jsonBytes(prefix);
  assert.ok(cap > JSON.stringify(prefix).length);
  const exact = projected(raw, cap);
  assert.deepEqual(exact, prefix);
  assert.equal(exact.page.next_offset, 100);
  assert.equal(exact.page.has_more, true);
  const tighter = projected(exact, cap - 1);
  assert.equal(tighter.events.length, 3);
  assert.equal(tighter.page.next_offset, 99);
  assert.equal(tighter.page.has_more, true);
  assert.ok(jsonBytes(tighter) <= cap - 1);
  assert.equal(raw.page.next_offset, null);
  assert.equal(raw.events.length, 32);
});

test("an unaccommodatable page surfaces an error without a stagnant cursor", () => {
  const raw = midiPage(64, 8);
  const one = projected({ ...raw, events: raw.events.slice(0, 1) });
  const failure = { ok: false, error_code: "midi_event_page_unaccommodatable" };
  assert.deepEqual(projectMidiEventPage(raw, jsonBytes(one) - 1), failure);
  assert.deepEqual(projectMidiEventPage(raw, 0), failure);
  assert.deepEqual(projectMidiEventPage({ ...raw, events: [{ omitted_count: 8 }] }), failure);
  const oversized = { ...raw, name: "🎻".repeat(7000) };
  assert.deepEqual(compactToolPayload("music_inspect", oversized), {
    report_kind: "midi_event_page", status: "failed", error_code: failure.error_code,
  });
});

test("legacy sentinels and byte clipping preserve continuous, zero-gap MIDI pagination", () => {
  const total = 159;
  const original = midiPage(0, 64, total);
  const legacy = { ...original, events: [...original.events.slice(0, 24), { omitted_count: 40 }] };
  const recovered = projected(legacy);
  assert.equal(recovered.events.length, 24);
  assert.equal(recovered.page.next_offset, 24);
  assert.equal(recovered.page.has_more, true);
  const withoutTotal = projected({ ...legacy, page: { offset: 0, limit: 64, next_offset: 64 } });
  assert.equal(withoutTotal.page.next_offset, 24);
  assert.equal(withoutTotal.page.has_more, true);
  const visible = recovered.events.map(event => event.note_id);
  let offset: number | null = recovered.page.next_offset;
  while (offset !== null) {
    const raw = midiPage(offset, Math.min(64, total - offset), total);
    const page = projected(raw, 1800);
    assert.ok(jsonBytes(page) <= 1800);
    visible.push(...page.events.map(event => event.note_id));
    assert.ok(page.events.length > 0);
    const next: number = offset + page.events.length;
    assert.equal(page.page.has_more, next < total);
    assert.equal(page.page.next_offset, next < total ? next : null);
    offset = page.page.next_offset;
  }
  assert.deepEqual(visible, Array.from({ length: total }, (_, i) => note(i).note_id));
});

test("sustain releases and pitch bend stay intact including in batch readback", () => {
  const cc = { ...midiPage(0, 2), event_kind: "cc", events: [
    { controller: 64, beat: 0, value: 127, channel: 7 },
    { controller: 64, beat: 32, value: 0, channel: 0 },
  ] };
  const bend = { ...midiPage(0, 2), event_kind: "pitch_bend", events: [
    { beat: 0, value: -8192, channel: 0 },
    { beat: 32, value: 8191, channel: 4 },
  ] };
  const batch = compactToolPayload("music_batch", { steps: [{ response: cc }, { response: bend }] });
  const [controls, pitch] = batch.steps as Record<string, unknown>[];
  assert.deepEqual(controls, { index: 0, status: "succeeded", ...projected(cc) });
  assert.deepEqual(controls!.events, [cc.events[0], { controller: 64, beat: 32, value: 0 }]);
  assert.deepEqual(pitch!.events, [{ beat: 0, value: -8192 }, bend.events[1]]);
});

test("Core history and score exports load from either entry without a reverse policy import", async () => {
  const host = await import("../index.ts");
  const pi = await import("../packages/pi-core/src/index.ts");
  const { isReadOnlyMusicTool } = await import("../packages/pi-core/src/tool-read-policy.ts");
  const { needsRecovery } = await import("../packages/pi-core/src/memory-sync.ts");
  for (const key of ["budgetScoreMessages", "budgetActiveScoreMessages", "detachScores", "scoreMetadata",
    "hasScoreResult", "newerScore", "planHistoryProjection", "closedToolTurn", "emergencyFoldToolMessages",
    "unsafeReceipt", "opaqueReplay", "projectCompletedToolTurns", "buildCacheStableContext"] as const) {
    assert.equal(typeof host[key], "function");
    assert.equal(host[key], pi[key]);
  }
  const { readFile } = await import("node:fs/promises");
  for (const file of ["context-optimizer", "score-budget"]) {
    const source = await readFile(new URL(`../packages/pi-core/src/${file}.ts`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /from ["'][^"']*(?:tool-read-policy|memory-sync|music_desktop|electron|\/index\.ts)/u);
  }
  const read = [
    { role: "assistant", content: [{ type: "toolCall", id: "read", name: "music_inspect", arguments: {} }] },
    { role: "toolResult", toolName: "music_inspect", toolCallId: "read", content: "legacy read" },
    { role: "assistant", stopReason: "stop", content: "Done" },
  ];
  assert.equal(pi.closedToolTurn(read), undefined);
  assert.equal(pi.closedToolTurn(read, { isReadOnly: isReadOnlyMusicTool, needsRecovery })?.length, 1);
});

function scorePage(revision: number, size = 6144, offset = 0) {
  const score = { revision, offset, next_page: offset + 1, events: "弦乐🎻" };
  score.events += "x".repeat(size - jsonBytes(score));
  return score;
}

test("active score pages consume exactly 24 KiB in arrival order without changing earlier messages", async () => {
  const { budgetActiveScoreMessages, hasScoreResult, scoreMetadata } = await import("../index.ts");
  const page = (revision: number) => ({ role: "toolResult", toolName: "music_inspect",
    content: [{ type: "text", text: JSON.stringify({ score_summary: scorePage(revision) }) }] });
  const pages = [1, 2, 3, 4].map(page);
  const prefix = budgetActiveScoreMessages(pages);
  const overflow = page(5);
  const projected = budgetActiveScoreMessages([...pages, overflow]);
  assert.deepEqual(projected.slice(0, 4), prefix);
  assert.ok(prefix.every((message, index) => message === pages[index]));
  assert.equal(prefix.reduce((sum, message) => sum + jsonBytes(JSON.parse(message.content[0]!.text).score_summary), 0), 24 * 1024);
  assert.deepEqual(JSON.parse(projected[4]!.content[0]!.text),
    { score_ref: { revision: 5, offset: 0, next_page: 1 }, score_truncated: true });
  assert.ok(hasScoreResult(overflow));
  assert.equal(JSON.parse(overflow.content[0]!.text).score_summary.revision, 5);
  assert.equal(JSON.stringify(scoreMetadata(overflow)), JSON.stringify(scoreMetadata(projected[4]!)));
});

test("persist keeps a single latest eligible 6144-byte score across nested receipts and revision ties", async () => {
  const { budgetScoreMessages, detachScores } = await import("../index.ts");
  const latest = scorePage(9, 6144, 8);
  const nested = { steps: [{ index: 0, score_summary: latest }, { index: 1, score_summary: scorePage(10, 6145) }] };
  assert.equal(detachScores(nested).latest, latest);
  const history = [{ score_summary: scorePage(9) }, nested, { score_summary: scorePage(8) }].map(body => ({
    role: "toolResult", content: JSON.stringify(body), details: body, structuredContent: body,
  }));
  const original = structuredClone(history);
  const saved = budgetScoreMessages(history);
  const bodies = saved.map(message => JSON.parse(message.content));
  assert.deepEqual(bodies.map(body => body.score_summary).filter(Boolean), [latest]);
  assert.equal(jsonBytes(bodies[1].score_summary), 6144);
  assert.equal(bodies[1].steps[1].score_truncated, true);
  assert.equal(bodies[0].score_ref.revision, 9);
  assert.equal(bodies[2].score_ref.revision, 8);
  assert.equal(JSON.stringify(saved).match(/score_summary/gu)?.length, 1);
  assert.deepEqual(history, original);
});
