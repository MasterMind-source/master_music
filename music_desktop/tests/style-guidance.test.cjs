const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { mkdtempSync, realpathSync, rmSync } = require("node:fs");
const { registerHooks } = require("node:module");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const { buildSync } = require("esbuild");
const { checkedCreationMode, explicitStyleIntent, requestsReference, styleFeatures } = require("../src/composer-options.ts");
const { commandPhase, currentGuidance, plainSkeleton, styleRequestFor, styleSkeletonDraft, styleSkeletonSections,
  styleSkeletonForReply, styleSkeletonText, taskGuidance } = require("../src/workspace-task.ts");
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

test("only explicit requests and exact slash commands enter guidance", () => {
  for (const [kind, text] of [
    ["imitate", "借鉴参考曲的风格写一首新歌"],
    ["imitate", "请模仿这首歌的曲风，创作一首原创歌曲"],
    ["restyle", "请保留原旋律，改成爵士摇摆"],
    ["restyle", "旋律不变，换成民谣"],
    ["restyle", "保留旋律换风格"],
  ]) {
    assert.equal(explicitStyleIntent(text), kind);
    assert.deepEqual(styleRequestFor(text), { action: "start", kind, text });
  }
  assert.deepEqual(styleRequestFor("/imitate"), { action: "start", kind: "imitate", text: "" });
  assert.deepEqual(styleRequestFor("/imitate last"), { action: "start", kind: "imitate", text: "last" });
  assert.deepEqual(styleRequestFor("/restyle 温暖的爵士摇摆"), { action: "start", kind: "restyle", text: "温暖的爵士摇摆" });
  for (const text of ["保留主旋律，调整一下编曲", "写一首爵士风格的歌", "参考这首歌的混音风格",
    "保留旋律，贝斯换成摇滚风格", "保留旋律，副歌换风格", "把钢琴的音量降一点", "保留旋律，改成爵士鼓",
    "不要模仿这首歌的风格写新歌", "保留旋律，不换风格", "如何保留旋律换风格？", "解释一下借鉴风格写新歌",
    "参考歌曲的风格，调整音色", "/restyler jazz", "/mix", "爵士摇摆", "确认骨架"])
    assert.equal(styleRequestFor(text), undefined, text);
});

const binding = { taskId: "a", root: "/project/a", generation: "first", revision: 7 };
const preview = { taskId: "a", revision: 7, kind: "restyle", phase: "confirm", token: "once" };

test("instrument changes stay in chat and the reference answer is scoped to the active prompt", () => {
  for (const text of ["保留旋律，把小提琴改成电子琴", "保留旋律，换成爵士吉他", "旋律不变，把长笛换成民谣吉他"]) {
    assert.equal(explicitStyleIntent(text), undefined);
    assert.equal(styleRequestFor(text, preview), undefined);
  }
  assert.equal(styleRequestFor("保留旋律，把整首歌改成电子风格").kind, "restyle");
  const text = "参考上次读取的音频";
  const reference = { ...preview, kind: "imitate", phase: "reference" };
  assert.deepEqual(styleRequestFor(text, reference), { action: "start", kind: "imitate", text });
  assert.deepEqual(styleRequestFor(text, { ...reference, kind: "transcribe" }),
    { action: "start", kind: "transcribe", text: "last" });
  for (const current of [undefined, preview, { ...reference, phase: "ready" }, { ...reference, phase: "inspect" }])
    assert.equal(styleRequestFor(text, current), undefined);
});

test("explicit transcription and /transcribe share guidance without losing command arguments", () => {
  const start = { action: "start", kind: "transcribe", text: "" };
  assert.deepEqual(styleRequestFor("/transcribe"), start);
  for (const text of ["帮我扒谱", "请把这段音频转录为 MIDI", "参考音频扒谱与分析", "给这首歌扒谱"]) {
    assert.equal(explicitStyleIntent(text), "transcribe");
    assert.deepEqual(styleRequestFor(text), start);
  }
  for (const args of ["providers", "last provider=auto out=draft.mid", '"my  take.wav" provider=deterministic_draft'])
    assert.deepEqual(styleRequestFor("/transcribe " + args), { ...start, text: args });
  for (const text of ["如何扒谱？", "不要扒谱", "讨论音频转录", "/transcriber last"])
    assert.equal(styleRequestFor(text), undefined);
});

test("a plain skeleton has contiguous ranges and cannot confirm itself", () => {
  const text = "骨架 C 主歌: C G Am F; 副歌：F G|C";
  assert.deepEqual(plainSkeleton(text), { key: "C", sections: [
    { section_id: "主歌", start_bar: 0, end_bar: 4, chords: ["C", "G", "Am", "F"] },
    { section_id: "副歌", start_bar: 4, end_bar: 6, chords: ["F", "G|C"] },
  ] });
  assert.throws(() => plainSkeleton("骨架 C 主歌"));
  assert.equal(styleRequestFor(text), undefined);
  assert.deepEqual(styleRequestFor(text, preview), { action: "skeleton", token: "once", text });
  assert.deepEqual(styleRequestFor(text, { ...preview, phase: "skeleton" }), { action: "skeleton", token: "once", text });
  assert.equal(styleRequestFor("确认", preview), undefined);
  assert.equal(styleRequestFor("爵士摇摆", { ...preview, phase: "style" }).kind, "restyle");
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
  assert.deepEqual(styleRequestFor(text, preview), { action: "skeleton", token: "once", text });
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
  const edit = styleRequestFor(styleSkeletonText(draft), preview);
  assert.equal(edit.action, "skeleton");
  assert.equal(session.take(binding, edit.token), preview);
  assert.equal(recipeSkeletonSchema.safeParse(plainSkeleton(edit.text)).success, false);
  assert.throws(() => session.take(binding, preview.token), /过期/);
  const retry = { ...preview, phase: "skeleton", token: "retry" };
  session.set(binding, retry.token, retry);
  draft.sections[1].name = "B";
  const corrected = styleRequestFor(styleSkeletonText(draft), retry);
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
  assert.equal(requestsReference("调整鼓组混音", id), false);
  assert.equal(requestsReference("$" + id + "-other", id), false);
  assert.equal(requestsReference("$" + id + " 写新歌", id), true);
  assert.equal(requestsReference("借鉴参考曲的风格写新歌", id), true);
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
