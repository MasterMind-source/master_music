import { useEffect, useRef, useState } from "react";
import type { ModelPick } from "./composer-options";
import type { MasterReading, MixResult, Summary } from "./desktop-types";
import { refineBlock } from "./listen-contract";

type MixState = {
  busy?: boolean;
  error?: string;
  result?: MixResult;
  original?: boolean;
};

function mixMessage(error: unknown) {
  const message = String(error);
  if (message.includes("true_peak_rejected"))
    return "未提交。全曲含尾音的真峰值须低于 −0.3 dBTP，超限或无法完整计量时会拒交。请降低增益或检查尾音。";
  if (message.includes("mix_tool_forbidden")) return "已拒绝越权操作。本次仅授权检查和混音，候选已丢弃。";
  if (message.includes("locked_scope")) return "操作涉及锁定音轨，请先检查混音锁、共享返回和侧链。";
  if (/stale_expected_revision|history_group_mismatch/.test(message)) return "工程修订或历史栈已变化，请重新检查当前混音。";
  if (message.includes("recovery_required")) return "提交状态待核对，请重新打开工程。";
  if (message.includes("refine_agent_failed")) return "混音未完成，请检查模型连接和工具支持。";
  return message.replace(/^.*Error: /, "");
}

export function MeterValues({ reading }: { reading?: MasterReading }) {
  const format = (v?: number | null) => v != null && Number.isFinite(v) ? v.toFixed(1) : "—";
  const gated = reading?.integrated_lufs == null;
  const peak = reading?.true_peak_dbtp;
  return <>
    <span>综合 {format(reading?.integrated_lufs)} LUFS</span>
    <span>LRA {format(gated ? null : reading.lra_lu)} LU</span>
    <span className={peak != null && peak >= -0.3 ? "peak-warning" : ""}>
      真峰值 {format(gated && peak === -120 ? null : peak)} dBTP
      {peak != null && peak >= -0.3 && (peak >= 0 ? " · 削波风险" : " · 余量不足")}
    </span>
  </>;
}

export function useMixOptimization(id: string, model: ModelPick | undefined, summary: Summary | undefined, blocked: boolean) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [states, setStates] = useState<Record<string, MixState>>({});
  const [source, setSource] = useState<number>();
  const state = states[id];
  const result = state?.result;
  const update = (next: MixState) => setStates(prev => ({ ...prev, [id]: next }));
  const action = state?.original ? "redo" : "undo";
  const current = !!result?.group_id && result.revision === summary?.revision &&
    summary.edit_history?.[action === "undo" ? "undo_group_id" : "redo_group_id"] === result.group_id;
  const reason = blocked ? "请先结束当前任务或核对工程" : refineBlock(summary);
  useEffect(() => { setSource(undefined); }, [id]);
  useEffect(() => { if (source !== undefined) dialog.current?.showModal(); }, [source]);

  async function run(note: string) {
    if (source === undefined || source !== summary?.revision || reason || state?.busy) return;
    dialog.current?.close();
    update({ busy: true });
    try {
      update({ result: await window.desktop.optimizeMix(id, model, note, source) });
    } catch (error) {
      update({ error: mixMessage(error) });
    }
  }
  async function toggle() {
    if (!current || blocked || state.busy) return;
    update({ ...state, busy: true, error: undefined });
    try {
      const { revision } = await window.desktop.edit(id, "", action, [], result.revision, result.group_id);
      update({ original: !state.original, result: { ...result, revision } });
    } catch (error) {
      update({ ...state, error: mixMessage(error) });
    }
  }
  const card = state && <section className="mix-result" aria-label="AI 混音结果" aria-live="polite">
    {state.busy && <span>{result ? "切换中…" : "正在检查并优化全曲混音…"}</span>}
    {state.error && <span role="alert">{state.error}</span>}
    {result && <>
      <div className="mix-readings">
        <div><b>原版</b><MeterValues reading={result.before}/></div>
        <div><b>混音</b>{result.after ? <MeterValues reading={result.after}/> : "已提交，计量回读失败"}</div>
      </div>
      {!result.group_id ? <small>未发生混音修改</small> : current ?
        <button disabled={blocked || state.busy} onClick={toggle}>
          {state.original ? "切回混音版（重做）" : "切换原版（撤销）"}
        </button> : <small>历史结果 · 当前修订不可切换</small>}
    </>}
  </section>;
  return {
    card,
    reading: current ? (state.original ? result.before : result.after) : undefined,
    trigger: (openMixer?: () => void) =>
      <button type="button" className="mix-optimize" disabled={!!reason || state?.busy} title={reason}
        onClick={() => {
          openMixer?.();
          setSource(summary?.revision);
        }}>让 AI 混音优化</button>,
    dialog: source !== undefined && <dialog onClose={() => setSource(undefined)} className="listen-dialog mix-dialog" ref={dialog} aria-label="让 AI 混音优化">
      <form key={id} onSubmit={event => {
        event.preventDefault();
        void run(String(new FormData(event.currentTarget).get("note") ?? "").trim());
      }}>
        <h2>让 AI 混音优化</h2>
        <p>只授权本次检查和混音。向当前模型发送工程摘要和计量数据，不发送音频。全曲含尾音低于 −0.3 dBTP 才能提交。</p>
        <label>混音方向（可选）<textarea autoFocus name="note" maxLength={500} placeholder="钢琴更通透、空间自然、低频收紧"/></label>
        {source !== summary?.revision && <p>工程已变化，请重新打开。</p>}
        <footer><button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button className="primary" disabled={!!reason || state?.busy || source !== summary?.revision}>开始混音</button>
        </footer>
      </form>
    </dialog>,
  };
}
