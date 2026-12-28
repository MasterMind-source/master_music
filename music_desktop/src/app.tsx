import { lockGuidance } from "./lock-guidance";
import { describeError, isMixErrorCode, recordingErrorCode } from "./error-codes";
import { projectBars } from "./transport";
import { SongBar, ThreadMenu } from "./song-bar";
import { useMixOptimization } from "./mix-optimization";
import { RecoveryCard, RunPanel } from "./run-panel";
import { useListen } from "./listen-controls";
import { ReferenceSetup } from "./reference-setup";
import { Icon } from "./ui-icon";
import { ConversationSearch } from "./conversation-search";
import { BlueprintModal } from "./blueprint-modal";
import {
  blueprintEntries,
  blueprintFields,
  compileBlueprintPrompt, mentionsReference, styleFeatures, vocalRetuneOption, type StyleFeature,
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
import type { CandidateOwner, Group, Project, RecoverySource, ThreadManifest, ThreadView, ThreadWorkspace, StyleGuidance, StyleRequest, StyleSkeletonDraft, LockConflict, Track, Summary, SyncState, ChatToolEvent, LegacySkill, SkillSummary, VocalRetuneCard, VocalRetuneTarget, VocalCandidatePreviewResult, HostAction, HostActionProposal, LiveAssetStatus } from "./desktop-types";
import type { ChatFailure, ChatSettlement, EditorSelection, TimelineLocation, TurnActivity, TurnSkillRef } from "./sync-types";
import { resolveReplyStyle } from "./reply-styles";
import { Markdown } from "./markdown";
import { ActivityDetails, restoreActivity, type Activity } from "./turn-activity";
import {
  currentGuidance, styleRequestFor, styleSkeletonForReply, styleSkeletonSections, styleSkeletonText, canRestoreBlueprint, migrateBlueprint, restoreBlueprint, settleBlueprint, vocalRetuneDraft,
  byLastAccess, cacheWorkspace, defaultGroup, recoveredQueue, vocalCardForTurn,
  type BlueprintSubmission, type QueuedMessage, type Task as ThreadTask,
} from "./workspace-task";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./themes.css";
import "./workbench.css";
import "./shell.css";

const logo = new URL(
  "../../music_agent_core/assets/master_music_logo.png",
  import.meta.url,
).href;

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

const interactionModes = { direct: "自由创作", guided: "引导追问", ask: "仅建议" } as const;
const capabilityStarters = [
  ["创作与编曲", "我想做一首温暖、留白多一点的小曲，先帮我做个主旋律和伴奏草稿。"],
  ["参考与扒谱", "我想选一段参考音频，先帮我分析它的节奏和曲风，再做个扒谱预览。"],
  ["曲风融合", "帮我看看已学过哪些曲风，我想选两种试着融合。"],
  ["保留旋律换风格", "保留这首曲子的主旋律，想把伴奏换个风格，先和我确认方向及原曲骨架。"],
  ["候选混音", "人声想更靠前一点，帮我做一版混音候选，留着原版给我做 A/B 对比。"],
  ["人声精修", "帮我把选中的人声片段轻轻修准，保留颤音和呼吸，先给我一版候选试听。"],
  ["人声交付", "我想交付完整母带、伴奏、人声干声和湿声，先帮我核对人声轨和输出选项。"],
] as const;
const assetCandidates: Record<LiveAssetStatus["candidate"], string> = {
  none: "无", mix: "混音", vocal: "修音", bass: "贝斯", "other-thread": "其他对话", active: "待审",
};
const expiredHostAction = "提议已失效，请重新发起。";
type HostCard = { proposal: HostActionProposal } & (
  { phase: "pending" | "confirming" | "dismissing" } |
  { phase: "done"; message: string; needsInput?: boolean; reference?: boolean; failed?: boolean }
);

function describeHostAction(action: HostAction, tracks: readonly Track[]): [string, string] {
  function trackLabel(id: string) {
    const index = tracks.findIndex(track => track.track_id === id);
    if (index < 0) return id;
    const name = tracks[index].name.trim();
    return /^[\p{L}\p{M}\p{N} _'（）().·-]{1,48}$/u.test(name) && !name.includes("..")
      ? `第 ${index + 1} 轨 ${name}` : `第 ${index + 1} 轨`;
  }
  function targetLabels(ids: string[]) {
    const labels = ids.slice(0, 3).map(trackLabel).join("、");
    return ids.length > 3 ? `${labels} 等 ${ids.length} 轨` : labels;
  }
  switch (action.kind) {
    case "reference": {
      const labels = { pick: "选择参考素材", list: "查看参考素材库", get: "读取参考素材", save: "保存参考素材" };
      return [labels[action.params.operation], "assetId" in action.params ? "素材标识 · " + action.params.assetId :
        action.params.operation === "pick" ? "在系统窗口选择音频或 MIDI" : "当前工程的参考库"];
    }
    case "style": {
      const labels = { list: "查看曲风库", arranger_list: "查看编曲库", get: "查看曲风详情", blueprint: "预览曲风蓝图", arranger_get: "查看编曲配置" };
      return [labels[action.params.operation], "id" in action.params ? "标识 · " + action.params.id : "列出可用条目"];
    }
    case "blend": return ["融合并保存曲风", action.params.styleIds.slice(0, 2).join(" + ") +
      (action.params.styleIds.length > 2 ? ` 等 ${action.params.styleIds.length} 种` : "")];
    case "transcribe": return ["生成扒谱与曲风预览", action.params.assetId ?
      "参考标识 · " + action.params.assetId : "在系统窗口选择参考素材"];
    case "restyle": return ["保留旋律换风格", ["曲风 · " + action.params.styleId,
      action.params.arrangerId && "编曲 · " + action.params.arrangerId, action.params.formId && "曲式 · " + action.params.formId].filter(Boolean).join(" / ")];
    case "optimizeMix": return ["生成混音候选", action.params.targetTrackIds ?
      `重点处理 · ${targetLabels(action.params.targetTrackIds)} / 保留原版供试听` : "全曲混音 · 保留原版供试听"];
    case "vocalRetune": {
      const { trackId, regionId } = action.params;
      const index = tracks.find(track => track.track_id === trackId)?.audio_regions?.findIndex(region => region.region_id === regionId) ?? -1;
      return ["生成修音候选", `${trackLabel(trackId)} / 片段 ${index < 0 ? regionId : index + 1}`];
    }
    case "exportVocalBundle": {
      const { deliverables, vocalTrackIds, masterTrimDb, tailSeconds } = action.params;
      const labels = { master: "完整母带", instrumental: "伴奏", vocal_dry: "人声干声", vocal_wet: "人声湿声" };
      return ["导出人声交付", [deliverables.map(form => labels[form]).join("、"),
        vocalTrackIds.length > 0 && `人声 · ${targetLabels(vocalTrackIds)}`,
        masterTrimDb !== undefined && `主输出 ${masterTrimDb} dB`, tailSeconds !== undefined && `尾音 ${tailSeconds} 秒`,
        "确认后选择目录"].filter(Boolean).join(" · ")];
    }
  }
}

function HostActionCard({ card, tracks, canConfirm, onSettle, onFollowUp, onReference }: {
  card: HostCard; tracks: readonly Track[]; canConfirm: boolean; onSettle(confirm: boolean): void;
  onFollowUp(text: string): void; onReference(trigger: HTMLElement): void;
}) {
  const [title, parameters] = describeHostAction(card.proposal.action, tracks);
  return <section className="host-action-card" aria-label="操作确认">
    <strong>{title}</strong>
    <small>{parameters}</small>
    {card.phase === "done" ? <>
      <p role={card.failed ? "alert" : "status"}>{card.needsInput && <strong>需要补充信息 · </strong>}{card.message}</p>
      {card.needsInput && <button type="button" onClick={() => onFollowUp(
        `上次「${title}」的提示是：${card.message}\n我想补充：`,
      )}>继续对话</button>}
      {card.reference && <button type="button" onClick={event => onReference(event.currentTarget)}>打开参考曲</button>}
    </> : card.phase === "pending" ? <div className="host-action-buttons">
      <button type="button" disabled={!canConfirm} onClick={() => onSettle(true)}>确认</button>
      <button type="button" onClick={() => onSettle(false)}>取消</button>
    </div> : <p role="status">{card.phase === "confirming" ? "正在执行…" : "正在取消…"}</p>}
  </section>;
}

type Task = ThreadTask & { lastAccessedAt: number; sealedRecovery?: boolean };
type ProjectEntry = Project & { activeThreadId: string };
type Workspace = { unavailable: string[]; groups: Group[]; projects: ProjectEntry[]; tasks: Task[]; active: string };

function threadLabel(task: Task) {
  return conversationLabel(task.title, task.messages[0], task.customTitle) ?? "新对话";
}
function projectLabel(project: Project) {
  return (project.customTitle ? project.title : project.projectName || project.title);
}
function mergeManifest(workspace: Workspace, manifest: ThreadManifest, active = workspace.active): Workspace {
  const entry = { ...manifest.project, activeThreadId: manifest.activeThreadId,
    groupId: workspace.groups.some(group => group.id === manifest.project.groupId) ? manifest.project.groupId : defaultGroup.id };
  const prior = new Map(workspace.tasks.map(task => [task.id, task]));
  const threads = new Map(manifest.threads.map(thread => {
    const previous = prior.get(thread.threadId);
    return [thread.threadId, {
      ...migrateBlueprint({
        ...thread.state, ...previous, id: thread.threadId, projectId: entry.id,
        title: thread.title, customTitle: thread.title !== "新对话",
        archived: thread.status === "archived",
      }),
      lastAccessedAt: thread.lastAccessedAt, sealedRecovery: !!thread.state.sealedRecovery,
    }] as const;
  }));
  return {
    ...workspace, active,
    projects: workspace.projects.some(p => p.id === entry.id)
      ? workspace.projects.map(p => p.id === entry.id ? entry : p) : [...workspace.projects, entry],
    tasks: [
      ...workspace.tasks.flatMap(t => t.projectId !== entry.id ? [t] : threads.has(t.id) ? [threads.get(t.id)!] : []),
      ...Array.from(threads.values()).filter(thread => !prior.has(thread.id)),
    ],
  };
}
function threadAddress(task: Task) {
  return { projectId: task.projectId, threadId: task.id };
}
function threadDraft(task: Task) {
  const { id, projectId, projectName, title, customTitle, archived, pinned, lastAccessedAt, sealedRecovery,
    lastAckedEditSeq, compaction, ...draft } = task as Task & Partial<import("./sync-types").ThreadHistoryMarkers>;
  return { ...draft, queue: draft.queue ?? [] };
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

function VocalRetuneComparison({ projectId, threadId, card, summary, blocked, onOpen }: {
  projectId: string;
  threadId: string;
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
      const retuned = await preview({ projectId, threadId }, { ...request, bypass_vocal_edit: false });
      if (!active) return;
      const original = await preview({ projectId, threadId }, { ...request, bypass_vocal_edit: true });
      if (!active) return;
      if (original.start_samples !== retuned.start_samples || original.end_samples !== retuned.end_samples ||
          original.sample_rate !== retuned.sample_rate || original.preview_generation !== retuned.preview_generation)
        throw Error("无法对齐原声与修音的试听区间。");
      setPair({ original, retuned });
    })().catch(error => { if (active) setPreviewError(vocalCandidateError(error)); });
    return () => { active = false; };
  }, [attempt, candidate_revision, end_samples, fullMix, pending, preview, start_samples, projectId, threadId, track_id, txn_id]);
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
      if (next === "apply") await window.desktop.applyVocalCandidate({ projectId, threadId }, binding);
      else await window.desktop.discardVocalCandidate({ projectId, threadId }, binding);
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
    <small> 每小节一个和弦，用空格分隔。</small>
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

function App({ initial }: { initial: Workspace }) {
  const [workspace, setWorkspace] = useState(initial);
  const { tasks, projects, groups, active } = workspace;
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
  const [draggedProject, dragProject] = useState<string>();
  const [dropGroup, highlightGroup] = useState<string>();
  const [deletingProject, confirmProjectDeletion] = useState<Project>();
  const [deleteConfirmation, setDeleteConfirmation] = useState("");
  const deleteDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (deletingProject) deleteDialog.current?.showModal(); }, [deletingProject]);
  const lastSaved = useRef(new Map(initial.tasks.map(t => [t.id, JSON.stringify(threadDraft(t))])));
  const saves = useRef(new Map<string, Promise<void>>());
  function persistThread(thread: Task) {
    const state = threadDraft(thread);
    const serialized = JSON.stringify(state);
    if (lastSaved.current.get(thread.id) === serialized) return saves.current.get(thread.id) ?? Promise.resolve();
    lastSaved.current.set(thread.id, serialized);
    const previous = saves.current.get(thread.id) ?? Promise.resolve();
    const work = previous.catch(() => {}).then(() => window.desktop.saveThreadDraft(thread.projectId, thread.id, state));
    saves.current.set(thread.id, work);
    void work.catch(error => {
      if (lastSaved.current.get(thread.id) === serialized) lastSaved.current.delete(thread.id);
      if (workspaceRef.current.tasks.some(t => t.id === thread.id)) guide("对话未能保存。" + String(error));
    }).finally(() => {
      if (saves.current.get(thread.id) === work) saves.current.delete(thread.id);
    });
    return work;
  }
  useEffect(() => {
    for (const thread of tasks) void persistThread(thread);
  }, [tasks]);
  useEffect(() => {
    const activeProjectId = tasks.find(t => t.id === active)?.projectId;
    cacheWorkspace({ groups, activeProjectId, projects: projects.map(({ activeThreadId, ...project }) => ({
      project, activeThreadId,
    })) }, localStorage);
  }, [groups, projects, active, tasks]);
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
  const [windowWidth, setWindowWidth] = useState(innerWidth);
  const compact = windowWidth <= compactWidth;
  const [wideNav, setWideNav] = useState(() => localStorage.getItem("music-sidebar-open") !== "false");
  const [compactNav, setCompactNav] = useState(false);
  const nav = compact ? compactNav : wideNav;
  const navToggle = useRef<HTMLButtonElement>(null);
  const studioToggle = useRef<HTMLButtonElement>(null);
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
    [rawSync, setSync] = useState<SyncState>();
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
    updateQueue(id, recoveredQueue);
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
  const project = projects.find(p => p.id === task.projectId)!;
  const [candidateOwners, setCandidateOwners] = useState<Record<string, CandidateOwner | undefined>>({});
  const [syncOwner, setSyncOwner] = useState("");
  const initialAccess = useRef(initial.active);
  const sync = syncOwner === task.id ? rawSync : undefined;
  const candidateIsForeign = !!candidateOwners[task.projectId] && candidateOwners[task.projectId]?.ownerThreadId !== task.id;
  const anotherThreadRunning = tasks.some(t => t.id !== task.id && t.projectId === task.projectId &&
    (turns.current.has(t.id) || detachedTurns.current.has(t.id)));
  const readOnlyReason = candidateIsForeign ? "只读 · 此作品的候选由另一条对话持有。" :
    anotherThreadRunning ? "只读 · 此作品的另一条对话正在运行。" :
    project.archived ? "只读 · 此作品已归档。" : task.sealedRecovery ? "只读 · 已在新对话续作。" : undefined;
  const viewArchived = !!(task.archived || project.archived);
  const writeBlocked = !!(readOnlyReason || viewArchived || locked || syncOwner !== task.id);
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
    const taskId = task.projectId;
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
    const h=navigation.current, i=destination(direction);if(i<0)return;void selectConversation(h.ids[i], () => { h.index = i; })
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
    const eventThread = (projectId: string, turnId?: string) => workspaceRef.current.tasks.find(t =>
      t.projectId === projectId && (turnId ? turns.current.get(t.id)?.turnId === turnId : t.id === activeId.current))?.id;
    const notify = (projectId: string, details?: LockConflict) => {
      const id = eventThread(projectId);
      if (id) setConflicts(previous => ({ ...previous, [id]: details ?? null }));
    };
    const offLock = window.desktop.onLockConflict(notify);
    const offDelta = window.desktop.onChatDelta((projectId, text, turnId) => {
      const id = eventThread(projectId, turnId);
      if (!id) return;
      const turn = turns.current.get(id);
      if (turn?.turnId === turnId) {
        turn.text += text;
        const renderedText = turn.text;
        setDeltaByTask((all) => ({ ...all, [id]: renderedText }));
      }
    });
    const offThinking = window.desktop.onChatThinking((projectId, text, turnId) => {
      const id = eventThread(projectId, turnId);
      if (!id) return;
      const current = turns.current.get(id);
      if (current?.turnId !== turnId) return;
      current.thinking += text;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offTool = window.desktop.onChatTool((projectId, event) => {
      const id = eventThread(projectId, event.turnId);
      if (!id) return;
      const current = turns.current.get(id);
      if (!current || event.turnId && event.turnId !== current.turnId) return;
      if (event.errorCode === "locked_scope" || event.errorCode === "locked_scope_violation")
        setConflicts(previous => ({ ...previous, [id]: event.lockConflict ?? null }));
      const tools = current.tools.slice();
      const index = tools.findIndex((t) => t.callId === event.callId);
      if (index < 0) tools.push(event);
      else tools[index] = event;
      current.tools = tools;
      setActivityByTask((all) => ({ ...all, [id]: { ...current } }));
    });
    const offProgress = window.desktop.onChatProgress((projectId, turnId, event) => {
      const id = eventThread(projectId, turnId);
      if (!id) return;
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
    const target = workspaceRef.current.tasks.find(t => t.id === id);
    const project = workspaceRef.current.projects.find(p => p.id === target?.projectId);
    if (project && project.projectName !== name && !project.archived) {
      void window.desktop.updateWorkspaceProject(project.id, { projectName: name })
        .then(() => setWorkspace(w => ({
          ...w, projects: w.projects.map(p => p.id === project.id ? { ...p, projectName: name } : p),
        })), error => guide(String(error)));
    }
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
    if (exampleToPlay.current !== task.projectId) exampleToPlay.current = null;
    requestPlay(undefined);
    guide("");
    setModel(false);
    setDock(undefined);
    const recover = (id: string, state: SyncState) => {
      const card = state.candidateOwner && state.candidateOwner.ownerThreadId !== id ? undefined : state.vocalCandidate;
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
    const off = window.desktop.onSyncState((projectId, s) => {
      setCandidateOwners(all => ({ ...all, [projectId]: s.candidateOwner }));
      const id = s.threadId ?? workspaceRef.current.projects.find(p => p.id === projectId)?.activeThreadId;
      if (!id || !workspaceRef.current.tasks.some(t => t.id === id && t.projectId === projectId)) return;
      if (id === task.id && !viewArchived) {
        setSyncOwner(id);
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
      .syncState(task.projectId)
      .then((s) => {
        if (live && initialAccess.current === task.id) {
          initialAccess.current = "";
          // A reopened session may have finished publishing a continuation.
          const id = s.threadId ?? task.id;
          void window.desktop.accessThread(task.projectId, id).then(manifest => {
            if (live && activeId.current === task.id) setWorkspace(w => mergeManifest(w, manifest, id));
          }).catch(error => { if (live) guide(String(error)); });
          if (id !== task.id) return;
        }
        if (live && !received) {
          setCandidateOwners(all => ({ ...all, [task.projectId]: s.candidateOwner }));
          setSyncOwner(task.id);
          setSync(viewArchived ? undefined : s);
          if (!viewArchived) recover(task.id, s);
        }
      })
      .catch((e) => {
        if (live) guide(String(e));
      });
    return () => {
      live = false;
      off();
    };
  }, [task.id, viewArchived]);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = window.desktop.onTracksChanged((id) => {
      if (id !== task.projectId) return;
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
      .summary(task.projectId)
      .then((s) => {
        if (live) {
          if (exampleToPlay.current === task.projectId) {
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
    if (exampleToPlay.current === task.projectId) exampleToPlay.current = null;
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
      if (writeBlocked) throw Error("当前对话为只读。");
      if (candidateBinding) throw Error("请在对话中先采纳或放弃修音候选。");
      const result = await window.desktop.edit(threadAddress(task), context.trackId, "vocal_patch", input, context.revision);
      if (highlightedTarget && result.revision > context.revision) clearVocalHighlight();
      return result;
    },
    onClose: closeVocalEditor,
  };
  function openVersionHistory(target?: VersionTarget) {
    commandPlayer.current?.pause();
    setAudioByTask(all => ({ ...all, [task.id]: null }));
    if (exampleToPlay.current === task.projectId) exampleToPlay.current = null;
    requestPlay(undefined);
    setVersionPanel({ id: task.id, target });
  }
  useEffect(
    () =>
      window.desktop.onAudio((id, url) => {
        const thread = workspaceRef.current.tasks.find(t => t.projectId === id &&
          (turns.current.has(t.id) || t.id === activeId.current));
        if (thread && thread.id !== versionPanel?.id) setAudioByTask((all) => ({ ...all, [thread.id]: url }));
      }),
    [versionPanel?.id],
  );
  useEffect(() => {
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
  const activeEditorScope = arranging && editorScope?.id === task.projectId ? editorScope : undefined;
  const editorRange = activeEditorScope?.selection.bar_range;
  const needsEditorTrack = task.chatMode !== "ask" && !activeEditorScope && isSelectedGainTarget(gainTarget(draft)?.[1]);
  const creationMode = task.creationMode ?? "direct";
  const interactionMode = task.chatMode === "ask" ? "ask" : creationMode;
  const activeSummary = summaryOwner.current === task.id ? summary : undefined;
  const currentRevision = sync?.revision ?? activeSummary?.revision;
  const [liveAssets, setLiveAssets] = useState<{ threadId: string; status?: LiveAssetStatus }>();
  const assetStatus = liveAssets?.threadId === task.id ? liveAssets.status : undefined;
  useEffect(() => {
    if (workspaceView === "studio" || viewArchived || syncOwner !== task.id) return;
    let live = true;
    let request = 0;
    const refresh = () => {
      const read = ++request;
      void window.desktop.liveAssetStatus(task.projectId).then(status => {
        if (live && read === request) setLiveAssets({ threadId: task.id, status });
      }, () => {
        if (live && read === request) setLiveAssets({ threadId: task.id });
      });
    };
    const onChanged = (id: string) => { if (id === task.projectId) refresh(); };
    const offAssets = window.desktop.onLiveAssetsChanged(onChanged);
    const offSounds = window.desktop.onSoundsChanged(onChanged);
    window.addEventListener("focus", refresh);
    refresh();
    return () => {
      live = false;
      offAssets();
      offSounds();
      window.removeEventListener("focus", refresh);
    };
  }, [task.id, syncOwner, viewArchived, workspaceView, generation, currentRevision,
    sync?.candidateOwner?.ownerThreadId, sync?.vocalCandidate?.state, sync?.pendingMix?.txn_id]);
  const [hostCard, setHostCard] = useState<HostCard>();
  const settlingHostAction = useRef<HostActionProposal>(undefined);
  const currentHostCard = hostCard?.proposal.threadId === task.id && hostCard.proposal.projectId === task.projectId ? hostCard : undefined;
  const hostProposal = currentHostCard?.phase === "pending" ? currentHostCard.proposal : undefined;
  const hostActionBusy = currentHostCard?.phase === "confirming" || currentHostCard?.phase === "dismissing";
  const invalidateHostCard = useCallback((token?: string) => {
    setHostCard(card => card?.phase === "pending" && (!token || card.proposal.token === token)
      ? { ...card, phase: "done", message: expiredHostAction, failed: true } : card);
  }, []);
  useEffect(() => window.desktop.onHostAction(proposal => {
    if (!proposal) return invalidateHostCard();
    if (activeId.current === proposal.threadId) setHostCard({ proposal, phase: "pending" });
  }), [invalidateHostCard]);
  useEffect(() => {
    if (!hostProposal) return;
    if (sync?.diskReopenRequired || (currentRevision !== undefined && currentRevision !== hostProposal.revision)) {
      invalidateHostCard(hostProposal.token);
      return;
    }
    const timer = setTimeout(() => invalidateHostCard(hostProposal.token), Math.max(0, hostProposal.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [hostProposal, currentRevision, sync?.diskReopenRequired, invalidateHostCard]);
  const [styleState, setStyleState] = useState<StyleGuidance>();
  const [styleBusy, setStyleBusy] = useState(false);
  const styleVisit = useRef(0);
  const styleDisabled = !!(writeBlocked || task.chatMode === "ask" || sync?.diskReopenRequired);
  const styleGuide = currentGuidance(styleState, task.projectId, currentRevision, styleDisabled);
  function cancelStyle(id = task.projectId) {
    ++styleVisit.current;
    setStyleState(undefined);
    setStyleBusy(false);
    void window.desktop.command(id, { action: "cancel" }).catch(() => {});
  }
  useLayoutEffect(() => () => cancelStyle(task.projectId), [task.id]);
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
    if (settlingHostAction.current?.threadId === task.id) return;
    const blueprint = composerSubmission?.blueprint;
    const text = prompt.trim();
    const message = blueprint ? compileBlueprintPrompt(blueprint.fields, text) : text;
    if (!message || writeBlocked || creating.current) return;
    if (!readOnly && Object.values(vocalCards[task.id] ?? {}).some(card => card.state === "pending")) {
      guide("请先采纳或放弃当前修音候选。");
      return;
    }
    const request = !readOnly && styleRequestFor(text);
    if (request) return guideStyle(request, text, !!composerSubmission);
    const referenceAction = styleGuide?.phase === "ready" && !readOnly &&
      styleGuide.skillId && mentionsReference(text, styleGuide.skillId) ? styleGuide.token : undefined;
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
      preferences: { creationMode: readOnly ? "direct" : mode, ptc, model: effectiveModel.current,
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
    if (writeBlocked || hostProposal || hostActionBusy || sync?.diskReopenRequired || sync?.pendingSaveTurnId || sync?.pendingMix ||
        turns.current.has(task.id) || detachedTurns.current.has(task.id) ||
        Object.values(vocalCards[task.id] ?? {}).some(card => card.state === "pending")) return;
    const next = task.queue?.find(item => !item.confirmSend && !item.steering);
    if (next && next.key !== task.queueEdit?.key) void runTurn(task, next, false);
  }, [task, writeBlocked, sync, pendingByTask, vocalCards, hostProposal, hostActionBusy]);

  function controllableTurnId(id: string) {
    const turn = turns.current.get(id);
    return turn ? (turn.cancellable ? turn.turnId : undefined) : detachedTurns.current.get(id);
  }
  function pause(id: string) {
    const turnId = controllableTurnId(id);
    if (!turnId) return;
    holdQueue(id);
    const thread = workspaceRef.current.tasks.find(t => t.id === id);
    if (!thread) return;
    void window.desktop.cancelChat(threadAddress(thread), turnId).catch((error) => guide(String(error)));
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
    if (writeBlocked) return;
    const id = task.id;
    const turnId = steerable(item);
    if (!turnId) {
      updateQueue(id, items => [{ ...item, confirmSend: false }, ...items.filter(q => q.key !== item.key)]);
      return;
    }
    updateQueue(id, items => items.map(q => q.key === item.key ? { ...q, confirmSend: true, steering: true } : q));
    const selection = item.selection ? "\n发送本次纠正时的选区：" + JSON.stringify(item.selection) : "";
    void window.desktop.steerChat(threadAddress(task), turnId, item.text + selection, item.preferences?.creationMode)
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
      const outcome = await window.desktop.retryChatSave(threadAddress(task), task.turnIds![index]);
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
  function recoverySource(index: number): RecoverySource | undefined {
    const request = task.messages[index];
    const turnId = task.turnIds?.[index];
    if (!request || !turnId) return;
    if (sync?.recoveryTurnId ? turnId !== sync.recoveryTurnId :
        index !== task.messages.length - 1 && turnId !== sync?.lastCommittedTurnId) return;
    return { threadId: task.id, turnId, request, selection: task.selections?.[index] };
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
    const { id, projectId } = thread;
    if (id !== activeId.current || writeBlocked || settlingHostAction.current?.threadId === id || creating.current || turns.current.has(id) || detachedTurns.current.has(id)) return;
    const address = threadAddress(thread);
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
      creationMode: item.readOnly || thread.chatMode === "ask" ? "direct" : item.preferences?.creationMode ?? "direct",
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
    setTasks(append);
    try {
      // Commit the turn ID before the backend can publish its outcome.
      await persistThread(append([thread])[0]);
      if (request || message.startsWith("/")) {
        const result = !request && message === "/compact" ? await window.desktop.compactChat(address,item.preferences?.model)
          : await window.desktop.command(address, request ?? message, running.readOnly);
        if (typeof result === "string") save(result);
        else {
          save(result.message);
          if (activeId.current === id && visit === styleVisit.current && result.taskId === projectId) {
            const skeletonDraft = styleSkeletonForReply(result, submittedDraft);
            setStyleState(result.phase === "done" ? undefined : { ...result, skeletonDraft });
            if (result.skillId) void window.desktop.skills.list(projectId).then(list => {
              if (activeId.current === id && visit === styleVisit.current) setSkills(list);
            }).catch(() => {});
          }
        }
      } else {
        const reply = await window.desktop.chat(address, message, style, running.turnId, item.selection, running.readOnly,
          { ...item.preferences, creationMode: running.creationMode, referenceAction });
        if (typeof reply !== "string") {
          const settledAfter = await window.desktop.syncState(address).catch(() => undefined);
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

        const after = await window.desktop.syncState(address).catch(() => undefined);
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
              taskId: projectId,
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
      if (referenceAction && visit === styleVisit.current) cancelStyle(projectId);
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
  const newChatFromShortcut = useEffectEvent(() => { void newChat(project.groupId); });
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
        if((event.key.toLowerCase()==="n" && !event.shiftKey) || event.shiftKey && event.key.toLowerCase()==="o"){event.preventDefault();newChatFromShortcut();return}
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
  function resetContext() {
    void window.desktop
      .resetChat(threadAddress(task))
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
  function focusComposer() { requestAnimationFrame(() => composer.current?.focus()); }
  function focusSidebarEntry(selector: string) {
    requestAnimationFrame(() => {
      const target = sidebar.current?.querySelector<HTMLElement>(selector);
      if (target?.getClientRects().length) target.focus();
      else navToggle.current?.focus();
    });
  }
  async function manage(action: () => Promise<void>) {
    if (creating.current) return;
    creating.current = true;
    setManaging(true);
    try { await action(); }
    catch (error) { guide(String(error)); }
    finally { creating.current = false; setManaging(false); }
  }
  function applyThreadView(view: ThreadView) {
    const id = view.activeThreadId;
    summaryOwner.current = id;
    setSummary(view.projectSnapshot);
    setSyncOwner(id);
    setSync(view.syncState);
    setCandidateOwners(all => ({ ...all, [view.project.id]: view.syncState.candidateOwner }));
    setWorkspace(w => mergeManifest(w, view, id));
  }
  function revealChat() {
    if (compact) { setNav(false, false); showChat(); }
    focusComposer();
  }
  async function selectConversation(id: string, onSelected?: () => void) {
    const thread = workspaceRef.current.tasks.find(t => t.id === id);
    if (!thread) return;
    await manage(async () => {
      await persistThread(task);
      setHistoryPreview(undefined);
      chooseTarget(undefined);
      if (thread.archived) {
        const manifest = await window.desktop.accessThread(thread.projectId, id);
        setWorkspace(w => mergeManifest(w, manifest, id));
      } else {
        applyThreadView(await window.desktop.switchThread(thread.projectId, id));
      }
      onSelected?.();
      revealChat();
    });
  }
  function selectProject(entry: ProjectEntry) {
    void selectConversation(entry.activeThreadId);
  }
  async function openManifest(manifest: ThreadManifest) {
    applyThreadView(await window.desktop.switchThread(manifest.project.id, manifest.activeThreadId));
  }
  async function createInGroup(groupId: string, title?: string) {
    const id = groupId.startsWith("folder-") ? await window.desktop.newFolderChat(task.projectId, groupId) : crypto.randomUUID();
    return window.desktop.initWorkspaceProject(id, groupId, title);
  }
  async function newChat(groupId: string) {
    await manage(async () => {
      await persistThread(task);
      const thread = tasks.find(t => t.projectId === task.projectId);
      // Reuse the initial blank workbench when it has no content or arrangement.
      if (thread === task && project.groupId === groupId && !project.archived && !project.customTitle &&
          !task.messages.length && !task.draft && !task.queue?.length && !task.blueprintRecovery?.length &&
          !task.blueprintEnabled && activeSummary && !activeSummary.tracks.length) {
        revealChat();
        return;
      }
      await openManifest(await createInGroup(groupId));
      revealChat();
    });
  }
  async function openProject(example = false) {
    await manage(async () => {
      await persistThread(task);
      const imported = example ? await window.desktop.openExample(task.projectId) : await window.desktop.importProject(task.projectId);
      if (!imported) return;
      await openManifest(await window.desktop.initWorkspaceProject(imported.id, project.groupId, imported.title));
      if (example) {
        exampleToPlay.current = imported.id;
        openStudio();
      }
      if (compact) setNav(false);
    });
  }
  async function createGroup(fromFolder = false) {
    await manage(async () => {
      const group = fromFolder ? await window.desktop.pickProjectFolder(task.projectId)
        : { id: crypto.randomUUID(), title: projectName.trim() };
      if (!group?.title) return;
      const saved = await window.desktop.saveGroup(group);
      setWorkspace(w => ({ ...w, groups: saved }));
      if (fromFolder) {
        const existing = projects.find(p => p.groupId === group.id && !p.archived);
        if (existing) applyThreadView(await window.desktop.switchThread(existing.id, existing.activeThreadId));
        else await openManifest(await createInGroup(group.id));
      }
      projectDialog.current?.close();
      revealChat();
    });
  }
  function saveGroup(group: Group) {
    void manage(async () => {
      const saved = await window.desktop.saveGroup(group);
      setWorkspace(w => ({ ...w, groups: saved }));
    });
  }
  function deleteGroup(group: Group) {
    if (!window.confirm(`删除分组「${group.title}」？组内作品将移回默认分组。`)) return;
    void manage(async () => {
      const saved = await window.desktop.deleteGroup(group.id);
      setWorkspace(w => ({
        ...w, groups: saved,
        projects: w.projects.map(p => p.groupId === group.id ? { ...p, groupId: defaultGroup.id } : p),
      }));
    });
  }
  function updateProject(entry: ProjectEntry, patch: Partial<Omit<Project, "id">>) {
    void manage(async () => {
      const manifest = await window.desktop.updateWorkspaceProject(entry.id, patch);
      setWorkspace(w => mergeManifest(w, manifest));
    });
  }
  function projectBusy(id: string) {
    return !!candidateOwners[id] || tasks.some(t => t.projectId === id &&
      (turns.current.has(t.id) || detachedTurns.current.has(t.id)));
  }
  function askDeleteProject(entry: ProjectEntry) {
    if (projectBusy(entry.id) || !window.confirm(`永久删除作品「${projectLabel(entry)}」及其全部对话和工程文件？`)) return;
    setDeleteConfirmation("");
    confirmProjectDeletion(entry);
  }
  async function deleteProject() {
    const target = deletingProject;
    if (!target || deleteConfirmation !== target.id || projectBusy(target.id)) return;
    await manage(async () => {
      for (const thread of tasks.filter(t => t.projectId === target.id)) await persistThread(thread);
      const replace = target.id === task.projectId;
      const next = projects.find(p => p.id !== target.id && !p.archived);
      const fallback = replace && !next ? await createInGroup(defaultGroup.id) : undefined;
      await window.desktop.deleteProject({ projectId: target.id, confirmDeleteProject: true });
      removeAuditionNotes(target.id);
      setWorkspace(w => {
        const remaining = {
          ...w,
          projects: w.projects.filter(p => p.id !== target.id),
          tasks: w.tasks.filter(t => t.projectId !== target.id),
          active: replace ? (next?.activeThreadId ?? fallback!.activeThreadId) : w.active,
        };
        return fallback ? mergeManifest(remaining, fallback) : remaining;
      });
      deleteDialog.current?.close();
      if (replace && next) applyThreadView(await window.desktop.switchThread(next.id, next.activeThreadId));
      if (fallback) await openManifest(fallback);
    });
  }
  function retryUnavailable() {
    void manage(async () => {
      const stored = await window.desktop.listWorkspace();
      setWorkspace(w => {
        let next = { ...w, unavailable: stored.unavailable };
        for (const manifest of stored.projects)
          if (w.unavailable.includes(manifest.project.id)) next = mergeManifest(next, manifest);
        return next;
      });
    });
  }
  function forkProject(entry: ProjectEntry) {
    void manage(async () => {
      for (const thread of tasks.filter(t => t.projectId === entry.id)) await persistThread(thread);
      const { id } = await window.desktop.forkProject(entry.id);
      const workspace = await window.desktop.listWorkspace();
      const manifest = workspace.projects.find(m => m.project.id === id);
      if (!manifest) throw Error("副本已保存，暂时无法打开。");
      await openManifest(manifest);
      revealChat();
    });
  }
  function newThread() {
    void manage(async () => {
      await persistThread(task);
      applyThreadView(await window.desktop.createThread(task.projectId));
      revealChat();
    });
  }
  function renameThread(title: string) {
    void manage(async () => {
      const manifest = await window.desktop.renameThread(task.projectId, task.id, title);
      setWorkspace(w => mergeManifest(w, manifest));
    });
  }
  function changeThread(thread: Task, action: "archive" | "restore" | "delete") {
    if (action === "delete" && !window.confirm(`删除对话「${threadLabel(thread)}」？作品文件会保留。`)) return;
    void manage(async () => {
      await persistThread(thread);
      const invoke = action === "delete" ? window.desktop.deleteThread :
        action === "archive" ? window.desktop.archiveThread : window.desktop.restoreThread;
      const manifest = await invoke(thread.projectId, thread.id);
      setWorkspace(w => mergeManifest(w, manifest, thread.id === w.active && action !== "restore"
        ? manifest.activeThreadId : w.active));
      if (thread.id === task.id || action === "restore") {
        applyThreadView(await window.desktop.switchThread(thread.projectId,
          action === "restore" ? thread.id : manifest.activeThreadId));
      }
    });
  }
  async function continueRecovery(source: import("./desktop-types").RecoveryConfirmation) {
    if (creating.current || writeBlocked || activeId.current !== task.id) throw Error("pending_project_work");
    creating.current = true;
    setManaging(true);
    try {
      await persistThread(task);
      const view = await window.desktop.verifyAndContinueInNewThread(task.projectId, source);
      applyThreadView(view);
      revealChat();
    } finally {
      creating.current = false;
      setManaging(false);
    }
  }
  function renameField(
    id: string,
    name: string,
    rename: (value: string) => void,
  ) {
    const finish = () => {
      setRenaming("");
      const escaped = CSS.escape(id);
      focusSidebarEntry(`.thread-row[data-project-id="${escaped}"] .task-link, [data-group-id="${escaped}"] .project-heading > button`);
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
  function projectRow(entry: ProjectEntry) {
    const title = projectLabel(entry);
    const members = tasks.filter(t => t.projectId === entry.id);
    const running = members.find(t => controllableTurnId(t.id));
    const active = task.projectId === entry.id;
    return <div key={entry.id} className="thread-row" data-project-id={entry.id}
      draggable={!locked && !entry.archived && renaming !== entry.id}
      onDragStart={event => {
        dragProject(entry.id);
        event.dataTransfer.effectAllowed = "move";
        event.dataTransfer.setData("text/plain", entry.id);
      }}
      onDragEnd={() => { dragProject(undefined); highlightGroup(undefined); }}>
      {renaming === entry.id ? renameField(entry.id, title, value => updateProject(entry, { title: value, customTitle: true })) :
        <button className="task-link" aria-current={active ? "page" : undefined} disabled={locked}
          title={title} onClick={() => selectProject(entry)}
          onDoubleClick={() => setRenaming(entry.id)}>
          <Icon name="compose"/><span>{title}</span>
          {members.some(t => pendingByTask[t.id] || detachedTurns.current.has(t.id)) && <i className="working-pulse" aria-label="生成中"/>}
          {!active && members.some(t => unreadDoneByTask[t.id]) && <i className="unread-dot" aria-label="有新回复"/>}
        </button>}
      {running && running.id !== task.id && <button className="chat-stop" onClick={() => pause(running.id)}>停止对话</button>}
      {listen.stop(entry.id)}
      <details className="thread-menu"><summary aria-label={title + " 作品操作"}><Icon name="more" size={16}/></summary>
        <div onClick={event => { event.currentTarget.closest("details")!.open = false; }}>
          {entry.archived ? <button disabled={locked} onClick={() => updateProject(entry, { archived: false })}>恢复作品</button> : <>
            <button disabled={locked} onClick={() => updateProject(entry, { pinned: !entry.pinned })}>{entry.pinned ? "取消置顶" : "置顶"}</button>
            <button disabled={locked} onClick={() => setRenaming(entry.id)}>重命名作品</button>
            <button disabled={locked || projectBusy(entry.id)} onClick={() => forkProject(entry)}>派生作品</button>
            <button disabled={locked || projectBusy(entry.id)} onClick={() => updateProject(entry, { archived: true })}>归档作品</button>
          </>}
          <button disabled={locked || projectBusy(entry.id)} onClick={() => askDeleteProject(entry)}>永久删除作品</button>
        </div>
      </details>
    </div>;
  }
  const activeTitle = threadLabel(task);
  const songTitle = projectTitle(activeSummary?.name);
  const conflict = Object.hasOwn(conflicts, task.id) ? lockGuidance(conflicts[task.id] ?? undefined, activeSummary) : undefined;
  const dismissConflict = () => setConflicts(previous => {
    const { [task.id]: _, ...rest } = previous;
    return rest;
  });
  const blocked = !!(writeBlocked || pending || detachedTurn || sync?.diskReopenRequired);
  const listen = useListen(task.projectId, task.modelPick, activeSummary, blocked);
  // Sync events precede the debounced summary refresh after manual edits.
  const mixHead = activeSummary && (sync?.revision ?? 0) <= activeSummary.revision ? activeSummary : undefined;
  const rollbackLock = useRef(false);
  const [rollingBackMix, setRollingBackMix] = useState(false);
  const [rollbackError, setRollbackError] = useState<{ taskId: string; group: string; message: string }>();
  const mix = useMixOptimization(task.projectId, task.id, task.modelPick, mixHead,
    blocked || rollingBackMix || hostActionBusy, candidateIsForeign ? undefined : sync?.pendingMix);
  async function settleHostAction(confirm: boolean) {
    if (!hostProposal || settlingHostAction.current?.token === hostProposal.token || (confirm && (blocked || interactionMode === "ask" ||
        currentRevision !== hostProposal.revision || Date.now() >= hostProposal.expiresAt))) return;
    const { token } = hostProposal;
    settlingHostAction.current = hostProposal;
    const update = (card: HostCard) => setHostCard(current => current?.proposal.token === token ? card : current);
    update({ proposal: hostProposal, phase: confirm ? "confirming" : "dismissing" });
    try {
      if (confirm) {
        const result = await window.desktop.confirmHostAction(token);
        if (result.mix) mix.receiveHostMix(result.mix);
        update({ proposal: hostProposal, phase: "done", message: result.message,
          needsInput: result.status === "needs_input", reference: !!result.asset });
      } else {
        await window.desktop.dismissHostAction(token);
        update({ proposal: hostProposal, phase: "done", message: "已取消提议。" });
      }
    } catch (error) {
      const message = String(error);
      update({ proposal: hostProposal, phase: "done", failed: true,
        message: /提议已过期|会话已关闭/.test(message) ? expiredHostAction :
          message.includes("模型连接已变更") ? "模型连接已变更，请重新发起。" :
            "操作未完成，请核对工程后重新发起。" });
    } finally {
      if (settlingHostAction.current?.token === token) settlingHostAction.current = undefined;
      if (activeId.current === hostProposal.threadId) bump(n => n + 1);
    }
  }
  function changeInteractionMode(mode: keyof typeof interactionModes) {
    if (mode === "ask") {
      if (hostProposal) void settleHostAction(false);
      patch({ chatMode: "ask" });
    } else patch({ chatMode: "edit", creationMode: mode });
  }
  function insertComposerText(text: string) {
    patch({ draft: [task.draft.trimEnd(), text].filter(Boolean).join("\n\n") });
    setHistoryPreview(undefined);
    setPopup(false);
    setMentionPopup(false);
    requestAnimationFrame(() => {
      const input = composer.current;
      if (activeId.current !== task.id || !input) return;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    });
  }
  const committedMix = mix.result?.state === "COMMITTED" ? mix.result : undefined;
  const mixGroup = committedMix?.group_id;
  const history = mixHead?.edit_history;
  const canRollbackMix = !!mixGroup && mixHead?.revision === committedMix?.revision && history?.undo_group_id === mixGroup;
  const mixRolledBack = !!mixGroup && (history?.redo_group_ids?.includes(mixGroup) || history?.redo_group_id === mixGroup);
  const rollbackBlocked = writeBlocked || mix.busy || mix.pending || !!sync?.activeTurnId || !!sync?.pendingSaveTurnId;
  async function rollbackMix() {
    if (!canRollbackMix || rollbackBlocked || rollbackLock.current || !mixGroup || !mixHead) return;
    rollbackLock.current = true;
    setRollingBackMix(true);
    setRollbackError(undefined);
    const id = task.id;
    try {
      await window.desktop.edit(threadAddress(task), "", "undo", [], mixHead.revision, mixGroup);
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
  const modelControls = <ModelSettings key={task.id} settingsRef={modelSettings} id={task.projectId} archived={viewArchived}
    pick={task.modelPick} choose={modelPick=>patch({modelPick})} effective={p=>{effectiveModel.current=p}}
    onChanged={ready=>{setModel(ready);if(ready)guide("")}}
    prefs={{...listen.preferences,ptc,setPtc,notifySound,setNotifySound,notifyDesktop,setNotifyDesktop,skills,onSkillsChange:setSkills,style:replyStyle,setStyle:setReplyStyle}}/>;
  const songControls = <SongBar key={`song-${task.id}`} id={task.projectId} summary={activeSummary} title={songTitle}
    disabled={blocked || locked || !!sync?.pendingSaveTurnId}
    frozen={!!sync?.invariants?.lockedScopes.some(lock => lock.target === "all")}
    refresh={() => bump(n => n + 1)} openHistory={() => openVersionHistory()}/>;
  const returnToChat = compact && workspaceView === "studio";
  const canStop = !!(detachedTurn || (pending && turns.current.get(task.id)?.cancellable));
  const willQueue = !!(pending || detachedTurn || task.queue?.length);
  return (
    <main className="desktop-shell" data-project-id={task.projectId} data-thread-id={task.id} data-workspace-view={workspaceView} data-compact={compact}
      style={{ paddingRight: frameInset }}>
      {listen.dialog}
      {optimization.dialog}
      {versionPanelOpen && <VersionHistory key={task.id} id={task.projectId} target={versionPanel.target}
        summary={activeSummary} revision={currentRevision} generation={generation}
        mixPending={optimization.pending}
        restoreBlocked={readOnlyReason ?? (task.archived ? "请先恢复对话。" : undefined) ?? (sync?.diskReopenRequired ? "请重新打开工程后再恢复版本。" :
          pending || detachedTurn || sync?.activeTurnId || sync?.pendingSaveTurnId ? "请先结束对话并保存当前工程。" : undefined)}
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
        tasks={tasks.map(t => ({ ...t, title: threadLabel(t) }))}
        projects={projects.map(p => ({ ...p, title: projectLabel(p) }))} groups={groups}
        select={id => void selectConversation(id)} close={closeSearch}/>}
      {/* Arranger keyboard handling uses this container. */}
      <div className="window-bar">
        <button ref={navToggle} className="corner-control sidebar-toggle" type="button"
          title="项目导航 (Ctrl/⌘+B)" aria-label="展开或收起侧栏"
          aria-controls="project-sidebar" aria-expanded={nav} aria-keyshortcuts="Control+B Meta+B"
          onClick={() => setNav(!nav)}><Icon name="panels"/></button>
        <button ref={studioToggle} className="corner-control pane-toggle" type="button"
          title={returnToChat ? "返回对话" : "编曲时间线"}
          aria-label={compact ? (returnToChat ? "返回对话" : "编曲台") : "展开或收起编曲台"}
          aria-expanded={compact ? undefined : arranging} aria-keyshortcuts="Control+Shift+E Meta+Shift+E"
          onClick={() => {
            if (compact && nav) setNav(false, false);
            toggleStudio();
          }}><Icon name={returnToChat ? "back" : "arrange"}/><span>{returnToChat ? "对话" : "编曲台"}</span></button>
      </div>
      {viewArchived && modelControls}
      <dialog className="new-project-dialog" aria-label="新建分组" ref={projectDialog}>
        <form onSubmit={e=>{e.preventDefault();void createGroup()}}>
          <h2>新建分组</h2><p>把相关曲目收在一起，每首曲目拥有独立的工程和对话。</p>
          <label>分组名称<input autoFocus maxLength={100} placeholder="例如：冬日组曲" value={projectName} onChange={e=>nameProject(e.target.value)}/></label>
          <button type="button" onClick={()=>void createGroup(true)}>选择项目文件夹…</button>
          <footer><button type="button" onClick={()=>projectDialog.current?.close()}>取消</button>
          <button className="primary" disabled={!projectName.trim()}>创建分组</button></footer>
        </form>
      </dialog>
      {deletingProject && <dialog className="new-project-dialog" ref={deleteDialog} aria-label="永久删除作品"
        onClose={() => confirmProjectDeletion(undefined)}>
        <form onSubmit={event => { event.preventDefault(); void deleteProject(); }}>
          <h2>永久删除「{projectLabel(deletingProject)}」</h2>
          <label>输入作品 ID 确认删除 <code>{deletingProject.id}</code>
            <input autoFocus autoComplete="off" value={deleteConfirmation} onChange={e => setDeleteConfirmation(e.target.value)}/></label>
          <footer><button type="button" disabled={locked} onClick={() => deleteDialog.current?.close()}>取消</button>
            <button disabled={locked || deleteConfirmation !== deletingProject.id}>永久删除作品</button></footer>
        </form>
      </dialog>}
      {compact && nav && <div className="sidebar-backdrop" aria-hidden="true" onClick={() => setNav(false)} />}
      <nav id="project-sidebar" className="project-sidebar" ref={sidebar} hidden={!nav}
        aria-label="项目导航" style={{ width: sidebarWidth }} onBlur={event => {
          if (compact && event.relatedTarget instanceof HTMLElement && event.relatedTarget !== navToggle.current &&
              !event.currentTarget.contains(event.relatedTarget) && !document.querySelector("dialog[open]")) setNav(false, false);
        }}>
        <div className="sidebar-actions">
          <button className="new-chat-action" disabled={locked} title="新建工程 (Ctrl/⌘+N)"
            onClick={() => void newChat(project.groupId)}><Icon name="compose"/>新建工程</button>
          <button className="open-project" disabled={locked} onClick={() => void openProject()} title="导入工程副本，保留原件">
            <Icon name="folder"/>打开工程
          </button>
          <button type="button" title="搜索对话 (Ctrl/⌘+K)" aria-haspopup="dialog"
            onClick={openSearch}><Icon name="search"/>搜索对话</button>
        </div>
        <div className="sidebar-projects">
          {projects.some(p => p.pinned && !p.archived) && <section className="pinned-list" aria-label="已置顶">
            <small>已置顶</small>{projects.filter(p => p.pinned && !p.archived).map(projectRow)}
          </section>}
          <div className="projects-label"><span>作品</span>
            <button aria-label="新建分组" title="新建分组" disabled={locked}
              onClick={() => { nameProject(""); projectDialog.current?.showModal(); }}><Icon name="plus" size={15}/></button>
          </div>
          <div className="project-list">
            {!!workspace.unavailable.length && <button type="button" className="open-example" disabled={locked}
              onClick={retryUnavailable}>{workspace.unavailable.length} 个作品暂不可用 · 重新连接后重试</button>}
            {window.desktop.showOfflineExample && <button type="button" className="open-example" disabled={locked}
              onClick={() => void openProject(true)} title="新建独立副本并试听《潮汐来信》">
              <Icon name="sound"/>打开离线示例工程</button>}
            {[...groups.filter(g => g.pinned), ...groups.filter(g => !g.pinned)].map(group =>
              <section key={group.id} className="project-folder" data-group-id={group.id}>
                <div className="project-heading" data-drop-position={dropGroup === group.id ? "inside" : undefined}
                  onDragOver={event => {
                    if (!draggedProject || locked) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                    highlightGroup(group.id);
                  }}
                  onDragLeave={event => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) highlightGroup(undefined);
                  }}
                  onDrop={event => {
                    event.preventDefault();
                    const entry = projects.find(p => p.id === draggedProject);
                    if (entry && entry.groupId !== group.id) updateProject(entry, { groupId: group.id });
                    dragProject(undefined);
                    highlightGroup(undefined);
                  }}>
                  {renaming === group.id ? renameField(group.id, group.title, title => saveGroup({ ...group, title })) :
                    <button aria-expanded={!group.collapsed} title={group.title}
                      onClick={() => saveGroup({ ...group, collapsed: !group.collapsed })}
                      onDoubleClick={() => setRenaming(group.id)} disabled={locked}>
                      <Icon name={group.collapsed ? "next" : "down"} size={12}/><Icon name="folder" size={14}/>
                      <span>{group.title}</span>
                      {group.pinned && <i className="pin-badge" aria-label="已置顶"><Icon name="pin" size={11}/></i>}
                    </button>}
                  <button className="folder-quick-new" aria-label={group.title + " · 新建曲目"} title="新建曲目" disabled={locked}
                    onClick={() => void newChat(group.id)}><Icon name="compose" size={14}/></button>
                  <details className="thread-menu folder-menu"><summary aria-label={group.title + " 分组操作"}><Icon name="more" size={14}/></summary>
                    <div onClick={event => { event.currentTarget.closest("details")!.open = false; }}>
                      <button disabled={locked} onClick={() => void newChat(group.id)}>在此分组新建曲目</button>
                      <button disabled={locked} onClick={() => saveGroup({ ...group, pinned: !group.pinned })}>
                        {group.pinned ? "取消置顶" : "置顶分组"}</button>
                      <button disabled={locked} onClick={() => setRenaming(group.id)}>重命名分组</button>
                      {group.id !== defaultGroup.id && <button disabled={locked} onClick={() => deleteGroup(group)}>删除分组</button>}
                    </div>
                  </details>
                </div>
                {!group.collapsed && projects.filter(p => p.groupId === group.id && !p.archived && !p.pinned).map(projectRow)}
              </section>)}
            {projects.some(p => p.archived) && <details>
              <summary>已归档作品</summary>
              {projects.filter(p => p.archived).map(projectRow)}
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
          <ThreadMenu key={task.projectId} active={task.id} title={activeTitle}
            threads={byLastAccess(tasks.filter(t => t.projectId === task.projectId)).map(t => ({
              id: t.id, title: threadLabel(t), archived: t.archived,
            }))}
            disabled={locked} projectArchived={!!project.archived} pending={projectBusy(task.projectId)}
            onSelect={id => void selectConversation(id)} onNew={newThread} onRename={renameThread}
            onAction={(id, action) => {
              const thread = tasks.find(t => t.id === id);
              if (thread) changeThread(thread, action);
            }}/>
          <RunPanel key={`run-${task.id}`} id={task.projectId} threadId={task.id} sync={sync} />
          <details className="thread-menu chat-menu" hidden={!task.messages.length}>
            <summary aria-label="聊天操作"><Icon name="more" size={16}/></summary>
            <div>
              <button
                disabled={writeBlocked || !!pending || !!task.queue?.length}
                onClick={(event) => {
                  event.currentTarget.closest("details")!.open = false;
                  send("/compact");
                }}
              >
                压缩上下文
              </button>
              <button
                disabled={
                  writeBlocked ||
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
        {readOnlyReason && <p className="thread-readonly" role="status">{readOnlyReason}</p>}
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
              const hasHostCard = !!currentHostCard && turnId === currentHostCard.proposal.turnId;
              const vocalCard = turnId ? vocalCardForTurn(vocalCards[task.id], task.projectId, task.id, turnId) : undefined;
              const turnActivity = live ? activeActivity : task.activity?.[i];
              const recovery = recoverySource(i);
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
                      disabled={viewArchived || locked}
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
                      {live && delta && !hasHostCard && <div className="streaming-reply"><Markdown text={delta} /></div>}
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
                              {!failure.resume && !task.sealedRecovery && <button disabled={writeBlocked || !!pending} onClick={() => {
                                if (failure.code === "history_save_pending") void retrySave(i);
                                else send(m, true, originalSelection(i), task.readOnlyTurns?.[i], task.creationModes?.[i] ?? "direct");
                              }}>{failure.code === "history_save_pending" ? "补存记录" : "重试"}</button>}
                              <button onClick={() => modelSettings.current?.open()}>模型设置</button>
                            </div>
                          </fieldset>
                        );
                      })()}
                      <div aria-live="polite">
                        {!live && !!task.replies?.[i] && !hasHostCard && <Markdown text={task.replies[i]} />}
                      </div>
                      {!live && vocalCard && <VocalRetuneComparison key={vocalCard.txn_id}
                        projectId={task.projectId} threadId={task.id} card={vocalCard} summary={activeSummary} blocked={blocked || locked}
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
                      {!live && recovery && (task.failures?.[i]?.resume || task.paused?.[i] || task.interrupted?.[i]) &&
                        <RecoveryCard key={recovery.turnId} id={task.projectId} source={recovery}
                          revision={currentRevision} sealed={task.sealedRecovery}
                          disabled={writeBlocked || !!pending || !!sync?.pendingSaveTurnId}
                          onContinue={continueRecovery}/>}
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
                            {!m.startsWith("/") && <button title="重新生成说明" aria-label="重新生成说明" disabled={writeBlocked || task.sealedRecovery} onClick={() => send(
                              "根据已完成的操作记录重新说明，不要修改工程。原请求：" + m.slice(0, 4000) + "\n当时的回复：" + (task.replies?.[i] ?? "").slice(0, 4000), false, originalSelection(i), true, task.creationModes?.[i] ?? "direct",
                            )}><Icon name="reset" size={15}/></button>}
                            <details className="thread-menu replay-menu"><summary aria-label="更多回复操作" title="更多回复操作"><Icon name="more" size={16}/></summary><div><button disabled={writeBlocked || task.sealedRecovery} onClick={e => {e.currentTarget.closest("details")!.open=false;send(m, false, originalSelection(i), task.readOnlyTurns?.[i], task.creationModes?.[i] ?? "direct")}}>再次执行原请求</button></div></details>
                          </>
                        )}
                      </div>}
                    </div>
                  </div>
                )}
              </div>;
            })
          )}
          {currentHostCard && <HostActionCard card={currentHostCard}
            tracks={activeSummary?.revision === currentHostCard.proposal.revision ? activeSummary.tracks : []}
            canConfirm={!blocked && interactionMode !== "ask" && currentRevision === currentHostCard.proposal.revision}
            onSettle={confirm => void settleHostAction(confirm)} onFollowUp={insertComposerText} onReference={openReference}/>}
          {(dock?.kind !== "mixer" || workspaceView === "chat") && <>
            {optimization.card()}
            {optimization.pending && <button type="button" className="chat-mix-review" onClick={() => {
              openStudio();
              toggleMixer(true);
            }}>在调音台试听 A/B</button>}
          </>}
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
        {!viewArchived && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              submitComposer();
            }}
          >
            <div className="composer-assets">
              <ul aria-label="现场资产">
                {([["参考", assetStatus?.reference], ["已学曲风", assetStatus?.styles],
                  ["待选录音", assetStatus?.takes], ["音源", assetStatus?.sounds]] as const).map(([label, available]) =>
                  <li key={label}>{label} {available === undefined ? "未核对" : available ? "有" : "无"}</li>)}
                <li>候选 {assetStatus ? assetCandidates[assetStatus.candidate] : "未核对"}</li>
              </ul>
              <details className="capability-catalog" key={task.id}>
                <summary>能力目录</summary>
                <div aria-label="填入草稿的口语示例" role="group">
                  {capabilityStarters.map(([label, prompt]) => <button key={label} type="button" title={prompt}
                    disabled={writeBlocked} onClick={event => {
                      event.currentTarget.closest("details")!.open = false;
                      insertComposerText(prompt);
                    }}>{label}</button>)}
                </div>
              </details>
            </div>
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
                {styleGuide.phase === "style" && <small>输入 /restyle 和目标风格，例如 /restyle 爵士摇摆</small>}
                {styleGuide.kind === "restyle" && (styleGuide.phase === "skeleton" || styleGuide.phase === "confirm") &&
                  <RestyleSkeletonEditor key={styleGuide.token} guide={styleGuide} disabled={locked || willQueue || !!sync?.pendingMix}
                    onVerify={(text, draft) => guideStyle({ action: "skeleton", token: styleGuide.token, text }, text, false, draft)}
                    onConfirm={() => guideStyle({ action: "confirm", token: styleGuide.token }, "/restyle 确认骨架并原位重编")}/>}
                {styleGuide.phase === "reference" && <>
                  <button type="button" onClick={e => openReference(e.currentTarget)}>选择参考曲并分析</button>
                  {styleGuide.asset && <button type="button" disabled={willQueue}
                    onClick={() => useReference(styleGuide.asset!)}>生成并用于本次创作</button>}
                </>}
                {styleGuide.phase === "ready" && styleGuide.skillId && <button type="button" disabled={willQueue}
                  onClick={() => submitComposer(["借鉴所选参考曲的风格写一首新歌。 $" + styleGuide.skillId, draft.trim()].filter(Boolean).join("\n"), null)}>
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
              <button type="button" disabled={writeBlocked || !!sync.activeTurnId}
                onClick={() => void window.desktop.reopen(threadAddress(task)).catch(e => guide(String(e)))}>重新打开并核对磁盘</button>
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
                  : interactionMode === "ask"
                    ? "问问编曲、混音或当前工程…"
                  : interactionMode === "guided"
                    ? "描述想听到的音乐，方向不清楚时可一起选，也可以直接开始…"
                    : "描述你想创作的音乐，输入 / 查看命令…"
              }
              value={draft}
              readOnly={writeBlocked}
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
              <button ref={blueprintTrigger} type="button" className="blueprint-toggle" title="创作蓝图（可选草稿）"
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
                    disabled={styleDisabled || locked || willQueue || hostActionBusy} onClick={() => {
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
              <label className="assistant-mode creation-mode-pill" data-creation-mode={interactionMode}>
                <Icon name={interactionMode === "ask" ? "shield" : "compose"} size={14}/>
                <span aria-hidden="true">{interactionModes[interactionMode]}</span>
                <Icon name="down" size={11}/>
                <select className="creation-mode" aria-label="对话模式" value={interactionMode} disabled={hostActionBusy}
                  onChange={e => changeInteractionMode(e.target.value as keyof typeof interactionModes)}>
                  {Object.entries(interactionModes).map(([value, label]) => <option value={value} key={value}>{label}</option>)}
                </select>
              </label>
              {task.vocalTask && <button type="button" className="assistant-mode" popoverTarget="composer-tools"
                aria-label={`已选功能：${vocalRetuneOption.label}`}>
                <Icon name="sound" size={14}/>{vocalRetuneOption.label}
              </button>}
              <SkillPopover
                skills={skills}
                onToggleProjectPin={async (skillId, pinned) => {
                  if (writeBlocked) return;
                  const target = skills.find(s => s.id === skillId);
                  const expected = target ? { source: target.source, bodySha256: target.bodySha256 } : undefined;
                  const next = await window.desktop.skills.setProjectPinned(
                    task.projectId,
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
                disabled={writeBlocked || hostActionBusy || !composerPrompt.trim()}
                aria-label="发送"
                title={willQueue ? "加入待发送队列" : "发送"}
              >
                <Icon name="arrow" size={16}/>
              </button>}
            </footer>
          </form>
        )}
      </section>
      {blueprintTask === task.id && !writeBlocked && <BlueprintModal initial={task.blueprint}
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
            {workspaceView === "studio" && readOnlyReason && <p className="thread-readonly" role="status">{readOnlyReason}</p>}
            <div className="studio-content" inert={writeBlocked}>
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
              id={task.projectId}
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
              exportFocusFallback={studioToggle}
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
                  id={task.projectId}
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
                  id={task.projectId}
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
            </div>
          </section>
        </>
      )}
    </main>
  );
}
async function loadWorkspace(): Promise<Workspace> {
  const legacy: { workspace?: string; tasks?: string } = {};
  try {
    legacy.workspace = localStorage.getItem(workspaceKey) ?? undefined;
    legacy.tasks = localStorage.getItem("music-tasks") ?? undefined;
  } catch {}
  const stored: ThreadWorkspace = await window.desktop.listWorkspace(
    legacy.workspace || legacy.tasks ? Object.fromEntries(Object.entries(legacy).filter(([, value]) => value !== undefined)) : undefined);
  let manifests = stored.projects;
  let selected = manifests.find(m => m.project.id === stored.activeProjectId);
  if (!selected) {
    selected = await window.desktop.initWorkspaceProject(crypto.randomUUID(), defaultGroup.id);
    manifests = [...manifests, selected];
  }
  let workspace: Workspace = { unavailable: stored.unavailable ?? [], groups: stored.groups, projects: [], tasks: [], active: selected.activeThreadId };
  for (const manifest of manifests) workspace = mergeManifest(workspace, manifest);
  return workspace;
}

function DesktopApp() {
  const [workspace, setWorkspace] = useState<Workspace>();
  const [error, setError] = useState("");
  function load() {
    setError("");
    void loadWorkspace().then(setWorkspace, e => setError(String(e)));
  }
  useEffect(load, []);
  return workspace ? <App initial={workspace}/> :
    <main className="desktop-shell"><p role={error ? "alert" : "status"}>{error || "正在打开工作区…"}</p>
      {error && <button onClick={load}>重试打开工作区</button>}</main>;
}

createRoot(document.getElementById("root")!).render(<DesktopApp />);
