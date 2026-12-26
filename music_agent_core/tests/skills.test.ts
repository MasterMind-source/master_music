import { parse } from "yaml";
import { buildCacheStableContext } from "../packages/pi-core/src/context-optimizer.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { copyProjectSkills, createSkillStore, createTurnSkills, parseSkill } from "../packages/pi-core/src/skills.ts";
import { buildContextWithSystemHook, registerMusicSkills } from "../packages/pi-core/src/pi-session-bridge.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { v2ToolSchemas } from "../packages/pi-core/src/v2-tool-schemas.ts";
import { createMusicToolExecutor } from "../packages/pi-core/src/tool-executor.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "music-skills-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const builtin = join(root, "builtin"), user = join(root, "user"), project = join(root, "project");
  return { builtin, user, project, store: createSkillStore(builtin, project, user) };
}

function builtinSkill(root: string, id: string, content: string) {
  const directory = join(root, id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), content);
}

const input = (id: string, body = "用户正文") => ({ id, name: id, description: "简短触发说明", body });
const load = (id: string) => ({ action: "load", skill_id: id });

test("skill YAML supports defaults, quoted values and folded descriptions and validates fields", () => {
  assert.deepEqual(parseSkill("---\r\nname: '复古: 合成器'\r\ndescription: >-\r\n  合成器\r\n  创作\r\n---\r\n正文", "/tmp/analog"), {
    id: "analog", name: "复古: 合成器", description: "合成器 创作", body: "正文",
    category: "custom", allow_implicit_invocation: true,
  });
  for (const field of ["id: ../escape", "category: bad", "allow_implicit_invocation: 'false'", "name: 123", "description: |\n  多行"]) {
    const metadata = field.startsWith("name:") ? "description: desc" : field.startsWith("description:") ? "name: x" : "name: x\ndescription: desc";
    assert.throws(() => parseSkill(`---\n${metadata}\n${field}\n---\n正文`, "analog"));
  }
  assert.throws(() => parseSkill("ignored\n---\nname: x\ndescription: z\n---\n", "analog"));
});

test("user skill overrides builtin, project pin stays workspace-local, deleting user restores builtin", t => {
  const { builtin, user, project, store } = fixture(t);
  assert.deepEqual(store.list(), []);
  builtinSkill(builtin, "swing", "---\nname: 原版\ndescription: 摇摆\ncategory: genre\n---\n内置正文");
  assert.equal(store.get("swing").source, "builtin");
  assert.equal(store.saveUser(input("swing")).overriddenBuiltin, true);
  store.setProjectPinned("swing", true);
  assert.equal(store.get("swing").projectPinned, true);
  assert.equal(createSkillStore(builtin, project + "-other", user).get("swing").projectPinned, false);
  assert.deepEqual(JSON.parse(readFileSync(join(project, "skills.json"), "utf8")), {
    version: 2, modes: {}, pins: ["user:swing:" + store.get("swing").bodySha256],
  });
  store.deleteUser("swing");
  assert.deepEqual([store.get("swing").source, store.get("swing").projectPinned, store.get("swing").body], ["builtin", false, "内置正文"]);
  assert.throws(() => store.saveUser(input("swing", "音".repeat(22000))), /UTF-8/);
  assert.throws(() => store.deleteUser("../swing"), /ID/);
});

test("project authorization is specific to reviewed content and the fork copies only matching grants", t => {
  const { builtin, user, project, store } = fixture(t);
  const global = store.saveUser(input("reference"));
  store.setMode(global.id, "pinned", global);
  const draft = store.saveProject(input(global.id, "项目草稿"));
  assert.deepEqual([draft.source, draft.mode, draft.projectPinned], ["project", "off", false]);
  assert.throws(() => store.setMode(draft.id, "auto", global), /重新审核/);
  assert.throws(() => store.setMode(draft.id, "auto"), /审核/);
  store.setMode(draft.id, "auto", draft);
  store.setProjectPinned(draft.id, true, draft);
  const branch = project + "-fork";
  copyProjectSkills(project, branch, builtin);
  const fork = createSkillStore(builtin, branch, user);
  assert.deepEqual(fork.get(draft.id), store.get(draft.id));
  const edited = fork.saveProject(input(draft.id, "修订"));
  assert.deepEqual([edited.mode, edited.projectPinned], ["off", false]);
  assert.throws(() => fork.setProjectPinned(edited.id, true, draft), /重新审核/);
  fork.deleteProject(draft.id);
  assert.deepEqual([fork.get(draft.id).source, fork.get(draft.id).mode], ["user", "pinned"]);
  assert.equal(store.get(draft.id).projectPinned, true);
});

