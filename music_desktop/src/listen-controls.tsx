import { listenDuration } from "./transport";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ModelPick } from "./composer-options";
import type { Summary } from "./desktop-types";
import { refineBlock, refineBounds, type ListenDesktop, type Phase, type RefineState } from "./listen-contract";

const labels: Record<Phase, string> = {
  render: "渲染混音",
  audit: "分轨测量",
  sample: "选择片段",
  listen: "听审中",
  diagnose: "整理诊断",
  refine: "优化候选",
  commit: "提交优化",
  abort: "已停止",
  cancel: "已取消",
};
const descriptions = {
  too_loud: "音量过大",
  too_quiet: "音量过小",
  clipping: "削波",
  masking: "频段遮蔽",
  timing: "节奏偏移",
  dynamics: "动态",
  stereo: "声像",
  reverb: "混响",
  transition: "段落衔接",
};
const unverified = "请在「设置 → 模型连接」通过音频盲测";
export function useListen(id: string, pick: ModelPick | undefined, summary: Summary | undefined, blocked: boolean) {
  const [states, setStates] = useState<Record<string, RefineState>>({});
  const [status, setStatus] = useState<Awaited<ReturnType<ListenDesktop["listenStatus"]>>>();
  const [rounds, setRounds] = useState(1);
  const [refresh, bump] = useState(0);
  const dialog = useRef<HTMLDialogElement>(null);
  const [feedback, setFeedback] = useState("");
  const [source, setSource] = useState<number>();
  const state = states[id];
  const seconds = useMemo(() => (summary ? listenDuration(summary) : 0), [summary]);
  const reason =
    refineBlock(summary) ||
    (!status?.verified
      ? unverified
      : !seconds
        ? "请先写入乐曲"
        : seconds > 3600
          ? "工程超过听审时长上限"
          : blocked
            ? "请等待当前任务结束"
            : undefined);
  useEffect(() => {
    let live = true;
    const updated = new Set<string>();
    const off = window.desktop.onRefine((key, value) => {
      updated.add(key);
      setStates((old) => {
        const next = { ...old };
        if (value) next[key] = value;
        else delete next[key];
        return next;
      });
    });
    void window.desktop.refineStates(id).then((saved) => {
      if (live)
        setStates((old) => ({
          ...Object.fromEntries(Object.entries(saved).filter(([key]) => !updated.has(key))),
          ...old,
        }));
    });
    const reload = () => bump((n) => n + 1);
    const generation = window.desktop.providers.onGeneration(reload);
    const capability = window.desktop.onListenCapability(reload);
    return () => {
      live = false;
      off();
      generation();
      capability();
    };
  }, []);
  useEffect(() => {
    let live = true;
    setStatus(undefined);
    setFeedback("");
    dialog.current?.close();
    void window.desktop
      .listenStatus(id, pick)
      .then((value) => {
        if (live) setStatus(value);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id, pick?.providerId, pick?.modelId, refresh]);

  async function toggle(enabled: boolean) {
    if (
      enabled &&
      (!status?.verified ||
        !window.confirm(
          "授权本次应用会话中，此任务每次完整编曲后自动听审并提交 1 轮？\n" +
            status.destination +
            "\n可在新作品的全曲范围内选取片段，MP3 / WAV，含重试每次累计最多 2 MiB、12 次发送。关闭或更改连接即撤销。",
        ))
    )
      return;
    try {
      await window.desktop.listenAuto(id, pick, enabled ? status!.endpointKey : null);
      bump((n) => n + 1);
    } catch {
      window.alert("授权失败，请检查模型连接和音频盲测状态。");
    }
  }
  function stop(key: string) {
    const job = states[key];
    if (job?.running)
      return (
        <button type="button" className="refine-stop" aria-label={"停止听审 · " + labels[job.phase]} onClick={() => void window.desktop.cancelRefine(key, job.run)}>
          {labels[job.phase]} · 停止
        </button>
      );
  }
  function controls(card?: number) {
    const relevant = card === undefined || state?.sourceRevision === card;
    const stale = card !== undefined && summary?.revision !== card;
    const disable = stale ? "工程修订已变化，请从编曲台发起" : reason;
    const undo = state?.group_id && relevant;
    const drift = state?.revision !== summary?.revision || state?.group_id !== summary?.edit_history?.undo_group_id;
    return (
      <div className="listen-controls" title={feedback || (relevant && state?.message) || disable}>
        {state?.running ? (
          stop(id)
        ) : (
          <span title={disable}>
            <button
              type="button"
              disabled={!!disable}
              onClick={() => {
                setSource(summary?.revision);
                setRounds(1);
                setFeedback("");
                dialog.current?.showModal();
              }}
            >
              让 AI 听并优化
            </button>
          </span>
        )}
        {undo && (
          <button
            type="button"
            disabled={drift || blocked}
            onClick={async () => {
              try {
                await window.desktop.edit(id, "", "undo", [], state.revision!, state.group_id);
              } catch {
                setFeedback("无法撤销，请检查修订号与工程锁。");
              }
            }}
          >
            {drift ? "修订已变化，无法撤销" : "撤销本次优化"}
          </button>
        )}
        {state?.diagnosis && relevant && (
          <button
            type="button"
            onClick={() => {
              setSource(undefined);
              dialog.current?.showModal();
            }}
          >
            听审报告
          </button>
        )}
        {!state?.running && (
          <small role="status">{feedback || (relevant && state?.message) || (!undo && !stale && disable)}</small>
        )}
      </div>
    );
  }
  const report = state?.diagnosis;
  return {
    controls,
    stop,
    preferences: {
      autoListen: !!status?.auto,
      listenVerified: !!status?.verified,
      listenUnavailable:
        summary?.undoable_transaction_group !== true || (!!summary.tracks.length && !!refineBlock(summary)),
      setAutoListen: toggle,
    },
    dialog: (
      <dialog ref={dialog} className="listen-dialog" aria-label="听审与优化">
        {source !== undefined ? (
          <form
            key={source}
            onSubmit={async (e) => {
              e.preventDefault();
              if (reason || !status || !seconds || summary?.revision !== source) return;
              const note = String(new FormData(e.currentTarget).get("note") ?? "").trim();
              try {
                await window.desktop.listenRefine(id, pick, {
                  revision: source,
                  rounds,
                  note,
                  consent: true,
                  targetEndpoint: status.endpointKey,
                  bounds: refineBounds(seconds, rounds),
                });
                dialog.current?.close();
              } catch {
                setFeedback("未启动，请检查工程状态、授权和音频盲测。");
              }
            }}
          >
            <h2>让 AI 听并优化</h2>
            <p>{status?.destination}</p>
            <label>
              优化指引（可选）
              <textarea name="note" maxLength={500} placeholder="例如，保留刷鼓的质感，减轻副歌拥挤感" />
            </label>
            <label>
              听审轮次{" "}
              <select value={rounds} onChange={(e) => setRounds(Number(e.target.value))}>
                <option value="1">1 轮</option>
                <option value="2">2 轮</option>
              </select>
            </label>
            <p>
              授权从 r{source} 混音的 0 至 {seconds} 秒取样。长曲优先覆盖段落、峰值、副歌和尾声。使用 MP3 /
              WAV，含重试累计最多 {rounds * 2} MiB、{rounds * 12} 次发送。
            </p>
            <p>
              仅发送选取的混音片段和诊断所需的工程信息。
              {rounds === 2 ? "两轮复听同一原混音，第二轮补充遗漏问题。" : ""}修改合并提交，可在下一次编辑前一键撤销。
            </p>
            <p role="status">{feedback || (source !== summary?.revision ? "工程已变化，请重新发起。" : reason)}</p>
            <footer>
              <button type="button" onClick={() => dialog.current?.close()}>
                取消
              </button>
              <button className="primary" disabled={!!reason || summary?.revision !== source}>
                同意发送并优化
              </button>
            </footer>
          </form>
        ) : (
          report && (
            <>
              <h2>听审报告 · r{state.sourceRevision}</h2>
              <p>
                {report.audit.render_tail_mode === "zero_tail" ? "审计区间（不含尾音）" : "审计区间"} · 综合响度 {report.audit.ebu_r128.integrated_lufs?.toFixed(1) ?? "—"} LUFS · LRA{" "}
                {report.audit.ebu_r128.lra_lu.toFixed(1)} LU · 真峰值{" "}
                {report.audit.ebu_r128.true_peak_dbtp.toFixed(1)} dBTP
              </p>
              <p>
                未听区间（秒）{" "}
                {report.unheard.map((r) => r.start.toFixed(2) + "–" + r.end.toFixed(2)).join("、") || "无"}
              </p>
              <details>
                <summary>分轨测量（{report.audit.stems.length}）</summary>
                {report.audit.stems.map((s) => (
                  <p key={s.track_id}>
                    {s.track_id} · {s.kind === "return" ? "返回总线" : s.kind === "audio" ? "音频" : "MIDI"} · 峰值{" "}
                    {s.peak_dbfs?.toFixed(1) ?? "—"} dBFS · RMS {s.rms_dbfs?.toFixed(1) ?? "—"} dBFS
                  </p>
                ))}
              </details>
              <p>{report.findings.length} 项问题</p>
              {report.findings.map((f, i) => (
                <p key={i}>
                  {f.track_id} · 第 {f.start_bar + 1}–{f.end_bar} 小节 · {descriptions[f.category]}
                </p>
              ))}
              <button onClick={() => dialog.current?.close()}>关闭</button>
            </>
          )
        )}
      </dialog>
    ),
  };
}
