import type { TurnSkillRef } from "../../music_agent_core/types.js" with { "resolution-mode": "import" };
export type { TurnSkillRef };

/** Main/service only. Never expose absolute file names to the renderer. */
export type ThreadChatPaths = { historyFile: string; receiptFile: string };
export type ThreadHistoryMarkers = {
  lastAckedEditSeq: number;
  compaction?: { count: number; lastCompactedAt: number; summary: string };
  sealedRecovery?: { turnId: string; sealedAt: number; successorThreadId: string };
};

export type EditorSelection = {
  track_id: string;
  clip_id?: string;
  region_id?: string;
  bar_range?: { start_bar: number; end_bar: number };
  verify?: boolean;
  revision: number;
};

export type VelocityEditResult = {
  revision: number;
  notes_changed: number;
  boundary_notes_skipped: number;
  notes_clamped: number;
};

export type ManualEdit = {
  seq: number;
  revision: number;
  summary: string;
  trackId?: string;
  timestamp: number;
};
export type TimelineLocation = {
  track_id: string;
  clip_id?: string;
  beat_range?: { start: number; end: number };
};
export type ChatToolEvent = {
  type: "tool-event";
  callId: string;
  name: string;
  phase: "start" | "done" | "error";
  label: string;
  summary: string;
  startedAt: number;
  durationMs?: number;
  errorCode?: string;
  lockConflict?: import("./desktop-types").LockConflict;
  appliedRevision?: number;
  needsReview?: boolean;
  location?: TimelineLocation;
  turnId?: string;
};
export type CompositionDelivery = {
  saved: boolean;
  formAudit: "complete" | "failed" | "pending";
};
export type ProjectResultSnapshot = {
  title?: string;
  revision: number;
  trackCount: number;
  barCount: number;
  bpm: number;
  numerator: number;
  denominator: number;
};
export type TurnActivity = {
  skillWarnings?: string[];
  budget?: { toolCalls: number; inputTokens: number; outputTokens: number; elapsedMs: number;
    rawInputTokens?: number; missInputTokens?: number; settledMissInputTokens?: number;
    rawCap?: number | "unlimited"; missCap?: number | "unlimited";
    withinBudget?: boolean; warnings?: readonly string[];
    caps?: { input?: number | "unlimited"; raw?: number | "unlimited"; miss?: number | "unlimited"; tools: number; wall: number } };
  skills?: TurnSkillRef[];
  startedAt: number;
  durationMs?: number;
  stage: string;
  tools: ChatToolEvent[];
  corrections: string[];
  delivery?: CompositionDelivery;
  projectResult?: ProjectResultSnapshot;
};
export type RunEvent = {
  sequence: number; timestamp: number; stage: string; status: string; duration_ms?: number;
  threadId?: string;
  project_revision_before?: number; project_revision_after?: number;
  engine_revision_before?: number; engine_revision_after?: number;
};
export type SyncState = {
  pendingMix?: { txn_id: string; candidate_revision: number; audio_digest?: string };
  resumePoint?: { revision: number; engine?: number; source: "disk" | "save" };
  ledger?: { dropped: number; gap?: string; degraded: boolean };
  diskReopenRequired?: boolean;
  activeActivity?: TurnActivity;
  activeTurnId?: string;
  historyNotice?: string;
  pendingSaveTurnId?: string;
  revision: number;
  pendingManualEdits: ManualEdit[];
  invariants?: MusicInvariantsView;
  contextUsage?: ContextUsage;
  lastCommittedTurnId?: string;
  recoveryTurnId?: string;
  lastTurnOutcome?: TurnOutcome;
};

export type ContextUsage = {
  turnInputTokens?: number;
  turnMissInputTokens?: number;
  turnSettledMissInputTokens?: number;
  turnOutputTokens?: number;
  estimatedTokens: number;
  measuredTokens?: number;
  calibration?: number;
  contextWindow: number;
  percent: number;
  compactedCount: number;
  lastCompactedAt?: number;
};
export type ChatSettlement = {
  writeReceipts?: { binding: { task_id: string; session_generation: string; operation_id: string;
    project_revision: number; engine_revision: number }; status: "confirmed" | "uncertain" | "rejected"; revision?: number }[];
  phase?: "request_sent" | "headers" | "first_event" | "streaming" | "settled";
  writeState?: "none" | "confirmed" | "uncertain";
  confirmedRevision?: number;
  attempts?: number;
  elapsedMs?: number;
  suggestion?: string;
};
export type ChatFailure = ChatSettlement & {
  code: string;
  message: string;
  retryable: boolean;
  resume?: boolean;
};
export type TurnOutcome = ChatSettlement & {
  true_peak_dbtp?: number;
  true_peak_warning?: "master_clipping" | "measurement_unavailable";
  suggested_master_trim_db?: number;
  awaitingDirection?: boolean;
  activity?: TurnActivity;
  status: "completed" | "aborted" | "failed";
  text: string;
  failure?: ChatFailure;
};
export type ChatProgress =
  | { type: "delta-reset"; textLength: number; thinkingLength: number }
  | { type: "status"; phase: "retrying" | "compacting"; message: string }
  | { type: "failure"; failure: ChatFailure };
export type MusicInvariantsView = {
  key: string;
  mode: "major" | "minor";
  activeStyleId?: string;
  activeFormId?: string;
  songStage: string;
  sections: readonly {
    id?: string;
    role?: string;
    name: string;
    start_bar: number;
    end_bar: number;
  }[];
  lockedScopes: readonly {
    scope_id: string;
    target: string;
    start_bar: number;
    end_bar: number;
    reason: string;
  }[];
  trackRoles: Readonly<Record<string, string>>;
};

export type LockScopeInput = {
  target: string;
  start_bar: number;
  end_bar: number;
  reason?: string;
};
