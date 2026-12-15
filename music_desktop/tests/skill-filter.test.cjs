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
