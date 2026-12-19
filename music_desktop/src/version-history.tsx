import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { WorkbenchAudio } from "./arranger";
import type { Desktop, ProjectVersion, Summary, VersionList, VersionRestore } from "./desktop-types";
import { projectBars } from "./transport";

const pageSize = 30;
const kindLabels: Record<ProjectVersion["kind"], string> = {
  manual: "手动快照",
  "manual-edit": "手动编辑保留",
  chat: "对话写入",
  mix: "混音采纳",
  listen: "听审优化",
  protection: "回滚前保护",
  restore: "版本恢复",
  partial: "旧版局部快照",
};

export function projectTitle(...candidates: (string | null | undefined)[]) {
  return candidates.map(candidate => candidate?.trim())
    .find(title => title && title !== "我的创作" && title.toLowerCase() !== "untitled");
}

export function conversationLabel(title: string, firstMessage?: string, custom = false) {
  const label = projectTitle(title);
  if (custom) return label;
  if (label === "新创作" || label === "蓝图创作") return undefined;
  // Older workspaces used the first prompt or the free-text part of a blueprint as a label.
  if (firstMessage?.slice(0, 22).trim() === label) return undefined;
  if (firstMessage?.startsWith("创作蓝图\n\n") &&
      firstMessage.split("\n\n").slice(2).join("\n\n").slice(0, 22).trim() === label) return undefined;
  return label;
}

export type VersionTarget = { revision: number; turnId: string };
type VersionJump = VersionTarget | { id: string };

export function findVersion(page: VersionList, target: VersionJump) {
  if ("id" in target) return page.items.find(item => item.id === target.id);
  // Public revision numbers can repeat after a project is reopened.
  return page.items.find(item => item.kind === "chat" && item.revision === target.revision &&
    (item.turnId === target.turnId || item.messageId === target.turnId));
}

type LoadedVersions = VersionList & { offset: number };

export function appendVersionPage(previous: LoadedVersions | undefined, page: VersionList): LoadedVersions {
  const items = new Map(previous?.items.map(item => [item.id, item]));
  for (const item of page.items) items.set(item.id, item);
  return { ...page, items: [...items.values()], offset: (previous?.offset ?? 0) + page.items.length };
}

function resourceGuidance(entries: string) {
  const resources = [];
  if (/音频素材|missing_asset|audio asset/i.test(entries)) resources.push("请将缺失的音频文件放回工程原来的位置。");
  if (/SoundFont|音源|instrument_missing|missing_dependency/i.test(entries)) resources.push("请在「设置 → 音源库」安装或重连对应音源。");
  return resources.join("");
}

export function versionProblem(version: ProjectVersion) {
  if (version.kind === "partial") return {
    status: "仅供查看", reason: version.reason || "旧版局部快照不含完整工程，无法试听或恢复。",
  };
  if (!version.valid) return {
    status: "版本不可用", reason: version.reason || "版本记录或工程快照无法读取。",
  };
  if (version.missingAssets.length) {
    const resources = version.missingAssets.join("、");
    return { status: "缺少资源", reason: resources + "。" + resourceGuidance(resources) };
  }
}

const mixBlocked = "请先在调音台采纳或放弃当前混音候选，再恢复历史版本。";

