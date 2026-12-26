import { join, resolve } from "node:path";
import { createSkillStore, createTurnSkills, musicSkillTool } from "./skills.ts";
import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import type { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { buildCacheStableContext, extractMessageText, isSyntheticContextMessage, toolReadbackBody,
  type CacheStableContextResult, type FoldOptions } from "./context-optimizer.ts";
import { APP_NAME } from "./branding.ts";
import { buildFullSongContextGuidance } from "./v2-tools-contract.ts";
import { isReadOnlyMusicTool, isVocalInspection } from "./tool-read-policy.ts";
import { v2ToolDeclarationForModel, v2VocalPatchSchemaForModel, type V2MusicToolName } from "./v2-tool-schemas.ts";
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
    if (message.role !== "user" || isSyntheticContextMessage(message)) return;
    turn = createTurnSkills(store.details(), extractMessageText(message));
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

interface MusicContextOptions extends Omit<FoldOptions, "readbackScope"> {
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
  return async (event: { messages: readonly unknown[] }, ctx?: { model?: { contextWindow?: number } }, vocalGuidance?: string) => {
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
    // Pi declares tools on system messages. Project the request copy and leave the
    // executable definitions available to Pi's full local argument validator.
    const messages = event.messages.filter(message => !isSyntheticContextMessage(message)).map((message: any) => {
      if (message?.role !== "system" || !Array.isArray(message.toolsAdded)) return message;
      return { ...message, toolsAdded: message.toolsAdded.map((tool: { name: string }) =>
        Object.hasOwn(V2_OP_MAP, tool.name) ? { ...tool, ...v2ToolDeclarationForModel(tool.name as V2MusicToolName) } : tool) };
    });
    let currentTurn = messages.length - 1;
    while (currentTurn >= 0 && messages[currentTurn]?.role !== "user") currentTurn--;
    const discloseVocalPatch = currentTurn >= 0 && messages.slice(currentTurn + 1).some((message: {
      role?: string; isError?: boolean; toolName?: string;
    }) => {
      if (message?.role !== "toolResult" || message.isError || typeof message.toolName !== "string") return false;
      const body = toolReadbackBody(message);
      return body.status === "succeeded" && isVocalInspection(message.toolName, body);
    });
    const context = buildCacheStableContext(messages, options.instruction, memoryJson, {
      keepRecentToolTurns: options.keepRecentToolTurns,
      // Pi reports tokens. Use a character estimate for the folding thresholds.
      contextWindowChars: options.contextWindowChars ?? (ctx?.model?.contextWindow ?? 0) * 4,
      maxSummaryChars: options.maxSummaryChars,
      readbackScope: { sessionId: snapshot.session_id, revision: snapshot.revision, isReadOnly: isReadOnlyMusicTool },
      musicInvariantsAnchor: guidance ? `${anchor} | ${guidance}` : anchor,
      sessionState: options.sessionState?.(),
      skillContext: options.skills?.context(),
      protectedSkills: options.skills?.protectedSkills(),
      audioReadingOverrides: await options.audioReadingOverrides?.().catch(() => undefined),
      vocalGuidance,
      vocalPatchSchema: discloseVocalPatch ? JSON.stringify(v2VocalPatchSchemaForModel()) : undefined,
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
    const intents = messages.filter((message) => message?.role === "user" && !isSyntheticContextMessage(message))
      .map(extractMessageText)
      .filter(text => text.trim())
      .slice(-3).map(excerpt);
    let errorExcerpt = "";
    for (const message of messages.slice().reverse()) {
      if (message?.role !== "toolResult" && message?.role !== "tool") continue;
      const text = extractMessageText(message);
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
