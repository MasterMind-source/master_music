import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { mixerReturns, type Summary, type Track, type InsertEffect, type MixerEdit, type MasterReading, type LearnNoiseProfileRequest } from "./desktop-types";
import { eqCurve } from "./eq-curve";
import { barAt, barBeat, beatSeconds } from "./transport";
import { MeterValues, type useMixOptimization } from "./mix-optimization";
import { isVocalEffect, vocalFxAvailable, VOCAL_FX_PARAM_SPECS } from "./mixer-edit";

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
        data-testid={label === "增益" ? "mixer-fader" : label === "声像" ? "mixer-pan" : undefined}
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
  eq: "6 段 EQ", compressor: "压缩器", saturation: "软饱和", reverb: "混响",
  delay: "延迟", chorus: "合唱", ms_width: "M/S 宽度", limiter: "限幅器",
  noise_reduction: "降噪", deesser: "去齿音",
};
type Slot = keyof typeof effects;
const noiseReduction = VOCAL_FX_PARAM_SPECS.noise_reduction;
const deesser = VOCAL_FX_PARAM_SPECS.deesser;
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
  noise_reduction: [["reduction_db", "降噪量 dB", ...noiseReduction.reduction_db],
    ["sensitivity", "灵敏度", ...noiseReduction.sensitivity, 0.01],
    ["smoothing", "平滑度", ...noiseReduction.smoothing, 0.01], ["mix", "湿声", ...noiseReduction.mix, 0.01]],
  deesser: [["frequency_hz", "中心频率 Hz", ...deesser.frequency_hz, 1], ["threshold_db", "阈值 dB", ...deesser.threshold_db],
    ["max_reduction_db", "最大衰减 dB", ...deesser.max_reduction_db], ["ratio", "压缩比", ...deesser.ratio],
    ["mix", "湿声", ...deesser.mix, 0.01]],
};
const bands = ["low", "band1", "band2", "band3", "band4", "high"];
const types = ["低架", "峰值", "高架", "高通", "低通", "陷波", "带通"];
type Channel = { target: MixerEdit["target"]; id: string; label: string; effects?: InsertEffect[] };

const bypassed = (fx?: InsertEffect) => !!fx?.bypassed || (fx?.parameters?.enable ?? 1) < 0.5;
const db = (value: number) => value.toFixed(Number.isInteger(value * 10) ? 1 : 2) + " dB";
const busName = (id: string) => id === "reverb" ? "混响" : id === "delay" ? "延迟" : id;

