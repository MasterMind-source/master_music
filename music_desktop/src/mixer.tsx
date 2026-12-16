import { useEffect, useState } from "react";
import { mixerReturns, type Summary, type Track, type InsertEffect, type MixerEdit, type MasterReading } from "./desktop-types";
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
  const finish = (input: HTMLInputElement) => {
    if (!disabled && Number(input.value) !== value) commit(Number(input.value));
  };
  return (
    <label
      className="mixer-fader"
      title={`双击重置${label}`}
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
        step={0.1}
        value={draft}
        disabled={disabled}
        onChange={(event) => setDraft(Number(event.currentTarget.value))}
        onPointerUp={(event) => finish(event.currentTarget)}
        onPointerCancel={() => setDraft(value)}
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
  delay: "延迟", ms_width: "M/S 宽度", limiter: "限幅器",
};
type Slot = keyof typeof effects;
const controls: Record<Slot, Control[]> = {
  eq: [["hp_freq", "高通 Hz", 0, 2000, 0, 1], ["lp_freq", "低通 Hz", 0, 20000, 0, 1],
    ["master_gain", "输出 dB", -20, 20, 0]],
  compressor: [["threshold", "阈值 dB", -60, 0, 0], ["ratio", "压缩比", 1, 20, 4],
    ["attack", "起动 ms", 0.1, 100, 10], ["release", "释放 ms", 1, 2000, 80, 1],
    ["makeup", "补偿 dB", 0, 30, 0], ["detector_hpf_hz", "检测高通 Hz", 0, 2000, 0, 1]],
  saturation: [["drive_db", "驱动 dB", 0, 12, 6], ["tone_db", "音色 dB", -6, 6, 0],
    ["output_db", "输出 dB", -24, 12, 0], ["blend", "湿声", 0, 1, 1, 0.01]],
  reverb: [["room_size", "空间", 0.5, 1, 0.5, 0.01], ["damping", "阻尼", 0, 1, 0.45, 0.01],
    ["pre_delay_ms", "预延迟 ms", 0, 100, 0], blend],
  delay: [["time_ms", "时间 ms", 1, 2000, 320, 1], ["feedback", "反馈", 0, 0.92, 0.35, 0.01],
    ["ping_pong", "乒乓", 0, 1, 0, 1], blend],
  ms_width: [["width", "立体声宽度", 0, 2, 1, 0.01], ["mono_below_hz", "低频单声道 Hz", 0, 500, 0, 1]],
  limiter: [["drive_db", "驱动 dB", 0, 18, 0], ["ceiling_db", "上限 dB", -12, 0, -1],
    ["release_ms", "释放 ms", 5, 500, 60, 1]],
};
const bands = ["low", "band1", "band2", "band3", "band4", "high"];
const types = ["低架", "峰值", "高架", "高通", "低通", "陷波", "带通"];
type Channel = { target: MixerEdit["target"]; id: string; label: string; effects?: InsertEffect[] };

function EffectEditor({ slot, existing, modern, busy, apply }: {
  slot: Slot; existing?: InsertEffect; modern: boolean; busy: boolean; apply(effect: InsertEffect): void;
}) {
  const [draft, setDraft] = useState<Record<string, number>>({});
  const [bypass, setBypass] = useState(!!existing?.bypassed || existing?.parameters?.enable === 0);
  const value = (key: string, fallback: number) => draft[key] ?? existing?.parameters?.[key] ?? fallback;
  const set = (key: string, n: number) => setDraft(prev => ({ ...prev, [key]: n }));
  function control([key, label, min, max, initial, step = 0.1]: Control) {
    const n = value(key, initial);
    const autoQ = key.endsWith("_q") && draft[key] === undefined && existing?.parameters?.[key] === undefined;
    return <label key={key}>{label}
      <input type="range" aria-label={label} min={min} max={max} step={step} value={n}
        onChange={e => set(key, e.target.valueAsNumber)}/>
      <output>{autoQ ? "自动" : n}</output>
    </label>;
  }
  return <form className="mix-fx-editor" onSubmit={event => {
    event.preventDefault();
    apply({ effect_id: slot, parameters: { ...draft, ...(!bypass && { enable: 1 }) }, bypassed: bypass });
  }}>
    <fieldset disabled={busy}>
      {slot === "eq" && bands.map((key, i) => <div className="eq-band" key={key}>
        {modern && <select aria-label={`频段 ${i+1} 类型`} value={value(key+"_type", i === 0 ? 0 : i === 5 ? 2 : 1)}
          onChange={e => set(key+"_type", Number(e.target.value))}>
          {types.map((type, n) => <option key={type} value={n}>{type}</option>)}
        </select>}
        {control([key+"_gain", `频段 ${i+1} dB`, -20, 20, 0])}
        {modern && <>
          {control([key+"_freq", `频段 ${i+1} Hz`, 20, 20000, [160,300,1000,2500,6000,9000][i], 1])}
          {control([key+"_q", `频段 ${i+1} Q`, 0.1, 20, 1])}
        </>}
      </div>)}
      {controls[slot].map(c => modern || c[0] !== "detector_hpf_hz" ? control(c) : null)}
    </fieldset>
    <div className="fx-apply">
      <label><input type="checkbox" checked={bypass} disabled={busy}
        onChange={e => setBypass(e.target.checked)}/>旁通</label>
      <button disabled={busy}>{existing ? "应用调整" : "插入效果"}</button>
    </div>
  </form>;
}

const db = (value: number) => value.toFixed(1) + " dB";
function busName(id: string) {
  return id === "reverb" ? "混响" : id === "delay" ? "延迟" : id;
}

