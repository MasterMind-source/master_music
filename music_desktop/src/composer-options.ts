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
export type CreationMode = "direct" | "guided";
export const blueprintFields = {
  style: "曲风 / 风格",
  mood: "情绪 / 意象",
  key: "调式与主音",
  meter: "拍号",
  bpm: "速度 BPM",
  duration: "目标小节数 / 时长",
  lead: "主奏乐器",
  backing: "伴奏与律动声部",
  space: "空间与音色质感",
  structure: "段落与动态设计",
  constraints: "特别要求或禁忌",
};
export const blueprintPlaceholders: Record<keyof typeof blueprintFields, string> = {
  style: "如 现代室内乐 / 爵士华尔兹 / 电影配乐",
  mood: "如 雨后初晴、克制温暖、微带悬疑",
  key: "如 D 多利亚 / F 大调 / 羽调式",
  meter: "如 3/4 / 6/8 / 5/4 / 变拍",
  bpm: "如 88 / 108",
  duration: "如 40 小节 / 约 90 秒",
  lead: "如 温暖中音单簧管、大提琴交替",
  backing: "如 钢琴分解、原声低音、轻刷鼓",
  space: "如 温暖室内混响、近场干脆",
  structure: "如 前奏仅钢琴独奏 → 主歌进大提琴 → 副歌全编制推高 → 尾声抽空渐弱",
  constraints: "如 避免高音刺耳、钢琴配合延音踏板、保留明显换气留白",
};
export type BlueprintDraft = Partial<Record<keyof typeof blueprintFields, string>>;

export function compileBlueprintPrompt(draft: BlueprintDraft, freeText: string): string {
  const lines = (Object.keys(blueprintFields) as (keyof BlueprintDraft)[]).flatMap(field => {
    const value = draft[field]?.trim();
    return value ? [`- ${blueprintFields[field]}：${value}`] : [];
  });
  if (!lines.length) return freeText.trim();
  return ["创作蓝图", lines.join("\n"), freeText.trim()].filter(Boolean).join("\n\n");
}

export type TurnPreferences = {
  creationMode?: CreationMode;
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
export function defaultEffortForModel(protocol: string, modelId: string, configuredDefault?: Effort): Effort {
  return configuredDefault ?? (availableEfforts(protocol, modelId).includes("high") ? "high" : "auto");
}

export function checkedCreationMode(value: unknown): CreationMode {
  if (value === undefined || value === "direct") return "direct";
  if (value === "guided") return value;
  throw Error("创作模式无效");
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
