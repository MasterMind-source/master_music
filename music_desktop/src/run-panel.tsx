import { useEffect, useRef, useState } from "react";
import type { RunEvent, SyncState, TurnActivity } from "./sync-types";
import type { RecoveryConfirmation, RecoverySource, RecoveryVerification } from "./desktop-types";

const stages: Record<string, string> = {
  turn: "对话", request_sent: "发出请求", headers: "收到响应头", first_event: "首个事件", streaming: "接收回复",
  settled: "请求结算", usage: "用量", request_output: "请求输出", tool: "工具", integration: "工程操作", reopen: "重新核盘",
  render: "渲染", audit: "分轨测量", sample: "选段", listen: "听审", diagnose: "诊断", refine: "优化",
  commit: "提交", abort: "中止", cancel: "取消",
};
const statuses: Record<string, string> = {
  started: "开始", succeeded: "成功", failed: "失败", rejected: "拒绝", partial_failure: "部分失败",
  uncertain: "待核对", aborted: "中止", completed: "完成", cached: "缓存命中",
};
function marker(prefix: string, before?: number, after?: number) {
  if (before === undefined && after === undefined) return "";
  return prefix + (before ?? after) + (after !== undefined && before !== undefined && after !== before ? "→" + after : "");
}
function progress(label: string, value: number, max?: number | "unlimited", scale = 1) {
  const format = (n: number) => Math.floor(n / scale).toLocaleString();
  return <label>
    <span>{label}</span><b>{typeof max === "number" ? `${format(value)} / ${format(max)}` : `累计 ${format(value)}`}</b>
    {typeof max === "number" && <progress value={value} max={max} aria-label={label} />}
  </label>;
}
function Budget({ activity, active }: { activity?: TurnActivity; active: boolean }) {
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => tick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const b = activity?.budget;
  if (!b || !activity) return <p>还没有对话预算记录</p>;
  return <>
    <h3>{active ? "本轮预算" : "上轮预算"} <small>输出 {b.outputTokens.toLocaleString()} tokens</small></h3>
    <div className="turn-budget">
      {b.rawInputTokens === undefined
        ? progress("输入 tokens", b.inputTokens, b.caps?.input)
        : progress("总输入 tokens", b.rawInputTokens, b.rawCap ?? b.caps?.raw)}
      {b.missInputTokens !== undefined &&
        progress("缓存未命中 tokens（已结算）", b.settledMissInputTokens ?? b.missInputTokens, b.missCap ?? b.caps?.miss)}
      {progress("工具调用", b.toolCalls, b.caps?.tools)}
      {progress("耗时（秒）", active ? Math.max(b.elapsedMs, now - activity.startedAt) : b.elapsedMs, b.caps?.wall, 1000)}
    </div>
    {b.warnings?.some(warning => warning.startsWith("input_tokens_exceeded")) &&
      <p role="status">本轮已达到输入预算，已停止后续请求。</p>}
  </>;
}

export function ExportDiagnostics({ id }: { id: string }) {
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  return <div className="diagnostic-action">
    <button type="button" disabled={saving} onClick={async () => {
      setSaving(true);
      setNotice("");
      try {
        if (await window.desktop.exportDiagnostics(id)) setNotice("已导出诊断报告。对话、密钥、文件路径和原始日志均已排除。");
      } catch { setNotice("保存失败，请检查目标目录是否可写。"); }
      finally { setSaving(false); }
    }}>导出诊断报告</button>
    <small role="status">{notice}</small>
  </div>;
}

