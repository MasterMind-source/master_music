const test = require("node:test");
const assert = require("node:assert/strict");
const { filterSkills } = require("../src/skill-filter.ts");

const skills = [
  { id: "piano-style", name: "古典钢琴", description: "独奏编配", category: "genre", source: "builtin", mode: "auto" },
  { id: "mix-review", name: "混音审听", description: "核对低频平衡", category: "craft", source: "builtin", mode: "off" },
  { id: "user-review", name: "个人审听", description: "核对低频平衡", category: "custom", source: "user", mode: "pinned" },
  { id: "project-review", name: "工程审听", description: "核对低频平衡", category: "custom", source: "project", mode: "off" },
];

test("skill search matches all terms across names, $IDs, descriptions and labels", () => {
  assert.deepEqual(filterSkills(skills, "  $PIANO-STYLE\t古典 官方  ", "all", "all"), [skills[0]]);
  assert.deepEqual(filterSkills(skills, "工艺 低频", "all", "all"), [skills[1]]);
  assert.deepEqual(filterSkills(skills, "低频 缺失", "all", "all"), []);
  assert.deepEqual(filterSkills(skills, " \t ", "all", "all"), skills);
});

test("skill category, source and enabled scopes intersect with search and preserve order", () => {
  assert.deepEqual(filterSkills(skills, "低频", "custom", "project"), [skills[3]]);
  assert.deepEqual(filterSkills(skills, "低频", "custom", "user"), [skills[2]]);
  assert.deepEqual(filterSkills(skills, "低频", "craft", "builtin"), [skills[1]]);
  assert.deepEqual(filterSkills(skills, "低频", "craft", "enabled"), []);
  assert.deepEqual(filterSkills(skills, "", "all", "enabled"), [skills[0], skills[2]]);
});

test("natural style searches find all official references without enabling them", async () => {
  const { createSkillStore } = await import("../build/runtime/session.mjs");
  const { resolve } = require("node:path");
  const root = resolve(__dirname, "../build/runtime/skills");
  const refs = createSkillStore(root, resolve(root, "unused"), resolve(root, "unused-user"))
    .list().filter(s => s.id.startsWith("ref-"));
  const prompts = {
    "piano-classical-sonata": "写一首海顿奏鸣曲",
    "piano-fugue-counterpoint": "试试钢琴赋格",
    "piano-romantic-etude": "想练肖邦式琶音",
    "piano-romantic-miniature": "来段抒情钢琴",
    "piano-impressionist-color": "Debussy 印象派",
    "genre-baroque-organ": "来一段管风琴独奏",
    "genre-classical-guitar": "写首古典吉他曲",
    "genre-classical-orchestra": "创作管弦乐合奏",
    "genre-satb-hymn": "写首SATB赞美诗",
    "genre-romantic-lied": "舒曼艺术歌曲伴奏",
  };
  assert.equal(refs.length, 10);
  const before = structuredClone(refs);
  for (const [id, query] of Object.entries(prompts)) {
    assert.deepEqual(filterSkills(refs, query, "genre", "builtin").map(s => s.id), ["ref-" + id]);
    assert.deepEqual(filterSkills(refs, query, "craft", "all"), []);
  }
  assert.equal(filterSkills(refs, "参考 ref-piano", "genre", "builtin").length, 5);
  assert.deepEqual(filterSkills(refs, "Mozart symphony", "all", "all").map(s => s.id),
    ["ref-genre-classical-orchestra"]);
  assert.deepEqual(refs, before);
  assert.ok(refs.every(s => !s.allow_implicit_invocation && !s.projectPinned));
});
