import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { mixerReturns, type Summary, type Track, type InsertEffect, type MixerEdit, type MasterReading } from "./desktop-types";
import { eqCurve } from "./eq-curve";
import { barBeat } from "./transport";
import { MeterValues, type useMixOptimization } from "./mix-optimization";

function MixerFader({
  label,
  reset = 0,
  trackName,
  min,
  max,
  value,
  display,
  disabled,
  commit,
}: {
  label: string;
  reset?: number;
  trackName: string;
  min: number;
  max: number;
  value: number;
  display: (value: number) => string;
  disabled: boolean;
  commit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value, disabled]);
  const fine = useRef<{ x: number; start: number } | null>(null);
  const clamp = (n: number) => Math.max(min, Math.min(max, Math.round(n * 100) / 100));
  const finish = (input: HTMLInputElement) => {
    if (!disabled && Number(input.value) !== value) commit(Number(input.value));
  };
  return (
    <label
      className="mixer-fader"
      title={`${label === "Trim" ? "Input Trim" : label} · Shift 拖动或方向键精调 · 双击重置`}
      onDoubleClick={() => {
        if (!disabled) {
          setDraft(reset);
          if (value !== reset) commit(reset);
        }
      }}
    >
      <span>{label}</span>
      <input
        type="range"
        aria-label={trackName + " " + label}
        min={min}
        max={max}
        step={0.01}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(Number(event.currentTarget.value))}
        onPointerDown={event => {
          if (!event.shiftKey) return;
          event.preventDefault();
          event.currentTarget.focus();
          event.currentTarget.setPointerCapture(event.pointerId);
          fine.current = { x: event.clientX, start: draft };
        }}
        onPointerMove={event => {
          if (!fine.current) return;
          const dx = event.clientX - fine.current.x;
          setDraft(clamp(fine.current.start + dx * (max - min) / (10 * event.currentTarget.clientWidth)));
        }}
        onPointerUp={event => { fine.current = null; finish(event.currentTarget); }}
        onPointerCancel={() => { fine.current = null; setDraft(value); }}
        onKeyDown={event => {
          if (!["ArrowUp", "ArrowRight", "ArrowDown", "ArrowLeft"].includes(event.key)) return;
          event.preventDefault();
          const direction = event.key === "ArrowUp" || event.key === "ArrowRight" ? 1 : -1;
          setDraft(clamp(draft + direction * (event.shiftKey ? 0.01 : 0.1)));
        }}
        onKeyUp={(event) => finish(event.currentTarget)}
        onBlur={(event) => finish(event.currentTarget)}
      />
      <output>{display(draft)}</output>
    </label>
  );
}

type Control = [key: string, label: string, min: number, max: number, initial: number, step?: number];
const blend: Control = ["blend", "湿声", 0, 1, 0.3, 0.01];
const effects = {
  eq: "6 段 EQ", compressor: "压缩器", saturation: "软饱和", reverb: "Plate 混响",
  delay: "延迟", chorus: "合唱", ms_width: "M/S 宽度", limiter: "限幅器",
};
type Slot = keyof typeof effects;
const controls: Record<Slot, Control[]> = {
  eq: [["hp_freq", "高通 Hz", 0, 2000, 0, 1], ["lp_freq", "低通 Hz", 0, 20000, 0, 1],
    ["master_gain", "输出 dB", -20, 20, 0]],
  compressor: [["threshold", "阈值 dB", -60, 0, 0], ["ratio", "压缩比", 1, 20, 4],
    ["attack", "起动 ms", 0.1, 100, 10], ["release", "释放 ms", 1, 2000, 80, 1],
    ["makeup", "补偿 dB", 0, 30, 0], ["detector_hpf_hz", "检测高通 Hz", 0, 2000, 0, 1],
    ["blend", "湿声", 0, 1, 1, 0.01]],
  saturation: [["drive_db", "驱动 dB", 0, 12, 6], ["tone_db", "音色 dB", -6, 6, 0],
    ["output_db", "输出 dB", -24, 12, 0], ["blend", "湿声", 0, 1, 1, 0.01]],
  reverb: [["room_size", "空间", 0.5, 1, 0.5, 0.01], ["damping", "阻尼", 0, 1, 0.45, 0.01],
    ["pre_delay_ms", "预延迟 ms", 0, 100, 0], blend],
  delay: [["time_ms", "时间 ms", 1, 2000, 320, 0.01], ["feedback", "反馈", 0, 0.92, 0.35, 0.01],
    ["hp_freq", "高通 Hz", 0, 2000, 0, 1], ["lp_freq", "低通 Hz", 0, 20000, 0, 1],
    ["ping_pong", "乒乓", 0, 1, 0, 1], blend],
  chorus: [["rate_hz", "速率 Hz", 0.05, 5, 0.8, 0.01], ["depth_ms", "深度 ms", 0.1, 10, 3],
    ["feedback", "反馈", 0, 0.6, 0.15, 0.01], ["width", "宽度", 0, 1, 0.8, 0.01],
    ["blend", "湿声", 0, 1, 0.35, 0.01]],
  ms_width: [["width", "立体声宽度", 0, 2, 1, 0.01], ["mono_below_hz", "低频单声道 Hz", 0, 500, 0, 1]],
  limiter: [["drive_db", "驱动 dB", 0, 18, 0], ["ceiling_db", "上限 dB", -12, 0, -1],
    ["release_ms", "释放 ms", 5, 500, 60, 1]],
};
const bands = ["low", "band1", "band2", "band3", "band4", "high"];
const types = ["低架", "峰值", "高架", "高通", "低通", "陷波", "带通"];
type Channel = { target: MixerEdit["target"]; id: string; label: string; effects?: InsertEffect[] };

