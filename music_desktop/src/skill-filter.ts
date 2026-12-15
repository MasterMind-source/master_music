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
    const haystack = `${s.name} ${s.id} $${s.id} ${s.description} ${skillCategoryLabels[s.category]} ${sourceLabel}`.toLowerCase();
    return words.every((w) => haystack.includes(w));
  });
}
