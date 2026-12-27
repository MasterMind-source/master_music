const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, realpathSync, rmSync } = require("node:fs");
const { registerHooks } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { buildSync } = require("esbuild");
const { checkedCreationMode, mentionsReference, styleFeatures, vocalRetuneOption } = require("../src/composer-options.ts");
const { commandPhase, currentGuidance, plainSkeleton, styleRequestFor, styleSkeletonDraft, styleSkeletonSections,
  styleSkeletonForReply, styleSkeletonText, taskGuidance, vocalRetuneDraft } = require("../src/workspace-task.ts");
const { createSkillStore, createTurnSkills } = require("../../music_agent_core/packages/pi-core/src/skills.ts");

function loadSkeletonSchema() {
  const file = require.resolve("../../music_integration/packages/core/style-recipe.ts");
  // Load the real schema from source without building or reading shared desktop artifacts.
  const source = buildSync({ entryPoints: [file], bundle: true, platform: "node", format: "cjs", packages: "external",
    write: false }).outputFiles[0].text;
  const schemaUrl = pathToFileURL(file).href;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url === schemaUrl) return { format: "commonjs", source, shortCircuit: true };
      return nextLoad(url, context);
    },
  });
  try {
    return require(file).recipeSkeletonSchema;
  } finally {
    hooks.deregister();
  }
}
const recipeSkeletonSchema = loadSkeletonSchema();

test("composer actions stay independent of creation mode", () => {
  assert.equal(checkedCreationMode(), "direct");
  for (const mode of ["direct", "guided"]) assert.equal(checkedCreationMode(mode), mode);
  assert.deepEqual(Object.values(styleFeatures), ["借鉴风格写新歌", "保留旋律换风格", "参考音频扒谱与分析"]);
  for (const feature of Object.keys(styleFeatures)) assert.throws(() => checkedCreationMode(feature), /模式无效/);
});

const binding = { taskId: "a", root: "/project/a", generation: "first", revision: 7 };
const preview = { taskId: "a", revision: 7, kind: "restyle", phase: "confirm", token: "once" };

test("natural language stays in chat even with active style or reference guidance", () => {
  const guides = [undefined, preview, { ...preview, phase: "style" }, { ...preview, phase: "skeleton" },
    { ...preview, kind: "imitate", phase: "ready" }, { ...preview, kind: "transcribe", phase: "reference" }];
  for (const text of [
    "借鉴参考曲的风格写一首新歌", "请模仿这首歌的曲风，创作一首原创歌曲",
    "请保留原旋律，改成爵士摇摆", "旋律不变，换成民谣", "保留旋律，把整首歌改成电子风格",
    "保留旋律，把小提琴改成电子琴", "爵士摇摆", "风格：民谣", "帮我扒谱", "请把这段音频转录为 MIDI",
    "参考上次读取的音频", "last", "a".repeat(20), "骨架 C 主歌: C G", "确认骨架", "取消引导",
    "解释一下借鉴风格写新歌", "不要模仿这首歌的风格写新歌", "如何保留旋律换风格？",
  ]) {
    for (const guide of guides) assert.equal(styleRequestFor(text, guide), undefined, text);
  }
});

test("exact slash commands keep their arguments and other slash commands stay with the general dispatcher", () => {
  assert.deepEqual(styleRequestFor("/imitate"), { action: "start", kind: "imitate", text: "" });
  assert.deepEqual(styleRequestFor("/imitate last"), { action: "start", kind: "imitate", text: "last" });
  assert.deepEqual(styleRequestFor("/restyle 温暖的爵士摇摆"), { action: "start", kind: "restyle", text: "温暖的爵士摇摆" });
  for (const args of ["", "providers", "last provider=auto out=draft.mid", '"my  take.wav" provider=deterministic_draft'])
    assert.deepEqual(styleRequestFor(("/transcribe " + args).trimEnd()), { action: "start", kind: "transcribe", text: args });
  for (const text of ["/restyler jazz", "/transcriber last", "/fuse A B", "/compact"])
    assert.equal(styleRequestFor(text), undefined, text);
});

