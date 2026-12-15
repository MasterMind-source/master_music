import { useEffect, useRef, useState, type RefObject } from "react";
import type {
  ReferenceCalibrationInput,
  ReferenceDraft,
  ReferenceFactProfile,
  ReferenceImportReceipt,
  ReferenceRange,
  ReferenceReading,
  ReferenceSourceMode,
  ReferenceStem,
  SkillDetail,
  SkillSummary,
} from "./desktop-types";
import type { AudioStatus, ListeningNote } from "./native-audio";

const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

const sourceModeOptions: Array<{ value: ReferenceSourceMode; label: string }> = [
  { value: "full_mix", label: "完整混音（分轨分离 + 扒谱）" },
  { value: "solo_piano", label: "独奏钢琴（优先钢琴转录 + 踏板）" },
  { value: "solo_monophonic", label: "独奏单音 / 人声（保留弯音）" },
];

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

function makeImportId(previewId: string, indexes: number[]): string {
  const suffix = typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `ref-${previewId.slice(0, 12)}-${indexes.join("_")}-${suffix}`;
}

function ReferenceRangeForm({ reading, audio, canSeek, busy, onRange }: {
  reading: ReferenceReading;
  audio: RefObject<HTMLAudioElement | null>;
  canSeek: boolean;
  busy: boolean;
  onRange: (range: ReferenceRange | null) => void;
}) {
  const [start, setStart] = useState(String(reading.range.start));
  const [end, setEnd] = useState(String(Number(reading.range.end.toFixed(3))));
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

function ReferencePlayer({ id, reading, audio, downbeat, pending, busy, onMark, onClear, onRange, onPlay }: {
  id: string;
  reading: ReferenceReading;
  audio: RefObject<HTMLAudioElement | null>;
  downbeat: number | undefined;
  pending: boolean;
  busy: boolean;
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
      {error ? <small role="alert">{error}</small> : (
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
              <input key={downbeat} aria-label="首拍微调秒数" type="number" min={start} max={end} step="0.001"
                disabled={busy} defaultValue={downbeat} onBlur={event => {
                  const value = event.currentTarget.valueAsNumber;
                  if (inRange(value)) {
                    if (value !== downbeat) onMark(value);
                  } else event.currentTarget.value = String(downbeat);
                }} onKeyDown={event => {
                  if (event.key === "Enter") event.currentTarget.blur();
                }} />
            </label>
          )}
          {position !== undefined && !inRange(position) && <small>播放位置在分析范围外，可改选分析片段。</small>}
        </>
      )}
      <details>
        <summary>分析片段</summary>
        <ReferenceRangeForm key={reading.reading_key} reading={reading} audio={audio}
          canSeek={position !== undefined} busy={busy} onRange={onRange} />
      </details>
    </div>
  );
}