async function noiseCaptureWindow(id: string, track_id: string, state: Summary, bar: number): Promise<LearnNoiseProfileRequest> {
  const rate = state.timeline.sample_rate;
  // The learning window must contain at least one engine FFT frame.
  const minFrames = rate <= 24000 ? 512 : rate <= 48000 ? 1024 : 2048;
  const anchor = Math.round(beatSeconds(state.timeline, barBeat(state.timeline, bar - 1)) * rate);
  const { regions, revision } = await window.desktop.regions(id, track_id);
  if (revision !== undefined && revision !== state.revision) throw Error("stale_expected_revision");
  const eligible = regions.filter(r => r.length_samples >= minFrames).sort((a, b) => a.position_samples - b.position_samples);
  const region = eligible.find(r => r.position_samples <= anchor && anchor < r.position_samples + r.length_samples) ??
    eligible.find(r => r.position_samples >= anchor) ?? eligible.at(-1);
  if (!region) throw Error("此音轨没有足够长的音频片段可抓取底噪");

  const { region_id, position_samples, length_samples, offset_samples, source_sample_rate, source_frames } = region;
  const frameCount = Math.min(length_samples, Math.round(rate * 0.5));
  const anchorOffset = Math.max(0, anchor - position_samples);
  let start = Math.min(anchorOffset, length_samples - frameCount);
  if (state.audio_stream_v1 && window.desktop.audioWaveformWindow && source_sample_rate && source_frames) {
    // Inspect at most eight seconds near the start of the playback range.
    // The waveform endpoint uses native frames. Learning uses region-relative project frames.
    const searchLength = Math.min(length_samples, rate * 8);
    const searchStart = Math.min(anchorOffset, length_samples - searchLength);
    const toNative = source_sample_rate / rate;
    const start_sample = Math.ceil((offset_samples + searchStart) * toNative);
    const end_sample = Math.min(source_frames, Math.floor((offset_samples + searchStart + searchLength) * toNative));
    if (end_sample > start_sample) {
      const wave = await window.desktop.audioWaveformWindow(id, { track_id, region_id, start_sample, end_sample, buckets: 256 });
      const bucketCount = Math.ceil(frameCount * toNative / wave.bucket_span);
      const powers = wave.peaks.map(({ min, max }) => Math.max(Math.abs(min), Math.abs(max)) ** 2);
      let best = Infinity;
      for (let i = 0; i + bucketCount <= powers.length; i++) {
        const first = wave.start_sample + i * wave.bucket_span;
        if (first + frameCount * toNative > wave.end_sample) break;
        const power = powers.slice(i, i + bucketCount).reduce((sum, peak) => sum + peak, 0);
        if (power > 0 && power < best) {
          best = power;
          start = Math.max(0, Math.min(length_samples - frameCount, Math.round(first / toNative) - offset_samples));
        }
      }
    }
  }
  return { track_id, region_id, start_sample: start, end_sample: start + frameCount, expected_revision: state.revision };
}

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
  const [mode, setMode] = useState(existing?.spatial_mode);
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
    apply({ effect_id: slot, parameters: draft, bypassed: bypass, ...(mode && { spatial_mode: mode }) });
  }}>
    {response}
    <div className="fx-parameters">
      <fieldset disabled={busy}>
        {slot === "reverb" && modern && state.mix_v025_bus_auto_v1 &&
          <label>空间模式<select data-testid="reverb-mode" value={mode ?? "plate"}
            onChange={e => setMode(e.target.value as InsertEffect["spatial_mode"])}>
            <option value="room">房间 Room</option><option value="plate">板式 Plate</option><option value="hall">大厅 Hall</option>
          </select></label>}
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
      <button disabled={busy || (!!existing && mode === existing.spatial_mode && !Object.keys(draft).length)}>{existing ? "应用调整" : "插入效果"}</button>
    </div>
  </form>;
}

type Selection = { id: string; slot: Slot; index?: number };

