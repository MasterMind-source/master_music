export type ReplyStyleId = "producer" | "detailed" | "creative" | "concise";

export const REPLY_STYLES = {
  producer: {
    id: "producer",
    label: "专业制作人",
    description: "像制作人一样协作，解释改动效果并建议下一步。",
    instruction:
      "像并肩协作的专业音乐制作人，自然有温度；每次编曲或调整后清晰说明和弦、律动、音色搭配思路与改动效果，并给出 1–2 个实用的下一步创作方向。",
  },
  detailed: {
    id: "detailed",
    label: "详尽教学",
    description: "分段解析乐理和编曲，帮助理解每一步修改。",
    instruction:
      "展开完整的乐理与编曲解析（和声进行、音区分配、节奏型、力度层次与混音建议），用结构化分段和要点讲解，适合深入理解每一步修改。",
  },
  creative: {
    id: "creative",
    label: "灵感搭档",
    description: "结合曲风氛围，分享配器、段落转折和变奏灵感。",
    instruction:
      "更有画面感与情绪张力，结合曲风氛围主动提供配器灵感、段落转折与创意变奏思路，交流生动有启发。",
  },
  concise: {
    id: "concise",
    label: "精简高效",
    description: "快速了解实际改动和核心参数。",
    instruction:
      "直奔主题、简明扼要，仅列出实际完成的工程改动与核心参数。",
  },
} as const satisfies Record<
  ReplyStyleId,
  { id: ReplyStyleId; label: string; description: string; instruction: string }
>;

export function resolveReplyStyle(value: unknown): ReplyStyleId {
  return typeof value === "string" && Object.hasOwn(REPLY_STYLES, value)
    ? (value as ReplyStyleId)
    : "producer";
}