test("current generated audio requires explicit turn intent and a matching grant for automatic authorization", t => {
  const { builtin, project, user, store } = fixture(t);
  const id = "audio-reference-" + "a".repeat(20);
  // Older audio drafts allowed implicit invocation. Their reference IDs still require intent.
  const body = "参考音频的节奏证据";
  const draft = { ...input(id, body), bodySha256: createHash("sha256").update(body).digest("hex") };
  assert.throws(() => store.saveGeneratedReference({ ...draft, body: body + "已变更" }, "action"), /skill_digest_mismatch/);
  assert.equal(store.list().length, 0);

  const grant = store.saveGeneratedReference(draft, "action");
  const generation = { actionId: "action", grants: [grant] };
  const details = createSkillStore(builtin, project, user).details();
  for (const turn of [
    createTurnSkills(details, "调整混音", [], { generation }),
    createTurnSkills(details, "$" + id),
    createTurnSkills(details, "$" + id, [], { generation: { ...generation, actionId: "later" } }),
    createTurnSkills(details, "$" + id, [], { generation: { ...generation, grants: [{ ...grant }] } }),
  ]) {
    assert.equal(turn.context, "");
    assert.throws(() => turn.load(load(id), "blocked"), /skill_unavailable/);
  }
  for (const turn of [
    createTurnSkills(details, "使用$" + id, [], { generation }),
    createTurnSkills(details, "按选中的参考写新歌", [], { generation, selectedIds: [id] }),
  ]) {
    assert.match(turn.context, /参考音频的节奏证据/);
    assert.equal(turn.load(load(id), "explicit"), body);
    assert.equal(turn.digests[0].sha256, draft.bodySha256);
    assert.equal(turn.loadDigests.get("explicit"), draft.bodySha256);
  }
  assert.equal(store.get(id).mode, "off");
  assert.equal(existsSync(join(project, "skills.json")), false);

  store.setMode(id, "off", store.get(id));
  assert.throws(() => createTurnSkills(store.details(), "$" + id, [], { generation })
    .load(load(id), "disabled"), /skill_unavailable/);
  store.setMode(id, "pinned", store.get(id));
  const unrelated = createTurnSkills(store.details(), "调整混音");
  assert.equal(unrelated.context, "");
  assert.throws(() => unrelated.load(load(id), "unrelated"), /skill_unavailable/);
  assert.equal(createTurnSkills(store.details(), "", [], { selectedIds: [id] }).load(load(id), "selected"), body);
});