export function Mixer({ id, state, busy, act, close, onRebind, presetLabel, roles, audition, rendering,
  reading, readingTrack, optimization, trackLock, bar, preview, focus, onFocus, targets, songEnd, chorus }: {
  focus?: string; onFocus(track: string): void; targets: string[]; songEnd: number;
  chorus?: { start_bar: number; end_bar: number; name: string };
  id: string; state: Summary; busy: boolean; act(fn: () => Promise<unknown>): Promise<void>;
  close(): void; onRebind(t: Track): void; presetLabel(t: Track): string; roles?: Readonly<Record<string, string>>;
  audition(track: string): void; rendering: boolean; reading?: MasterReading; readingTrack?: string;
  optimization: ReturnType<typeof useMixOptimization>; trackLock(t: Track): ReactNode; bar: number; preview: ReactNode;
}) {
  const [selection, select] = useState<Selection>();
  const modern = state.schema_version === "2.0";
  const [expanded, setExpanded] = useState(false);
  const groupStart = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (expanded) groupStart.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [expanded]);
  const [detail, setDetail] = useState(focus);
  useEffect(() => { setDetail(focus); select(undefined); }, [focus]);
  const extended = modern && state.mix_v025_bus_auto_v1;
  const vocalFx = vocalFxAvailable(state);
  const groups = state.mix_buses?.groups ?? [];
  const rev = state.revision;
  const returns = mixerReturns(state);
  const space = returns.find(r => r.effects.some(f => f.effect_id === "reverb"));
  const fade = state.mix_buses?.master?.gain_automation?.length;
  const channels: Channel[] = [
    ...state.tracks.map(t => ({ target: "track" as const, id: t.track_id, label: t.name, effects: t.effects })),
    ...(expanded ? groups : []).map(g => ({ target: "group" as const, id: g.bus_id, label: "分组 · " + g.bus_id, effects: g.effects })),
    ...returns.map(r => ({ target: "return" as const, id: r.bus_id, label: "Return · " + busName(r.bus_id), effects: r.effects })),
    { target: "master", id: "master", label: "Master", effects: state.master?.effects },
  ];
  const active = channels.find(c => c.id === selection?.id);
  const index = selection?.index;
  const existing = index === undefined ? undefined : active?.effects?.[index];
  const captureTrack = active?.target === "track" ? state.tracks.find(t => t.track_id === active.id) : undefined;
  const canCapture = captureTrack?.kind === "audio" && (captureTrack.audio_regions?.length ?? captureTrack.audio_region_count) !== 0 &&
    !!window.desktop.learnNoiseProfile;
  const meter = optimization.reading ?? (readingTrack ? undefined : reading);
  const stats = meter?.gr_stats ?? reading?.gr_stats;
  const nodeId = (target: Channel["target"], key: string) => target === "group" ? "group:" + key : key;
  const gr = active && stats?.find(row => row.node_id === nodeId(active.target, active.id) && row.slot === index && row.effect_id === selection?.slot);
  const commit = (edit: MixerEdit) => void act(async () => {
    await window.desktop.mixerEdit(id, edit, rev);
    if (edit.action === "add") select(undefined);
  });
  const editing = active && selection && (!isVocalEffect(selection.slot) || vocalFx) &&
    (index === undefined || existing?.effect_id === selection.slot);
  return <section id="mixer-dock" className="mixer-panel" aria-label="调音台">
    <header>
      <strong>{editing ? active.label + " · " + effects[selection.slot] : "调音台"}</strong>
      {editing && <button autoFocus onClick={() => select(undefined)}>返回通道</button>}
      {!editing && groups.length > 0 && <button data-testid="mixer-subgroups" aria-controls="mixer-group-strips" aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}>分组总线 · {groups.length} {expanded ? "▾" : "▸"}</button>}
      {!editing && extended && state.master && <button data-testid={fade ? "clear-fade" : "ending-fade"}
        disabled={busy || (!fade && !songEnd)} title={fade ? "移除母带增益自动化" : "最后两小节渐弱至静音"}
        onClick={() => commit({ target: "master", id: "master", action: "fade",
          range: fade ? null : [barBeat(state.timeline, Math.max(0, barAt(state.timeline, songEnd - 1e-7) - 1)), songEnd] })}>
        {fade ? "母带自动化 ×" : "尾声淡出"}</button>}
      {optimization.trigger(() => select(undefined), targets)}
      <button type="button" autoFocus aria-label="关闭调音台" onClick={close}>×</button>
    </header>
    {editing ? <div className="mix-fx">
      {index === undefined && <nav aria-label="新增效果器">
        {(Object.keys(effects) as Slot[]).filter(key => isVocalEffect(key)
          ? vocalFx && !active.effects?.some(fx => fx.effect_id === key)
          : modern || !["saturation","ms_width","chorus"].includes(key)).map(key =>
          <button key={key} aria-pressed={selection.slot === key} onClick={() => select({ id: active.id, slot: key })}>
            {effects[key]}
          </button>)}
      </nav>}
      <EffectEditor key={JSON.stringify([active.id, selection.slot, index, existing?.parameters, existing?.spatial_mode])} slot={selection.slot}
        existing={existing} state={state} bar={bar} busy={busy}
        toggle={bypassed => index !== undefined && commit({ target: active.target, id: active.id, action: "bypass", index, bypassed })}
        apply={effect => commit(index === undefined ? { target: active.target, id: active.id, action: "add", effect }
          : { target: active.target, id: active.id, action: "parameters", index, parameters: effect.parameters!, spatial_mode: effect.spatial_mode })}>
        {selection.slot === "noise_reduction" && index !== undefined && <>
          <label>底噪谱<select value={existing?.profile_id ?? ""} onChange={e => commit({
            target: active.target, id: active.id, action: "parameters", index, parameters: {}, profile_id: e.target.value || null,
          })}>
            <option value="">自适应</option>
            {existing?.profile_id && !Object.hasOwn(state.noise_profiles ?? {}, existing.profile_id) &&
              <option value={existing.profile_id}>{existing.profile_id}</option>}
            {Object.entries(state.noise_profiles ?? {}).map(([profileId, profile]) =>
              <option key={profileId} value={profileId}>{profileId} · {(profile.frame_count / profile.sample_rate).toFixed(2)} 秒</option>)}
          </select></label>
          {captureTrack?.kind === "audio" && <button type="button" disabled={!canCapture}
            title={state.audio_stream_v1 ? "在播放范围起点附近的片段中查找约半秒的低电平底噪" : "从播放范围起点附近的片段截取约半秒，请将范围起点设在安静处"}
            onClick={() => void act(async () => {
              const learn = window.desktop.learnNoiseProfile;
              if (!learn) return;
              const request = await noiseCaptureWindow(id, active.id, state, bar);
              const learned = await learn(id, request);
              await window.desktop.mixerEdit(id, {
                target: "track", id: active.id, action: "parameters", index, parameters: {}, profile_id: learned.profile_id,
              }, learned.revision);
            })}>抓取底噪</button>}
        </>}
        {selection.slot === "compressor" && modern && active.target !== "group" && <div className="fx-sidechain">
          侧链源 {existing ? <select aria-label="侧链源" value={state.mix_buses?.sidechains?.find(s => s.target_id === active.id)?.source_id ?? ""}
            onChange={e => commit({ action: "sidechain", target: active.target, id: active.id, source_id: e.target.value || null })}>
            <option value="">无</option>
            {channels.filter(c => c.id !== active.id && c.target !== "master" && c.target !== "group").map(c =>
              <option key={c.id} value={c.id}>{c.label}</option>)}
          </select> : "插入后可设置"}
        </div>}
        {["compressor", "limiter"].includes(selection.slot) && <small>离线 GR · {gr
          ? "峰值 " + db(gr.peak_gr_db) + " / 平均 " + db(gr.avg_gr_db) : "不可用"}</small>}
      </EffectEditor>
    </div> : <div className="mixer-body">
      {optimization.card(preview)}
      <div className="mixer-strips">
      {renderChannels()}
      </div>
    </div>}
  </section>;

  function renderChannels() {
    const strips = channels.map(({ target, id: key, label, effects: chain }, i) => {
      const track = target === "track" ? state.tracks[i] : undefined;
      const open = key === detail;
      const bus = target === "group" ? groups.find(g => g.bus_id === key) : target === "return" ? returns.find(r => r.bus_id === key) : undefined;
      const gain = track?.mix.volume_db ?? (bus ? bus.gain_db ?? 0 : state.master?.mix.gain_db);
      const role = roles?.[key];
      const changed = optimization.result?.changes.find(c => c.target === target && c.id === key && c.field === "effects");
      const touched = changed || (track && optimization.result?.touched_track_ids.includes(key));
      const measured = target === "master" ? meter : readingTrack === key ? reading : undefined;
      const reductions = stats?.filter(row => row.node_id === nodeId(target, key)) ?? [];
      const slots = chain?.map((fx, index) => ({ fx, index })) ?? [];
      const inserts = slots.filter(({fx}) => fx.effect_id !== "limiter");
      const limiters = slots.filter(({fx}) => fx.effect_id === "limiter");
      function slotRow({fx, index}: typeof slots[number], position: number) {
        const slot = fx.effect_id as Slot;
        const name = slot === "eq" ? "EQ · 槽 " + (index + 1) : effects[slot] ?? slot;
        const fixed = slot === "limiter";
        const unavailable = isVocalEffect(slot) && !vocalFx;
        const highlight = changed && Array.isArray(changed.before) && Array.isArray(changed.after) &&
          JSON.stringify(changed.before[index]) !== JSON.stringify(changed.after[index]);
        return <div key={index} className="fx-slot" data-effect={slot} data-changed={highlight || undefined}>
          <button className="fx-open" disabled={busy || unavailable || !Object.hasOwn(effects, slot)}
            onClick={() => select({ id: key, slot, index })}>{name}</button>
          {fixed ? <small>推子后</small> : (["up", "down"] as const).map(direction =>
            <button key={direction} aria-label={(direction === "up" ? "上移" : "下移") + name}
              disabled={busy || unavailable || (direction === "up" ? position === 0 : position === inserts.length - 1)}
              onClick={() => commit({ target, id: key, action: "move", direction, index })}>{direction === "up" ? "↑" : "↓"}</button>)}
          <button aria-label={"旁通" + name} aria-pressed={bypassed(fx)} disabled={busy || unavailable}
            onClick={() => commit({ target, id: key, action: "bypass", index, bypassed: !bypassed(fx) })}>旁通</button>
          <button aria-label={"删除" + name} disabled={busy || unavailable}
            onClick={() => commit({ target, id: key, action: "remove", index })}>×</button>
        </div>;
      }
      const curves = state.mix_buses?.send_automation?.filter(c => c.source_id === key) ?? [];
      function sendFader({ bus_id, mute }: typeof returns[number]) {
          const send = state.mix_buses?.sends?.find(s => s.track_id === key && s.bus_id === bus_id);
          return <MixerFader key={bus_id} label={busName(bus_id) + "发送" + (mute ? " (静音)" : "")}
            trackName={label} min={-121} max={6} reset={-121} value={send?.gain_db ?? -121} disabled={busy}
            display={v => v < -120 ? "关闭" : db(v)}
            commit={v => void act(() => window.desktop.sendLevel(id, key, bus_id, v < -120 ? null : v, rev))}/>;
      }
      const eq = chain?.find(f => f.effect_id === "eq");
      return <div className="mixer-channel" key={key} data-channel={target} data-changed={!!touched || undefined}
        data-testid={`mixer-strip-${target}-${key}`} data-open={open || undefined}>
        <div className="channel-title">
          <button data-testid={`mixer-select-${key}`} title={label} aria-expanded={open} onClick={() => {
            setDetail(open ? undefined : key);
            if (track && !open) onFocus(key);
          }}>{open ? "▾" : "▸"} {label}</button>
          {touched && <small>AI</small>}
        </div>
        {(track || bus) && <MixerFader label="声像" trackName={label} min={-50} max={50}
          value={(track?.mix.pan ?? bus?.pan ?? 0) * 50} disabled={busy}
          display={v => v === 0 ? "C" : (v < 0 ? "L" : "R") + Math.abs(v)}
          commit={v => track ? void act(() => window.desktop.pan(id, key, v / 50, rev))
            : commit({ target: target === "group" ? "group" : "return", id: key, action: "pan", pan: v / 50 })}/>}
        <MixerFader label="增益" trackName={label} min={-120} max={6} value={gain ?? 0}
          disabled={busy || gain === undefined} display={db} commit={gain_db => commit({ target, id: key, gain_db })}/>

        {track && <div className="mixer-buttons">
          {(["mute","solo"] as const).map((param, j) =>
            <button key={param} aria-label={label + (j ? " 独奏" : " 静音")} aria-pressed={track.mix[param]}
              disabled={busy} onClick={() => void act(() => window.desktop.mix(id, key, param, !track.mix[param], rev))}>
              {j ? "S" : "M"}
            </button>)}
          {trackLock(track)}
        </div>}
        {bus && <div className="mixer-buttons">
          <button aria-label={label + " 静音"} aria-pressed={!!bus.mute} disabled={busy}
            onClick={() => commit({ target: target === "group" ? "group" : "return", id: key, action: "mute", mute: !bus.mute })}>M</button>
        </div>}
        {track && space && sendFader(space)}
        {extended && (target === "track" || target === "return") && curves.map(c =>
          <button key={c.bus_id} className="auto-badge" disabled={busy} data-testid={`clear-space-${key}-${c.bus_id}`}
            title="移除此发送的自动化" onClick={() => commit({ action: "space", target, id: key, bus_id: c.bus_id, range: null })}>
            {busName(c.bus_id)}自动化 ×</button>)}
        {open && <aside className="channel-detail" data-testid="mixer-inspector">
          <div className="channel-title"><strong>{role && role !== "unknown" ? role : "通道详情"}</strong>
            <button data-testid="mixer-add-fx" className="fx-add" aria-label={label + " FX"} disabled={!chain || busy}
              onClick={() => select({ id: key, slot: "eq" })}>+ FX</button></div>
          {track && modern && state.mix_v022_fx_v1 && <MixerFader label="Trim" trackName={label} min={-24} max={24}
            value={track.mix.input_trim_db ?? 0} disabled={busy} display={db}
            commit={input_trim_db => commit({ target: "track", id: key, action: "trim", input_trim_db })}/>}
          {track && extended && groups.length > 0 && <label>输出至 <select disabled={busy} data-testid="output-bus"
            value={track.output_bus ?? ""} onChange={e => commit({ target: "track", id: key, action: "output", output_bus: e.target.value || null })}>
            <option value="">Master</option>{groups.map(g => <option key={g.bus_id}>{g.bus_id}</option>)}
          </select></label>}
          {track && extended && space && !curves.some(c => c.bus_id === space.bus_id) &&
            <button disabled={busy || !chorus} data-testid="chorus-space"
              title={chorus ? chorus.name + " · 第 " + (chorus.start_bar + 1) + "–" + chorus.end_bar + " 小节" : "请先选择副歌小节范围"}
              onClick={() => chorus && commit({ action: "space", target: "track", id: key, bus_id: space.bus_id,
                range: [barBeat(state.timeline, chorus.start_bar), barBeat(state.timeline, chorus.end_bar)] })}>
              副歌加大空间{!chorus ? " · 先选小节" : chorus.name === "选区" ? " · 选区" : ""}</button>}
          {track && returns.filter(r => r !== space).map(sendFader)}
          {target === "return" && controls.eq.slice(0, 2).map(([param, name, min, max]) =>
            <MixerFader key={param} label={name} trackName={label} min={min} max={max} disabled={busy}
              value={eq?.parameters?.[param] ?? 0} display={n => n ? Math.round(n) + " Hz" : "关闭"}
              commit={n => commit({ target, id: key, effect: { effect_id: "eq", parameters: { [param]: Math.round(n) } } })}/>)}
          {inserts.map(slotRow)}
          {limiters.map(slotRow)}
          {track && <div className="mixer-buttons">
            <button aria-label={"试听 " + label} disabled={rendering} onClick={() => audition(key)}>▶</button>
            {track.kind === "midi" && <button className="preset-pill" title={presetLabel(track)}
              aria-label={"更换音色 " + label} disabled={busy} onClick={() => onRebind(track)}>{presetLabel(track)}</button>}
          </div>}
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
        </aside>}
      </div>;
    });
    if (!expanded || !groups.length) return strips;
    const start = state.tracks.length;
    return <>
      {strips.slice(0, start)}
      <div id="mixer-group-strips" data-testid="subgroup-section" role="group" aria-label="分组总线" ref={groupStart}>
        {strips.slice(start, start + groups.length)}
      </div>
      {strips.slice(start + groups.length)}
    </>;
  }
}