function FactProfileCard({ profile }: { profile: ReferenceFactProfile }) {
  const stems = Object.entries(profile.stems);
  const roles = Object.entries(profile.roles);
  if (!stems.length && !roles.length) return null;
  return (
    <details className="reference-card" aria-label="客观事实画像">
      <summary>
        <span>客观事实画像</span>
        <small>
          {profile.event_source === "transcription" ? "本地 AMT" : profile.event_source === "heuristic_transcription" ? "确定性草稿" : "基础信号"}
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
  open,
  audio,
  revision = 0,
  isEmptyProject = false,
  renderRange,
  onSaved,
  onPlay,
  onImported,
  onUseAuditionNote,
  onSkillsChanged,
  onOpenSkillSettings,
}: {
  id: string;
  open: boolean;
  audio: RefObject<HTMLAudioElement | null>;
  revision?: number;
  isEmptyProject?: boolean;
  renderRange?: [number, number];
  onSaved: (bundle: string) => void;
  onPlay: () => void;
  onImported?: () => void;
  onUseAuditionNote?: (text: string) => void;
  onSkillsChanged?: (skills: SkillSummary[]) => void;
  onOpenSkillSettings?: () => void;
}) {
  const [reading, setReading] = useState<ReferenceReading>();
  const [draft, setDraft] = useState<ReferenceDraft>();
  const [sourceMode, setSourceMode] = useState<ReferenceSourceMode>("full_mix");
  const [pendingDownbeat, setPendingDownbeat] = useState<number | null>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [status, setStatus] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState("");

  // Stem A/B audition state
  const [stems, setStems] = useState<ReferenceStem[]>([]);
  const [activeStem, setActiveStem] = useState<string | null>(null);
  const stemAudioRef = useRef<HTMLAudioElement>(null);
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
  const [listeningBusy, setListeningBusy] = useState(false);
  const [listeningTurnId, setListeningTurnId] = useState<string>();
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
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!open || reading) return;
    let live = true;
    void window.desktop.currentReference(id).then(result => {
      if (result && live) setReading(current => current ?? result);
    }).catch(() => {
      if (live && !pending.current) setError("参考曲资料暂时无法读取，可重新选择音频。");
    });
    return () => { live = false; };
  }, [id, open, reading]);

  // Check native audio capability when panel opens
  useEffect(() => {
    if (!open) return;
    let live = true;
    void window.desktop.audioCapabilityStatus(id).then(result => {
      if (!live) return;
      if ("ok" in result) {
        setAudioStatus({ endpointKey: "", enabled: false, verified: false, mode: "fact-only" });
      } else {
        setAudioStatus(result);
      }
    }).catch(() => {
      if (live) setAudioStatus({ endpointKey: "", enabled: false, verified: false, mode: "fact-only" });
    });
    return () => { live = false; };
  }, [id, open]);

  // Load separated stems & default selected tracks whenever a new draft arrives
  useEffect(() => {
    setActiveStem(null);
    setImportReceipt(undefined);
    setImportError("");
    setRetryImportId(undefined);
    setCreatedSkill(undefined);
    setSkillMessage("");
    setSkillError("");
    if (!draft) {
      setStems([]);
      setSelectedTracks([]);
      return;
    }
    const defaults = (draft.tracks ?? []).filter(t => t.note_count > 0).map(t => t.index);
    setSelectedTracks(defaults);
    setApplyTempoMap(false);

    let live = true;
    let issued: ReferenceStem[] = [];
    void window.desktop.getReferenceStems(id, { previewId: draft.preview_id }).then(result => {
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
      stemAudioRef.current?.pause();
      for (const stem of issued) void window.desktop.releaseReferenceAudio(id, stem.url).catch(() => {});
    };
  }, [id, draft?.preview_id]);

  // Pause stem player when popover closes
  useEffect(() => {
    if (!open) stemAudioRef.current?.pause();
  }, [open]);

  const committedDownbeat = reading?.calibration.downbeat_seconds;
  const downbeat = pendingDownbeat === undefined ? committedDownbeat : pendingDownbeat ?? undefined;
  const pendingMark = pendingDownbeat !== undefined && downbeat !== committedDownbeat;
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
    pending.current = true;
    setError("");
    setStatus(label);
    setExtracting(isExtract);
    try {
      await operation();
    } catch (cause) {
      if (alive.current) {
        const message = String(cause);
        if (/reference_(preview_required|calibration_changed)|参考预览已变更/.test(message)) {
          setDraft(undefined);
          setError("参考曲预览已过期，请重新提取。");
        } else if (message.includes("reference_bundle_exists")) {
          setError("这个版本已保存，可在「重编贝斯」中选用。");
        } else {
          setError(message.replace(/^Error: /, ""));
        }
      }
    } finally {
      pending.current = false;
      if (alive.current) {
        setStatus("");
        setExtracting(false);
      }
    }
  }

  async function handleImportTracks() {
    if (!draft || !selectedTracks.length || importBusy) return;
    setImportBusy(true);
    setImportError("");
    const importId = retryImportId ?? makeImportId(draft.preview_id, selectedTracks);
    try {
      const receipt = await window.desktop.importReferenceTracks(id, {
        previewId: draft.preview_id,
        revision,
        importId,
        trackIndexes: selectedTracks,
        applyTempoMap: isEmptyProject && applyTempoMap,
      });
      if (!alive.current) return;
      setImportReceipt(receipt);
      if (receipt.status === "uncertain") {
        setRetryImportId(importId);
      } else {
        setRetryImportId(undefined);
        if (receipt.track_ids.length > 0) onImported?.();
      }
    } catch (cause) {
      if (alive.current) setImportError(String(cause).replace(/^Error: /, ""));
    } finally {
      if (alive.current) setImportBusy(false);
    }
  }

  async function handleListeningNote() {
    if (!reading || !audioStatus || audioStatus.mode !== "native-audio" || !listeningConsent || listeningBusy) return;
    setListeningBusy(true);
    setListeningError("");
    const turnId = `listen-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    setListeningTurnId(turnId);
    try {
      const clipEnd = Math.min(reading.range.end, reading.range.start + 120);
      const source = listeningTarget === "render" && revision > 0 && !isEmptyProject && renderRange
        ? { kind: "render" as const, revision, startBar: Math.max(0, renderRange[0] - 1), endBar: Math.max(1, renderRange[1]) }
        : { kind: "reference" as const, referenceId: reading.reference_id, readingKey: reading.reading_key };
      const result = await window.desktop.analyzeListeningNote(id, {
        turnId,
        source,
        clipRange: { start: reading.range.start, end: Math.max(reading.range.start + 0.5, clipEnd) },
        targetEndpoint: audioStatus.endpointKey,
        consent: true,
      });
      if (!alive.current) return;
      if ("ok" in result && !result.ok) {
        setListeningError(result.message);
      } else {
        setListeningNote(result);
        setListeningConsent(false);
      }
    } catch {
      if (alive.current) setListeningError("独立听感分析失败，已保持纯事实模式。");
    } finally {
      if (alive.current) {
        setListeningBusy(false);
        setListeningTurnId(undefined);
      }
    }
  }

  async function handleGenerateSkill() {
    if (!draft || skillBusy) return;
    setSkillBusy(true);
    setSkillError("");
    setSkillMessage("");
    try {
      const generated = await window.desktop.generateReferenceSkillDraft(
        id,
        { previewId: draft.preview_id },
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
      setSkillMessage("已创建项目级参考 Skill（默认关闭，请审阅后启用）。");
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
      const next = await window.desktop.skills.setMode(id, createdSkill.id, "auto", {
        source: createdSkill.source,
        bodySha256: createdSkill.bodySha256,
      });
      if (!alive.current) return;
      const updated = next.find(item => item.id === createdSkill.id);
      setCreatedSkill(prev => prev ? { ...prev, mode: updated?.mode ?? "auto" } : prev);
      setSkillMessage("已启用该项目级参考 Skill（自动按需加载）。");
      onSkillsChanged?.(next);
    } catch (cause) {
      if (alive.current) setSkillError(String(cause).replace(/^Error: /, ""));
    } finally {
      if (alive.current) setSkillBusy(false);
    }
  }

  return (
    <section hidden={!open} className="transport-popover bass-popover reference-setup" aria-label="参考曲校准">
      <button disabled={!!status} onClick={() => void run("正在读取参考曲…", async () => {
        audio.current?.pause();
        stemAudioRef.current?.pause();
        const result = await window.desktop.readReference(id);
        if (result && alive.current) {
          setReading(result);
          setDraft(undefined);
          setAcknowledged(false);
          setPendingDownbeat(undefined);
          setListeningNote(undefined);
          setListeningError("");
        }
      })}>{reading ? "更换参考音频" : "选择音频并分析"}</button>
      {reading && (
        <>
          <small>
            <strong>{reading.name}</strong> · {reading.range.start.toFixed(1)}–{reading.range.end.toFixed(1)} 秒
            {reading.segment ? " · 分段分析" : reading.truncated ? " · 已截取用于分析" : ""}
          </small>
          {open && <ReferencePlayer key={"player-" + reading.reference_id} id={id} reading={reading}
            audio={audio} downbeat={downbeat ?? undefined} pending={pendingMark} busy={!!status}
            onMark={setPendingDownbeat}
            onRange={range => {
              audio.current?.pause();
              stemAudioRef.current?.pause();
              void run("正在读取分析范围…", async () => {
                const result = await window.desktop.readReferenceRange(id, reading.reference_id, range);
                if (!alive.current) return;
                setReading(result);
                if (result.reading_key !== reading.reading_key) {
                  setPendingDownbeat(undefined);
                  setDraft(undefined);
                  setAcknowledged(false);
                }
              });
            }}
            onClear={() => setPendingDownbeat(pendingMark ? undefined : null)} onPlay={() => {
              stemAudioRef.current?.pause();
              setActiveStem(null);
              onPlay();
            }} />}
          <dl>
            <dt>估计速度</dt><dd>{reading.tempo ? `${reading.tempo.bpm} BPM · ${percent(reading.tempo.confidence)}` : "未识别"}</dd>
            <dt>估计拍号</dt><dd>{reading.meter ? `${reading.meter.numerator}/${reading.meter.denominator} · ${percent(reading.meter.confidence)}` : "未识别"}</dd>
            <dt>估计调性</dt><dd>{reading.key ? `${reading.key.key_string} · ${percent(reading.key.confidence)}` : "未识别"}</dd>
          </dl>
          {reading.saved && <small>重新校准后，使用旧校准版本的候选需要重新生成。</small>}
          <form key={reading.reading_key} onChange={() => { setDraft(undefined); setAcknowledged(false); }}
            onSubmit={event => {
              event.preventDefault();
              const data = new FormData(event.currentTarget);
              const bpmText = data.get("bpm");
              const meterText = data.get("meter");
              const estimate = reading.meter && `${reading.meter.numerator}/${reading.meter.denominator}`;
              const bpm = bpmText ? Number(bpmText)
                : downbeat != null ? reading.calibration.bpm ?? reading.tempo?.bpm : undefined;
              const signature = meterText || (downbeat != null && (reading.calibration.meter ?? estimate));
              const meter = signature === "3/4" || signature === "4/4" || signature === "6/8" ? signature : undefined;
              if (downbeat != null && (bpm === undefined || meter === undefined)) {
                setError("标记首拍后，请明确校准 BPM 和拍号。");
                return;
              }
              const calibration: ReferenceCalibrationInput = { bpm, meter, downbeat_seconds: pendingMark ? pendingDownbeat : undefined };
              setDraft(undefined);
              setAcknowledged(false);
              audio.current?.pause();
              stemAudioRef.current?.pause();
              void run("正在提取参考和弦与分轨扒谱…", async () => {
                const result = await window.desktop.extractReference(id, reading.reading_key, calibration, sourceMode);
                if (alive.current) {
                  setDraft(result);
                  setReading(current => current && { ...current, calibration: result.calibration });
                  setPendingDownbeat(undefined);
                }
              }, true);
            }}>
            <label>提取模式<select name="source_mode" value={sourceMode} disabled={!!status}
              onChange={event => setSourceMode(event.currentTarget.value as ReferenceSourceMode)}>
              {sourceModeOptions.map(opt => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select></label>
            <label>校准 BPM<input name="bpm" type="number" min="40" max="240" step="any"
              disabled={!!status} placeholder={String(reading.calibration.bpm ?? reading.tempo?.bpm ?? "")} /></label>
            <label>校准拍号<select name="meter" disabled={!!status}>
              <option value="">{reading.calibration.meter ? `沿用 ${reading.calibration.meter}` : "沿用当前参考拍号"}</option>
              <option>3/4</option><option>4/4</option><option>6/8</option>
            </select></label>
            <div className="reference-player-actions">
              <button disabled={!!status}>提取参考和弦</button>
              {extracting && (
                <button type="button" onClick={() => void window.desktop.cancelReferencePreview(id)}>
                  取消提取
                </button>
              )}
            </div>
          </form>
        </>
      )}
      {draft && !pendingMark && (
        <>
          {draft.usable_bars ? (
            <>
              <small>{draft.calibration_bpm !== undefined && draft.calibration_bpm !== draft.bpm &&
                `校准 ${draft.calibration_bpm} BPM · `}拍网 {draft.bpm} BPM · {draft.meter.numerator}/{draft.meter.denominator} ·
                {" "}{draft.usable_bars}/{draft.bars} 小节有和弦 · 校准 r{draft.calibration_revision} · 置信度 {percent(draft.confidence)}
                {draft.provider ? ` · ${draft.provider}` : ""}</small>
              <small>{draft.fixed_grid
                ? draft.calibration.downbeat_seconds != null
                  ? `从标记的首拍 ${draft.calibration.downbeat_seconds.toFixed(3)} 秒划分固定小节。`
                  : "按校准值从音频开头划分固定小节，请核对首拍。"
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
          {(draft.usable_bars > 0 || draft.has_transcribed_notes) && draft.confidence < 0.5 && (
            <label className="reference-confidence">
              <input type="checkbox" checked={acknowledged} disabled={!!status}
                onChange={event => setAcknowledged(event.currentTarget.checked)} />接受低置信度草稿
            </label>
          )}
          <button disabled={!!status || (!draft.usable_bars && !draft.has_transcribed_notes) || draft.confidence < 0.5 && !acknowledged}
            onClick={() => void run("正在保存参考曲…", async () => {
              const bundle = await window.desktop.saveReference(id, draft.preview_id, acknowledged);
              if (alive.current) {
                setReading(current => current && { ...current, saved: true });
                setDraft(undefined);
                setAcknowledged(false);
                onSaved(bundle);
              }
            })}>保存参考曲</button>

          {!!stems.length && (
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

          {!!draft.tracks?.length && (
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
                <label className="reference-tempo-toggle" title={isEmptyProject ? "将压缩后的参考速度图（≤128 点）应用到当前空工程" : "非空工程将沿用现有时间线导入"}>
                  <input
                    type="checkbox"
                    checked={isEmptyProject && applyTempoMap}
                    disabled={!isEmptyProject || importBusy}
                    onChange={event => {
                      setRetryImportId(undefined);
                      setApplyTempoMap(event.currentTarget.checked);
                    }}
                  />
                  <span>{isEmptyProject ? "应用参考变速速度图（仅空工程）" : "非空工程沿用现有时间线"}</span>
                </label>
                <button type="button" disabled={importBusy || !selectedTracks.length} onClick={() => void handleImportTracks()}>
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

          {draft.fact_profile && <FactProfileCard profile={draft.fact_profile} />}

          <section className="reference-card" aria-label="生成项目级参考风格技能">
            <div className="reference-card-head">
              <span>项目级参考 Skill</span>
              <small>离线事实画像{listeningNote ? " + 独立听感笔记" : ""} · 默认关闭</small>
            </div>
            <div className="reference-player-actions">
              <button type="button" disabled={skillBusy} onClick={() => void handleGenerateSkill()}>
                {skillBusy ? "正在生成草稿…" : "生成项目级参考 Skill"}
              </button>
              {createdSkill && createdSkill.mode === "off" && (
                <button type="button" disabled={skillBusy} onClick={() => void enableCreatedSkill()}>
                  启用（自动按需）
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
          </section>
        </>
      )}

      {reading && (
        <details className="reference-card" aria-label="独立无工具听感笔记">
          <summary>
            <span>独立原音听感笔记</span>
            <small>{audioStatus?.mode === "native-audio" ? "已验证可用" : "纯事实模式"}</small>
          </summary>
          <div className="reference-card-body">
            {audioStatus?.mode !== "native-audio" ? (
              <small>
                当前端点未开启或未通过真实音频听辨验证，自动保持纯事实模式（可在「设置 → 模型连接」测试音频听辨）。
              </small>
            ) : (
              <>
                {revision > 0 && !isEmptyProject && renderRange && (
                  <label>听审对象<select value={listeningTarget} disabled={listeningBusy}
                    onChange={event => setListeningTarget(event.currentTarget.value as "reference" | "render")}>
                    <option value="reference">参考曲当前片段</option>
                    <option value="render">当前工程试听区渲染（第 {renderRange[0]}–{renderRange[1]} 小节）</option>
                  </select></label>
                )}
                <label className="reference-tempo-toggle">
                  <input
                    type="checkbox"
                    checked={listeningConsent}
                    disabled={listeningBusy}
                    onChange={event => setListeningConsent(event.currentTarget.checked)}
                  />
                  <span>同意本次发送 ≤120s / ≤2 MiB 去元数据 MP3（独立请求、不留 Base64 历史）</span>
                </label>
                <div className="reference-player-actions">
                  <button type="button" disabled={listeningBusy || !listeningConsent} onClick={() => void handleListeningNote()}>
                    {listeningBusy ? "正在生成听感笔记…" : "生成独立听感笔记"}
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
                    <small>独立用量 {listeningNote.usage.totalTokens} tokens</small>
                  )}
                </div>
              </div>
            )}
          </div>
        </details>
      )}
      {status && <small role="status">{status}</small>}
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