const bypassed = (fx?: InsertEffect) => !!fx?.bypassed || (fx?.parameters?.enable ?? 1) < 0.5;
const db = (value: number) => value.toFixed(Number.isInteger(value * 10) ? 1 : 2) + " dB";
const busName = (id: string) => id === "reverb" ? "混响" : id === "delay" ? "延迟" : id;

function EqResponse({ effect, sampleRate }: { effect: InsertEffect; sampleRate: number }) {
  const response = eqCurve(effect, sampleRate);
  const x = (hz: number) => 34 + 120 * Math.log10(hz / 20);
  const y = (gain: number) => 70 - Math.max(-24, Math.min(24, gain)) * 2.5;
  const points = Array.from({ length: 721 }, (_, i) =>
    (34 + i / 2) + "," + y(response(20 * 10 ** (i / 240))).toFixed(2));
  return <svg className="eq-response" role="img" aria-label="只读 EQ 频响 · 20 Hz 至 20 kHz" viewBox="0 0 415 154">
    {[-24, -12, 0, 12, 24].map(gain => <g key={gain}>
      <line x1="34" x2="394" y1={y(gain)} y2={y(gain)} className={gain === 0 ? "zero" : ""}/>
      <text x="28" y={y(gain)+4} textAnchor="end">{gain > 0 ? "+" : ""}{gain}</text>
    </g>)}
    {[20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000].map(hz => <g key={hz}>
      <line x1={x(hz)} x2={x(hz)} y1="10" y2="130"/>
      <text x={x(hz)} y="147" textAnchor="middle">{hz >= 1000 ? hz / 1000 + "k" : hz}</text>
    </g>)}
    <text x="17" y="147" textAnchor="middle">dB</text>
    <polyline points={points.join(" ")} fill="none" stroke="var(--signal)" strokeWidth="2"/>
  </svg>;
}

function DelayBeats({ timeline, bar, set }: {
  timeline: Summary["timeline"]; bar: number; set(ms: number): void;
}) {
  const beat = barBeat(timeline, bar - 1);
  const map = timeline.tempo_map ?? [];
  let i = map.length - 1;
  while (i >= 0 && map[i].beat > beat) i--;
  const start = map[i], end = map[i + 1];
  const bpm = start?.curve === "linear" && end
    ? start.bpm + (end.bpm - start.bpm) * (beat - start.beat) / (end.beat - start.beat)
    : start?.bpm ?? timeline.bpm;
  return <div className="delay-beats">
    <b>第 {bar} 小节 · {+bpm.toFixed(2)} BPM</b>
    {Object.entries({ "1/4": 1, "1/8": 0.5, "附点 1/8": 0.75, "1/16": 0.25 }).map(([name, beats]) => {
      const ms = Math.round(60000 * beats / bpm * 100) / 100;
      return <button key={name} type="button" disabled={ms > 2000 || ms < 1}
        title={ms + " ms · 范围 1–2000 ms"} onClick={() => set(ms)}>{name}</button>;
    })}
    <small>固定毫秒快照，不跟随变速</small>
  </div>;
}

