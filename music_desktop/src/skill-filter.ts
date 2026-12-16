import type { SkillSummary } from "./desktop-types";

export type SkillCategoryFilter = "all" | SkillSummary["category"];
export type SkillScopeFilter = "all" | "project" | "builtin" | "user" | "enabled";

export const skillCategoryLabels: Record<SkillSummary["category"], string> = {
  genre: "曲风",
  craft: "工艺",
  custom: "自定义",
};

export const skillCategoryFilters: { value: SkillCategoryFilter; label: string }[] = [
  { value: "all", label: "全部分类" },
  { value: "genre", label: "曲风" },
  { value: "craft", label: "工艺" },
  { value: "custom", label: "自定义" },
];

export const skillScopeFilters: { value: SkillScopeFilter; label: string }[] = [
  { value: "all", label: "全部来源" },
  { value: "project", label: "项目" },
  { value: "builtin", label: "官方" },
  { value: "user", label: "我的" },
  { value: "enabled", label: "已启用" },
];

// Search hints only. A search never pins a skill or grants model access.
const referenceHints: Record<string, RegExp> = {
  "ref-piano-classical-sonata": /奏鸣曲|sonata|haydn|海顿钢琴/,
  "ref-piano-fugue-counterpoint": /钢琴赋格|钢琴对位|三声模仿|mozart|fugue|counterpoint/,
  "ref-piano-romantic-etude": /琶音练习曲|肖邦|chopin|练习曲|[ée]tude/,
  "ref-piano-romantic-miniature": /抒情钢琴|钢琴小品|舒曼钢琴|schumann|miniature|träumerei/,
  "ref-piano-impressionist-color": /印象派|德彪西|debussy|impressionis[mt]/,
  "ref-genre-baroque-organ": /管风琴|托卡塔|bach|\borgan\b|toccata/,
  "ref-genre-classical-guitar": /古典吉他|尼龙弦|指弹|carcassi|guitar/,
  "ref-genre-classical-orchestra": /交响|管弦乐|弦乐切分|mozart|symphon|orchestr/,
  "ref-genre-satb-hymn": /合唱|圣咏|赞美诗|haydn|satb|hymn|choral/,
  "ref-genre-romantic-lied": /艺术歌曲|独唱|schumann|\blied(er)?\b|art-song/,
};

export function filterSkills(
  skills: readonly SkillSummary[],
  query: string,
  category: SkillCategoryFilter,
  scope: SkillScopeFilter,
): SkillSummary[] {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  return skills.filter((s) => {
    if (category !== "all" && s.category !== category) return false;
    if (scope === "project" && s.source !== "project") return false;
    if (scope === "builtin" && s.source !== "builtin") return false;
    if (scope === "user" && s.source !== "user") return false;
    if (scope === "enabled" && s.mode === "off") return false;
    if (!words.length) return true;
    const sourceLabel = s.source === "project" ? "项目" : s.source === "builtin" ? "官方" : "我的";
    const hint = s.source === "builtin" ? referenceHints[s.id] : undefined;
    const haystack = `${s.name} ${s.id} $${s.id} ${s.description} ${skillCategoryLabels[s.category]} ${sourceLabel}${hint ? " 参考 reference" : ""}`.toLowerCase();
    return words.every(w => haystack.includes(w) || hint?.test(w));
  });
}