test("a plain skeleton has contiguous ranges and stays in chat without a card submission", () => {
  const text = "骨架 C 主歌: C G Am F; 副歌：F G|C";
  assert.deepEqual(plainSkeleton(text), { key: "C", sections: [
    { section_id: "主歌", start_bar: 0, end_bar: 4, chords: ["C", "G", "Am", "F"] },
    { section_id: "副歌", start_bar: 4, end_bar: 6, chords: ["F", "G|C"] },
  ] });
  assert.throws(() => plainSkeleton("骨架 C 主歌"));
  assert.equal(styleRequestFor(text, preview), undefined);
});

test("prefills editable fields from the host skeleton and submits through the manual skeleton contract", () => {
  const skeleton = { key: "Am", sections: [
    { section_id: "主歌", start_bar: 0, end_bar: 2, chords: ["Am:i", "Am:V7|Am:i"] },
    { section_id: "副歌", start_bar: 2, end_bar: 3, chords: ["F"] },
  ] };
  const draft = styleSkeletonDraft(recipeSkeletonSchema.parse(skeleton));
  assert.deepEqual(draft, { key: "Am", sections: [
    { name: "主歌", chords: "Am:i Am:V7|Am:i" }, { name: "副歌", chords: "F" },
  ] });
  const text = styleSkeletonText(draft);
  assert.equal(text, "骨架 Am 主歌: Am:i Am:V7|Am:i; 副歌: F");
  assert.deepEqual(recipeSkeletonSchema.parse(plainSkeleton(text)), skeleton);
});

test("a spaced minor key cannot hide duplicate names and a rejected form retains its raw rows", () => {
  const draft = { key: "A minor", sections: [
    { name: "主歌", chords: "Am,  F，G C" }, { name: "主歌", chords: " Dm Em Am Am " },
  ] };
  const original = structuredClone(draft);
  const parsed = plainSkeleton(styleSkeletonText(draft));
  assert.equal(parsed.key, "Am");
  assert.deepEqual(parsed.sections.map(row => row.section_id), ["主歌", "主歌"]);
  assert.equal(recipeSkeletonSchema.safeParse(parsed).success, false);
  const retry = { ...preview, phase: "skeleton", token: "retry", skeletonDraft: styleSkeletonDraft(parsed) };
  assert.deepEqual(styleSkeletonForReply(retry, draft), original);
  assert.deepEqual(styleSkeletonForReply(retry), retry.skeletonDraft);
});

test("empty and unparseable keys cannot consume the first section or alter the draft", () => {
  for (const key of ["", "  ", "H", "A minor extra"]) {
    const draft = { key, sections: [{ name: "A 主歌", chords: "C, G" }, { name: "B", chords: "Am F" }] };
    const original = structuredClone(draft);
    assert.throws(() => styleSkeletonText(draft), /调性/);
    assert.deepEqual(draft, original);
  }
});

test("section delimiters cannot add a ninth bar or split the draft into extra rows", () => {
  for (const name of ["主歌：A", "主歌:A", "主歌;A", "主歌；A", "主歌\nA"]) {
    const draft = { key: "C", sections: [{ name, chords: "C G Am F C G Am F" }] };
    const original = structuredClone(draft);
    assert.throws(() => styleSkeletonText(draft), /第 1 段名称/);
    assert.deepEqual(draft, original);
  }
  const draft = { key: "C", sections: [{ name: "主歌", chords: "C G；副歌: Am F" }] };
  const original = structuredClone(draft);
  assert.throws(() => styleSkeletonText(draft), /第 1 段和弦/);
  assert.deepEqual(draft, original);
});

