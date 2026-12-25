import { modelEfforts } from "./model-efforts.generated.ts";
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
export const styleFeatures = {
  imitate: "借鉴风格写新歌",
  restyle: "保留旋律换风格",
  transcribe: "参考音频扒谱与分析",
} as const;
export type StyleFeature = keyof typeof styleFeatures;
export const vocalRetuneOption = {
  id: "vocal-retune",
  label: "人声录制与精修",
  prompt: "请为当前人声片段做自然修音，保留呼吸和颤音，生成 A/B 候选供我试听。",
} as const;
export type VocalTask = typeof vocalRetuneOption.id;

// Only an affirmative, whole-song request should leave the ordinary chat path.
export function explicitStyleIntent(raw: string): StyleFeature | undefined {
  const text = raw.trim();
  if (!text || text.startsWith("/") || text.length > 400) return;
  const indirect = /[?？“”「」"`]|怎么|如何|能否|是否|吗[。！]?$|如果|假如|解释|讨论|举例|不要|不用|无需|别|不想|不需要|取消|不(?:再|要)?(?:模仿|参考|借鉴|保留|换|改成|改变)|\b(?:don't|not|how|if|explain)\b/iu;
  const localEdit = /混音|混响|音量|增益|音色|声像|轨道|音轨|鼓点|鼓组|爵士鼓|低音|贝斯|伴奏|选区|小节|主歌|副歌|前奏|尾奏|\b(?:mix|track|edit|volume|bass|drums?)\b/iu;
  if (indirect.test(text) || localEdit.test(text)) return;
  const transcribe = /^(?:请|请帮我|帮我|我想|麻烦你)?(?:给|为|把|将|对)?(?:这段音频|这首歌|这首曲子|参考曲|参考音频|音频|上次读取的音频)?\s*(?:扒(?:个|一下|成)?谱|转谱|转录|(?:扒|转录|转)(?:成|为)\s*MIDI)(?:与分析|并分析)?[。！]?$/iu;
  if (transcribe.test(text) ||
      /^(?:please )?transcribe (?:this|the) (?:song|audio|recording)(?: to midi)?[.!]?$/iu.test(text)) return "transcribe";
  const instrumentSwap = /(?:琴|吉他|笛|箫|号|管|鼓|萨克斯|合成器)(?:的声音)?(?:改成|改为|换成|变成)|(?:电子|爵士|摇滚|民谣)(?:琴|钢琴|吉他|鼓|贝司|合成器)/u;
  const preserve = /(?:保留|保持|沿用|不改动?)(?:原(?:有|曲)?的?|这首歌的?)?主?旋律|主?旋律(?:保持)?不(?:变|动|改)|\b(?:keep|preserve) (?:the )?(?:original )?melody\b/iu;
  const change = /(?:换|改|变)(?:一?个|一下|成|为|下)?(?:新)?(?:风格|曲风)|(?:换成|改成|改为|改编成|重编成|变成)(?:爵士|摇摆|民谣|摇滚|电子|国风|中国风|流行|管弦|电影配乐|低保真|lo-?fi|jazz|rock|folk)|\b(?:restyle|change (?:the )?style)\b/iu;
  if (preserve.test(text) && change.test(text) && !instrumentSwap.test(text)) return "restyle";
  const borrow = /(?:模仿|仿照|借鉴|参考|仿写).{0,42}(?:风格|曲风)/u;
  const compose = /(?:写|创作|生成|做)(?:一首|首|一支|一段|个)?(?:新的?|原创的?)?(?:歌|曲|音乐|作品)/u;
  if ((borrow.test(text) && compose.test(text)) ||
      /^(?:请|帮我|请帮我|我想)?(?:模仿|仿写)(?:这首歌|这段音频|参考曲|它)的?(?:风格|曲风)[。！]?$/u.test(text) ||
      /\b(?:write|compose|create) (?:a )?(?:new |original )?(?:song|piece) in the style of\b/iu.test(text)) return "imitate";
}

export function requestsReference(text: string, skillId: string) {
  if (text.startsWith("/")) return false;
  if (explicitStyleIntent(text) === "imitate" || text.startsWith("借鉴所选参考曲的风格写一首新歌。")) return true;
  return Array.from(text.matchAll(/(?<![a-zA-Z0-9_$-])\$([a-z0-9][a-z0-9-]{0,63})(?![a-zA-Z0-9_-])/gu))
    .some(match => match[1] === skillId);
}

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
export const blueprintFieldKeys = Object.keys(blueprintFields) as (keyof BlueprintDraft)[];
export const blueprintBasicFieldKeys: readonly (keyof BlueprintDraft)[] = ["style", "mood", "duration", "lead"];
export const blueprintAdvancedFieldKeys = blueprintFieldKeys.filter(field => !blueprintBasicFieldKeys.includes(field));

export function blueprintEntries(draft: BlueprintDraft = {}) {
  return blueprintFieldKeys.flatMap(field => {
    const value = draft[field]?.trim();
    return value ? [[field, value] as const] : [];
  });
}

export const BLUEPRINT_KEY_ROOTS = [
  "C",
  "C♯/D♭",
  "D",
  "E♭",
  "E",
  "F",
  "F♯/G♭",
  "G",
  "A♭",
  "A",
  "B♭",
  "B",
] as const;

export const BLUEPRINT_KEY_MODES = [
  "大调",
  "小调",
  "和声小调",
  "多利亚",
  "混合利底亚",
  "利底亚",
  "弗里吉亚",
  "宫调式",
  "商调式",
  "角调式",
  "徵调式",
  "羽调式",
] as const;

export const BLUEPRINT_METERS = [
  "4/4",
  "3/4",
  "6/8",
  "2/4",
  "5/4",
  "7/8",
  "12/8",
  "变拍",
] as const;

const ROOT_ALIASES: Record<string, (typeof BLUEPRINT_KEY_ROOTS)[number]> = {
  "C": "C",
  "C#": "C♯/D♭",
  "C♯": "C♯/D♭",
  "Db": "C♯/D♭",
  "D♭": "C♯/D♭",
  "C#/Db": "C♯/D♭",
  "C♯/D♭": "C♯/D♭",
  "D": "D",
  "D#": "E♭",
  "D♯": "E♭",
  "Eb": "E♭",
  "E♭": "E♭",
  "E": "E",
  "F": "F",
  "F#": "F♯/G♭",
  "F♯": "F♯/G♭",
  "Gb": "F♯/G♭",
  "G♭": "F♯/G♭",
  "F#/Gb": "F♯/G♭",
  "F♯/G♭": "F♯/G♭",
  "G": "G",
  "G#": "A♭",
  "G♯": "A♭",
  "Ab": "A♭",
  "A♭": "A♭",
  "A": "A",
  "A#": "B♭",
  "A♯": "B♭",
  "Bb": "B♭",
  "B♭": "B♭",
  "B": "B",
};

const MODE_SET = new Set<string>(BLUEPRINT_KEY_MODES);
const METER_SET = new Set<string>(BLUEPRINT_METERS);
const ROOT_KEYS_BY_LENGTH = Object.keys(ROOT_ALIASES).sort((a, b) => b.length - a.length);

export function formatBlueprintKey(root: string, mode: string): string {
  const cleanRoot = root.trim();
  const cleanMode = mode.trim();
  if (cleanRoot && cleanMode) return `${cleanRoot} ${cleanMode}`;
  return cleanRoot || cleanMode;
}

export function parseBlueprintKey(value?: string): {
  root: string;
  mode: string;
  custom: string;
  isCustom: boolean;
} {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return { root: "", mode: "", custom: "", isCustom: false };
  if (MODE_SET.has(trimmed)) {
    return { root: "", mode: trimmed, custom: "", isCustom: false };
  }
  for (const key of ROOT_KEYS_BY_LENGTH) {
    if (trimmed === key) {
      return { root: ROOT_ALIASES[key], mode: "", custom: "", isCustom: false };
    }
    if (trimmed.startsWith(key)) {
      const rest = trimmed.slice(key.length).trim();
      if (rest && MODE_SET.has(rest)) {
        return { root: ROOT_ALIASES[key], mode: rest, custom: "", isCustom: false };
      }
    }
  }
  return { root: "", mode: "", custom: value ?? "", isCustom: true };
}

export function parseBlueprintMeter(value?: string): {
  preset: string;
  custom: string;
  isCustom: boolean;
} {
  const trimmed = (value ?? "").trim();
  if (!trimmed) return { preset: "", custom: "", isCustom: false };
  if (METER_SET.has(trimmed)) return { preset: trimmed, custom: "", isCustom: false };
  return { preset: "", custom: value ?? "", isCustom: true };
}

export function compileBlueprintPrompt(draft: BlueprintDraft, freeText: string): string {
  const text = freeText.trim();
  if (text.startsWith("/")) return text;
  const lines = blueprintEntries(draft).map(([field, value]) => `- ${blueprintFields[field]}：${value}`);
  if (!lines.length) return text;
  return ["创作蓝图", lines.join("\n"), text].filter(Boolean).join("\n\n");
}

export type TurnPreferences = {
  referenceAction?: string;
  vocalTask?: VocalTask;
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

export type ModelRoleHint = {
  badge: string;
  detail: string;
  recommended?: boolean;
};

export function modelRoleHint(modelId?: string): ModelRoleHint | null {
  if (!modelId) return null;
  const id = modelId.trim().toLowerCase();
  if (/gpt-6\.3-astra|\bastra\b/.test(id)) {
    return {
      badge: "高阶作曲推荐",
      detail: "完整编曲、复杂多轨织体与长乐句连贯性表现更佳",
      recommended: true,
    };
  }
  if (/gpt-6(?:\.\d+)?-sol|\bsol\b/.test(id)) {
    return {
      badge: "日常快修",
      detail: "响应轻快，适合局部改轨、混音微调与日常快速迭代",
    };
  }
  return null;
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
