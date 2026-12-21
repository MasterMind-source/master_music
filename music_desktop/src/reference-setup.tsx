import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { isReferenceMeter, referenceMeters } from "./desktop-types";
import type {
  ReferenceCalibrationInput,
  ReferenceAsset,
  ReferenceBundleEntry,
  ReferenceFactProfile,
  ReferenceImportReceipt,
  ReferenceRange,
  ReferenceReading,
  ReferenceSourceMode,
  ReferenceStem,
  SkillDetail,
  SkillSummary,
} from "./desktop-types";
import type { ModelPick } from "./composer-options";
import type { AudioStatus, ListeningNote } from "./native-audio";
import { makeImportId } from "./reference-import-id.mts";

const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

const sourceModeOptions: Array<{ value: ReferenceSourceMode; label: string }> = [
  { value: "full_mix", label: "完整混音（分轨分离 + 扒谱）" },
  { value: "solo_piano", label: "独奏钢琴（优先钢琴转录 + 踏板）" },
  { value: "solo_monophonic", label: "独奏单音 / 人声（保留弯音）" },
];

type RangeFields = { start: string; end: string };
type ReferenceEdits = {
  bpm: string;
  meter: string;
  sourceMode: ReferenceSourceMode;
  downbeat?: number | null;
  downbeatText?: string;
  range?: RangeFields;
  trim?: ReferenceCalibrationInput["trim_leading_silence"];
  chords?: Record<string, string>;
};
function referenceEdits(reading?: ReferenceReading): ReferenceEdits {
  return { bpm: "", meter: "", trim: reading?.calibration.trim_leading_silence ?? "none",
    chords: reading?.calibration.chords, sourceMode: reading?.preview?.source_mode ?? reading?.bundle?.source_mode ?? "full_mix" };
}

function draftIdentity(reading: ReferenceReading) {
  return JSON.stringify([reading.reading_key, reading.bundle?.bundle_id, reading.preview?.preview_id, reading.calibration]);
}

const roleLabels: Record<string, string> = {
  melody: "主旋律",
  lead: "主奏",
  harmony: "和声",
  bass: "贝斯",
  drums: "鼓组",
  strings: "弦乐",
};

const stemLabels: Record<string, string> = {
  vocals: "人声",
  drums: "鼓组",
  bass: "贝斯",
  guitar: "吉他",
  piano: "钢琴",
  other: "其他",
};

const bandOrder = ["sub", "low", "low_mid", "mid", "presence", "air"] as const;
const bandLabels: Record<(typeof bandOrder)[number], string> = {
  sub: "极低",
  low: "低频",
  low_mid: "中低",
  mid: "中频",
  presence: "临场",
  air: "空气",
};

const pitchNames = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
function midiPitchName(pitch: number): string {
  const clamped = Math.max(0, Math.min(127, Math.round(pitch)));
  return `${pitchNames[clamped % 12]}${Math.floor(clamped / 12) - 1}`;
}

function formatLufs(stem: ReferenceStem): string {
  if (stem.relative_lufs !== null && Number.isFinite(stem.relative_lufs)) {
    const sign = stem.relative_lufs > 0 ? "+" : "";
    return `${sign}${stem.relative_lufs.toFixed(1)} LU`;
  }
  if (stem.integrated_lufs !== null && Number.isFinite(stem.integrated_lufs)) {
    return `${stem.integrated_lufs.toFixed(1)} LUFS`;
  }
  return "静音";
}

function ReferenceRangeForm({ reading, audio, canSeek, busy, fields, onEdit, onRange }: {
  reading: ReferenceReading;
  audio: RefObject<HTMLAudioElement | null>;
  canSeek: boolean;
  busy: boolean;
  fields?: RangeFields;
  onEdit: (fields: RangeFields) => void;
  onRange: (range: ReferenceRange | null) => void;
}) {
  const { start, end } = fields ?? { start: String(reading.range.start), end: String(Number(reading.range.end.toFixed(3))) };
  const setStart = (value: string) => onEdit({ start: value, end });
  const setEnd = (value: string) => onEdit({ start, end: value });
  function capture(set: (value: string) => void) {
    const element = audio.current;
    if (!element) return;
    element.pause();
    set(element.currentTime.toFixed(3));
  }
  return (
    <form aria-label="参考曲分析片段" onSubmit={event => {
      event.preventDefault();
      onRange({ start: Number(start), end: Number(end) });
    }}>
      <label>片段起点（秒）<input type="number" min="0" step="any" required value={start}
        disabled={busy} onChange={event => setStart(event.currentTarget.value)} /></label>
      <label>片段终点（秒）<input type="number" min="0" step="any" required value={end}
        disabled={busy} onChange={event => setEnd(event.currentTarget.value)} /></label>
      <div className="reference-player-actions">
        <button type="button" disabled={busy || !canSeek} onClick={() => capture(setStart)}>以播放位置设起点</button>
        <button type="button" disabled={busy || !canSeek} onClick={() => capture(setEnd)}>以播放位置设终点</button>
        <button disabled={busy}>分析此片段</button>
        {reading.segment && <button type="button" disabled={busy} onClick={() => onRange(null)}>恢复整段分析</button>}
      </div>
    </form>
  );
}

