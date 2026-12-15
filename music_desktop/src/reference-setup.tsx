import { useEffect, useRef, useState, type RefObject } from "react";
import type { ReferenceCalibrationInput, ReferenceDraft, ReferenceRange, ReferenceReading } from "./desktop-types";

const percent = (confidence: number) => `${Math.round(confidence * 100)}%`;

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

export function ReferenceSetup({ id, open, audio, onSaved, onPlay }: {
  id: string;
  open: boolean;
  audio: RefObject<HTMLAudioElement | null>;
  onSaved: (bundle: string) => void;
  onPlay: () => void;
}) {
  const [reading, setReading] = useState<ReferenceReading>();
  const [draft, setDraft] = useState<ReferenceDraft>();
  const [pendingDownbeat, setPendingDownbeat] = useState<number | null>();
  const [acknowledged, setAcknowledged] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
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
  const committedDownbeat = reading?.calibration.downbeat_seconds;
  const downbeat = pendingDownbeat === undefined ? committedDownbeat : pendingDownbeat ?? undefined;
  const pendingMark = pendingDownbeat !== undefined && downbeat !== committedDownbeat;

  async function run(label: string, operation: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setError("");
    setStatus(label);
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
      if (alive.current) setStatus("");
    }
  }

  return (
    <section hidden={!open} className="transport-popover bass-popover reference-setup" aria-label="参考曲校准">
      <button disabled={!!status} onClick={() => void run("正在读取参考曲…", async () => {
        audio.current?.pause();
        const result = await window.desktop.readReference(id);
        if (result && alive.current) {
          setReading(result);
          setDraft(undefined);
          setAcknowledged(false);
          setPendingDownbeat(undefined);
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
            onClear={() => setPendingDownbeat(pendingMark ? undefined : null)} onPlay={onPlay} />}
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
              void run("正在提取参考和弦…", async () => {
                const result = await window.desktop.extractReference(id, reading.reading_key, calibration);
                if (alive.current) {
                  setDraft(result);
                  setReading(current => current && { ...current, calibration: result.calibration });
                  setPendingDownbeat(undefined);
                }
              });
            }}>
            <label>校准 BPM<input name="bpm" type="number" min="40" max="240" step="any"
              disabled={!!status} placeholder={String(reading.calibration.bpm ?? reading.tempo?.bpm ?? "")} /></label>
            <label>校准拍号<select name="meter" disabled={!!status}>
              <option value="">{reading.calibration.meter ? `沿用 ${reading.calibration.meter}` : "沿用当前参考拍号"}</option>
              <option>3/4</option><option>4/4</option><option>6/8</option>
            </select></label>
            <button disabled={!!status}>提取参考和弦</button>
          </form>
        </>
      )}
      {draft && !pendingMark && (
        <>
          {draft.usable_bars ? (
            <>
              <small>{draft.calibration_bpm !== undefined && draft.calibration_bpm !== draft.bpm &&
                `校准 ${draft.calibration_bpm} BPM · `}拍网 {draft.bpm} BPM · {draft.meter.numerator}/{draft.meter.denominator} ·
                {" "}{draft.usable_bars}/{draft.bars} 小节有和弦 · 校准 r{draft.calibration_revision} · 置信度 {percent(draft.confidence)}</small>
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
              ? "已提取旋律。"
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
        </>
      )}
      {status && <small role="status">{status}</small>}
      {error && <small role="alert">{error}</small>}
    </section>
  );
}