export function versionError(cause: unknown, fallback: string) {
  const message = cause instanceof Error ? cause.message : String(cause);
  if (/采纳.*候选|采纳或放弃混音|active.mix/i.test(message)) return mixBlocked;
  if (/工程已恢复，音乐记忆同步未完成/.test(message)) {
    return "工程已恢复并保留了保护版本。请重新打开工程核对段落、和弦和调性。";
  }
  if (/stale_expected_revision|工程已更新|工程或音源已修改/.test(message)) return "工程已更新，请核对当前版本后重试。";
  if (/缺少资源/.test(message)) {
    const detail = message.match(/版本缺少资源，请先找回(.+)/)?.[1];
    if (detail) return "缺少资源：" + detail + "。" + resourceGuidance(detail);
    return "请找回工程引用的音频文件，或在「设置 → 音源库」重连音源后重试。";
  }
  if (/无法读取此版本/.test(message)) return "无法打开此版本。请核对音频素材与 SoundFont 音源，或选择另一条可用的版本。";
  if (/损坏|快照.*(?:不可读|不符)|invalid_(?:checkpoint|version_memory)|不含完整工程/.test(message)) {
    return "此版本的工程快照不完整或无法读取，请选择另一条可用的版本。";
  }
  if (/找不到此工程版本|版本快照已变化/.test(message)) return "此版本已变更或找不到，请刷新版本历史。";
  if (/备份失败/.test(message)) return "保存保护版本失败。请检查工程目录权限和磁盘空间，再重试恢复。";
  if (/locked_scope|锁定范围/.test(message)) return "请解除工程中的锁定范围，再恢复历史版本。";
  if (/请先结束对话|pending.save/.test(message)) return "请先结束对话并保存当前工程，再恢复历史版本。";
  if (/请等待当前任务结束|preview_busy|transaction_busy/.test(message)) return "请等待当前工程任务结束后重试。";
  if (/recovery_required|task_closed|工程会话已关闭/.test(message)) return "请重新打开工程，再查看版本历史。";
  return resourceGuidance(message) || fallback;
}

type AuditionSource = { kind: "current"; revision: number } | { kind: "history"; versionId: string };