export function Mixer({ id, state, busy, act, close, onRebind, presetLabel, roles, audition, rendering, reading, optimization }: {
  id: string; state: Summary; busy: boolean; act(fn: () => Promise<unknown>): Promise<void>;
  close(): void; onRebind(t: Track): void; presetLabel(t: Track): string; roles?: Readonly<Record<string, string>>;
  audition(track: string): void; rendering: boolean; reading?: MasterReading;
  optimization: ReturnType<typeof useMixOptimization>;
}) {
  const [selection, select] = useState<{ id: string; slot: Slot }>();
  const modern = state.schema_version === "2.0";
  const rev = state.revision;
  const returns = mixerReturns(state);
  const channels: Channel[] = [
    ...state.tracks.map(t => ({ target: "track" as const, id: t.track_id, label: t.name, effects: t.effects })),
    ...returns.map(r => ({ target: "return" as const, id: r.bus_id, label: "Return · " + busName(r.bus_id), effects: r.effects })),
    { target: "master", id: "master", label: "Master", effects: state.master?.effects },
  ];
  const active = channels.find(c => c.id === selection?.id);
  const meter = optimization.reading ?? reading;
  const commit = (edit: MixerEdit) => void act(() => window.desktop.mixerEdit(id, edit, rev));
  return <section id="mixer-dock" className="mixer-panel" aria-label="调音台">
    <header>
      <strong>{active ? active.label : "调音台"}</strong>
      {active && <button onClick={() => select(undefined)}>返回通道</button>}
      {optimization.trigger(() => select(undefined))}
      <button type="button" autoFocus aria-label="关闭调音台" onClick={close}>×</button>
    </header>
    {!active && optimization.card}
    {active && selection ? <div className="mix-fx">
      <nav aria-label="效果器">
        {(Object.keys(effects) as Slot[]).filter(key => modern || !["saturation","ms_width"].includes(key)).map(key =>
          <button key={key} aria-pressed={selection.slot === key} onClick={() => select({ id: active.id, slot: key })}>
            {key === "reverb" && !modern ? "混响" : effects[key]}{active.effects?.some(f => f.effect_id === key) ? " •" : ""}
          </button>)}
      </nav>
      <EffectEditor key={active.id + selection.slot + rev} slot={selection.slot}
        existing={active.effects?.find(f => f.effect_id === selection.slot)} modern={modern} busy={busy}
        apply={effect => commit({ target: active.target, id: active.id, effect })}/>
    </div> : <div className="mixer-strips">
      {channels.map((channel, i) => {
        const { target, id: key, label, effects: chain } = channel;
        const track = target === "track" ? state.tracks[i] : undefined;
        const bus = returns.find(r => r.bus_id === key);
        const gain = track?.mix.volume_db ?? (bus ? bus.gain_db ?? 0 : state.master?.mix.gain_db);
        const role = roles?.[key];
        return <div className="mixer-channel" key={key} data-channel={target}>
          <div className="channel-title">
            <strong title={label}>{label}</strong>
            <button aria-label={label + " FX"} disabled={!chain || busy} onClick={() =>
              select({ id: key, slot: bus && (key === "reverb" || key === "delay") ? key : "eq" })}>
              FX{chain?.length ? " · " + chain.length : ""}
            </button>
          </div>
          <MixerFader label="增益" trackName={label} min={-120} max={6} value={gain ?? 0}
            disabled={busy || gain === undefined} display={db} commit={gain_db => commit({ target, id: key, gain_db })}/>
          {track && <>
            <MixerFader label="声像" trackName={label} min={-50} max={50} value={(track.mix.pan ?? 0) * 50}
              disabled={busy} display={v => v === 0 ? "C" : (v < 0 ? "L" : "R") + Math.abs(v)}
              commit={v => void act(() => window.desktop.pan(id, key, v / 50, rev))}/>
            {returns.map(({ bus_id, mute }) => {
              const send = state.mix_buses?.sends?.find(s => s.track_id === key && s.bus_id === bus_id);
              return <MixerFader key={bus_id} label={busName(bus_id) + "发送" + (mute ? " (静音)" : "")}
                trackName={label} min={-121} max={6} reset={-121} value={send?.gain_db ?? -121} disabled={busy}
                display={v => v < -120 ? "关闭" : db(v)}
                commit={v => void act(() => window.desktop.sendLevel(id, key, bus_id, v < -120 ? null : v, rev))}/>;
            })}
            {!modern && <small>旧版工程 · 无发送</small>}
            <div className="mixer-buttons">
              {track.kind === "midi" && <button className="preset-pill" title={presetLabel(track)}
                aria-label={"更换音色 " + label} disabled={busy} onClick={() => onRebind(track)}>{presetLabel(track)}</button>}
              {(["mute","solo"] as const).map((param, j) =>
                <button key={param} aria-label={label + (j ? " 独奏" : " 静音")} aria-pressed={track.mix[param]}
                  disabled={busy} onClick={() => void act(() => window.desktop.mix(id, key, param, !track.mix[param], rev))}>
                  {j ? "S" : "M"}
                </button>)}
              <button aria-label={"试听 " + label} disabled={rendering} onClick={() => audition(key)}>▶</button>
            </div>
            {role && role !== "unknown" && <small>{role}</small>}
          </>}
          {bus && <small>{bus.mute ? "已静音 · " : ""}{bus.effects.map(f => effects[f.effect_id as Slot] ?? f.effect_id).join(" · ") || "无插入"}</small>}
          {target === "master" && <div className="master-meter" aria-label="母带计量" role="status">
            <b>EBU R128</b><MeterValues reading={meter}/>
            {!meter && <small>播放主混音后测量当前范围</small>}
            {meter && <small>{optimization.reading ? "全曲" : "试听范围"}{meter.integrated_lufs == null && " · 静音、过短或低于门限"}</small>}
          </div>}
        </div>;
      })}
    </div>}
  </section>;
}
