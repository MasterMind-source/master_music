import { memo, useEffect, useRef, useState, type ReactNode } from "react";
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
  const format = (v?: number | null) => v != null && Number.isFinite(v) ? v.toFixed(1) : "不可用";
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

const fieldNames = {
  input_trim_db: "输入增益", volume_db: "推子增益", pan: "声像", mute: "静音", solo: "独奏",
  output_bus: "主输出路由", send_automation: "发送自动化", gain_automation: "增益自动化",
  effects: "效果链", sends: "发送", automation: "自动化", bus: "总线", sidechains: "侧链", dsp: "DSP",
};

const MixFacts = memo(function MixFacts({ result }: { result: MixResult }) {
  const { before, after } = result;
  const readings = [before, after];
  const processors = new Map(readings.flatMap(r => r?.gr_stats ?? []).map(row =>
    [JSON.stringify([row.node_id, row.slot, row.effect_id]), row]));
  return <>
    <div className="mix-readings">
      {readings.map((reading, i) => <div key={i}><b>{i ? "B 优化后" : "A 优化前"}</b>
        <MeterValues reading={reading}/></div>)}
    </div>
    <div className="mix-facts">
      <div><b>{result.reason_source === "model" ? "模型说明" : "宿主摘要"}</b> · {result.reason}</div>
      <div>涉及音轨 · {result.touched_track_ids.join("、") || "无"}　跳过锁轨 · {result.locked_track_ids.join("、") || "无"}</div>
      {result.limitations.map((text, i) => <div key={i}>限制 · {text}</div>)}
      <details>
        <summary>宿主变更单 · {result.changes.length} 项　离线 GR · {processors.size || "不可用"}</summary>
        {result.changes.map(({target, id, field, before, after}, i) =>
          <div key={i}><b>{target} / {id} · {fieldNames[field]} ({field})</b> {JSON.stringify(before)} → {JSON.stringify(after)}</div>)}
        {!!processors.size && <table>
          <thead><tr><th>通道 / 槽位 · GR 峰值 / 平均 (dB)</th><th>A 优化前</th><th>B 优化后</th></tr></thead>
          <tbody>{[...processors].map(([key, row]) => <tr key={key}>
            <td>{row.node_id} / {row.slot} · {row.effect_id}</td>
            {readings.map((reading, i) => {
              const gr = reading?.gr_stats?.find(r => r.node_id === row.node_id && r.slot === row.slot && r.effect_id === row.effect_id);
              return <td key={i}>{gr ? gr.peak_gr_db.toFixed(2) + " / " + gr.avg_gr_db.toFixed(2) : "不可用"}</td>;
            })}
          </tr>)}</tbody>
        </table>}
      </details>
    </div>
  </>;
});

export type MixSide = "before" | "after";

export function canAlign(result: MixResult) {
  return result.alignment.enabled && Number.isFinite(result.before.integrated_lufs) &&
    Number.isFinite(result.after?.integrated_lufs) && Number.isFinite(result.alignment.before_gain_db) &&
    Number.isFinite(result.alignment.after_gain_db);
}

export function MixPreview({ result, side, aligned, setAligned, choose, expired, busy }: {
  result: MixResult; side?: MixSide; aligned: boolean; setAligned(enabled: boolean): void;
  choose(side: MixSide): void; expired: string[]; busy: boolean;
}) {
  const available = canAlign(result);
  return <div className="mix-preview" role="group" aria-label="短期等响试听">
    {(["before", "after"] as const).map(key => {
      const url = result[key === "before" ? "before_audio" : "after_audio"];
      const stale = url && expired.includes(url);
      return <button key={key} data-side={key} aria-pressed={side === key} disabled={!url || !!stale || busy}
        onClick={() => choose(key)}>{key === "before" ? "A 优化前" : "B 优化后"}
        {stale ? " · 试听已过期" : !url ? " · 不可用" : ""}</button>;
    })}
    <label><input type="checkbox" checked={available && aligned} disabled={!available}
      onChange={e => setAligned(e.target.checked)}/>等响</label>
    <small>{available ? "仅衰减较响一方 · 最长 1 小时，后续试听可能提前替换" : "缺少有效 LUFS，无法等响对齐"}</small>
  </div>;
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
  const card = (preview?: ReactNode) => state && <section className="mix-result" aria-label="AI 混音结果" aria-live="polite">
    {state.busy && <span>{result ? "切换中…" : "正在检查并优化全曲混音…"}</span>}
    {state.error && <span role="alert">{state.error}</span>}
    {result && <>
      {preview}
      {result.no_op ? <strong>未发生混音修改 · 未新增历史分组</strong> : current ?
        <button className="mix-history" disabled={blocked || state.busy} onClick={toggle}>
          {state.original ? "切回混音版（重做）" : "切换原版（撤销）"}
        </button> : <small>历史结果 · 当前修订不可切换</small>}
      <MixFacts result={result}/>
    </>}
  </section>;
  return {
    card, result,
    reading: current || (result?.no_op && result.revision === summary?.revision) ? (state.original ? result.before : result.after) : undefined,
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