function ReferencePlayer({ id, reading, audio, downbeat, pending, busy, readOnly, rangeFields, onRangeEdit, downbeatText, onDownbeatEdit, onMark, onClear, onRange, onPlay }: {
  id: string;
  reading: ReferenceReading;
  audio: RefObject<HTMLAudioElement | null>;
  downbeat: number | undefined;
  pending: boolean;
  busy: boolean;
  readOnly: boolean;
  rangeFields?: RangeFields;
  onRangeEdit: (fields: RangeFields) => void;
  downbeatText?: string;
  onDownbeatEdit: (text: string) => void;
  onMark: (time: number) => void;
  onClear: () => void;
  onRange: (range: ReferenceRange | null) => void;
  onPlay: () => void;
}) {
  const [url, setUrl] = useState<string>();
  const [position, setPosition] = useState<number>();
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    let issued: string | undefined;
    const release = (media: string) => void window.desktop.releaseReferenceAudio(id, media).catch(() => {});
    void window.desktop.referenceAudio(id, reading.reference_id).then(media => {
      if (live) {
        issued = media;
        setUrl(media);
      } else release(media);
    }).catch(() => {
      if (live) setError("参考音频暂时无法试听。");
    });
    return () => {
      live = false;
      if (issued) release(issued);
    };
  }, [id, reading.reference_id]);
  useEffect(() => {
    const element = audio.current;
    return () => element?.pause();
  }, [url, audio]);
  const { start, end } = reading.range;
  const inRange = (time: number | undefined): time is number => time !== undefined && time >= start && time < end;
  return (
    <div className="reference-player">
      {url && <audio ref={audio} src={url} controls preload="metadata" aria-label="参考原音"
        onLoadedMetadata={event => setPosition(event.currentTarget.currentTime)}
        onTimeUpdate={event => setPosition(event.currentTarget.currentTime)}
        onPlay={onPlay}
        onError={() => { setPosition(undefined); setError("当前播放器无法解码此文件，可换用 WAV。"); }} />}
      {error && <small role="alert">{error}</small>}
      {!readOnly && !error && (
        <>
          <div className="reference-player-actions">
            <button disabled={busy || !inRange(position)} onClick={() => {
              const element = audio.current;
              if (element && inRange(element.currentTime)) {
                element.pause();
                const rounded = Math.round(element.currentTime * 1000) / 1000;
                onMark(inRange(rounded) ? rounded : element.currentTime);
              }
            }}>标为首拍</button>
            {downbeat !== undefined && <button disabled={busy || position === undefined} onClick={() => {
              if (audio.current) audio.current.currentTime = downbeat;
            }}>定位首拍</button>}
            {(pending || downbeat !== undefined) && <button disabled={busy} onClick={onClear}>
              {pending ? "撤销本次首拍调整" : "清除首拍"}
            </button>}
          </div>
          {downbeat === undefined ? <output aria-label="参考曲首拍">未标记首拍{pending && " · 提取时生效"}</output> : (
            <label>
              <output aria-label="参考曲首拍">{`首拍 ${downbeat.toFixed(3)} 秒`}{pending && " · 提取时生效"}</output>
              <input aria-label="首拍微调秒数" type="number" min={start} max={end} step="0.001"
                disabled={busy} value={downbeatText ?? downbeat}
                onChange={event => onDownbeatEdit(event.currentTarget.value)} />
            </label>
          )}
          {position !== undefined && !inRange(position) && <small>播放位置在分析范围外，可改选分析片段。</small>}
        </>
      )}
      {!readOnly && !error && <details>
        <summary>分析片段</summary>
        <ReferenceRangeForm key={reading.reading_key} reading={reading} audio={audio}
          canSeek={position !== undefined} busy={busy} fields={rangeFields} onEdit={onRangeEdit} onRange={onRange} />
      </details>}
    </div>
  );
}