function EffectEditor({ slot, existing, state, busy, apply, toggle, bar, children }: {
  slot: Slot; existing?: InsertEffect; state: Summary; busy: boolean; apply(effect: InsertEffect): void;
  toggle(value: boolean): void; bar: number; children: ReactNode;
}) {
  const modern = state.schema_version === "2.0";
  const [draft, setDraft] = useState<Record<string, number>>({});
  const [insertBypassed, setInsertBypassed] = useState(false);
  const bypass = existing ? bypassed(existing) : insertBypassed;
  const params = useMemo(() => ({ ...existing?.parameters, ...draft }), [existing, draft]);
  const response = useMemo(() => slot === "eq" && <EqResponse
    effect={{ effect_id: slot, parameters: params, bypassed: bypass }} sampleRate={state.timeline.sample_rate}/>,
    [slot, params, bypass, state.timeline.sample_rate]);
  const set = (key: string, n: number) => setDraft(prev => ({ ...prev, [key]: n }));
  function control([key, label, min, max, initial, step = 0.1]: Control) {
    const n = params[key] ?? initial;
    return <label key={key}>{label}
      <input type="range" aria-label={label} min={min} max={max} step={step} value={n}
        onChange={e => set(key, e.target.valueAsNumber)}/>
      <output>{key.endsWith("_q") && params[key] === undefined ? "自动" : n}</output>
    </label>;
  }
  return <form className="mix-fx-editor" onSubmit={event => {
    event.preventDefault();
    apply({ effect_id: slot, parameters: draft, bypassed: bypass });
  }}>
    {response}
    <div className="fx-parameters">
      <fieldset disabled={busy}>
        {slot === "delay" && <DelayBeats timeline={state.timeline} bar={bar} set={n => set("time_ms", n)}/>}
        {controls[slot].map(c => {
          if (slot === "compressor" && ((!modern && c[0] === "detector_hpf_hz") ||
            (c[0] === "blend" && (!modern || !state.mix_v022_fx_v1)))) return null;
          return control(c);
        })}
        {slot === "eq" && bands.map((key, i) => <div className="eq-band" key={key}>
          {modern && <select aria-label={`频段 ${i+1} 类型`} value={params[key+"_type"] ?? (i === 0 ? 0 : i === 5 ? 2 : 1)}
            onChange={e => set(key+"_type", Number(e.target.value))}>
            {types.map((type, n) => <option key={type} value={n}>{type}</option>)}
          </select>}
          {control([key+"_gain", `频段 ${i+1} dB`, -20, 20, 0])}
          {modern && <>
            {control([key+"_freq", `频段 ${i+1} Hz`, 20, 20000, [160,300,1000,2500,6000,9000][i], 1])}
            {control([key+"_q", `频段 ${i+1} Q`, 0.1, 20, 1])}
          </>}
        </div>)}
        {children}
      </fieldset>
    </div>
    <div className="fx-apply">
      <label><input type="checkbox" checked={bypass} disabled={busy}
        onChange={e => existing ? toggle(e.target.checked) : setInsertBypassed(e.target.checked)}/>旁通</label>
      <button disabled={busy || (!!existing && !Object.keys(draft).length)}>{existing ? "应用调整" : "插入效果"}</button>
    </div>
  </form>;
}

type Selection = { id: string; slot: Slot; index?: number };