export async function versionAudio(api: Pick<Desktop, "auditionVersion" | "renderUrl">,
  id: string, source: AuditionSource, bars: number) {
  if (source.kind === "history") {
    const result = await api.auditionVersion(id, source.versionId);
    if (result.version.id !== source.versionId || !result.url) throw Error("历史试听音频未就绪");
    const problem = versionProblem(result.version);
    if (problem) throw Error(problem.reason);
    return result.url;
  }
  const result = await api.renderUrl(id, 0, bars);
  if (result.revision !== source.revision) throw Error("stale_expected_revision");
  if (!result.url) throw Error("当前试听音频未就绪");
  return result.url;
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

export function VersionHistory({ id, summary, revision, generation, target, restoreBlocked, mixPending,
  close, openMixer, onRestored, refreshProject }: {
  id: string;
  summary?: Summary;
  revision?: number;
  generation: number;
  target?: VersionTarget;
  restoreBlocked?: string;
  mixPending: boolean;
  close: () => void;
  openMixer: () => void;
  onRestored: (result: VersionRestore) => void;
  refreshProject: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const player = useRef<HTMLAudioElement>(null);
  const selectedRow = useRef<HTMLButtonElement>(null);
  const jump = useRef<VersionJump>(target);
  const listRequest = useRef(0);
  const audioRequest = useRef(0);
  const restoreLock = useRef(false);
  const [page, setPage] = useState<LoadedVersions>();
  const [selection, select] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [preview, setPreview] = useState<{ source: AuditionSource; url?: string }>();
  const [audioError, setAudioError] = useState("");
  const [confirm, setConfirm] = useState<{ versionId: string; revision: number }>();
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState("");
  const [restored, setRestored] = useState<VersionRestore>();
  const [showMixer, setShowMixer] = useState(false);
  const selected = page?.items.find(item => item.id === selection);
  const problem = selected && versionProblem(selected);
  const bars = summary && summary.revision === revision ? projectBars(summary) : 0;
  const audible = preview && (preview.source.kind === "history"
    ? preview.source.versionId === selected?.id && !problem
    : preview.source.revision === revision) ? preview : undefined;

  useLayoutEffect(() => {
    const el = dialog.current;
    el?.showModal();
    return () => {
      ++listRequest.current;
      ++audioRequest.current;
      el?.close();
    };
  }, []);

  async function load(previous?: LoadedVersions) {
    const request = ++listRequest.current;
    const destination = previous ? undefined : jump.current;
    let loaded = previous;
    setLoading(true);
    setListError("");
    try {
      while (true) {
        const next = await window.desktop.listVersions(id, { offset: loaded?.offset ?? 0, limit: pageSize });
        if (request !== listRequest.current) return;
        loaded = appendVersionPage(loaded, next);
        setPage(loaded);
        const found = destination && findVersion(loaded, destination);
        if (found) {
          jump.current = undefined;
          select(found.id);
          break;
        }
        if (!destination || !next.hasMore || !next.items.length) {
          if (destination) {
            jump.current = undefined;
            setListError("这条记录没有对应的已保存版本。可从下方查看其他版本。");
          }
          break;
        }
      }
    } catch (error) {
      if (request === listRequest.current)
        setListError(versionError(error, "读取版本历史失败，请刷新列表后重试。"));
    } finally {
      if (request === listRequest.current) setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [generation]);
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView({ block: "nearest" });
  }, [selection]);

  function stopAudition() {
    ++audioRequest.current;
    player.current?.pause();
    setPreview(undefined);
    setAudioError("");
  }

  useEffect(() => {
    if (preview?.source.kind === "current" && preview.source.revision !== revision) stopAudition();
  }, [preview, revision]);

  async function audition(source: AuditionSource) {
    stopAudition();
    const request = audioRequest.current;
    setPreview({ source });
    try {
      const url = await versionAudio(window.desktop, id, source, bars);
      if (request === audioRequest.current) setPreview({ source, url });
    } catch (error) {
      if (request !== audioRequest.current) return;
      setPreview(undefined);
      setAudioError(versionError(error, "试听未能生成，请刷新列表后重试。"));
    }
  }

  function audioFailed() {
    stopAudition();
    setAudioError("试听音频无法播放，请重新选择试听版本。");
  }

  async function restore() {
    if (restoreLock.current || !confirm || confirm.versionId !== selected?.id || problem ||
        restoreBlocked || mixPending || loading) return;
    if (confirm.revision !== revision) {
      setConfirm(undefined);
      setRestoreError("当前工程已更新，请核对后重新确认恢复。");
      return;
    }
    restoreLock.current = true;
    stopAudition();
    setRestoring(true);
    setRestoreError("");
    try {
      const result = await window.desktop.restoreVersion(id, confirm.versionId, confirm.revision);
      // Rejected lock violations can be delivered as data by the desktop bridge.
      if (!result.project) throw Error("locked_scope");
      if (!dialog.current?.open) return;
      jump.current = { id: result.protectionVersionId };
      select(undefined);
      setRestored(result);
      setLoading(true);
      onRestored(result);
    } catch (error) {
      if (!dialog.current?.open) return;
      const message = versionError(error, "无法确认版本已恢复，请核对当前工程后重试。");
      setRestoreError(message);
      setShowMixer(message === mixBlocked);
      refreshProject();
    } finally {
      restoreLock.current = false;
      if (dialog.current?.open) {
        setConfirm(undefined);
        setRestoring(false);
      }
    }
  }

  const currentActive = audible?.source.kind === "current";
  const historyActive = audible?.source.kind === "history";
  return <dialog className="workbench-dialog version-history" ref={dialog} aria-labelledby="version-history-title"
    onCancel={event => {
      event.preventDefault();
      if (!restoreLock.current) close();
    }}>
    <header>
      <div>
        <h2 id="version-history-title">版本历史</h2>
        <p role="status">{page ? `已显示 ${page.items.length} / ${page.total} 个版本` :
          loading ? "正在读取版本历史…" : "版本列表暂不可用"}</p>
      </div>
      <button type="button" disabled={restoring} onClick={close} aria-label="关闭版本历史" autoFocus>×</button>
    </header>
    <section className="version-audition" aria-label="版本试听">
      <div className="version-actions">
        <button type="button" aria-pressed={currentActive}
          disabled={!bars || revision === undefined || restoring || !!confirm || currentActive && !audible?.url}
          onClick={() => revision !== undefined && void audition({ kind: "current", revision })}>当前版本</button>
        <button type="button" aria-pressed={historyActive}
          disabled={!selected || !!problem || restoring || !!confirm || historyActive && !audible?.url}
          onClick={() => selected && void audition({ kind: "history", versionId: selected.id })}>
          选定历史版本{selected && ` · 修订 ${selected.revision}`}
        </button>
        <button type="button" className="version-refresh" disabled={loading || restoring || !!confirm}
          onClick={() => void load()}>刷新列表</button>
      </div>
      {audible && !audible.url && <p role="status">正在渲染{historyActive ? "历史" : "当前"}版本的试听音频…</p>}
      {audible?.url && <WorkbenchAudio key={audible.url} player={player} src={audible.url} controls
        aria-label={historyActive ? `历史版本试听 · 修订 ${selected?.revision}` : "当前版本试听"}
        onPlaybackError={audioFailed} onError={audioFailed}/>}
      {audioError && <p className="version-message" role="alert">{audioError}</p>}
    </section>
    <div className="version-timeline" aria-busy={loading}>
      {listError && <p className="version-message" role="status">{listError}</p>}
      {!loading && page?.total === 0 && <p className="version-empty">还没有已保存的版本。</p>}
      {page && page.items.length > 0 && <ol aria-label="已保存的版本">
        {page.items.map(version => {
          const issue = versionProblem(version);
          const time = new Date(version.createdAt);
          const dated = Number.isFinite(time.getTime()) && time.getTime() > 0;
          const active = version.id === selection;
          return <li key={version.id}>
            <button className="version-row" type="button" ref={active ? selectedRow : undefined}
              aria-pressed={active} disabled={restoring || !!confirm}
              onClick={() => {
                if (active) return;
                stopAudition();
                select(version.id);
                setRestoreError("");
                setShowMixer(false);
              }}>
              <span className="version-row-meta">
                <strong>{kindLabels[version.kind]}</strong>
                <span>{version.revision >= 0 ? `修订 ${version.revision}` : "修订未知"}</span>
                {dated ? <time dateTime={version.createdAt}>{timeFormat.format(time)}</time> : <span>时间未知</span>}
              </span>
              {version.summary && version.summary !== version.id && <span className="version-summary">{version.summary}</span>}
              {issue && <span className="version-issue"><strong>{issue.status}</strong> · {issue.reason}</span>}
            </button>
          </li>;
        })}
      </ol>}
      {loading && page && <p className="version-empty" role="status">{jump.current ? "正在查找对应版本…" : "正在加载版本…"}</p>}
      {page?.hasMore && <button className="version-more" type="button" disabled={loading || restoring || !!confirm}
        onClick={() => void load(page)}>加载更多</button>}
    </div>
    <footer>
      {restored && <div className="version-result" role="status">
        已恢复工程，恢复前的工程已保存为保护版本。
        {restored.warnings.length > 0 && <ul>{restored.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul>}
      </div>}
      {restoreError && <p className="version-message" role="alert">{restoreError}</p>}
      {mixPending && restoreError !== mixBlocked && <p className="version-message" role="status">{mixBlocked}</p>}
      {(mixPending || showMixer) && <button type="button" disabled={restoring} onClick={openMixer}>打开调音台</button>}
      {restoreBlocked && <p className="version-message" role="status">{restoreBlocked}</p>}
      {confirm ? <>
        <p className="version-confirm" role="status">
          {restoring ? "正在保存保护版本并恢复工程…" :
            `当前工程会先保存为保护版本，再回滚到修订 ${selected?.revision}。`}
        </p>
        <button type="button" disabled={restoring} onClick={() => setConfirm(undefined)}>取消</button>
        <button className="dialog-primary" type="button" disabled={restoring || loading || !selected || !!restoreBlocked || mixPending || !!problem}
          onClick={() => void restore()}>确认恢复</button>
      </> : <button type="button" disabled={loading || !selected || !!problem || revision === undefined || mixPending || !!restoreBlocked}
        onClick={() => {
          if (!selected || revision === undefined) return;
          setRestoreError("");
          setRestored(undefined);
          setConfirm({ versionId: selected.id, revision });
        }}>恢复这个版本</button>}
    </footer>
  </dialog>;
}