test("reference grants reject replacements, edits and identical saves through the ordinary project editor", t => {
  const { builtin, project, user, store } = fixture(t);
  const id = "midi-reference-" + "b".repeat(20);
  const body = "MIDI fact";
  const draft = { ...input(id, body), bodySha256: createHash("sha256").update(body).digest("hex") };
  const grant = store.saveGeneratedReference(draft, "first");
  const selected = { selectedIds: [id], generation: { actionId: "first", grants: [grant] } };
  const checkBlocked = (details = store.details()) => {
    const turn = createTurnSkills(details, "使用选中的 MIDI", [], selected);
    assert.equal(turn.context, "");
    assert.throws(() => turn.load(load(id), "blocked"), /skill_unavailable/);
  };
  assert.equal(createTurnSkills(store.details(), "", [], selected).load(load(id), "generated"), body);

  const markdown = readFileSync(join(project, "skills", id, "SKILL.md"), "utf8");
  const otherProject = project + "-other";
  builtinSkill(join(otherProject, "skills"), id, markdown);
  checkBlocked(createSkillStore(builtin, otherProject, user).details());

  const file = join(project, "skills", id, "SKILL.md");
  writeFileSync(file, markdown.replace(body, "Different fact"));
  checkBlocked();
  writeFileSync(file, markdown.replace("简短触发说明", "外部修改说明"));
  assert.equal(store.get(id).bodySha256, draft.bodySha256);
  checkBlocked();
  rmSync(file);
  writeFileSync(file, markdown);
  checkBlocked();

  const newer = store.saveGeneratedReference(draft, "second");
  const current = { selectedIds: [id], generation: { actionId: "second", grants: [newer] } };
  checkBlocked();
  assert.equal(createTurnSkills(store.details(), "", [], current).load(load(id), "newer"), body);
  const saved = store.get(id);
  store.setMode(id, "pinned", saved);
  store.setProjectPinned(id, true, saved);
  store.saveProject(draft);
  assert.deepEqual([store.get(id).mode, store.get(id).projectPinned], ["off", false]);
  assert.throws(() => createTurnSkills(store.details(), "", [], current)
    .load(load(id), "saved"), /skill_unavailable/);
});

test("project skill access refuses symlinks in workspace parents, skill roots and files", t => {
  const { builtin, user, project, store } = fixture(t);
  const outside = project + "-outside";
  mkdirSync(outside);
  symlinkSync(outside, project, "dir");
  assert.throws(() => store.saveProject(input("draft")), /目录/);
  assert.throws(() => store.deleteProject("draft"), /目录/);
  assert.throws(() => copyProjectSkills(project, project + "-fork", builtin), /目录/);
  rmSync(project);
  mkdirSync(project);
  symlinkSync(outside, join(project, "skills"), "dir");
  assert.throws(() => store.list(), /目录/);
  assert.throws(() => store.saveProject(input("draft")), /目录/);
  rmSync(join(project, "skills"));
  store.saveProject(input("draft"));
  const file = join(project, "skills", "draft", "SKILL.md");
  rmSync(file);
  writeFileSync(join(outside, "SKILL.md"), "sentinel");
  symlinkSync(join(outside, "SKILL.md"), file);
  assert.throws(() => store.deleteProject("draft"), /技能文件/);
  assert.throws(() => copyProjectSkills(project, project + "-fork", builtin), /技能文件/);
  assert.equal(readFileSync(join(outside, "SKILL.md"), "utf8"), "sentinel");
  assert.throws(() => createSkillStore(builtin, project + "/../project", user).list(), /越界/);
});

test("progressive disclosure resolves off, explicit-only, global pins and exact mentions", t => {
  const { store } = fixture(t);
  store.saveUser({ ...input("manual", "隐藏正文"), allow_implicit_invocation: false });
  store.saveUser(input("off", "关闭正文"));
  store.saveUser(input("z-last", "惰性正文"));
  store.saveUser(input("a-first", "固定正文"));
  store.setMode("a-first", "pinned");
  store.setProjectPinned("off", true);
  store.setMode("off", "off");

  const implicit = createTurnSkills(store.details(), "$manual-long $off");
  assert.match(implicit.context, /固定正文/);
  assert.match(implicit.context, /Available music skills.*\n\$a-first.*\n\$z-last/u);
  assert.doesNotMatch(implicit.context, /manual|关闭正文|\$off|惰性正文/u);
  assert.throws(() => implicit.load(load("manual"), "1"), /skill_unavailable/);
  assert.throws(() => implicit.load(load("off"), "2"), /skill_unavailable/);
  assert.equal(implicit.load(load("z-last"), "3"), "惰性正文");
  assert.deepEqual(implicit.refs().map(ref => ref.via), ["pinned", "loaded"]);

  const explicit = createTurnSkills(store.details(), "使用$manual编曲");
  assert.match(explicit.context, /隐藏正文/);
  assert.equal(explicit.load(load("manual"), "4"), "隐藏正文");
  assert.equal(explicit.refs().find(ref => ref.id === "manual")?.via, "mention");
  store.setProjectPinned("manual", true);
  const pinned = createTurnSkills(store.details(), "");
  assert.equal(pinned.refs().find(ref => ref.id === "manual")?.via, "pinned");
  assert.equal(pinned.load(load("manual"), "5"), "隐藏正文");
});

