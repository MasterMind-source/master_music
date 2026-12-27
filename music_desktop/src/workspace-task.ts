import { blueprintEntries, explicitStyleIntent, vocalRetuneOption, type BlueprintDraft, type CreationMode, type ModelPick, type StyleFeature, type TurnPreferences, type VocalTask } from "./composer-options.ts";
import type { Group, Project, StyleGuidance, StyleRequest, StyleSkeletonDraft, ThreadWorkspace } from "./desktop-types";
import type { resolveReplyStyle } from "./reply-styles";
import type { ChatFailure, EditorSelection, ThreadHistoryMarkers } from "./sync-types";
import type { Activity } from "./turn-activity";

export type Task = {
  id: string;
  title: string;
  customTitle?: boolean;
  projectName?: string | null;
  messages: string[];
  replies?: Record<number, string>;
  draft: string;
  vocalTask?: VocalTask;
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

export type ThreadState = Omit<Task, "id" | "projectId" | "title" | "customTitle" |
  "projectName" | "archived" | "pinned" | "queue"> & ThreadHistoryMarkers & { queue: QueuedMessage[] };
export type ThreadDraftState = Omit<ThreadState, keyof ThreadHistoryMarkers>;
export const defaultGroup: Group = { id: "default", title: "我的音乐" };

export function recoveredQueue(items: QueuedMessage[] = []) {
  return items.map(item => ({
    ...item, confirmSend: true, steering: false,
    selection: item.selection ? { ...item.selection, verify: true } : undefined,
  }));
}

export function splitLegacyTask(saved: SavedTask): { project: Project; state: ThreadState } {
  const { id, projectId, title, customTitle, projectName, pinned, archived, queue, ...state } = migrateBlueprint(saved);
  // A renderer cache has no authority to set history cursors or recovery rights.
  const restored: ThreadState = { ...state, messages: [...state.messages], queue: recoveredQueue(queue), lastAckedEditSeq: 0 };
  delete restored.compaction;
  delete restored.sealedRecovery;
  return {
    project: { id, groupId: projectId || defaultGroup.id, title, customTitle, projectName, pinned, archived },
    state: restored,
  };
}

export type WorkspaceCache = Pick<Storage, "getItem" | "setItem">;
const workspaceKey = "music-workspace";

/** Read the two pre-manifest formats independently. A new cache is never a migration source. */
export function readWorkspaceCache(cache?: WorkspaceCache): {
  groups: Group[]; tasks: SavedTask[]; active?: string;
} {
  function read(key: string) {
    try { return JSON.parse(cache?.getItem(key) ?? "null"); }
    catch { return null; }
  }
  const saved = read(workspaceKey);
  if (saved?.version !== undefined)
    return { groups: [], tasks: [], active: saved.activeProjectId };
  const named = (value: unknown) => typeof value === "string" && !!value.trim();
  const validTask = (t: SavedTask) => named(t?.id) && named(t.title) &&
    typeof t.draft === "string" && Array.isArray(t.messages) && t.messages.every(m => typeof m === "string") &&
    (t.queue === undefined || (Array.isArray(t.queue) && t.queue.every(q => typeof q?.text === "string")));
  if (Array.isArray(saved?.tasks) && saved.tasks.some(validTask)) {
    const groups = Array.isArray(saved.projects) ? saved.projects.filter((g: Group) =>
      named(g?.id) && named(g.title)) : [];
    const tasks = saved.tasks.filter(validTask).map((t: SavedTask) =>
      named(t.projectId) ? t : { ...t, projectId: defaultGroup.id });
    return { groups, tasks, active: saved.active };
  }
  const tasks = read("music-tasks");
  return { groups: [], tasks: Array.isArray(tasks) ? tasks.filter(validTask)
    .map((task: SavedTask) => ({ ...task, projectId: defaultGroup.id })) : [] };
}

export function cacheWorkspace(workspace: Pick<ThreadWorkspace, "groups" | "activeProjectId"> & {
  projects: Pick<ThreadWorkspace["projects"][number], "project" | "activeThreadId">[];
}, cache?: WorkspaceCache) {
  try {
    cache?.setItem(workspaceKey, JSON.stringify({
      version: 1, activeProjectId: workspace.activeProjectId, groups: workspace.groups,
      projects: workspace.projects.map(({ project, activeThreadId }) => ({ ...project, activeThreadId })),
    }));
  } catch { /* The manifest has already committed. Storage may be disabled or full. */ }
}

export function byLastAccess<T extends { lastAccessedAt: number }>(items: readonly T[]) {
  return [...items].sort((a, b) => b.lastAccessedAt - a.lastAccessedAt);
}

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

export function vocalRetuneDraft(draft: string): Pick<Task, "draft" | "vocalTask" | "chatMode"> {
  return { draft: draft.trim() ? draft : vocalRetuneOption.prompt, vocalTask: vocalRetuneOption.id, chatMode: "edit" };
}

export function restoreBlueprint<T extends Task>(task: T, submission: BlueprintSubmission): T {
  if (!canRestoreBlueprint(task))
    return { ...task, blueprintRecovery: [...(task.blueprintRecovery ?? []), submission] };
  return { ...task, draft: submission.text, blueprint: submission.fields, blueprintEnabled: true,
    chatMode: submission.readOnly ? "ask" : task.chatMode };
}

export function settleBlueprint<T extends Task>(task: T, key: string, recover: boolean): T {
  if (task.inFlightBlueprint?.key !== key) return task;
  const next = { ...task, inFlightBlueprint: undefined };
  return recover ? restoreBlueprint(next, task.inFlightBlueprint.submission) : next;
}

// Guidance exists only for the active task visit. Never put it in SavedTask or a queued message.
export function currentGuidance(value: StyleGuidance | undefined, taskId: string, revision: number | undefined, readOnly: boolean) {
  return !readOnly && value?.taskId === taskId && value.revision === revision ? value : undefined;
}

export function styleRequestFor(text: string, current?: StyleGuidance): StyleRequest | undefined {
  const slash = /^\/(imitate|restyle|transcribe)(?:\s+([\s\S]*))?$/u.exec(text);
  if (slash) return { action: "start", kind: slash[1] as StyleFeature, text: slash[2] ?? "" };
  if (current?.phase === "reference" && (current.kind === "imitate" || current.kind === "transcribe")) {
    const last = /^(?:last|(?:请)?(?:参考|用|使用)?上次读取的音频[。！]?)$/iu.test(text);
    if (last || /^[a-f0-9]{16,64}$/iu.test(text))
      return { action: "start", kind: current.kind, text: last && current.kind === "transcribe" ? "last" : text };
  }
  if (current?.kind === "restyle") {
    if (/^骨架[\s：:]/u.test(text) && ["skeleton", "confirm"].includes(current.phase))
      return { action: "skeleton", token: current.token, text };
    if (["style", "skeleton", "confirm"].includes(current.phase) &&
        /^(?:风格[：:]\s*[^。？！\n]{1,40}|爵士摇摆|爵士|原声民谣|民谣|电子|摇滚|国风|电影配乐|流行抒情|轻管弦|低保真)$/u.test(text))
      return { action: "start", kind: "restyle", text };
  }
  const kind = explicitStyleIntent(text);
  // Prose without a source starts the menu's guidance. Keep it out of the command argument parser.
  if (kind === "transcribe") return { action: "start", kind, text: text.includes("上次读取的音频") ? "last" : "" };
  if (kind && !(kind === "imitate" && current?.phase === "ready")) return { action: "start", kind, text };
}

export function commandPhase(result: {
  ok: boolean; status: string; code: string;
  data: { projectWritten: boolean; writeUncertain: boolean; nextAction?: string };
}): StyleGuidance["phase"] {
  const { data, status, code } = result;
  if (data.writeUncertain || status === "uncertain" || status === "partial_failure" || data.nextAction === "inspect") return "inspect";
  if (result.ok && status === "succeeded" && data.projectWritten && data.nextAction === "play") return "audition";
  if (status === "needs_input" && code === "confirmed_skeleton_required") return "skeleton";
  if (status === "needs_input" && data.nextAction === "choose_style") return "style";
  if (status === "needs_reference" || data.nextAction === "save_reference" || code === "reference_saved") return "reference";
  return "done";
}

function chordEntries(chords: string) {
  return chords.split(/[\s,，]+/u).filter(Boolean);
}

export function styleSkeletonSections(sections: StyleSkeletonDraft["sections"]) {
  let bar = 0;
  return sections.map(section => {
    const chords = chordEntries(section.chords);
    const start_bar = bar;
    bar += chords.length;
    return { section_id: section.name.trim(), start_bar, end_bar: bar, chords };
  });
}

export function styleSkeletonDraft(skeleton: { key: string; sections: Array<{ section_id: string; chords: string[] }> }): StyleSkeletonDraft {
  return { key: skeleton.key, sections: skeleton.sections.map(section => ({ name: section.section_id, chords: section.chords.join(" ") })) };
}

// Rejected forms remount with a fresh token. Only the renderer has the original spelling and separators.
export function styleSkeletonForReply(reply: StyleGuidance, submitted?: StyleSkeletonDraft) {
  return reply.phase === "skeleton" && submitted ? submitted : reply.skeletonDraft;
}

function skeletonKey(value: string) {
  const match = /^([A-G])([#b]?)(?:\s*(m|min|minor|maj|major))?$/iu.exec(value);
  if (!match) throw Error("请填写有效的调性，例如 C、Am 或 A minor。");
  const [, note, accidental, mode = ""] = match;
  const root = note.toUpperCase() + accidental;
  // Keep compact keys as entered. A spaced mode must fit in the first token.
  if (/\s/u.test(value)) return root + (/^maj/iu.test(mode) ? "" : "m");
  return root + mode;
}

export function styleSkeletonText(draft: StyleSkeletonDraft) {
  const key = skeletonKey(draft.key.trim());
  const sections = styleSkeletonSections(draft.sections);
  const lines = sections.map(({ section_id, chords }, index) => {
    if (/[:：;；\r\n]/u.test(section_id)) throw Error(`第 ${index + 1} 段名称不能包含冒号、分号或换行。`);
    if (chords.some(chord => /[;；]/u.test(chord))) throw Error(`第 ${index + 1} 段和弦请用空格分隔，不能包含分号。`);
    return section_id + ": " + chords.join(" ");
  });
  const text = "骨架 " + key + " " + lines.join("; ");
  const parsed = plainSkeleton(text);
  if (parsed.key !== key || parsed.sections.length !== sections.length || sections.some((section, i) => {
    const row = parsed.sections[i];
    return row.section_id !== section.section_id || row.chords.length !== section.chords.length ||
      row.chords.some((chord, j) => chord !== section.chords[j]);
  })) throw Error("骨架文本与表单不一致，请检查调性、段落名称和和弦分隔符。");
  return text;
}

// One chord entry per bar, with optional | subdivisions. The host validates against the recipe schema.
export function plainSkeleton(text: string) {
  const parts = /^骨架[\s：:]+(\S+)\s+([\s\S]+)$/u.exec(text.trim());
  if (!parts) throw Error("请填写骨架，例如「骨架 C 主歌: C G Am F; 副歌: F G C C」。");
  const sections = parts[2].split(/[;；\n]+/u).filter(s => s.trim()).map(line => {
    const match = /^([^:：]*)[:：](.*)$/u.exec(line.trim());
    if (!match) throw Error("请在每段名称后用冒号列出每小节的和弦。");
    return { name: match[1], chords: match[2] };
  });
  return { key: skeletonKey(parts[1]), sections: styleSkeletonSections(sections) };
}

export type StyleBinding = { taskId: string; root: string; generation: string; revision: number };
export function taskGuidance<T>() {
  let active: { binding: StyleBinding; token: string; value: T } | undefined;
  function clear() { active = undefined; }
  function get(binding: StyleBinding, token: string) {
    const previous = active?.binding;
    if (previous && (previous.taskId !== binding.taskId || previous.root !== binding.root ||
        previous.generation !== binding.generation || previous.revision !== binding.revision)) clear();
    if (!active || active.token !== token)
      throw Error("引导已过期，请重新选择参考曲或核对工程骨架。");
    return active.value;
  }
  return {
    clear,
    set(binding: StyleBinding, token: string, value: T) { active = { binding, token, value }; },
    take(binding: StyleBinding, token: string) {
      const value = get(binding, token);
      clear();
      return value;
    },
  };
}
