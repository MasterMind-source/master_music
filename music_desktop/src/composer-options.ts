import { modelEfforts } from "./model-efforts.generated";
export type Effort =
  "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelPick = { providerId: string; modelId: string; effort: Effort; useModelDefault?: boolean };
export type Skill = {
  id: string;
  name: string;
  body: string;
  enabled: boolean;
};
export type TurnPreferences = {
  ptc?: boolean;
  model?: ModelPick;
  skills?: { name: string; body: string }[];
};

export const effortLabels = {
  auto: "自动",
  minimal: "最低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最高",
};
export function modelThinking(protocol: string, model: string) {
  const provider = (
    {
      "openai-completions": "openai",
      "openai-responses": "openai",
      "anthropic-messages": "anthropic",
      "google-generative-ai": "google",
    } as Record<string, string>
  )[protocol];
  const id = model.replace(new RegExp("^" + provider + "/"), "");
  const matches = modelEfforts.filter((row) => row.provider === provider);
  const find = (key: string) =>
    matches.find((row) => (row.ids as readonly string[]).includes(key));
  return find(id) ?? find(id.replace(/-\d{4}-\d{2}-\d{2}$/, ""));
}
export function availableEfforts(protocol: string, model: string): Effort[] {
  return ["auto", ...(modelThinking(protocol, model)?.levels ?? [])];
}
export function checkedSkills(
  value: unknown,
): { name: string; body: string }[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 12)
    throw Error("最多可同时启用 12 个技能");
  return value.map((s) => {
    if (
      typeof s?.name !== "string" ||
      !s.name.trim() ||
      s.name.length > 80 ||
      typeof s.body !== "string" ||
      !s.body.trim() ||
      s.body.length > 8000
    )
      throw Error("技能名称或说明无效");
    return { name: s.name, body: s.body };
  });
}
