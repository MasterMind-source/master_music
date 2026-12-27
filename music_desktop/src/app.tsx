import { lockGuidance } from "./lock-guidance";
import { describeError, isMixErrorCode, recordingErrorCode } from "./error-codes";
import { projectBars } from "./transport";
import { SongBar } from "./song-bar";
import { useMixOptimization } from "./mix-optimization";
import { RunPanel } from "./run-panel";
import { useListen } from "./listen-controls";
import { ReferenceSetup } from "./reference-setup";
import { Icon } from "./ui-icon";
import { ConversationSearch } from "./conversation-search";
import { BlueprintModal } from "./blueprint-modal";
import {
  blueprintEntries,
  blueprintFields,
  compileBlueprintPrompt, explicitStyleIntent, requestsReference, styleFeatures, vocalRetuneOption, type StyleFeature,
  type CreationMode,
  type ModelPick,
} from "./composer-options";
import type { SettingsTab } from "./resource-settings";
import { SkillPopover } from "./skill-popover";
import { ambiguousTracks, gainTarget, isSelectedGainTarget } from "./chat-verification";
import { ModelSettings } from "./model-settings";
import { Arranger, type VocalEditTarget } from "./arranger";
import type { VocalEditorCallbacks } from "./vocal-editor-model";
import { VersionHistory, conversationLabel, projectTitle, versionError, type VersionTarget } from "./version-history";
import { removeAuditionNotes } from "./audition-notes";
import { SoundBrowser } from "./sound-browser";
import type { StyleGuidance, StyleRequest, StyleSkeletonDraft, LockConflict, Track, Summary, SyncState, ChatToolEvent, LegacySkill, SkillSummary, VocalRetuneCard, VocalRetuneTarget, VocalCandidatePreviewResult } from "./desktop-types";
import type { ChatFailure, ChatSettlement, EditorSelection, TimelineLocation, TurnActivity, TurnSkillRef } from "./sync-types";
import { resolveReplyStyle } from "./reply-styles";
import { Markdown } from "./markdown";
import { ActivityDetails, restoreActivity, type Activity } from "./turn-activity";
import {
  currentGuidance, styleRequestFor, styleSkeletonForReply, styleSkeletonSections, styleSkeletonText, canRestoreBlueprint, migrateBlueprint, restoreBlueprint, settleBlueprint, vocalRetuneDraft,
  type BlueprintSubmission, type QueuedMessage, type SavedTask, type Task,
} from "./workspace-task";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./themes.css";
import "./workbench.css";
import "./shell.css";

const logo = new URL(
  "../../music_agent_core/assets/master_music_logo.png",
  import.meta.url,
).href;

type Project = { id: string; title: string; collapsed?: boolean; pinned?: boolean };
const defaultProject = { id: "default", title: "我的音乐" };
const replyStyleKey = "music-reply-style";
const workspaceKey = "music-workspace";
const compactWidth = 950;
const frameInset = 8;
const splitterWidth = 9;
const defaultStudioRatio = 0.47;
const dockRatioKey = "music-studio-dock-ratio";
const defaultDockRatio = 0.38;
const minDockHeight = 160;
const minArrangerHeight = 200;
const emptyTask = (projectId = defaultProject.id): Task => ({
  id: crypto.randomUUID(),
  projectId,
  title: "新创作",
  messages: [],
  draft: "",
});

type Workspace = { projects: Project[]; tasks: Task[]; active: string };

function inferredReplyTitle(replies?: Record<number, string>): string | undefined {
  if (!replies) return undefined;
  const entries = Object.entries(replies).sort((a, b) => Number(b[0]) - Number(a[0]));
  for (const [, text] of entries) {
    const match = /《([^《》\n]{1,40})》/.exec(text);
    const found = projectTitle(match?.[1]);
    if (found) return found;
  }
  return undefined;
}

function threadLabel(task: Task, summary?: Summary) {
  const label = conversationLabel(task.title, task.messages[0], task.customTitle);
  if (task.customTitle && label) return label;
  const activityTitle = Object.values(task.activity ?? {}).reverse()
    .find(activity => projectTitle(activity.projectResult?.title))?.projectResult?.title;
  const resolved = projectTitle(
    summary?.name,
    task.projectName,
    activityTitle,
    label,
    inferredReplyTitle(task.replies),
  );
  return resolved ?? (task.messages.length ? "未命名对话" : "新对话");
}

function loadWorkspace(): Workspace {
  const fallback: Workspace = {
    projects: [defaultProject],
    tasks: [{...emptyTask(),placeholder:true}],
    active: "",
  };
  try {
    const saved = JSON.parse(localStorage.getItem(workspaceKey) ?? "null");
    if (saved?.projects?.length && saved.tasks?.length)
      return { ...saved, tasks: saved.tasks.map((t: SavedTask): Task => ({
        ...migrateBlueprint(t),
        queue: t.queue?.map(item => ({
          ...item, confirmSend: true, steering: false,
          selection: item.selection ? { ...item.selection, verify: true } : undefined,
        })),
      })) };
    const legacy = JSON.parse(localStorage.getItem("music-tasks") ?? "null");
    if (
      Array.isArray(legacy) &&
      legacy.length &&
      legacy.every(
        (t) =>
          typeof t?.id === "string" &&
          typeof t.title === "string" &&
          typeof t.draft === "string" &&
          Array.isArray(t.messages) &&
          t.messages.every((m: unknown) => typeof m === "string"),
      )
    ) {
      return {
        ...fallback,
        tasks: legacy.map((t) => migrateBlueprint({ ...t, projectId: defaultProject.id })),
      };
    }
  } catch {}
  return fallback;
}

function reconcileTurn(task: Task, state: SyncState): Task {
  let next = task;
  for (const [key, turnId] of Object.entries(task.turnIds ?? {})) {
    const index = Number(key);
    const outcome = turnId === state.lastCommittedTurnId ? state.lastTurnOutcome : undefined;
    if (outcome && turnId !== state.pendingSaveTurnId) {
      next = settleBlueprint(next, turnId, outcome.status === "aborted" || !!outcome.failure);
      const { interrupted, failures, paused, replies } = next;
      const missingProjectResult = !!outcome.activity?.projectResult && !next.activity?.[index]?.projectResult;
      if ((!outcome.activity || (next.activity?.[index] && !missingProjectResult)) &&
          !interrupted?.[index] && replies?.[index] === outcome.text &&
          !!paused?.[index] === (outcome.status === "aborted") &&
          JSON.stringify(failures?.[index]) === JSON.stringify(outcome.failure)) continue;
      next = { ...next, interrupted: { ...interrupted }, failures: { ...failures },
        paused: { ...paused }, replies: { ...replies, [index]: outcome.text } };
      if (outcome.activity) next.activity = {
        ...next.activity,
        [index]: restoreActivity(outcome.activity, next.activity?.[index]),
      };
      if (missingProjectResult && outcome.activity?.projectResult?.revision === state.revision)
        next.projectName = projectTitle(outcome.activity.projectResult.title) ?? null;
      delete next.interrupted![index];
      if (outcome.failure) next.failures![index] = outcome.failure;
      else delete next.failures![index];
      if (outcome.status === "aborted") next.paused![index] = true;
      else delete next.paused![index];
      continue;
    }
    if (turnId === state.pendingSaveTurnId) {
      if (next.failures?.[index]?.code !== "history_save_pending") {
        next = { ...next, interrupted: { ...next.interrupted }, failures: { ...next.failures, [index]: {
          code: "history_save_pending", retryable: false, message: "上轮工程操作可能已生效，请补存聊天记录。",
        } } };
        delete next.interrupted![index];
      }
      continue;
    }
    if (turnId === state.activeTurnId || task.replies?.[index] !== undefined || task.paused?.[index] ||
        task.interrupted?.[index] || task.failures?.[index]) continue;
    if (turnId === state.lastCommittedTurnId) {
      next = settleBlueprint({ ...next, replies: { ...next.replies, [index]: "" } }, turnId, false);
    } else {
      next = settleBlueprint({ ...next, interrupted: { ...next.interrupted, [index]: true } }, turnId, true);
    }
  }
  return next;
}

function vocalCandidateError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const localized = message.match(/\bMM-(?:VOCAL-[A-Z-]+|MIX-TRUE-PEAK)\b[^\n]*/u)?.[0];
  if (localized) return localized;
  if (/stale_candidate_revision|invalid_txn_id|stale_expected_revision/u.test(message)) return "修音候选已过期，请重新生成。";
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/u, "");
}

function VocalRetuneComparison({ taskId, card, summary, blocked, onOpen }: {
  taskId: string;
  card: VocalRetuneCard;
  summary?: Summary;
  blocked: boolean;
  onOpen: (target: VocalRetuneTarget, card: VocalRetuneCard) => void;
}) {
  const { txn_id, candidate_revision, state } = card;
  const pending = state === "pending";
  const [targetIndex, setTargetIndex] = useState(0);
  const target = card.targets[targetIndex];
  const [withBacking, setWithBacking] = useState(false);
  const [side, setSide] = useState<"original" | "retuned">("retuned");
  const [pair, setPair] = useState<{ original: VocalCandidatePreviewResult; retuned: VocalCandidatePreviewResult }>();
  const [attempt, setAttempt] = useState(0);
  const [previewError, setPreviewError] = useState("");
  const [actionError, setActionError] = useState("");
  const [action, setAction] = useState<"apply" | "discard">();
  const originalPlayer = useRef<HTMLAudioElement>(null);
  const retunedPlayer = useRef<HTMLAudioElement>(null);
  const preview = window.desktop.previewVocal;
  const { track_id, start_samples, end_samples } = target;
  const hasBacking = summary?.tracks.some(track => track.track_id !== track_id) ?? false;
  const fullMix = hasBacking && withBacking;
  useEffect(() => {
    if (!pending || !preview) return;
    let active = true;
    setPair(undefined);
    setPreviewError("");
    const request = { txn_id, candidate_revision, start_samples, end_samples,
      ...(!fullMix && { track_ids: [track_id] }) };
    void (async () => {
      const retuned = await preview(taskId, { ...request, bypass_vocal_edit: false });
      if (!active) return;
      const original = await preview(taskId, { ...request, bypass_vocal_edit: true });
      if (!active) return;
      if (original.start_samples !== retuned.start_samples || original.end_samples !== retuned.end_samples ||
          original.sample_rate !== retuned.sample_rate || original.preview_generation !== retuned.preview_generation)
        throw Error("无法对齐原声与修音的试听区间。");
      setPair({ original, retuned });
    })().catch(error => { if (active) setPreviewError(vocalCandidateError(error)); });
    return () => { active = false; };
  }, [attempt, candidate_revision, end_samples, fullMix, pending, preview, start_samples, taskId, track_id, txn_id]);
  useLayoutEffect(() => {
    const original = originalPlayer.current;
    const retuned = retunedPlayer.current;
    return () => { original?.pause(); retuned?.pause(); };
  }, [pair, pending]);

  function pause() {
    originalPlayer.current?.pause();
    retunedPlayer.current?.pause();
  }

  function switchSide(next: typeof side) {
    if (!pair) return;
    const from = side === "original" ? originalPlayer.current : retunedPlayer.current;
    const to = next === "original" ? originalPlayer.current : retunedPlayer.current;
    if (!from || !to) return;
    const sameSide = from === to;
    const playing = !from.paused && !from.ended;
    if (sameSide && playing) { from.pause(); return; }
    if (!sameSide) {
      const time = from.currentTime;
      from.pause();
      to.currentTime = time;
      setSide(next);
    }
    if (sameSide || playing) void to.play().catch(error => {
      if (error.name !== "AbortError") setPreviewError(vocalCandidateError(error));
    });
  }

  async function settle(next: "apply" | "discard") {
    setAction(next);
    setActionError("");
    pause();
    const binding = { txn_id, candidate_revision };
    try {
      if (next === "apply") await window.desktop.applyVocalCandidate(taskId, binding);
      else await window.desktop.discardVocalCandidate(taskId, binding);
    } catch (error) {
      setActionError(vocalCandidateError(error));
    } finally {
      setAction(undefined);
    }
  }

  const status = action === "apply" ? "正在检查全曲真峰值…" : action === "discard" ? "正在放弃候选…" :
    { pending: "待采纳", accepted: "已采纳", discarded: "已放弃", expired: "候选已失效",
      rejected: "MM-MIX-TRUE-PEAK · 真峰值未通过" }[state];
  const sampleRate = summary?.timeline.sample_rate;
  const targetLabels = card.targets.map((item, index) => {
    const name = summary?.tracks.find(track => track.track_id === item.track_id)?.name || item.track_id;
    const range = sampleRate
      ? `${(item.start_samples / sampleRate).toFixed(2)}–${(item.end_samples / sampleRate).toFixed(2)} 秒`
      : `${item.start_samples}–${item.end_samples} 采样帧`;
    return `片段 ${index + 1} · ${name} · ${range}`;
  });
  return <section data-testid="vocal-retune-card" aria-label="AI 修音候选 A/B 对比卡">
    <div className="project-result-bar" role="group" aria-label="人声修音候选">
      <strong>AI 修音候选 A/B 对比卡</strong>
      {card.targets.length > 1 && <div style={{ flexBasis: "100%", minWidth: 0 }}>
        <select aria-label="修音片段" title={targetLabels[targetIndex]} style={{ maxWidth: "100%" }}
          value={targetIndex} onChange={event => {
            pause();
            setPair(undefined);
            setTargetIndex(Number(event.currentTarget.value));
          }}>
          {card.targets.map((item, index) => <option key={JSON.stringify([item.track_id, item.region_id])} value={index}>
            {targetLabels[index]}
          </option>)}
        </select>
      </div>}
      {pending && <>
        {hasBacking && <select aria-label="修音试听范围" value={fullMix ? "mix" : "solo"} disabled={!!action}
          onChange={event => {
            pause();
            setPair(undefined);
            setWithBacking(event.currentTarget.value === "mix");
          }}>
          <option value="solo">独听人声</option>
          <option value="mix">带伴奏对比</option>
        </select>}
        <button type="button" data-testid="vocal-retune-ab-original" aria-pressed={side === "original"}
          disabled={!pair || !!action} onClick={() => switchSide("original")}>修音前</button>
        <button type="button" data-testid="vocal-retune-ab-retuned" aria-pressed={side === "retuned"}
          disabled={!pair || !!action} onClick={() => switchSide("retuned")}>修音后</button>
        <button type="button" data-testid="vocal-retune-apply" disabled={blocked || !!action}
          onClick={() => void settle("apply")}>采纳修音</button>
        <button type="button" data-testid="vocal-retune-discard" disabled={blocked || !!action}
          onClick={() => void settle("discard")}>放弃</button>
      </>}
      {(pending || state === "accepted") && <button type="button" data-testid="vocal-retune-open-editor"
        title="在修音画布中查看" disabled={!!action} onClick={() => { pause(); onOpen(target, card); }}>查看改动</button>}
    </div>
    {pending && fullMix && <div><small>「修音前」会旁路试听中所有轨道的修音。</small></div>}
    {pending && pair && <>
      <audio ref={originalPlayer} src={pair.original.url} controls preload="auto" hidden={side !== "original"}
        aria-label="修音前试听" />
      <audio ref={retunedPlayer} src={pair.retuned.url} controls preload="auto" hidden={side !== "retuned"}
        aria-label="修音后试听" />
    </>}
    <p data-testid="vocal-retune-status" role="status">
      {actionError || (pending && previewError) || (pending && !pair && !action ? "正在准备 A/B 试听…" : status)}
    </p>
    {pending && previewError && !pair && <button type="button" onClick={() => setAttempt(n => n + 1)}>重试试听</button>}
  </section>;
}

const failurePhaseLabels: Record<NonNullable<ChatFailure["phase"]>, string> = {
  request_sent: "请求发送阶段",
  headers: "等待响应头",
  first_event: "等待模型首段输出",
  streaming: "流式接收阶段",
  settled: "回合结算阶段",
};

function failureWriteLabel(settlement: Pick<ChatSettlement, "writeState" | "confirmedRevision">): string | undefined {
  if (settlement.writeState === "confirmed") {
    return settlement.confirmedRevision !== undefined
      ? `工程已写入 r${settlement.confirmedRevision}`
      : "工程已写入";
  }
  if (settlement.writeState === "uncertain") {
    return settlement.confirmedRevision !== undefined
      ? `已确认至 r${settlement.confirmedRevision}，后续写入待核对`
      : "写入结果待核对";
  }
  if (settlement.writeState === "none") return "未修改工程";
  return undefined;
}

function activityErrorDisplay(activity: Activity): Activity {
  const hasError = (tool: ChatToolEvent) => tool.phase === "error" && tool.errorCode && tool.errorCode !== "plan_superseded";
  if (!activity.tools.some(hasError)) return activity;
  return { ...activity, tools: activity.tools.map(tool => {
    if (!hasError(tool)) return tool;
    const error = describeError({ code: tool.errorCode });
    const title = `${error.code} · ${error.title}。`;
    if (isMixErrorCode(tool.errorCode) || error.code.startsWith("MM-REC-")) {
      return tool.summary?.startsWith(title) ? tool : { ...tool, summary: [title, error.summary, ...error.steps].join(" ") };
    }
    return { ...tool, summary: [tool.summary, title, ...error.steps].filter(Boolean).join(" ") };
  }) };
}

function playCompletionChime() {
  try {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = [523.25, 783.99];
    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(freq, now + idx * 0.085);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.085);
      gain.gain.exponentialRampToValueAtTime(0.065, now + idx * 0.085 + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.085 + 0.22);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.085);
      osc.stop(now + idx * 0.085 + 0.24);
    });
    setTimeout(() => { void ctx.close().catch(() => {}); }, 500);
  } catch {}
}