test("valid spaced keys preserve section boundaries, chord tokens and the host confirmation preview", () => {
  for (const [key, expected] of [["A minor", "Am"], ["Bb major", "Bb"], ["f# min", "F#m"]]) {
    const draft = { key, sections: [
      { name: "主歌 A", chords: "Am:i, Am:V7|Am:i，C/E F" }, { name: "副歌", chords: "F G C C" },
    ] };
    const parsed = recipeSkeletonSchema.parse(plainSkeleton(styleSkeletonText(draft)));
    assert.deepEqual(parsed, { key: expected, sections: [
      { section_id: "主歌 A", start_bar: 0, end_bar: 4, chords: ["Am:i", "Am:V7|Am:i", "C/E", "F"] },
      { section_id: "副歌", start_bar: 4, end_bar: 8, chords: ["F", "G", "C", "C"] },
    ] });
    const skeletonDraft = styleSkeletonDraft(parsed);
    assert.deepEqual(styleSkeletonForReply({ ...preview, skeletonDraft }, draft), skeletonDraft);
  }
});

test("edited chord counts shift later ranges and empty rows use zero bars", () => {
  const draft = { key: "C", sections: [
    { name: " A ", chords: "C,  G， Am\tF|G " }, { name: "B", chords: " " }, { name: "C", chords: "C/E" },
  ] };
  const sections = [
    { section_id: "A", start_bar: 0, end_bar: 4, chords: ["C", "G", "Am", "F|G"] },
    { section_id: "B", start_bar: 4, end_bar: 4, chords: [] },
    { section_id: "C", start_bar: 4, end_bar: 5, chords: ["C/E"] },
  ];
  assert.deepEqual(styleSkeletonSections(draft.sections), sections);
  assert.deepEqual(plainSkeleton(styleSkeletonText(draft)), { key: "C", sections });
  assert.equal(recipeSkeletonSchema.safeParse({ key: "C", sections }).success, false);
  draft.sections[1].chords = "F G";
  assert.deepEqual(styleSkeletonSections(draft.sections).map(row => [row.start_bar, row.end_bar]), [[0, 4], [4, 6], [6, 7]]);
});

test("row submissions retain the recipe schema's 256-bar ceiling across sections", () => {
  const draft = { key: "C", sections: [{ name: "A", chords: "C ".repeat(255) }, { name: "B", chords: "G" }] };
  const parse = () => recipeSkeletonSchema.safeParse(plainSkeleton(styleSkeletonText(draft)));
  assert.equal(parse().data.sections.at(-1).end_bar, 256);
  draft.sections[1].chords += " C";
  assert.equal(parse().success, false);
});

test("duplicate row names fail verification and edits use the previous token only once", () => {
  const session = taskGuidance();
  const draft = { key: "C", sections: [{ name: "A", chords: "C" }, { name: " A ", chords: "G" }] };
  session.set(binding, preview.token, preview);
  const edit = { action: "skeleton", token: preview.token, text: styleSkeletonText(draft) };
  assert.equal(edit.action, "skeleton");
  assert.equal(session.take(binding, edit.token), preview);
  assert.equal(recipeSkeletonSchema.safeParse(plainSkeleton(edit.text)).success, false);
  assert.throws(() => session.take(binding, preview.token), /过期/);
  const retry = { ...preview, phase: "skeleton", token: "retry" };
  session.set(binding, retry.token, retry);
  draft.sections[1].name = "B";
  const corrected = { action: "skeleton", token: retry.token, text: styleSkeletonText(draft) };
  assert.equal(session.take(binding, corrected.token), retry);
  assert.equal(recipeSkeletonSchema.safeParse(plainSkeleton(corrected.text)).success, true);
  assert.throws(() => session.take(binding, corrected.token), /过期/);
});

test("switch, read-only, cancel, reconnect, revision drift and replay invalidate confirmation", () => {
  assert.equal(currentGuidance(preview, "a", 7, false), preview);
  for (const args of [["b", 7, false], ["a", 7, true], ["a", 8, false], ["a", undefined, false]])
    assert.equal(currentGuidance(preview, ...args), undefined);
  const session = taskGuidance();
  for (const change of [{ taskId: "b" }, { root: "/elsewhere" }, { generation: "reopened" }, { revision: 8 }]) {
    session.set(binding, "once", preview);
    assert.throws(() => session.take({ ...binding, ...change }, "once"), /过期/);
    assert.throws(() => session.take(binding, "once"), /过期/);
  }
  session.set(binding, "once", preview);
  session.clear();
  assert.throws(() => session.take(binding, "once"), /过期/);
  session.set(binding, "new", preview);
  assert.throws(() => session.take(binding, "once"), /过期/);
  assert.equal(session.take(binding, "new"), preview);
  assert.throws(() => session.take(binding, "new"), /过期/);
});

