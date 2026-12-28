// Explicit host API. Do not start a Pi session or register tools on import.
export { hostArguments, prepareMixArguments } from "../music_integration/mix-wire.ts";
export type { CapabilityRequest } from "./packages/integration-port/src/index.ts";
export { McpCapabilityPort, StdioMcpClient } from "./packages/integration-port/src/mcp-client.ts";
export {
  MusicInvariantsMemory, readVocalReceipt, type MusicInvariantsSnapshot, type VocalReceipt, type VocalEditsReadState, type VocalNotesReadState,
} from "./packages/music-domain/src/music-memory.ts";
export {
  COMPOSITION_GUIDANCE, ARRANGEMENT_GUIDANCE, VOCAL_MIX_GUIDANCE, vocalMixGuidanceFor, VOCAL_GUIDANCE, vocalGuidanceFor,
} from "./packages/music-domain/src/composition-guidance.ts";
export { SECTION_REUSE_GUIDANCE } from "./packages/music-domain/src/section-planner.ts";
export {
  DEFAULT_MISS_CAP, DEFAULT_RAW_CAP, ExecutionBudgetTracker, measureAttemptUsage, shouldWrapUpBeforeRequest,
  type AttemptUsage, type AttemptUsageSnapshot, type ExecutionBudgetLimits, type ExecutionBudgetSnapshot,
  type MeteringState, type ProviderInputUsage, type RequestBudgetDecision,
} from "./packages/runtime-core/src/budget.ts";
export { RunLedger, type Correlation, type LedgerEvent } from "./packages/runtime-core/src/run-ledger.ts";
export { digest, writerLease } from "./packages/runtime-core/src/segments.ts";
export { redactSecretsAndHostPaths } from "./packages/runtime-core/src/security.ts";
export { AudioReadingStore, type AudioReadingOverrides } from "./packages/runtime-core/src/audio-reading-store.ts";
export { WorkbenchStateStore } from "./packages/runtime-core/src/workbench-state.ts";
export { isWorkspaceRelativePath } from "./packages/runtime-core/src/local-player.ts";
export { WorkbenchCommands, WORKBENCH_COMMANDS, AUDIO_READING_GUIDANCE } from "./packages/pi-core/src/workbench-commands.ts";
export { createCandidateSession, createProjectSession } from "./packages/pi-core/src/project-session.ts";
export { groupLocks } from "./packages/pi-core/src/lock-guard.ts";
export { vocalReadback } from "./packages/pi-core/src/phrase-readback.ts";
export { groupMemory, needsRecovery, restoredMusicMemory } from "./packages/pi-core/src/memory-sync.ts";
export {
  buildFullSongContextGuidance, capabilityResultBody, createMusicToolExecutor,
  isReadOnlyMusicTool, v2ToolDescriptions, v2ToolSchemas,
} from "./packages/pi-core/src/v2-tools-contract.ts";
export { v2ToolDeclarationForModel, v2VocalPatchSchemaForModel, type V2ToolSchemaEgressOptions } from "./packages/pi-core/src/v2-tool-schemas.ts";
export {
  closedToolTurn, emergencyFoldToolMessages, opaqueReplay, planHistoryProjection, projectCompletedToolTurns, unsafeReceipt,
  type CacheStableContextResult, type CompletedTurnProjection, type CoreContextMessage, type FoldOptions, type FoldResult,
  type HistoricalCall, type HistoryPolicy, type HistoryProjectionPlan, type HistoryTurn, type ToolCallGroup,
  buildCacheStableContext,
  compactToolPayload, foldHistoricalToolMessages, historicalBatchArguments, normalizeBatchSteps,
  emptyUsage, projectTurnReasoning, projectMidiEventPage, type MidiEventPageProjection,
} from "./packages/pi-core/src/context-optimizer.ts";
export {
  budgetActiveScoreMessages, budgetScoreMessages, detachScores, hasScoreResult, newerScore, scoreMetadata,
} from "./packages/pi-core/src/score-budget.ts";
export { openAIStreamUsage, resolveModelLimits, type ModelLimits } from "./packages/pi-core/src/real-pi.ts";
export {
  copyProjectSkills, createSkillStore, createTurnSkills, musicSkillTool, truncateSkillText, verifySkillMessages,
  type ReferenceSkillGrant, type TurnReferenceSkills,
} from "./packages/pi-core/src/skills.ts";
export { downloadSound } from "./packages/pi-core/src/sound-download.ts";