function RestyleSkeletonEditor({ guide, disabled, onVerify, onConfirm }: {
  guide: StyleGuidance;
  disabled: boolean;
  onVerify: (text: string, draft: StyleSkeletonDraft) => void;
  onConfirm: () => void;
}) {
  const [draft, setDraft] = useState<StyleSkeletonDraft>(() => guide.skeletonDraft ?? {
    key: "", sections: [{ name: "", chords: "" }],
  });
  const [edited, setEdited] = useState(false);
  const [error, setError] = useState("");
  const ranges = styleSkeletonSections(draft.sections);
  function edit(update: Partial<StyleSkeletonDraft>) {
    setError("");
    setDraft({ ...draft, ...update });
    setEdited(true);
  }
  function verify() {
    let text: string;
    try { text = styleSkeletonText(draft); }
    catch (error) { setError((error as Error).message); return; }
    onVerify(text, draft);
  }
  function editRow(index: number, update: Partial<StyleSkeletonDraft["sections"][number]>) {
    edit({ sections: draft.sections.map((row, i) => i === index ? { ...row, ...update } : row) });
  }
  return <fieldset disabled={disabled} style={{ flexBasis: "100%", minWidth: 0 }} onKeyDown={event => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) event.preventDefault();
  }}>
    <legend>核对骨架 · 修订 {guide.revision}</legend>
    <label>调性 <input aria-label="骨架调性" size={4} placeholder="C" value={draft.key}
      onChange={event => edit({ key: event.target.value })}/></label>
    <small> 每小节一个和弦，用空格分隔。也可在输入栏发送「骨架 …」。</small>
    <div style={{ display: "grid", gap: 4, maxHeight: "8rem", overflowY: "auto", marginBlock: 4 }}>
      {draft.sections.map((row, i) => <div key={i} style={{ display: "grid", gap: 4,
        gridTemplateColumns: "minmax(0, 1fr) minmax(0, 2fr) auto auto", alignItems: "center" }}>
        <input aria-label={`第 ${i + 1} 段名称`} placeholder="段落名称" value={row.name}
          onChange={event => editRow(i, { name: event.target.value })}/>
        <input aria-label={`第 ${i + 1} 段和弦`} placeholder="和弦" value={row.chords}
          onChange={event => editRow(i, { chords: event.target.value })}/>
        <output aria-label={`第 ${i + 1} 段小节`}>{ranges[i].chords.length ?
          `${ranges[i].start_bar + 1}–${ranges[i].end_bar}` : "—"}</output>
        <button type="button" aria-label={`删除第 ${i + 1} 段`} disabled={draft.sections.length === 1}
          onClick={() => edit({ sections: draft.sections.filter((_, index) => index !== i) })}>删除</button>
      </div>)}
    </div>
    <button type="button" onClick={() => edit({ sections: [...draft.sections, { name: "", chords: "" }] })}>添加段落</button>{" "}
    <button type="button" disabled={!edited && guide.phase === "confirm"}
      onClick={verify}>核对段落</button>{" "}
    {error && <small role="alert">{error}</small>}
    {guide.phase === "confirm" && <button type="button" disabled={edited} onClick={onConfirm}>
      确认骨架，保存保护版本并重编
    </button>}
  </fieldset>;
}