test("structured write receipts alone select audition, inspection or further guidance", () => {
  const result = { ok: true, status: "succeeded", code: "restyle_applied",
    data: { projectWritten: true, nextAction: "play", writeUncertain: false }, message: "失败" };
  assert.equal(commandPhase(result), "audition");
  assert.equal(commandPhase({ ...result, data: { ...result.data, projectWritten: false } }), "done");
  assert.equal(commandPhase({ ...result, data: { ...result.data, writeUncertain: true } }), "inspect");
  for (const status of ["partial_failure", "uncertain"])
    assert.equal(commandPhase({ ...result, status }), "inspect");
  assert.equal(commandPhase({ ...result, status: "failed", ok: false, message: "原位重编曲完成" }), "done");
  assert.equal(commandPhase({ ...result, status: "needs_reference", ok: false }), "reference");
  assert.equal(commandPhase({ ...result, status: "needs_input", code: "confirmed_skeleton_required", ok: false }), "skeleton");
  assert.equal(commandPhase({ ...result, status: "needs_input", ok: false, data: { nextAction: "choose_style" } }), "style");
});

test("one selected generated reference per workspace, consumed once with the original receipt and digest", t => {
  // Isolated fixture for the real in-process store. No desktop resources, engine, user skills or compiled bundles.
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "style-guidance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = name => createSkillStore(join(root, "empty"), join(root, name), join(root, "user"));
  const a = store("a"), b = store("b");
  const id = "audio-reference-" + "a".repeat(20), body = "参考节奏证据";
  const draft = { id, name: "参考", description: "节奏", body, allow_implicit_invocation: false,
    bodySha256: createHash("sha256").update(body).digest("hex") };
  assert.throws(() => a.saveGeneratedReference({ ...draft, body: "替换" }, "first"), /digest_mismatch/);
  const grant = a.saveGeneratedReference(draft, "first");
  b.saveProject(draft);
  assert.equal(a.get(id).mode, "off");
  const host = taskGuidance();
  host.set(binding, grant.actionId, grant);
  assert.throws(() => host.take({ ...binding, root: "b" }, "first"), /过期/);
  assert.throws(() => host.take(binding, "first"), /过期/);
  host.set(binding, grant.actionId, grant);
  assert.equal(mentionsReference("调整鼓组混音", id), false);
  assert.equal(mentionsReference("$" + id + "-other", id), false);
  assert.equal(mentionsReference("$" + id + " 写新歌", id), true);
  assert.equal(mentionsReference("借鉴参考曲的风格写新歌", id), false);
  assert.equal(mentionsReference("借鉴所选参考曲的风格写一首新歌。", id), false);
  assert.equal(mentionsReference("/imitate $" + id, id), false);
  const generation = { actionId: "first", grants: [host.take(binding, "first")] };
  const selected = { selectedIds: [id], generation };
  const turn = (store, selection) => createTurnSkills(store.details(), "", [], selection).refs().map(s => s.id);
  assert.deepEqual(turn(a, { generation }), []);
  assert.deepEqual(turn(b, selected), []);
  assert.deepEqual(turn(a, { ...selected, generation: { ...generation, actionId: "later" } }), []);
  assert.deepEqual(turn(a, { ...selected, generation: { ...generation, grants: [{ ...grant }] } }), []);
  assert.deepEqual(turn(a, selected), [id]);
  assert.throws(() => host.take(binding, "first"), /过期/);
  a.saveProject(draft);
  assert.deepEqual(turn(a, selected), []);
});

const emptyAssets = () => ({
  candidate: { transaction: false, mix: false, vocal: false, bass: false, otherThread: false },
  delivery: { vocalBundle: true },
});

