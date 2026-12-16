import { join, resolve } from "node:path";
import { createSkillStore, createTurnSkills, musicSkillTool } from "./skills.ts";
import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import type { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { buildCacheStableContext, type CacheStableContextResult, type FoldOptions } from "./context-optimizer.ts";
import { APP_NAME } from "./branding.ts";
import { buildFullSongContextGuidance } from "./v2-tools-contract.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";

/** Shared Pi session policy and hook registration for both isolated entry points. */
export const V2_OP_MAP = {
  music_project: "project",
  music_inspect: "inspect_view",
  music_sound: "sound",
  music_style: "style",
  music_arrange: "arrange",
  music_revise: "revise",
  music_mix: "mix",
  music_audition_render: "audition_render",
  music_analyze: "analyze",
  music_batch: "batch",
} as const;

export const CODING_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);

export function createAutoFallbackController(options: { threshold?: number; onThreshold: () => void }) {
  const threshold = Math.max(1, options.threshold ?? 2);
  let active = false;
  let retryableResponse = false;
  let consecutiveFailures = 0;
  return {
    beginTurn() {
      // Pi emits agent_start again for internal retries before agent_settled.
      if (!active) retryableResponse = false;
      active = true;
    },
    observeProviderResponse(status: number) {
      if (status === 429 || status >= 500 && status <= 599) retryableResponse = true;
    },
    completeTurn(outcome: "completed" | "error" | "aborted") {
      if (outcome === "completed") {
        consecutiveFailures = 0;
      } else if (outcome === "error" && retryableResponse) {
        consecutiveFailures += 1;
        if (consecutiveFailures === threshold) options.onThreshold();
      } else if (outcome === "error") {
        consecutiveFailures = 0;
      }
      active = false;
      retryableResponse = false;
    },
    manualSwitch() { consecutiveFailures = 0; retryableResponse = false; },
    get consecutiveFailures() { return consecutiveFailures; },
  };
}

export function getFallbackTarget<T extends { providerId: string; modelId: string }>(
  fallback: T | undefined,
  active: { provider?: string; id?: string } | undefined,
): T | undefined {
  if (!fallback || active?.provider === fallback.providerId && active.id === fallback.modelId) return undefined;
  return fallback;
}

export function registerMusicSessionSecurity(pi: any, onBlocked?: (toolName: string) => void): void {
  pi.on("tool_call", (event: any) => {
    const name = event.toolName ?? event.tool_name;
    if (CODING_TOOLS.has(name)) {
      onBlocked?.(String(name));
      return { block: true, reason: `coding tools disabled by ${APP_NAME} policy`, terminate: true };
    }
    return undefined;
  });
  pi.on("user_bash", () => ({
    result: { output: `${APP_NAME} 隔离策略：已禁用宿主机 Shell 执行。`, exitCode: 1, cancelled: false, truncated: false },
  }));
}

export function registerMusicSkills(pi: any, projectRoot: string, store =
  createSkillStore(resolve(import.meta.dirname, "../../..", "skills"), join(projectRoot, ".master-music")),
  budget?: import("../../runtime-core/src/budget.ts").ExecutionBudgetTracker) {
  let turn = createTurnSkills([], "");
  pi.on("message_start", ({ message }: { message: { role: string; content: unknown } }) => {
    if (message.role !== "user") return;
    const text = typeof message.content === "string" ? message.content : Array.isArray(message.content)
      ? message.content.filter(part => part?.type === "text").map(part => part.text).join("\n") : "";
    turn = createTurnSkills(store.details(), text);
  });
  pi.registerTool?.({
    ...musicSkillTool, label: "读取创作技能",
    execute: async (id: string, input: unknown) => {
      budget?.reserve(musicSkillTool.name);
      return { content: [{ type: "text", text: turn.load(input, id) }] };
    },
  });
  return {
    protectedSkills: () => turn.loadDigests,
    context: () => [turn.context, ...turn.warnings].filter(Boolean).join("\n"),
    updateVisibility: (messages: readonly any[]) => {
      turn.verify(messages);
      const loads = new Map<string, number>();
      for (const message of messages) {
        if (message.role !== "toolResult" || message.toolName !== musicSkillTool.name || !Array.isArray(message.content)) continue;
        loads.set(message.toolCallId, Buffer.byteLength(message.content.map((part: { text?: string }) => part.text ?? "").join("")));
      }
      turn.retainLoads(loads);
    },
  };
}

interface MusicContextOptions extends FoldOptions {
  readonly instruction: string;
  readonly memory: MusicInvariantsMemory;
  readonly runtime?: RuntimeEngine;
  readonly sessionState?: () => Record<string, unknown>;
  readonly audioReadingOverrides?: () => Promise<string | undefined>;
  readonly skills?: ReturnType<typeof registerMusicSkills>;
  readonly onOptimized?: (context: CacheStableContextResult) => void;
  readonly onContextOccupancy?: (percentage: number) => void;
}