export function RecoveryCard({ id, source, revision, sealed, disabled, onContinue }: {
  id: string; source: RecoverySource; revision?: number; sealed?: boolean; disabled: boolean;
  onContinue: (confirmation: RecoveryConfirmation) => Promise<void>;
}) {
  const [verification, setVerification] = useState<{ result: RecoveryVerification; revision?: number }>();
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const verified = verification?.revision === revision ? verification?.result : undefined;
  async function recover(confirmation?: RecoveryVerification) {
    if (busy || disabled || sealed) return;
    setBusy(true);
    setIssue("");
    try {
      if (confirmation) await onContinue({ ...source, ...confirmation });
      else setVerification({ result: await window.desktop.verifyRecoveryDisk(id, source), revision });
    } catch (error) {
      setVerification(undefined);
      const message = String(error);
      setIssue(message.includes("recovery_export_pending") ? "暂缓续作。仍有未确认的导出。" :
        message.includes("recovery_write_unknown") ? "暂缓续作。仍有写入结果无法确认。" :
        message.includes("pending_project_work") ? "请先结算当前工作，再核对磁盘。" :
        message.includes("recovery_sealed") ? "原对话的续作权已封存。" : "核对未通过。请重新打开工程并核对原对话。");
    } finally {
      setBusy(false);
    }
  }
  return <fieldset className="chat-failure recovery-card">
    <legend>核盘续作</legend>
    {sealed ? <p role="status">原对话的续作权已封存。</p> : <>
      <p role="status">{issue || (verified ? `已核对磁盘上的引擎修订 e${verified.engineRevision}。` : "核对保存状态后，可在新对话继续未完成的部分。")}</p>
      <button type="button" className="continue-chat" disabled={disabled || busy}
        onClick={() => void recover(verified)}>
        {busy ? "正在核对…" : verified ? "在新对话继续" : "核对磁盘"}
      </button>
    </>}
  </fieldset>;
}

export function RunPanel({ id, threadId, sync }: { id: string; threadId: string; sync?: SyncState }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [events, setEvents] = useState<RunEvent[]>();
  const [error, setError] = useState(false);
  const point = sync?.resumePoint;
  const ledger = sync?.ledger;
  async function refresh() {
    setLoading(true);
    setError(false);
    try {
      const events = await window.desktop.timeline(id);
      setEvents(events.filter(event => !event.threadId || event.threadId === threadId));
    }
    catch { setError(true); }
    finally { setLoading(false); }
  }
  return <>
    <button className="run-trigger" aria-haspopup="dialog" onClick={() => {
      setOpen(true);
      dialog.current?.showModal();
      void refresh();
    }}>运行记录</button>
    <dialog className="run-panel" aria-label="运行记录" ref={dialog} onClose={event => { if (!event.currentTarget.open) setOpen(false); }}>
      {open && <>
        <header><h2>运行记录</h2><button aria-label="关闭运行记录" onClick={() => dialog.current?.close()}>×</button></header>
        <section className="resume-point">
          <strong>保存状态</strong>
          {sync?.diskReopenRequired ? "请重新打开工程，确认最近的改动是否已保存。" :
            point ? "已确认工程保存。" : "暂未确认工程保存。"}
        </section>
        {ledger?.gap && <p role="status">部分运行记录暂不可用。</p>}
        <details className="run-timeline">
          <summary>详情</summary>
          {point && <p>{point.source === "disk" ? "已从磁盘确认" : "已收到保存确认"} · 工程 r{point.revision}
            {point.engine !== undefined && ` / 引擎 e${point.engine}`}</p>}
          {!!sync?.pendingManualEdits.length && <p className="sync-badge">
            {sync.pendingManualEdits.length} 项手动修改将在下一轮对话中同步。
          </p>}
          <Budget active={!!sync?.activeTurnId} activity={sync?.activeActivity ?? sync?.lastTurnOutcome?.activity} />
          {ledger?.gap && <p>记录缺口 · {ledger.gap} · {ledger.dropped} 次异常 · {ledger.degraded ? "记录已降级" : "已恢复记录"}</p>}
          <div className="run-key"><small>仅供排查 · r 工程 / e 引擎 · 最新在前</small>
            <button disabled={loading} onClick={refresh}>{loading ? "读取中…" : "刷新"}</button>
          </div>
          {error ? <p role="alert">无法读取运行记录，工程仍可继续使用。</p> :
            !loading && !events?.length && <p>暂无运行记录</p>}
          <ol>{events?.map(e => <li key={e.sequence}>
            <time>{new Date(e.timestamp).toLocaleTimeString("zh-CN", { hour12: false })}</time>
            <strong>{stages[e.stage] ?? e.stage}</strong>
            <span data-status={e.status}>{statuses[e.status] ?? e.status}</span>
            <span>{e.duration_ms === undefined ? "—" : e.duration_ms < 1000 ? e.duration_ms + " ms" : (e.duration_ms / 1000).toFixed(1) + " s"}</span>
            <span>{marker("r", e.project_revision_before, e.project_revision_after)} {marker("e", e.engine_revision_before, e.engine_revision_after)}</span>
          </li>)}</ol>
        </details>
        <ExportDiagnostics id={id} />
      </>}
    </dialog>
  </>;
}