test("UTF-8 turn and load caps share a budget and folding releases a previous load", t => {
  const { store } = fixture(t);
  for (const id of ["first", "second", "optional"]) store.saveUser(input(id, "音🎵".repeat(3500)));
  const turn = createTurnSkills(store.details(), "$first $second");
  const request = load("optional");
  const first = turn.load(request, "a");
  const second = turn.load(request, "b");
  assert.ok(Buffer.byteLength(first) <= 8192);
  assert.ok(Buffer.byteLength(turn.context + first + second) <= 24576);
  assert.doesNotMatch(turn.context + first + second, /�/u);
  assert.throws(() => turn.load(request, "c"), /skill_budget_exhausted/);
  turn.retainLoads(new Map([["b", Buffer.byteLength(second)]]));
  assert.equal(turn.load(request, "d"), first);
  assert.equal(turn.refs().filter(ref => ref.id === "optional").length, 1);
});

test("migration is durable, preserves enabled state and leaves existing skills intact", t => {
  const { store, user, builtin, project } = fixture(t);
  store.saveUser(input("collision"));
  const legacy = [
    { id: "collision", name: "旧版", body: "旧版正文", enabled: true },
    { id: "disabled", name: "关闭", body: "关闭正文", enabled: false },
  ];
  const first = store.migrateLegacy(legacy);
  assert.equal(first.migrated, 2);
  assert.equal(store.get("collision").body, "用户正文");
  assert.equal(first.skills.find(skill => skill.name === "旧版")?.mode, "pinned");
  assert.equal(store.get("disabled").mode, "off");
  const reopened = createSkillStore(builtin, project, user);
  assert.deepEqual(reopened.migrateLegacy(legacy), { migrated: 0, skills: first.skills });
});

test("the TUI hooks preserve an active skill receipt and restore its allowance when it leaves context", async t => {
  const { store, project } = fixture(t);
  store.saveUser(input("composite-test-skill", "测试指令".repeat(1200)));
  const events = new Map<string, (event: any) => unknown>();
  let tool: any;
  const skills = registerMusicSkills({
    on: (name: string, callback: (event: any) => unknown) => events.set(name, callback),
    registerTool: (definition: unknown) => { tool = definition; },
  }, project, store);
  const hook = buildContextWithSystemHook({ instruction: "static", memory: new MusicInvariantsMemory(), skills, keepRecentToolTurns: 0 });
  const message = { role: "user", content: [{ type: "text", text: "写音乐" }] };
  const system = { role: "system", content: "static" };
  events.get("message_start")!({ message });
  const before = await hook({ messages: [system, message] });
  assert.deepEqual(before.messages[1], message);
  assert.match(before.messages.at(-1).content[0].text, /\$composite-test-skill/);
  assert.doesNotMatch(before.messages.at(-1).content[0].text, /测试指令/);
  const request = load("composite-test-skill");
  const result = await tool.execute("first", request);
  const call = { role: "assistant", stopReason: "toolUse",
    content: [{ type: "toolCall", name: tool.name, id: "first", arguments: request }] };
  const receipt = { ...result, role: "toolResult", toolName: tool.name, toolCallId: "first" };
  const active = await hook({ messages: [...before.messages, call, receipt] });
  assert.deepEqual(active.messages.slice(-3, -1), [call, receipt]);
  assert.equal(active.messages.at(-1).customType, "music-working-memory");
  await hook({ messages: before.messages }); // Pi supplied a replay projection without the old load.
  assert.deepEqual(await tool.execute("second", request), result);
  store.setMode("composite-test-skill", "off");
  events.get("message_start")!({ message });
  const after = await hook({ messages: before.messages });
  assert.deepEqual(after.messages[0], before.messages[0]);
  assert.doesNotMatch(JSON.stringify(after.messages), /composite-test-skill/);
  await assert.rejects(tool.execute("third", request), /skill_unavailable/);
  assert.ok(!Object.hasOwn(v2ToolSchemas, tool.name));

});