export function buildContextWithSystemHook(options: MusicContextOptions) {
  return async (event: { messages: readonly unknown[] }, ctx?: { model?: { contextWindow?: number } }) => {
    const { memory, runtime } = options;
    const snapshot = memory.snapshot();
    const guidance = buildFullSongContextGuidance(memory);
    const anchor = memory.toCompactAnchor(!guidance && !snapshot.recovery_required);
    let memoryJson: string | undefined;
    if (runtime?.eventLog.length) {
      const { expected_revision, ...workingMemory } = runtime.projectWorkingMemory();
      // The anchor already carries this revision when both sources agree.
      memoryJson = JSON.stringify({
        ...workingMemory,
        ...(expected_revision !== snapshot.revision ? { expected_revision } : {}),
      }).replaceAll("<", "\\u003c");
    }
    const context = buildCacheStableContext(event.messages, options.instruction, memoryJson, {
      keepRecentToolTurns: options.keepRecentToolTurns,
      // Pi reports tokens. Use a character estimate for the folding thresholds.
      contextWindowChars: options.contextWindowChars ?? (ctx?.model?.contextWindow ?? 0) * 4,
      musicInvariantsAnchor: guidance ? `${anchor} | ${guidance}` : anchor,
      sessionState: options.sessionState?.(),
      skillContext: options.skills?.context(),
      protectedSkills: options.skills?.protectedSkills(),
      audioReadingOverrides: await options.audioReadingOverrides?.().catch(() => undefined),
    });
    options.skills?.updateVisibility(context.messages);
    options.onOptimized?.(context);
    const contextWindow = ctx?.model?.contextWindow ?? 0;
    if (options.onContextOccupancy && contextWindow > 0) {
      const serializedChars = JSON.stringify(context.messages).length;
      options.onContextOccupancy(Number((serializedChars * 100 / (contextWindow * 4)).toFixed(2)));
    }
    return { messages: context.messages };
  };
}

export function buildSessionBeforeCompactHook(
  memory: MusicInvariantsMemory,
  runtime?: RuntimeEngine,
  onSummary?: (summary: string) => void,
) {
  type PendingMessage = {
    role?: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
    error_code?: unknown;
    isError?: boolean;
  };
  const excerpt = (text: string) => String(redactSecretsAndHostPaths(text)).trim().replace(/\s+/gu, " ").slice(0, 120);
  return ({ preparation }: { preparation: {
    firstKeptEntryId: string;
    tokensBefore: number;
    messagesToSummarize?: readonly PendingMessage[];
    turnPrefixMessages?: readonly PendingMessage[];
  } }) => {
    const anchor = memory.toCompactAnchor();
    const snapshot = memory.snapshot();
    const workingMemory = runtime?.eventLog.length ? runtime.projectWorkingMemory() : undefined;
    const prefix = workingMemory
      ? `Agent Core working memory invariants (read-only): ${JSON.stringify(workingMemory)} | Music invariants: ${anchor}`
      : `Music invariants (read-only): ${anchor}`;
    const messages = [...(preparation.messagesToSummarize ?? []), ...(preparation.turnPrefixMessages ?? [])];
    const messageText = (message: PendingMessage): string => {
      const content = message?.content;
      if (typeof content === "string") return content;
      if (Array.isArray(content)) return content.map((part) => typeof part?.text === "string" ? part.text : "").filter(Boolean).join(" ");
      return "";
    };
    const intents = messages.filter((message) => message?.role === "user" && message.customType !== "music-working-memory")
      .map(messageText)
      .filter((text) => text.replace(/<(working_memory|music_invariants|session_state)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gu, "").trim())
      .slice(-3).map(excerpt);
    let errorExcerpt = "";
    for (const message of messages.slice().reverse()) {
      if (message?.role !== "toolResult" && message?.role !== "tool") continue;
      const text = messageText(message);
      const details = message.details && typeof message.details === "object" ? message.details as Record<string, unknown> : undefined;
      const code = message.error_code ?? details?.error_code;
      if (!message.isError && !code && !/\berror_code\b/iu.test(text)) continue;
      errorExcerpt = excerpt([typeof code === "string" ? `error_code=${code}` : "", text].filter(Boolean).join(" "));
      if (errorExcerpt) break;
    }
    const summary = [
      prefix,
      intents.length ? `Recent user intent: ${intents.join(" || ")}` : "",
      errorExcerpt ? `Recent error context: ${errorExcerpt}` : "",
    ].filter(Boolean).join(" | ");
    onSummary?.(summary);
    return {
      compaction: {
        summary,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        details: {
          ...(workingMemory ? { working_memory: workingMemory, working_memory_hash: workingMemory.hash } : {}),
          music_invariants: snapshot,
          music_invariants_hash: snapshot.hash,
          source: workingMemory ? "TaskEventLog+MusicInvariantsMemory" : "MusicInvariantsMemory",
        },
      },
    };
  };
}
