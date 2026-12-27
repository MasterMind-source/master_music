import { join, resolve } from "node:path";
import { createSkillStore, createTurnSkills, musicSkillTool } from "./skills.ts";
import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import type { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { buildCacheStableContext, compactToolPayload, extractMessageText, isSyntheticContextMessage,
  invalidateRebuiltUsage, opaqueReplay, planHistoryProjection, toolReadbackBody, unsafeReceipt, type CacheStableContextResult,
  type CoreContextMessage, type FoldOptions } from "./context-optimizer.ts";
import type { CapabilityResponse } from "../../integration-port/src/index.ts";
import { redactAudioReading } from "../../runtime-core/src/audio-reference.ts";
import { budgetActiveScoreMessages, budgetScoreMessages } from "./score-budget.ts";
import { APP_NAME } from "./branding.ts";
import { buildFullSongContextGuidance, needsRecovery } from "./memory-sync.ts";
import { capabilityResultBody } from "./tool-executor.ts";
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

export const FORMAL_REPLY_GUIDANCE = "Briefly record key arrangement and design decisions in your final reply. ";

const PROJECT_EVIDENCE_KEYS = ["session_id", "revision", "project_state", "snapshot", "projectSnapshot",
  "manual_edits", "manualEdits", "locks", "locked_scopes", "lockedScopes", "locked_tracks", "locked_track_ids",
  "daw_locks", "dawLocks", "mix_only", "mixOnly", "read_only", "readOnly"];

export function compactPiToolReceipt(
  name: string, result: CapabilityResponse, metadata: Record<string, unknown>, audioRequest: boolean,
  readContext?: { memory: MusicInvariantsMemory; args: Record<string, unknown> },
) {
  const body = capabilityResultBody(result);
  const payload: Record<string, unknown> = { ...metadata, ...(audioRequest ? redactAudioReading(body) as typeof body : body) };
  if (metadata.readback === false || body.readback === false) payload.readback = false;
  if (audioRequest) {
    // Errors without a report_kind can pass project fields through the generic compactor.
    for (const key of PROJECT_EVIDENCE_KEYS) delete payload[key];
    delete payload.revision_confirmed;
    delete payload.current_revision;
    return compactToolPayload(name, payload);
  }
  const receipt = compactToolPayload(name, payload);
  // The port flags inferred revisions. Older ports can also attest to a revision
  // in the original receipt itself. The memory's current revision is not evidence.
  const reportedRevision = (result.result as { revision?: unknown } | undefined)?.revision;
  const confirmed = result.revision_confirmed === false || body.revision_confirmed === false ? false :
    result.revision_confirmed === true || body.revision_confirmed === true ||
    (Number.isSafeInteger(reportedRevision) && reportedRevision === body.revision) ? true : undefined;
  const evidence = Object.fromEntries([...PROJECT_EVIDENCE_KEYS, "mode"].flatMap(key =>
    Object.hasOwn(payload, key) ? [[key, payload[key]]] : []));
  if (confirmed && evidence.session_id && readContext && isReadOnlyMusicTool(name, readContext.args)) {
    const snapshot = readContext.memory.snapshot();
    if (snapshot.session_id === evidence.session_id && !Object.hasOwn(evidence, "lockedScopes")) {
      evidence.lockedScopes = snapshot.locked_scopes;
    }
  }
  return { ...receipt, ...redactSecretsAndHostPaths(evidence) as typeof evidence,
    ...(confirmed !== undefined ? { revision_confirmed: confirmed } : {}) };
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
  return async (event: { messages: readonly unknown[] }, ctx?: { model?: { contextWindow?: number; api?: string } }, vocalGuidance?: string) => {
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
    // Pi's inherited checkpoint precedes every real turn and carries no calls.
    // Keep its role on the outgoing transcript while the kernel plans user turns.
    const firstUser = messages.findIndex(message => message.role === "user");
    const checkpointIndex = messages.findIndex((message, index) =>
      message.role === "compactionSummary" && (firstUser < 0 || index < firstUser));
    const previousCheckpoint = messages[checkpointIndex];
    const checkpoint = previousCheckpoint && { ...previousCheckpoint, role: "system" };
    if (checkpoint) {
      messages[checkpointIndex] = checkpoint;
      if (checkpointIndex === 0) messages.unshift({ role: "system", content: options.instruction });
    }
    let currentTurn = messages.length - 1;
    while (currentTurn >= 0 && messages[currentTurn]?.role !== "user") currentTurn--;
    const discloseVocalPatch = currentTurn >= 0 && messages.slice(currentTurn + 1).some((message: {
      role?: string; isError?: boolean; toolName?: string;
    }) => {
      if (message?.role !== "toolResult" || message.isError || typeof message.toolName !== "string") return false;
      const body = toolReadbackBody(message);
      return body.status === "succeeded" && isVocalInspection(message.toolName, body);
    });
    const policy = {
      defaultApi: options.defaultApi ?? ctx?.model?.api,
      isReadOnly: isReadOnlyMusicTool,
      needsRecovery,
      recoveryPending: snapshot.recovery_required,
      protectedSkills: options.skills?.protectedSkills(),
    };
    // buildCacheStableContext projects full turns through the completed-turn kernel.
    const projected = buildCacheStableContext(messages, options.instruction, memoryJson, {
      ...policy,
      keepRecentToolTurns: options.keepRecentToolTurns,
      // Pi reports tokens. Use a character estimate for the folding thresholds.
      contextWindowChars: options.contextWindowChars ?? (ctx?.model?.contextWindow ?? 0) * 4,
      maxSummaryChars: options.maxSummaryChars,
      readbackScope: { sessionId: snapshot.session_id, revision: snapshot.revision, isReadOnly: isReadOnlyMusicTool },
      musicInvariantsAnchor: guidance ? `${anchor} | ${guidance}` : anchor,
      sessionState: options.sessionState?.(),
      skillContext: options.skills?.context(),
      audioReadingOverrides: await options.audioReadingOverrides?.().catch(() => undefined),
      vocalGuidance,
      vocalPatchSchema: discloseVocalPatch ? JSON.stringify(v2VocalPatchSchemaForModel()) : undefined,
    });
    const { turns, archiveEnd } = planHistoryProjection(projected.messages, policy);
    const activeStart = turns.at(-1)?.start ?? projected.messages.length;
    const prefix = budgetScoreMessages(projected.messages.slice(0, archiveEnd));
    const active = projected.messages.slice(activeStart);
    const scoreEligible = (message: CoreContextMessage) => message.role === "toolResult" &&
      !opaqueReplay(message, policy.defaultApi) && !unsafeReceipt(message) &&
      !unsafeReceipt(toolReadbackBody(message), needsRecovery) &&
      (message.structuredContent === undefined || !unsafeReceipt(message.structuredContent, needsRecovery));
    const budgeted = budgetActiveScoreMessages(active.filter(scoreEligible));
    let scoreIndex = 0;
    const history = [...prefix, ...projected.messages.slice(archiveEnd, activeStart)]
      .map(message => message === checkpoint ? previousCheckpoint : message);
    const current = active.map(message => scoreEligible(message) ? budgeted[scoreIndex++]! : message);
    const context = { ...projected, messages: [
      ...invalidateRebuiltUsage(projected.messages.slice(0, activeStart), history),
      ...invalidateRebuiltUsage(active, current),
    ] };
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
  options: {
    projectBranch?: (branch: readonly unknown[]) => {
      entries: readonly { sourceEntry: { id: string; type: string }; messages: readonly CoreContextMessage[] }[];
    };
    activeTurn?: () => boolean;
    onProtectedBoundary?: () => void;
    onSummary?: (summary: string) => void;
  } = {},
) {
  type PendingMessage = {
    role?: string;
    customType?: string;
    content?: unknown;
    details?: unknown;
    error_code?: unknown;
    isError?: boolean;
    stopReason?: string;
    errorMessage?: string;
  };
  const excerpt = (text: string) => String(redactSecretsAndHostPaths(text)).trim().replace(/\s+/gu, " ").slice(0, 120);
  return ({ preparation, branchEntries, reason }: {
    branchEntries?: readonly unknown[];
    reason?: "manual" | "threshold" | "overflow";
    preparation: {
      firstKeptEntryId: string;
      tokensBefore: number;
      messagesToSummarize?: readonly PendingMessage[];
      turnPrefixMessages?: readonly PendingMessage[];
    };
  }) => {
    const anchor = memory.toCompactAnchor();
    const snapshot = memory.snapshot();
    const workingMemory = runtime?.eventLog.length ? runtime.projectWorkingMemory() : undefined;
    const prefix = workingMemory
      ? `Agent Core working memory invariants (read-only): ${JSON.stringify(workingMemory)} | Music invariants: ${anchor}`
      : `Music invariants (read-only): ${anchor}`;
    let { firstKeptEntryId } = preparation;
    let messages = [...(preparation.messagesToSummarize ?? []), ...(preparation.turnPrefixMessages ?? [])];
    if (branchEntries && options.projectBranch) {
      const { entries } = options.projectBranch(branchEntries);
      // Pi retains the raw branch. Plan the model's archived prefix using the full
      // visible call groups, and keep a whole turn whenever Pi proposes splitting it.
      const start = entries[0]?.sourceEntry.type === "compaction" ? 1 : 0;
      const visible = entries.slice(start).flatMap(entry => entry.messages.map(message => ({ message, id: entry.sourceEntry.id })));
      const proposedEntry = entries.findIndex(entry => entry.sourceEntry.id === firstKeptEntryId);
      if (proposedEntry < start) return { cancel: true };
      const proposedCut = entries.slice(start, proposedEntry).reduce((count, entry) => count + entry.messages.length, 0);
      const plan = planHistoryProjection(visible.map(item => item.message), {
        activeTurn: options.activeTurn?.(),
        isReadOnly: isReadOnlyMusicTool,
        needsRecovery,
        recoveryPending: snapshot.recovery_required,
      });
      const cut = plan.turns.find(turn => proposedCut > turn.start && proposedCut < turn.end)?.start ?? proposedCut;
      const archiveEnd = Math.min(cut, plan.archiveEnd);
      if (!plan.turns.some(turn => turn.end <= archiveEnd) || !visible[archiveEnd]) {
        if (reason === "manual") {
          try { options.onProtectedBoundary?.(); }
          catch { /* Pi may fall back to its own compactor if this hook throws. */ }
        }
        return { cancel: true };
      }
      if (archiveEnd !== proposedCut) firstKeptEntryId = visible[archiveEnd]!.id;
      messages = visible.slice(0, archiveEnd).map(item => item.message as PendingMessage);
    }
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
    // Only visible text from successful final replies enters the model checkpoint.
    // Pi's original audit entries (including replay metadata) stay in the raw branch.
    const decisions: string[] = [];
    for (let index = messages.length - 1; index >= 0 && decisions.length < 3; index--) {
      const message = messages[index];
      if (message?.role !== "assistant" || message.stopReason !== "stop" || message.errorMessage || message.customType) continue;
      if (Array.isArray(message.content) && message.content.some(part => part?.type === "toolCall")) continue;
      const text = typeof message.content === "string" ? message.content :
        Array.isArray(message.content) ? message.content.flatMap(part =>
          part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
      const clean = String(redactSecretsAndHostPaths(text))
        .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~{3}[\s\S]*?(?:~{3}|$)/gu, "")
        .replace(/<(think|thinking|reasoning|reasoning_content|analysis)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, "")
        .replace(/<[^>]*>/gu, " ").replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .trim().replace(/\s+/gu, " ").slice(0, 480);
      if (clean) decisions.unshift(clean);
    }
    const summary = [
      prefix,
      intents.length ? `Recent user intent: ${intents.join(" || ")}` : "",
      errorExcerpt ? `Recent error context: ${errorExcerpt}` : "",
      decisions.length ? `Formal reply decisions: ${decisions.join(" || ")}` : "",
    ].filter(Boolean).join(" | ");
    options.onSummary?.(summary);
    return {
      compaction: {
        summary,
        firstKeptEntryId,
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