test("asset inventory bounds the full UTF-8 prefix and projects only safe labels, opaque IDs and flags", async () => {
  const { freezeAssetSummary } = await import("../src/context-manager.ts");
  const unsafe = {
    path: "/home/test/private/take.wav",
    recording: "data:audio/wav;base64,UklGRmock",
    body: "SKILL.md\nFixture skill body",
    token: "sk-proj-private",
    stagedToken: "f5d94e55-5233-49e3-9ad4-2613d1274dba",
    secret: "fixture-private-credential",
  };
  const source = {
    reference: { ...unsafe, id: unsafe.path, name: "参考曲 A.wav", ready: true },
    bundles: [{ ...unsafe, id: unsafe.token, name: unsafe.path, ready: true }],
    styles: [{ ...unsafe, id: unsafe.body, name: unsafe.secret }],
    takes: [{ ...unsafe, id: unsafe.stagedToken, name: unsafe.recording }],
    sounds: [
      { ...unsafe, id: "sound-a", name: "Studio Piano", playable: true },
      { id: "sound-b", name: "C:\\Users\\local\\private.sf2", playable: "yes" },
      { id: "sound-c", name: unsafe.token, playable: false },
      { id: "sound-d", name: "766f6361-1234-5678-9123-123456789abc.wav", playable: false },
      { id: "sound-e", name: "../private.sf2", playable: false },
      { id: "sound-f", name: "SKILL.md", playable: false },
    ],
    candidate: { ...emptyAssets().candidate, ...unsafe, mix: true, otherThread: true },
    delivery: { ...emptyAssets().delivery, ...unsafe },
  };
  const frozen = freezeAssetSummary(source);
  const summary = JSON.parse(frozen.split("\n")[1]);
  assert.deepEqual(Object.keys(summary), ["candidate", "delivery", "reference", "bundles", "styles", "takes", "sounds"]);
  assert.deepEqual(summary.candidate, { transaction: false, mix: true, vocal: false, bass: false, other_thread: true });
  assert.deepEqual(summary.delivery, { wav: true, midi: true, stems: true, score: true, daw: true, package: true, vocal_bundle: true });
  assert.deepEqual({ ...summary.reference, id: undefined }, { id: undefined, name: "参考曲 A", ready: true });
  assert.equal(summary.takes[0].name, "待选 Take");
  assert.equal(summary.sounds[0].name, "Studio Piano");
  assert.ok([summary.bundles[0], summary.styles[0], ...summary.sounds.slice(1)].every(item => item.name === undefined));
  assert.ok([summary.reference, ...summary.bundles, ...summary.styles, ...summary.takes, ...summary.sounds]
    .every(item => /^[a-f0-9]{24}$/.test(item.id)));
  for (const mark of [...Object.values(unsafe), "SKILL.md", "private.sf2", "766f6361-", "stagedToken", "secret"]) {
    assert.ok(!frozen.includes(mark), mark);
  }

  const many = Array.from({ length: 100 }, (_, i) => ({ id: "asset-" + i, name: "声".repeat(48), ready: true, playable: true }));
  const bounded = freezeAssetSummary({ ...emptyAssets(), bundles: many, styles: many, takes: many, sounds: many });
  const lists = JSON.parse(bounded.split("\n")[1]);
  assert.ok(Buffer.byteLength(bounded) <= 3072);
  for (const key of ["bundles", "styles", "takes", "sounds"]) assert.ok(lists[key].length <= 6);
  assert.equal(lists.bundles.length, 6);
  assert.ok(["styles", "takes", "sounds"].some(key => lists[key].length < 6), "the byte cap also binds");
  assert.equal(freezeAssetSummary(structuredClone(source)), frozen);
});