function FactProfileCard({ profile }: { profile: ReferenceFactProfile }) {
  const stems = Object.entries(profile.stems);
  const roles = Object.entries(profile.roles);
  return (
    <details className="reference-card" aria-label="客观事实画像">
      <summary>
        <span>客观事实画像</span>
        <small>
          {profile.event_source === "transcription" ? "本地扒谱" : profile.event_source === "heuristic_transcription" ? "扒谱草稿" : "基础信号"}
          {stems.length ? ` · ${stems.length} 分轨信号` : ""}
          {roles.length ? ` · ${roles.length} 角色统计` : ""}
        </small>
      </summary>
      <div className="reference-card-body">
        {!!stems.length && (
          <div className="fact-section">
            <small className="fact-heading">分轨响度与 6 段频谱（K-weighted LUFS）</small>
            {stems.map(([name, signal]) => (
              <div className="fact-stem-row" key={name}>
                <div className="fact-stem-meta">
                  <span>{stemLabels[name] ?? name}</span>
                  <small>
                    {signal.integrated_lufs !== null ? `${signal.integrated_lufs.toFixed(1)} LUFS` : "静音"}
                    {signal.spectral_centroid_hz !== null ? ` · 质心 ${Math.round(signal.spectral_centroid_hz)} Hz` : ""}
                    {` · 宽度 ${Math.round(signal.stereo_width * 100)}%`}
                  </small>
                </div>
                <div className="fact-spectrum" aria-label={`${stemLabels[name] ?? name} 6 段频谱`}>
                  {bandOrder.map(band => {
                    const share = Math.max(0, Math.min(1, signal.spectrum_bands[band] ?? 0));
                    return (
                      <span key={band} title={`${bandLabels[band]} ${(share * 100).toFixed(0)}%`}>
                        <i style={{ height: `${Math.max(8, Math.round(share * 100))}%` }} />
                      </span>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        {!!roles.length && (
          <div className="fact-section">
            <small className="fact-heading">角色音域、密度与原始微时序</small>
            {roles.map(([role, stats]) => stats && (
              <div className="fact-role-row" key={role}>
                <span>{roleLabels[role] ?? role}</span>
                <small>
                  {stats.note_count} 音 · {stats.notes_per_second.toFixed(1)}/s
                  {stats.pitch_range ? ` · ${midiPitchName(stats.pitch_range[0])}–${midiPitchName(stats.pitch_range[1])}` : ""}
                  {stats.velocity ? ` · 力度 ${Math.round(stats.velocity.p10)}/${Math.round(stats.velocity.p50)}/${Math.round(stats.velocity.p90)}` : ""}
                  {stats.onset_offset_ms ? ` · 偏移 ${stats.onset_offset_ms.mean >= 0 ? "+" : ""}${stats.onset_offset_ms.mean.toFixed(1)}±${stats.onset_offset_ms.std.toFixed(1)}ms` : ""}
                </small>
              </div>
            ))}
          </div>
        )}
      </div>
    </details>
  );
}

export function ReferenceSetup({
  id,
  audio,
  stemAudio: stemAudioRef,
  onClose,
  revision = 0,
  isEmptyProject = false,
  renderRange,
  renderSeconds,
  modelPick,
  onSaved,
  onPlay,
  onImported,
  onUseAuditionNote,
  onUseReference,
  onReferenceChange,
  onSkillsChanged,
  onOpenSkillSettings,
}: {
  id: string;
  audio: RefObject<HTMLAudioElement | null>;
  stemAudio: RefObject<HTMLAudioElement | null>;
  onClose: () => void;
  revision?: number;
  isEmptyProject?: boolean;
  renderRange?: [number, number];
  renderSeconds?: number;
  modelPick?: ModelPick;
  onSaved: (bundle: string) => void;
  onPlay: () => void;
  onImported?: () => void;
  onUseAuditionNote?: (text: string) => void;
  onUseReference?: (asset: ReferenceAsset) => void;
  onReferenceChange?: () => void;
  onSkillsChanged?: (skills: SkillSummary[]) => void;
  onOpenSkillSettings?: () => void;
}) {
  const [reading, setReading] = useState<ReferenceReading>();
  const preview = reading?.preview;
  const [bundles, setBundles] = useState<ReferenceBundleEntry[]>([]);
  const [bundleListError, setBundleListError] = useState(false);
  const draft = preview ?? reading?.bundle;
  const midi = draft?.midi;
  const midiFacts = draft?.fact_profile?.event_source === "midi" ? draft.fact_profile : undefined;
  const bundleId = reading?.bundle?.bundle_id;
  const readOnly = reading?.bundle?.validity === "invalidated";
  const previewId = preview?.preview_id;
  const asset: ReferenceAsset | undefined = previewId ? { previewId } : bundleId ? { bundleId } : undefined;
  const canGenerateSkill = !!preview || reading?.bundle?.can_generate_skill === true;
  const [edits, setEdits] = useState(referenceEdits);
  const { bpm: bpmField, meter: meterField, sourceMode, downbeat: pendingDownbeat, downbeatText, range: rangeFields } = edits;
  const draftStorage = "reference-draft-" + id;
  const closeButton = useRef<HTMLButtonElement>(null);
  const extraction = useRef(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [status, setStatus] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState("");

  // Stem A/B audition state
  const [stems, setStems] = useState<ReferenceStem[]>([]);
  const [activeStem, setActiveStem] = useState<string | null>(null);
  const pendingStemSeek = useRef<{ time: number; play: boolean } | null>(null);

  // Selective track import state
  const [selectedTracks, setSelectedTracks] = useState<number[]>([]);
  const [applyTempoMap, setApplyTempoMap] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [retryImportId, setRetryImportId] = useState<string>();
  const [importReceipt, setImportReceipt] = useState<ReferenceImportReceipt>();
  const [importError, setImportError] = useState("");

  // Independent toolless listening note state
  const [audioStatus, setAudioStatus] = useState<AudioStatus>();
  const [listeningConsent, setListeningConsent] = useState(false);
  const [listeningTarget, setListeningTarget] = useState<"reference" | "render">("reference");
  const [listeningTurnId, setListeningTurnId] = useState<string>();
  const listeningBusy = !!listeningTurnId;
  const [listeningNote, setListeningNote] = useState<ListeningNote>();
  const [listeningError, setListeningError] = useState("");

  // Project-level reference skill state
  const [skillBusy, setSkillBusy] = useState(false);
  const [createdSkill, setCreatedSkill] = useState<SkillDetail>();
  const [skillMessage, setSkillMessage] = useState("");
  const [skillError, setSkillError] = useState("");

  const alive = useRef(false);
  const pending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (extraction.current) void window.desktop.cancelReferencePreview(id).catch(() => {});
    };
  }, [id]);
  useLayoutEffect(() => { closeButton.current?.focus(); }, []);
  useLayoutEffect(() => {
    if (!reading) return;
    try {
      localStorage.setItem(draftStorage, JSON.stringify({ identity: draftIdentity(reading), edits }));
    } catch {}
  }, [draftStorage, reading, edits]);
  useEffect(() => {
    let live = true;
    void window.desktop.listReferenceBundles(id).then(result => {
      if (live) { setBundles(result); setBundleListError(false); }
    }).catch(() => {
      if (live) setBundleListError(true);
    });
    return () => { live = false; };
  }, [id]);
  useEffect(() => {
    let live = true;
    void window.desktop.currentReference(id).then(result => {
      if (result && live && !pending.current) {
        showReference(result);
        try {
          const stored = JSON.parse(localStorage.getItem(draftStorage) ?? "null");
          if (stored?.identity === draftIdentity(result)) setEdits(stored.edits);
        } catch {}
      }
    }).catch(() => {
      if (live && !pending.current) setError("参考曲资料暂时无法读取，可重新选择音频。");
    });
    return () => { live = false; };
  }, [id, draftStorage]);

  // Check native audio capability when panel opens
  useEffect(() => {
    let live = true;
    setAudioStatus(undefined);
    const unsubscribe = window.desktop.providers.onGeneration(() => setAudioStatus(undefined));
    void window.desktop.audioCapabilityStatus(id, modelPick).then(result => {
      if (!live) return;
      if ("ok" in result) {
        setAudioStatus({ endpointKey: "", enabled: false, verified: false, mode: "fact-only" });
      } else {
        setAudioStatus(result);
      }
    }).catch(() => {
      if (live) setAudioStatus({ endpointKey: "", enabled: false, verified: false, mode: "fact-only" });
    });
    return () => { live = false; unsubscribe(); };
  }, [id, modelPick?.providerId, modelPick?.modelId]);

  const canRender = revision > 0 && !isEmptyProject && renderRange && renderSeconds !== undefined && renderSeconds > 0 &&
    renderRange[1] - renderRange[0] < 32;
  const render = listeningTarget === "render" && canRender;
  const clipRange = render
    ? { start: 0, end: Math.min(120, renderSeconds) }
    : reading && { start: reading.range.start, end: Math.min(reading.range.end, reading.range.start + 120) };
  const activeTurn = useRef<string | undefined>(undefined);
  useLayoutEffect(() => {
    setListeningConsent(false);
    setListeningNote(undefined);
    setListeningError("");
    setListeningTurnId(undefined);
    return () => {
      if (activeTurn.current) void window.desktop.cancelListeningNote(id, activeTurn.current).catch(() => {});
      activeTurn.current = undefined;
    };
  }, [id, audioStatus?.endpointKey, listeningTarget, reading?.reading_key, clipRange?.start, clipRange?.end,
      render && revision, render && renderRange?.[0], render && renderRange?.[1]]);

  useEffect(() => {
    setImportReceipt(undefined);
    setImportError("");
    setRetryImportId(undefined);
    setCreatedSkill(undefined);
    setSkillMessage("");
    setSkillError("");
    const defaults = readOnly ? [] : (draft?.tracks ?? []).filter(t => t.note_count > 0).map(t => t.index);
    setSelectedTracks(defaults);
    setApplyTempoMap(false);
  }, [id, draft, readOnly]);

  useEffect(() => {
    setActiveStem(null);
    setStems([]);
    pendingStemSeek.current = null;
    if (!asset || readOnly || midi) return;
    let live = true;
    let issued: ReferenceStem[] = [];
    void window.desktop.getReferenceStems(id, asset).then(result => {
      if (live) {
        issued = result;
        setStems(result);
      } else {
        for (const stem of result) void window.desktop.releaseReferenceAudio(id, stem.url).catch(() => {});
      }
    }).catch(() => {
      if (live) setStems([]);
    });
    return () => {
      live = false;
      for (const stem of issued) void window.desktop.releaseReferenceAudio(id, stem.url).catch(() => {});
    };
  }, [id, previewId, bundleId, readOnly, midi]);
  useEffect(() => {
    const element = stemAudioRef.current;
    return () => element?.pause();
  }, [stems, activeStem, stemAudioRef]);

  const committedDownbeat = reading?.calibration.downbeat_seconds;
  const typedDownbeat = downbeatText === undefined || downbeatText === "" ? NaN : Number(downbeatText);
  const invalidDownbeat = downbeatText !== undefined && (!reading || !Number.isFinite(typedDownbeat) ||
    typedDownbeat < reading.range.start || typedDownbeat >= reading.range.end);
  const downbeat = downbeatText !== undefined && !invalidDownbeat ? typedDownbeat
    : pendingDownbeat === undefined ? committedDownbeat : pendingDownbeat ?? undefined;
  const pendingMark = invalidDownbeat || downbeat !== committedDownbeat;
  const baseline = referenceEdits(reading);
  const rangeChanged = !!(rangeFields && reading && (
    rangeFields.start === "" || rangeFields.end === "" || Number(rangeFields.start) !== reading.range.start ||
    Number(rangeFields.end) !== Number(reading.range.end.toFixed(3))
  ));
  const draftStale = !!draft && (
    (!!midi && (edits.trim !== baseline.trim || JSON.stringify(edits.chords ?? {}) !== JSON.stringify(baseline.chords ?? {}))) ||
    pendingMark || rangeChanged || sourceMode !== baseline.sourceMode ||
    (!!bpmField && Number(bpmField) !== (reading?.calibration.bpm ?? draft.bpm)) ||
    (!!meterField && meterField !== `${draft.meter.numerator}/${draft.meter.denominator}`));
  function edit(fields: Partial<ReferenceEdits>) {
    setEdits(current => ({ ...current, ...fields }));
    setAcknowledged(false);
  }

  const currentStem = stems.find(s => s.name === activeStem);

  function switchAudition(targetStem: ReferenceStem | null) {
    const orig = audio.current;
    const stemEl = stemAudioRef.current;
    if (!targetStem) {
      const wasPlaying = !!stemEl && !stemEl.paused;
      const offset = currentStem?.start_seconds ?? reading?.range.start ?? 0;
      const time = stemEl ? offset + stemEl.currentTime : undefined;
      stemEl?.pause();
      setActiveStem(null);
      if (orig && time !== undefined && Number.isFinite(time)) {
        orig.currentTime = Math.max(0, time);
        if (wasPlaying) {
          onPlay();
          void orig.play().catch(() => {});
        }
      }
      return;
    }
    const fromStem = currentStem;
    const wasPlaying = fromStem ? (!!stemEl && !stemEl.paused) : (!!orig && !orig.paused);
    const refTime = fromStem && stemEl
      ? fromStem.start_seconds + stemEl.currentTime
      : orig ? orig.currentTime : targetStem.start_seconds;
    const targetTime = Math.max(0, refTime - targetStem.start_seconds);
    orig?.pause();
    stemEl?.pause();
    pendingStemSeek.current = { time: targetTime, play: wasPlaying };
    setActiveStem(targetStem.name);
  }

  async function run(label: string, operation: () => Promise<void>, isExtract = false) {
    if (pending.current) return;
    onReferenceChange?.();
    pending.current = true;
    setError("");
    setStatus(label);
    setExtracting(isExtract);
    extraction.current = isExtract;
    try {
      await operation();
    } catch (cause) {
      if (alive.current) {
        const message = String(cause);
        if (/reference_(preview_required|calibration_changed)|参考预览已变更/.test(message)) {
          setReading(current => current && { ...current, preview: undefined });
          setError("参考曲预览已过期，请重新提取。");
        } else if (message.includes("reference_bundle_exists")) {
          setError("这个版本已保存，可从已保存参考曲列表选用。");
        } else {
          setError(message.replace(/^Error: /, ""));
        }
      }
    } finally {
      pending.current = false;
      extraction.current = false;
      if (alive.current) {
        setStatus("");
        setExtracting(false);
      }
    }
  }

  function showReference(result: ReferenceReading) {
    setReading(result);
    setEdits(referenceEdits(result));
    setAcknowledged(false);
    setListeningNote(undefined);
    setListeningError("");
  }

  async function handleImportTracks() {
    if (!asset || readOnly || draftStale || !selectedTracks.length || importBusy) return;
    setImportBusy(true);
    setImportError("");
    const importId = retryImportId ?? makeImportId();
    try {
      const receipt = await window.desktop.importReferenceTracks(id, {
        ...asset,
        revision,
        importId,
        trackIndexes: selectedTracks,
        applyTempoMap: isEmptyProject && applyTempoMap,
      });
      if (receipt.status !== "uncertain" && receipt.track_ids.length > 0) onImported?.();
      if (!alive.current) return;
      setImportReceipt(receipt);
      if (receipt.status === "uncertain") {
        setRetryImportId(importId);
      } else {
        setRetryImportId(undefined);
      }
    } catch (cause) {
      if (alive.current) setImportError(String(cause).replace(/^Error: /, ""));
    } finally {
      if (alive.current) setImportBusy(false);
    }
  }

  async function handleListeningNote() {
    if (!reading || !clipRange || audioStatus?.mode !== "native-audio" || !listeningConsent || activeTurn.current) return;
    setListeningConsent(false);
    setListeningError("");
    setListeningNote(undefined);
    const turnId = crypto.randomUUID();
    activeTurn.current = turnId;
    setListeningTurnId(turnId);
    try {
      const source = render && renderRange
        ? { kind: "render" as const, revision, startBar: renderRange[0] - 1, endBar: renderRange[1] }
        : { kind: "reference" as const, referenceId: reading.reference_id, readingKey: reading.reading_key };
      const result = await window.desktop.analyzeListeningNote(id, {
        turnId, source, clipRange, targetEndpoint: audioStatus.endpointKey, consent: true,
        bounds: { formats: ["mp3", "wav"], intervals: [clipRange], maxBytes: 2 * 1024 * 1024, maxTransmissions: 2 },
      }, modelPick);
      if (activeTurn.current !== turnId) return;
      if ("ok" in result && !result.ok) {
        setListeningError(result.message);
      } else {
        setListeningNote(result);
      }
    } catch {
      if (activeTurn.current === turnId) setListeningError("暂时无法生成听感笔记，仍可查看本地音频分析。");
    } finally {
      if (activeTurn.current === turnId) {
        activeTurn.current = undefined;
        setListeningTurnId(undefined);
      }
    }
  }

  async function handleGenerateSkill() {
    if (!asset || readOnly || draftStale || !canGenerateSkill || skillBusy) return;
    onReferenceChange?.();
    setSkillBusy(true);
    setSkillError("");
    setSkillMessage("");
    try {
      const generated = await window.desktop.generateReferenceSkillDraft(
        id,
        asset,
        listeningNote?.note,
      );
      const saved = await window.desktop.saveProjectSkill(id, {
        id: generated.id,
        name: generated.name,
        description: generated.description,
        category: generated.category ?? "custom",
        allow_implicit_invocation: generated.allow_implicit_invocation ?? true,
        body: generated.body,
      });
      if (!alive.current) return;
      setCreatedSkill(saved);
      setSkillMessage("已创建项目参考技能（默认关闭，请审阅后启用）。");
      const nextList = await window.desktop.skills.list(id);
      if (alive.current) onSkillsChanged?.(nextList);
    } catch (cause) {
      if (alive.current) setSkillError(String(cause).replace(/^Error: /, ""));
    } finally {
      if (alive.current) setSkillBusy(false);
    }
  }

  async function enableCreatedSkill() {
    if (!createdSkill || skillBusy) return;
    setSkillBusy(true);
    setSkillError("");
    try {
      const next = await window.desktop.skills.setMode(id, createdSkill.id, midi ? "pinned" : "auto", {
        source: createdSkill.source,
        bodySha256: createdSkill.bodySha256,
      });
      if (!alive.current) return;
      const updated = next.find(item => item.id === createdSkill.id);
      setCreatedSkill(prev => prev ? { ...prev, mode: updated?.mode ?? "auto" } : prev);
      setSkillMessage(midi ? "已启用并固定 MIDI 参考技能。" : "已启用该项目参考技能（自动按需加载）。");
      onSkillsChanged?.(next);
    } catch (cause) {
      if (alive.current) setSkillError(String(cause).replace(/^Error: /, ""));
    } finally {
      if (alive.current) setSkillBusy(false);
    }
  }

  const step = reading?.saved && !draftStale ? 3 : draft && !draftStale ? 2 : reading ? 1 : 0;
  const steps = ["选择参考曲", "分析与校准", "核对与保存", "使用参考曲"];
  return (
    <section id="reference-dock" className="reference-setup" aria-label="参考曲校准" data-draft-stale={draftStale}
      onKeyDown={event => {
        if (event.key === " " || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z")) {
          event.stopPropagation();
        }
      }}>
      <header>
        <strong>参考曲</strong>
        <div className="reference-progress">
          <span>{step + 1}/{steps.length} · {steps[step]}</span>
          <progress aria-label="参考曲步骤" value={step + 1} max={steps.length} />
        </div>
        <button ref={closeButton} type="button" aria-label="关闭参考曲" onClick={onClose}>×</button>
      </header>
      <div className="reference-dock-body">
      <button disabled={!!status || importBusy || skillBusy} onClick={() => void run("正在读取参考曲…", async () => {
        audio.current?.pause();
        stemAudioRef.current?.pause();
        const result = await window.desktop.readReference(id);
        if (result && alive.current) showReference(result);
      })}>{reading ? "更换参考曲" : "选择音频或 MIDI 并分析"}</button>
      {!!bundles.length && <label>已保存参考曲
        <select value="" disabled={!!status || importBusy || skillBusy} onChange={event => {
          const selected = event.currentTarget.value;
          void run("正在读取已保存参考曲…", async () => {
            const result = await window.desktop.selectReferenceBundle(id, selected);
            if (alive.current) showReference(result);
          });
        }}>
          <option value="" disabled>{reading?.saved ? "选择其他条目或重新绑定" : "选择参考资产"}</option>
          {bundles.map(bundle => <option key={bundle.bundle_id} value={bundle.bundle_id}>
            {bundle.name} · {bundle.analyzed_range_seconds
              ? `${bundle.analyzed_range_seconds.start.toFixed(1)}–${bundle.analyzed_range_seconds.end.toFixed(1)} 秒` : "MIDI"}
            {bundle.validity === "invalidated" ? "（已失效）" : ""}
          </option>)}
        </select>
      </label>}
      {bundleListError && <small role="status">已保存参考曲列表暂时无法读取。</small>}
      {reading && (
        <>
          <small>
            <strong>{reading.name}</strong> · {reading.range.start.toFixed(1)}–{reading.range.end.toFixed(1)} 秒
            {reading.segment ? " · 分段分析" : reading.truncated ? " · 已截取用于分析" : ""}
          </small>
          {!midi && !reading.reference_id && <small role="status">参考原音副本暂不可用。</small>}
          {!!reading.reference_id && <ReferencePlayer key={bundleId ?? reading.reference_id} id={id} reading={reading}
            audio={audio} downbeat={downbeat ?? undefined} pending={pendingMark} busy={!!status} readOnly={readOnly}
            rangeFields={rangeFields} onRangeEdit={range => edit({ range })}
            downbeatText={downbeatText} onDownbeatEdit={downbeatText => edit({ downbeatText })}
            onMark={downbeat => edit({ downbeat, downbeatText: undefined })}
            onRange={range => {
              audio.current?.pause();
              stemAudioRef.current?.pause();
              void run("正在读取分析范围…", async () => {
                const result = await window.desktop.readReferenceRange(id, reading.reference_id, range);
                if (!alive.current) return;
                if (result.reading_key !== reading.reading_key) showReference(result);
                else {
                  setReading({ ...result, preview });
                  edit({ range: undefined });
                }
              });
            }}
            onClear={() => edit({ downbeat: pendingMark ? undefined : null, downbeatText: undefined })} onPlay={() => {
              stemAudioRef.current?.pause();
              setActiveStem(null);
              onPlay();
            }} />}
          {!midi && !reading.saved && <dl>
            <dt>估计速度</dt><dd>{reading.tempo ? `${reading.tempo.bpm} BPM · ${percent(reading.tempo.confidence)}` : "未识别"}</dd>
            <dt>估计拍号</dt><dd>{reading.meter ? `${reading.meter.numerator}/${reading.meter.denominator} · ${percent(reading.meter.confidence)}` : "未识别"}</dd>
            <dt>估计调性</dt><dd>{reading.key ? `${reading.key.key_string} · ${percent(reading.key.confidence)}` : "未识别"}</dd>
          </dl>}
          {reading.saved && <small role="status">{readOnly ? "参考资产已失效，仅可查看。" : "参考曲已保存。"}
            {reading.binding_pending && " 工作台绑定待保存，可再次选择此条目。"}
          </small>}
          {midi && <section className="reference-card" aria-label="MIDI 拍位诊断">
            <strong>SMF · {midi.ppq} PPQ · {draft.tracks?.length} 条逻辑轨</strong>
            <dl>
              <dt>原始网格</dt><dd>{midi.source_bpm} BPM · 十六分对齐 {(midi.alignment * 100).toFixed(2)}%（±10 tick）</dd>
              <dt>前导静音</dt><dd>{midi.leading_beats.toFixed(2)} 拍 · 已裁 {midi.trim_beats.toFixed(2)} 拍</dd>
              <dt>原始时间图</dt><dd>{midi.tempo_points} 个速度点 · {midi.meter_points} 个拍号点</dd>
            </dl>
            <small>保留原始音符拍位。手动指定速度或拍号时，该项全曲固定。</small>
          </section>}
          {!readOnly && (!!reading.reference_id || midi) && <form key={reading.reading_key}
            onSubmit={event => {
              event.preventDefault();
              if (rangeChanged || invalidDownbeat) return;
              const estimate = reading.meter && `${reading.meter.numerator}/${reading.meter.denominator}`;
              const bpm = bpmField ? Number(bpmField)
                : downbeat != null ? reading.calibration.bpm ?? reading.tempo?.bpm : undefined;
              const signature = meterField || (downbeat != null && (reading.calibration.meter ?? estimate));
              const meter = isReferenceMeter(signature) ? signature : undefined;
              if (downbeat != null && (bpm === undefined || meter === undefined)) {
                setError("标记首拍后，请明确校准 BPM 和拍号。");
                return;
              }
              const calibration: ReferenceCalibrationInput = midi
                ? { bpm, meter, trim_leading_silence: edits.trim, chords: edits.chords }
                : { bpm, meter, downbeat_seconds: pendingMark ? downbeat ?? null : undefined };
              setAcknowledged(false);
              audio.current?.pause();
              stemAudioRef.current?.pause();
              void run(midi ? "正在重算 MIDI 小节…" : "正在提取参考和弦与分轨扒谱…", async () => {
                try {
                  const preview = await window.desktop.extractReference(id, reading.reading_key, calibration, midi ? undefined : sourceMode);
                  const current = await window.desktop.currentReference(id);
                  if (alive.current && current) showReference({ ...current, preview });
                } catch (cause) {
                  const current = await window.desktop.currentReference(id).catch(() => null);
                  if (alive.current && current) setReading(current);
                  throw cause;
                }
              }, true);
            }}>
            {midi ? <label>前导静音<select name="trim" disabled={!!status} value={edits.trim}
              onChange={event => edit({ trim: event.currentTarget.value as ReferenceEdits["trim"] })}>
              <option value="none">保留</option><option value="bar">裁至首音所在小节</option>
              <option value="first_note">裁至首音</option>
            </select></label> : <label>提取模式<select name="source_mode" value={sourceMode} disabled={!!status}
              onChange={event => edit({ sourceMode: event.currentTarget.value as ReferenceSourceMode })}>
              {sourceModeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select></label>}
            <label>校准 BPM<input name="bpm" type="number" min="40" max="240" step="any"
              disabled={!!status} value={bpmField} onChange={event => edit({ bpm: event.currentTarget.value })}
              placeholder={String(reading.calibration.bpm ?? reading.tempo?.bpm ?? draft?.bpm ?? "")} /></label>
            <label>校准拍号<select name="meter" disabled={!!status} value={meterField} onChange={event => edit({ meter: event.currentTarget.value })}>
              <option value="">{reading.calibration.meter ? `沿用 ${reading.calibration.meter}` : "沿用当前参考拍号"}</option>
              {referenceMeters.map(meter => <option key={meter}>{meter}</option>)}
            </select></label>
            <small>可校准和分析扩展拍号。编曲生成取决于所选生成器的拍号支持，变拍工程暂不支持整曲重编。</small>
            <div className="reference-player-actions">
              <button disabled={!!status || rangeChanged || invalidDownbeat}>{midi ? "应用校准并重算" : "提取参考和弦"}</button>
              {extracting && (
                <button type="button" onClick={() => void window.desktop.cancelReferencePreview(id)}>
                  取消提取
                </button>
              )}
            </div>
          </form>}
        </>
      )}
      {draftStale && <small role="status">{midi ? "校准已更改，请应用校准并重算。" : "草稿已过期。请撤销改动，或应用片段并重新提取。"}</small>}
      {draft && (
        <>
          {midiFacts ? <details className="reference-card" aria-label="MIDI 全曲和声">
            <summary>全曲 {draft.bars} 小节 · {draft.usable_bars} 小节有和弦 · {draft.bpm} BPM · {draft.meter.numerator}/{draft.meter.denominator} · 校准 r{draft.calibration_revision}</summary>
            <small>最低音 · 候选和弦及置信度。可填入和弦或 N（未知），留空恢复推断。</small>
            <ol>{midiFacts.harmony.map(b => <li key={b.bar}
              title={b.pitch_class_beats.map((beats, i) => pitchNames[i] + " " + beats.toFixed(2) + " 拍").join(" · ")}>
              {b.bass === null ? "—" : midiPitchName(b.bass)} · {b.candidate} · {percent(b.confidence)}
              {readOnly && b.override && <span> · 人工覆盖 {b.override}</span>}
              {!readOnly && <input aria-label={`第 ${b.bar} 小节和弦覆盖`} size={6} maxLength={8} disabled={!!status}
                value={edits.chords?.[b.bar] ?? ""} placeholder={b.candidate} onChange={event => {
                  const chords = { ...edits.chords };
                  if (event.target.value) chords[b.bar] = event.target.value;
                  else delete chords[b.bar];
                  edit({ chords });
                }} />}
            </li>)}</ol>
          </details> : draft.usable_bars ? (
            <>
              <small>{draft.calibration_bpm !== undefined && draft.calibration_bpm !== draft.bpm &&
                `校准 ${draft.calibration_bpm} BPM · `}拍网 {draft.bpm} BPM · {draft.meter.numerator}/{draft.meter.denominator} ·
                {" "}{draft.usable_bars}/{draft.bars} 小节有和弦 · 校准 r{draft.calibration_revision} · 置信度 {percent(draft.confidence)}
                {draft.provider ? ` · ${draft.provider}` : ""}</small>
              <small>{draft.fixed_grid
                ? draft.calibration.downbeat_seconds != null
                  ? `从标记的首拍 ${draft.calibration.downbeat_seconds.toFixed(3)} 秒划分固定小节。`
                  : "按校准值从分析范围起点划分固定小节，请核对首拍。"
                : draft.grid
                  ? `拍位置信度 ${percent(draft.grid.confidence)}${draft.grid.pickup > 0 ? ` · 估计弱起 ${Number(draft.grid.pickup.toFixed(2))} 拍` : ""}`
                  : "拍位未可靠识别，请核对小节起点。"}</small>
              <small>和弦按参考小节映射，工程沿用自身速度。</small>
            </>
          ) : (
            <small role="status">{draft.has_transcribed_notes
              ? `已提取旋律${draft.provider ? `（${draft.provider}）` : ""}。`
              : "没有可用和弦。可校准 BPM 和拍号，或换用从首拍开始的片段。"}</small>
          )}
          {!!draft.first_bars.length && <details>
            <summary>前 {draft.first_bars.length} 小节和弦</summary>
            <ol>{draft.first_bars.map(bar => (
              <li key={bar.index} value={bar.index + 1}>
                {bar.start_seconds.toFixed(2)}–{bar.end_seconds.toFixed(2)} 秒 · {bar.chord === "N" ? "未知和弦" : bar.chord} · {percent(bar.confidence)}
              </li>
            ))}</ol>
          </details>}
          {preview && (draft.usable_bars > 0 || draft.has_transcribed_notes) && draft.confidence < 0.5 && (
            <label className="reference-confidence">
              <input type="checkbox" checked={acknowledged} disabled={!!status || draftStale}
                onChange={event => setAcknowledged(event.currentTarget.checked)} />接受低置信度草稿
            </label>
          )}
          {preview && <button disabled={!!status || draftStale || (!draft.usable_bars && !draft.has_transcribed_notes) || draft.confidence < 0.5 && !acknowledged}
            onClick={() => void run("正在保存参考曲…", async () => {
              let bundle: string;
              try {
                bundle = await window.desktop.saveReference(id, preview.preview_id, acknowledged);
              } finally {
                await window.desktop.listReferenceBundles(id).then(result => {
                  if (alive.current) { setBundles(result); setBundleListError(false); }
                }).catch(() => { if (alive.current) setBundleListError(true); });
              }
              const current = await window.desktop.currentReference(id);
              if (alive.current && current) showReference(current);
              onSaved(bundle);
            })}>保存参考曲</button>}

          {!midi && !!stems.length && (
            <section className="reference-card" aria-label="分轨 A/B 同进度试听">
              <div className="reference-card-head">
                <span>分轨 A/B 试听</span>
                <small>点击切换同进度对比（显示 K-weighted 相对响度）</small>
              </div>
              <div className="reference-stem-switcher" role="group" aria-label="切换试听分轨">
                <button type="button" aria-pressed={activeStem === null} onClick={() => switchAudition(null)}>
                  原音
                </button>
                {stems.map(stem => (
                  <button
                    key={stem.name}
                    type="button"
                    aria-pressed={activeStem === stem.name}
                    onClick={() => switchAudition(stem)}
                  >
                    <span>{stemLabels[stem.name] ?? stem.name}</span>
                    <small>{formatLufs(stem)}</small>
                  </button>
                ))}
              </div>
              {currentStem && (
                <audio
                  key={currentStem.url}
                  ref={stemAudioRef}
                  src={currentStem.url}
                  controls
                  preload="auto"
                  aria-label={`${stemLabels[currentStem.name] ?? currentStem.name} 分轨试听`}
                  onLoadedMetadata={event => {
                    const pendingSeek = pendingStemSeek.current;
                    pendingStemSeek.current = null;
                    if (!pendingSeek) return;
                    const el = event.currentTarget;
                    const clamped = Number.isFinite(el.duration)
                      ? Math.min(pendingSeek.time, Math.max(0, el.duration - 0.05))
                      : pendingSeek.time;
                    el.currentTime = Math.max(0, clamped);
                    if (pendingSeek.play) {
                      onPlay();
                      void el.play().catch(() => {});
                    }
                  }}
                  onPlay={() => {
                    audio.current?.pause();
                    onPlay();
                  }}
                />
              )}
            </section>
          )}

          {!readOnly && draft.tracks?.some(track => track.note_count > 0) && (
            <details className="reference-card" aria-label="选择分轨导入工程">
              <summary>
                <span>按轨导入工程（{selectedTracks.length}/{draft.tracks.length}）</span>
                <small>含回执核对与冲突保护</small>
              </summary>
              <div className="reference-card-body">
                <div className="reference-player-actions">
                  <button type="button" disabled={importBusy}
                    onClick={() => setSelectedTracks(draft.tracks!.filter(t => t.note_count > 0).map(t => t.index))}>
                    全选有音符轨
                  </button>
                  <button type="button" disabled={importBusy} onClick={() => setSelectedTracks([])}>
                    清空选择
                  </button>
                </div>
                <div className="reference-track-list">
                  {draft.tracks.map(track => {
                    const checked = selectedTracks.includes(track.index);
                    return (
                      <label className="reference-track-item" key={track.index}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={importBusy || track.note_count === 0}
                          onChange={event => {
                            setRetryImportId(undefined);
                            const next = event.currentTarget.checked
                              ? [...selectedTracks, track.index]
                              : selectedTracks.filter(i => i !== track.index);
                            setSelectedTracks(next);
                          }}
                        />
                        <span>{track.name}</span>
                        <small>{roleLabels[track.role] ?? track.role} · {track.note_count} 音</small>
                      </label>
                    );
                  })}
                </div>
                <label className="reference-tempo-toggle" title={isEmptyProject ? "将参考速度与拍号应用到当前空工程" : "非空工程将沿用现有时间线导入"}>
                  <input
                    type="checkbox"
                    checked={isEmptyProject && applyTempoMap}
                    disabled={!isEmptyProject || importBusy}
                    onChange={event => {
                      setRetryImportId(undefined);
                      setApplyTempoMap(event.currentTarget.checked);
                    }}
                  />
                  <span>{isEmptyProject ? "应用参考速度和拍号（仅空工程）" : "非空工程沿用现有时间线"}</span>
                </label>
                <button type="button" disabled={importBusy || draftStale || !selectedTracks.length} onClick={() => void handleImportTracks()}>
                  {importBusy ? "正在导入并核对回执…" : retryImportId ? "核对并重试导入" : "导入所选分轨到工程"}
                </button>
                {importReceipt && (
                  <small role="status">
                    {importReceipt.status === "succeeded"
                      ? `已导入 ${importReceipt.track_ids.length} 条分轨${importReceipt.idempotent_replay ? "（幂等回执复用）" : ""}${importReceipt.tempo_map_applied ? " · 已套用速度图" : ""} · r${importReceipt.revision}`
                      : importReceipt.status === "partial"
                        ? `部分导入成功（${importReceipt.track_ids.length} 条分轨），请检查工程轨道。`
                        : importReceipt.status === "uncertain"
                          ? "写入回执待核对，可直接点击「核对并重试导入」（稳定 importId 防止重复写入）。"
                          : "分轨导入失败，请核对工程状态后重试。"}
                  </small>
                )}
                {importError && <small role="alert">{importError}</small>}
              </div>
            </details>
          )}

          {draft.fact_profile && draft.fact_profile.event_source !== "midi" && <FactProfileCard profile={draft.fact_profile} />}

          {!readOnly && canGenerateSkill && <section className="reference-card" aria-label="生成项目级参考风格技能">
            <div className="reference-card-head">
              <span>项目参考技能</span>
              <small>本地音频分析{listeningNote ? " + 听感笔记" : ""} · 默认关闭</small>
            </div>
            <div className="reference-player-actions">
              {onUseReference && asset && (
                <button type="button" disabled={!!status || skillBusy || draftStale || importBusy}
                  onClick={() => onUseReference(asset)}>生成并用于本次创作</button>
              )}
              <button type="button" disabled={skillBusy || draftStale} onClick={() => void handleGenerateSkill()}>
                {skillBusy ? "正在生成草稿…" : "生成项目参考技能"}
              </button>
              {createdSkill && createdSkill.mode === "off" && (
                <button type="button" disabled={skillBusy} onClick={() => void enableCreatedSkill()}>
                  {midi ? "启用并固定" : "启用（自动按需）"}
                </button>
              )}
              {createdSkill && onOpenSkillSettings && (
                <button type="button" disabled={skillBusy} onClick={onOpenSkillSettings}>
                  去技能页审阅
                </button>
              )}
            </div>
            {skillMessage && <small role="status">{skillMessage}</small>}
            {skillError && <small role="alert">{skillError}</small>}
            {createdSkill && (
              <details>
                <summary>查看草稿 ${createdSkill.id}（{createdSkill.mode === "off" ? "已关闭" : "已启用"}）</summary>
                <pre className="reference-skill-preview">{createdSkill.body.trim()}</pre>
              </details>
            )}
          </section>}
        </>
      )}

      {reading?.reference_id && !readOnly && (
        <details className="reference-card" aria-label="听感笔记">
          <summary>
            <span>听感笔记</span>
            <small>{audioStatus?.mode === "native-audio" ? "已就绪" : "本地音频分析"}</small>
          </summary>
          <div className="reference-card-body">
            {audioStatus?.mode !== "native-audio" ? (
              <small>
                可在「设置 → 模型连接」完成音频检测后使用听感笔记。你仍可查看本地音频分析。
              </small>
            ) : (
              <>
                {canRender && renderRange && (
                  <label>听审对象<select value={listeningTarget} disabled={listeningBusy}
                    onChange={event => setListeningTarget(event.currentTarget.value as "reference" | "render")}>
                    <option value="reference">参考曲当前片段</option>
                    <option value="render">当前工程试听片段（第 {renderRange[0]}–{renderRange[1]} 小节）</option>
                  </select></label>
                )}
                <label className="reference-tempo-toggle">
                  <input
                    type="checkbox"
                    checked={listeningConsent}
                    disabled={listeningBusy}
                    onChange={event => setListeningConsent(event.currentTarget.checked)}
                  />
                  <span>同意向 {audioStatus.destination} 发送{render ? "工程试听片段" : "参考原音"} {clipRange?.start}–{clipRange?.end} 秒。
                    片段会去除文件附带的信息。服务拒绝片段大小或格式时会换格式重试，最多发送 2 次，合计不超过 2 MiB。</span>
                </label>
                <div className="reference-player-actions">
                  <button type="button" disabled={listeningBusy || !listeningConsent} onClick={() => void handleListeningNote()}>
                    {listeningBusy ? "正在生成听感笔记…" : "生成听感笔记"}
                  </button>
                  {listeningBusy && (
                    <button type="button" onClick={() => void window.desktop.cancelListeningNote(id, listeningTurnId)}>
                      取消
                    </button>
                  )}
                </div>
              </>
            )}
            {listeningError && <small role="alert">{listeningError}</small>}
            {listeningNote && (
              <div className="reference-listening-note">
                <pre>{listeningNote.note}</pre>
                <div className="reference-player-actions">
                  {onUseAuditionNote && (
                    <button type="button" onClick={() => onUseAuditionNote(`【独立听感笔记】\n${listeningNote.note}`)}>
                      带入对话输入框
                    </button>
                  )}
                  {listeningNote.usage?.totalTokens !== undefined && (
                    <small>听感笔记用量 {listeningNote.usage.totalTokens} tokens</small>
                  )}
                </div>
              </div>
            )}
          </div>
        </details>
      )}
      {status && <small role="status">{status}</small>}
      {error && <small role="alert">{error}</small>}
      </div>
    </section>
  );
}
