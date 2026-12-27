import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import type { ModelPick } from "./composer-options";
import type { MasterReading, MixResult, Summary, MixWindow, SyncState, ReferenceReading } from "./desktop-types";
import { refineBlock } from "./listen-contract";

type MixState = {
  busy?: boolean;
  error?: string;
  result?: MixResult;
};

function mixMessage(error: unknown) {
  const message = String(error);
  if (message.includes("true_peak_rejected"))
    return "未提交。全曲含尾音的真峰值须低于 −0.3 dBTP，超限或无法完整计量时会拒交。请降低增益或检查尾音。";
  if (message.includes("mix_tool_forbidden")) return "已拒绝越权操作。本次仅授权检查和混音，候选已丢弃。";
  if (message.includes("locked_scope")) return "操作涉及锁定音轨，请先检查混音锁、共享返回和侧链。";
  if (/stale_expected_revision|history_group_mismatch/.test(message)) return "工程修订或历史栈已变化，请重新检查当前混音。";
  if (/stale_mix_preview|invalid_txn_id/.test(message)) return "候选已变化，请重新获取试听或放弃。";
  if (/invalid_range|invalid_duration/.test(message)) return "当前选段无法试听，请调整起止小节。";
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

export const MixFacts = memo(function MixFacts({ result }: { result: MixResult }) {
  const { before, after } = result;
  const readings = [before, after];
  const processors = new Map(readings.flatMap(r => r?.gr_stats ?? []).map(row =>
    [row.node_id + "/" + row.slot + "/" + row.effect_id, row]));
  return <>
    <div className="mix-readings" data-testid="mix-readings">
      {readings.map((reading, i) => <div key={i}><b>{i ? "B 全曲" : "原版 A"}</b>
        <MeterValues reading={reading}/></div>)}
    </div>
    <div className="mix-facts">
      {result.state !== "CURRENT" && <div><b>{result.reason_source === "model" ? "模型说明" : "宿主摘要"}</b> · {result.reason}</div>}
      {!!result.locked_track_ids.length && <div>已跳过锁定的 {result.locked_track_ids.length} 条音轨</div>}
      {result.limitations.map((text, i) => <div key={i}>{text}</div>)}
      <div className="mix-categories" data-testid="mix-summary">
        {result.categories.map(({ title, items }, i) =>
          <details key={title} data-testid={`mix-category-${i}`}>
            <summary>{title} · {items.length || "无变化"}</summary>
            {items.map((text, j) => <div key={j}>{text}</div>)}
          </details>)}
      </div>
      {!!processors.size && <details>
        <summary>离线增益衰减 · {processors.size} 个效果器</summary>
        <table>
          <thead><tr><th>通道 / 槽位 · GR 峰值 / 平均 (dB)</th><th>A 优化前</th><th>B 优化后</th></tr></thead>
          <tbody>{[...processors].map(([key, row]) => <tr key={key}>
            <td>{row.node_id} / {row.slot} · {row.effect_id}</td>
            {readings.map((reading, i) => {
              const gr = reading?.gr_stats?.find(r => r.node_id === row.node_id && r.slot === row.slot && r.effect_id === row.effect_id);
              return <td key={i}>{gr ? gr.peak_gr_db.toFixed(2) + " / " + gr.avg_gr_db.toFixed(2) : "不可用"}</td>;
            })}
          </tr>)}</tbody>
        </table>
      </details>}
    </div>
  </>;
});

export type MixSide = "before" | "after";

export function canAlign(result: MixResult) {
  return result.alignment.enabled && Number.isFinite(result.before.integrated_lufs) &&
    Number.isFinite(result.after?.integrated_lufs) && Number.isFinite(result.alignment.before_gain_db) &&
    Number.isFinite(result.alignment.after_gain_db);
}

export function matchGain(result: MixResult, side: MixSide, aligned: boolean) {
  if (!aligned || !canAlign(result)) return 1;
  const db = side === "before" ? result.alignment.before_gain_db : result.alignment.after_gain_db;
  return 10 ** (Math.min(0, db) / 20);
}

type Section = { name: string; start_bar: number; end_bar: number };

export function MixPreview({ result, side, aligned, setAligned, choose, expired, busy, mono, setMono,
  range, sections, preview, resign, looping, setLooping }: {
  result: MixResult; side?: MixSide; aligned: boolean; setAligned(enabled: boolean): void;
  choose(side: MixSide): void; expired: string[]; busy: boolean; mono: boolean; setMono(value: boolean): void;
  range: [number, number]; sections?: readonly Section[]; preview(range?: MixWindow): void;
  resign(): void; looping: boolean; setLooping(value: boolean): void;
}) {
  const available = canAlign(result);
  const stale = [result.before_audio, result.after_audio].some(url => !url || expired.includes(url));
  const windows = [{ name: "选区", start_bar: range[0] - 1, end_bar: range[1] }, ...sections ?? []];
  return <div className="mix-preview" role="group" aria-label="混音对比试听">
    {(["before", "after"] as const).map(key =>
      <button key={key} data-side={key} data-testid={key === "before" ? "mix-a" : "mix-b"}
        aria-pressed={side === key} disabled={stale || busy} onClick={() => choose(key)}>
        {key === "before" ? "原版 A" : result.state === "ACTIVE" ? "候选 B" : "混音 B"}
      </button>)}
    {stale && <button disabled={busy} data-testid="mix-resign" onClick={resign}>重新获取试听</button>}
    <label><input type="checkbox" data-testid="mix-match" checked={available && aligned} disabled={!available}
      onChange={e => setAligned(e.target.checked)}/>等响</label>
    <button aria-pressed={mono} data-testid="mix-mono" onClick={() => setMono(!mono)}>单声道 Mono</button>
    {result.state === "ACTIVE" && <select aria-label="循环试听范围" data-testid="mix-loop-range"
      disabled={busy} value={result.loop ? "window" : "full"} onChange={e => {
        const selected = windows[Number(e.target.value)];
        preview(selected && { start_bar: selected.start_bar, end_bar: selected.end_bar });
      }}>
      <option value="full">全曲</option>
      {result.loop && <option disabled value="window">{"start_bar" in result.loop ?
        `循环 · ${result.loop.start_bar + 1}–${result.loop.end_bar} 小节` : "选段循环中"}</option>}
      {windows.map((w, i) => <option key={i} value={i}>{w.name} · {w.start_bar + 1}–{w.end_bar} 小节</option>)}
    </select>}
    {!result.loop && <label><input type="checkbox" data-testid="mix-loop" checked={looping}
      onChange={e => setLooping(e.target.checked)}/>循环</label>}
    <small>{!available ? "缺少有效 LUFS，无法等响对齐" : !aligned ? "原始响度" :
      "全曲等响 · " + (result.alignment.before_gain_db < 0 ? "A" : "B") + " 衰减 " +
      Math.abs(Math.min(result.alignment.before_gain_db, result.alignment.after_gain_db)).toFixed(1) + " dB"}</small>
  </div>;
}

export function useMixOptimization(id: string, threadId: string, model: ModelPick | undefined, summary: Summary | undefined,
  blocked: boolean, pending?: SyncState["pendingMix"]) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [states, setStates] = useState<Record<string, MixState>>({});
  const [source, setSource] = useState<{ revision: number; tracks: string[] }>();
  const [reference, setReference] = useState<ReferenceReading | null>(null);
  const state = states[threadId];
  const result = state?.result;
  const draft = result?.state === "ACTIVE" ? result : undefined;
  const active = draft && { txn_id: draft.txn_id, candidate_revision: draft.candidate_revision, audio_digest: draft.audio_digest };
  const binding = active ?? pending;
  const busy = blocked || !!state?.busy;
  const update = (next: MixState) => setStates(prev => ({ ...prev, [threadId]: next }));
  const reason = binding ? "请先应用或放弃当前候选" : blocked ? "请先结束当前任务或核对工程" : refineBlock(summary);
  useEffect(() => { setSource(undefined); }, [threadId]);
  useEffect(() => {
    setReference(null);
    if (!source) return;
    dialog.current?.showModal();
    let live = true;
    void window.desktop.currentReference(id).then(r => { if (live) setReference(r); }).catch(() => {});
    return () => { live = false; };
  }, [id, source]);

  async function perform(operation: () => Promise<MixResult | void>) {
    if (busy) return;
    update({ ...state, busy: true, error: undefined });
    try {
      const next = await operation();
      update({ result: next || undefined });
    } catch (error) {
      // Rejected commits may close the draft. Other failures leave it recoverable.
      const sync = draft && await window.desktop.syncState(id).catch(() => undefined);
      update({ result: sync && !sync.pendingMix ? undefined : result, error: mixMessage(error) });
    }
  }
  function run(data: FormData) {
    if (!source || source.revision !== summary?.revision || reason || busy) return;
    dialog.current?.close();
    void perform(() => window.desktop.optimizeMix(id, model, String(data.get("note") ?? "").trim(), source.revision, {
      ...(data.has("target") && { targetTrackIds: source.tracks }),
      ...(data.has("reference") && reference && { referenceTrack: reference.reading_key }),
    }));
  }
  const preview = (range?: MixWindow) => binding && perform(() => window.desktop.previewMix(id, binding, range));
  const resign = () => perform(() => window.desktop.resignMix(id));
  const applied = result?.state === "COMMITTED" || result?.state === "CURRENT";
  const stale = applied && summary && summary.revision !== result.revision;
  const card = (player?: ReactNode) => (binding || state?.busy || state?.error || result) && <section className="mix-result" aria-label="AI 混音结果" aria-live="polite">
    {state?.busy && <span>{result ? "正在更新混音…" : "正在检查并优化全曲混音…"}</span>}
    {state?.error && <span role="alert">{state.error}</span>}
    {result && result.state !== "UNCHANGED" && player}
    {binding && <div className="mix-actions">
      {draft && active ? <button className="mix-history" data-testid="mix-apply" disabled={busy || summary?.revision !== draft.revision}
        onClick={() => void perform(() => window.desktop.applyMix(id, active))}>应用此混音</button> :
        <button disabled={busy} onClick={() => binding.audio_digest ? void resign() : void preview()}>恢复试听</button>}
      <button data-testid="mix-discard" disabled={busy}
        onClick={() => void perform(() => window.desktop.discardMix(id, binding))}>放弃</button>
    </div>}
    {applied && <div className="mix-actions">
      {stale ? <><small>B 是上次试听的版本</small>
        <button data-testid="mix-refresh-b" disabled={busy} onClick={() => void perform(async () => {
          const refreshed = await window.desktop.refreshMix(id, summary.revision);
          return window.desktop.resignMix(id).catch(() => refreshed);
        })}>刷新 B 对比原版 A</button></> :
        <strong>{result.state === "COMMITTED" ? "已应用，可直接对话微调，或在调音台手调推子" : "已刷新 B · 保留原版 A"}</strong>}
    </div>}
    {result && (applied ? <details className="mix-recap" key={result.revision} open={result.state === "CURRENT"}>
      <summary>全曲读数与变更单</summary>
      <MixFacts result={result}/>
    </details> : <MixFacts result={result}/>)}
  </section>;
  return {
    card, result, preview, resign, busy, pending: !!binding,
    receiveHostMix: (result: MixResult) => update({ result }),
    reading: !draft && result?.revision === summary?.revision ? result?.after : undefined,
    trigger: (openMixer?: () => void, tracks: string[] = []) =>
      <button type="button" className="mix-optimize" disabled={!!reason || busy} title={reason}
        onClick={() => {
          openMixer?.();
          if (summary) setSource({ revision: summary.revision, tracks });
        }}>让 AI 混音优化</button>,
    dialog: source && <dialog onClose={() => setSource(undefined)} className="listen-dialog mix-dialog" ref={dialog} aria-label="让 AI 混音优化">
      <form key={id} onSubmit={event => {
        event.preventDefault();
        run(new FormData(event.currentTarget));
      }}>
        <h2>让 AI 混音优化</h2>
        <p>先试听，满意再应用。只向当前模型发送工程摘要和计量数据，不发送音频。全曲含尾音低于 −0.3 dBTP 才能应用。</p>
        <label>混音方向（可选）<textarea autoFocus name="note" maxLength={500} placeholder="钢琴更通透、空间自然、低频收紧"/></label>
        <label><input type="checkbox" data-testid="mix-target" name="target" disabled={!source.tracks.length}/>
          {source.tracks.length ? "优先调整选中的 " + source.tracks.length + " 条音轨" : "可先在编曲台选择重点音轨"}</label>
        <label><input type="checkbox" data-testid="mix-reference" name="reference" disabled={!reference}/>
          {reference ? "参考听感 · " + reference.name : "可先加载参考曲"}</label>
        {source.revision !== summary?.revision && <p>工程已变化，请重新打开。</p>}
        <footer><button type="button" onClick={() => dialog.current?.close()}>取消</button>
          <button className="primary" data-testid="mix-start" disabled={!!reason || busy || source.revision !== summary?.revision}>开始混音</button>
        </footer>
      </form>
    </dialog>,
  };
}