export function Mixer({ id, state, busy, act, close, onRebind, presetLabel, roles, audition, rendering,
  reading, readingTrack, optimization, trackLock, bar, preview }: {
  id: string; state: Summary; busy: boolean; act(fn: () => Promise<unknown>): Promise<void>;
  close(): void; onRebind(t: Track): void; presetLabel(t: Track): string; roles?: Readonly<Record<string, string>>;
  audition(track: string): void; rendering: boolean; reading?: MasterReading; readingTrack?: string;
  optimization: ReturnType<typeof useMixOptimization>; trackLock(t: Track): ReactNode; bar: number; preview: ReactNode;
}) {
  const [selection, select] = useState<Selection>();
  const modern = state.schema_version === "2.0";
  const rev = state.revision;
  const returns = mixerReturns(state);
  const channels: Channel[] = [
    ...state.tracks.map(t => ({ target: "track" as const, id: t.track_id, label: t.name, effects: t.effects })),
    ...returns.map(r => ({ target: "return" as const, id: r.bus_id, label: "Return · " + busName(r.bus_id), effects: r.effects })),
    { target: "master", id: "master", label: "Master", effects: state.master?.effects },
  ];
  const active = channels.find(c => c.id === selection?.id);
  const index = selection?.index;
  const existing = index === undefined ? undefined : active?.effects?.[index];
  const meter = optimization.reading ?? (readingTrack ? undefined : reading);
  const stats = meter?.gr_stats ?? reading?.gr_stats;
  const gr = stats?.find(row => row.node_id === active?.id && row.slot === index && row.effect_id === selection?.slot);
  const commit = (edit: MixerEdit) => void act(async () => {
    await window.desktop.mixerEdit(id, edit, rev);
    if (edit.action === "add") select(undefined);
  });
  const editing = active && selection && (index === undefined || existing?.effect_id === selection.slot);
  return <section id="mixer-dock" className="mixer-panel" aria-label="调音台">
    <header>
      <strong>{editing ? active.label + " · " + effects[selection.slot] : "调音台"}</strong>
      {editing && <button autoFocus onClick={() => select(undefined)}>返回通道</button>}
      {optimization.trigger(() => select(undefined))}
      <button type="button" autoFocus aria-label="关闭调音台" onClick={close}>×</button>
    </header>
    {editing ? <div className="mix-fx">
      {index === undefined && <nav aria-label="新增效果器">
        {(Object.keys(effects) as Slot[]).filter(key => modern || !["saturation","ms_width","chorus"].includes(key)).map(key =>
          <button key={key} aria-pressed={selection.slot === key} onClick={() => select({ id: active.id, slot: key })}>
            {key === "reverb" && !modern ? "混响" : effects[key]}
          </button>)}
      </nav>}
      <EffectEditor key={JSON.stringify([active.id, selection.slot, index, existing?.parameters])} slot={selection.slot}
        existing={existing} state={state} bar={bar} busy={busy}
        toggle={bypassed => index !== undefined && commit({ target: active.target, id: active.id, action: "bypass", index, bypassed })}
        apply={effect => commit(index === undefined ? { target: active.target, id: active.id, action: "add", effect }
          : { target: active.target, id: active.id, action: "parameters", index, parameters: effect.parameters! })}>
        {selection.slot === "compressor" && modern && <div className="fx-sidechain">
          侧链源 {existing ? <select aria-label="侧链源" value={state.mix_buses?.sidechains?.find(s => s.target_id === active.id)?.source_id ?? ""}
            onChange={e => commit({ action: "sidechain", target: active.target, id: active.id, source_id: e.target.value || null })}>
            <option value="">无</option>
            {channels.filter(c => c.id !== active.id && c.target !== "master").map(c =>
              <option key={c.id} value={c.id}>{c.label}</option>)}
          </select> : "插入后可设置"}
        </div>}
        {["compressor", "limiter"].includes(selection.slot) && <small>离线 GR · {gr
          ? "峰值 " + db(gr.peak_gr_db) + " / 平均 " + db(gr.avg_gr_db) : "不可用"}</small>}
      </EffectEditor>
    </div> : <div className="mixer-body">
      {optimization.card(preview)}
      <div className="mixer-strips">
      {channels.map(({ target, id: key, label, effects: chain }, i) => {
        const track = target === "track" ? state.tracks[i] : undefined;
        const bus = target === "return" ? returns.find(r => r.bus_id === key) : undefined;
        const gain = track?.mix.volume_db ?? (bus ? bus.gain_db ?? 0 : state.master?.mix.gain_db);
        const role = roles?.[key];
        const changed = optimization.result?.changes.find(c => c.target === target && c.id === key && c.field === "effects");
        const touched = changed || (track && optimization.result?.touched_track_ids.includes(key));
        const measured = target === "master" ? meter : readingTrack === key ? reading : undefined;
        const reductions = stats?.filter(row => row.node_id === key) ?? [];
        const slots = chain?.map((fx, index) => ({ fx, index })) ?? [];
        const inserts = slots.filter(({fx}) => fx.effect_id !== "limiter");
        const limiters = slots.filter(({fx}) => fx.effect_id === "limiter");
        function slotRow({fx, index}: typeof slots[number], position: number) {
          const slot = fx.effect_id as Slot;
          const name = effects[slot] ?? slot;
          const fixed = slot === "limiter";
          const highlight = changed && Array.isArray(changed.before) && Array.isArray(changed.after) &&
            JSON.stringify(changed.before[index]) !== JSON.stringify(changed.after[index]);
          return <div key={index} className="fx-slot" data-effect={slot} data-changed={highlight || undefined}>
            <button className="fx-open" disabled={busy || !Object.hasOwn(effects, slot)}
              onClick={() => select({ id: key, slot, index })}>{name}</button>
            {fixed ? <small>推子后</small> : (["up", "down"] as const).map(direction =>
              <button key={direction} aria-label={(direction === "up" ? "上移" : "下移") + name}
                disabled={busy || (direction === "up" ? position === 0 : position === inserts.length - 1)}
                onClick={() => commit({ target, id: key, action: "move", direction, index })}>{direction === "up" ? "↑" : "↓"}</button>)}
            <button aria-label={"旁通" + name} aria-pressed={bypassed(fx)} disabled={busy}
              onClick={() => commit({ target, id: key, action: "bypass", index, bypassed: !bypassed(fx) })}>旁通</button>
            <button aria-label={"删除" + name} disabled={busy}
              onClick={() => commit({ target, id: key, action: "remove", index })}>×</button>
          </div>;
        }
        return <div className="mixer-channel" key={key} data-channel={target} data-changed={!!touched || undefined}>
          {track && modern && state.mix_v022_fx_v1 && <MixerFader label="Trim" trackName={label} min={-24} max={24}
            value={track.mix.input_trim_db ?? 0} disabled={busy} display={db}
            commit={input_trim_db => commit({ target: "track", id: key, action: "trim", input_trim_db })}/>}
          <div className="channel-title">
            <strong title={label}>{label}</strong>
            {changed && <small>AI · FX</small>}
            <button className="fx-add" aria-label={label + " FX"} disabled={!chain || busy}
              onClick={() => select({ id: key, slot: "eq" })}>+ FX</button>
          </div>
          {inserts.map(slotRow)}
          {track && returns.map(({ bus_id, mute }) => {
            const send = state.mix_buses?.sends?.find(s => s.track_id === key && s.bus_id === bus_id);
            return <MixerFader key={bus_id} label={busName(bus_id) + "发送" + (mute ? " (静音)" : "")}
              trackName={label} min={-121} max={6} reset={-121} value={send?.gain_db ?? -121} disabled={busy}
              display={v => v < -120 ? "关闭" : db(v)}
              commit={v => void act(() => window.desktop.sendLevel(id, key, bus_id, v < -120 ? null : v, rev))}/>;
          })}
          {(track || bus) && <MixerFader label="声像" trackName={label} min={-50} max={50}
            value={(track?.mix.pan ?? bus?.pan ?? 0) * 50} disabled={busy}
            display={v => v === 0 ? "C" : (v < 0 ? "L" : "R") + Math.abs(v)}
            commit={v => track ? void act(() => window.desktop.pan(id, key, v / 50, rev))
              : commit({ target: "return", id: key, action: "pan", pan: v / 50 })}/>}
          <MixerFader label="增益" trackName={label} min={-120} max={6} value={gain ?? 0}
            disabled={busy || gain === undefined} display={db} commit={gain_db => commit({ target, id: key, gain_db })}/>
          {limiters.map(slotRow)}
          {track && <div className="mixer-buttons">
            {(["mute","solo"] as const).map((param, j) =>
              <button key={param} aria-label={label + (j ? " 独奏" : " 静音")} aria-pressed={track.mix[param]}
                disabled={busy} onClick={() => void act(() => window.desktop.mix(id, key, param, !track.mix[param], rev))}>
                {j ? "S" : "M"}
              </button>)}
            {trackLock(track)}
            <button aria-label={"试听 " + label} disabled={rendering} onClick={() => audition(key)}>▶</button>
            {track.kind === "midi" && <button className="preset-pill" title={presetLabel(track)}
              aria-label={"更换音色 " + label} disabled={busy} onClick={() => onRebind(track)}>{presetLabel(track)}</button>}
          </div>}
          {bus && <div className="mixer-buttons">
            <button aria-label={label + " 静音"} aria-pressed={!!bus.mute} disabled={busy}
              onClick={() => commit({ target: "return", id: key, action: "mute", mute: !bus.mute })}>M</button>
          </div>}
          <strong className="channel-name" title={label}>{touched && "AI · "}{label}{role && role !== "unknown" && " · " + role}</strong>
          <div className="mini-meter" aria-label="离线读数" title="离线真峰值 dBTP · 综合 LUFS · 最大增益衰减 dB。横线表示无读数">
            <span>Peak {measured?.true_peak_dbtp?.toFixed(1) ?? "—"}</span>
            <span>LUFS {measured?.integrated_lufs?.toFixed(1) ?? "—"}</span>
            <span>GR {reductions.length ? Math.max(...reductions.map(row => row.peak_gr_db)).toFixed(1) : "—"}</span>
          </div>
          {target === "master" && <div className="master-meter" aria-label="母带计量" role="status">
            <b>EBU R128</b><MeterValues reading={meter}/>
            {!meter && <small>播放主混音后测量当前范围</small>}
            {meter && <small>{optimization.reading ? "全曲" : "试听范围"}{meter.integrated_lufs == null && " · 静音、过短或低于门限"}</small>}
          </div>}
        </div>;
      })}
      </div>
    </div>}
  </section>;
}