function App() {
  const [workspace, setWorkspace] = useState(loadWorkspace);
  const { tasks, projects, active } = workspace;
  const workspaceRef = useRef(workspace);
  workspaceRef.current = workspace;
  const modelSettings = useRef<{ open: (tab?:SettingsTab) => void; setup: () => void }>(null);
  const effectiveModel = useRef<ModelPick | undefined>(undefined);
  const projectDialog = useRef<HTMLDialogElement>(null);
  const creating = useRef(false);
  const [projectName,nameProject] = useState("");
  const [ptc, setPtcState] = useState(() => localStorage.getItem("music-ptc") !== "false");
  function setPtc(enabled: boolean) {
    localStorage.setItem("music-ptc",String(enabled));
    setPtcState(enabled);
  }
  const [notifySound, setNotifySoundState] = useState(() => localStorage.getItem("music-notify-sound") !== "false");
  const [notifyDesktop, setNotifyDesktopState] = useState(() => localStorage.getItem("music-notify-desktop") !== "false");
  const notifyPrefsRef = useRef({ sound: notifySound, desktop: notifyDesktop });
  notifyPrefsRef.current = { sound: notifySound, desktop: notifyDesktop };
  const notifiedTurns = useRef(new Set<string>());
  function setNotifySound(enabled: boolean) {
    try { localStorage.setItem("music-notify-sound", String(enabled)); } catch {}
    setNotifySoundState(enabled);
  }
  function setNotifyDesktop(enabled: boolean) {
    try { localStorage.setItem("music-notify-desktop", String(enabled)); } catch {}
    setNotifyDesktopState(enabled);
  }
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const legacySkillsChecked = useRef(false);

  const [renaming, setRenaming] = useState("");
  const [sidebarDrag, setSidebarDrag] = useState<
    | { kind: "project"; id: string }
    | { kind: "thread"; id: string }
  >();
  const [sidebarDrop, setSidebarDrop] = useState<
    | { kind: "project"; id: string; position: "before" | "after" | "inside" }
    | { kind: "thread"; id: string; position: "before" | "after" }
  >();
  function clearSidebarDrag() {
    setSidebarDrag(undefined);
    setSidebarDrop(undefined);
  }
  function moveProject(sourceId: string, targetId: string, position: "before" | "after") {
    if (sourceId === targetId) return;
    setWorkspace((w) => {
      const source = w.projects.find((p) => p.id === sourceId);
      const target = w.projects.find((p) => p.id === targetId);
      if (!source || !target) return w;
      const rest = w.projects.filter((p) => p.id !== sourceId);
      const idx = rest.findIndex((p) => p.id === targetId);
      if (idx < 0) return w;
      const moved: Project = { ...source, pinned: !!target.pinned };
      const insertAt = position === "before" ? idx : idx + 1;
      rest.splice(insertAt, 0, moved);
      return { ...w, projects: rest };
    });
  }
  function shiftProject(projectId: string, delta: -1 | 1) {
    setWorkspace((w) => {
      const current = w.projects.find((p) => p.id === projectId);
      if (!current) return w;
      const siblings = w.projects.filter((p) => !!p.pinned === !!current.pinned);
      const idx = siblings.findIndex((p) => p.id === projectId);
      const swap = siblings[idx + delta];
      if (!swap) return w;
      const ordered = [...w.projects];
      const a = ordered.findIndex((p) => p.id === projectId);
      const b = ordered.findIndex((p) => p.id === swap.id);
      if (a < 0 || b < 0) return w;
      [ordered[a], ordered[b]] = [ordered[b], ordered[a]];
      return { ...w, projects: ordered };
    });
  }
  function togglePinProject(projectId: string) {
    setWorkspace((w) => ({
      ...w,
      projects: w.projects.map((p) => (p.id === projectId ? { ...p, pinned: !p.pinned } : p)),
    }));
  }
  function deleteProject(projectId: string) {
    if (projectId === defaultProject.id) return;
    setWorkspace((w) => {
      const fallbackId = w.projects.find((p) => p.id !== projectId)?.id ?? defaultProject.id;
      return {
        ...w,
        projects: w.projects.filter((p) => p.id !== projectId),
        tasks: w.tasks.map((t) => (t.projectId === projectId ? { ...t, projectId: fallbackId } : t)),
      };
    });
  }
  function moveThread(sourceId: string, targetId: string, position: "before" | "after") {
    if (sourceId === targetId) return;
    setWorkspace((w) => {
      const source = w.tasks.find((t) => t.id === sourceId);
      const target = w.tasks.find((t) => t.id === targetId);
      if (!source || !target || source.archived || target.archived) return w;
      const rest = w.tasks.filter((t) => t.id !== sourceId);
      const idx = rest.findIndex((t) => t.id === targetId);
      if (idx < 0) return w;
      const moved: Task = {
        ...source,
        placeholder: false,
        pinned: !!target.pinned,
        projectId: target.pinned ? source.projectId : target.projectId,
      };
      const insertAt = position === "before" ? idx : idx + 1;
      rest.splice(insertAt, 0, moved);
      return {
        ...w,
        tasks: rest,
        projects: target.pinned
          ? w.projects
          : w.projects.map((p) => (p.id === target.projectId ? { ...p, collapsed: false } : p)),
      };
    });
  }
  function moveThreadToProject(sourceId: string, projectId: string) {
    setWorkspace((w) => {
      const source = w.tasks.find((t) => t.id === sourceId);
      if (!source || source.archived) return w;
      const moved: Task = { ...source, placeholder: false, pinned: false, projectId };
      const rest = w.tasks.filter((t) => t.id !== sourceId);
      const firstInTarget = rest.findIndex((t) => t.projectId === projectId && !t.archived && !t.pinned);
      if (firstInTarget >= 0) rest.splice(firstInTarget, 0, moved);
      else rest.push(moved);
      return {
        ...w,
        tasks: rest,
        projects: w.projects.map((p) => (p.id === projectId ? { ...p, collapsed: false } : p)),
      };
    });
  }
  function shiftThread(threadId: string, delta: -1 | 1) {
    setWorkspace((w) => {
      const current = w.tasks.find((t) => t.id === threadId);
      if (!current || current.archived) return w;
      const siblings = w.tasks.filter((t) =>
        !t.archived &&
        !!t.pinned === !!current.pinned &&
        (current.pinned || t.projectId === current.projectId) &&
        (!t.placeholder || t.id === w.active || !canRestoreBlueprint(t)),
      );
      const idx = siblings.findIndex((t) => t.id === threadId);
      const swap = siblings[idx + delta];
      if (!swap) return w;
      const ordered = [...w.tasks];
      const a = ordered.findIndex((t) => t.id === threadId);
      const b = ordered.findIndex((t) => t.id === swap.id);
      if (a < 0 || b < 0) return w;
      [ordered[a], ordered[b]] = [ordered[b], ordered[a]];
      return { ...w, tasks: ordered };
    });
  }
  const [copyFeedback, setCopyFeedback] = useState("");
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);
  async function copyTextToClipboard(text: string, feedbackKey: string) {
    try {
      if (typeof window.desktop?.copyText === "function") {
        await window.desktop.copyText(text);
      } else {
        await navigator.clipboard.writeText(text);
      }
      clearTimeout(copyTimer.current);
      setCopyFeedback(feedbackKey);
      copyTimer.current = setTimeout(() => setCopyFeedback(""), 1500);
    } catch (e) {
      guide("复制失败：" + String(e));
    }
  }
  const [blueprintTask, setBlueprintTask] = useState<string>();
  const blueprintTrigger = useRef<HTMLButtonElement>(null);
  const composerToolsTrigger = useRef<HTMLButtonElement>(null);
  function closeBlueprint() {
    setBlueprintTask(undefined);
    requestAnimationFrame(() => {
      const trigger = blueprintTrigger.current;
      if (trigger?.getClientRects().length) trigger.focus();
    });
  }
  function setTasks(update: (tasks: Task[]) => Task[]) {
    setWorkspace((w) => ({ ...w, tasks: update(w.tasks) }));
  }
  function setActive(id: string) {
    setWorkspace((w) => ({ ...w, active: id }));
  }
  const [windowWidth, setWindowWidth] = useState(innerWidth);
  const compact = windowWidth <= compactWidth;
  const [wideNav, setWideNav] = useState(() => localStorage.getItem("music-sidebar-open") !== "false");
  const [compactNav, setCompactNav] = useState(false);
  const nav = compact ? compactNav : wideNav;
  const navToggle = useRef<HTMLButtonElement>(null);
  const soundsToggle = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  function setNav(next: boolean, focus = true) {
    if (compact) setCompactNav(next);
    else {
      setWideNav(next);
      localStorage.setItem("music-sidebar-open", String(next));
    }
    if (focus) requestAnimationFrame(() => {
      if (next) sidebar.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
      else navToggle.current?.focus();
    });
  }
  useEffect(() => {
    const measure = () => {
      const nextCompact = innerWidth <= compactWidth;
      if (nextCompact !== compact && sidebar.current?.contains(document.activeElement) &&
          !(nextCompact ? compactNav : wideNav)) navToggle.current?.focus();
      if (innerWidth > compactWidth) setCompactNav(false);
      setWindowWidth(innerWidth);
    };
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [compact, compactNav, wideNav]);
  useEffect(() => {
    const dismissMenus = (event: PointerEvent) => {
      for (const menu of document.querySelectorAll<HTMLDetailsElement>(".thread-menu[open]")) {
        if (event.target instanceof Node && !menu.contains(event.target)) menu.open = false;
      }
    };
    document.addEventListener("pointerdown", dismissMenus);
    return () => document.removeEventListener("pointerdown", dismissMenus);
  }, []);
  const [dock, setDock] = useState<{ kind: "sounds"; track?: Track } | { kind: "reference" | "mixer" }>();
  const tracks = dock?.kind === "sounds";
  const referenceTrigger = useRef<HTMLElement | null>(null);
  const [arranging, setArranging] = useState(() => localStorage.getItem("music-arranger-open") === "true");
  const [vocalEditor, setVocalEditor] = useState<{ taskId: string; target: VocalEditTarget } | null>(null);
  const [vocalCards, setVocalCards] = useState<Record<string, Record<string, VocalRetuneCard>>>({});
  const [vocalHighlights, setVocalHighlights] = useState<Record<string, { turnId: string; target: VocalRetuneTarget }>>({});
  const closeVocalEditor = useCallback(() => setVocalEditor(null), []);
  useEffect(()=>{try{localStorage.setItem("music-arranger-open",String(arranging))}catch{}},[arranging]);
  const [compactPane, setCompactPane] = useState<"chat" | "studio">("studio");
  const [studioFocused, setStudioFocused] = useState(false);
  const [studioRatio, setStudioRatio] = useState(defaultStudioRatio),
    [dockRatio, setDockRatio] = useState(() => {
      try {
        const parsed = Number(localStorage.getItem(dockRatioKey));
        return Number.isFinite(parsed) && parsed >= 0.15 && parsed <= 0.8 ? parsed : defaultDockRatio;
      } catch {
        return defaultDockRatio;
      }
    }),
    [studioHeight, setStudioHeight] = useState(720),
    [soundBrowserCollapsed, setSoundBrowserCollapsed] = useState(false),
    [guidance, guide] = useState(""),
    [sync, setSync] = useState<SyncState>();
  const workspaceView = !arranging ? "chat" : compact ? compactPane : studioFocused ? "studio" : "split";
  const studioPane = useRef<HTMLElement>(null);
  const dockGrab = useRef(0);
  useEffect(() => {
    try { localStorage.setItem(dockRatioKey, String(dockRatio)); } catch {}
  }, [dockRatio]);
  useEffect(() => {
    const el = studioPane.current;
    if (!el || !arranging) return;
    const measure = () => setStudioHeight(el.clientHeight || 720);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [arranging, workspaceView]);
  const maxDockHeight = Math.max(minDockHeight, studioHeight - minArrangerHeight);
  const constrainDock = (height: number) => Math.max(minDockHeight, Math.min(height, maxDockHeight));
  const effectiveDockHeight = constrainDock(Math.round(studioHeight * dockRatio));
  function resizeDock(height: number) {
    const clamped = constrainDock(height);
    if (studioHeight > 0) setDockRatio(clamped / studioHeight);
  }
  const studioDockHandle = (
    <div
      role="separator"
      aria-label="调整底部面板高度"
      aria-orientation="horizontal"
      aria-valuemin={minDockHeight}
      aria-valuemax={maxDockHeight}
      aria-valuenow={effectiveDockHeight}
      aria-valuetext={`${effectiveDockHeight} 像素`}
      tabIndex={0}
      className="studio-split-resize"
      title="拖动调整面板高度，双击恢复默认"
      onDoubleClick={() => setDockRatio(defaultDockRatio)}
      onKeyDown={event => {
        const heights: Record<string, number> = {
          ArrowUp: effectiveDockHeight + 28,
          ArrowDown: effectiveDockHeight - 28,
          Home: maxDockHeight,
          End: minDockHeight,
        };
        if (!Object.hasOwn(heights, event.key)) return;
        event.preventDefault();
        resizeDock(heights[event.key]);
      }}
      onPointerDown={event => {
        if (event.button !== 0) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        dockGrab.current = event.clientY - bounds.top;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
        const paneBounds = studioPane.current?.getBoundingClientRect();
        if (!paneBounds) return;
        resizeDock(paneBounds.bottom - event.clientY + dockGrab.current);
      }}
    />
  );
  const sidebarWidth = Math.round(Math.max(228, Math.min(288, windowWidth * 0.16)));
  const splitWidth = windowWidth - frameInset - splitterWidth - (nav && !compact ? sidebarWidth : 0);
  const minStudioWidth = 350;
  const maxStudioWidth = Math.max(minStudioWidth, splitWidth - 350);
  const constrainStudio = (width: number) => Math.max(minStudioWidth, Math.min(width, maxStudioWidth));
  const effectiveStudioWidth = constrainStudio(Math.round(splitWidth * studioRatio));
  const splitterGrab = useRef(0);
  function resizeStudio(width: number) {
    setStudioRatio(constrainStudio(width) / splitWidth);
  }
  function openStudio() {
    setCompactPane("studio");
    setArranging(true);
  }
  function closeStudio() {
    requestPlay(undefined);
    const focusWasInStudio = document.activeElement?.closest("#studio-pane");
    setDock(undefined);
    setStudioFocused(false);
    setArranging(false);
    if (focusWasInStudio) requestAnimationFrame(() => {
      if (document.activeElement === document.body) composer.current?.focus();
    });
  }
  function showChat() {
    if (compact) setDock(undefined);
    setCompactPane("chat");
    setStudioFocused(false);
    focusComposer();
  }
  function toggleMixer(open: boolean) {
    setDock(open ? { kind: "mixer" } : undefined);
    if (!open) requestAnimationFrame(() => document.querySelector<HTMLButtonElement>("[data-mixer-trigger]")?.focus());
  }
  function closeReference() {
    setDock(undefined);
    requestAnimationFrame(() => {
      const trigger = referenceTrigger.current;
      if (trigger?.getClientRects().length) trigger.focus();
      if (document.activeElement !== trigger || !trigger) {
        const fallback = document.querySelector<HTMLButtonElement>(".arranger .bar-more-trigger")
          ?? document.querySelector<HTMLButtonElement>(".arranger [data-reference-trigger]");
        fallback?.focus();
      }
    });
  }
  function openReference(trigger: HTMLElement) {
    referenceTrigger.current = trigger;
    setDock({ kind: "reference" });
    openStudio();
  }
  useEffect(() => {
    if (!dock || dock.kind === "sounds" || workspaceView === "chat") return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          event.keyCode === 229 || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      if (dock.kind === "mixer") toggleMixer(false);
      else closeReference();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [dock, workspaceView]);
  function bringAuditionNoteToChat(text: string) {
    showChat();
    setHistoryPreview(undefined);
    setPopup(false);
    setTasks(all => all.map(t => t.id === task.id
      ? { ...t, draft: [t.draft.trimEnd(), text].filter(Boolean).join("\n\n") }
      : t));
  }
  function toggleStudio() {
    if (!arranging || workspaceView === "chat") openStudio();
    else if (compact) showChat();
    else closeStudio();
  }
  useEffect(() => {
    try {
      localStorage.setItem(workspaceKey, JSON.stringify(workspace));
    } catch { guide("本机未能保存工作区，退出前请保留尚未发送的消息。"); }
  }, [workspace]);
  const [replyStyle, setReplyStyle] = useState(() => {
    try {
      return resolveReplyStyle(localStorage.getItem(replyStyleKey));
    } catch {
      return resolveReplyStyle(undefined);
    }
  });
  useEffect(() => {
    try {
      localStorage.setItem(replyStyleKey, replyStyle);
    } catch {}
  }, [replyStyle]);
  const [model, setModel] = useState(false);
  const [pendingByTask, setPendingByTask] = useState<Record<string, number>>(
    {},
  );
  const [deltaByTask, setDeltaByTask] = useState<Record<string, string>>({});
  const [activityByTask, setActivityByTask] = useState<
    Record<string, Activity>
  >({});
  const [unreadDoneByTask, setUnreadDoneByTask] = useState<
    Record<string, boolean>
  >({});
  function updateQueue(id: string, update: (items: QueuedMessage[]) => QueuedMessage[]) {
    setTasks(all => all.map(t => t.id === id ? { ...t, queue: update(t.queue ?? []) } : t));
  }
  const turns = useRef(
    new Map<
      string,
      Activity & {
        index: number;
        startedAt: number;
        text: string;
        cancellable: boolean;
        creationMode: CreationMode;
        readOnly: boolean;
        turnId: string;
        failure?: ChatFailure;
      }
    >(),
  );
  const detachedTurns = useRef(new Map<string, string>());
  function holdQueue(id: string) {
    updateQueue(id, items => items.map(item => ({ ...item, confirmSend: true })));
  }
  const [editorScope, setEditorScope] = useState<{ id: string; selection: EditorSelection; name: string }>();
  const updateEditorScope = useCallback((id: string, selection?: EditorSelection, name = "") => {
    setEditorScope(current => selection ? { id, selection, name } : current?.id === id ? undefined : current);
  }, []);
  const composer = useRef<HTMLTextAreaElement>(null);
  const queuedInput = useRef<HTMLTextAreaElement>(null);
  const [managing, setManaging] = useState(false);
  const locked = managing;
  const [generation, bump] = useState(0);
  const task =
    tasks.find((t) => t.id === active) ??
    tasks.find((t) => !t.archived) ??
    tasks[0];
  const activeId = useRef(task.id);
  activeId.current = task.id;
  const vocalEditorTarget = workspaceView !== "chat" && vocalEditor?.taskId === task.id ? vocalEditor.target : null;
  useEffect(() => {
    if (vocalEditor && !vocalEditorTarget) closeVocalEditor();
  }, [vocalEditor, vocalEditorTarget, closeVocalEditor]);
  const [historyPreview, setHistoryPreview] = useState<{
    taskId: string;
    messages: string[];
    index: number;
    originalCaret: number;
  }>();
  const recalled = historyPreview?.taskId === task.id ? historyPreview : undefined;
  const draft = recalled?.messages[recalled.index] ?? task.draft;
  const pending = pendingByTask[task.id];
  const detachedTurn = detachedTurns.current.get(task.id);
  const delta = deltaByTask[task.id];
  const activity = activityByTask[task.id];
  const localTurn = turns.current.get(task.id);
  const activeTurnId = localTurn?.turnId ?? detachedTurn;
  const activeSnapshot = activeTurnId && sync?.activeTurnId === activeTurnId ? sync.activeActivity : undefined;
  const activeActivity = activeSnapshot ? {
    ...(activity ?? restoreActivity(activeSnapshot)),
    stage: activeSnapshot.stage,
    corrections: activeSnapshot.corrections,
    skills: activeSnapshot.skills ?? activity?.skills,
  } : activity;
  useEffect(() => {
    let live = true;
    const taskId = task.id;
    void (async () => {
      try {
        if (!legacySkillsChecked.current) {
          legacySkillsChecked.current = true;
          let legacy: LegacySkill[] = [];
          try {
            const raw = localStorage.getItem("music-skills");
            if (raw) {
              const parsed = JSON.parse(raw);
              if (Array.isArray(parsed)) legacy = parsed;
            }
          } catch {}
          if (legacy.length) {
            const result = await window.desktop.skills.migrateLegacy(taskId, legacy);
            try { localStorage.removeItem("music-skills"); } catch {}
            if (live) setSkills(result.skills);
            return;
          }
        }
        const next = await window.desktop.skills.list(taskId);
        if (live) setSkills(next);
      } catch {}
    })();
    return () => { live = false; };
  }, [task.id]);
  const activeIndex = localTurn?.index ?? (detachedTurn
    ? task.messages.findIndex((_, index) => task.turnIds?.[index] === detachedTurn)
    : -1);
  const activeStartedAt = pending ?? activeSnapshot?.startedAt;
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTrigger = useRef<HTMLElement>(null);
  function openSearch() {
    searchTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSearchOpen(true);
  }
  function closeSearch() {
    setSearchOpen(false);
    requestAnimationFrame(() => searchTrigger.current?.focus());
  }
  const navigation=useRef({ids:[task.id],index:0});
  useEffect(()=>{
    const h=navigation.current;
    if(h.ids[h.index]!==task.id){h.ids.splice(h.index+1,Infinity,task.id);h.index=h.ids.length-1}
  },[task.id]);
  function destination(direction:number){
    const h=navigation.current;let index=h.index+direction;
    while(index>=0&&index<h.ids.length){if(h.ids[index]!==task.id && tasks.some(t=>t.id===h.ids[index]))return index;index+=direction}
    return -1;
  }
  function navigate(direction:number){
    const h=navigation.current, i=destination(direction);if(i<0)return;h.index=i;setActive(h.ids[i])
  }
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (
        !event.isComposing &&
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "k"
      ) {
        event.preventDefault();
        if (!document.querySelector("dialog[open]")) openSearch();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  useEffect(() => {
    setUnreadDoneByTask((all) => {
      if (!all[task.id]) return all;
      const { [task.id]: _, ...remaining } = all;
      return remaining;
    });
  }, [task.id]);
  const [conflicts, setConflicts] = useState<Record<string, LockConflict | null>>({});
  useEffect(() => {
    const notify = (id: string, details?: LockConflict) => setConflicts(previous => ({ ...previous, [id]: details ?? null }));
    const offLock = window.desktop.onLockConflict(notify);
    const offDelta = window.desktop.onChatDelta((id, text, turnId) => {
      const turn = turns.current.get(id);
      if (turn?.turnId === turnId) {
        turn.text += text;
        const renderedText = turn.text;
        setDeltaByTask((all) => ({ ...all, [id]: renderedText }));
      }
    });
    const offThinking = window.desktop.onChatThinking((id, text, turnId) => {
      const current = turns.current.get(id);
      if (current?.turnId !== turnId) return;
      current.thinking += text;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offTool = window.desktop.onChatTool((id, event) => {
      const current = turns.current.get(id);
      if (!current || event.turnId && event.turnId !== current.turnId) return;
      if (event.errorCode === "locked_scope" || event.errorCode === "locked_scope_violation")
        notify(id, event.lockConflict);
      const tools = current.tools.slice();
      const index = tools.findIndex((t) => t.callId === event.callId);
      if (index < 0) tools.push(event);
      else tools[index] = event;
      current.tools = tools;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offProgress = window.desktop.onChatProgress((id, turnId, event) => {
      const current = turns.current.get(id);
      if (current?.turnId !== turnId) return;
      if (event.type === "delta-reset") {
        current.text = current.text.slice(0, event.textLength);
        current.thinking = current.thinking.slice(0, event.thinkingLength);
        current.progress = [...(current.progress ?? []), "正在重新接收本次模型输出"];
        const renderedText = current.text;
        setDeltaByTask((all) => ({ ...all, [id]: renderedText }));
      } else if (event.type === "status") {
        current.progress = [...(current.progress ?? []), event.message];
      } else {
        current.failure = event.failure;
      }
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    return () => {
      offLock();
      offProgress();
      offDelta();
      offThinking();
      offTool();
    };
  }, []);
  const summaryOwner = useRef("");
  const exampleToPlay = useRef<string | null>(null);
  const [playRequest, requestPlay] = useState<{ id: string; revision: number; bars: number }>();
  const [versionPanel, setVersionPanel] = useState<{ id: string; target?: VersionTarget }>();
  const versionPanelOpen = versionPanel?.id === task.id;
  function applyProjectSummary(id: string, state: Summary) {
    const name = projectTitle(state.name) ?? null;
    summaryOwner.current = id;
    setSummary(state);
    setWorkspace(workspace => {
      const thread = workspace.tasks.find(t => t.id === id);
      if (!thread || thread.projectName === name) return workspace;
      return { ...workspace, tasks: workspace.tasks.map(t => t === thread ? { ...t, projectName: name } : t) };
    });
  }
  const [targetRequest, chooseTarget] = useState<{ id: string; text: string }>();
  const [summary, setSummary] = useState<Summary>();
  const [selected, selectTrack] = useState<{
    id: string;
    track: string;
    click: number;
    location?: TimelineLocation;
  }>();
  const locateTimeline = useCallback((location: TimelineLocation) => {
    selectTrack({ id: task.id, track: location.track_id, click: Date.now(), location });
    openStudio();
  }, [task.id]);
  useEffect(() => {
    let live = true,
      received = false;
    setSync(undefined);
    if (exampleToPlay.current !== task.id) exampleToPlay.current = null;
    requestPlay(undefined);
    guide("");
    setModel(false);
    setDock(undefined);
    const recover = (id: string, state: SyncState) => {
      const card = state.vocalCandidate;
      setVocalCards(all => {
        const cards = all[id] ?? {};
        const expired = Object.values(cards).find(previous => previous.state === "pending" && previous.turnId !== card?.turnId);
        const previous = card && cards[card.turnId];
        if (!expired && (!card || previous?.txn_id === card.txn_id &&
            previous.state === card.state && previous.candidate_revision === card.candidate_revision)) return all;
        return { ...all, [id]: { ...cards,
          ...(expired && { [expired.turnId]: { ...expired, state: "expired" as const } }),
          ...(card && { [card.turnId]: card }),
        } };
      });
      if (turns.current.has(id)) return;
      const previous = detachedTurns.current.get(id);
      if (state.activeTurnId) detachedTurns.current.set(id, state.activeTurnId);
      else {
        detachedTurns.current.delete(id);
        if (previous && (state.lastCommittedTurnId !== previous ||
            state.lastTurnOutcome?.status === "aborted" || state.lastTurnOutcome?.failure))
          holdQueue(id);
      }
      setTasks(all => all.map(thread => thread.id === id ? reconcileTurn(thread, state) : thread));
    };
    const off = window.desktop.onSyncState((id, s) => {
      if (id === task.id) {
        received = true;
        setSync(s);
      }
      const running = turns.current.get(id);
      if (running && running.turnId === s.activeTurnId && s.activeActivity) {
        running.corrections = s.activeActivity.corrections;
        if (s.activeActivity.skills?.length) running.skills = s.activeActivity.skills;
      } else if (running && running.turnId === s.lastCommittedTurnId && s.lastTurnOutcome?.activity?.skills?.length) {
        running.skills = s.lastTurnOutcome.activity.skills;
      }
      recover(id, s);
    });
    window.desktop
      .syncState(task.id)
      .then((s) => {
        if (live && !received) {
          setSync(s);
          recover(task.id, s);
        }
      })
      .catch((e) => {
        if (live) guide(String(e));
      });
    return () => {
      live = false;
      off();
    };
  }, [task.id]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = window.desktop.onTracksChanged((id) => {
      if (id !== task.id) return;
      if (workspaceRef.current.tasks.find(t=>t.id===id)?.placeholder) setTasks(all=>all.map(t=>t.id===id?{...t,placeholder:false}:t));
      clearTimeout(timer);
      timer = setTimeout(() => bump((n) => n + 1), 60);
    });
    return () => {
      clearTimeout(timer);
      unsubscribe();
    };
  }, [task.id]);
  useEffect(() => {
    let live = true;
    window.desktop
      .summary(task.id)
      .then((s) => {
        if (live) {
          if (exampleToPlay.current === task.id) {
            exampleToPlay.current = null;
            requestPlay({ id: task.id, revision: s.revision, bars: projectBars(s) });
          }
          applyProjectSummary(task.id, s);
        }
      })
      .catch(() => {
        if (live) setSummary(undefined);
      });
    return () => {
      live = false;
    };
  }, [task.id, generation]);
  const [audioByTask, setAudioByTask] = useState<Record<string, string | null>>(
    {},
  );
  const commandAudio = audioByTask[task.id];
  const commandPlayer = useRef<HTMLAudioElement>(null);
  function openVocalEditor(target: VocalEditTarget) {
    commandPlayer.current?.pause();
    if (commandAudio) setAudioByTask(all => ({ ...all, [task.id]: null }));
    if (exampleToPlay.current === task.id) exampleToPlay.current = null;
    requestPlay(undefined);
    setDock(undefined);
    setVocalEditor({ taskId: task.id, target });
  }
  function openVocalCandidateEditor(target: VocalRetuneTarget, card: VocalRetuneCard) {
    const key = JSON.stringify([task.id, target.track_id, target.region_id]);
    setVocalHighlights(all => ({ ...all, [key]: { turnId: card.turnId, target } }));
    openStudio();
    openVocalEditor({ trackId: target.track_id, regionId: target.region_id });
  }
  const vocalHighlightKey = vocalEditorTarget ? JSON.stringify([task.id, vocalEditorTarget.trackId, vocalEditorTarget.regionId]) : "";
  const vocalHighlight = vocalHighlights[vocalHighlightKey];
  const editorCard = vocalHighlight ? vocalCards[task.id]?.[vocalHighlight.turnId] : undefined;
  const highlightedTarget = editorCard?.state === "pending" || editorCard?.state === "accepted"
    ? vocalHighlight.target : undefined;
  const candidateBinding = highlightedTarget && editorCard?.state === "pending"
    ? { txn_id: editorCard.txn_id, candidate_revision: editorCard.candidate_revision } : undefined;
  const clearVocalHighlight = () => setVocalHighlights(all => {
    if (all[vocalHighlightKey] !== vocalHighlight) return all;
    const next = { ...all };
    delete next[vocalHighlightKey];
    return next;
  });
  // Arranger forwards editor callbacks to VocalEditor. Keep the candidate read
  // binding and source-frame highlights on the same target as those callbacks.
  const vocalEditorCallbacks: VocalEditorCallbacks & {
    candidateKey?: string;
    candidateEdit?: VocalRetuneTarget["vocal_edit"];
    highlightedSourceSha256?: string;
    highlightedNoteRanges?: VocalRetuneTarget["changed_note_ranges"];
    onClearHighlights?: () => void;
  } = {
    candidateKey: candidateBinding?.txn_id,
    candidateEdit: candidateBinding ? highlightedTarget?.vocal_edit : undefined,
    highlightedSourceSha256: highlightedTarget?.source_sha256,
    highlightedNoteRanges: highlightedTarget?.changed_note_ranges,
    onClearHighlights: highlightedTarget && !candidateBinding ? clearVocalHighlight : undefined,
    onAnalyze: (input, context) => window.desktop.vocalAnalyze!(context.taskId, { ...input, ...candidateBinding }),
    onQueryWindow: (input, context) => window.desktop.vocalQuery!(context.taskId, { ...input, ...candidateBinding }),
    onDryPreview: (input, context) => window.desktop.vocalDryPreview!(context.taskId, { ...input, ...candidateBinding }),
    onCancelAnalysis: context => window.desktop.cancelVocalAnalysis?.(context.taskId),
    async onCommitPatch(input, context) {
      if (candidateBinding) throw Error("请在对话中先采纳或放弃修音候选。");
      const result = await window.desktop.edit(context.taskId, context.trackId, "vocal_patch", input, context.revision);
      if (highlightedTarget && result.revision > context.revision) clearVocalHighlight();
      return result;
    },
    onClose: closeVocalEditor,
  };
  function openVersionHistory(target?: VersionTarget) {
    commandPlayer.current?.pause();
    setAudioByTask(all => ({ ...all, [task.id]: null }));
    if (exampleToPlay.current === task.id) exampleToPlay.current = null;
    requestPlay(undefined);
    setVersionPanel({ id: task.id, target });
  }
  useEffect(
    () =>
      window.desktop.onAudio((id, url) => {
        if (id !== versionPanel?.id) setAudioByTask((all) => ({ ...all, [id]: url }));
      }),
    [versionPanel?.id],
  );
  useEffect(() => {
    setSummary(undefined);
    setVersionPanel(undefined);
  }, [task.id]);
  const transcript = useRef<HTMLElement>(null);
  const transcriptContent = useRef<HTMLDivElement>(null);
  const readingPositions = useRef(new Map<string, number>());
  const appliedScrollTop = useRef<number>(undefined);
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  function setTranscriptTop(el: HTMLElement, top: number) {
    el.scrollTop = top;
    appliedScrollTop.current = el.scrollTop;
  }
  function scrollToBottom() {
    readingPositions.current.delete(task.id);
    setAwayFromBottom(false);
    const el = transcript.current;
    if (el) setTranscriptTop(el, el.scrollHeight);
  }
  useLayoutEffect(() => {
    const el = transcript.current;
    const content = transcriptContent.current;
    if (!el || !content) return;
    const top = readingPositions.current.get(task.id);
    setTranscriptTop(el, top ?? el.scrollHeight);
    const away = el.scrollHeight - el.clientHeight - el.scrollTop >= 32;
    if (!away) readingPositions.current.delete(task.id);
    setAwayFromBottom(away);
    const observer = new ResizeObserver(() => {
      if (!readingPositions.current.has(task.id)) setTranscriptTop(el, el.scrollHeight);
      else if (el.scrollHeight - el.clientHeight - el.scrollTop < 32) {
        readingPositions.current.delete(task.id);
        setAwayFromBottom(false);
      }
    });
    observer.observe(el);
    observer.observe(content);
    return () => observer.disconnect();
  }, [task.id]);
  function patch(update: Partial<Task>) {
    setTasks((all) =>
      all.map((t) => (t.id === task.id ? { ...t, ...update } : t)),
    );
  }
  const activeEditorScope = arranging && editorScope?.id === task.id ? editorScope : undefined;
  const editorRange = activeEditorScope?.selection.bar_range;
  const needsEditorTrack = task.chatMode !== "ask" && !activeEditorScope && isSelectedGainTarget(gainTarget(draft)?.[1]);
  const creationMode = task.creationMode ?? "direct";
  const activeSummary = summaryOwner.current === task.id ? summary : undefined;
  const currentRevision = sync?.revision ?? activeSummary?.revision;
  const [styleState, setStyleState] = useState<StyleGuidance & { brief?: string }>();
  const [styleBusy, setStyleBusy] = useState(false);
  const styleVisit = useRef(0);
  const styleDisabled = !!(task.archived || task.chatMode === "ask" || sync?.diskReopenRequired);
  const styleGuide = currentGuidance(styleState, task.id, currentRevision, styleDisabled);
  function cancelStyle(id = task.id) {
    ++styleVisit.current;
    setStyleState(undefined);
    setStyleBusy(false);
    void window.desktop.command(id, { action: "cancel" }).catch(() => {});
  }
  useLayoutEffect(() => () => cancelStyle(task.id), [task.id, styleDisabled]);
  useLayoutEffect(() => {
    if (styleState && currentRevision !== undefined && !styleGuide) cancelStyle();
  }, [styleState, currentRevision, styleDisabled]);

  function guideStyle(request: StyleRequest, message: string, clearDraft = false, submittedDraft?: StyleSkeletonDraft) {
    if (styleDisabled || locked || turns.current.has(task.id) || detachedTurn || task.queue?.length) {
      guide("请在可编辑模式下等当前任务完成，再开始创作引导。");
      return;
    }
    setPopup(false);
    setHistoryPreview(undefined);
    guide("");
    scrollToBottom();
    void runTurn(task, { key: crypto.randomUUID(), style: replyStyle, text: message,
      preferences: { creationMode } }, clearDraft, request, undefined, submittedDraft);
  }
  function useReference(asset: NonNullable<StyleGuidance["asset"]>) {
    setDock(undefined);
    showChat();
    guideStyle({ action: "useReference", asset }, "/imitate 生成并使用所选参考技能");
  }
  function referenceChanged() {
    if (styleGuide?.phase === "reference") {
      setStyleState(previous => previous && { ...previous, asset: undefined });
    } else if (styleGuide || styleBusy) cancelStyle();
  }
  const filledBlueprint = blueprintEntries(task.blueprint);
  const activeBlueprint = task.blueprintEnabled && filledBlueprint.length > 0 && !draft.trimStart().startsWith("/");
  const composerPrompt = activeBlueprint ? compileBlueprintPrompt(task.blueprint ?? {}, draft) : draft;
  function submitComposer(text = draft, selection: EditorSelection | null = activeEditorScope?.selection ?? null) {
    const blueprint = activeBlueprint ? {
      fields: Object.fromEntries(filledBlueprint), text, readOnly: task.chatMode === "ask",
    } : undefined;
    send(text, false, selection, false, creationMode, { blueprint });
  }
  function send(prompt: string, priority = false, selection: EditorSelection | null = activeEditorScope?.selection ?? null,
    originalReadOnly = false, mode: CreationMode = creationMode, composerSubmission?: { blueprint?: BlueprintSubmission }) {
    const readOnly = originalReadOnly || task.chatMode === "ask";
    const blueprint = composerSubmission?.blueprint;
    const text = prompt.trim();
    const message = blueprint ? compileBlueprintPrompt(blueprint.fields, text) : text;
    if (!message || locked || task.archived) return;
    if (!readOnly && Object.values(vocalCards[task.id] ?? {}).some(card => card.state === "pending")) {
      guide("请先采纳或放弃当前修音候选。");
      return;
    }
    const request = !readOnly && styleRequestFor(text, styleGuide);
    if (request) return guideStyle(request, text, !!composerSubmission);
    if ((styleGuide || styleBusy) && /^(?:取消|退出)(?:引导)?$/u.test(text)) {
      cancelStyle();
      if (composerSubmission) patch({ draft: "" });
      return;
    }
    const referenceAction = styleGuide?.phase === "ready" && !readOnly &&
      styleGuide.skillId && requestsReference(text, styleGuide.skillId) ? styleGuide.token : undefined;
    if (referenceAction && (turns.current.has(task.id) || detachedTurn || task.queue?.length)) {
      guide("请等待当前任务结束后再使用参考技能。");
      return;
    }
    if (!readOnly && !selection && isSelectedGainTarget(gainTarget(text)?.[1])) {
      openStudio();
      return;
    }
    if (!pending && !detachedTurn && summaryOwner.current === task.id && !selection?.verify && !readOnly &&
        ambiguousTracks(text, summary?.tracks ?? []).length) {
      setHistoryPreview(undefined);
      patch({ draft: text });
      chooseTarget({ id: task.id, text }); return;
    }
    chooseTarget(undefined);
    if (!message.startsWith("/") && !model) {
      guide("请先配置模型，再发送这条消息。");
      return;
    }
    guide("");
    setPopup(false);
    setMentionPopup(false);
    setHistoryPreview(undefined);
    const item: QueuedMessage = { key: crypto.randomUUID(), text: message, blueprint, style: replyStyle,
      preferences: { creationMode: mode, ptc, model: effectiveModel.current,
        vocalTask: composerSubmission && !readOnly ? task.vocalTask : undefined },
      readOnly, selection: selection ?? undefined };

    if (turns.current.has(task.id) || detachedTurn || task.queue?.length) {
      setTasks(all => all.map(t => t.id === task.id ? { ...t, draft: composerSubmission ? "" : t.draft,
        vocalTask: composerSubmission ? undefined : t.vocalTask,
        ...(blueprint ? { blueprint: {}, blueprintEnabled: false } : {}),
        queue: priority ? [item, ...(t.queue ?? [])] : [...(t.queue ?? []), item],
      } : t));
    } else {
      scrollToBottom();
      if (referenceAction) setStyleState(undefined);
      else if (styleGuide?.phase === "ready") cancelStyle();
      void runTurn(task, item, !!composerSubmission, undefined, referenceAction);
    }
  }
  useEffect(() => {
    for (const thread of tasks) {
      const next = thread.queue?.find(item => !item.confirmSend && !item.steering);
      if (
        !next || next.key === thread.queueEdit?.key || thread.archived ||
        Object.values(vocalCards[thread.id] ?? {}).some(card => card.state === "pending") ||
        turns.current.has(thread.id) || detachedTurns.current.has(thread.id)
      )
        continue;
      void runTurn(thread, next, false);
    }
  }, [tasks, pendingByTask, vocalCards]);

  function controllableTurnId(id: string) {
    const turn = turns.current.get(id);
    return turn ? (turn.cancellable ? turn.turnId : undefined) : detachedTurns.current.get(id);
  }
  function pause(id: string) {
    const turnId = controllableTurnId(id);
    if (!turnId) return;
    holdQueue(id);
    void window.desktop.cancelChat(id, turnId).catch((error) => guide(String(error)));
  }
  function steerable(item: QueuedMessage) {
    const running = turns.current.get(task.id);
    const turnId = controllableTurnId(task.id);
    if (!turnId || task.chatMode === "ask" || item.confirmSend || item.blueprint || item.readOnly || item.text.startsWith("/")) return;
    const savedIndex = running?.index ?? Object.keys(task.turnIds ?? {}).map(Number)
      .find(index => task.turnIds?.[index] === turnId);
    if (savedIndex === undefined || (running?.readOnly ?? task.readOnlyTurns?.[savedIndex])) return;
    const mode = running?.creationMode ?? task.creationModes?.[savedIndex] ?? "direct";
    if (mode === (item.preferences?.creationMode ?? "direct")) return turnId;
  }
  function activateQueued(item: QueuedMessage) {
    const id = task.id;
    const turnId = steerable(item);
    if (!turnId) {
      updateQueue(id, items => [{ ...item, confirmSend: false }, ...items.filter(q => q.key !== item.key)]);
      return;
    }
    updateQueue(id, items => items.map(q => q.key === item.key ? { ...q, confirmSend: true, steering: true } : q));
    const selection = item.selection ? "\n发送本次纠正时的选区：" + JSON.stringify(item.selection) : "";
    void window.desktop.steerChat(id, turnId, item.text + selection, item.preferences?.creationMode)
      .then(() => removeQueued(id, item.key))
      .catch(error => {
        updateQueue(id, items => items.map(q => q.key === item.key ? { ...q, steering: false, confirmSend: true } : q));
        if (activeId.current === id) guide(String(error));
      });
  }
  function originalSelection(index: number) {
    const saved = task.selections?.[index];
    return saved ? { ...saved, verify: true } : null;
  }
  async function retrySave(index: number) {
    try {
      const outcome = await window.desktop.retryChatSave(task.id, task.turnIds![index]);
      setTasks(all => all.map(t => {
        if (t.id !== task.id) return t;
        const failures = { ...t.failures };
        if (outcome.failure) failures[index] = outcome.failure;
        else delete failures[index];
        const next = { ...t, failures, replies: { ...t.replies, [index]: outcome.text },
          activity: outcome.activity ? { ...t.activity, [index]: restoreActivity(outcome.activity, t.activity?.[index]) } : t.activity,
          paused: outcome.status === "aborted" ? { ...t.paused, [index]: true as const } : t.paused };
        return settleBlueprint(next, task.turnIds![index], outcome.status === "aborted" || !!outcome.failure);
      }));
    } catch (error) { guide(String(error)); }
  }
  function continueTurn(index: number) {
    const request = task.messages[index];
    const excerpt =
      index < contextStart ? task.replies?.[index]?.slice(-1200) : undefined;
    send(
      "请基于当前工程状态继续上一项工作。先核对已完成的改动，再处理剩余部分。" +
        (request ? "\n原请求：" + request.slice(0, 600) : "") +
        (excerpt ? "\n此前回复节选：" + excerpt : ""),
      true, originalSelection(index), task.readOnlyTurns?.[index], task.creationModes?.[index] ?? "direct",
    );
  }
  function removeQueued(id: string, key: string, recover = false) {
    setTasks(all => all.map(t => {
      if (t.id !== id) return t;
      const submission = t.queue?.find(item => item.key === key)?.blueprint;
      const next = { ...t, queue: t.queue?.filter(item => item.key !== key) };
      return recover && submission ? restoreBlueprint(next, submission) : next;
    }));
  }
  function editQueued(item: QueuedMessage) {
    if (task.queueEdit || item.steering || locked) return;
    setPopup(false);
    patch({ queueEdit: { key: item.key, text: item.blueprint?.text ?? item.text } });
    requestAnimationFrame(() => {
      if (activeId.current !== task.id) return;
      const input = queuedInput.current;
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    });
  }
  function finishQueueEdit(save: boolean) {
    const edit = task.queueEdit;
    const bound = task.queue?.find(item => item.key === edit?.key)?.blueprint;
    if (!edit || (save && (locked || (!edit.text.trim() && !bound)))) return;
    setTasks(all => all.map(thread => {
      if (thread.id !== task.id || thread.queueEdit?.key !== edit.key) return thread;
      const text = edit.text.trim();
      const bypass = save && bound && text.startsWith("/");
      const blueprint = bound && !bypass ? { ...bound, text } : undefined;
      const next = {
        ...thread,
        queueEdit: undefined,
        queue: save ? thread.queue?.map(item => item.key === edit.key
          ? { ...item, blueprint, text: blueprint ? compileBlueprintPrompt(blueprint.fields, text) : text }
          : item) : thread.queue,
      };
      return bypass && bound ? restoreBlueprint(next, { ...bound, text: "" }) : next;
    }));
    focusComposer();
  }
  async function runTurn(
    thread: Task,
    item: QueuedMessage,
    clearDraft: boolean,
    request?: StyleRequest,
    referenceAction?: string,
    submittedDraft?: StyleSkeletonDraft,
  ) {
    const { id } = thread;
    const visit = styleVisit.current;
    if (request) {
      setStyleBusy(true);
      setStyleState(undefined);
    }
    const { text: message, style } = item;
    const index = thread.messages.length;
    const startedAt = Date.now();
    const running = {
      index,
      creationMode: item.preferences?.creationMode ?? "direct",
      readOnly: item.readOnly === true || thread.chatMode === "ask",
      startedAt,
      turnId: item.key,
      failure: undefined as ChatFailure | undefined,
      corrections: [] as string[],
      skills: undefined as TurnSkillRef[] | undefined,
      stage: request ? "正在核对创作引导" : message.startsWith("/") ? (message === "/compact" ? "正在压缩上下文" : "正在执行音乐命令") : undefined,
      progress: message === "/compact" ? ["正在压缩上下文"] : [] as string[],
      text: "",
      cancellable: !request && !message.startsWith("/"),
      durationMs: 0,
      thinking: "",
      tools: [] as ChatToolEvent[],
    };
    turns.current.set(id, running);
    setPendingByTask((all) => ({ ...all, [id]: startedAt }));
    setActivityByTask((all) => ({ ...all, [id]: running }));
    const append = (all: Task[]) => all.map((t) => t.id === id ? {
      ...t,
      placeholder: false,
      modelPick:t.modelPick ?? item.preferences?.model,
      messages: [...t.messages, message],
      queue: t.queue?.filter(q => q.key !== item.key),
      selections: item.selection ? { ...t.selections, [index]: item.selection } : t.selections,
      sentAt: { ...t.sentAt, [index]: startedAt },
      creationModes: { ...t.creationModes, [index]: running.creationMode },
      readOnlyTurns: running.readOnly ? { ...t.readOnlyTurns, [index]: true as const } : t.readOnlyTurns,
      turnIds: running.cancellable ? { ...t.turnIds, [index]: running.turnId } : t.turnIds,
      draft: clearDraft ? "" : t.draft,
      vocalTask: clearDraft ? undefined : t.vocalTask,
      ...(item.blueprint ? {
        inFlightBlueprint: { key: item.key, submission: { ...item.blueprint, readOnly: running.readOnly } },
        ...(clearDraft ? { blueprint: {}, blueprintEnabled: false } : {}),
      } : {}),
    } : t);
    if (running.cancellable) {
      // Save the renderer's turn ID before the backend can commit it.
      const state = { ...workspaceRef.current, tasks: append(workspaceRef.current.tasks) };
      workspaceRef.current = state;
      try { localStorage.setItem(workspaceKey, JSON.stringify(state)); } catch {}
    }
    setTasks(append);
    try {
      if (request || message.startsWith("/")) {
        const result = !request && message === "/compact" ? await window.desktop.compactChat(id,item.preferences?.model)
          : await window.desktop.command(id, request ?? message, running.readOnly);
        if (typeof result === "string") save(result);
        else {
          save(result.message);
          if (activeId.current === id && visit === styleVisit.current && result.taskId === id) {
            const brief = explicitStyleIntent(message) === "imitate" ? message
              : styleGuide?.kind === "imitate" && result.kind === "imitate" ? styleState?.brief : undefined;
            const skeletonDraft = styleSkeletonForReply(result, submittedDraft);
            setStyleState(result.phase === "done" ? undefined : { ...result, brief, skeletonDraft });
            if (result.skillId) void window.desktop.skills.list(id).then(list => {
              if (activeId.current === id && visit === styleVisit.current) setSkills(list);
            }).catch(() => {});
          }
        }
      } else {
        const reply = await window.desktop.chat(id, message, style, running.turnId, item.selection, running.readOnly,
          { ...item.preferences, referenceAction });
        if (typeof reply !== "string") {
          const settledAfter = await window.desktop.syncState(id).catch(() => undefined);
          const settledActivity =
            settledAfter?.lastCommittedTurnId === running.turnId
              ? settledAfter.lastTurnOutcome?.activity
              : undefined;
          if ("failure" in reply) {
            holdQueue(id);
            save(reply.text ?? running.text, false, reply.failure, settledActivity);
            return;
          }
          save(running.text, true, undefined, settledActivity);
          if (reply.historyError && activeId.current === id)
            guide(reply.historyError);
          return;
        }

        const after = await window.desktop.syncState(id).catch(() => undefined);
        const settledOutcome =
          after?.lastCommittedTurnId === running.turnId
            ? after.lastTurnOutcome
            : undefined;
        const settledActivity = settledOutcome?.activity;
        save(reply, false, undefined, settledActivity);
        const turnKey = `${id}:${running.turnId}`;
        const elapsedMs = settledActivity?.durationMs ?? Date.now() - startedAt;
        const isLongTask = elapsedMs >= 3000 || running.tools.length > 0 || !!settledActivity?.tools.length;
        const persistedCleanly = after?.pendingSaveTurnId !== running.turnId && !settledOutcome?.failure && settledOutcome?.status !== "aborted";
        if (isLongTask && persistedCleanly && !notifiedTurns.current.has(turnKey)) {
          notifiedTurns.current.add(turnKey);
          if (notifyPrefsRef.current.sound) playCompletionChime();
          if (notifyPrefsRef.current.desktop && (document.hidden || !document.hasFocus())) {
            const pr = settledActivity?.projectResult;
            const summaryBody = pr
              ? `${projectTitle(pr.title) ?? "编曲结果"}已就绪`
              : `${threadLabel(workspaceRef.current.tasks.find(t => t.id === id) ?? thread)} 已完成回复`;
            void window.desktop.notifyTaskDone?.({
              taskId: id,
              title: "Master Music 创作完成",
              body: summaryBody,
            }).catch(() => {});
          }
        }
      }
    } catch (e) {
      holdQueue(id);
      if (running.cancellable) {
        save(running.text, false, running.failure ?? {
          code: "chat_failed", message: e instanceof Error ? e.message : String(e), retryable: true,
        });
      } else save(String(e));
    } finally {
      if (request && visit === styleVisit.current) setStyleBusy(false);
      if (referenceAction && visit === styleVisit.current) cancelStyle(id);
      turns.current.delete(id);
      setPendingByTask(({ [id]: _, ...all }) => all);
      setActivityByTask(({ [id]: _, ...all }) => all);
      setDeltaByTask(({ [id]: _, ...all }) => all);
      if (activeId.current === id) bump((n) => n + 1);
      else setUnreadDoneByTask((all) => ({ ...all, [id]: true }));
    }
    function save(reply: string, paused = false, failure?: ChatFailure, settled?: TurnActivity) {
      const { thinking, tools } = running;
      const resolvedSkills = settled?.skills ?? running.skills;
      const activity: Activity = {
        corrections: settled?.corrections ?? running.corrections,
        ...(resolvedSkills?.length ? { skills: resolvedSkills } : {}),
        ...(settled?.delivery ? { delivery: settled.delivery } : {}),
        ...(settled?.projectResult ? { projectResult: settled.projectResult } : {}),
        thinking,
        progress: running.progress,
        tools,
        durationMs: settled?.durationMs ?? Date.now() - startedAt,
      };
      setTasks((all) =>
        all.map((t) =>
          t.id === id
            ? settleBlueprint({
                ...t,
                ...(settled?.projectResult ? { projectName: projectTitle(settled.projectResult.title) ?? null } : {}),
                activity: { ...t.activity, [index]: activity },
                replies: { ...t.replies, [index]: reply },
                paused: paused ? { ...t.paused, [index]: true } : t.paused,
                failures: failure ? { ...t.failures, [index]: failure } : t.failures,
              }, item.key, paused || !!failure)
            : t,
        ),
      );
    }
  }
  const [popup, setPopup] = useState(false),
    [commandIndex, setIndex] = useState(0),
    activeOption = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    setHistoryPreview(undefined);
    setPopup(false);
    setBlueprintTask(undefined);
  }, [task.id]);
  function previewHistory(next: typeof recalled, text: string, caret: number) {
    setHistoryPreview(next);
    setPopup(false);
    requestAnimationFrame(() => {
      const input = composer.current;
      if (activeId.current === task.id && input?.value === text)
        input.setSelectionRange(caret, caret);
    });
  }
  const commands = [
    ["/read", "分析参考音频"],
    ["/learn-audio", "提取风格与曲式"],
    ["/imitate", "参考音频进行编曲"],
    ["/transcribe", "将音频转录为 MIDI"],
    ["/restyle", "按新风格重编曲"],
    ["/fuse", "融合多种风格"],
    ["/tracks", "查看音轨与音色"],
    ["/play", "试听工程或指定小节"],
    ["/stop", "停止试听"],
    ["/pack", "查看和切换音色包"],
    ["/export", "导出 WAV、MIDI 或分轨"],
    ["/compact", "压缩对话上下文"],
    ["/help", "列出可用命令"],
  ].filter(([command]) => command.startsWith(draft));
  const activeCommand = commands[commandIndex]?.[0] ?? commands[0]?.[0];
  const menu = popup && composerPrompt.startsWith("/") && commands.length > 0;
  useEffect(() => {
    if (menu) activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [menu, activeCommand]);

  const [composerCaret, setComposerCaret] = useState(0);
  const [mentionPopup, setMentionPopup] = useState(true);
  const [mentionIndex, setMentionIndex] = useState(0);
  const activeMentionOption = useRef<HTMLButtonElement>(null);
  const mentionMatch = (() => {
    if (menu || !mentionPopup || recalled) return null;
    const caret = Math.max(0, Math.min(composerCaret, draft.length));
    const before = draft.slice(0, caret);
    const match = /(?:^|[\s,，。；;、([{（【])\$([a-z0-9-]*)$/iu.exec(before);
    if (!match) return null;
    return { start: caret - match[1].length - 1, end: caret, query: match[1].toLowerCase() };
  })();
  const mentionSkills = mentionMatch
    ? skills.filter(
        (s) =>
          s.mode !== "off" &&
          (!mentionMatch.query ||
            s.id.includes(mentionMatch.query) ||
            s.name.toLowerCase().includes(mentionMatch.query) ||
            s.description.toLowerCase().includes(mentionMatch.query)),
      )
    : [];
  const activeMention = mentionSkills[mentionIndex] ?? mentionSkills[0];
  const mentionMenu = !!mentionMatch && mentionSkills.length > 0;
  useEffect(() => {
    if (mentionMenu) activeMentionOption.current?.scrollIntoView({ block: "nearest" });
  }, [mentionMenu, activeMention?.id]);
  function chooseMentionSkill(skill: SkillSummary) {
    if (!mentionMatch) return;
    const inserted = `$${skill.id} `;
    const nextDraft = draft.slice(0, mentionMatch.start) + inserted + draft.slice(mentionMatch.end);
    const nextCaret = mentionMatch.start + inserted.length;
    patch({ draft: nextDraft });
    setComposerCaret(nextCaret);
    setMentionPopup(false);
    setMentionIndex(0);
    requestAnimationFrame(() => {
      const input = composer.current;
      if (activeId.current === task.id && input?.value === nextDraft) {
        input.focus();
        input.setSelectionRange(nextCaret, nextCaret);
      }
    });
  }
  useEffect(() => {
    const keyboard = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229 || event.defaultPrevented)
        return;
      if(event.altKey && !document.querySelector("dialog[open]") && ["ArrowLeft","ArrowRight"].includes(event.key)){event.preventDefault();navigate(event.key==="ArrowLeft"?-1:1);return}
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !document.querySelector("dialog[open]")) {
        if(event.key.toLowerCase()==="b" && !event.shiftKey){event.preventDefault();if(!event.repeat)setNav(!nav);return}
        if (event.shiftKey && event.key.toLowerCase() === "e" && !document.querySelector(":popover-open, .sound-browser")) {
          event.preventDefault();
          if (!event.repeat) toggleStudio();
          return;
        }
        if(event.ctrlKey && event.shiftKey && event.key.toLowerCase()==="m"){event.preventDefault();document.querySelector<HTMLElement>(".model-trigger")?.click();return}
        if((event.key.toLowerCase()==="n" && !event.shiftKey) || event.shiftKey && event.key.toLowerCase()==="o"){event.preventDefault();void newChat(task.projectId);return}
        if(event.key===","){event.preventDefault();modelSettings.current?.open("general");return}
      }
      if ((event.ctrlKey || event.metaKey) && event.key === "/") {
        if (document.querySelector("dialog[open], .sound-browser")) return;
        event.preventDefault();
        modelSettings.current?.open("appearance");
        return;
      }
      if (
        event.key !== "Escape" ||
        document.querySelector("dialog[open], .sound-browser, [data-daw-menu], select:open, :popover-open")
      )
        return;
      const openMenus =
        document.querySelectorAll<HTMLDetailsElement>(".thread-menu[open]");
      if (openMenus.length) {
        openMenus.forEach((menu) => {
          if (menu.contains(document.activeElement)) menu.querySelector("summary")?.focus();
          menu.open = false;
        });
        event.preventDefault();
        return;
      }
      if (compact && nav) {
        setNav(false);
        event.preventDefault();
        return;
      }
      const target =
        event.target instanceof Element ? event.target : document.activeElement;
      if (target !== document.body && !target?.closest(".work")) return;
      const running = turns.current.get(task.id);
      if (!running?.cancellable && !detachedTurns.current.get(task.id)) return;
      // DAW and composer listeners can consume Escape on the same dispatch.
      setTimeout(() => {
        if (
          !event.defaultPrevented &&
          activeId.current === task.id &&
          turns.current.get(task.id) === running
        )
          pause(task.id);
      }, 0);
    };
    window.addEventListener("keydown", keyboard);
    return () => window.removeEventListener("keydown", keyboard);
  }, [task.id, arranging, workspaceView, compact, nav]);
  const contextStart = task.resets?.at(-1) ?? 0;
  function resetContext() {
    void window.desktop
      .resetChat(task.id)
      .then(() => {
        patch({
          resets: [...new Set([...(task.resets ?? []), task.messages.length])],
        });
      })
      .catch((error) => guide(String(error)));
  }
  function chooseCommand(c: string) {
    setHistoryPreview(undefined);
    patch({ draft: c + " " });
    setPopup(false);
    composer.current?.focus();
  }
  function add() {
    setSoundBrowserCollapsed(false);
    setDock({ kind: "sounds" });
    openStudio();
  }
  function addThread(projectId: string, created = emptyTask(projectId)) {
    setWorkspace((w) => ({
      projects: w.projects.map((p) =>
        p.id === projectId ? { ...p, collapsed: false } : p,
      ),
      tasks: [...w.tasks, created],
      active: created.id,
    }));
  }
  function focusComposer() {requestAnimationFrame(()=>composer.current?.focus())}
  function selectConversation(id: string) {
    setActive(id);
    if (compact) {
      setNav(false, false);
      showChat();
      if (tasks.find(t => t.id === id)?.archived) navToggle.current?.focus();
    }
  }
  function focusSidebarEntry(selector: string) {
    requestAnimationFrame(() => {
      const target = sidebar.current?.querySelector<HTMLElement>(selector);
      if (target?.getClientRects().length) target.focus();
      else navToggle.current?.focus();
    });
  }
  async function newChat(projectId:string) {
    if (creating.current) return;
    creating.current=true;
    try {
      const existing = workspaceRef.current.tasks.find(t =>
        t.projectId === projectId && t.placeholder && !t.messages.length && !t.archived &&
        canRestoreBlueprint(t) && !t.blueprintRecovery?.length);
      if(existing) {
        setWorkspace(w=>({...w,active:existing.id,projects:w.projects.map(p=>p.id===projectId?{...p,collapsed:false}:p)}));
      } else {
        const draft=emptyTask(projectId);draft.placeholder=true;
        if(projectId.startsWith("folder-")) draft.id=await window.desktop.newFolderChat(task.id,projectId);
        addThread(projectId,draft);
      }
      if (compact) { setNav(false, false); showChat(); }
      setSearchOpen(false);focusComposer();
    }catch(e){guide(String(e))}finally{creating.current=false}
  }
  async function openProject(example = false) {
    if (managing) return;
    setManaging(true);
    try {
      const imported = example ? await window.desktop.openExample(task.id) : await window.desktop.importProject(task.id);
      if (example && imported) {
        exampleToPlay.current = imported.id;
        openStudio();
      }
      if (imported) {
        addThread(task.projectId, { ...emptyTask(task.projectId), ...imported });
        if (compact) setNav(false);
      }
    } catch (e) {
      window.alert(String(e));
    } finally {
      setManaging(false);
    }
  }
  async function createProject(fromFolder=false) {
    if(creating.current)return;
    creating.current=true;
    try {
      const project=fromFolder ? await window.desktop.pickProjectFolder(task.id) : {id:crypto.randomUUID(),title:projectName.trim()};
      if(!project?.title)return;
      const prior=workspaceRef.current.tasks.find(t=>t.projectId===project.id && !t.archived);
      const created=emptyTask(project.id);created.placeholder=true;
      if(!prior && fromFolder)created.id=await window.desktop.newFolderChat(task.id,project.id);
      setWorkspace(w=>({
        projects:w.projects.some(p=>p.id===project.id)?w.projects.map(p=>p.id===project.id?{...p,collapsed:false}:p):[...w.projects,project],
        tasks:prior?w.tasks:[...w.tasks,created],active:prior?.id??created.id
      }));
      projectDialog.current?.close();setSearchOpen(false);
      if (compact) { setNav(false, false); showChat(); }
      focusComposer();
    } catch(e){window.alert(String(e))}finally{creating.current=false}
  }
  function renameField(
    id: string,
    name: string,
    rename: (value: string) => void,
  ) {
    const finish = () => {
      setRenaming("");
      const escaped = CSS.escape(id);
      focusSidebarEntry(`[data-thread-id="${escaped}"] .task-link, [data-project-id="${escaped}"] .project-heading > button`);
    };
    return (
      <form
        className="sidebar-rename"
        onSubmit={(e) => {
          e.preventDefault();
          const value = String(
            new FormData(e.currentTarget).get("name"),
          ).trim();
          if (value) rename(value);
          finish();
        }}
      >
        <input
          name="name"
          aria-label="新名称"
          defaultValue={name}
          autoFocus
          maxLength={100}
          onFocus={(e) => e.currentTarget.select()}
          onKeyDown={(e) => {
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              finish();
            }
          }}
        />
        <button>保存名称</button>
      </form>
    );
  }
  function changeThread(
    thread: Task,
    action: "archive" | "restore" | "delete",
  ) {
    setWorkspace((w) => {
      const tasks =
        action === "delete"
          ? w.tasks.filter((t) => t.id !== thread.id)
          : w.tasks.map((t) =>
              t.id === thread.id ? { ...t, placeholder:false, archived: action === "archive" } : t,
            );
      if (action === "restore")
        return {
          ...w,
          tasks,
          projects: w.projects.map((p) =>
            p.id === thread.projectId ? { ...p, collapsed: false } : p,
          ),
        };
      if (task.id !== thread.id) return { ...w, tasks };
      const next =
        tasks.find((t) => !t.archived && t.projectId === thread.projectId) ??
        tasks.find((t) => !t.archived);
      if (next)
        return {
          ...w,
          tasks,
          active: next.id,
          projects: w.projects.map((p) =>
            p.id === next.projectId ? { ...p, collapsed: false } : p,
          ),
        };
      const created = emptyTask(thread.projectId.startsWith("folder-") ? defaultProject.id : thread.projectId);
      return {
        ...w,
        tasks: [...tasks, created],
        active: created.id,
        projects: w.projects.map((p) =>
          p.id === created.projectId ? { ...p, collapsed: false } : p,
        ),
      };
    });
    focusSidebarEntry(action === "restore" ? `[data-thread-id="${CSS.escape(thread.id)}"] .task-link` :
      '[data-thread-id] [aria-current="page"]');
  }
  function threadRow(thread: Task) {
    const title = threadLabel(thread, thread.id === task.id ? activeSummary : undefined);
    const siblings = thread.archived ? [] : tasks.filter((t) =>
      !t.archived &&
      !!t.pinned === !!thread.pinned &&
      (thread.pinned || t.projectId === thread.projectId) &&
      (!t.placeholder || t.id === task.id || !canRestoreBlueprint(t)),
    );
    const siblingIndex = siblings.findIndex((t) => t.id === thread.id);
    const dropPos = sidebarDrop?.kind === "thread" && sidebarDrop.id === thread.id ? sidebarDrop.position : undefined;
    const isDragging = sidebarDrag?.kind === "thread" && sidebarDrag.id === thread.id;
    return (
      <div
        className="thread-row"
        key={thread.id}
        data-thread-id={thread.id}
        data-dragging={isDragging || undefined}
        data-drop-position={dropPos}
        draggable={!locked && !thread.archived && renaming !== thread.id}
        onDragStart={(e) => {
          if (locked || thread.archived || renaming === thread.id) return;
          e.stopPropagation();
          setSidebarDrag({ kind: "thread", id: thread.id });
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", "thread:" + thread.id);
        }}
        onDragOver={(e) => {
          if (thread.archived || sidebarDrag?.kind !== "thread" || sidebarDrag.id === thread.id) return;
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = "move";
          const rect = e.currentTarget.getBoundingClientRect();
          const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
          setSidebarDrop({ kind: "thread", id: thread.id, position });
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null) &&
              sidebarDrop?.kind === "thread" && sidebarDrop.id === thread.id) {
            setSidebarDrop(undefined);
          }
        }}
        onDrop={(e) => {
          if (thread.archived || sidebarDrag?.kind !== "thread" || sidebarDrag.id === thread.id) return;
          e.preventDefault();
          e.stopPropagation();
          const rect = e.currentTarget.getBoundingClientRect();
          const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
          moveThread(sidebarDrag.id, thread.id, position);
          clearSidebarDrag();
        }}
        onDragEnd={clearSidebarDrag}
      >
        {renaming === thread.id ? (
          renameField(thread.id, title, (title) =>
            setTasks((all) =>
              all.map((t) => (t.id === thread.id ? { ...t, title, customTitle: true, placeholder:false } : t)),
            ),
          )
        ) : (
          <button
            className="task-link"
            aria-current={task.id === thread.id ? "page" : undefined}
            disabled={locked}
            title={thread.archived ? title : `${title}（拖动可排序，双击改名）`}
            onClick={() => selectConversation(thread.id)}
            onDoubleClick={(e) => {
              if (locked || thread.archived) return;
              e.preventDefault();
              setRenaming(thread.id);
            }}
          >
            {title}
            {task.id !== thread.id &&
              (pendingByTask[thread.id] ? (
                <i className="working-pulse" aria-label="生成中" />
              ) : (
                unreadDoneByTask[thread.id] && (
                  <i className="unread-dot" aria-label="有新回复" />
                )
              ))}
          </button>
        )}
        {thread.id !== task.id && controllableTurnId(thread.id) &&
          <button type="button" className="refine-stop chat-stop" aria-label={"停止后台对话 " + title}
            onClick={() => pause(thread.id)}>停止对话</button>}
        {listen.stop(thread.id)}
        <details className="thread-menu">
          <summary aria-label={title + " 对话操作"}><Icon name="more" size={16}/></summary>
          <div
            onClick={(e) => {
              const menu = e.currentTarget.closest("details")!;
              menu.open = false;
              menu.querySelector("summary")?.focus();
            }}
          >
            {thread.archived ? (
              <button
                disabled={locked}
                onClick={() => changeThread(thread, "restore")}
              >
                恢复
              </button>
            ) : (
              <>
                <button
                  disabled={locked}
                  onClick={() => {
                    setTasks((all) =>
                      all.map((t) =>
                        t.id === thread.id ? { ...t, placeholder:false, pinned: !t.pinned } : t,
                      ),
                    );
                    focusSidebarEntry(`[data-thread-id="${CSS.escape(thread.id)}"] .task-link`);
                  }}
                >
                  {thread.pinned ? "取消置顶" : "置顶"}
                </button>
                {siblings.length > 1 && (
                  <>
                    <button
                      disabled={locked || siblingIndex <= 0}
                      onClick={() => shiftThread(thread.id, -1)}
                    >
                      上移对话
                    </button>
                    <button
                      disabled={locked || siblingIndex < 0 || siblingIndex >= siblings.length - 1}
                      onClick={() => shiftThread(thread.id, 1)}
                    >
                      下移对话
                    </button>
                  </>
                )}
                <button
                  disabled={
                    locked ||
                    !!pendingByTask[thread.id] ||
                    !!thread.queue?.length
                  }
                  onClick={async () => {
                    setManaging(true);
                    try {
                      const fork = await window.desktop.forkProject(thread.id);
                      addThread(thread.projectId, {
                        ...fork,
                        messages: thread.messages,
                        replies: thread.replies,
                        turnIds: thread.turnIds,
                        sentAt: thread.sentAt,
                        projectId: thread.projectId,
                        title: title + " · 分支",
                        customTitle: true,
                        draft: "",
                        pinned: false,
                      });
                    } catch (error) {
                      window.alert(String(error));
                    } finally {
                      setManaging(false);
                    }
                  }}
                >
                  派生分支
                </button>
                <button
                  disabled={locked}
                  onClick={() => setRenaming(thread.id)}
                >
                  重命名对话
                </button>
                <button
                  disabled={locked}
                  onClick={() => changeThread(thread, "archive")}
                >
                  归档
                </button>
              </>
            )}
            <button
              disabled={
                locked ||
                !!pendingByTask[thread.id] ||
                !!thread.queue?.length
              }
              onClick={async () => {
                if (
                  !window.confirm(`永久删除「${title}」及其本地工程？`)
                )
                  return;
                setManaging(true);
                try {
                  await window.desktop.deleteProject({ projectId: thread.id, confirmDeleteProject: true });
                  removeAuditionNotes(thread.id);
                  changeThread(thread, "delete");
                } catch (e) {
                  window.alert(String(e));
                } finally {
                  setManaging(false);
                }
              }}
            >
              {thread.archived ? "永久删除" : "删除对话"}
            </button>
          </div>
        </details>
      </div>
    );
  }
  const activeTitle = threadLabel(task, activeSummary);
  const songTitle = projectTitle(activeSummary?.name);
  const threadStatus = task.archived
    ? (task.customTitle ? `${activeTitle} · 已归档` : "已归档")
    : task.customTitle && activeTitle !== (songTitle ?? "") ? activeTitle : undefined;
  const conflict = Object.hasOwn(conflicts, task.id) ? lockGuidance(conflicts[task.id] ?? undefined, activeSummary) : undefined;
  const dismissConflict = () => setConflicts(previous => {
    const { [task.id]: _, ...rest } = previous;
    return rest;
  });
  const blocked = !!(task.archived || pending || detachedTurn || sync?.diskReopenRequired);
  const listen = useListen(task.id, task.modelPick, activeSummary, blocked);
  // Sync events precede the debounced summary refresh after manual edits.
  const mixHead = activeSummary && (sync?.revision ?? 0) <= activeSummary.revision ? activeSummary : undefined;
  const rollbackLock = useRef(false);
  const [rollingBackMix, setRollingBackMix] = useState(false);
  const [rollbackError, setRollbackError] = useState<{ taskId: string; group: string; message: string }>();
  const mix = useMixOptimization(task.id, task.modelPick, mixHead, blocked || rollingBackMix, sync?.pendingMix);
  const committedMix = mix.result?.state === "COMMITTED" ? mix.result : undefined;
  const mixGroup = committedMix?.group_id;
  const history = mixHead?.edit_history;
  const canRollbackMix = !!mixGroup && mixHead?.revision === committedMix?.revision && history?.undo_group_id === mixGroup;
  const mixRolledBack = !!mixGroup && (history?.redo_group_ids?.includes(mixGroup) || history?.redo_group_id === mixGroup);
  const rollbackBlocked = mix.busy || mix.pending || !!sync?.activeTurnId || !!sync?.pendingSaveTurnId;
  async function rollbackMix() {
    if (!canRollbackMix || rollbackBlocked || rollbackLock.current || !mixGroup || !mixHead) return;
    rollbackLock.current = true;
    setRollingBackMix(true);
    setRollbackError(undefined);
    const id = task.id;
    try {
      await window.desktop.edit(id, "", "undo", [], mixHead.revision, mixGroup);
      if (activeId.current === id) bump(n => n + 1);
    } catch (error) {
      setRollbackError({ taskId: id, group: mixGroup, message: versionError(error, "撤销混音失败，请核对版本历史。") });
    } finally {
      rollbackLock.current = false;
      setRollingBackMix(false);
    }
  }
  const optimization = { ...mix, card: (player?: ReactNode) => <>
    {mix.card(player)}
    {canRollbackMix && <button type="button" data-testid="mix-rollback" disabled={rollbackBlocked || rollingBackMix}
      onClick={() => void rollbackMix()}>撤销本次混音</button>}
    {mixRolledBack && <p role="status" data-testid="mix-rollback-status">已撤销本次混音，可在编曲台重做。</p>}
    {rollbackError && rollbackError.taskId === task.id && rollbackError.group === mixGroup && !mixRolledBack &&
      <p role="alert">{rollbackError.message}</p>}
  </> };
  const modelControls = <ModelSettings key={task.id} settingsRef={modelSettings} id={task.id} archived={!!task.archived}
    pick={task.modelPick} choose={modelPick=>patch({modelPick})} effective={p=>{effectiveModel.current=p}}
    onChanged={ready=>{setModel(ready);if(ready)guide("")}}
    prefs={{...listen.preferences,ptc,setPtc,notifySound,setNotifySound,notifyDesktop,setNotifyDesktop,skills,onSkillsChange:setSkills,style:replyStyle,setStyle:setReplyStyle}}/>;
  const songControls = <SongBar key={`song-${task.id}`} id={task.id} summary={activeSummary} title={songTitle}
    threadStatus={workspaceView === "studio" ? undefined : threadStatus}
    disabled={blocked || locked || !!sync?.pendingSaveTurnId}
    frozen={!!sync?.invariants?.lockedScopes.some(lock => lock.target === "all")}
    refresh={() => bump(n => n + 1)} openHistory={() => openVersionHistory()}/>;
  const returnToChat = compact && workspaceView === "studio";
  const canStop = !!(detachedTurn || (pending && turns.current.get(task.id)?.cancellable));
  const willQueue = !!(pending || detachedTurn || task.queue?.length);
  return (
    <main className="desktop-shell" data-workspace-view={workspaceView} data-compact={compact}
      style={{ paddingRight: frameInset }}>
      {listen.dialog}
      {optimization.dialog}
      {versionPanelOpen && <VersionHistory key={task.id} id={task.id} target={versionPanel.target}
        summary={activeSummary} revision={currentRevision} generation={generation}
        mixPending={optimization.pending}
        restoreBlocked={sync?.diskReopenRequired ? "请重新打开工程后再恢复版本。" :
          pending || detachedTurn || sync?.activeTurnId || sync?.pendingSaveTurnId ? "请先结束对话并保存当前工程。" : undefined}
        close={() => setVersionPanel(undefined)}
        openMixer={() => {
          setVersionPanel(undefined);
          openStudio();
          toggleMixer(true);
        }}
        refreshProject={() => bump(n => n + 1)}
        onRestored={({ project }) => {
          applyProjectSummary(task.id, project);
          bump(n => n + 1);
        }}/>}
      {conflict && <div className="lock-guidance transport-status" role="alert">
        <span>{conflict.reason}</span>
        <button type="button" disabled={task.archived} onClick={() => {
          patch({ draft: [draft.trimEnd(), conflict.suggestion].filter(Boolean).join("\n") });
          dismissConflict();
          showChat();
        }}>填入建议</button>
        <button type="button" onClick={dismissConflict}>关闭</button>
      </div>}
      {searchOpen && <ConversationSearch
        tasks={tasks.map(t => ({ ...t, title: threadLabel(t, t.id === task.id ? activeSummary : undefined) }))}
        projects={projects} select={selectConversation} close={closeSearch}/>}
      {/* Arranger keyboard handling and export focus recovery use this container. */}
      <div className="window-bar">
        <button ref={navToggle} className="corner-control sidebar-toggle" type="button"
          title="项目导航 (Ctrl/⌘+B)" aria-label="展开或收起侧栏"
          aria-controls="project-sidebar" aria-expanded={nav} aria-keyshortcuts="Control+B Meta+B"
          onClick={() => setNav(!nav)}><Icon name="panels"/></button>
        <button className="corner-control pane-toggle" type="button"
          title={returnToChat ? "返回对话" : "编曲时间线"}
          aria-label={compact ? (returnToChat ? "返回对话" : "编曲台") : "展开或收起编曲台"}
          aria-expanded={compact ? undefined : arranging} aria-keyshortcuts="Control+Shift+E Meta+Shift+E"
          onClick={() => {
            if (compact && nav) setNav(false, false);
            toggleStudio();
          }}><Icon name={returnToChat ? "back" : "arrange"}/><span>{returnToChat ? "对话" : "编曲台"}</span></button>
      </div>
      {task.archived && modelControls}
      <dialog className="new-project-dialog" aria-label="新建分组" ref={projectDialog}>
        <form onSubmit={e=>{e.preventDefault();void createProject()}}>
          <h2>新建分组</h2><p>把相关曲目收在一起，每首曲目拥有独立的工程和对话。</p>
          <label>分组名称<input autoFocus maxLength={100} placeholder="例如：冬日组曲" value={projectName} onChange={e=>nameProject(e.target.value)}/></label>
          <button type="button" onClick={()=>void createProject(true)}>选择项目文件夹…</button>
          <footer><button type="button" onClick={()=>projectDialog.current?.close()}>取消</button>
          <button className="primary" disabled={!projectName.trim()}>创建分组</button></footer>
        </form>
      </dialog>
      {compact && nav && <div className="sidebar-backdrop" aria-hidden="true" onClick={() => setNav(false)} />}
      <nav id="project-sidebar" className="project-sidebar" ref={sidebar} hidden={!nav}
        aria-label="项目导航" style={{ width: sidebarWidth }} onBlur={event => {
          if (compact && event.relatedTarget instanceof HTMLElement && event.relatedTarget !== navToggle.current &&
              !event.currentTarget.contains(event.relatedTarget) && !document.querySelector("dialog[open]")) setNav(false, false);
        }}>
        <div className="sidebar-actions">
          <button className="new-chat-action" disabled={locked} title="新建工程 (Ctrl/⌘+N)"
            onClick={() => void newChat(task.projectId)}><Icon name="compose"/>新建工程</button>
          <button className="open-project" disabled={locked} onClick={() => void openProject()} title="导入工程副本，保留原件">
            <Icon name="folder"/>打开工程
          </button>
          <button type="button" title="搜索对话 (Ctrl/⌘+K)" aria-haspopup="dialog"
            onClick={openSearch}><Icon name="search"/>搜索对话</button>
        </div>
        <div className="sidebar-projects">
          {tasks.some(t => t.pinned && !t.archived) && <section className="pinned-list" aria-label="已置顶">
            <small>已置顶</small>{tasks.filter(t => t.pinned && !t.archived).map(threadRow)}
          </section>}
          <div className="projects-label"><span>项目</span>
            <button aria-label="新建分组" title="新建分组" disabled={locked}
              onClick={() => { nameProject(""); projectDialog.current?.showModal(); }}><Icon name="plus" size={15}/></button>
          </div>
          <div className="project-list">
            {window.desktop.showOfflineExample && <button type="button" className="open-example" disabled={locked}
              onClick={() => void openProject(true)} title="新建独立副本并试听《潮汐来信》">
              <Icon name="sound"/>打开离线示例工程</button>}
            {[...projects.filter((p) => p.pinned), ...projects.filter((p) => !p.pinned)].map((project) => {
              const groupSiblings = projects.filter((p) => !!p.pinned === !!project.pinned);
              const groupIndex = groupSiblings.findIndex((p) => p.id === project.id);
              const projectDrop = sidebarDrop?.kind === "project" && sidebarDrop.id === project.id ? sidebarDrop.position : undefined;
              const isProjectDragging = sidebarDrag?.kind === "project" && sidebarDrag.id === project.id;
              return (
              <section
                key={project.id}
                className="project-folder"
                data-project-id={project.id}
                data-pinned={project.pinned || undefined}
                data-dragging={isProjectDragging || undefined}
              >
                <div
                  className="project-heading"
                  data-drop-position={projectDrop}
                  draggable={!locked && renaming !== project.id}
                  onDragStart={(e) => {
                    if (locked || renaming === project.id) return;
                    e.stopPropagation();
                    setSidebarDrag({ kind: "project", id: project.id });
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", "project:" + project.id);
                  }}
                  onDragOver={(e) => {
                    if (!sidebarDrag) return;
                    if (sidebarDrag.kind === "project") {
                      if (sidebarDrag.id === project.id) return;
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = "move";
                      const rect = e.currentTarget.getBoundingClientRect();
                      const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                      setSidebarDrop({ kind: "project", id: project.id, position });
                    } else if (sidebarDrag.kind === "thread") {
                      e.preventDefault();
                      e.stopPropagation();
                      e.dataTransfer.dropEffect = "move";
                      setSidebarDrop({ kind: "project", id: project.id, position: "inside" });
                    }
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null) &&
                        sidebarDrop?.kind === "project" && sidebarDrop.id === project.id) {
                      setSidebarDrop(undefined);
                    }
                  }}
                  onDrop={(e) => {
                    if (!sidebarDrag) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (sidebarDrag.kind === "project" && sidebarDrag.id !== project.id) {
                      const rect = e.currentTarget.getBoundingClientRect();
                      const position = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                      moveProject(sidebarDrag.id, project.id, position);
                    } else if (sidebarDrag.kind === "thread") {
                      moveThreadToProject(sidebarDrag.id, project.id);
                    }
                    clearSidebarDrag();
                  }}
                  onDragEnd={clearSidebarDrag}
                >
                  {renaming === project.id ? (
                    renameField(project.id, project.title, (title) =>
                      setWorkspace((w) => ({
                        ...w,
                        projects: w.projects.map((p) =>
                          p.id === project.id ? { ...p, title } : p,
                        ),
                      })),
                    )
                  ) : (
                    <button
                      aria-expanded={!project.collapsed}
                      title={`${project.title}（拖动可排序，双击改名）`}
                      onClick={() =>
                        setWorkspace((w) => ({
                          ...w,
                          projects: w.projects.map((p) =>
                            p.id === project.id
                              ? { ...p, collapsed: !p.collapsed }
                              : p,
                          ),
                        }))
                      }
                      onDoubleClick={(e) => {
                        if (locked) return;
                        e.preventDefault();
                        setRenaming(project.id);
                      }}
                    >
                      <Icon name={project.collapsed ? "next" : "down"} size={12}/>
                      <Icon name="folder" size={14}/>
                      <span>{project.title}</span>
                      {project.pinned && <i className="pin-badge" aria-label="已置顶"><Icon name="pin" size={11}/></i>}
                    </button>
                  )}
                  <button
                    className="folder-quick-new"
                    aria-label={project.title + " · 新建曲目"}
                    title="新建曲目"
                    disabled={locked}
                    onClick={() => void newChat(project.id)}
                  >
                    <Icon name="compose" size={14}/>
                  </button>
                  <details className="thread-menu folder-menu"><summary aria-label={project.title+" 项目操作"}><Icon name="more" size={14}/></summary>
                    <div onClick={e => {
                      const menu = e.currentTarget.closest("details")!;
                      menu.open = false;
                      menu.querySelector("summary")?.focus();
                    }}>
                      <button disabled={locked} onClick={()=>void newChat(project.id)}>在此分组新建曲目</button>
                      <button disabled={locked} onClick={()=>togglePinProject(project.id)}>{project.pinned ? "取消置顶" : "置顶分组"}</button>
                      {groupSiblings.length > 1 && (
                        <>
                          <button disabled={locked || groupIndex <= 0} onClick={()=>shiftProject(project.id, -1)}>上移分组</button>
                          <button disabled={locked || groupIndex < 0 || groupIndex >= groupSiblings.length - 1} onClick={()=>shiftProject(project.id, 1)}>下移分组</button>
                        </>
                      )}
                      <button disabled={locked} onClick={()=>setRenaming(project.id)}>重命名分组</button>
                      {project.id !== defaultProject.id && (
                        <button disabled={locked} onClick={() => {
                          const count = tasks.filter((t) => t.projectId === project.id && !t.archived).length;
                          if (count > 0 && !window.confirm(`删除分组「${project.title}」？组内 ${count} 个对话将移回默认分组。`)) return;
                          deleteProject(project.id);
                        }}>删除分组</button>
                      )}
                    </div></details>
                </div>
                {!project.collapsed &&
                  tasks
                    .filter(
                      t => t.projectId === project.id && !t.archived && !t.pinned &&
                        (!t.placeholder || t.id === task.id || !canRestoreBlueprint(t)),
                    )
                    .map(threadRow)}
              </section>
              );
            })}
            {tasks.some(t => t.archived) && <details>
              <summary>已归档对话</summary>
              {tasks.filter(t => t.archived).map(threadRow)}
            </details>}
          </div>
        </div>
        <div className="sidebar-actions sidebar-footer">
          <button ref={soundsToggle} type="button" aria-expanded={tracks} onClick={() => {
            if (tracks) setDock(undefined);
            else {
              if (compact) setNav(false, false);
              add();
              requestAnimationFrame(() => document.querySelector<HTMLButtonElement>('.sound-browser [aria-label="关闭音色库"]')?.focus());
            }
          }}><Icon name="sound"/>音色库</button>
          <button type="button" aria-haspopup="dialog" onClick={() => modelSettings.current?.open("general")}>
            <Icon name="settings"/>设置
          </button>
        </div>
      </nav>
      <section className={"work" + (!task.messages.length && !task.archived ? " new-conversation" : "")}>
        <header>
          {workspaceView !== "studio" && songControls}
          <RunPanel key={`run-${task.id}`} id={task.id} sync={sync} />
          <details className="thread-menu chat-menu" hidden={!task.messages.length}>
            <summary aria-label="聊天操作"><Icon name="more" size={16}/></summary>
            <div>
              <button
                disabled={locked || !!pending || !!task.queue?.length || task.archived}
                onClick={(event) => {
                  event.currentTarget.closest("details")!.open = false;
                  send("/compact");
                }}
              >
                压缩上下文
              </button>
              <button
                disabled={
                  locked ||
                  !!pending ||
                  !!task.queue?.length ||
                  task.archived
                }
                onClick={(event) => {
                  event.currentTarget.closest("details")!.open = false;
                  cancelStyle();
                  resetContext();
                }}
              >
                新开上下文
              </button>
            </div>
          </details>
        </header>
        {commandAudio && !versionPanelOpen && !vocalEditorTarget && (
          <audio ref={commandPlayer} aria-label="命令试听" controls autoPlay src={commandAudio} />
        )}
        <article
          key={task.id}
          ref={transcript}
          onScroll={(e) => {
            const el = e.currentTarget;
            if (el.scrollTop === appliedScrollTop.current) return;
            appliedScrollTop.current = undefined;
            const away = el.scrollHeight - el.clientHeight - el.scrollTop >= 32;
            if (away) readingPositions.current.set(task.id, el.scrollTop);
            else readingPositions.current.delete(task.id);
            setAwayFromBottom(away);
          }}
          aria-label="创作记录"
        >
          <div className="transcript-content" ref={transcriptContent}>
          {task.messages.length === 0 ? (
            <div className="empty">
              <img className="pixel-logo hero-logo" src={logo} alt="" />
              <h1>我们来创作点什么？</h1>
            </div>
          ) : (
            task.messages.map((m, i) => {
              const live = i === activeIndex && activeStartedAt !== undefined;
              const turnId = task.turnIds?.[i];
              const vocalCard = turnId ? vocalCards[task.id]?.[turnId] : undefined;
              const turnActivity = live ? activeActivity : task.activity?.[i];
              const settledReply = task.replies?.[i] !== undefined || task.paused?.[i] || task.interrupted?.[i] || task.failures?.[i];
              return <div key={i}>
                {task.resets?.includes(i) && (
                  <div className="context-divider" role="separator">
                    新开上下文
                  </div>
                )}
                <div className="user-turn">
                  <small>
                    你
                    {task.sentAt?.[i] &&
                      ` · ${new Date(task.sentAt[i]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`}
                  </small>
                  <p>{m}</p>
                  <div className="reply-actions">
                    <button
                      onClick={() =>
                        void copyTextToClipboard(m, `${task.id}:${i}:user`)
                      }
                    >
                      {copyFeedback === `${task.id}:${i}:user` ? "已复制" : "复制"}
                    </button>
                    <button
                      disabled={task.archived || locked}
                      onClick={() => {
                        setHistoryPreview(undefined);
                        patch({ draft: m });
                        setPopup(false);
                        composer.current?.focus();
                      }}
                    >
                      编辑
                    </button>
                  </div>
                </div>
                {turnActivity && <ActivityDetails activity={activityErrorDisplay(turnActivity)} startedAt={live ? activeStartedAt : undefined}
                  onLocate={locateTimeline} />}
                {(live || settledReply) && (
                  <div className="assistant">
                    <div>
                      {live && delta && <div className="streaming-reply"><Markdown text={delta} /></div>}
                      {task.paused?.[i] && (
                        <small className="paused-tag">已暂停</small>
                      )}
                      {task.interrupted?.[i] && <small className="paused-tag">对话已中断</small>}
                      {task.failures?.[i] && (() => {
                        const failure = task.failures[i];
                        const recordingGuide = describeError({ code: recordingErrorCode(failure) });
                        const recordingFailure = recordingGuide.code.startsWith("MM-REC-");
                        const error = recordingFailure ? recordingGuide : describeError(failure);
                        const guidedFailure = isMixErrorCode(failure.code) || recordingFailure;
                        const writeLabel = failureWriteLabel(failure);
                        const reviewWrite = failure.writeState === "confirmed" || failure.writeState === "uncertain";
                        const phaseLabel = failure.phase ? failurePhaseLabels[failure.phase] : undefined;
                        return (
                          <fieldset className="chat-failure">
                            <legend>{error.title} <code>{error.code}</code></legend>
                            <p>{(guidedFailure ? error.summary : failure.message) || error.summary}</p>
                            {reviewWrite && writeLabel && <p role="status">{writeLabel}</p>}
                            {failure.suggestion && !recordingFailure && <p className="chat-failure-suggestion">{failure.suggestion}</p>}
                            <p className="chat-failure-suggestion">{error.steps.join(" ")}</p>
                            <details className="chat-failure-meta">
                              <summary>查看详情</summary>
                              <div>
                                {!reviewWrite && writeLabel && <span>{writeLabel}</span>}
                                {phaseLabel && <small>{phaseLabel}</small>}
                                {failure.attempts !== undefined && <small>已尝试 {failure.attempts} 次</small>}
                                {failure.elapsedMs !== undefined && <small>{(failure.elapsedMs / 1000).toFixed(1)} 秒</small>}
                                {!guidedFailure && error.rawCode && error.rawCode !== error.code &&
                                  <small className="chat-failure-code">{error.rawCode}</small>}
                              </div>
                            </details>
                            <div className="reply-actions">
                              <button disabled={locked || task.archived || !!pending} onClick={() => {
                                if (failure.code === "history_save_pending") void retrySave(i);
                                else if (failure.resume) continueTurn(i);
                                else send(m, true, originalSelection(i), task.readOnlyTurns?.[i], task.creationModes?.[i] ?? "direct");
                              }}>
                                {failure.code === "history_save_pending" ? "补存记录" : failure.resume ? "继续对话" : "重试"}
                              </button>
                              <button onClick={() => modelSettings.current?.open()}>模型设置</button>
                            </div>
                          </fieldset>
                        );
                      })()}
                      <div aria-live="polite">
                        {!live && !!task.replies?.[i] && <Markdown text={task.replies[i]} />}
                      </div>
                      {!live && vocalCard && <VocalRetuneComparison key={vocalCard.txn_id}
                        taskId={task.id} card={vocalCard} summary={activeSummary} blocked={blocked || locked}
                        onOpen={openVocalCandidateEditor} />}
                      {!live && turnActivity?.projectResult && (() => {
                        const result = turnActivity.projectResult;
                        const turnId = task.turnIds?.[i];
                        const title = projectTitle(result.title, turnId && turnId === sync?.lastCommittedTurnId &&
                          activeSummary?.revision === result.revision ? activeSummary.name : undefined) ?? "编曲结果";
                        return <div className="project-result-bar" role="group" aria-label="编曲结果">
                          <Icon name="arrange" size={16}/>
                          <strong title={title}>{title}</strong>
                          <button type="button" className="version-chip" aria-haspopup="dialog"
                            title={turnId ? "在版本历史中定位" : "查看版本历史"}
                            onClick={() => openVersionHistory(turnId ? { revision: result.revision, turnId } : undefined)}>
                            修订 {result.revision}
                          </button>
                          <button type="button" onClick={openStudio}>查看编曲台</button>
                          {listen.controls(result.revision)}
                        </div>;
                      })()}
                      {!task.failures?.[i] && (task.paused?.[i] || task.interrupted?.[i]) && (
                        <button
                          className="continue-chat"
                          disabled={locked || task.archived || !!pending}
                          onClick={() => continueTurn(i)}
                        >
                          继续对话
                        </button>
                      )}
                      {settledReply && <div className="reply-actions">
                        <button
                          title={copyFeedback === `${task.id}:${i}:assistant` ? "已复制" : "复制回复"}
                          aria-label="复制回复"
                          onClick={() =>
                            void copyTextToClipboard(
                              task.replies?.[i] ?? "",
                              `${task.id}:${i}:assistant`,
                            )
                          }
                        >
                          <Icon name={copyFeedback === `${task.id}:${i}:assistant` ? "check" : "copy"} size={15}/>
                        </button>
                        {copyFeedback === `${task.id}:${i}:assistant` && (
                          <span className="reply-copy-feedback" role="status">已复制</span>
                        )}
                        {!task.failures?.[i] && !task.interrupted?.[i] && !task.paused?.[i] && (
                          <>
                            {!m.startsWith("/") && <button title="重新生成说明" aria-label="重新生成说明" disabled={locked || task.archived} onClick={() => send(
                              "根据已完成的操作记录重新说明，不要修改工程。原请求：" + m.slice(0, 4000) + "\n当时的回复：" + (task.replies?.[i] ?? "").slice(0, 4000), false, originalSelection(i), true, task.creationModes?.[i] ?? "direct",
                            )}><Icon name="reset" size={15}/></button>}
                            <details className="thread-menu replay-menu"><summary aria-label="更多回复操作" title="更多回复操作"><Icon name="more" size={16}/></summary><div><button disabled={locked || task.archived} onClick={e => {e.currentTarget.closest("details")!.open=false;send(m, false, originalSelection(i), task.readOnlyTurns?.[i], task.creationModes?.[i] ?? "direct")}}>再次执行原请求</button></div></details>
                          </>
                        )}
                      </div>}
                    </div>
                  </div>
                )}
              </div>;
            })
          )}
          {(dock?.kind !== "mixer" || workspaceView === "chat") && optimization.card()}
          {task.resets?.includes(task.messages.length) && (
            <div className="context-divider" role="separator">
              新开上下文
            </div>
          )}
          </div>
        </article>
        {awayFromBottom && (
          <button
            className="scroll-bottom"
            aria-label="滚动到底部"
            onClick={scrollToBottom}
          >
            <Icon name="down" size={16} /> 返回最新
          </button>
        )}
        {!task.archived && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitComposer();
            }}
          >
            {!!task.queue?.length && (
              <section className="queue-panel" aria-labelledby="queue-title">
                <header>
                  <span id="queue-title">待发送 · {task.queue.length}</span>
                  {task.queue.some(item => item.confirmSend && !item.steering) && (
                    <button type="button" disabled={locked}
                      onClick={() => updateQueue(task.id, items => items.map(item => item.steering ? item : { ...item, confirmSend: false }))}>
                      恢复待发送队列
                    </button>
                  )}
                </header>
                <ul className="message-queue" aria-label="待发送消息">
                  {task.queue.map((item) => {
                    const edit = task.queueEdit?.key === item.key ? task.queueEdit : undefined;
                    return edit ? (
                      <li className="queue-editor" key={item.key}>
                        <textarea ref={queuedInput} aria-label="编辑待发送消息" value={edit.text}
                          onChange={e => patch({ queueEdit: { ...edit, text: e.target.value } })}
                          onKeyDown={e => {
                            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                            if (e.key === "Escape" || (e.key === "Enter" && !e.shiftKey)) {
                              e.preventDefault();
                              finishQueueEdit(e.key === "Enter");
                            }
                          }}
                        />
                        <div>
                          <button type="button" onClick={() => finishQueueEdit(false)}>取消</button>
                          <button type="button" disabled={(!edit.text.trim() && !item.blueprint) || locked} onClick={() => finishQueueEdit(true)}>保存修改</button>
                        </div>
                      </li>
                    ) : (
                      <li key={item.key}>
                        <span title={item.text}>{item.text}</span>
                        {item.steering ? <small role="status">正在送达</small> : (
                          <>
                            {item.confirmSend && <small>待确认</small>}
                            <button type="button" disabled={locked} onClick={() => activateQueued(item)}>
                              {item.confirmSend ? "确认发送" : steerable(item) ? "纠正本轮" : pending || detachedTurn ? "优先排队" : "发送"}
                            </button>
                            <button type="button" disabled={locked || !!task.queueEdit} onClick={() => editQueued(item)}
                              title="编辑待发送消息" aria-label={"编辑待发送消息 " + item.text}>
                              <Icon name="compose" size={14} />
                            </button>
                            <button type="button" disabled={locked} onClick={() => removeQueued(task.id, item.key, true)}
                              title="移除待发送消息" aria-label={"移除待发送消息 " + item.text}>
                              ×
                            </button>
                          </>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}
            {menu && (
              <div className="slash-menu" role="listbox">
                {commands.map(([c, hint]) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeCommand === c}
                    ref={activeCommand === c ? activeOption : undefined}
                    key={c}
                    onClick={() => chooseCommand(c)}
                  >
                    {c} <small>{hint}</small>
                  </button>
                ))}
              </div>
            )}
            {mentionMenu && (
              <div className="slash-menu skill-mention-menu" role="listbox" aria-label="选择创作技能">
                {mentionSkills.map((skill) => (
                  <button
                    type="button"
                    role="option"
                    aria-selected={activeMention?.id === skill.id}
                    ref={activeMention?.id === skill.id ? activeMentionOption : undefined}
                    key={skill.id}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => chooseMentionSkill(skill)}
                  >
                    <span className="skill-mention-main">
                      <strong>${skill.id}</strong>
                      <span>{skill.name}</span>
                      {(skill.mode === "pinned" || skill.projectPinned) && (
                        <small className="skill-chip">常驻</small>
                      )}
                    </span>
                    <small className="skill-mention-desc">{skill.description}</small>
                  </button>
                ))}
              </div>
            )}
            {targetRequest?.id === task.id && targetRequest.text === draft.trim() &&
              <fieldset><legend>要调整哪条音轨？</legend>{ambiguousTracks(targetRequest.text, summary?.tracks ?? []).map(t =>
                <button key={t.track_id} type="button" onClick={() => submitComposer(
                  targetRequest.text.replace(gainTarget(targetRequest.text)![1], () => t.name),
                  { track_id: t.track_id, revision: summary!.revision, verify: true })}>{t.name}</button>)}</fieldset>}
            {(styleGuide || styleBusy) && <div className="blueprint-recovery" role="group" aria-label="创作引导">
              {styleGuide && !styleBusy && <>
                <strong>{styleFeatures[styleGuide.kind]}</strong>
                {styleGuide.phase === "style" && <small>输入目标风格，如「爵士摇摆」</small>}
                {styleGuide.kind === "restyle" && (styleGuide.phase === "skeleton" || styleGuide.phase === "confirm") &&
                  <RestyleSkeletonEditor key={styleGuide.token} guide={styleGuide} disabled={locked || willQueue || !!sync?.pendingMix}
                    onVerify={(text, draft) => guideStyle({ action: "skeleton", token: styleGuide.token, text }, text, false, draft)}
                    onConfirm={() => guideStyle({ action: "confirm", token: styleGuide.token }, "/restyle 确认骨架并原位重编")}/>}
                {styleGuide.phase === "reference" && <>
                  <button type="button" onClick={e => openReference(e.currentTarget)}>选择参考曲并分析</button>
                  {styleGuide.asset && <button type="button" disabled={willQueue}
                    onClick={() => useReference(styleGuide.asset!)}>生成并用于本次创作</button>}
                </>}
                {styleGuide.phase === "ready" && <button type="button" disabled={willQueue}
                  onClick={() => submitComposer(["借鉴所选参考曲的风格写一首新歌。", styleState?.brief, draft.trim()].filter(Boolean).join("\n"), null)}>
                  用所选参考和输入内容写新歌
                </button>}
                {styleGuide.phase === "audition" && <button type="button" disabled={willQueue}
                  onClick={() => send("/play")}>试听</button>}
                {(styleGuide.phase === "inspect" || styleGuide.protectionId) && <button type="button"
                  onClick={() => openVersionHistory()}>版本历史与回滚</button>}
              </>}
              <button type="button" onClick={() => cancelStyle()}>取消引导</button>
            </div>}
            {sync?.ledger?.gap && <p role="status">运行记录有缺口（{sync.ledger.gap}），工程操作仍可继续。</p>}
            {sync?.diskReopenRequired && <p role="alert">工程写入结果待核对。
              <button type="button" disabled={!!sync.activeTurnId}
                onClick={() => void window.desktop.reopen(task.id).catch(e => guide(String(e)))}>重新打开并核对磁盘</button>
            </p>}
            {sync?.historyNotice && <p role="status">{sync.historyNotice}</p>}
            {guidance && (
              <p role="status">
                {guidance}{" "}
                <button
                  type="button"
                  onClick={()=>modelSettings.current?.open()}
                >
                  打开模型设置
                </button>
              </p>
            )}
            {(activeEditorScope || needsEditorTrack) && <div className="composer-editor-scope" aria-label="对话选区">
              <Icon name="arrange" size={15} />
              {activeEditorScope ? <span title={activeEditorScope.name}>
                {task.chatMode === "ask" ? "参考选区" : "随消息发送"} · <strong>{activeEditorScope.name}</strong>
                {activeEditorScope.selection.clip_id || activeEditorScope.selection.region_id ? " · 片段" : ""}
                {editorRange && ` · 第 ${editorRange.start_bar + 1}${editorRange.end_bar > editorRange.start_bar + 1 ? `–${editorRange.end_bar}` : ""} 小节`}
              </span> : <span role="status">先在编曲台选中要调整的音轨。</span>}
              {needsEditorTrack && workspaceView === "chat" && <button type="button" onClick={openStudio}>选音轨</button>}
            </div>}
            {activeBlueprint && <div className="blueprint-pills" role="group" aria-label="随消息发送的蓝图">
              {filledBlueprint.map(([field, value], index) =>
                <button key={field} type="button" title={`${blueprintFields[field]}：${value}`}
                  aria-label={`移除${blueprintFields[field]}：${value}`} onClick={event => {
                    const focus = event.currentTarget.parentElement?.querySelectorAll("button")[index + 1]
                      ?? event.currentTarget.previousElementSibling;
                    const next = { ...task.blueprint };
                    delete next[field];
                    patch({ blueprint: next, blueprintEnabled: filledBlueprint.length > 1 });
                    if (focus instanceof HTMLElement) focus.focus();
                    else blueprintTrigger.current?.focus();
                  }}>
                  <span>{value}</span><span aria-hidden="true">×</span>
                </button>)}
            </div>}
            {!!task.blueprintRecovery?.length && <div className="blueprint-recovery">
              <button type="button" disabled={!canRestoreBlueprint(task)}
                onClick={() => setTasks(all => all.map(t => {
                  const [submission, ...rest] = t.blueprintRecovery ?? [];
                  return t.id === task.id && submission && canRestoreBlueprint(t)
                    ? restoreBlueprint({ ...t, blueprintRecovery: rest }, submission) : t;
                }))}>恢复蓝图草稿</button>
              {!canRestoreBlueprint(task) && <small>发送或清空当前草稿后可恢复</small>}
            </div>}
            <textarea
              ref={composer}
              aria-label="创作想法"
              placeholder={
                activeBlueprint
                  ? "已启用蓝图，可补充创作想法，或直接发送已填内容…"
                  : creationMode === "guided"
                    ? "描述想听到的音乐，方向不清楚时可一起选，也可以直接开始…"
                    : "描述你想创作的音乐，输入 / 查看命令…"
              }
              value={draft}
              onChange={(e) => {
                patch({ draft: e.target.value });
                setComposerCaret(e.target.selectionStart ?? e.target.value.length);
                setHistoryPreview(undefined);
                setPopup(true);
                setMentionPopup(true);
                setIndex(0);
                setMentionIndex(0);
              }}
              onSelect={(e) => {
                setComposerCaret(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
              }}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (menu) {
                  if (e.key === "Escape") {
                    setPopup(false);
                    e.preventDefault();
                    return;
                  }
                  if (!e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && ["ArrowDown", "ArrowUp"].includes(e.key)) {
                    e.preventDefault();
                    setIndex(
                      (commandIndex +
                        (e.key === "ArrowDown" ? 1 : -1) +
                        commands.length) %
                        commands.length,
                    );
                    return;
                  }
                  if (
                    activeCommand &&
                    ((e.key === "Tab" && !e.shiftKey) ||
                      (e.key === "Enter" && !e.shiftKey && draft !== activeCommand))
                  ) {
                    e.preventDefault();
                    chooseCommand(activeCommand);
                    return;
                  }
                }
                if (mentionMenu) {
                  if (e.key === "Escape") {
                    setMentionPopup(false);
                    e.preventDefault();
                    return;
                  }
                  if (!e.altKey && !e.shiftKey && !e.ctrlKey && !e.metaKey && ["ArrowDown", "ArrowUp"].includes(e.key)) {
                    e.preventDefault();
                    setMentionIndex(
                      (mentionIndex +
                        (e.key === "ArrowDown" ? 1 : -1) +
                        mentionSkills.length) %
                        mentionSkills.length,
                    );
                    return;
                  }
                  if (
                    activeMention &&
                    ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey))
                  ) {
                    e.preventDefault();
                    chooseMentionSkill(activeMention);
                    return;
                  }
                }
                if (e.key === "ArrowUp" && e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey) {
                  const last = task.queue?.filter(item => !item.steering).at(-1);
                  if (last && !task.queueEdit && !locked) {
                    e.preventDefault();
                    editQueued(last);
                  }
                  return;
                }
                if (recalled && e.key === "Escape") {
                  e.preventDefault();
                  previewHistory(undefined, task.draft, recalled.originalCaret);
                  return;
                }
                const { selectionStart: caret, selectionEnd } = e.currentTarget;
                const atBoundary = caret === selectionEnd && (
                  !draft.includes("\n") || caret === (recalled ? draft.length : 0)
                );
                if (atBoundary && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey &&
                    task.messages.length && (e.key === "ArrowUp" || (e.key === "ArrowDown" && recalled))) {
                  e.preventDefault();
                  const messages = recalled?.messages ?? task.messages;
                  const index = recalled?.index ?? messages.length;
                  const next = Math.max(0, index + (e.key === "ArrowUp" ? -1 : 1));
                  if (next === index) return;
                  if (next === messages.length && recalled) {
                    previewHistory(undefined, task.draft, recalled.originalCaret);
                  } else {
                    const text = messages[next];
                    previewHistory({ taskId: task.id, messages, index: next, originalCaret: recalled?.originalCaret ?? caret },
                      text, text.length);
                  }
                  return;
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  submitComposer();
                }
              }}
            />
            <footer>
              <button ref={blueprintTrigger} type="button" className="blueprint-toggle" title="创作蓝图"
                aria-haspopup="dialog" aria-label="创作蓝图" onClick={() => setBlueprintTask(task.id)}>
                <Icon name="layers" size={16}/><span>蓝图</span>
              </button>
              <button ref={composerToolsTrigger} type="button" popoverTarget="composer-tools" className="composer-plus"
                aria-label="添加到对话" title="添加到对话"><Icon name="plus"/></button>
              <div id="composer-tools" popover="auto" className="composer-tools"
                onClick={event => {
                  if ((event.target as Element).closest("button")) event.currentTarget.hidePopover();
                }}>
                <button type="button" aria-label="打开参考曲" title="打开参考曲" onClick={() => {
                  if (composerToolsTrigger.current) openReference(composerToolsTrigger.current);
                }}><Icon name="sound"/>参考曲</button>
                <div role="group" aria-labelledby="composer-other-functions" style={{ display: "grid" }}>
                  <small id="composer-other-functions" style={{ padding: "6px 7px 0" }}>其他功能</small>
                  {(Object.keys(styleFeatures) as StyleFeature[]).map(kind => <button type="button" key={kind}
                    disabled={styleDisabled || locked || willQueue} onClick={() => {
                      if (task.vocalTask) patch({ vocalTask: undefined });
                      guideStyle({ action: "start", kind, text: "" }, "/" + kind);
                      if (kind === "transcribe" && composerToolsTrigger.current) openReference(composerToolsTrigger.current);
                      else focusComposer();
                    }}>{styleFeatures[kind]}</button>)}
                  {task.vocalTask
                    ? <button type="button" disabled={styleDisabled || locked || willQueue}
                      onClick={() => patch({ vocalTask: undefined })}>取消人声录制与精修</button>
                    : <button type="button" disabled={styleDisabled || locked || willQueue} onClick={() => {
                      cancelStyle();
                      patch(vocalRetuneDraft(task.draft));
                      guide("可在音频轨录音，或双击人声片段打开修音画布。");
                      openStudio();
                      if (!compact) focusComposer();
                    }}>{vocalRetuneOption.label}</button>}
                </div>
                <button type="button" onClick={() => modelSettings.current?.open("skills")}><Icon name="layers"/>管理创作技能</button>
                <button type="button" onClick={() => modelSettings.current?.open("sounds")}><Icon name="sound"/>音源库</button>
              </div>
              <label className="assistant-mode" data-mode={task.chatMode ?? "edit"}>
                <Icon name="shield" size={14}/>
                <span aria-hidden="true">{task.chatMode === "ask" ? "仅提供建议" : "可编辑工程"}</span>
                <Icon name="down" size={11}/>
                <select aria-label="助手编辑权限" value={task.chatMode ?? "edit"}
                  onChange={e => patch({chatMode: e.target.value as "edit" | "ask"})}>
                  <option value="edit">可编辑工程</option>
                  <option value="ask">仅提供建议</option>
                </select>
              </label>
              <label className="assistant-mode creation-mode-pill" data-creation-mode={creationMode}>
                <Icon name="compose" size={14}/>
                <span aria-hidden="true">{creationMode === "guided" ? "引导追问" : "自由直写"}</span>
                <Icon name="down" size={11}/>
                <select className="creation-mode" aria-label="创作模式" value={creationMode} onChange={e => {
                  patch({ creationMode: e.target.value as CreationMode });
                }}>
                  <option value="direct">自由直写</option>
                  <option value="guided">引导追问</option>
                </select>
              </label>
              {task.vocalTask && <button type="button" className="assistant-mode" popoverTarget="composer-tools"
                aria-label={`已选功能：${vocalRetuneOption.label}`}>
                <Icon name="sound" size={14}/>{vocalRetuneOption.label}
              </button>}
              <SkillPopover
                skills={skills}
                onToggleProjectPin={async (skillId, pinned) => {
                  const target = skills.find(s => s.id === skillId);
                  const expected = target ? { source: target.source, bodySha256: target.bodySha256 } : undefined;
                  const next = await window.desktop.skills.setProjectPinned(
                    task.id,
                    skillId,
                    pinned,
                    expected,
                  );
                  setSkills(next);
                }}
                onManage={() => modelSettings.current?.open("skills")}
              />
              {modelControls}
              {canStop && (
                <button className="stop-turn" type="button" title="停止当前回复 (Esc)" aria-label="停止当前回复" onClick={() => pause(task.id)}>
                  <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><rect x="1" y="1" width="10" height="10" rx="2" fill="currentColor"/></svg>
                </button>
              )}
              {(!canStop || !!composerPrompt.trim()) && <button className="submit-turn"
                disabled={!composerPrompt.trim()}
                aria-label="发送"
                title={willQueue ? "加入待发送队列" : "发送"}
              >
                <Icon name="arrow" size={16}/>
              </button>}
            </footer>
          </form>
        )}
      </section>
      {blueprintTask === task.id && !task.archived && <BlueprintModal initial={task.blueprint}
        enabled={!!task.blueprintEnabled || !filledBlueprint.length}
        close={closeBlueprint}
        save={(blueprint, blueprintEnabled) => {
          patch({ blueprint, blueprintEnabled });
          closeBlueprint();
        }} />}
      {arranging && (
        <>
          {workspaceView === "split" && <div
            role="separator"
            aria-label="调整编曲台宽度"
            aria-controls="studio-pane"
            aria-orientation="vertical"
            aria-valuemin={minStudioWidth}
            aria-valuemax={maxStudioWidth}
            aria-valuenow={effectiveStudioWidth}
            aria-valuetext={`${effectiveStudioWidth} 像素`}
            tabIndex={0}
            className="resize"
            style={{ width: splitterWidth }}
            onDoubleClick={() => setStudioRatio(defaultStudioRatio)}
            onKeyDown={event => {
              const widths: Record<string, number> = { ArrowLeft: effectiveStudioWidth + 32,
                ArrowRight: effectiveStudioWidth - 32, Home: minStudioWidth, End: maxStudioWidth };
              if (!Object.hasOwn(widths, event.key)) return;
              event.preventDefault();
              resizeStudio(widths[event.key]);
            }}
            onPointerDown={event => {
              if (event.button !== 0) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              splitterGrab.current = bounds.right - event.clientX;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              if (event.currentTarget.hasPointerCapture(event.pointerId))
                resizeStudio(windowWidth - frameInset - event.clientX - splitterGrab.current);
            }}
          />}
          <section
            ref={studioPane}
            className="studio"
            id="studio-pane"
            style={{
              ...(workspaceView === "split" ? { width: effectiveStudioWidth } : {}),
              ["--studio-dock-height" as string]: `${effectiveDockHeight}px`,
            }}
          >
            <header>
              {workspaceView === "studio" ? songControls : <strong>编曲台</strong>}
              {!compact && <button className="studio-focus" type="button" aria-pressed={studioFocused}
                onClick={() => setStudioFocused(focused => !focused)}>{studioFocused ? "返回并排" : "专注编曲"}</button>}
              {compact && <button type="button"
                aria-label="收起编曲台"
                title="收起编曲台"
                onClick={closeStudio}
              >
                ×
              </button>}
            </header>
            <Arranger
              playRequest={playRequest?.id === task.id ? playRequest : undefined}
              onPlayRequestHandled={() => requestPlay(undefined)}
              suspendPlayback={versionPanelOpen}
              vocalRecordingVisible={workspaceView !== "chat"}
              vocalRecordingBlocked={blocked || locked || mix.busy || mix.pending || versionPanelOpen}
              onOpenVocalRecording={() => {
                commandPlayer.current?.pause();
                if (commandAudio) setAudioByTask(all => ({ ...all, [task.id]: null }));
              }}
              vocalEditorTarget={vocalEditorTarget}
              vocalEditorCallbacks={vocalEditorCallbacks}
              onOpenVocalEditor={openVocalEditor}
              listenControls={listen.controls()}
              key={task.id}
              id={task.id}
              generation={generation}
              invariants={sync?.invariants}
              onChatSelection={updateEditorScope}
              selection={selected?.id === task.id ? selected : undefined}
              onAdd={add}
              onRebind={track => {
                setSoundBrowserCollapsed(false);
                setDock({ kind: "sounds", track });
              }}
              onUseAuditionNote={bringAuditionNoteToChat}
              mixer={dock?.kind === "mixer" && workspaceView !== "chat"}
              onMixer={toggleMixer}
              optimization={optimization}
              referenceOpen={dock?.kind === "reference"}
              onReference={trigger => dock?.kind === "reference" ? closeReference() : openReference(trigger)}
              dockHandle={studioDockHandle}
              renderReferenceDock={dock?.kind === "reference" && workspaceView !== "chat" ? props => (
                <ReferenceSetup
                  key={task.id}
                  {...props}
                  onReferenceChange={referenceChanged}
                  onUseReference={!styleDisabled && !willQueue && !locked ? useReference : undefined}
                  modelPick={task.modelPick}
                  id={task.id}
                  onClose={closeReference}
                  onUseAuditionNote={bringAuditionNoteToChat}
                  onSkillsChanged={setSkills}
                  onOpenSkillSettings={() => modelSettings.current?.open("skills")}
                />
              ) : undefined}
            />
            {dock?.kind === "sounds" && workspaceView !== "chat" && (
              <>
                {!soundBrowserCollapsed && studioDockHandle}
                <SoundBrowser
                  key={task.id + ":" + (dock.track?.track_id ?? "create")}
                  id={task.id}
                  track={dock.track}
                  collapsed={soundBrowserCollapsed}
                  onCollapsedChange={setSoundBrowserCollapsed}
                  close={() => {
                    setDock(undefined);
                    if (document.activeElement?.closest(".sound-browser")) requestAnimationFrame(() => {
                      const trigger = soundsToggle.current;
                      if (trigger?.getClientRects().length) trigger.focus();
                      else navToggle.current?.focus();
                    });
                  }}
                />
              </>
            )}
          </section>
        </>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