async function requestFixture({ text, history, assetSummary, vocalTask }) {
  const { createRequestStream } = await import("../src/pi-worker.mjs");
  const { streamSimple } = await import("@earendil-works/pi-ai/api/openai-completions");
  const limits = { contextWindow: 128_000, maxTokens: 4_096 };
  const model = { id: "style-fixture", api: "openai-completions", provider: "desktop",
    baseUrl: "https://fixture.invalid", input: ["text"], reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, ...limits };
  const wrapped = createRequestStream(streamSimple, { text, history, assetSummary, vocalTask,
    config: { modelId: model.id, baseUrl: model.baseUrl }, state: { revision: 1, tracks: [] },
    manualEdits: [], anchors: { invariants: "", lockedScopes: [] } }, limits);
  const packets = [];
  const messages = [{ role: "system", content: "fixture", timestamp: 0 },
    { role: "user", content: text, timestamp: 1 }];
  async function request() {
    const result = await wrapped.streamFn(model, { messages }, { apiKey: "fixture", fetch: async (_, init) => {
      packets.push(JSON.parse(init.body).messages);
      const choice = { index: 0, delta: { role: "assistant", content: "收到" }, finish_reason: "stop" };
      return new Response("data: " + JSON.stringify({ choices: [choice] }) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } });
    } }).result();
    assert.equal(result.stopReason, "stop");
    return packets.at(-1).map(message => typeof message.content === "string"
      ? message.content : message.content?.map(part => part.text ?? "").join("") ?? "");
  }
  return { messages, request, wrapped };
}

test("explicit and inferred vocal retune guidance stays in the active user tail", async () => {
  const { emptyHistory } = await import("../src/context-manager.ts");
  const { VOCAL_GUIDANCE, VOCAL_MIX_GUIDANCE } = await import("../../music_agent_core/packages/music-domain/src/composition-guidance.ts");
  const text = "请检查当前片段。";
  const draft = vocalRetuneDraft(text);
  assert.equal(draft.draft, text);
  assert.deepEqual(vocalRetuneDraft(""), { draft: vocalRetuneOption.prompt, vocalTask: "vocal-retune", chatMode: "edit" });
  const history = emptyHistory();
  const neutral = await (await requestFixture({ text, history })).request();
  assert.ok(neutral.every(message => !message.includes(VOCAL_GUIDANCE)));
  for (const [request, vocalTask] of [[text, draft.vocalTask], ["请修正人声音准。", undefined]]) {
    const packet = await (await requestFixture({ text: request, history, vocalTask })).request();
    assert.deepEqual(packet.slice(0, -1), neutral.slice(0, -1));
    assert.ok(packet.at(-1).startsWith(request + "\n\n本轮指令"));
    assert.ok(packet.at(-1).includes(VOCAL_GUIDANCE));
    assert.ok(!packet.at(-1).includes(VOCAL_MIX_GUIDANCE));
  }
});

test("the frozen asset prefix survives follow-up requests and a changed prefix clears calibration", async () => {
  const { emptyHistory, freezeAssetSummary, historyWithAssetPrefix } = await import("../src/context-manager.ts");
  const assets = { ...emptyAssets(), styles: [{ id: "jazz", name: "爵士" }] };
  const frozen = freezeAssetSummary(assets);
  const history = historyWithAssetPrefix({
    ...emptyHistory(), lastModelId: "style-fixture", lastProtocol: "openai-completions",
  }, frozen);
  const prior = { ...history, lastUsage: { estimatedTokens: 1_000, measuredTokens: 3_000 },
    messages: [{ role: "user", content: "历史意图", timestamp: 1 }] };
  assert.equal(historyWithAssetPrefix(prior, frozen), prior);
  const fixture = await requestFixture({ text: "保留旋律，改成爵士摇摆", history: prior, assetSummary: frozen });
  const original = await fixture.request();
  assert.equal(original[1], frozen);
  assert.equal(fixture.wrapped.terminal().usage.calibration, 3);
  assets.styles[0].name = "民谣";
  const changed = freezeAssetSummary(assets);
  fixture.messages.push({ role: "user", content: "保持原调", timestamp: 2 });
  assert.deepEqual((await fixture.request()).slice(0, original.length), original);
  const next = historyWithAssetPrefix(prior, changed);
  assert.equal(next.lastUsage, null);
  assert.equal(next.messages, prior.messages);
  assert.equal(prior.lastUsage.measuredTokens, 3_000);
  const nextFixture = await requestFixture({ text: "继续", history: next, assetSummary: changed });
  const nextPacket = await nextFixture.request();
  assert.equal(nextPacket[1], changed);
  assert.ok(!nextPacket.includes(frozen));
  assert.equal(nextFixture.wrapped.terminal().usage.calibration, 1);
});
