import { blueprintEntries, type BlueprintDraft, type CreationMode, type ModelPick, type TurnPreferences } from "./composer-options";
import type { resolveReplyStyle } from "./reply-styles";
import type { ChatFailure, EditorSelection } from "./sync-types";
import type { Activity } from "./turn-activity";

export type Task = {
  id: string;
  title: string;
  customTitle?: boolean;
  projectName?: string | null;
  messages: string[];
  replies?: Record<number, string>;
  draft: string;
  sentAt?: Record<number, number>;
  projectId: string;
  modelPick?: ModelPick;
  placeholder?: boolean;
  chatMode?: "edit"|"ask";
  creationMode?: CreationMode;
  creationModes?: Record<number, CreationMode>;
  blueprint?: BlueprintDraft;
  blueprintEnabled?: boolean;
  inFlightBlueprint?: { key: string; submission: BlueprintSubmission };
  blueprintRecovery?: BlueprintSubmission[];
  archived?: boolean;
  pinned?: boolean;
  paused?: Record<number, true>;
  interrupted?: Record<number, true>;
  turnIds?: Record<number, string>;
  readOnlyTurns?: Record<number, true>;
  selections?: Record<number, EditorSelection>;
  queue?: QueuedMessage[];
  queueEdit?: { key: string; text: string };
  failures?: Record<number, ChatFailure>;
  resets?: number[];
  activity?: Record<number, Activity>;
};
export type BlueprintSubmission = { fields: BlueprintDraft; text: string; readOnly: boolean };
export type QueuedMessage = {
  blueprint?: BlueprintSubmission;
  preferences?: TurnPreferences;
  confirmSend?: boolean;
  steering?: boolean;
  readOnly?: boolean;
  selection?: EditorSelection;
  key: string;
  text: string;
  style: ReturnType<typeof resolveReplyStyle>;
};

export type SavedTask = Omit<Task, "creationMode"> & { creationMode?: CreationMode | "blueprint" };

export function migrateBlueprint(task: SavedTask): Task {
  return {
    ...task,
    creationMode: task.creationMode === "blueprint" ? "direct" : task.creationMode,
    // The legacy mode recorded an explicit opt-in. A populated draft alone did not.
    blueprintEnabled: task.blueprintEnabled === true ||
      (task.blueprintEnabled === undefined && task.creationMode === "blueprint"),
  };
}

export function canRestoreBlueprint(task: Task) {
  return !task.draft.trim() && !blueprintEntries(task.blueprint).length;
}

export function restoreBlueprint(task: Task, submission: BlueprintSubmission): Task {
  if (!canRestoreBlueprint(task))
    return { ...task, blueprintRecovery: [...(task.blueprintRecovery ?? []), submission] };
  return { ...task, draft: submission.text, blueprint: submission.fields, blueprintEnabled: true,
    chatMode: submission.readOnly ? "ask" : task.chatMode };
}

export function settleBlueprint(task: Task, key: string, recover: boolean): Task {
  if (task.inFlightBlueprint?.key !== key) return task;
  const next = { ...task, inFlightBlueprint: undefined };
  return recover ? restoreBlueprint(next, task.inFlightBlueprint.submission) : next;
}