test("a batch with a nested skill load is rejected before capability dispatch", async () => {
  const execute = createMusicToolExecutor(new MusicInvariantsMemory());
  const params = { steps: [{ op: "music_batch", steps: [{ tool: "music_skill", args: load("swing") }] }] };
  const result = await execute("music_batch", params, { operation: "batch", input: params },
    async () => { throw Error("unexpected capability invocation"); });
  assert.equal(result.error_code, "skill_not_supported_in_batch");
});

test("20 official skills keep the pure implicit catalog at 2055 B and survive folding intact, references require explicit selection", t => {
  const { project, user } = fixture(t);
  const root = join(import.meta.dirname, "../skills");
  const details = createSkillStore(root, project, user).details();
  assert.equal(details.length, 20);
  for (const family of ["piano", "genre"])
    assert.equal(details.filter(s => s.id.startsWith("ref-" + family + "-")).length, 5);
  const catalog = createTurnSkills(details, "写一首古典吉他曲和钢琴赋格");
  assert.equal(Buffer.byteLength(catalog.context, "utf8"), 2055);
  assert.equal(catalog.refs().length, 0);
  const mix = createTurnSkills(details, "$clean-mixing-spatial");
  for (const key of ["output_bus", "reverb.spatial_mode", "(node_id, slot)", "send_automation",
      "master.gain_automation", "suggested_master_trim_db"]) {
    assert.ok(mix.context.includes(key), key);
    assert.ok(!catalog.context.includes(key), key);
  }
  assert.match(mix.context, /stem_audit.*预审计/s);
  assert.match(mix.context, /input_trim_db.*gr_stats.*0 dB/s);
  assert.doesNotMatch(mix.context, /form_audit|target_relative_rms_db|suggested_mix_deltas/);
  for (const skill of details) {
    const { id, body, bodySha256 } = skill;
    const markdown = readFileSync(join(root, id, "SKILL.md"), "utf8");
    assert.ok(Buffer.byteLength(markdown) <= 8192, id);
    assert.deepEqual(Object.keys(parse(markdown.split(/^---\r?$/m)[1])).sort(),
      ["allow_implicit_invocation", "category", "description", "id", "name"]);
    assert.equal(parseSkill(markdown, id).body, body);
    if (id.startsWith("ref-")) {
      assert.equal(skill.category, "genre");
      assert.equal(skill.allow_implicit_invocation, false);
      assert.doesNotMatch(body, /pitch_class_beats|^\d+\|[a-f0-9]{24}\||^## \d+-\d+/m);
      assert.ok(!catalog.context.includes("$" + id));
      assert.throws(() => catalog.load(load(id), "implicit"), /skill_unavailable/);
    } else {
      assert.ok(catalog.context.includes("$" + id + " | " + skill.name + " | " + skill.description));
    }
    const turn = createTurnSkills(details, "$" + id);
    assert.deepEqual(turn.warnings, []);
    assert.equal(turn.digests[0].sha256, bodySha256);
    assert.ok(turn.context.includes(body));
    assert.equal(turn.load(load(id), id), body);
    const result = { role: "toolResult", toolName: "music_skill", toolCallId: id, content: [{ type: "text", text: body }] };
    const { messages } = buildCacheStableContext([{ role: "system", content: "prompt" }, result], "prompt", undefined,
      { keepRecentToolTurns: 0, protectedSkills: turn.loadDigests, skillContext: turn.context });
    turn.verify(messages);
    assert.throws(() => turn.verify(messages.map(m => m.role === "toolResult"
      ? { ...m, content: body.slice(1) } : m)), /skill_digest_mismatch/);
  }
});
