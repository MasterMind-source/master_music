import { useTheme, canvasColors, trackShades } from "./theme";
import { safeCopy, verifiedCopy, type SafeCopy } from "./safe-export";
import { ExportModal, type ExportModalSlots } from "./export-modal";
import { Mixer } from "./mixer";
import { MixPreview, matchGain, type MixSide, type useMixOptimization } from "./mix-optimization";
import { useMemo, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { barAt, barBeat, beatSeconds, secondsBeat, visibleBarlines } from "./transport";
import { createPlayhead, playbackBeat, splitPosition, type Playhead } from "./arranger-playhead";
import { vocalDeliverables } from "./desktop-types";
import type { ScoreGrid } from "./desktop-types";
import type {
  AuditionLoudnessReading,
  BassComparison,
  MasterReading,
  ExportFormat,
  AudioPreset,
  Summary,
  Track,
  Clip,
  Region,
  AudioCropStep,
  AudioEnvelopeEdit,
  AudioWaveformWindowRequest,
  AudioWaveformWindowResult,
  SampleProgress,
  MidiImportDraft,
  MidiImportResult,
  ReferenceHarmonyChoice,
  ReferenceHarmonySource,
  ReferenceRange,
  VocalBundleExportRequest,
  VocalBundleExportResult,
  VocalDeliverable,
} from "./desktop-types";
import { AuditionNotes, auditionPoint, type AuditionNote } from "./audition-notes";
import { gridLabels, PianoRoll, type NoteValues } from "./piano-roll";
import { MidiImportPanel, midiImportError } from "./midi-import-panel";
import type { ReferenceSetup } from "./reference-setup";
import { Icon } from "./ui-icon";
import type { EditorSelection, MusicInvariantsView, TimelineLocation } from "./sync-types";
import { describeError, recordingErrorCode } from "./error-codes";
import { calibrateLoopbackLatency, createVocalCaptureController, listVocalCaptureDevices, type LoopbackCalibrationResult, type VocalCapturePhase } from "./vocal-capture";
import { MAX_PENDING_TAKES, VocalTakeSession } from "./vocal-take-session";
import { VocalEditor } from "./vocal-editor";
import { vocalEditFingerprint, type VocalEditorCallbacks } from "./vocal-editor-model";
import type { BackingPreview, ImportedSample } from "./desktop-types";
type WaveformRegion = Region & { source_sample_rate?: number; source_frames?: number; content_sha256?: string };
type Lane = { track: Track; clips: Clip[]; regions: WaveformRegion[] };
export type VocalEditTarget = { trackId: string; regionId: string };
type WaveformWindow = Pick<AudioWaveformWindowRequest, "start_sample" | "end_sample" | "buckets">;
type ExportRequest = {
  format: ExportFormat;
  range: [number, number];
  trackIds?: string[];
  packageAudio?: AudioPreset;
  grid?: ScoreGrid;
  safe?: SafeCopy;
};
type ArrangementPick = { explicit?: true; track: string; clip?: string; region?: string };
type Step = Record<string, unknown>;
type Snap = "bar" | "beat" | "quarter" | "off";
type DragPreview = {
  start: number;
  length: number;
  lane: number;
  kind: "move" | "resize" | "create" | "sample";
  invalid?: boolean;
  copy?: boolean;
};
type AudioClipHandle = "trim-left" | "trim-right" | "slip" | "gain" | "fade-in" | "fade-out";
type AudioClipEdit = AudioCropStep | AudioEnvelopeEdit;
type AudioCrossfade = {
  left: WaveformRegion;
  right: WaveformRegion;
  length: number;
  enabled: boolean;
  applied: boolean;
};
type AudioGesture = {
  track: string;
  revision: number;
  region: WaveformRegion;
  beat: number;
  x: number;
  y: number;
} & ({ kind: AudioClipHandle } | { kind: "crossfade"; pair: AudioCrossfade });
const gainMin = -60;
const gainMax = 24;
const audioHandleLabels = {
  "trim-left": "左侧裁剪",
  "trim-right": "右侧裁剪",
  gain: "片段增益",
  "fade-in": "淡入",
  "fade-out": "淡出",
} as const;
const minimumClipLength = 1 / 960;
const MAX_ZOOM = 80;
const BASE_MIN_ZOOM = 0.25;
const ABS_MIN_ZOOM = 0.05;
const ZOOM_STEP_RATIO = 1.25;
const rollRatioKey = "music-piano-roll-ratio";
const defaultRollRatio = 0.56;
const minRollHeight = 240;
const minTimelineHeight = 140;

export function audioClipCapabilities(summary?: Pick<Summary, "schema_version" | "audio_envelope_v1">) {
  const trimAndSlip = summary?.audio_envelope_v1 === true;
  return { trimAndSlip, envelope: trimAndSlip && summary.schema_version === "2.0" };
}

export function audioCropForDrag(region: WaveformRegion, kind: "trim-left" | "trim-right" | "slip",
  sampleDelta: number, projectRate: number): AudioCropStep | undefined {
  const { position_samples: start, offset_samples: offset, length_samples: length } = region;
  const sourceLength = region.max_length_samples !== undefined
    ? offset + region.max_length_samples
    : region.source_frames && region.source_sample_rate
      ? Math.round(region.source_frames * projectRate / region.source_sample_rate)
      : offset + length;
  const step = { op: "audio_crop", region_id: region.region_id } as const;
  const delta = Math.round(sampleDelta);
  if (kind === "slip") {
    // The waveform follows the pointer inside the stationary clip.
    const next = Math.max(0, Math.min(sourceLength - length, offset - delta));
    return next === offset ? undefined : { ...step, source_offset_samples: next };
  }
  if (kind === "trim-left") {
    const shift = Math.max(-Math.min(start, offset), Math.min(length - 1, delta));
    return shift === 0 ? undefined : {
      ...step, start_sample: start + shift, length_samples: length - shift, source_offset_samples: offset + shift,
    };
  }
  const next = Math.max(1, Math.min(sourceLength - offset, length + delta));
  return next === length ? undefined : {
    ...step, start_sample: start, length_samples: next, source_offset_samples: offset,
  };
}

export function audioGainForDrag(gain: number, upPixels: number) {
  return Math.max(gainMin, Math.min(gainMax, Math.round((gain + upPixels / 2) * 10) / 10));
}

export function audioFadeForDrag(region: Region, kind: "fade-in" | "fade-out", sampleDelta: number) {
  const fadeIn = region.fade_in_samples ?? 0, fadeOut = region.fade_out_samples ?? 0;
  const duration = kind === "fade-in" ? fadeIn : fadeOut;
  const limit = region.length_samples - (kind === "fade-in" ? fadeOut : fadeIn);
  return Math.max(0, Math.min(limit, duration + Math.round(sampleDelta)));
}

const audioEnd = (region: Region) => region.position_samples + region.length_samples;

export function findAudioCrossfades(regions: WaveformRegion[]): AudioCrossfade[] {
  const ordered = regions.slice().sort((a, b) => a.position_samples - b.position_samples || audioEnd(a) - audioEnd(b));
  const pairs: AudioCrossfade[] = [];
  ordered.forEach((left, i) => {
    const end = audioEnd(left);
    for (let j = i + 1; j < ordered.length; j++) {
      const right = ordered[j];
      const length = end - right.position_samples;
      if (length <= 0) break;
      if (end > audioEnd(right)) continue;
      pairs.push({
        left, right, length,
        enabled: length <= left.length_samples - (left.fade_in_samples ?? 0) &&
          length <= right.length_samples - (right.fade_out_samples ?? 0),
        applied: left.fade_out_samples === length && right.fade_in_samples === length,
      });
    }
  });
  return pairs;
}

function formatClipGain(gain: number) {
  return `${gain > 0 ? "+" : ""}${gain.toFixed(1)} dB`;
}

export function importArrangementSample(
  summary: Summary | undefined, id: string, track: string | null, beat: number, rev: number, files?: File[],
) {
  const options = summary?.audio_stream_v1 === true && summary.schema_version === "2.0"
    ? { longMedia: true } : undefined;
  return files
    ? window.desktop.dropAudioSample(id, files, track, beat, rev, options)
    : window.desktop.importSample(id, track, beat, rev, options);
}

export function visibleWaveformWindow(
  region: WaveformRegion, timeline: Summary["timeline"], origin: number, endBeat: number, pixelsPerBeat: number,
): WaveformWindow | undefined {
  const rate = region.source_sample_rate;
  const frames = region.source_frames;
  const first = Math.max(origin, region.start_beat);
  const last = Math.min(endBeat, region.end_beat);
  if (!rate || !frames || first >= last) return;
  const ratio = rate / timeline.sample_rate;
  const clipStart = Math.floor(region.offset_samples * ratio);
  const clipEnd = Math.min(frames, Math.ceil((region.offset_samples + region.length_samples) * ratio));
  const nativeSample = (beat: number) => (beatSeconds(timeline, beat) * timeline.sample_rate -
    region.position_samples + region.offset_samples) * ratio;
  const from = nativeSample(first), to = nativeSample(last);
  // Quantize outward in source frames to reuse windows during small pans.
  const quantum = 2 ** Math.floor(Math.log2(Math.max(1, (to - from) / 32)));
  const start_sample = Math.max(clipStart, Math.floor(from / quantum) * quantum);
  const end_sample = Math.min(clipEnd, Math.ceil(to / quantum) * quantum);
  if (start_sample >= end_sample) return;
  const pixels = Math.max(1, (last - first) * pixelsPerBeat);
  const buckets = Math.min(4096, end_sample - start_sample, 2 ** Math.ceil(Math.log2(pixels)));
  return { start_sample, end_sample, buckets };
}

export function waveformCacheKey(scope: string, revision: number, source: string, request: AudioWaveformWindowRequest,
  vocalEdit?: Region["vocal_edit"]) {
  const { track_id, region_id, txn_id, candidate_revision, start_sample, end_sample, buckets } = request;
  return JSON.stringify([scope, revision, source, vocalEditFingerprint(vocalEdit), track_id, region_id,
    txn_id, candidate_revision, start_sample, end_sample, buckets]);
}

export function createWaveformCache(limit = 48) {
  const entries = new Map<string, AudioWaveformWindowResult>();
  return {
    get(key: string) {
      const value = entries.get(key);
      if (value) {
        entries.delete(key);
        entries.set(key, value);
      }
      return value;
    },
    set(key: string, value: AudioWaveformWindowResult) {
      entries.delete(key);
      entries.set(key, value);
      if (entries.size > limit) entries.delete(entries.keys().next().value!);
    },
  };
}

export async function loadWaveformWindow(
  cache: ReturnType<typeof createWaveformCache>, key: string, request: AudioWaveformWindowRequest,
  digest: string | undefined, query: (request: AudioWaveformWindowRequest) => Promise<AudioWaveformWindowResult>,
  signal: AbortSignal,
) {
  if (signal.aborted || cache.get(key)) return false;
  try {
    const result = await query(request);
    if (signal.aborted || (digest && result.content_sha256 !== digest) ||
        result.start_sample !== request.start_sample || result.end_sample !== request.end_sample ||
        result.candidate_revision !== request.candidate_revision || result.peaks.length > request.buckets ||
        !Number.isSafeInteger(result.bucket_span) || result.bucket_span <= 0 ||
        result.peaks.length !== Math.ceil((result.end_sample - result.start_sample) / result.bucket_span)) return false;
    cache.set(key, result);
    return true;
  } catch {
    return false;
  }
}

export function drawRegionWaveform(
  g: Pick<CanvasRenderingContext2D, "fillRect">, region: WaveformRegion, timeline: Summary["timeline"] | undefined,
  layered: AudioWaveformWindowResult | undefined,
  { x, width, center, height, zoom }: { x: number; width: number; center: number; height: number; zoom: number },
  legacySource?: WaveformRegion,
) {
  const sourceX = (seconds: number, t: Summary["timeline"]) => {
    const time = (region.position_samples - region.offset_samples) / t.sample_rate + seconds;
    return x + Math.max(0, Math.min(width, (secondsBeat(t, time) - region.start_beat) * zoom));
  };
  if (layered && timeline) {
    const sampleX = (frame: number) => sourceX(frame / layered.sample_rate, timeline);
    layered.peaks.forEach(({ min, max }, i) => {
      const frame = layered.start_sample + i * layered.bucket_span;
      const left = sampleX(frame);
      const right = sampleX(Math.min(layered.end_sample, frame + layered.bucket_span));
      const top = center - Math.max(-1, Math.min(1, max)) * height / 2;
      const bottom = center - Math.max(-1, Math.min(1, min)) * height / 2;
      if (right > left) g.fillRect(left, top, right - left, Math.max(1, bottom - top));
    });
    return;
  }
  const peaks = (legacySource ?? region).peaks ?? [];
  peaks.forEach((peak, i) => {
    const barHeight = Math.max(2, Math.min(1, peak) * height);
    if (legacySource && timeline) {
      const first = legacySource.offset_samples;
      const stride = Math.ceil(legacySource.length_samples / 256);
      const a = sourceX((first + i * stride) / timeline.sample_rate, timeline);
      const b = sourceX((first + Math.min(legacySource.length_samples, (i + 1) * stride)) / timeline.sample_rate, timeline);
      if (b > a) g.fillRect(a, center - barHeight / 2, b - a, barHeight);
      return;
    }
    g.fillRect(x + width * i / peaks.length, center - barHeight / 2, Math.max(1, width / peaks.length), barHeight);
  });
}

function previewAudioRegion(region: WaveformRegion, edit: AudioClipEdit, timeline: Summary["timeline"]): WaveformRegion {
  if ("op" in edit) {
    if (edit.region_id !== region.region_id) return region;
    const position = edit.start_sample ?? region.position_samples;
    const length = edit.length_samples ?? region.length_samples;
    const fadeIn = region.fade_in_samples ?? 0, fadeOut = region.fade_out_samples ?? 0;
    const totalFade = fadeIn + fadeOut;
    const nextFadeIn = totalFade > length ? Math.floor(fadeIn * length / totalFade) : fadeIn;
    return {
      ...region,
      position_samples: position, length_samples: length, offset_samples: edit.source_offset_samples ?? region.offset_samples,
      start_beat: secondsBeat(timeline, position / timeline.sample_rate),
      end_beat: secondsBeat(timeline, (position + length) / timeline.sample_rate),
      fade_in_samples: nextFadeIn, fade_out_samples: totalFade > length ? length - nextFadeIn : fadeOut,
    };
  }
  if (edit.crossfade) {
    const { left_region_id, right_region_id, length_samples } = edit.crossfade;
    if (region.region_id === left_region_id) return { ...region, fade_out_samples: length_samples };
    if (region.region_id === right_region_id) return { ...region, fade_in_samples: length_samples };
    return region;
  }
  return edit.region_id === region.region_id ? { ...region, ...edit } : region;
}

function clampZoom(value: number, minZoom: number): number {
  if (!Number.isFinite(value)) return 18;
  return Math.min(MAX_ZOOM, Math.max(minZoom, value));
}

function zoomToSlider(zoom: number, minZoom: number): number {
  const safeMin = Math.max(ABS_MIN_ZOOM, Math.min(minZoom, MAX_ZOOM - 0.01));
  const clamped = clampZoom(zoom, safeMin);
  const ratio = Math.log(clamped / safeMin) / Math.log(MAX_ZOOM / safeMin);
  return Math.round(Math.max(0, Math.min(100, ratio * 100)));
}

function sliderToZoom(position: number, minZoom: number): number {
  const safeMin = Math.max(ABS_MIN_ZOOM, Math.min(minZoom, MAX_ZOOM - 0.01));
  const fraction = Math.max(0, Math.min(1, position / 100));
  return clampZoom(safeMin * Math.pow(MAX_ZOOM / safeMin, fraction), safeMin);
}

function barLabelStride(barPixels: number): number {
  if (barPixels >= 28) return 1;
  const raw = Math.ceil(36 / Math.max(0.1, barPixels));
  for (const step of [2, 4, 8, 16, 32, 64, 128]) {
    if (raw <= step) return step;
  }
  return Math.ceil(raw / 64) * 64;
}

function barSpan(start: number, end: number) {
  return `${Number((start + 1).toFixed(2))}–${Number(end.toFixed(2))} 小节`;
}

function sourceTimeSpan({ start, end }: ReferenceRange) {
  return `${start.toFixed(2)}–${end.toFixed(2)} 秒`;
}

function auditionLevel(reading: AuditionLoudnessReading) {
  const peak = reading.true_peak_dbtp === null ? "" : ` · 真峰值 ${reading.true_peak_dbtp.toFixed(1)} dBTP`;
  switch (reading.status) {
    case "ok": return `${reading.integrated_lufs.toFixed(1)} LUFS${peak}`;
    case "silence": return "静音";
    case "too_short": return "试听少于 0.4 秒" + peak;
    case "below_gate": return "响度低于测量门限" + peak;
    case "unavailable": return reading.reason === "decoder_unavailable" ? "FFmpeg 不可用" : "测量未完成";
  }
}

function SplitPlayheadButton({ playhead, canSplit, busy, onClick }: {
  playhead: Playhead;
  canSplit: () => boolean;
  busy: boolean;
  onClick: () => void;
}) {
  const enabled = useSyncExternalStore(playhead.subscribe, canSplit);
  return <button disabled={busy || !enabled} onClick={onClick}>在播放头分割</button>;
}

function PlayheadReadout({ playhead, timeline }: { playhead: Playhead; timeline?: Summary["timeline"] }) {
  const { beat } = useSyncExternalStore(playhead.subscribeDisplay, playhead.readDisplay);
  const bar = timeline ? barAt(timeline, beat) : 0;
  const denominator = timeline?.meter_map?.filter(m => m.beat <= beat).at(-1)?.denominator
    ?? timeline?.denominator;
  const within = timeline && denominator !== undefined
    ? Math.floor((beat - barBeat(timeline, bar)) * denominator / 4) + 1
    : 1;
  return <code>{bar + 1}.{within}</code>;
}

function PlaybackProgress({ playhead, seek }: { playhead: Playhead; seek: (time: number) => void }) {
  const { time, duration } = useSyncExternalStore(playhead.subscribeDisplay, playhead.readDisplay);
  return <>
    <input
      type="range"
      aria-label="播放进度"
      min={0}
      max={duration || 1}
      step={0.01}
      value={time}
      disabled={!duration}
      onChange={(e) => seek(+e.target.value)}
    />
    <small>{time.toFixed(1)} / {duration.toFixed(1)}s</small>
  </>;
}

export function WorkbenchAudio({
  player, src, seekTo, stayPaused, suspended, onPlaybackError, ...props
}: Omit<ComponentProps<"audio">, "ref" | "autoPlay"> & {
  player: RefObject<HTMLAudioElement | null>;
  seekTo?: number;
  stayPaused?: boolean;
  suspended?: boolean;
  onPlaybackError: (error: unknown) => void;
}) {
  const pausedByPanel = useRef(suspended);
  useLayoutEffect(() => {
    pausedByPanel.current = suspended;
    if (suspended) player.current?.pause();
  }, [player, suspended]);
  useLayoutEffect(() => {
    const el = player.current;
    return () => el?.pause();
  }, [player, src]);

  useEffect(() => {
    const el = player.current;
    if (!el || pausedByPanel.current) return;
    let live = true;
    function start() {
      if (!el || pausedByPanel.current) return;
      if (seekTo) el.currentTime = Math.min(seekTo, Number.isFinite(el.duration) ? el.duration : seekTo);
      if (!stayPaused) void el.play().catch((error) => {
        if (live && error.name !== "AbortError") onPlaybackError(error);
      });
    }
    if (seekTo && el.readyState < 1) el.addEventListener("loadedmetadata", start, { once: true });
    else start();
    return () => {
      live = false;
      el.removeEventListener("loadedmetadata", start);
    };
  }, [player, src]);

  return <audio {...props} ref={player} src={src}/>;
}

type VocalRecordingTarget = {
  trackId: string | null;
  name: string;
  revision: number;
  timeline: Summary["timeline"];
  startBeat: number;
  backingEndBar?: number;
};

function VocalRecordingBar({ taskId, target, blocked, onImported, onClose }: {
  taskId: string;
  target: VocalRecordingTarget;
  blocked: boolean;
  onImported: (take: ImportedSample) => Promise<void>;
  onClose: () => void;
}) {
  const { timeline, startBeat } = target;
  const startBar = barAt(timeline, startBeat);
  const mounted = useRef(true);
  const closing = useRef(false);
  const [closePending, setClosePending] = useState(false);
  const [error, setError] = useState<ReturnType<typeof describeError>>();
  const [notice, setNotice] = useState("");
  const [phase, setPhase] = useState<VocalCapturePhase>({ phase: "idle" });
  const [peak, setPeak] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [deviceId, setDeviceId] = useState("");
  const [countIn, setCountIn] = useState(true);
  const [metronome, setMetronome] = useState(true);
  const [calibrations, setCalibrations] = useState(new Map<string, LoopbackCalibrationResult>());
  const [calibrating, setCalibrating] = useState(false);
  const [backing, setBacking] = useState<BackingPreview | null>();
  const [backingRetry, retryBacking] = useState(0);
  const [backingFailed, setBackingFailed] = useState(false);
  const calibrationJob = useRef<{ abort: AbortController; done: Promise<unknown> } | null>(null);
  const takeJob = useRef<Promise<unknown> | null>(null);
  const cleanupJob = useRef<Promise<void> | null>(null);
  const createdTrack = useRef<{ id: string; revision: number } | null>(null);
  const captureDevice = useRef("");
  const takeDevices = useRef(new Map<string, string>());
  const auditionPlayer = useRef<HTMLAudioElement>(null);

  function report(error: unknown) {
    const code = recordingErrorCode(error);
    if (mounted.current && !closing.current && code !== "recording_cancelled") {
      setError(code === "track_missing"
        ? { ...describeError({ code: "stale_expected_revision" }), steps: ["目标音轨已移除，请关闭录音条并重新选择音轨。"] }
        : describeError({ code: code ?? "recording_io_error" }));
    }
  }

  const [takeSession] = useState(() => {
    const api = window.desktop.recording;
    return new VocalTakeSession<ImportedSample>(taskId, {
      async commitTake(id, { trackId, expectedRevision, startBeat, takeId, stagedToken, latencySamples }) {
        if (startBeat === undefined) throw Error("recording_invalid_args");
        if (trackId === null) {
          if (!createdTrack.current) {
            const before = await window.desktop.summary(id);
            if (before.revision !== expectedRevision) throw Error("stale_expected_revision");
            if (closing.current) throw Error("recording_cancelled");
            const usedNames = new Set(before.tracks.map(track => track.name));
            let name = target.name;
            for (let suffix = 2; usedNames.has(name); suffix++) name = `${target.name} ${suffix}`;
            const after = await window.desktop.addAudio(id, name);
            const previousIds = new Set(before.tracks.map(track => track.track_id));
            const added = after.tracks.filter(track => track.kind === "audio" && track.name === name && !previousIds.has(track.track_id));
            if (added.length !== 1) throw Error("track_missing");
            createdTrack.current = { id: added[0].track_id, revision: after.revision };
          }
          ({ id: trackId, revision: expectedRevision } = createdTrack.current);
        }
        if (closing.current) throw Error("recording_cancelled");
        return api.commitTake(id, { takeId, stagedToken, trackId, expectedRevision, startBeat, latencySamples });
      },
      discardTake: (id, takeId) => api.discardTake(id, takeId),
    });
  });
  const takes = useSyncExternalStore(takeSession.subscribe, takeSession.getState);
  const [controller] = useState(() => createVocalCaptureController(taskId, {
    onPhase(next) {
      if (mounted.current && !closing.current) {
        setPhase(next);
        if (next.phase === "idle") setPeak(0);
      }
    },
    onLevel(_rms, peak) { if (mounted.current && !closing.current) setPeak(peak); },
    onTake(take) {
      if (!closing.current && takeSession.addTake(take)) {
        takeDevices.current.set(take.takeId, captureDevice.current);
        return;
      }
      const discard = window.desktop.recording.discardTake(taskId, take.takeId);
      takeJob.current = discard;
      void discard.catch(report).finally(() => { if (takeJob.current === discard) takeJob.current = null; });
    },
    onError: report,
  }));

  const cleanup = useCallback(() => {
    if (cleanupJob.current) return cleanupJob.current;
    closing.current = true;
    const job = calibrationJob.current;
    job?.abort.abort();
    const request = Promise.allSettled([controller.dispose(), job?.done])
      .then(() => Promise.allSettled([takeJob.current]))
      .then(() => takeSession.discardAll());
    cleanupJob.current = request;
    return request;
  }, [controller, takeSession]);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      void cleanup().catch(() => {});
    };
  }, [cleanup]);

  useEffect(() => {
    if (target.backingEndBar === undefined) {
      setBacking(null);
      return;
    }
    let live = true;
    setBackingFailed(false);
    const request = controller.prepareBackingPreview({ startBar, endBar: target.backingEndBar,
      muteTrackIds: target.trackId ? [target.trackId] : [] });
    void request.then(preview => {
      if (!live || closing.current) return;
      const offset = beatSeconds(timeline, startBeat) - beatSeconds(timeline, barBeat(timeline, startBar));
      // The host renders whole bars. The media fragment cues a mid-bar playhead before playback.
      setBacking(offset > 0 ? { ...preview, url: `${preview.url}#t=${offset.toFixed(6)}` } : preview);
    }, error => {
      if (!live || closing.current) return;
      setBackingFailed(true);
      report(error);
    });
    return () => { live = false; };
  }, [controller, target, startBar, startBeat, timeline, backingRetry]);

  const idle = phase.phase === "idle";
  const recording = phase.phase === "recording";
  const capturing = phase.phase === "count-in" || recording;
  useEffect(() => {
    if ((!idle && !capturing) || calibrating || !navigator.mediaDevices) return;
    let live = true;
    let version = 0;
    const update = () => {
      const current = ++version;
      void listVocalCaptureDevices().then(list => {
        if (live && current === version) setDevices(list);
      }).catch(() => {});
    };
    update();
    navigator.mediaDevices.addEventListener("devicechange", update);
    return () => {
      live = false;
      navigator.mediaDevices.removeEventListener("devicechange", update);
    };
  }, [idle, capturing, calibrating]);

  useEffect(() => {
    if (!recording) return;
    const start = performance.now();
    const timer = setInterval(() => setElapsed((performance.now() - start) / 1000), 100);
    return () => clearInterval(timer);
  }, [recording]);

  const sessionBusy = takes.status === "committing" || takes.status === "discarding";
  const committed = takes.committedTakeId !== null;
  const locked = !idle || calibrating || sessionBusy || closePending || closing.current;
  const canRecord = !locked && !blocked && takeSession.canAddTake();
  const calibration = calibrations.get(deviceId);
  const projectLatency = (result?: LoopbackCalibrationResult) =>
    result && Math.round(result.latencySamples * timeline.sample_rate / result.sampleRate);
  const meter = [...(timeline.meter_map ?? [])].reverse().find(point => point.beat <= startBeat) ?? timeline;

  function stopAudition() {
    auditionPlayer.current?.pause();
    takeSession.setAuditioningTake(null);
  }

  function start() {
    if (!canRecord || backing === undefined || closing.current || calibrationJob.current) return;
    stopAudition();
    setError(undefined);
    setNotice("");
    setElapsed(0);
    captureDevice.current = deviceId;
    // The mic grant is issued in this click stack, before any asynchronous work.
    void controller.start({ timeline, startBeat,
      deviceId: deviceId || undefined, countIn, metronome, backing: backing ?? undefined }).catch(report);
  }

  function calibrate() {
    if (!canRecord || closing.current || calibrationJob.current) return;
    stopAudition();
    setError(undefined);
    setNotice("");
    setCalibrating(true);
    const abort = new AbortController();
    // Keep the one-shot mic grant within the trusted button click.
    const done = calibrateLoopbackLatency({ taskId, deviceId: deviceId || undefined, signal: abort.signal }).then(result => {
      if (!mounted.current || closing.current) return;
      if (result) setCalibrations(previous => new Map(previous).set(deviceId, result));
      else setNotice("未测到清晰的回环信号。请检查回环连接或扬声器音量后再试。");
    }, report).finally(() => {
      calibrationJob.current = null;
      if (mounted.current && !closing.current) setCalibrating(false);
    });
    calibrationJob.current = { abort, done };
  }

  function discard(takeId: string) {
    if (locked || takeJob.current) return;
    if (takes.auditioningTakeId === takeId) stopAudition();
    setError(undefined);
    const job = takeSession.discardTake(takeId);
    takeJob.current = job;
    void job.then(() => { takeDevices.current.delete(takeId); }, report).finally(() => { takeJob.current = null; });
  }

  function commit() {
    if (locked || blocked || takeJob.current || !selected || selected.status !== "pending" || discardFailed(selected.takeId) || takes.commitError?.uncertain) return;
    stopAudition();
    setError(undefined);
    const latencySamples = projectLatency(calibrations.get(takeDevices.current.get(selected.takeId) ?? ""));
    const job = takeSession.commitSelectedTake({ trackId: target.trackId, expectedRevision: target.revision, startBeat, latencySamples });
    takeJob.current = job;
    void job.then(async result => {
      if (!mounted.current || closing.current) return;
      try {
        await onImported(result);
      } catch {
        if (mounted.current && !closing.current) setNotice("录音已入轨，请重新打开工程以更新撤销记录。");
        return;
      }
      if (mounted.current && !closing.current) void close();
    }, report).finally(() => { if (takeJob.current === job) takeJob.current = null; });
  }

  async function close() {
    if (cleanupJob.current) return;
    stopAudition();
    setClosePending(true);
    try {
      await cleanup();
    } catch (error) {
      cleanupJob.current = null;
      if (mounted.current) {
        setClosePending(false);
        setError(describeError({ code: recordingErrorCode(error) ?? "recording_discard_failed" }));
      }
      return;
    }
    if (mounted.current) onClose();
  }

  const discardFailed = (takeId: string) => takes.discardErrors.some(error => error.takeId === takeId);
  const selected = takes.takes.find(take => take.takeId === takes.selectedTakeId);
  const auditioning = takes.takes.find(take => take.takeId === takes.auditioningTakeId);
  const startBarBeat = barBeat(timeline, startBar);
  const beatInBar = 1 + (startBeat - startBarBeat) * meter.denominator / 4;
  const peakDb = peak > 0 ? 20 * Math.log10(peak) : -Infinity;
  const stopVisible = !idle;
  const phaseLabel = phase.phase === "count-in" ? `预备拍 ${phase.beat} / ${phase.beatsPerBar}` :
    recording ? `录音中 · ${elapsed.toFixed(1)} s` : phase.phase === "preparing" ? "正在连接麦克风…" :
    phase.phase === "stopping" ? "正在保存录音…" : calibrating ? "正在测量回环延迟…" :
    takes.status === "committing" ? "正在采纳录音…" : committed ? "录音已入轨" :
    backingFailed ? "伴奏未就绪" : backing === undefined ? "正在准备伴奏…" : "就绪";

  return <aside className="vocal-record-bar" aria-label="人声录音" data-testid="vocal-record-bar" data-phase={phase.phase}
    onKeyDown={event => {
      if (event.key === "Escape" && !sessionBusy) {
        event.preventDefault();
        void close();
      }
    }}>
    <header className="vocal-record-heading">
      <strong>{target.trackId ? target.name : `新建${target.name}轨`}</strong>
      <small>第 {startBar + 1} 小节 · 第 {Number(beatInBar.toFixed(2))} 拍</small>
      <button type="button" data-testid="vocal-record-close" disabled={sessionBusy || closePending} onClick={() => void close()}>
        {closePending ? "关闭中…" : "关闭"}
      </button>
    </header>
    <div className="vocal-record-options">
      <label>麦克风 <select autoFocus data-testid="vocal-record-mic" value={deviceId} disabled={locked}
        onChange={event => { setDeviceId(event.target.value); setError(undefined); setNotice(""); }}>
        <option value="">系统默认</option>
        {deviceId && !devices.some(device => device.deviceId === deviceId) && <option value={deviceId}>已选麦克风</option>}
        {devices.filter(device => device.deviceId && device.deviceId !== "default").map((device, index) =>
          <option key={device.deviceId} value={device.deviceId}>{device.label || `麦克风 ${index + 1}`}</option>)}
      </select></label>
      <label><input type="checkbox" data-testid="vocal-record-count-in" checked={countIn} disabled={locked}
        onChange={event => setCountIn(event.target.checked)} /> 四拍预备拍</label>
      <label><input type="checkbox" data-testid="vocal-record-metronome" checked={metronome}
        disabled={calibrating || sessionBusy || closePending || closing.current} onChange={event => {
          setMetronome(event.target.checked);
          controller.setMetronome(event.target.checked);
        }} /> 节拍器</label>
      <button type="button" data-testid="vocal-record-calibrate" data-record-mic={taskId} disabled={!canRecord} onClick={calibrate}>校准延迟</button>
      {calibration && <output data-testid="vocal-record-latency">{(1000 * calibration.latencySamples / calibration.sampleRate).toFixed(1)} ms · {projectLatency(calibration)} 采样</output>}
    </div>
    <div className="vocal-record-transport">
      {stopVisible ? <button type="button" className="vocal-record-action" data-testid="vocal-record-stop" data-record-mic={taskId}
        disabled={phase.phase === "stopping" || closePending} onClick={() => void controller.stop().catch(report)}>停止</button> :
        <button type="button" className="vocal-record-action" data-testid="vocal-record-start" data-record-mic={taskId}
          disabled={!canRecord || backing === undefined} onClick={start}>开始录音</button>}
      <meter className="vocal-record-level" data-testid="vocal-record-level" aria-label="麦克风输入峰值" min={-60} max={0}
        value={Math.max(-60, Math.min(0, peakDb))} />
      <span className="vocal-record-phase" aria-live={recording ? "off" : "polite"} data-testid="vocal-record-phase">{phaseLabel}</span>
      {backingFailed && <button type="button" disabled={locked || blocked} onClick={() => {
        setError(undefined);
        retryBacking(attempt => attempt + 1);
      }}>重试准备伴奏</button>}
    </div>
    {error && <p className="vocal-record-error" role="alert" data-testid="vocal-record-error">
      <strong>{error.code} · {error.title}</strong> {error.summary} {error.steps.join(" ")}
    </p>}
    {notice && <small className="vocal-record-notice" role="status">{notice}</small>}
    {auditioning && <WorkbenchAudio player={auditionPlayer} crossOrigin="anonymous" src={auditioning.previewUrl} preload="auto"
      data-testid="vocal-record-audio" onEnded={stopAudition} onPlaybackError={() => { stopAudition(); report("recording_audition_failed"); }}
      onError={() => { stopAudition(); report("recording_audition_failed"); }} />}
    {takes.takes.length > 0 && <>
      <ul className="vocal-record-takes" aria-label="录音列表" data-testid="vocal-record-takes">
        {takes.takes.map(take => <li key={take.takeId}>
          <label><input type="radio" name="vocal-record-take" data-testid="vocal-record-take-select"
            checked={selected === take} disabled={locked || committed} onChange={() => { stopAudition(); takeSession.selectTake(take.takeId); }} />
            {take.label}</label>
          <small>{take.durationSec.toFixed(1)} s · {Number.isFinite(take.peakDb) ? take.peakDb.toFixed(1) : "−∞"} dB</small>
          <button type="button" data-testid="vocal-record-take-audition" aria-label={`${auditioning === take ? "停止试听" : "试听"} ${take.label}`}
            disabled={locked || committed || discardFailed(take.takeId)} onClick={() => {
              if (auditioning === take) stopAudition();
              else { auditionPlayer.current?.pause(); setError(undefined); takeSession.setAuditioningTake(take.takeId); }
            }}>{auditioning === take ? "停止试听" : "试听"}</button>
          <button type="button" data-testid="vocal-record-take-discard" aria-label={`舍弃 ${take.label}`} disabled={locked || take.status === "committed"}
            onClick={() => discard(take.takeId)}>舍弃</button>
        </li>)}
      </ul>
      <footer className="vocal-record-footer">
        <small>{takes.takes.length} / {MAX_PENDING_TAKES} 遍</small>
        <button type="button" className="vocal-record-action" data-testid="vocal-record-commit"
          disabled={locked || blocked || selected?.status !== "pending" || discardFailed(selected.takeId) || takes.commitError?.uncertain || committed}
          onClick={commit}>采纳此遍入轨</button>
      </footer>
    </>}
  </aside>;
}

const vocalDeliverableLabels: Record<VocalDeliverable, string> = {
  master: "完整母带（Master）",
  instrumental: "纯伴奏（Instrumental）",
  vocal_dry: "干声人声分轨（插入前）",
  vocal_wet: "湿声人声分轨（含混音效果）",
};
const vocalSumCaveat = "母带或总线使用非线性压缩、限幅等效果时，纯伴奏与湿声人声直接相加，无法保证逐位还原母带。";
const exportCancelled = "导出已取消。";

function vocalDeliveryError(error: unknown) {
  const message = (error instanceof Error ? error.message : String(error))
    .replace(/^(?:(?:Error|AbortError):\s*|Error invoking remote method ['"][^'"]+['"]:\s*)+/u, "");
  if (/^(?:MM-[A-Z-]+\b|\p{Script=Han})/u.test(message)) return message;
  if (message.startsWith("instrument_missing")) return "部分音轨缺少可用音色，请在音源库检查后重试。";
  if (message === "stale_export_revision") return "工程已更新，请重新导出。";
  return "无法完成多形态成品交付，请检查工程和交付目录后重试。";
}

function VocalDeliveryManifest({ result, historical, card }: {
  result: VocalBundleExportResult;
  historical: boolean;
  card: RefObject<HTMLElement | null>;
}) {
  const caveat = /\p{Script=Han}/u.test(result.nonlinearSumCaveat) ? result.nonlinearSumCaveat : vocalSumCaveat;
  return <section ref={card} tabIndex={-1} className="vocal-export-manifest" aria-labelledby="vocal-export-manifest-title"
    data-testid="vocal-export-manifest" data-historical={historical}>
    <h3 id="vocal-export-manifest-title">{historical ? "历史交付清单" : "交付清单"}</h3>
    {historical && <p role="status">工程修订或交付选项已变更。以下为上次成功导出的文件。</p>}
    <dl>
      <dt>交付目录</dt><dd data-testid="vocal-export-out-dir">{result.outDir}</dd>
      <dt>manifest.json</dt><dd data-testid="vocal-export-manifest-path">{result.manifestPath}</dd>
    </dl>
    <table aria-label="已交付音频">
      <thead><tr><th scope="col">文件与交付形式</th><th scope="col">真峰值</th><th scope="col">时长与大小</th></tr></thead>
      <tbody>{result.files.map(file => {
        const peak = file.truePeakDbtp.toFixed(2);
        const size = file.bytes >= 1024 ** 2 ? `${(file.bytes / 1024 ** 2).toFixed(2)} MiB`
          : file.bytes >= 1024 ? `${(file.bytes / 1024).toFixed(1)} KiB` : `${file.bytes} 字节`;
        return <tr key={file.filename} data-testid="vocal-export-file" data-deliverable={file.deliverable}>
          <th scope="row">{file.filename}<small>{vocalDeliverableLabels[file.deliverable]}</small></th>
          <td>{Number(peak) >= result.limitDbtp ? file.truePeakDbtp : peak} dBTP</td>
          <td>{(file.frames / file.sampleRate).toFixed(2)} 秒<small>{size}</small></td>
        </tr>;
      })}</tbody>
    </table>
    <p data-testid="vocal-export-caveat">{caveat}</p>
  </section>;
}

export function VocalDelivery({ open, tracks, revision, busy, exporting, submit, cancel, children }: {
  open: boolean;
  tracks?: Track[];
  revision: number;
  busy: boolean;
  exporting: boolean;
  submit(request: VocalBundleExportRequest): Promise<VocalBundleExportResult | null | undefined>;
  cancel?: () => Promise<void>;
  children(slots: ExportModalSlots): ReactNode;
}) {
  const [expanded, setExpanded] = useState(false);
  const [deliverables, setDeliverables] = useState<VocalDeliverable[]>(["master"]);
  const [selection, setSelection] = useState<string[]>();
  const [trim, setTrim] = useState("");
  const [tail, setTail] = useState("");
  const [lastDelivery, setLastDelivery] = useState<{
    result: VocalBundleExportResult; revision: number; settings: string;
  }>();
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();
  const [canceling, setCanceling] = useState(false);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const manifest = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) {
      setExpanded(false);
      setFeedback(undefined);
    }
  }, [open]);
  useLayoutEffect(() => {
    if (expanded && exporting) cancelButton.current?.focus();
  }, [expanded, exporting]);
  useLayoutEffect(() => {
    if (lastDelivery) manifest.current?.focus();
  }, [lastDelivery]);

  if (!open || !tracks) return children({});

  const audioTracks = tracks.filter(track => track.kind === "audio");
  const namedVocals = audioTracks.filter(track => [track.role, track.role_hint, track.name].some(label =>
    /\b(?:vocals?|vox)\b|人声|主唱|声乐|歌声/u.test(label?.toLowerCase().replace(/[_-]/g, " ") ?? "")));
  const suggested = namedVocals.length ? namedVocals : audioTracks;
  const vocalTrackIds = (selection === undefined ? suggested
    : audioTracks.filter(track => selection.includes(track.track_id))).map(track => track.track_id);
  const trackStatus = selection !== undefined ? `已手动选择 ${vocalTrackIds.length} 条音频轨。`
    : namedVocals.length ? `已自动选择 ${vocalTrackIds.length} 条音频轨。`
    : audioTracks.length ? `已回退到全部 ${audioTracks.length} 条音频轨。` : "当前工程没有音频轨。";
  const masterTrimDb = trim === "" ? undefined : Number(trim);
  const tailSeconds = tail === "" ? undefined : Number(tail);
  const request: VocalBundleExportRequest = {
    deliverables: vocalDeliverables.filter(form => deliverables.includes(form)), vocalTrackIds, masterTrimDb, tailSeconds,
  };
  const settings = JSON.stringify(request);
  const historical = !!lastDelivery && (lastDelivery.revision !== revision || lastDelivery.settings !== settings);
  const hint = !deliverables.length ? "请至少选择一种交付形式。"
    : !vocalTrackIds.length && deliverables.some(form => form !== "master")
      ? "导出纯伴奏或人声分轨时，请至少选择一条人声音轨。"
      : masterTrimDb !== undefined && !(masterTrimDb >= -120 && masterTrimDb <= 0) ? "主输出衰减须在 -120 至 0 dB 之间。"
      : tailSeconds !== undefined && !(tailSeconds >= 0 && tailSeconds <= 60) ? "尾音上限须在 0 至 60 秒之间。" : "";
  const disabled = busy || exporting || canceling;

  async function startDelivery() {
    if (disabled || hint) return;
    setFeedback(undefined);
    try {
      const delivered = await submit(request);
      if (delivered) setLastDelivery({ result: delivered, revision, settings });
      else if (delivered === null) setFeedback({ message: exportCancelled });
    } catch (error) {
      const message = vocalDeliveryError(error);
      setFeedback({ message, error: message !== exportCancelled });
    }
  }

  async function cancelDelivery() {
    if (!cancel || canceling) return;
    setCanceling(true);
    try {
      await cancel();
    } catch (error) {
      setFeedback({ message: vocalDeliveryError(error), error: true });
    } finally {
      setCanceling(false);
    }
  }

  return children({
    headerActions: <button type="button" className="vocal-export-toggle" aria-expanded={expanded}
      aria-controls={expanded ? "vocal-export-panel" : undefined} disabled={exporting}
      data-testid="vocal-export-toggle" onClick={() => setExpanded(value => !value)}>多形态成品交付</button>,
    alternateActions: expanded ? <div id="vocal-export-panel" className="vocal-export-panel" data-testid="vocal-export-panel">
      <fieldset disabled={disabled} className="vocal-export-options" data-testid="vocal-export-deliverables">
        <legend>交付形式</legend>
        <div>{vocalDeliverables.map(form => <label key={form}>
          <input type="checkbox" checked={deliverables.includes(form)} data-testid={`vocal-export-deliverable-${form}`}
            onChange={event => setDeliverables(event.target.checked
              ? [...deliverables, form] : deliverables.filter(value => value !== form))} />
          <span>{vocalDeliverableLabels[form]}</span>
        </label>)}</div>
      </fieldset>
      <fieldset disabled={disabled} className="vocal-export-options" aria-describedby="vocal-export-track-status">
        <legend>指定人声音轨</legend>
        <p id="vocal-export-track-status" data-testid="vocal-export-track-status">
          优先匹配人声标识轨，无匹配才回退全部音频轨。匹配 {namedVocals.length} 条人声音频轨。{trackStatus}
        </p>
        <div className="vocal-export-tracks" data-testid="vocal-export-tracks">
          {audioTracks.map(track => <label key={track.track_id}>
            <input type="checkbox" checked={vocalTrackIds.includes(track.track_id)}
              data-testid="vocal-export-track" data-track-id={track.track_id}
              onChange={event => setSelection(event.target.checked
                ? [...vocalTrackIds, track.track_id] : vocalTrackIds.filter(id => id !== track.track_id))} />
            <span title={track.name}>{track.name}</span>
          </label>)}
        </div>
      </fieldset>
      <fieldset disabled={disabled} className="vocal-export-options">
        <legend>渲染参数</legend>
        <div>
          <label>主输出衰减（dB） <input type="number" min={-120} max={0} step="any" placeholder="0"
            value={trim} onChange={event => setTrim(event.target.value)} data-testid="vocal-export-trim" /></label>
          <label>尾音上限（秒） <input type="number" min={0} max={60} step="any" placeholder="默认"
            value={tail} onChange={event => setTail(event.target.value)} data-testid="vocal-export-tail" /></label>
        </div>
      </fieldset>
      {(!lastDelivery || historical) && <div className="vocal-export-note" data-testid="vocal-export-note">
        <p>发布前会检查整曲及完整自然尾音，所有交付音频的真峰值须低于 -0.3 dBTP。通过后，音频和 manifest.json 将一次性写入新建目录。</p>
        <p>{vocalSumCaveat}</p>
      </div>}
      <div className="vocal-export-actions">
        {hint && <p id="vocal-export-hint" role="status" data-testid="vocal-export-hint">{hint}</p>}
        {exporting ? <>
          <p role="status" data-testid="vocal-export-progress">{canceling ? "正在取消导出…" : "正在准备交付文件…"}</p>
          {cancel && <button ref={cancelButton} type="button" disabled={canceling} data-testid="vocal-export-cancel"
            onClick={() => void cancelDelivery()}>取消导出</button>}
        </> : <button type="button" className="dialog-primary" disabled={disabled || !!hint}
          aria-describedby={hint ? "vocal-export-hint" : undefined} data-testid="vocal-export-submit"
          onClick={() => void startDelivery()}>导出交付文件</button>}
      </div>
      {feedback && <p className="vocal-export-feedback" role={feedback.error ? "alert" : "status"}
        data-testid={feedback.error ? "vocal-export-error" : "vocal-export-status"}>{feedback.message}</p>}
      {lastDelivery && <VocalDeliveryManifest result={lastDelivery.result} card={manifest} historical={historical} />}
    </div> : undefined,
  });
}

export function Arranger({
  playRequest,
  onPlayRequestHandled,
  suspendPlayback,
  vocalRecordingVisible,
  vocalRecordingBlocked,
  onOpenVocalRecording,
  vocalEditorTarget,
  vocalEditorCallbacks,
  onOpenVocalEditor,
  listenControls,
  id,
  generation,
  invariants,
  selection,
  onChatSelection,
  onAdd,
  onRebind,
  onUseAuditionNote,
  mixer,
  onMixer,
  optimization,
  exportFocusFallback,
  referenceOpen,
  onReference,
  dockHandle,
  renderReferenceDock,
}: {
  id: string;
  generation: number;
  playRequest?: { revision: number; bars: number };
  onPlayRequestHandled: () => void;
  suspendPlayback: boolean;
  vocalRecordingVisible: boolean;
  vocalRecordingBlocked: boolean;
  onOpenVocalRecording: () => void;
  vocalEditorTarget?: VocalEditTarget | null;
  vocalEditorCallbacks?: VocalEditorCallbacks;
  onOpenVocalEditor?: (target: VocalEditTarget) => void;
  listenControls?: ReactNode;
  invariants?: MusicInvariantsView;
  selection?: { track: string; click: number; location?: TimelineLocation };
  onChatSelection: (id: string, selection?: EditorSelection, name?: string) => void;
  onAdd: () => void;
  onRebind: (t: Track) => void;
  onUseAuditionNote: (text: string) => void;
  mixer: boolean;
  onMixer: (open: boolean) => void;
  optimization: ReturnType<typeof useMixOptimization>;
  referenceOpen: boolean;
  onReference: (trigger: HTMLButtonElement) => void;
  dockHandle?: ReactNode;
  exportFocusFallback?: RefObject<HTMLButtonElement | null>;
  renderReferenceDock?: (props: Pick<ComponentProps<typeof ReferenceSetup>,
    "audio" | "stemAudio" | "revision" | "isEmptyProject" | "renderRange" | "renderSeconds" | "onPlay" | "onImported" | "onSaved">) => ReactNode;
}) {
  const theme = useTheme();
  const colors = useMemo(canvasColors, [theme]);
  const [lanes, setLanes] = useState<Lane[]>([]),
    [rev, setRev] = useState(0),
    [timeline, setTimeline] = useState<Summary["timeline"]>();
  const [mixState, setMixState] = useState<Summary & { session_id?: string }>();
  const [vocalTarget, setVocalTarget] = useState<VocalRecordingTarget>();
  const vocalTrigger = useRef<HTMLButtonElement>(null);
  const recordingAvailable = vocalRecordingVisible && mixState?.schema_version === "2.0" && !!window.desktop.recording;
  const vocalEditingAvailable = !!vocalEditorCallbacks && !!onOpenVocalEditor &&
    mixState?.schema_version === "2.0" && mixState.vocal_edit_v1 && mixState.vocal_analysis_v1;
  const vocalEditRegion = vocalEditingAvailable && vocalEditorTarget
    ? lanes.find(lane => lane.track.track_id === vocalEditorTarget.trackId)
      ?.regions.find(region => region.region_id === vocalEditorTarget.regionId)
    : undefined;
  const suspendWorkbenchPlayback = suspendPlayback || !!vocalEditRegion || (recordingAvailable && !!vocalTarget);
  const closeVocalEditor = vocalEditorCallbacks?.onClose;
  useEffect(() => {
    if (vocalEditorTarget && !vocalEditRegion) closeVocalEditor?.();
  }, [vocalEditorTarget, vocalEditRegion, closeVocalEditor]);
  useEffect(() => {
    if (!recordingAvailable) setVocalTarget(undefined);
  }, [recordingAvailable]);
  const { trimAndSlip, envelope: envelopeEnabled } = audioClipCapabilities(mixState);
  const [soundNames, setSoundNames] = useState(new Map<string, string>());
  const [saved] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("arranger-" + id) || "{}") ?? {};
    } catch {
      return {};
    }
  });
  const [pick, setPick] = useState<ArrangementPick | undefined>(saved.pick),
    [editing, setEditing] = useState(false),
    [zoom, setZoom] = useState<number>(saved.zoom ?? 18);
  useEffect(() => {
    if (selection && !selection.location) {
      setPick({ explicit: true, track: selection.track });
      setEditing(false);
    }
  }, [selection]);
  const [origin, setOrigin] = useState<number>(saved.origin ?? 0),
    [parkedHead, setParkedHead] = useState<number>(saved.head ?? 0);
  const [playhead] = useState(() => createPlayhead(saved.head ?? 0));
  const manualHead = useRef(false);
  function locateHead(beat: number) {
    const { time, duration } = playhead.readDisplay();
    manualHead.current = true;
    playhead.move(beat);
    playhead.show(beat, time, duration);
    setParkedHead(beat);
  }
  const [snapMode, setSnapMode] = useState<Snap>("quarter");
  const [popover, setPopover] = useState<"timeline" | "checkpoints" | "velocity" | "bass">();
  const [midiDraft, setMidiDraft] = useState<MidiImportDraft>();
  const [midiOpening, setMidiOpening] = useState(false);
  const [fitImported, setFitImported] = useState(false);
  const midiRequest = useRef<Promise<MidiImportDraft | null> | null>(null);
  const midiTrigger = useRef<HTMLElement | null>(null);
  function snap(value: number) {
    const beat = Math.max(0, value);
    if (snapMode === "bar" && timeline) {
      const bar = barAt(timeline, beat);
      const start = barBeat(timeline, bar),
        end = barBeat(timeline, bar + 1);
      return beat - start < end - beat ? start : end;
    }
    if (snapMode === "off") return beat;
    const unit = snapMode === "beat" ? 1 : 0.25;
    return Math.round(beat / unit) * unit;
  }
  function nextSnapAfter(beat: number) {
    if (snapMode === "bar" && timeline)
      return barBeat(timeline, barAt(timeline, beat) + 1);
    if (snapMode === "off") return beat + minimumClipLength;
    const unit = snapMode === "beat" ? 1 : 0.25;
    return (Math.floor(beat / unit) + 1) * unit;
  }
  function coordinate(beat: number) {
    if (!timeline) return `第 ${beat + 1} 拍`;
    const bar = barAt(timeline, beat);
    const denominator =
      timeline.meter_map?.filter((m) => m.beat <= beat).at(-1)?.denominator ??
      timeline.denominator;
    const within = 1 + ((beat - barBeat(timeline, bar)) * denominator) / 4;
    const rounded = Number(within.toFixed(2));
    const whole = Math.floor(rounded),
      fraction = Number((rounded - whole).toFixed(2));
    return `第 ${bar + 1}.${whole} 拍` + (fraction ? ` + ${fraction}` : "");
  }
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [clipMenu, setClipMenu] = useState<{ x: number; y: number }>();
  const minimap = useRef<HTMLCanvasElement>(null);
  const overviewDrag = useRef<{
    pointer: number;
    offset: number;
    x: number;
    moved: boolean;
  } | null>(null);
  const scopeTrack = selectedOnly ? pick?.track : undefined;
  const [rangePreview, setRangePreview] = useState<[number, number]>();
  const audio = useRef<HTMLAudioElement>(null);
  const referenceAudio = useRef<HTMLAudioElement>(null);
  const referenceStemAudio = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  useLayoutEffect(() => {
    if (!suspendWorkbenchPlayback) return;
    referenceAudio.current?.pause();
    referenceStemAudio.current?.pause();
  }, [suspendWorkbenchPlayback]);
  const [transport, setTransport] = useState<{ range: [number, number]; loop: boolean }>(() => {
    try {
      return (
        JSON.parse(localStorage.getItem("transport-" + id) || "null") ?? {
          range: [1, 4],
          loop: false,
        }
      );
    } catch {
      return { range: [1, 4], loop: false };
    }
  });
  const [rangeChosen, setRangeChosen] = useState(false);
  function setAuditionRange(range: [number, number], loop = transport.loop) {
    if (range[0] !== transport.range[0] || range[1] !== transport.range[1])
      audio.current?.pause();
    setTransport({ range, loop });
    setRangeChosen(true);
  }
  function itemRange(start: number, end: number): [number, number] {
    return [
      barAt(timeline!, start) + 1,
      barAt(timeline!, Math.max(start, end - 1e-7)) + 1,
    ];
  }
  const lockedScopes = invariants?.lockedScopes;
  function trackMixLock(track: Track) {
    const lock = lockedScopes?.find(s => s.target === track.track_id && s.start_bar === 0 && s.end_bar === 512);
    return <button className="mix-lock" aria-pressed={!!lock} aria-label={track.name + " 混音锁"}
      disabled={busy || optimization.pending || optimization.busy || !!lock && lock.reason !== "混音锁"}
      title={lock ? "已锁定整轨 · " + lock.reason : "锁定整轨，保护混音、音符和关联路由"}
      onClick={event => {
        event.stopPropagation();
        void act(() => lock ? window.desktop.unlockScope(id, lock.scope_id) :
          window.desktop.lockScope(id, { target: track.track_id, start_bar: 0, end_bar: 512, reason: "混音锁" }));
      }}>锁</button>;
  }
  const [playback, setPlayback] = useState<{
    url: string;
    meter?: MasterReading;
    revision: number;
    timeline: Summary["timeline"];
    seconds: number;
    range: string;
    trackId?: string;
    trackName?: string;
    comparisonId?: string;
    variant?: "original" | "candidate";
    seekTo?: number;
    stayPaused?: boolean;
    mixSide?: MixSide;
    mixDraft?: string;
    mixEnd?: number;
    stereoUrl?: string;
  }>();
  const [rendering, setRendering] = useState(false);
  useEffect(() => {
    if (selectedOnly && playback?.trackId !== scopeTrack)
      audio.current?.pause();
  }, [selectedOnly, scopeTrack]);
  useEffect(() => {
    try {
      localStorage.setItem("transport-" + id, JSON.stringify(transport));
    } catch {}
  }, [id, transport]);
  const renderLock = useRef(false);
  const failedAudition = useRef<
    { trackId?: string; range: [number, number] } | undefined
  >(undefined);
  const failedExport = useRef<ExportRequest | undefined>(undefined);
  const [missing, setMissing] = useState<Track[]>([]);
  const exportTrigger = useRef<HTMLButtonElement>(null);
  const exportLock = useRef(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [exportMessage, setExportMessage] = useState("");
  const [exportMissing, setExportMissing] = useState<Track[]>([]);
  const [grid, setGrid] = useState<ScoreGrid>("1/16");
  const [packageAudio, setPackageAudio] = useState<AudioPreset>("wav");
  const [copy, setCopy] = useState<SafeCopy>();
  const [exportId, setExportId] = useState<string>();
  const [exporting, setExporting] = useState(false);
  const cancelExport = exportId ? () => window.desktop.cancelExport(id, exportId) : undefined;
  const [multiTracks, setMultiTracks] = useState<string[]>([]);
  const [multiAnchor, setMultiAnchor] = useState<string>();
  const [volume, setVolume] = useState(0.8);
  const [playbackDuration, setPlaybackDuration] = useState(0);
  const audioFailure = (error: unknown) =>
    setError("试听播放失败 · " + String(error));
  async function preflight(trackId?: string) {
    const { tracks } = await window.desktop.summary(id);
    const solo = tracks.some((track) => track.mix.solo);
    const relevant = trackId
      ? tracks.filter((t) => t.track_id === trackId)
      : tracks.filter((t) => !t.mix.mute && (!solo || t.mix.solo));
    if (trackId && !relevant.length) throw Error("音轨已不存在");
    const unbound = relevant.filter(
      (t) => t.kind === "midi" && (!t.sound_binding || t.missing_dependency),
    );
    const blocked = unbound.some((t) => t.missing_dependency || t.note_count > 0);
    setMissing(blocked ? unbound : []);
    return !blocked;
  }
  async function preflightExport(format: ExportFormat, trackIds?: string[]) {
    const { tracks } = await window.desktop.summary(id);
    const idSet = trackIds ? new Set(trackIds) : undefined;
    const selected = idSet ? tracks.filter((t) => idSet.has(t.track_id)) : tracks;
    if (!selected.length) {
      setExportMessage("请至少选择 1 条音轨后再导出。");
      return false;
    }
    if ((format === "midi" || format === "daw") && !selected.some((t) => t.kind === "midi")) {
      setExportMessage(format === "daw" ? "纯音频选区无法导出 DAW 包，请改用 WAV 分轨导出。" : "所选音轨中没有 MIDI 轨，无法导出 MIDI。");
      return false;
    }
    let relevant: Track[];
    if (format === "markdown" || format === "musicxml" || format === "pdf") return true;
    if (["wav", "mp3", "m4a", "flac", "package"].includes(format)) {
      const projectSolo = tracks.some((track) => track.mix.solo);
      const audible = tracks.filter((t) => !t.mix.mute && (!projectSolo || t.mix.solo));
      relevant = idSet ? audible.filter((t) => idSet.has(t.track_id)) : audible;
    } else {
      relevant = selected.filter(t => !(format === "midi" && t.mix.mute && t.missing_dependency));
    }
    const unbound = relevant.filter(
      (t) => t.kind === "midi" && (t.missing_dependency || (!t.sound_binding && t.note_count > 0)),
    );
    setExportMissing(unbound);
    return unbound.length === 0;
  }
  async function runExport(request: ExportRequest, recover = false) {
    if (exportLock.current || busy || rendering) return;
    const { format, range, trackIds, safe } = request;
    exportLock.current = true;
    if (!safe) setCopy(undefined);
    failedExport.current = request;
    setExporting(true);
    setExportMessage("");
    setExportMissing([]);
    try {
      if (recover && !safe) {
        for (const target of exportMissing) {
          const latest = await window.desktop.summary(id);
          const liveTrack = latest.tracks.find(
            (t) => t.track_id === target.track_id && t.kind === "midi" && !t.sound_binding,
          );
          if (liveTrack) {
            await window.desktop.bind(id, liveTrack.track_id, "gm.piano", latest.revision);
          }
        }
        await refresh();
        if (!alive.current) return;
      }
      if (!(await preflightExport(format, trackIds)) || !alive.current) return;
      if (safe && (await window.desktop.summary(id)).revision !== safe.revision)
        throw Error("工程已更新，请重新导出并检查峰值。");
      const jobId = crypto.randomUUID();
      setExportId(jobId);
      const r = await window.desktop.exportFiles(
        id,
        format,
        range[0] - 1,
        range[1],
        trackIds, jobId, request.packageAudio, request.grid, safe?.trim,
      );
      if (alive.current && r) {
        const mixNote = r.mix
          ? r.mix.effectiveTrackCount === 0
            ? "（所选轨当前无有效发声轨，已导出静音）"
            : !r.mix.nonSilent
              ? "（渲染结果为静音）"
              : ""
          : "";
        const rate = r.resample ? `（MP3 已降采样 ${r.resample.from / 1000} → ${r.resample.to / 1000} kHz）` : "";
        setExportMessage(safe ? verifiedCopy(r) : `已导出 ${r.count} 个文件到 ${r.folder}${rate}${mixNote}`);
        setCopy(safe ? undefined : safeCopy(r, r.copyRange?.revision ?? rev, request.packageAudio ?? format,
          r.copyRange ? [r.copyRange.start_bar + 1, r.copyRange.end_bar] : range, trackIds));
      } else if (alive.current) {
        setExportMessage("导出已取消。");
      }
    } catch (e) {
      if (alive.current) {
        const message = e instanceof Error ? e.message : String(e);
        setExportMessage(message.replace(/^(?:Error: )?Error invoking remote method '[^']+': (?:Error: )?/, ""));
        if (recover) await refresh().catch(() => {});
        if (recover || String(e).includes("instrument_missing")) {
          await preflightExport(format, trackIds).catch(() => {});
        }
      }
    } finally {
      exportLock.current = false;
      if (alive.current) { setExportId(undefined); setExporting(false); }
    }
  }
  function retryExport(bindDefaults = false) {
    if (failedExport.current) void runExport(failedExport.current, bindDefaults);
  }
  async function runVocalExport(request: VocalBundleExportRequest) {
    if (exportLock.current || busy || rendering || mixState?.vocalExportV1 !== true) return;
    const jobId = crypto.randomUUID();
    exportLock.current = true;
    setExportId(jobId);
    setExporting(true);
    try {
      return await window.desktop.exportVocalBundle(id, request, jobId);
    } finally {
      exportLock.current = false;
      if (alive.current) { setExportId(undefined); setExporting(false); }
    }
  }
  async function renderRange(
    recover = false,
    trackId?: string,
    range: [number, number] = transport.range,
    expectedRevision?: number,
    startBeat?: number,
  ) {
    if (!timeline || renderLock.current || suspendWorkbenchPlayback) return;
    failedAudition.current = { trackId, range };
    renderLock.current = true;
    setRendering(true);
    setError("");
    try {
      if (recover) {
        if (trackId) {
          const state = await window.desktop.summary(id);
          const target = state.tracks.find(
            (t) => t.track_id === trackId && !t.sound_binding,
          );
          if (target?.kind === "midi")
            await window.desktop.bind(id, trackId, "gm.piano", state.revision);
        } else {
          await window.desktop.bindDefaults(id);
        }
        await refresh();
        if (!alive.current) return;
      }
      if (!(await preflight(trackId)) || !alive.current) return;
      const [a, b] = range;
      const result = await window.desktop.renderUrl(id, a - 1, b, trackId);
      if (expectedRevision !== undefined && result.revision !== expectedRevision)
        throw Error("工程已更新，请重新试听当前版本。");
      if (alive.current) {
        const rangeStart = barBeat(timeline, a - 1);
        const seconds = beatSeconds(timeline, rangeStart);
        setPlayback({
          ...result,
          timeline,
          range: range.join("-"),
          trackId,
          trackName: lanes.find((l) => l.track.track_id === trackId)?.track
            .name,
          seconds,
          seekTo: startBeat !== undefined && startBeat > rangeStart && startBeat < barBeat(timeline, b)
            ? beatSeconds(timeline, startBeat) - seconds : undefined,
        });
        setError("");
      }
    } catch (e) {
      if (alive.current) {
        setError(String(e));
        if (recover) await refresh().catch(() => {});
        if (recover || String(e).includes("instrument_missing"))
          await preflight(trackId).catch(() => {});
      }
    } finally {
      renderLock.current = false;
      if (alive.current) setRendering(false);
    }
  }
  const viewport = useRef<HTMLDivElement>(null);
  const arrangerRef = useRef<HTMLElement>(null);
  const moreTriggerRef = useRef<HTMLButtonElement>(null);
  const moreMenuRef = useRef<HTMLDivElement>(null);
  const rollGrab = useRef(0);
  const [arrangerHeight, setArrangerHeight] = useState(640);
  const [rollRatio, setRollRatio] = useState(() => {
    try {
      const parsed = Number(localStorage.getItem(rollRatioKey));
      return Number.isFinite(parsed) && parsed >= 0.2 && parsed <= 0.78 ? parsed : defaultRollRatio;
    } catch {
      return defaultRollRatio;
    }
  });
  useEffect(() => {
    try { localStorage.setItem(rollRatioKey, String(rollRatio)); } catch {}
  }, [rollRatio]);
  useEffect(() => {
    const el = arrangerRef.current;
    if (!el) return;
    const measure = () => setArrangerHeight(el.clientHeight || 640);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const maxRollHeight = Math.max(minRollHeight, arrangerHeight - minTimelineHeight - 100);
  const constrainRoll = (height: number) => Math.max(minRollHeight, Math.min(height, maxRollHeight));
  const effectiveRollHeight = constrainRoll(Math.round(arrangerHeight * rollRatio));
  function resizeRoll(height: number) {
    const clamped = constrainRoll(height);
    if (arrangerHeight > 0) setRollRatio(clamped / arrangerHeight);
  }
  function closeMoreMenu() {
    moreMenuRef.current?.hidePopover?.();
  }
  const trackHeadersRef = useRef<HTMLDivElement>(null);
  const pendingScrollBeat = useRef<number | null>(null);
  useEffect(() => {
    if (playing) return;
    try {
      localStorage.setItem(
        "arranger-" + id,
        JSON.stringify({ pick, zoom, origin, head: parkedHead }),
      );
    } catch {}
  }, [pick, zoom, origin, parkedHead, id, playing]);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [velocityStatus, setVelocityStatus] = useState("");
  const [bassComparison, setBassComparison] = useState<BassComparison & { trackName: string }>();
  const [bassApplied, setBassApplied] = useState<{ trackId: string; revision: number }>();
  const [matchLoudness, setMatchLoudness] = useState(false);
  const [bassStatus, setBassStatus] = useState("");
  const [bassChords, setBassChords] = useState("");
  const [bassReferences, setBassReferences] = useState<ReferenceHarmonySource[]>();
  const [bassReferencesFailed, setBassReferencesFailed] = useState(false);
  const [bassReferenceId, setBassReferenceId] = useState("");
  const [bassReferenceStart, setBassReferenceStart] = useState("1");
  const bassReference = bassReferences?.find(reference => reference.bundle_id === bassReferenceId);
  const selectedBarCount = transport.range[1] - transport.range[0] + 1;
  const referenceLast = Number(bassReferenceStart) + transport.range[1] - transport.range[0];
  const fittingReferenceRanges = bassReference?.usable_bar_ranges.filter(range => range.end_bar - range.start_bar >= selectedBarCount) ?? [];
  const validReference = !!bassReference && Number.isSafeInteger(Number(bassReferenceStart)) &&
    fittingReferenceRanges.some(range => Number(bassReferenceStart) - 1 >= range.start_bar && referenceLast <= range.end_bar);
  useEffect(() => {
    if (popover !== "bass") return;
    let live = true;
    setBassReferences(undefined);
    setBassReferencesFailed(false);
    void window.desktop.referenceHarmonySources(id).then(result => {
      if (live) setBassReferences(result);
    }, () => {
      if (live) setBassReferencesFailed(true);
    });
    return () => { live = false; };
  }, [id, popover]);
  const bassCandidateId = useRef<string>(undefined);
  const bassAutoplayId = useRef<string>(undefined);
  useEffect(() => () => {
    if (bassCandidateId.current) void window.desktop.discardBassPreview(id, bassCandidateId.current).catch(() => {});
  }, [id]);
  const [history, setHistory] = useState<Summary["edit_history"]>();
  const canvas = useRef<HTMLCanvasElement>(null),
    alive = useRef(true),
    locked = useRef(false);
  const pendingValues = useRef<{
    taskId: string;
    trackId: string;
    clipId: string;
    notes: Map<number, NoteValues>;
  }>(null);
  useEffect(() => () => {
    pendingValues.current = null;
  }, [id]);
  const drag = useRef<{
    start: number;
    lane: number;
    track: string;
    revision: number;
    clip?: Clip;
    region?: Region;
    edge: boolean;
  } | null>(null);
  const [preview, setPreview] = useState<DragPreview>();
  const audioGesture = useRef<AudioGesture>(null);
  const [audioPreview, setAudioPreview] = useState<{
    track: string; region: string; kind: AudioGesture["kind"]; edit?: AudioClipEdit;
  }>();
  const crossfades = useMemo(() => envelopeEnabled
    ? lanes.map(({ regions }) => findAudioCrossfades(regions)) : [], [envelopeEnabled, lanes]);
  const [hover, setHover] = useState<string>();
  const headerDrag = useRef<{ track: string; revision: number }>(null);
  const [headerTarget, setHeaderTarget] = useState<string>();
  const lane = lanes.find((l) => l.track.track_id === pick?.track),
    clip = lane?.clips.find((c) => c.clip_id === pick?.clip);
  useLayoutEffect(() => {
    // The implicit first row is for keyboard navigation, not a user-selected chat target.
    const selection = pick?.explicit && lane &&
      (!pick.clip || clip) && (!pick.region || lane.regions.some(r => r.region_id === pick.region))
      ? {
          track_id: pick.track, clip_id: pick.clip, region_id: pick.region, revision: rev,
          ...(rangeChosen ? { bar_range: { start_bar: transport.range[0] - 1, end_bar: transport.range[1] } } : {}),
        }
      : undefined;
    onChatSelection(id, selection, lane?.track.name);
  }, [id, onChatSelection, pick, lane, clip, rev, rangeChosen, transport.range]);
  useLayoutEffect(() => () => onChatSelection(id), [id, onChatSelection]);
  const requests = useRef(0),
    latestRefresh = useRef<Promise<void>>(null),
    waves = useRef<{ scope: string; revision: number; tracks: Map<string, WaveformRegion[]> }>(null);
  const loadArrangement = useCallback(async (token: number) => {
    const s: Summary & { session_id?: string } = await window.desktop.summary(id);
    if (!alive.current || token !== requests.current) return;
    const scope = JSON.stringify([id, s.session_id, s.timeline.sample_rate]);
    const previous = waves.current?.scope === scope ? waves.current : null;
    const rows = await Promise.all(
      s.tracks.map(async (track) =>
        track.kind === "audio"
          ? {
              track,
              clips: [],
              regions: await loadRegions(track),
            }
          : {
              track,
              clips: track.midi_region_count === 0
                ? []
                : (await window.desktop.clips(id, track.track_id)).clips,
              regions: [],
            },
      ),
    );
    if (!alive.current || token !== requests.current) return;
    async function loadRegions(track: Track) {
      const t = track.track_id;
      const summaryRegions = new Map(track.audio_regions?.map(r => [r.region_id, r]));
      const meta = (await window.desktop.regions(id, t)).regions.map((r: WaveformRegion) => {
        const envelope = summaryRegions.get(r.region_id);
        return envelope ? {
          ...r,
          gain_db: r.gain_db ?? envelope.gain_db,
          fade_in_samples: r.fade_in_samples ?? envelope.fade_in_samples,
          fade_out_samples: r.fade_out_samples ?? envelope.fade_out_samples,
          vocal_edit: envelope.vocal_edit,
        } : r;
      });
      const key = (r: WaveformRegion, revision: number) =>
        JSON.stringify([r.region_id, r.source, r.content_sha256 ?? revision, r.offset_samples, r.length_samples]);
      const cached = new Map(previous?.tracks.get(t)?.map(r => [key(r, previous.revision), r.peaks]));
      if (!alive.current || token !== requests.current) return [];
      if (meta.every(r => cached.get(key(r, s.revision)) !== undefined))
        return meta.map(r => ({ ...r, peaks: cached.get(key(r, s.revision)) }));
      try {
        const result: { regions: Region[]; revision?: number } = await window.desktop.regions(id, t, true);
        if (result.revision !== undefined && result.revision !== s.revision) return meta;
        const peaks = new Map(result.regions.map(r => [r.region_id, r.peaks]));
        return meta.map(r => ({ ...r, peaks: peaks.get(r.region_id) }));
      } catch (error) {
        // The legacy full-source read has a lower media budget.
        if (!s.audio_stream_v1 || !window.desktop.audioWaveformWindow ||
            !String(error).includes("audio_budget_exceeded")) throw error;
        return meta.map(r => ({ ...r, peaks: cached.get(key(r, s.revision)) }));
      }
    }
    if (rows.some(({ track }) => track.sound_binding?.sound_id && track.sound_binding.sound_id !== "sf2.fluidr3_gm")) {
      const sounds = await window.desktop.sounds(id).catch(() => []);
      if (!alive.current || token !== requests.current) return;
      setSoundNames(new Map(sounds.map(s => [s.id, s.name])));
    }
    waves.current = { scope, revision: s.revision,
      tracks: new Map(rows.filter(r => r.track.kind === "audio").map(r => [r.track.track_id, r.regions])) };
    setMixState(s);
    setHistory(s.edit_history);
    setRev(s.revision);
    setLanes(rows);
    setTimeline(s.timeline);
    const surviving = new Set(rows.map((r) => r.track.track_id));
    setMultiTracks((prev) => {
      const next = prev.filter((trackId) => surviving.has(trackId));
      return next.length === prev.length ? prev : next;
    });
    setMultiAnchor((prev) => (prev && surviving.has(prev) ? prev : undefined));
    setPick((p) =>
      rows.some((r) => r.track.track_id === p?.track)
        ? p
        : rows[0]
          ? { track: rows[0].track.track_id }
          : undefined,
    );
  }, [id]);
  const refresh = useCallback(() => {
    const token = ++requests.current;
    const request = loadArrangement(token).finally(() => {
      // A tracks-changed notification can replace the read started by an
      // edit. Keep the edit busy until the replacement has refreshed the UI.
      if (alive.current && token !== requests.current)
        return latestRefresh.current;
    });
    latestRefresh.current = request;
    return request;
  }, [loadArrangement]);
  const commitVocalPatch: VocalEditorCallbacks["onCommitPatch"] | undefined = vocalEditorCallbacks && (async (input, context, signal) => {
    signal.throwIfAborted();
    if (locked.current || context.revision !== rev) throw Error("stale_expected_revision");
    locked.current = true;
    setBusy(true);
    try {
      return await vocalEditorCallbacks.onCommitPatch(input, context, signal);
    } finally {
      if (alive.current) await refresh().catch(error => { if (alive.current) setError(String(error)); });
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  });
  useEffect(() => {
    alive.current = true;
    refresh().catch((e) => {
      if (alive.current) setError(String(e));
    });
    return () => {
      alive.current = false;
    };
  }, [refresh, generation]);
  const choose = (track: string, c?: Clip) => {
    setPick({ explicit: true, track, clip: c?.clip_id });
  };
  const commit = async (
    track: string,
    steps: Step[],
    action = "apply",
    revision = rev,
    groupId?: string,
  ) => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    setVelocityStatus("");
    const sourceClip = steps[0]?.op === "clip_notes" ? steps[0].clip_id : undefined;
    let materializedClip: string | undefined;
    try {
      const result = await window.desktop.edit(
        id,
        track,
        action,
        steps,
        revision,
        groupId,
      );
      if (sourceClip === "@legacy") materializedClip = result.steps?.[0]?.clip_id;
      await refresh();
      const last = result.steps?.at(-1);
      if (alive.current && action === "undo") {
        setBassStatus("");
        setBassApplied(undefined);
      }
      if (alive.current && (last?.clip_id || last?.region_id))
        setPick(previous => sourceClip && (previous?.track !== track || previous.clip !== sourceClip) ? previous : {
          explicit: true,
          track:
            typeof steps.at(-1)?.destination_track_id === "string"
              ? String(steps.at(-1)?.destination_track_id)
              : track,
          clip: last.clip_id,
          region: last.region_id,
        });
    } catch (e) {
      if (alive.current) {
        setError(String(e).includes("locked_scope") ? "修改涉及锁定范围，已保留原设置。" : String(e));
        await refresh().catch(() => {});
      }
    } finally {
      const pending = pendingValues.current;
      if (materializedClip && pending?.taskId === id && pending.trackId === track && pending.clipId === sourceClip)
        pending.clipId = materializedClip;
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  };
  function submitRollValues(trackId: string, clip: Clip, noteId: number, values: NoteValues) {
    if (locked.current) {
      let pending = pendingValues.current;
      if (pending?.taskId !== id || pending.trackId !== trackId || pending.clipId !== clip.clip_id)
        pendingValues.current = pending = { taskId: id, trackId, clipId: clip.clip_id, notes: new Map() };
      pending.notes.set(noteId, { ...pending.notes.get(noteId), ...values });
      return;
    }
    const note = clip.notes.find(note => note.note_id === noteId);
    if (note) void commit(trackId, [{
      op: "clip_notes", clip_id: clip.clip_id, notes: [{ ...note, ...values, action: "update" }],
    }]);
  }
  useEffect(() => {
    if (busy || locked.current) return;
    const pending = pendingValues.current;
    pendingValues.current = null;
    if (pending?.taskId !== id) return;
    const target = lanes.find(({ track }) => track.track_id === pending.trackId)
      ?.clips.find(clip => clip.clip_id === pending.clipId);
    const notes = target?.notes.flatMap(note => {
      const values = pending.notes.get(note.note_id);
      return values ? [{ ...note, ...values, action: "update" }] : [];
    });
    if (notes?.length) void commit(pending.trackId, [{ op: "clip_notes", clip_id: pending.clipId, notes }]);
  }, [busy, id, lanes, rev]);
  const left = 0,
    row = 60,
    top = 30;
  const songEnd = Math.max(
    0,
    ...lanes.flatMap((l) => [
      ...l.clips.map((c) => c.start + c.length),
      ...l.regions.map((r) => r.end_beat),
    ]),
  );
  const total = Math.max(64, songEnd + 8);
  const [headerWidth, setHeaderWidth] = useState(180);
  const [viewWidth, setViewWidth] = useState(600);
  const [viewHeight, setViewHeight] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const fitBeats = Math.max(4, songEnd > 0 ? songEnd + Math.max(2, songEnd * 0.03) : 16);
  const fitZoomTarget = Math.min(MAX_ZOOM, Math.max(ABS_MIN_ZOOM, viewWidth / fitBeats));
  const minZoom = Math.min(BASE_MIN_ZOOM, fitZoomTarget);
  const minZoomRef = useRef(minZoom);
  minZoomRef.current = minZoom;
  const setZoomSmooth = useCallback((next: number | ((current: number) => number), anchorBeat?: number) => {
    setZoom((prev) => {
      const raw = typeof next === "function" ? next(prev) : next;
      const clamped = clampZoom(raw, minZoomRef.current);
      if (anchorBeat !== undefined) {
        pendingScrollBeat.current = anchorBeat;
        setOrigin(anchorBeat);
        if (Math.abs(clamped - prev) < 1e-6 && viewport.current) {
          viewport.current.scrollLeft = anchorBeat * clamped;
          pendingScrollBeat.current = null;
        }
      }
      return clamped;
    });
  }, []);
  function selectTimelineTrack(index: number, item?: Pick<ArrangementPick, "clip" | "region">) {
    setEditing(false);
    setPick({ explicit: true, track: lanes[index].track.track_id, ...item });
    const view = viewport.current;
    const header = view?.querySelectorAll(".track-header")[index];
    if (view && header) view.scrollTop += header.getBoundingClientRect().top - view.getBoundingClientRect().top - top;
  }
  function locateTimelineBeat(beat: number) {
    locateHead(beat);
    if (viewport.current) viewport.current.scrollLeft = Math.max(0, beat * zoom - viewWidth / 3);
  }
  const located = useRef<typeof selection>(undefined);
  useEffect(() => {
    const location = selection?.location;
    const view = viewport.current;
    if (!timeline || !location || located.current === selection || !view) return;
    located.current = selection;
    const index = lanes.findIndex(row => row.track.track_id === location.track_id);
    if (index === -1 || (location.clip_id && !lanes[index].clips.some(clip => clip.clip_id === location.clip_id))) {
      setError("这个回执中的音轨或片段已不存在。");
      return;
    }
    setError("");
    selectTimelineTrack(index, { clip: location.clip_id });
    const range = location.beat_range;
    if (range) {
      audio.current?.pause();
      setAuditionRange([barAt(timeline, range.start) + 1, barAt(timeline, Math.max(range.start, range.end - 1e-7)) + 1]);
      locateTimelineBeat(range.start);
    }
  }, [timeline, lanes, selection, zoom, viewWidth]);
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const measure = () => {
      const measuredHeader = trackHeadersRef.current?.offsetWidth || 180;
      setHeaderWidth(measuredHeader);
      setViewWidth(Math.max(1, el.clientWidth - measuredHeader));
      setViewHeight(el.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    if (trackHeadersRef.current) observer.observe(trackHeadersRef.current);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const targetBeat = pendingScrollBeat.current ?? origin;
    pendingScrollBeat.current = null;
    el.scrollLeft = Math.max(0, targetBeat * zoom);
  }, [zoom]);
  const width = Math.max(viewWidth, Math.ceil(total * zoom));
  const overviewEnd = Math.max(4, songEnd);
  const overviewWindow = Math.min(overviewEnd, viewWidth / zoom);
  const overviewOrigin = Math.min(
    Math.max(0, overviewEnd - overviewWindow),
    origin,
  );
  function panOverview(beat: number) {
    if (viewport.current) {
      const limited = Math.max(0, Math.min(overviewEnd - overviewWindow, beat));
      viewport.current.scrollLeft = limited * zoom;
    }
  }
  const fitSong = useCallback(() => {
    setZoomSmooth(fitZoomTarget, 0);
  }, [fitZoomTarget, setZoomSmooth]);
  useLayoutEffect(() => {
    if (!fitImported) return;
    fitSong();
    if (viewport.current) viewport.current.scrollTop = 0;
    setFitImported(false);
  }, [fitImported, fitSong]);
  useLayoutEffect(() => {
    const canvas = minimap.current;
    const graph = canvas?.getContext("2d");
    if (!canvas || !graph) return;
    const scale = canvas.width / overviewEnd;
    const stripe = 22 / Math.max(1, lanes.length);
    graph.clearRect(0, 0, canvas.width, canvas.height);
    lanes.forEach(({ clips, regions }, i) => {
      graph.fillStyle = colors.tracks[i % colors.tracks.length];
      const segments = [
        ...clips.map((c) => [c.start, c.start + c.length]),
        ...regions.map((r) => [r.start_beat, r.end_beat]),
      ];
      for (const [start, end] of segments)
        graph.fillRect(
          start * scale,
          3 + stripe * i,
          Math.max(2, (end - start) * scale),
          Math.max(1, stripe - 1),
        );
    });
    const x = overviewOrigin * scale;
    const w = overviewWindow * scale;
    graph.fillStyle = colors.highlight;
    graph.fillRect(x, 0, w, 28);
    graph.strokeStyle = colors["ink-muted"];
    graph.strokeRect(x + 0.5, 0.5, Math.max(0, w - 1), 27);
  }, [theme, colors, lanes, viewWidth, overviewEnd, overviewWindow, overviewOrigin]);
  const w = viewWidth,
    h = top + row * Math.max(lanes.length, 1);
  const [waveformCache] = useState(createWaveformCache);
  const [waveformVersion, redrawWaveforms] = useState(0);
  const waveformRead = useRef<Promise<boolean> | undefined>(undefined);
  const waveformTargets = useMemo(() => {
    const targets = new Map<WaveformRegion, { key: string; request: AudioWaveformWindowRequest }>();
    if (!timeline || !window.desktop.audioWaveformWindow || (!mixState?.audio_stream_v1 && zoom <= 18))
      return targets;
    const scope = JSON.stringify([id, mixState?.session_id]);
    const endBeat = origin + w / zoom;
    lanes.forEach(({ track, regions }, index) => {
      const y = top + index * row;
      if (y + row <= scrollTop || (viewHeight && y >= scrollTop + viewHeight)) return;
      for (const region of regions) {
        const visible = visibleWaveformWindow(region, timeline, origin, endBeat, zoom);
        if (!visible) continue;
        const request = { track_id: track.track_id, region_id: region.region_id, ...visible };
        const key = waveformCacheKey(scope, rev, region.content_sha256 ?? region.source, request, region.vocal_edit);
        targets.set(region, { key, request });
      }
    });
    return targets;
  }, [id, mixState, timeline, zoom, origin, w, lanes, rev, top, row, scrollTop, viewHeight]);
  useLayoutEffect(() => {
    const query = window.desktop.audioWaveformWindow;
    if (!query || !waveformTargets.size) return;
    // The IPC contract has no signal parameter. Invalidate the viewport before
    // paint and never publish results from its replaced or unmounted request.
    const controller = new AbortController();
    const { signal } = controller;
    const fetchWindow = (request: AudioWaveformWindowRequest) => query(id, request);
    async function load() {
      // Keep at most one read in IPC even when a scroll replaces the viewport.
      await waveformRead.current;
      for (const [region, { key, request }] of waveformTargets) {
        if (signal.aborted) return;
        const read = loadWaveformWindow(waveformCache, key, request, region.content_sha256,
          fetchWindow, signal);
        waveformRead.current = read;
        const loaded = await read;
        if (waveformRead.current === read) waveformRead.current = undefined;
        if (loaded && !signal.aborted) redrawWaveforms(version => version + 1);
      }
    }
    const timer = setTimeout(() => void load(), 75);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [id, waveformCache, waveformTargets]);
  const playheadLine = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const line = playheadLine.current;
    if (!line) return;
    const draw = (beat: number) => {
      const x = left + (beat - origin) * zoom;
      line.style.visibility = beat >= origin && x < w + 4 ? "visible" : "hidden";
      line.style.transform = `translateX(${x}px)`;
    };
    draw(playhead.read());
    return playhead.subscribe(draw);
  }, [playhead, left, origin, zoom, w]);
  useLayoutEffect(() => {
    const g = canvas.current?.getContext("2d");
    if (!g) return;
    g.clearRect(0, 0, w, h);
    g.fillStyle = colors["bg-subtle"];
    g.fillRect(0, 0, w, top);
    g.fillStyle = colors.line;
    g.fillRect(0, top - 1, w, 1);
    g.font = "600 11px ui-monospace, SFMono-Regular, Menlo, monospace";
    const rulerTimeline = timeline ?? { bpm: 120, sample_rate: 48000, numerator: 4, denominator: 4 };
    for (const { bar, beat, length } of visibleBarlines(rulerTimeline, origin, origin + (w - left) / zoom)) {
      const barPixels = length * zoom;
      const labelStride = barLabelStride(barPixels);
      const lineStride = barPixels < 5 ? labelStride : 1;
      const x = left + (beat - origin) * zoom;
      if (bar % lineStride === 0) {
        g.fillStyle = colors.barline;
        g.fillRect(Math.round(x), 0, 1, h);
      }
      if (bar % labelStride === 0) {
        g.fillStyle = colors["ink-faint"];
        g.fillText(String(bar + 1), x + 5, 17);
      }
    }
    if (timeline) {
      const a =
          (barBeat(timeline, (rangePreview ?? transport.range)[0] - 1) -
            origin) *
          zoom,
        b =
          (barBeat(timeline, (rangePreview ?? transport.range)[1]) - origin) *
          zoom;
      g.fillStyle = transport.loop ? colors.ink : colors["ink-faint"];
      g.beginPath();
      g.roundRect(a, top - 6, Math.max(4, b - a), 4, 2);
      g.fill();
    }
    if (zoom >= 8) {
      for (let beat = Math.ceil(origin); beat < origin + w / zoom; beat++) {
        g.fillStyle = colors["bg-subtle"];
        g.fillRect((beat - origin) * zoom, top, 1, h - top);
      }
    }
    function grip(right: number, y: number, width: number) {
      if (!g || width < 15) return;
      g.fillStyle = colors["ink-faint"];
      g.fillRect(right - 6, y + 22, 1, 16);
      g.fillRect(right - 3, y + 22, 1, 16);
    }
    lanes.forEach(({ track, clips, regions }, i) => {
      const y = top + i * row;
      g.fillStyle = i % 2 === 0 ? colors["bg-canvas"] : colors["bg-sidebar"];
      g.fillRect(0, y, w, row - 1);
      g.fillStyle = colors["bg-hover"];
      g.fillRect(0, y + row - 1, w, 1);
      g.save();
      g.beginPath();
      g.rect(left, y, w - left, row);
      g.clip();
      for (const source of regions) {
        const r = audioPreview?.track === track.track_id && audioPreview.edit && timeline
          ? previewAudioRegion(source, audioPreview.edit, timeline) : source;
        const x = left + (r.start_beat - origin) * zoom,
          rw = Math.max(4, (r.end_beat - r.start_beat) * zoom);
        g.fillStyle = pick?.region === r.region_id ? colors["line-strong"] : colors.line;
        g.beginPath();
        g.roundRect(x, y + 5, rw, row - 10, 6);
        g.fill();
        g.fillStyle = colors["ink-muted"];
        const target = waveformTargets.get(source);
        drawRegionWaveform(g, r, timeline, target && waveformCache.get(target.key),
          { x, width: rw, center: y + row / 2, height: row - 16, zoom },
          r.offset_samples !== source.offset_samples || r.length_samples !== source.length_samples ? source : undefined);
      }
      for (const c of clips) {
        const x = left + (c.start - origin) * zoom,
          cw = Math.max(6, c.length * zoom - 2),
          selectedClip = c.clip_id === pick?.clip;
        g.fillStyle = colors.tracks[i % colors.tracks.length];
        g.beginPath();
        g.roundRect(x, y + 5, cw, row - 10, 6);
        g.fill();
        g.fillStyle = colors.wash;
        g.beginPath();
        g.roundRect(x, y + 5, cw, 17, [6, 6, 0, 0]);
        g.fill();
        g.font = "600 11px system-ui, sans-serif";
        g.fillStyle = colors.ink;
        g.fillText(track.name, x + 6, y + 17, Math.max(1, cw - 12));
        g.fillStyle = colors.wave;
        for (const n of c.notes) {
          const a = Math.max(0, n.start - c.source_offset),
            b = Math.min(c.length, n.start + n.length - c.source_offset);
          if (b > a)
            g.fillRect(
              x + a * zoom + 1,
              y + row - 10 - (n.pitch % 36) * 0.65,
              Math.max(2, (b - a) * zoom - 1),
              2.5,
            );
        }
        if (selectedClip) {
          g.lineWidth = 1.5;
          g.strokeStyle = colors.ink;
          g.beginPath();
          g.roundRect(x + 0.75, y + 5.75, cw - 1.5, row - 11.5, 6);
          g.stroke();
          g.lineWidth = 1;
        }
        if (selectedClip || hover === c.clip_id) grip(x + cw, y, cw);
      }
      g.restore();
    });
    if (timeline && lockedScopes?.length) {
      function hatch(x: number, right: number, y: number, height: number) {
        if (!g || right <= x) return;
        g.save();
        g.beginPath();
        g.rect(x, y, right - x, height);
        g.clip();
        g.fillStyle = colors.wash;
        g.fillRect(x, y, right - x, height);
        g.strokeStyle = colors.highlight;
        g.beginPath();
        for (let stripe = x - height; stripe < right; stripe += 8) {
          g.moveTo(stripe, y + height);
          g.lineTo(stripe + height, y);
        }
        g.stroke();
        g.restore();
      }
      for (const lock of lockedScopes) {
        const x = Math.max(left, left + (barBeat(timeline, lock.start_bar) - origin) * zoom);
        const right = Math.min(w, left + (barBeat(timeline, lock.end_bar) - origin) * zoom);
        if (lock.target === "all") hatch(x, right, 0, h);
        else lanes.forEach(({ track }, i) => {
          if (track.track_id === lock.target ||
              invariants?.trackRoles[track.track_id]?.toLowerCase() === lock.target.toLowerCase())
            hatch(x, right, top + i * row, row);
        });
      }
    }
    if (preview) {
      const y = top + preview.lane * row;
      const x = left + (preview.start - origin) * zoom;
      const accent = preview.invalid ? colors["warn-ink"] : colors.accent;
      const boxWidth = Math.max(4, preview.length * zoom - 2);
      g.fillStyle = colors.wash;
      g.fillRect(0, y, w, row);
      g.fillStyle = preview.invalid ? colors.wash : colors.highlight;
      g.strokeStyle = accent;
      g.lineWidth = 1.5;
      g.beginPath();
      g.roundRect(x, y + 5, boxWidth, row - 10, 5);
      g.fill();
      if (preview.invalid || preview.kind === "create" || preview.kind === "sample")
        g.setLineDash([5, 3]);
      g.stroke();
      g.setLineDash([]);
      g.lineWidth = 1;
      const label = preview.invalid
        ? "无法放置到此音轨"
        : preview.kind === "resize" || preview.kind === "create"
          ? `${preview.length.toFixed(1)} 拍`
          : (preview.copy ? "复制 → " : "") + coordinate(preview.start);
      g.font = "600 11px system-ui, sans-serif";
      const labelWidth = g.measureText(label).width + 12;
      const badgeX = Math.max(0, Math.min(w - labelWidth, x + 5));
      g.fillStyle = accent;
      g.beginPath();
      g.roundRect(badgeX, y + 9, labelWidth, 19, 4);
      g.fill();
      g.fillStyle = colors["bg-canvas"];
      g.fillText(label, badgeX + 6, y + 22);
    }
  }, [
    theme, colors,
    lanes,
    pick?.clip,
    pick?.region,
    preview,
    audioPreview,
    hover,
    w,
    h,
    zoom,
    waveformCache,
    waveformTargets,
    waveformVersion,
    timeline,
    origin,
    transport.range,
    transport.loop,
    invariants?.trackRoles,
    lockedScopes,
    rangePreview,
  ]);
  function hit(e: {
    clientX: number;
    clientY: number;
    currentTarget: Element;
  }) {
    const bounds = (canvas.current ?? e.currentTarget).getBoundingClientRect();
    const i = Math.floor((e.clientY - bounds.top - top) / row);
    const beat = origin + (e.clientX - bounds.left - left) / zoom;
    const l = lanes[i];
    const c = l?.clips
      .slice()
      .reverse()
      .find((c) => beat >= c.start && beat <= c.start + c.length);
    const r = l?.regions
      .slice()
      .reverse()
      .find((r) => beat >= r.start_beat && beat <= r.end_beat);
    const edge = !!c && (c.start + c.length - beat) * zoom <= Math.min(10, c.length * zoom / 2);
    return { i, l, beat, c, r, edge };
  }
  function dragPreview(
    target: ReturnType<typeof hit>,
    alt: boolean,
  ): DragPreview | undefined {
    const d = drag.current;
    if (!d) return;
    const { i, l, beat } = target;
    if (i === d.lane && Math.abs(beat - d.start) * zoom < 4) return;
    const lane = Math.min(lanes.length - 1, Math.max(0, i));
    const offset = beat - d.start;
    const start = d.clip?.start ?? d.region?.start_beat;
    if (start === undefined) {
      const a = snap(beat),
        b = snap(d.start);
      return {
        kind: "create",
        lane: d.lane,
        start: Math.min(a, b),
        length: a === b ? nextSnapAfter(a) - a : Math.abs(b - a),
        invalid: i !== d.lane,
      };
    }
    const end = d.clip ? start + d.clip.length : d.region!.end_beat;
    if (d.edge) {
      const snappedEnd = snap(end + offset);
      const length =
        (snappedEnd > start ? snappedEnd : nextSnapAfter(start)) - start;
      return { kind: "resize", lane: d.lane, start, length };
    }
    const position = snap(start + offset);
    const length =
      d.region && timeline
        ? secondsBeat(
            timeline,
            beatSeconds(timeline, position) +
              d.region.length_samples / timeline.sample_rate,
          ) - position
        : end - start;
    return {
      kind: "move",
      lane,
      start: position,
      length,
      copy: !!d.clip && alt,
      invalid: !l || l.track.kind !== (d.region ? "audio" : "midi"),
    };
  }
  const [tool, setTool] = useState("铅笔"),
    [menu, setMenu] = useState(""),
    [rename, setRename] = useState("");
  const pointer = useRef<number>(null);
  const ruler = useRef<number | null>(null),
    region = lane?.regions.find((r) => r.region_id === pick?.region);
  const velocityTrack = pick?.explicit && lane?.track.kind === "midi" ? lane.track : undefined;
  const bassTrack = velocityTrack?.sound_binding &&
    (invariants?.trackRoles[velocityTrack.track_id] === "bass" ||
      /bass|贝[斯司]/iu.test(velocityTrack.name + " " + velocityTrack.sound_binding.preset_id)) ? velocityTrack : undefined;
  const comparisonTrackIndex = lanes.findIndex(row => row.track.track_id === bassComparison?.track_id);
  const comparisonRevisionCurrent = bassComparison?.revision === rev;
  const bassComparisonCurrent = !!bassComparison && comparisonRevisionCurrent &&
    bassComparison.track_id === bassTrack?.track_id &&
    bassComparison.start_bar === transport.range[0] - 1 && bassComparison.end_bar === transport.range[1];
  const mixResult = optimization.result;
  const mixDraft = mixResult?.state === "ACTIVE" ? mixResult.txn_id : undefined;
  const focus = pick?.explicit ? pick.track : undefined;
  const targets = multiTracks.length ? multiTracks : focus ? [focus] : [];
  const chorus = invariants?.sections.find(s => s.role === "chorus" ||
    (/副歌|chorus|refrain/i.test(s.name) && !/预副歌|pre.?chorus/i.test(s.name)))
    ?? (rangeChosen ? { name: "选区", start_bar: transport.range[0] - 1, end_bar: transport.range[1] } : undefined);
  const [monoMix, setMonoMix] = useState(false);
  const [loopMix, setLoopMix] = useState(false);
  const context = useRef<AudioContext | null>(null);
  const matchNode = useRef<GainNode | null>(null);
  const [aligned, setAligned] = useState(true);
  const [expired, setExpired] = useState<string[]>([]);
  const [switching, setSwitching] = useState(false);
  const stereo = playback?.stereoUrl ?? playback?.url;
  const side = playback?.mixSide;
  const currentMix = !!side && !!mixResult && stereo === (side === "before" ? mixResult.before_audio : mixResult.after_audio);
  const current = playback && (side ? currentMix : (
    playback.revision === rev &&
    playback.range === transport.range.join("-") &&
    playback.trackId === scopeTrack &&
    (!playback.comparisonId || bassComparisonCurrent)));
  useEffect(() => {
    if (mixDraft) {
      setAligned(true);
      setMonoMix(false);
      setLoopMix(false);
    }
  }, [mixDraft]);
  useEffect(() => {
    setExpired([]);
    if (!side || currentMix) return;
    const url = side === "before" ? mixResult?.before_audio : mixResult?.after_audio;
    if (url && mixDraft && playback.mixDraft === mixDraft && mixResult && timeline) {
      // A new range starts at its own origin. A reissued URL keeps the playhead.
      const seconds = (mixResult.start_samples ?? 0) / timeline.sample_rate;
      const sameRange = seconds === playback.seconds && playback.mixEnd === mixResult.end_samples &&
        !!mixResult.loop === (playback.range === "选段");
      const seekTo = sameRange ? audio.current?.currentTime : 0;
      const stayPaused = audio.current?.paused;
      audio.current?.pause();
      setPlaying(false);
      setPlayback({ ...playback, url, seconds, mixEnd: mixResult.end_samples, range: mixResult.loop ? "选段" : "全曲", seekTo, stayPaused });
    } else clearPlayback();
  }, [mixResult?.before_audio, mixResult?.after_audio]);

  function clearPlayback() {
    const el = audio.current;
    if (el) {
      el.pause();
      stopPosition(el);
    } else setPlaying(false);
    setPlayback(undefined);
  }
  useEffect(() => window.desktop.onSoundsChanged(task => {
    if (task !== id) return;
    clearPlayback();
    setBassComparison(undefined);
  }), [id, playback]);
  function markExpired(url: string) {
    setExpired(prev => prev.includes(url) ? prev : [...prev, url]);
    if (url === playback?.url) clearPlayback();
  }
  useEffect(() => {
    if (!mixer || !mixResult || mixResult.state === "UNCHANGED") return;
    let live = true;
    function check() {
      for (const url of new Set([mixResult?.before_audio, mixResult?.after_audio])) {
        if (!url || expired.includes(url)) continue;
        void window.desktop.previewStatus(id, url).then(status => {
          if (live && status === "preview_expired") markExpired(url);
        }).catch(() => {}); // A transient IPC failure does not imply expiry.
      }
    }
    check();
    const timer = window.setInterval(check, 15000);
    return () => { live = false; clearInterval(timer); };
  }, [id, mixer, mixResult, playback?.url, expired]);

  async function switchPreview(nextSide?: MixSide) {
    const source = nextSide ? (nextSide === "before" ? mixResult?.before_audio : mixResult?.after_audio) : stereo;
    if (!source || !timeline || rendering || switching) return;
    const player = audio.current;
    setSwitching(true);
    try {
      if (nextSide) {
        context.current ??= new AudioContext();
        await context.current.resume();
      }
      const mono = !nextSide && !playback?.stereoUrl;
      const next = mono ? await window.desktop.monoCheck(id, source)
        : { status: await window.desktop.previewStatus(id, source), url: source };
      if (!alive.current || audio.current !== player) return;
      if (next.status === "preview_expired") {
        markExpired(source);
        if (!nextSide) setError("试听已过期，请重新试听。");
        return;
      }
      if (nextSide && player && playback?.url === next.url) {
        if (player.paused) await player.play();
        else player.pause();
        return;
      }
      const keep = !nextSide || currentMix;
      const waiting = player && player.readyState < 1;
      const seekTo = keep ? waiting ? playback?.seekTo : player?.currentTime : 0;
      const stayPaused = keep && (waiting ? playback?.stayPaused : player?.paused);
      const base = nextSide ? { mixSide: nextSide, mixDraft, mixEnd: mixResult!.end_samples, timeline,
        seconds: (mixResult!.start_samples ?? 0) / timeline.sample_rate,
        range: mixResult!.loop ? "选段" : "全曲", revision: mixResult!.revision } : playback!;
      if (playback?.url !== next.url) {
        player?.pause();
        setPlaying(false);
      }
      setPlayback({ ...base, url: next.url, stereoUrl: mono ? source : undefined, seekTo, stayPaused });
    } catch (error) {
      if (alive.current) audioFailure(error);
    } finally {
      if (alive.current) setSwitching(false);
    }
  }
  const auditionMatch = bassComparison?.loudness?.match;
  const gainDb = matchLoudness && auditionMatch && playback?.comparisonId === bassComparison?.candidate_id && playback?.variant
    ? (playback.variant === "original" ? auditionMatch.original_gain_db : auditionMatch.candidate_gain_db)
    : 0;
  useEffect(() => () => { void context.current?.close(); }, []);
  useLayoutEffect(() => {
    const el = audio.current, ctx = context.current;
    if (!el || !side || !ctx) return;
    const input = ctx.createMediaElementSource(el);
    const gain = ctx.createGain();
    input.connect(gain).connect(ctx.destination);
    matchNode.current = gain;
    return () => {
      input.disconnect();
      gain.disconnect();
      matchNode.current = null;
    };
  }, [side, playback?.url]);
  useLayoutEffect(() => {
    const gain = matchNode.current;
    if (gain && currentMix) {
      // The Web Audio speakers matrix averages stereo to (L + R) / 2 at one channel.
      gain.channelCountMode = "explicit";
      gain.channelInterpretation = "speakers";
      gain.channelCount = monoMix ? 1 : 2;
      gain.gain.value = volume * matchGain(mixResult, side, aligned);
    } else if (audio.current) audio.current.volume = volume * 10 ** (gainDb / 20);
  }, [volume, gainDb, playback?.url, currentMix, mixResult, side, aligned, monoMix]);
  function updatePosition(el: HTMLAudioElement) {
    if (!playback || audio.current !== el) return;
    const beat = playbackBeat(playback, el.currentTime);
    const duration = Number.isFinite(el.duration) ? el.duration : 0;
    manualHead.current = false;
    playhead.move(beat);
    playhead.show(beat, el.currentTime, duration);
    setPlaybackDuration(duration);
    if (el.paused) setParkedHead(beat);
  }
  function stopPosition(el: HTMLAudioElement, ended = false) {
    if (audio.current !== el) return;
    // A queued pause must preserve a manual location set after requesting it.
    if ((!ended && manualHead.current) || el.readyState < 1)
      playhead.show(playhead.read(), el.currentTime, Number.isFinite(el.duration) ? el.duration : 0);
    else updatePosition(el);
    setParkedHead(playhead.read());
    setPlaying(false);
  }
  function seekAudio(time: number) {
    const el = audio.current;
    if (!el) return;
    el.currentTime = time;
    updatePosition(el);
  }
  function readHead() {
    const el = audio.current;
    return playback && el && el.readyState >= 1 && !manualHead.current
      ? playbackBeat(playback, el.currentTime)
      : playhead.read();
  }
  const vocalEditOpenDisabled = busy || rendering || !!vocalTarget || suspendPlayback;
  function openVocalEditor(trackId: string, regionId: string) {
    if (!vocalEditingAvailable || vocalEditOpenDisabled) return;
    audio.current?.pause();
    closeMoreMenu();
    setPopover(undefined);
    setMenu("");
    setClipMenu(undefined);
    setPick({ explicit: true, track: trackId, region: regionId });
    setEditing(false);
    onOpenVocalEditor({ trackId, regionId });
  }
  function locateVocalAudition(trackId: string, region: Lane["regions"][number]) {
    const index = lanes.findIndex(lane => lane.track.track_id === trackId);
    if (index === -1 || !timeline) return;
    clearPlayback();
    setSelectedOnly(false);
    setMultiTracks([]);
    setMultiAnchor(undefined);
    setAuditionRange(itemRange(region.start_beat, region.end_beat));
    selectTimelineTrack(index, { region: region.region_id });
    locateTimelineBeat(region.start_beat);
    requestAnimationFrame(() => canvas.current?.focus({ preventScroll: true }));
  }
  function openVocalRecording(trigger: HTMLButtonElement, track?: Track) {
    if (!recordingAvailable || !timeline || busy || rendering || vocalTarget || vocalEditRegion || vocalRecordingBlocked) return;
    const head = readHead();
    const startBeat = Number.isFinite(head) ? Math.max(0, head) : 0;
    const endBeat = Math.max(0, ...lanes.filter(lane => lane.track.track_id !== track?.track_id).flatMap(lane => [
      ...lane.clips.map(clip => clip.start + clip.length), ...lane.regions.map(region => region.end_beat),
    ]));
    const endBar = barAt(timeline, endBeat);
    const backingEndBar = endBeat > startBeat ? endBar + Number(barBeat(timeline, endBar) < endBeat) : undefined;
    audio.current?.pause();
    referenceAudio.current?.pause();
    referenceStemAudio.current?.pause();
    closeMoreMenu();
    setPopover(undefined);
    setMenu("");
    setClipMenu(undefined);
    vocalTrigger.current = trigger;
    onOpenVocalRecording();
    setVocalTarget({ trackId: track?.track_id ?? null, name: track?.name ?? "人声", revision: rev, timeline, startBeat, backingEndBar });
  }
  function closeVocalRecording() {
    setVocalTarget(undefined);
    requestAnimationFrame(() => {
      if (vocalTrigger.current?.isConnected) vocalTrigger.current.focus();
      else canvas.current?.focus();
    });
  }
  useLayoutEffect(() => {
    if (!playback) return;
    const time = playback.seekTo ?? 0;
    const beat = playbackBeat(playback, time);
    manualHead.current = false;
    playhead.move(beat);
    playhead.show(beat, time, 0);
    setParkedHead(beat);
    setPlaybackDuration(0);
    setPlaying(false);
  }, [playback?.url, playhead]);
  useLayoutEffect(() => {
    if (!playing || !playback) return;
    const el = audio.current;
    if (!el) return;
    let nextDisplay = 0;
    const tick = (now: number) => {
      if (audio.current !== el) return;
      frame = requestAnimationFrame(tick);
      if (el.paused || el.ended) return;
      const beat = playbackBeat(playback, el.currentTime);
      manualHead.current = false;
      playhead.move(beat);
      if (now >= nextDisplay) {
        playhead.show(beat, el.currentTime, Number.isFinite(el.duration) ? el.duration : 0);
        nextDisplay = now + 100;
      }
    };
    let frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, playback]);
  useEffect(() => {
    if (!playRequest || !timeline || rendering || busy || suspendWorkbenchPlayback) return;
    onPlayRequestHandled();
    if (rev !== playRequest.revision) {
      setError("工程已更新，请重新试听当前版本。");
      return;
    }
    audio.current?.pause();
    setSelectedOnly(false);
    const range: [number, number] = [1, playRequest.bars];
    setAuditionRange(range, false);
    void renderRange(false, undefined, range, playRequest.revision);
  }, [playRequest, timeline, rendering, busy, rev, suspendWorkbenchPlayback]);
  async function togglePlay() {
    if (suspendWorkbenchPlayback) return;
    if (playing) {
      audio.current?.pause();
      return;
    }
    if (current && audio.current) {
      const player = audio.current;
      if (side || playback.stereoUrl) {
        try {
          const status = await window.desktop.previewStatus(id, playback.url);
          if (player !== audio.current) return;
          if (status === "preview_expired") {
            markExpired(playback.url);
            setError("试听已过期，请重新试听。");
            return;
          }
        } catch (error) { audioFailure(error); return; }
      }
      await player.play().catch(audioFailure);
      return;
    }
    if (!rendering) {
      if (selectedOnly && !scopeTrack) return;
      await renderRange(false, scopeTrack, undefined, undefined, manualHead.current ? playhead.read() : undefined);
    }
  }
  function auditionTrack(trackId: string, range?: [number, number]) {
    if (renderLock.current || suspendWorkbenchPlayback) return;
    audio.current?.pause();
    if (pick?.track !== trackId) {
      choose(trackId);
      setEditing(false);
    }
    void renderRange(false, trackId, range);
  }
  function cancelGesture() {
    const captured = pointer.current;
    pointer.current = null;
    drag.current = null;
    audioGesture.current = null;
    ruler.current = null;
    setPreview(undefined);
    setAudioPreview(undefined);
    setRangePreview(undefined);
    const el = canvas.current;
    if (el) {
      el.style.cursor = "";
      if (captured !== null && el.hasPointerCapture(captured))
        el.releasePointerCapture(captured);
    }
  }
  useLayoutEffect(() => {
    if (audioGesture.current) cancelGesture();
  }, [id, mixState?.session_id, rev, zoom, busy, trimAndSlip, envelopeEnabled]);

  function crossfadeEdit({ left, right, length }: AudioCrossfade): AudioEnvelopeEdit {
    return { crossfade: { left_region_id: left.region_id, right_region_id: right.region_id, length_samples: length } };
  }

  function selectAudioClip(track: string, region: WaveformRegion) {
    setPick({ explicit: true, track, region: region.region_id });
    setEditing(false);
  }

  function beginAudioGesture(event: ReactPointerEvent, track: string, region: WaveformRegion,
    handle: { kind: AudioClipHandle } | { kind: "crossfade"; pair: AudioCrossfade }) {
    const el = canvas.current;
    if (!el || !timeline || locked.current || pointer.current !== null || event.button !== 0) return;
    event.preventDefault();
    if (handle.kind === "crossfade" && (!handle.pair.enabled || handle.pair.applied)) return;
    el.focus({ preventScroll: true });
    el.style.cursor = "";
    el.setPointerCapture(event.pointerId);
    pointer.current = event.pointerId;
    audioGesture.current = {
      ...handle, track, region, revision: rev, beat: hit(event).beat, x: event.clientX, y: event.clientY,
    };
    selectAudioClip(track, region);
    setAudioPreview({
      track, region: region.region_id, kind: handle.kind,
      edit: handle.kind === "crossfade" ? crossfadeEdit(handle.pair) : undefined,
    });
  }

  function clipHandleEdit(region: WaveformRegion, kind: AudioClipHandle, delta: number, projectRate: number):
    AudioClipEdit | undefined {
    const region_id = region.region_id;
    if (kind === "gain") {
      const current = region.gain_db ?? 0;
      const gain_db = audioGainForDrag(current, delta);
      return gain_db === current ? undefined : { region_id, gain_db };
    }
    if (kind === "fade-in" || kind === "fade-out") {
      const field = kind === "fade-in" ? "fade_in_samples" : "fade_out_samples";
      const value = audioFadeForDrag(region, kind, delta);
      return value === (region[field] ?? 0) ? undefined : { region_id, [field]: value };
    }
    return audioCropForDrag(region, kind, delta, projectRate);
  }

  function audioPointerEdit(gesture: AudioGesture, point: { beat: number; clientX: number; clientY: number }) {
    if (!timeline) return;
    const { kind, region } = gesture;
    if (kind === "crossfade") return crossfadeEdit(gesture.pair);
    const rate = timeline.sample_rate;
    if (kind === "gain") {
      const delta = gesture.y - point.clientY;
      return Math.abs(delta) < 3 ? undefined : clipHandleEdit(region, kind, delta, rate);
    }
    if (Math.abs(point.clientX - gesture.x) < 3) return;
    const beatDelta = point.beat - gesture.beat;
    const samples = (beat: number) => Math.round(rate * (beat < 0
      ? beat * 60 / (timeline.tempo_map?.[0]?.bpm ?? timeline.bpm)
      : beatSeconds(timeline, beat)));
    if (kind === "slip") return clipHandleEdit(region, kind, samples(point.beat) - samples(gesture.beat), rate);
    const anchor = kind === "trim-left" ? region.position_samples : kind === "trim-right" ? audioEnd(region) :
      kind === "fade-in" ? region.position_samples + (region.fade_in_samples ?? 0)
        : audioEnd(region) - (region.fade_out_samples ?? 0);
    const beat = secondsBeat(timeline, anchor / rate) + beatDelta;
    const delta = samples(kind === "trim-left" || kind === "trim-right" ? snap(beat) : beat) - anchor;
    return clipHandleEdit(region, kind, kind === "fade-out" ? -delta : delta, rate);
  }

  function commitAudioClip(track: string, revision: number, edit: AudioClipEdit | undefined) {
    if (!edit || !trimAndSlip) return;
    if ("op" in edit) {
      void commit(track, [edit], "apply", revision);
    } else if (envelopeEnabled) {
      const payload = edit.crossfade ? { crossfade: {
        left_region_id: edit.crossfade.left_region_id, right_region_id: edit.crossfade.right_region_id,
      } } : edit;
      void act(() => window.desktop.edit(id, track, "audio_envelope", payload, revision));
    }
  }

  function audioHandleKey(event: ReactKeyboardEvent, track: string, region: WaveformRegion,
    kind: keyof typeof audioHandleLabels) {
    if (!timeline || locked.current || pointer.current !== null || event.altKey || event.ctrlKey || event.metaKey) return;
    const positive = kind === "gain" ? "ArrowUp" : "ArrowRight";
    const negative = kind === "gain" ? "ArrowDown" : "ArrowLeft";
    if (event.key !== positive && event.key !== negative) return;
    event.preventDefault();
    const rate = timeline.sample_rate;
    const step = kind === "gain" ? 2 : Math.max(1, Math.round(rate / 100));
    const delta = (event.key === positive ? 1 : -1) * (event.shiftKey ? 10 : 1) * step;
    selectAudioClip(track, region);
    commitAudioClip(track, rev, clipHandleEdit(region, kind, kind === "fade-out" ? -delta : delta, rate));
  }

  function sampleX(sample: number, time: Summary["timeline"]) {
    return left + (secondsBeat(time, sample / time.sample_rate) - origin) * zoom;
  }

  function renderAudioClipControls(track: string, source: WaveformRegion, time: Summary["timeline"]) {
    const preview = audioPreview?.track === track ? audioPreview : undefined;
    const region = preview?.edit ? previewAudioRegion(source, preview.edit, time) : source;
    const x = left + (region.start_beat - origin) * zoom;
    const clipWidth = Math.max(4, (region.end_beat - region.start_beat) * zoom);
    if (x >= w || x + clipWidth <= 0) return null;
    const gain = region.gain_db ?? 0;
    const gainX = (Math.max(x, 0) + Math.min(x + clipWidth, w)) / 2 - x;
    const fadeIn = region.fade_in_samples ?? 0, fadeOut = region.fade_out_samples ?? 0;
    const active = preview?.region === region.region_id ? preview.kind : undefined;
    const handle = (kind: keyof typeof audioHandleLabels) => {
      const label = audioHandleLabels[kind];
      return <button
        type="button"
        className={`audio-clip-handle audio-clip-${kind}`}
        data-testid={`audio-clip-${kind}`}
        aria-label={label}
        aria-description={kind === "gain" ? formatClipGain(gain) : undefined}
        aria-keyshortcuts={kind === "gain" ? "ArrowUp ArrowDown" : "ArrowLeft ArrowRight"}
        title={kind === "gain" ? `${label} ${formatClipGain(gain)}` : label}
        disabled={busy}
        style={kind === "gain" ? { left: gainX } : undefined}
        onPointerDown={e => beginAudioGesture(e, track, source, { kind: e.altKey ? "slip" : kind })}
        onKeyDown={e => audioHandleKey(e, track, source, kind)}
      />;
    };
    return <div
      key={region.region_id}
      className="audio-clip-controls"
      data-region-id={region.region_id}
      data-selected={pick?.region === region.region_id || undefined}
      data-active={active}
      style={{ left: x, width: clipWidth }}
      onDoubleClick={() => openVocalEditor(track, source.region_id)}
    >
      {handle("trim-left")}
      {handle("trim-right")}
      {envelopeEnabled && <>
        {fadeIn > 0 && <span className="audio-clip-fade-curve" aria-hidden="true" style={{
          width: Math.min(clipWidth, sampleX(region.position_samples + fadeIn, time) - x),
        }} />}
        {fadeOut > 0 && <span className="audio-clip-fade-curve is-outgoing" aria-hidden="true" style={{
          width: Math.min(clipWidth, sampleX(audioEnd(region), time) - sampleX(audioEnd(region) - fadeOut, time)),
        }} />}
        {handle("fade-in")}
        {handle("fade-out")}
        <span className="audio-clip-gain-line" aria-hidden="true" />
        {handle("gain")}
        {active === "gain" && <span className="audio-clip-gain-badge" data-testid="audio-clip-gain-badge"
          style={{ left: Math.max(28, Math.min(w - 28, x + gainX)) - x }}>{formatClipGain(gain)}</span>}
      </>}
    </div>;
  }

  function renderAudioCrossfade(track: string, pair: AudioCrossfade, time: Summary["timeline"]) {
    const { left, right, applied, enabled } = pair;
    const edit = audioPreview?.track === track ? audioPreview.edit : undefined;
    if (edit && "op" in edit && edit.length_samples !== undefined &&
      (edit.region_id === left.region_id || edit.region_id === right.region_id)) return null;
    const x = Math.max(0, sampleX(right.position_samples, time));
    const end = Math.min(w, sampleX(audioEnd(left), time));
    if (x >= end) return null;
    const crossfade = edit && !("op" in edit) ? edit.crossfade : undefined;
    const active = crossfade?.left_region_id === left.region_id && crossfade.right_region_id === right.region_id;
    const disabled = busy || !enabled || applied;
    return <div key={JSON.stringify([left.region_id, right.region_id])} className="audio-clip-overlap"
      data-active={active || undefined} data-applied={applied || undefined} style={{ left: x, width: end - x }}>
      <button
        type="button"
        className="audio-clip-handle audio-clip-crossfade"
        data-testid="audio-clip-crossfade"
        data-left-region-id={left.region_id}
        data-right-region-id={right.region_id}
        aria-label="互补交叉淡化"
        aria-disabled={disabled || undefined}
        tabIndex={disabled ? -1 : undefined}
        title={applied ? "已应用互补交叉淡化" : enabled ? "对重叠区应用互补交叉淡化" : "另一端的淡化占用了重叠区"}
        onPointerDown={e => beginAudioGesture(e, track, left, { kind: "crossfade", pair })}
        onClick={e => {
          if (e.detail !== 0 || disabled || pointer.current !== null) return;
          selectAudioClip(track, left);
          commitAudioClip(track, rev, crossfadeEdit(pair));
        }}
      >×</button>
    </div>;
  }
  async function act(fn: () => Promise<unknown>) {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      if (alive.current) {
        setError(String(e).includes("locked_scope") ? "修改涉及锁定范围，已保留原设置。" : String(e));
        await refresh().catch(() => {});
      }
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  useEffect(() => {
    if (playback?.comparisonId && !bassComparisonCurrent) audio.current?.pause();
  }, [bassComparisonCurrent, playback?.comparisonId]);
  useEffect(() => {
    if (!bassComparison || bassAutoplayId.current !== bassComparison.candidate_id) return;
    bassAutoplayId.current = undefined;
    if (bassComparisonCurrent) playBassVersion(bassComparison, "candidate");
  }, [bassComparison, bassComparisonCurrent]);
  function playBassVersion(comparison: BassComparison, variant: "original" | "candidate", note?: AuditionNote) {
    if (!timeline) return;
    const url = variant === "original" ? comparison.originalUrl : comparison.candidateUrl;
    if (playback?.url === url) {
      if (note && audio.current) {
        audio.current.pause();
        seekAudio(note.offset);
      }
      return;
    }
    const keepPosition = playback?.comparisonId === comparison.candidate_id;
    const seekTo = note?.offset ?? (keepPosition ? audio.current?.currentTime : undefined);
    const stayPaused = !!note || (keepPosition && (audio.current?.paused ?? !playing));
    audio.current?.pause();
    setSelectedOnly(false);
    setPlayback({
      url, timeline, revision: comparison.revision,
      comparisonId: comparison.candidate_id, variant, seekTo, stayPaused,
      range: [comparison.start_bar + 1, comparison.end_bar].join("-"),
      seconds: beatSeconds(timeline, barBeat(timeline, comparison.start_bar)),
    });
  }
  function captureBassPoint() {
    const el = audio.current;
    if (!bassComparisonCurrent || !bassComparison || playback?.comparisonId !== bassComparison.candidate_id ||
        !playback.variant || !el || el.readyState < 1 || !Number.isFinite(el.currentTime)) return;
    el.pause();
    return auditionPoint(bassComparison, playback.variant, playback.timeline, el.currentTime);
  }
  function locateBassNote(note: AuditionNote) {
    const index = lanes.findIndex(row => row.track.track_id === note.trackId);
    if (index >= 0) {
      setError("");
      selectTimelineTrack(index);
    } else if (note.trackId) setError("批注对应的音轨已不存在。已定位批注时间。");
    if (bassComparisonCurrent && bassComparison?.candidate_id === note.candidateId) {
      playBassVersion(bassComparison, note.variant, note);
    } else {
      audio.current?.pause();
    }
    locateTimelineBeat(note.beat);
  }
  function restoreComparisonScope() {
    if (!timeline || !bassComparison || comparisonTrackIndex < 0) return;
    const { start_bar, end_bar } = bassComparison;
    setError("");
    selectTimelineTrack(comparisonTrackIndex);
    setAuditionRange([start_bar + 1, end_bar]);
    locateTimelineBeat(barBeat(timeline, start_bar));
    if (!comparisonRevisionCurrent) setPopover("bass");
  }
  function closeBassComparison(comparison: BassComparison) {
    if (playback?.comparisonId === comparison.candidate_id) {
      clearPlayback();
    }
    setBassComparison(undefined);
    if (bassCandidateId.current === comparison.candidate_id) bassCandidateId.current = undefined;
    void window.desktop.discardBassPreview(id, comparison.candidate_id).catch(() => {});
  }
  async function generateBassPreview(chords: string[], reference?: ReferenceHarmonyChoice) {
    if (!bassTrack || !timeline || renderLock.current || busy) return;
    const [first, last] = transport.range;
    if (bassComparison) closeBassComparison(bassComparison);
    renderLock.current = true;
    audio.current?.pause();
    setRendering(true);
    setError("");
    setBassStatus("");
    setPopover(undefined);
    try {
      const result = await window.desktop.previewBass(id, bassTrack.track_id, first - 1, last, chords, rev, reference);
      if (!alive.current) {
        void window.desktop.discardBassPreview(id, result.candidate_id).catch(() => {});
        return;
      }
      bassCandidateId.current = result.candidate_id;
      bassAutoplayId.current = result.candidate_id;
      setBassComparison({ ...result, trackName: bassTrack.name });
    } catch (cause) {
      if (!alive.current) return;
      const message = String(cause);
      if (message.includes("bass_preview_requires_chords")) {
        setError("工程的曲式和弦未覆盖选区。可在「重编贝斯」中填写和弦。");
        setPopover("bass");
      } else if (/bass_preview_reference_changed|reference_bundle_not_found/.test(message)) {
        setError("参考资产已更新，请重新选择当前版本。");
        setPopover("bass");
      } else if (message.includes("bass_preview_reference_bars_unavailable")) {
        setError("参考区间有小节缺少可用和弦。请选择其他起始小节，或手填和弦。");
        setPopover("bass");
      } else if (message.includes("render_cancelled")) {
        setBassStatus("已取消生成候选");
      } else if (message.includes("invalid_chord_symbol") || message.includes("invalid_bass_preview_range")) {
        setError("请检查和弦写法或缩小选区。");
        setPopover("bass");
      } else if (message.includes("bass_preview_track_inaudible")) {
        setError("请让贝斯轨在主混音中可听，再生成候选。");
      } else if (message.includes("bass_preview_range_unsupported")) {
        setError("请选择固定拍号、24 秒以内的贝斯选区。");
      } else if (message.includes("empty_range_candidate")) {
        setError("当前和弦和选区没有生成可用音符。可以调整和弦或缩小选区。");
      } else setError(message);
    } finally {
      renderLock.current = false;
      if (alive.current) setRendering(false);
    }
  }
  function applyBassComparison() {
    if (!bassComparison || !bassComparisonCurrent) return;
    const comparison = bassComparison;
    audio.current?.pause();
    void act(async () => {
      const result = await window.desktop.applyBassPreview(id, comparison.candidate_id).catch((cause: unknown) => {
        const message = String(cause);
        if (/bass_preview_reference_changed|reference_bundle_not_found|bass_preview_reference_bars_unavailable/.test(message)) {
          if (alive.current) {
            closeBassComparison(comparison);
            setPopover("bass");
          }
          throw Error("参考资产已更新，请重新生成候选。");
        }
        if (message.includes("locked_scope_violation")) throw Error("目标贝斯区间有锁定，可继续比较。");
        if (/bass_preview_expired|stale_expected_revision/.test(message)) throw Error("工程已更新，请重新生成候选。");
        throw cause;
      });
      if (!alive.current) return;
      closeBassComparison(comparison);
      setBassApplied({ trackId: comparison.track_id, revision: result.revision });
      setBassStatus(`已应用「${comparison.trackName}」· ${barSpan(comparison.start_bar, comparison.end_bar)}`);
    });
  }
  const comparisonReference = bassComparison?.reference_harmony;
  function adjustSelectedVelocity(delta: number) {
    if (!velocityTrack || !Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 126) return;
    const [first, last] = transport.range;
    setVelocityStatus("");
    void act(async () => {
      const result = await window.desktop.adjustVelocity(id, velocityTrack.track_id, first - 1, last, delta, rev)
        .catch((cause: unknown) => {
          const message = String(cause);
          if (message.includes("locked_scope_violation")) throw Error("选中的乐器轨在这个范围内有锁定区间。");
          if (message.includes("stale_expected_revision")) throw Error("工程已更新，核对区间后可以重新应用。");
          if (message.includes("velocity_range_too_large")) throw Error("音符太多，请缩小小节范围。");
          throw cause;
        });
      if (!alive.current) return;
      const changed = result.notes_changed ? `已调整 ${result.notes_changed} 个音符` : "力度无变化";
      const skipped = result.boundary_notes_skipped ? ` · 保留 ${result.boundary_notes_skipped} 个跨界音符` : "";
      const clamped = result.notes_clamped ? ` · ${result.notes_clamped} 个音符触及力度上限或下限` : "";
      setVelocityStatus(`「${velocityTrack.name}」· ${barSpan(first - 1, last)} · ${changed}${skipped}${clamped}`);
      setPopover(undefined);
    });
  }
  const [samples, setSamples] = useState<SampleProgress[]>([]);
  useEffect(() => window.desktop.onSampleProgress((taskId, item) => {
    if (taskId === id) setSamples(previous => [...previous.slice(0, item.index - 1), item]);
  }), [id]);
  function importSample(track: string | null, beat: number, files?: File[]) {
    if (!timeline) return setError("正在载入工程，请等时间线就绪后再拖入采样。");
    void act(async () => {
      setSamples([]);
      const result = await importArrangementSample(mixState, id, track, beat, rev, files);
      if (result && alive.current)
        setPick({ explicit: true, track: result.track_id, region: result.region_id });
    });
  }
  const discardMidiRequest = useCallback(() => {
    const request = midiRequest.current;
    midiRequest.current = null;
    if (!request) return Promise.resolve();
    return request.then(draft =>
      draft ? window.desktop.discardMidi(id, draft.preview.staged_ref) : undefined, () => {});
  }, [id]);
  useEffect(() => () => { void discardMidiRequest().catch(() => {}); }, [discardMidiRequest]);
  function restoreMidiFocus() {
    requestAnimationFrame(() => {
      if (midiRequest.current) return;
      const trigger = midiTrigger.current;
      if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus();
      else canvas.current?.focus();
    });
  }
  async function openMidi(trigger: HTMLElement | null, file?: File) {
    if (locked.current || midiRequest.current) return;
    midiTrigger.current = trigger;
    setMidiOpening(true);
    setError("");
    const request = file ? window.desktop.dropMidi(id, file) : window.desktop.pickMidi(id);
    midiRequest.current = request;
    let draft: MidiImportDraft | null = null;
    try {
      draft = await request;
      if (midiRequest.current !== request || !draft) return;
      setPopover(undefined);
      setMenu("");
      setClipMenu(undefined);
      setMidiDraft(draft);
    } catch (cause) {
      if (midiRequest.current === request) setError(midiImportError(cause));
    } finally {
      if (midiRequest.current === request) {
        setMidiOpening(false);
        if (!draft) {
          midiRequest.current = null;
          restoreMidiFocus();
        }
      }
    }
  }
  function closeMidi() {
    void discardMidiRequest().catch(cause => { if (alive.current) setError(midiImportError(cause)); });
    setMidiDraft(undefined);
  }
  // A frame requested during import can run before React removes the modal,
  // while the toolbar is still inert. Restore focus after the DOM commit.
  useLayoutEffect(() => {
    if (!midiDraft && midiTrigger.current) restoreMidiFocus();
  }, [midiDraft]);
  async function midiImported(result: MidiImportResult) {
    await refresh().catch(cause => { if (alive.current) setError(midiImportError(cause)); });
    if (!alive.current) return;
    setEditing(false);
    if (result.track_ids[0]) setPick({ track: result.track_ids[0] });
    setFitImported(true);
    closeMidi();
  }
  function stepHistory(action: "undo" | "redo") {
    const track = history?.[action];
    const group = history?.[action === "undo" ? "undo_group_id" : "redo_group_id"];
    if (!busy && (track || group)) void commit(track ?? "", [], action, rev, group ?? undefined);
  }
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if (arrangerRef.current?.closest("[inert]")) return;
      const target =
        e.target instanceof Element ? e.target : document.activeElement;
      const vocalEditorFocused = target?.closest(".vocal-editor");
      if (target?.closest(".project-sidebar,.window-bar")) return;
      if (
        e.key === "Escape" &&
        !e.isComposing &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open],.sound-browser")
      ) {
        const navigating =
          overviewDrag.current ||
          drag.current ||
          audioGesture.current ||
          ruler.current !== null ||
          headerDrag.current;
        if (navigating || clipMenu || popover || menu) {
          cancelGesture();
          overviewDrag.current = null;
          setClipMenu(undefined);
          setMenu("");
          setPopover(undefined);
          headerDrag.current = null;
          setHeaderTarget(undefined);
          e.preventDefault();
          return;
        }
      }
      if (
        e.isComposing ||
        e.defaultPrevented ||
        e.keyCode === 229 ||
        document.querySelector("dialog[open]") ||
        target?.closest(".sound-browser,.reference-setup,.mixer-panel,.vocal-record-bar") ||
        (!vocalEditorFocused && target?.closest("input,textarea,select")) ||
        target?.closest<HTMLElement>("[contenteditable]")?.isContentEditable
      )
        return;
      if (
        clipMenu ||
        menu ||
        popover ||
        document.querySelector("details.thread-menu[open]")
      )
        return;
      const key = e.key.toLowerCase();
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        (key === "z" || (key === "y" && !e.shiftKey)) &&
        !document.querySelector(":popover-open")
      ) {
        e.preventDefault();
        if (!e.repeat) stepHistory(key === "y" || e.shiftKey ? "redo" : "undo");
        return;
      }
      if (vocalEditorFocused) return;
      if (e.code === "Space" && !target?.closest("button,summary")) {
        e.preventDefault();
        if (!e.repeat) void togglePlay();
      }
      if (editing) return;
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        ["v", "b"].includes(e.key.toLowerCase())
      ) {
        e.preventDefault();
        setTool(e.key.toLowerCase() === "v" ? "选择" : "铅笔");
      }
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        lane &&
        (clip || region)
      ) {
        e.preventDefault();
        if (!e.repeat)
          void commit(lane.track.track_id, [
            clip
              ? { op: "clip_delete", clip_id: clip.clip_id }
              : { op: "audio_delete", region_id: region!.region_id },
          ]);
      }
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "d" &&
        lane &&
        clip
      ) {
        e.preventDefault();
        if (!e.repeat)
          void commit(lane.track.track_id, [
            {
              op: "clip_copy",
              clip_id: clip.clip_id,
              start: clip.start + clip.length,
            },
          ]);
      }
    };
    window.addEventListener("keydown", keys);
    return () => window.removeEventListener("keydown", keys);
  });
  useEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.altKey) {
        e.preventDefault();
        setZoomSmooth((z) => z * (e.deltaY > 0 ? 1 / ZOOM_STEP_RATIO : ZOOM_STEP_RATIO));
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);
  function presetLabel(t: Track) {
    if (t.missing_dependency) return "音源缺失";
    const b = t.sound_binding;
    if (!b) return t.kind === "audio" ? "音频" : "未绑定音色";
    const name = b.sound_id && b.sound_id !== "sf2.fluidr3_gm" && (soundNames.get(b.sound_id) ?? b.display_name);
    return name ? name + " · " + b.preset_id : b.preset_id;
  }
  const solos = lanes.filter(l => l.track.mix.solo);
  const muted = lanes.filter(l => l.track.mix.mute);
  const unbound = missing.filter((t) =>
    lanes.some(
      (l) => l.track.track_id === t.track_id && !l.track.sound_binding,
    ),
  );
  const missingSounds = missing.filter(t => lanes.some(l => l.track.track_id === t.track_id && l.track.missing_dependency));
  const needsBinding = unbound.some((t) => t.note_count > 0) || missingSounds.length > 0;
  function clipAction(action: "split" | "copy" | "delete", useMidpoint = false) {
    if (!lane || (!clip && !region)) return;
    setClipMenu(undefined);
    const split = action === "split"
      ? splitPosition(readHead(), clip, region, timeline, useMidpoint)
      : undefined;
    if (action === "split" && split === undefined) return;
    if (clip) {
      const step: Step = { op: "clip_" + action, clip_id: clip.clip_id };
      if (action === "split") step.start = split;
      if (action === "copy") step.start = clip.start + clip.length;
      void commit(lane.track.track_id, [step]);
    } else if (region) {
      const step: Step = { op: "audio_" + action, region_id: region.region_id };
      if (action === "split") step.position_samples = split;
      if (action === "copy") step.position_samples = region.position_samples + region.length_samples;
      void commit(lane.track.track_id, [step]);
    }
  }
  function loopItem() {
    if (!timeline || (!clip && !region)) return;
    setClipMenu(undefined);
    setAuditionRange(
      clip ? itemRange(clip.start, clip.start + clip.length) : itemRange(region!.start_beat, region!.end_beat),
      true,
    );
  }
  const auditionLock = {
    target: scopeTrack ?? "all",
    start_bar: transport.range[0] - 1,
    end_bar: transport.range[1],
  };
  const auditionLocked = lockedScopes?.some((lock) =>
    lock.target === auditionLock.target &&
    lock.start_bar === auditionLock.start_bar &&
    lock.end_bar === auditionLock.end_bar,
  );
  useEffect(() => {
    if (!clipMenu) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target as HTMLElement).closest(".clip-context-menu"))
        setClipMenu(undefined);
    };
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [clipMenu]);
  return (
    <>
    <section
      ref={arrangerRef}
      className="arranger"
      aria-busy={busy}
      data-daw-menu={clipMenu || popover || menu ? "" : undefined}
      style={{ ["--roll-height" as string]: `${effectiveRollHeight}px` }}
    >
      <div className="bar">
        <div className="bar-row bar-primary">
          <div className="history-controls" role="group" aria-label="编辑历史" title={`工程 r${rev}`}>
            <button
              type="button"
              aria-label="撤销"
              title="撤回上一步 (Ctrl/⌘+Z)"
              disabled={busy || (!history?.undo && !history?.undo_group_id)}
              onClick={() => stepHistory("undo")}
            >
              <Icon name="undo" size={15} />
              <span className="sr-only">撤销</span>
            </button>
            <button
              type="button"
              aria-label="重做"
              title="前进到下一步 (Ctrl/⌘+Shift+Z / Ctrl+Y)"
              disabled={busy || (!history?.redo && !history?.redo_group_id)}
              onClick={() => stepHistory("redo")}
            >
              <Icon name="redo" size={15} />
              <span className="sr-only">重做</span>
            </button>
          </div>
          <button
            className="transport-play"
            aria-pressed={playing}
            disabled={
              !timeline || rendering || switching || suspendWorkbenchPlayback || (selectedOnly && !scopeTrack && !playing && !currentMix)
            }
            onClick={togglePlay}
          >
            {playing ? "停止" : "▶ 播放"}
          </button>
          <div className="playback-scope" role="group" aria-label="试听范围">
            {["全曲", "仅选中轨"].map((label, i) => (
              <button
                key={label}
                disabled={rendering}
                aria-pressed={selectedOnly === !!i}
                onClick={() => {
                  if (side) clearPlayback();
                  if (selectedOnly !== !!i) {
                    audio.current?.pause();
                    setMissing([]);
                    setSelectedOnly(!!i);
                  }
                }}
              >
                {label}
              </button>
            ))}
          </div>
          <div className="loop-control" data-active={transport.loop}>
            <button
              aria-pressed={transport.loop}
              aria-describedby="loop-range"
              onClick={() => setTransport({ ...transport, loop: !transport.loop })}
            >
              循环
            </button>
            <span id="loop-range">{transport.loop ? "● " : ""}{barSpan(transport.range[0] - 1, transport.range[1])}</span>
          </div>
          <PlayheadReadout playhead={playhead} timeline={timeline} />
          {(rendering || playback) && <span className="transport-playback-state" role="status">
            {rendering ? "正在渲染" :
              playback?.trackName && playback.revision === rev && (current || playing)
                ? `单轨「${playback.trackName}」` :
              !current ? "试听待刷新" :
              side ? (side === "before" ? "优化前" : "优化后") :
              playback?.variant === "original" ? "原版" : playback?.variant === "candidate" ? "候选" :
              "主混音"}
          </span>}
          {rendering && (
            <button onClick={() => window.desktop.cancelPreview(id)}>
              取消渲染
            </button>
          )}
          <div className="bar-primary-right">
            <div className="transport-popover-anchor">
              <button
                className="bpm-pill"
                disabled={!timeline}
                aria-expanded={popover === "timeline"}
                onClick={() =>
                  setPopover(popover === "timeline" ? undefined : "timeline")
                }
              >
                {timeline
                  ? `${timeline.bpm} BPM · ${timeline.numerator}/${timeline.denominator}`
                  : "120 BPM · 4/4"}
              </button>
              {popover === "timeline" && timeline && (
                <form
                  className="transport-popover"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const data = new FormData(e.currentTarget);
                    void act(async () => {
                      await window.desktop.setTimeline(
                        id,
                        Number(data.get("bpm")),
                        Number(data.get("numerator")),
                        Number(data.get("denominator")),
                        rev,
                      );
                      if (alive.current) setPopover(undefined);
                    });
                  }}
                >
                  <label>
                    BPM{" "}
                    <input
                      name="bpm"
                      type="number"
                      min="20"
                      max="300"
                      step="any"
                      defaultValue={timeline.bpm}
                      required
                    />
                  </label>
                  <label>
                    拍号{" "}
                    <input
                      name="numerator"
                      aria-label="拍号分子"
                      type="number"
                      min="1"
                      max="32"
                      defaultValue={timeline.numerator}
                      required
                    />
                  </label>
                  <select
                    name="denominator"
                    aria-label="拍号分母"
                    defaultValue={timeline.denominator}
                  >
                    {[1, 2, 4, 8, 16, 32].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                  <button disabled={busy}>应用</button>
                </form>
              )}
            </div>
            <button data-mixer-trigger aria-expanded={mixer} aria-controls={mixer ? "mixer-dock" : undefined}
              onClick={() => { setPopover(undefined); onMixer(!mixer); }}>
              调音台
            </button>
            <button ref={exportTrigger} type="button" className="bar-export-btn" aria-haspopup="dialog" aria-expanded={exportOpen}
              onClick={() => {
                setMenu("");
                setPopover(undefined);
                setClipMenu(undefined);
                setExportOpen(true);
              }}>导出</button>
          </div>
        </div>
        <div className="bar-row bar-secondary">
          <span className="transport-range">
            第{" "}
            <input
              type="number"
              aria-label="试听起始小节"
              min={1}
              max={transport.range[1]}
              value={transport.range[0]}
              onChange={(e) => {
                const a = e.target.valueAsNumber;
                if (Number.isSafeInteger(a))
                  setAuditionRange([
                      Math.max(1, Math.min(a, transport.range[1])),
                      transport.range[1],
                  ]);
              }}
            />
            –{" "}
            <input
              type="number"
              aria-label="试听结束小节"
              min={transport.range[0]}
              value={transport.range[1]}
              onChange={(e) => {
                const b = e.target.valueAsNumber;
                if (Number.isSafeInteger(b))
                  setAuditionRange([transport.range[0], Math.max(transport.range[0], b)]);
              }}
            />{" "}
            小节
            <button
              disabled={!timeline}
              onClick={() => {
                if (timeline)
                  setAuditionRange([
                      1,
                      barAt(timeline, Math.max(0, songEnd - 0.00001)) + 1,
                  ]);
              }}
            >
              全曲范围
            </button>
          </span>
          <div className="playback-scope tool-switch" role="group" aria-label="编辑工具">
            {["选择", "铅笔"].map((t) => (
              <button key={t} aria-pressed={tool === t} onClick={() => setTool(t)}>
                {t}
              </button>
            ))}
          </div>
          <select
            aria-label="时间线吸附"
            value={snapMode}
            onChange={(e) => setSnapMode(e.target.value as Snap)}
          >
            <option value="bar">1 小节</option>
            <option value="beat">{gridLabels["1/4"]}</option>
            <option value="quarter">{gridLabels["1/16"]}</option>
            <option value="off">关闭</option>
          </select>
          <div className="zoom-controls" role="group" aria-label="时间线缩放">
            <button
              type="button"
              aria-label="缩小时间线"
              title="缩小时间线"
              disabled={zoom <= minZoom + 1e-4}
              onClick={() => setZoomSmooth((z) => z / ZOOM_STEP_RATIO)}
            >
              −
            </button>
            <input
              type="range"
              aria-label="缩放"
              min="0"
              step="1"
              max="100"
              value={zoomToSlider(zoom, minZoom)}
              onChange={(e) => setZoomSmooth(sliderToZoom(+e.target.value, minZoom))}
            />
            <button
              type="button"
              aria-label="放大时间线"
              title="放大时间线"
              disabled={zoom >= MAX_ZOOM - 1e-4}
              onClick={() => setZoomSmooth((z) => z * ZOOM_STEP_RATIO)}
            >
              +
            </button>
          </div>
          <button onClick={fitSong}>缩放全曲</button>
          <button onClick={onAdd}>＋ 音轨</button>
          <div className="transport-popover-anchor bar-more-anchor">
            <button
              ref={moreTriggerRef}
              type="button"
              className="bar-more-trigger"
              popoverTarget="arranger-more-menu"
              aria-label="更多编曲操作"
              title="更多编曲操作"
            >
              <Icon name="more" size={16} />
            </button>
            <div
              id="arranger-more-menu"
              ref={moreMenuRef}
              popover="auto"
              className="arranger-more-menu"
              role="menu"
              aria-label="更多编曲操作"
            >
              <button
                type="button"
                data-reference-trigger
                disabled={busy || rendering}
                aria-expanded={referenceOpen}
                aria-controls={referenceOpen ? "reference-dock" : undefined}
                onClick={event => {
                  closeMoreMenu();
                  setPopover(undefined);
                  onReference(moreTriggerRef.current ?? event.currentTarget);
                }}
              >
                参考曲
              </button>
              <div className="arranger-more-slot" onClick={() => closeMoreMenu()}>
                {optimization.trigger(() => onMixer(true), targets)}
              </div>
              <div className="arranger-more-slot" onClick={event => {
                if ((event.target as HTMLElement).closest("button:not(:disabled)")) closeMoreMenu();
              }}>
                {listenControls}
              </div>
              <hr />
              <button
                type="button"
                disabled={busy || !timeline || !velocityTrack}
                title={velocityTrack ? "调整当前小节范围内的音符" : "先选择一条乐器轨"}
                aria-expanded={popover === "velocity"}
                onClick={() => {
                  closeMoreMenu();
                  setPopover(popover === "velocity" ? undefined : "velocity");
                }}
              >
                选区力度
              </button>
              <button
                type="button"
                disabled={busy || rendering || !bassTrack || transport.range[1] - transport.range[0] >= 8}
                title={bassTrack ? "根据和弦生成选区候选（最多 8 小节）" : "先选中一条已绑定音色的贝斯轨"}
                aria-expanded={popover === "bass"}
                onClick={() => {
                  closeMoreMenu();
                  setPopover(popover === "bass" ? undefined : "bass");
                }}
              >
                重编贝斯
              </button>
              <hr />
              {recordingAvailable && <button type="button" data-testid="vocal-record-open-new"
                disabled={busy || rendering || !!vocalTarget || !!vocalEditRegion || vocalRecordingBlocked}
                onClick={event => openVocalRecording(moreTriggerRef.current ?? event.currentTarget)}>
                <span aria-hidden="true">🎙</span> 录制新的人声轨
              </button>}
              <button
                type="button"
                disabled={busy || !timeline}
                onClick={() => {
                  closeMoreMenu();
                  importSample(
                    lane?.track.kind === "audio" ? lane.track.track_id : null,
                    readHead(),
                  );
                }}
              >
                导入采样
              </button>
              <button
                type="button"
                disabled={busy || midiOpening || !!midiDraft}
                onClick={event => {
                  closeMoreMenu();
                  void openMidi(moreTriggerRef.current ?? event.currentTarget);
                }}
              >
                导入 MIDI
              </button>
              <button
                type="button"
                aria-expanded={popover === "checkpoints"}
                onClick={() => {
                  closeMoreMenu();
                  setPopover(popover === "checkpoints" ? undefined : "checkpoints");
                }}
              >
                保存快照
              </button>
            </div>
            {popover === "velocity" && velocityTrack && (
              <form className="transport-popover" aria-label="调整选区力度" onSubmit={(event) => {
                event.preventDefault();
                adjustSelectedVelocity(Number(new FormData(event.currentTarget).get("velocityDelta")));
              }}>
                <small>{velocityTrack.name} · {barSpan(transport.range[0] - 1, transport.range[1])}</small>
                <label>
                  力度增减
                  <input name="velocityDelta" type="number" min="-126" max="126" step="1" defaultValue={-5} required />
                </label>
                <button disabled={busy}>应用</button>
              </form>
            )}
            {popover === "bass" && bassTrack && (
              <form className="transport-popover bass-popover" aria-label="生成贝斯候选" onSubmit={(event) => {
                event.preventDefault();
                if (bassReferenceId) {
                  if (validReference && bassReference) void generateBassPreview([], {
                    bundle_id: bassReference.bundle_id, start_bar: Number(bassReferenceStart) - 1,
                    calibration_revision: bassReference.calibration_revision,
                  });
                  return;
                }
                const text = String(new FormData(event.currentTarget).get("chords") ?? "").trim();
                void generateBassPreview(text ? text.split(/[\s,，]+/u) : []);
              }}>
                <small>{bassTrack.name} · {barSpan(transport.range[0] - 1, transport.range[1])}</small>
                <label>
                  和声来源
                  <select value={bassReferenceId} onChange={event => {
                    setBassReferenceId(event.currentTarget.value);
                    setBassReferenceStart("1");
                  }}>
                    <option value="">编曲蓝图或手填和弦</option>
                    {bassReferenceId && !bassReference && <option value={bassReferenceId} disabled>已选参考暂不可用</option>}
                    {bassReferences?.map(reference => (
                      <option key={reference.bundle_id} value={reference.bundle_id}>
                        {reference.name} · {sourceTimeSpan(reference.analyzed_range_seconds)} · {reference.source_sha256.slice(0, 8)}
                      </option>
                    ))}
                  </select>
                </label>
                {bassReferencesFailed && <small>参考资产列表加载失败，重新打开可重试。</small>}
                {!bassReferencesFailed && !bassReferences && <small>正在读取参考资产…</small>}
                {bassReferences?.length === 0 && <small>可从「参考曲」分析音频、校准并保存和弦。</small>}
                {bassReference && (
                  <>
                    <label>
                      参考起始小节
                      <input type="number" min="1" max={Math.max(1, bassReference.last_bar - transport.range[1] + transport.range[0])}
                        required value={bassReferenceStart} onChange={event => setBassReferenceStart(event.currentTarget.value)} />
                    </label>
                    <small>{validReference
                      ? `参考第 ${bassReferenceStart}–${referenceLast} 小节，每小节映射一个和弦。`
                      : `选区需要连续的参考和弦。可用范围 ${bassReference.usable_bar_ranges.slice(0, 6)
                        .map(({ start_bar, end_bar }) => barSpan(start_bar, end_bar)).join("、")}${bassReference.usable_bar_ranges.length > 6 ? "等" : ""}。`}</small>
                    {!validReference && fittingReferenceRanges.length > 0 && <div className="reference-range-choices">
                      {fittingReferenceRanges.slice(0, 3).map(({ start_bar }) => <button type="button" key={start_bar}
                        onClick={() => setBassReferenceStart(String(start_bar + 1))}>从第 {start_bar + 1} 小节开始</button>)}
                    </div>}
                    {!validReference && !fittingReferenceRanges.length && <small>可缩短工程选区，或更换和声来源。</small>}
                  </>
                )}
                {!bassReferenceId && (
                  <>
                    <label>
                      和弦
                      <input name="chords" type="text" placeholder="Am F C G" maxLength={255}
                        value={bassChords} onChange={event => setBassChords(event.currentTarget.value)} />
                    </label>
                    <small>每小节一个，循环使用。留空沿用编曲蓝图的和弦。</small>
                  </>
                )}
                <button disabled={busy || rendering || (!!bassReferenceId && !validReference)}>生成候选</button>
              </form>
            )}
            {popover === "checkpoints" && (
              <div className="transport-popover checkpoint-popover">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const form = e.currentTarget;
                    const label = String(new FormData(form).get("label")).trim();
                    if (!label) return;
                    void act(async () => {
                      await window.desktop.checkpoints(id, "save", label);
                      form.reset();
                      if (alive.current) setPopover(undefined);
                    });
                  }}
                >
                  <input
                    name="label"
                    aria-label="快照名称"
                    placeholder="快照名称"
                    maxLength={100}
                    required
                  />
                  <button disabled={busy}>保存</button>
                </form>
              </div>
            )}
          </div>
        </div>
      </div>
      {bassComparison && (
        <div className="playback-strip bass-comparison" role="group" aria-label="贝斯候选对比">
          <div className="bass-comparison-target">
            <strong>{bassComparison.trackName}</strong>
            <span>{barSpan(bassComparison.start_bar, bassComparison.end_bar)} · {bassComparison.harmony_source === "reference" ? "参考曲和弦" :
                bassComparison.harmony_source === "manual" ? "指定和弦" : "编曲蓝图和弦"} · {bassComparison.notes_added} 个候选音符
            </span>
          </div>
          <div className="bass-comparison-audition">
            <div className="playback-scope" role="group" aria-label="试听版本">
              <button disabled={!bassComparisonCurrent || busy} aria-pressed={bassComparisonCurrent && playback?.variant === "original"} onClick={() => playBassVersion(bassComparison, "original")}>原版 A</button>
              <button disabled={!bassComparisonCurrent || busy} aria-pressed={bassComparisonCurrent && playback?.variant === "candidate"} onClick={() => playBassVersion(bassComparison, "candidate")}>候选 B</button>
            </div>
            <button disabled={!bassComparisonCurrent || !auditionMatch} aria-pressed={matchLoudness && !!auditionMatch}
              onClick={() => setMatchLoudness(enabled => !enabled)}>音量匹配</button>
          </div>
          <div className="bass-comparison-actions">
            {!bassComparisonCurrent && comparisonTrackIndex >= 0 && <button disabled={busy || rendering} onClick={restoreComparisonScope}>
              {comparisonRevisionCurrent ? "返回候选选区" : "重新设置候选"}
            </button>}
            <button className="bass-apply" disabled={!bassComparisonCurrent || busy} onClick={applyBassComparison}>应用候选</button>
            <button disabled={busy} onClick={() => closeBassComparison(bassComparison)}>舍弃候选</button>
          </div>
          {comparisonReference && <small className="bass-reference-source">
            {comparisonReference.name} · 参考 {barSpan(comparisonReference.start_bar, comparisonReference.end_bar)} ·
            {" "}原音 {sourceTimeSpan(comparisonReference.source_range_seconds)} ·
            {" "}校准 r{comparisonReference.calibration_revision} · {comparisonReference.chords.join(" / ")} ·
            {" "}最低和弦置信度 {Math.round(comparisonReference.min_confidence * 100)}%
          </small>}
          {!bassComparisonCurrent && <small className="bass-comparison-status" role="status">
            {comparisonTrackIndex < 0 ? "候选音轨已不存在。" : comparisonRevisionCurrent
              ? "已离开候选选区，返回后可继续试听。" : "工程已更新，请重新生成候选。"}
          </small>}
          <details className="audition-loudness">
            <summary>响度测量{!auditionMatch ? " · 无法匹配" :
              matchLoudness ? ` · 目标 ${auditionMatch.target_lufs.toFixed(1)} LUFS` : ""}</summary>
            {bassComparison.loudness ? (
              <>
                <div>原版 A · {auditionLevel(bassComparison.loudness.original)}</div>
                <div>候选 B · {auditionLevel(bassComparison.loudness.candidate)}</div>
                {auditionMatch
                  ? <small>开启匹配时，A {auditionMatch.original_gain_db.toFixed(1)} dB，B {auditionMatch.candidate_gain_db.toFixed(1)} dB。增益仅用于试听。</small>
                  : <small>两版均有可用的集成响度时可匹配。</small>}
              </>
            ) : <small>当前试听未提供响度测量。</small>}
          </details>
        </div>
      )}
      {(!!solos.length || !!muted.length) && <div className="mix-notice" role="status">
        {!!solos.length && <><strong title={solos.map(l => l.track.name).join("、")}>独奏中 · {solos.length} 轨{solos.length < lanes.length && "，其余轨道不发声"}</strong>
          <button disabled={busy} onClick={() => void act(() => window.desktop.clearSolo(id, rev))}>清除全部独奏</button></>}
        {!!muted.length && <span title={muted.map(l => l.track.name).join("、")}>已静音 · {muted.length} 轨</span>}
      </div>}
      {samples.length > 0 && <div className="transport-status" role="status">
        <div className="sample-results">
          {samples.slice().reverse().map(item => <div key={item.index}>
            {item.index}/{item.total} · {item.name} · {item.status}{item.reason && " · " + item.reason}
          </div>)}
        </div>
        {busy && samples.at(-1)?.status === "导入中"
          ? <button onClick={() => void window.desktop.cancelSamples(id)}>取消导入</button>
          : <button onClick={() => setSamples([])}>收起结果</button>}
      </div>}
      {(error || needsBinding || velocityStatus || bassStatus) && (
        <div className="transport-status" role="status">
          {error && <div>{error}</div>}
          {!error && velocityStatus && <div>{velocityStatus}</div>}
          {!error && bassStatus && <div>{bassStatus}</div>}
          {!error && bassApplied?.revision === rev && bassApplied.trackId === history?.undo && (
            <button disabled={busy} onClick={() => void commit(bassApplied.trackId, [], "undo", bassApplied.revision)}>撤销本次应用</button>
          )}
          {!!missingSounds.length && <div>音源缺失 · {missingSounds.map(t => t.name).join("、")}。请在音源库重连、手动更换音色，或排除这些音轨。</div>}
          {needsBinding && !missingSounds.length && (
            <div>
              未绑定音色 · {unbound.map((t) => t.name).join("、")}{" "}
              <button disabled={rendering || busy} onClick={() => {
                void renderRange(true, failedAudition.current?.trackId, failedAudition.current?.range);
              }}>自动绑定默认音色并试听</button>
            </div>
          )}
        </div>
      )}
      <VocalDelivery open={exportOpen}
        tracks={mixState?.vocalExportV1 === true ? mixState.tracks : undefined}
        revision={rev}
        busy={busy || rendering}
        exporting={exporting}
        submit={runVocalExport}
        cancel={cancelExport}>
        {slots => exportOpen && <ExportModal
          {...slots}
          tracks={lanes.map(lane => lane.track)}
          currentTrack={pick?.track}
          initialTracks={multiTracks.length ? multiTracks : pick?.explicit ? [pick.track] : null}
          scope={barSpan(transport.range[0] - 1, transport.range[1])}
          grid={grid}
          setGrid={setGrid}
          packageAudio={packageAudio}
          setPackageAudio={setPackageAudio}
          busy={busy || rendering}
          exporting={exporting}
          message={exportMessage}
          missing={exportMissing}
          retry={failedExport.current ? () => retryExport() : undefined}
          bindAndRetry={failedExport.current && !failedExport.current.safe && exportMissing.length &&
            exportMissing.every(track => !track.sound_binding)
            ? () => retryExport(true) : undefined}
          copy={copy?.revision === rev ? copy : undefined}
          confirmCopy={safe => void runExport({ format: safe.format, range: safe.range, trackIds: safe.trackIds, safe })}
          dismissCopy={() => setCopy(undefined)}
          cancel={cancelExport ? () => void cancelExport().catch(error => {
            if (alive.current) setExportMessage(String(error));
          }) : undefined}
          close={() => {
            if (exportLock.current) return;
            setExportOpen(false);
            requestAnimationFrame(() => {
              const trigger = exportTrigger.current;
              if (trigger?.getClientRects().length) trigger.focus();
              else exportFocusFallback?.current?.focus();
            });
          }}
          submit={(format, trackIds) => void runExport({
            format, range: transport.range, trackIds,
            packageAudio: format === "package" ? packageAudio : undefined,
            grid: format === "musicxml" || format === "pdf" || format === "package" ? grid : undefined,
          })}
        />}
      </VocalDelivery>
      {!!(invariants?.sections.length || lockedScopes?.length || lanes.length) && (
        <div
          className="section-lock-bar"
          role="group"
          aria-label="曲式段落与锁定区间"
        >
          {invariants?.sections.map((section) => {
            const { start_bar, end_bar } = section;
            const lock = lockedScopes?.find((scope) =>
              scope.target === "all" && scope.start_bar === start_bar && scope.end_bar === end_bar,
            );
            return (
              <span key={section.id ?? `${section.name}:${start_bar}`}>
                <button onClick={() => setAuditionRange([start_bar + 1, end_bar])}>
                  {section.name} · {barSpan(start_bar, end_bar)}
                </button>
                <button
                  disabled={busy || (!lock && (start_bar < 0 || end_bar > 512 || start_bar >= end_bar))}
                  aria-label={`${lock ? "解锁" : "锁定"} ${section.name}`}
                  onClick={() => void act(() =>
                    lock ? window.desktop.unlockScope(id, lock.scope_id)
                      : window.desktop.lockScope(id, { target: "all", start_bar, end_bar }),
                  )}
                >
                  {lock ? "🔒\uFE0E" : "🔓\uFE0E"}
                </button>
              </span>
            );
          })}
          <button
            disabled={busy || !timeline || (selectedOnly && !scopeTrack) || auditionLock.end_bar > 512 || auditionLocked}
            onClick={() => void act(() => window.desktop.lockScope(id, auditionLock))}
          >
            锁定当前试听区间
          </button>
          {lockedScopes?.map((lock) => {
            const target = lock.target === "all" ? "全部音轨" :
              lanes.find(({ track }) => track.track_id === lock.target)?.track.name ?? "锁定音轨";
            const label = `${target} · ${barSpan(lock.start_bar, lock.end_bar)}`;
            return (
              <button
                key={lock.scope_id}
                className="preset-pill"
                disabled={busy}
                aria-label={`移除锁定 ${label}`}
                title={lock.reason}
                onClick={() => void act(() => window.desktop.unlockScope(id, lock.scope_id))}
              >
                {label} ×
              </button>
            );
          })}
        </div>
      )}
      {playback && (
        <div className="playback-strip">
          <WorkbenchAudio
            key={playback.url}
            player={audio}
            aria-label="编曲试听"
            crossOrigin={side ? "anonymous" : undefined}
            src={playback.url}
            seekTo={playback.seekTo}
            stayPaused={playback.stayPaused}
            suspended={suspendWorkbenchPlayback}
            onPlaybackError={audioFailure}
            loop={side ? !!mixResult?.loop || loopMix : transport.loop}
            onPlay={event => {
              if (suspendWorkbenchPlayback) {
                event.currentTarget.pause();
                return;
              }
              referenceAudio.current?.pause();
              referenceStemAudio.current?.pause();
              updatePosition(event.currentTarget);
              setPlaying(true);
            }}
            onPause={(e) => stopPosition(e.currentTarget)}
            onEnded={(e) => stopPosition(e.currentTarget, true)}
            onLoadedMetadata={(e) => updatePosition(e.currentTarget)}
            onSeeked={(e) => updatePosition(e.currentTarget)}
            onError={(e) => {
              if (side || playback.stereoUrl) {
                markExpired(playback.url);
                setError("试听已过期或音频无法读取。");
              } else {
                clearPlayback();
                audioFailure(e.currentTarget.error?.message || "音频无法读取或解码");
              }
            }}
          />
          <PlaybackProgress playhead={playhead} seek={seekAudio} />
          {side && <button disabled={switching} onClick={clearPlayback}>退出 A/B</button>}
          {!side && <button className="mono-check" aria-pressed={!!playback.stereoUrl}
            disabled={switching || rendering} onClick={() => void switchPreview()}
            title="仅试听离线 (L+R)/2 副本，不改工程">{playback.stereoUrl ? "切回立体声" : "单声道检查 (Mono)"}</button>}
          <input
            type="range"
            aria-label="试听音量"
            min={0}
            max={1}
            step={0.01}
            value={volume}
            onChange={(e) => setVolume(+e.target.value)}
          />
        </div>
      )}
      <AuditionNotes
        taskId={id}
        canMark={bassComparisonCurrent && playback?.comparisonId === bassComparison?.candidate_id && !!playbackDuration}
        capture={captureBassPoint}
        locate={locateBassNote}
        onUseNote={onUseAuditionNote}
      />
      {!lanes.length && (
        <div className="arranger-empty">
          <h2>从第一条音轨开始</h2>
          <button onClick={onAdd}>添加第一条音轨</button>
          {recordingAvailable && <button type="button" data-testid="vocal-record-open-empty"
            disabled={busy || rendering || !!vocalTarget || vocalRecordingBlocked}
            onClick={event => openVocalRecording(event.currentTarget)}><span aria-hidden="true">🎙</span> 录音</button>}
        </div>
      )}
      <div className="song-overview">
        <span>全曲概览</span>
        <canvas
          ref={minimap}
          width={viewWidth}
          height={28}
          aria-label="全曲概览"
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
              event.preventDefault();
              panOverview(
                origin +
                  overviewWindow * (event.key === "ArrowLeft" ? -0.5 : 0.5),
              );
            }
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            const bounds = event.currentTarget.getBoundingClientRect();
            const beat =
              ((event.clientX - bounds.left) * overviewEnd) / bounds.width;
            const offset =
              beat >= overviewOrigin && beat <= overviewOrigin + overviewWindow
                ? beat - overviewOrigin
                : overviewWindow / 2;
            overviewDrag.current = {
              pointer: event.pointerId,
              offset,
              x: event.clientX,
              moved: false,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            panOverview(beat - offset);
          }}
          onPointerMove={(event) => {
            const gesture = overviewDrag.current;
            if (gesture?.pointer !== event.pointerId) return;
            if (!gesture.moved && Math.abs(event.clientX - gesture.x) < 3)
              return;
            gesture.moved = true;
            const bounds = event.currentTarget.getBoundingClientRect();
            panOverview(
              ((event.clientX - bounds.left) * overviewEnd) / bounds.width -
                gesture.offset,
            );
          }}
          onPointerUp={(event) => {
            if (
              overviewDrag.current?.pointer !== event.pointerId ||
              overviewDrag.current.moved
            )
              return;
            const bounds = event.currentTarget.getBoundingClientRect();
            panOverview(
              ((event.clientX - bounds.left) * overviewEnd) / bounds.width -
                overviewWindow / 2,
            );
          }}
          onLostPointerCapture={() => {
            overviewDrag.current = null;
          }}
          onDoubleClick={fitSong}
        />
      </div>
      <div
        ref={viewport}
        onScroll={(e) => {
          setOrigin(e.currentTarget.scrollLeft / zoom);
          setScrollTop(e.currentTarget.scrollTop);
        }}
        className="timeline"
        style={{ ["--track-header-width" as string]: `${headerWidth}px` }}
        aria-label="多轨时间线"
        onDragOver={event => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = !timeline || busy || midiOpening || midiDraft ? "none" : "copy";
        }}
        onDrop={event => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          if (busy || midiOpening || midiDraft) return;
          const files = Array.from(event.dataTransfer.files);
          const file = files[0];
          if (!file) return;
          setPreview(undefined);
          if (!files.some(item => /\.midi?$/i.test(item.name))) return importSample(null, readHead(), files);
          if (files.length > 1) return setError("MIDI 请一次单独拖入一个文件。");
          const focused = document.activeElement;
          void openMidi(focused instanceof HTMLElement && focused !== document.body ? focused : canvas.current, file);
        }}
      >
        <div ref={trackHeadersRef} className="track-headers">
          <div className="ruler-label">音轨</div>
          {lanes.map(({ track: t, regions }, i) => {
            const editRegion = regions.find(region => pick?.track === t.track_id && pick.region === region.region_id) ?? regions[0];
            return <div
              className="track-header"
              key={t.track_id}
              data-selected={t.track_id === pick?.track}
              data-multi-selected={multiTracks.includes(t.track_id) ? "true" : undefined}
              style={{ borderLeftColor: (pick?.explicit && t.track_id === pick.track) || multiTracks.includes(t.track_id)
                ? "var(--studio-accent)" : trackShades[i % trackShades.length] }}
              data-reorder-target={headerTarget === t.track_id}
              onDragOver={(e) => {
                if (!headerDrag.current) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setHeaderTarget(t.track_id);
              }}
              onDrop={(e) => {
                const source = headerDrag.current;
                if (!source) return;
                e.preventDefault();
                headerDrag.current = null;
                setHeaderTarget(undefined);
                if (source.track !== t.track_id)
                  void commit(
                    source.track,
                    [{ op: "track_reorder", index: i }],
                    "apply",
                    source.revision,
                  );
              }}
              onClick={(e) => {
                if ((e.target as Element).closest("button:not(.track-name), input")) return;
                const allIds = lanes.map((l) => l.track.track_id);
                if (e.ctrlKey || e.metaKey) {
                  e.preventDefault();
                  const base = multiTracks.length
                    ? multiTracks
                    : pick?.explicit && pick.track !== t.track_id
                      ? [pick.track]
                      : [];
                  const nextSet = new Set(base);
                  if (nextSet.has(t.track_id)) nextSet.delete(t.track_id);
                  else nextSet.add(t.track_id);
                  const next = allIds.filter((tid) => nextSet.has(tid));
                  setMultiTracks(next);
                  setMultiAnchor(t.track_id);
                  if (nextSet.has(t.track_id)) choose(t.track_id);
                  return;
                }
                if (e.shiftKey) {
                  e.preventDefault();
                  const anchorId = multiAnchor ?? pick?.track ?? t.track_id;
                  const a = allIds.indexOf(anchorId);
                  const b = allIds.indexOf(t.track_id);
                  if (a >= 0 && b >= 0) {
                    const rangeIds = allIds.slice(Math.min(a, b), Math.max(a, b) + 1);
                    setMultiTracks(rangeIds);
                    if (!multiAnchor) setMultiAnchor(anchorId);
                    choose(t.track_id);
                    return;
                  }
                }
                if (multiTracks.length) setMultiTracks([]);
                setMultiAnchor(t.track_id);
                if (pick?.track !== t.track_id || !pick?.explicit || (e.target as Element).closest(".track-name")) choose(t.track_id);
              }}
            >
              <div>
                <span
                  className="track-drag-handle"
                  draggable={!busy}
                  title="拖动排序"
                  onDragStart={(e) => {
                    headerDrag.current = { track: t.track_id, revision: rev };
                    e.dataTransfer.effectAllowed = "move";
                    e.dataTransfer.setData("text/plain", t.track_id);
                  }}
                  onDragEnd={() => {
                    headerDrag.current = null;
                    setHeaderTarget(undefined);
                  }}
                >
                  {t.kind === "audio" ? "∿" : "♫"}
                </span>{" "}
                {rename === t.track_id ? (
                  <input
                    aria-label="新轨名"
                    autoFocus
                    defaultValue={t.name}
                    onBlur={(e) => {
                      const n = e.target.value.trim();
                      setRename("");
                      if (n && n !== t.name)
                        void commit(t.track_id, [
                          { op: "track_rename", name: n },
                        ]);
                    }}
                    onKeyDown={(e) => {
                      if (!e.nativeEvent.isComposing && e.key === "Enter")
                        e.currentTarget.blur();
                    }}
                  />
                ) : (
                  <button
                    className="track-name"
                    onDoubleClick={() => setRename(t.track_id)}
                  >
                    {t.name}
                  </button>
                )}
                {trackMixLock(t)}
                {vocalEditingAvailable && editRegion && <button type="button" className="track-record-entry"
                  data-testid="vocal-edit-open" data-track-id={t.track_id} data-region-id={editRegion.region_id}
                  aria-label={`修音 ${t.name}`} disabled={vocalEditOpenDisabled}
                  onClick={() => openVocalEditor(t.track_id, editRegion.region_id)}>修音</button>}
                {recordingAvailable && t.kind === "audio" && <button type="button" className="track-record-entry"
                  data-testid="vocal-record-open" aria-label={`录音 ${t.name}`}
                  disabled={busy || rendering || !!vocalTarget || !!vocalEditRegion || vocalRecordingBlocked}
                  onClick={event => openVocalRecording(event.currentTarget, t)}><span aria-hidden="true">🎙</span> 录音</button>}
                <button
                  aria-label={"试听 " + t.name}
                  disabled={rendering || suspendWorkbenchPlayback}
                  onClick={(event) => {
                    event.stopPropagation();
                    auditionTrack(t.track_id);
                  }}
                >
                  ▶
                </button>
                <button
                  aria-label="轨道菜单"
                  onClick={() => setMenu(menu === t.track_id ? "" : t.track_id)}
                >
                  ⋯
                </button>
              </div>
              <div>
                {t.kind === "audio" ? (
                  <button
                    disabled={busy}
                    onClick={() => importSample(t.track_id, 0)}
                  >
                    导入音频
                  </button>
                ) : (
                  <button className="preset-pill" title={presetLabel(t)} onClick={() => onRebind(t)}>
                    {presetLabel(t)}
                  </button>
                )}
                {(["mute", "solo"] as const).map((k, j) => (
                  <button
                    key={k}
                    aria-label={t.name + (j ? " 独奏" : " 静音")}
                    aria-pressed={t.mix[k]}
                    onClick={() =>
                      act(() =>
                        window.desktop.mix(id, t.track_id, k, !t.mix[k], rev),
                      )
                    }
                  >
                    {j ? "S" : "M"}
                  </button>
                ))}
                <input
                  aria-label={t.name + " 增益 dB"}
                  type="number"
                  key={t.mix.volume_db}
                  defaultValue={t.mix.volume_db}
                  onBlur={(e) => {
                    const db = +e.target.value;
                    if (db !== t.mix.volume_db)
                      act(() => window.desktop.gain(id, t.track_id, db, rev));
                  }}
                />
              </div>
            </div>;
          })}
        </div>
        <div
          className="timeline-content"
          style={{ width }}
          data-audio-gesture={audioPreview?.kind}
          onDragOver={(e) => {
            if (!e.dataTransfer.types.includes("Files") || !timeline || busy || midiOpening || midiDraft ||
                Array.from(e.dataTransfer.items).some(item => item.type.includes("midi"))) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "copy";
            const { i, beat } = hit(e);
            setPreview({
              kind: "sample",
              lane: Math.max(0, i),
              start: snap(beat),
              length: 1,
            });
          }}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
              setPreview(undefined);
          }}
          onDrop={(e) => {
            if (!e.dataTransfer.types.includes("Files")) return;
            e.preventDefault();
            setPreview(undefined);
            const files = Array.from(e.dataTransfer.files);
            if (!files.length || files.some(item => /\.midi?$/i.test(item.name))) return;
            e.stopPropagation();
            if (busy || midiOpening || midiDraft) return;
            const { l, beat } = hit(e);
            importSample(
              l?.track.kind === "audio" ? l.track.track_id : null,
              snap(beat),
              files,
            );
          }}
          onContextMenu={(event) => {
            const { l, c, r } = hit(event);
            if (!l || (!c && !r)) return;
            event.preventDefault();
            setPick({
              explicit: true,
              track: l.track.track_id,
              clip: c?.clip_id,
              region: r?.region_id,
            });
            setEditing(false);
            setClipMenu({
              x: Math.max(
                0,
                Math.min(event.clientX, window.innerWidth - 155),
              ),
              y: Math.max(
                0,
                Math.min(event.clientY, window.innerHeight - 145),
              ),
            });
          }}
        >
          {timeline && trimAndSlip && (
            <div className="audio-clip-layer" style={{ width: w }}>
              <div className="audio-clip-layer-content" style={{ height: h }}>
                {lanes.map(({ track, regions }, index) => (
                  <div key={track.track_id} className="audio-clip-lane" style={{ top: top + index * row + 5 }}>
                    {regions.map(region => renderAudioClipControls(track.track_id, region, timeline))}
                    {crossfades[index]?.map(pair => renderAudioCrossfade(track.track_id, pair, timeline))}
                  </div>
                ))}
              </div>
            </div>
          )}
          <div aria-hidden="true" style={{
            position: "sticky", left: "var(--track-header-width, 180px)",
            width: w, height: 0, zIndex: 1, pointerEvents: "none",
          }}>
            <div style={{ position: "absolute", inset: 0, height: h, overflow: "hidden" }}>
              <div ref={playheadLine} style={{
                position: "absolute", inset: "0 auto 0 0", width: 1.5,
                background: "var(--playhead)", visibility: "hidden", willChange: "transform",
              }}>
                <div style={{
                  position: "absolute", top: 0, left: -4, width: 9, height: 7,
                  background: "inherit", clipPath: "polygon(0 0, 100% 0, 52.78% 100%)",
                }} />
              </div>
            </div>
          </div>
          <canvas
            aria-label="编曲网格"
            aria-description={trimAndSlip ? "按住 Alt/Option 拖动音频片段可滑移源素材" : undefined}
            tabIndex={0}
            ref={canvas}
            width={w}
            height={h}
            onPointerDown={(e) => {
              if (busy || pointer.current !== null || e.button !== 0) return;
              e.currentTarget.focus({ preventScroll: true });
              const { i, l, beat, c, r, edge } = hit(e);
              if (i === -1 && beat >= 0) {
                ruler.current = beat;
                e.currentTarget.setPointerCapture(e.pointerId);
                pointer.current = e.pointerId;
                const position = snap(beat);
                locateHead(position);
                if (playback && audio.current) {
                  const t =
                    beatSeconds(playback.timeline, position) - playback.seconds;
                  if (t >= 0 && t <= audio.current.duration)
                    seekAudio(t);
                }
                return;
              }
              if (!l || beat < 0) return;
              if (r && e.altKey) {
                if (trimAndSlip) beginAudioGesture(e, l.track.track_id, r, { kind: "slip" });
                return;
              }
              setPick({
                explicit: true,
                track: l.track.track_id,
                clip: c?.clip_id,
                region: r?.region_id,
              });
              if (!c && !r && (tool === "选择" || l.track.kind !== "midi"))
                return;
              e.currentTarget.setPointerCapture(e.pointerId);
              pointer.current = e.pointerId;
              drag.current = {
                start: beat,
                lane: i,
                track: l.track.track_id,
                revision: rev,
                clip: c,
                region: r,
                edge,
              };
            }}
            onPointerMove={(e) => {
              if (pointer.current !== null && pointer.current !== e.pointerId) return;
              const target = hit(e);
              const { c, r, beat, l, edge } = target;
              const gesture = audioGesture.current;
              if (gesture) {
                setAudioPreview({
                  track: gesture.track, region: gesture.region.region_id, kind: gesture.kind,
                  edit: audioPointerEdit(gesture, { beat, clientX: e.clientX, clientY: e.clientY }),
                });
                return;
              }
              setHover(c?.clip_id ?? r?.region_id);
              e.currentTarget.style.cursor = (
                drag.current ? drag.current.edge : edge
              )
                ? "ew-resize"
                : drag.current
                  ? "grabbing"
                  : c || r
                    ? r && e.altKey && trimAndSlip ? "ew-resize" : "grab"
                    : tool === "铅笔" && l?.track.kind === "midi"
                      ? "crosshair"
                      : "";
              if (ruler.current !== null && timeline) {
                const a = ruler.current,
                  b = Math.max(0, beat);
                setRangePreview(
                  Math.abs(a - b) * zoom > 4
                    ? [
                        barAt(timeline, Math.min(a, b)) + 1,
                        barAt(timeline, Math.max(a, b)) + 1,
                      ]
                    : undefined,
                );
              }
              if (drag.current) setPreview(dragPreview(target, e.altKey));
            }}
            onPointerLeave={() => setHover(undefined)}
            onPointerCancel={(e) => { if (pointer.current === e.pointerId) cancelGesture(); }}
            onLostPointerCapture={(e) => { if (pointer.current === e.pointerId) cancelGesture(); }}
            onPointerUp={(e) => {
              if (pointer.current !== e.pointerId) return;
              const target = hit(e);
              const gesture = audioGesture.current;
              if (gesture) {
                const edit = audioPointerEdit(gesture, { beat: target.beat, clientX: e.clientX, clientY: e.clientY });
                cancelGesture();
                commitAudioClip(gesture.track, gesture.revision, edit);
                return;
              }
              const a = ruler.current;
              const d = drag.current;
              const placement = dragPreview(target, e.altKey);
              cancelGesture();
              if (a !== null && timeline) {
                const b = Math.max(0, target.beat);
                if (Math.abs(a - b) * zoom > 4)
                  setAuditionRange([
                      barAt(timeline, Math.min(a, b)) + 1,
                      barAt(timeline, Math.max(a, b)) + 1,
                  ]);
                return;
              }
              if (!d || !placement || placement.invalid) return;
              const { start, length, kind, copy } = placement;
              const destination = lanes[placement.lane]?.track.track_id;
              const transfer =
                kind === "move" && destination && destination !== d.track;
              let steps: Step[];
              if (d.region && timeline) {
                const samples = (beat: number) =>
                  Math.round(
                    beatSeconds(timeline, beat) * timeline.sample_rate,
                  );
                steps = [
                  {
                    op: "audio_place",
                    region_id: d.region.region_id,
                    position_samples: samples(start),
                    ...(transfer ? { destination_track_id: destination } : {}),
                  },
                ];
              } else if (d.clip) {
                const clip_id = d.clip.clip_id;
                if (transfer) {
                  steps = [
                    ...(copy
                      ? [{ op: "clip_copy", clip_id, start: d.clip.start }]
                      : []),
                    {
                      op: "clip_transfer",
                      clip_id: copy ? "@created" : clip_id,
                      destination_track_id: destination,
                      start,
                    },
                  ];
                } else {
                  steps = [
                    {
                      op: copy ? "clip_copy" : "clip_place",
                      clip_id,
                      ...(d.edge ? { length } : { start }),
                    },
                  ];
                }
              } else {
                steps = [{ op: "clip_create", start, length }];
              }
              void commit(d.track, steps, "apply", d.revision);
            }}
            onDoubleClick={(e) => {
              const { l, c, r } = hit(e);
              if (l && c) {
                if (vocalEditorTarget) closeVocalEditor?.();
                choose(l.track.track_id, c);
                setEditing(true);
              } else if (l && r) {
                openVocalEditor(l.track.track_id, r.region_id);
              }
            }}
          />
        </div>
      </div>
      {clipMenu && (clip || region) && (
        <div
          className="clip-context-menu"
          role="group"
          aria-label="片段操作"
          style={{ left: clipMenu.x, top: clipMenu.y }}
        >
          <button
            autoFocus
            disabled={!clip || busy}
            onClick={() => {
              setClipMenu(undefined);
              setEditing(true);
            }}
          >
            编辑音符
          </button>
          <SplitPlayheadButton
            playhead={playhead}
            canSplit={() => splitPosition(playhead.read(), clip, region, timeline) !== undefined}
            busy={busy}
            onClick={() => clipAction("split")}
          />
          <button disabled={busy} onClick={() => clipAction("copy")}>
            复制片段
          </button>
          <button disabled={busy || !timeline} onClick={loopItem}>循环此片段</button>
          <button disabled={busy} onClick={() => clipAction("delete")}>
            删除
          </button>
        </div>
      )}
      {lanes.some((l) => l.track.track_id === menu) && (
        <div className="actions">
          {["复制轨道", "上移", "下移", "删除轨道"].map((label, j) => {
            const i = lanes.findIndex((l) => l.track.track_id === menu);
            return (
              <button
                key={label}
                disabled={
                  busy ||
                  (j === 1 && i === 0) ||
                  (j === 2 && i === lanes.length - 1)
                }
                onClick={() => {
                  setMenu("");
                  void commit(menu, [
                    j === 0
                      ? { op: "track_copy" }
                      : j === 3
                        ? { op: "track_delete" }
                        : {
                            op: "track_reorder",
                            index: i + (j === 1 ? -1 : 1),
                          },
                  ]);
                }}
              >
                {label}
              </button>
            );
          })}
        </div>
      )}
      {clip && lane && (
        <div className="actions">
          <strong>{lane.track.name}</strong>
          <button disabled={busy} onClick={() => clipAction("split", true)}>
            分割
          </button>
          <button disabled={busy} onClick={() => clipAction("copy")}>
            复制
          </button>
          <button onClick={() => setEditing(true)}>编辑音符</button>
          <button disabled={busy || !timeline} onClick={loopItem}>循环此片段</button>
          <button disabled={busy} onClick={() => clipAction("delete")}>
            删除
          </button>
        </div>
      )}
      {region && lane && timeline && (
        <div className="actions" key={region.region_id + ":" + rev}>
          {(["起点（拍）", "长度（拍）"] as const).map((label, i) => (
            <label key={label}>
              {label}
              <input
                type="number"
                step=".25"
                min={i ? 0.001 : 0}
                defaultValue={
                  i ? region.end_beat - region.start_beat : region.start_beat
                }
                onBlur={(e) => {
                  const b = Number(e.target.value);
                  if (
                    !Number.isFinite(b) ||
                    b < 0 ||
                    b ===
                      (i
                        ? region.end_beat - region.start_beat
                        : region.start_beat)
                  )
                    return;
                  const sec = (v: number) => beatSeconds(timeline, v),
                    rate = timeline.sample_rate;
                  void commit(lane.track.track_id, [
                    {
                      op: "audio_place",
                      region_id: region.region_id,
                      ...(i
                        ? {
                            length_samples: Math.round(
                              (sec(region.start_beat + b) -
                                sec(region.start_beat)) *
                                rate,
                            ),
                          }
                        : { position_samples: Math.round(sec(b) * rate) }),
                    },
                  ]);
                }}
              />
            </label>
          ))}
          <button disabled={busy || region.length_samples < 2} onClick={() => clipAction("split", true)}>
            分割
          </button>
          <button disabled={busy} onClick={() => clipAction("copy")}>
            复制
          </button>
          <button disabled={busy} onClick={loopItem}>循环此片段</button>
          <button disabled={busy} onClick={() => clipAction("delete")}>
            删除
          </button>
        </div>
      )}
      {editing && clip && lane && (
        <>
          <div
            role="separator"
            aria-label="调整钢琴卷帘高度"
            aria-orientation="horizontal"
            aria-valuemin={minRollHeight}
            aria-valuemax={maxRollHeight}
            aria-valuenow={effectiveRollHeight}
            aria-valuetext={`${effectiveRollHeight} 像素`}
            tabIndex={0}
            className="studio-split-resize roll-split-resize"
            title="拖动调整钢琴卷帘高度，双击恢复默认"
            onDoubleClick={() => setRollRatio(defaultRollRatio)}
            onKeyDown={event => {
              const heights: Record<string, number> = {
                ArrowUp: effectiveRollHeight + 28,
                ArrowDown: effectiveRollHeight - 28,
                Home: maxRollHeight,
                End: minRollHeight,
              };
              if (!Object.hasOwn(heights, event.key)) return;
              event.preventDefault();
              resizeRoll(heights[event.key]);
            }}
            onPointerDown={event => {
              if (event.button !== 0) return;
              const bounds = event.currentTarget.getBoundingClientRect();
              rollGrab.current = event.clientY - bounds.top;
              event.currentTarget.setPointerCapture(event.pointerId);
            }}
            onPointerMove={event => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              const arrangerBounds = arrangerRef.current?.getBoundingClientRect();
              if (!arrangerBounds) return;
              resizeRoll(arrangerBounds.bottom - event.clientY + rollGrab.current);
            }}
          />
          <PianoRoll
          title={
            lane.track.name +
            " · 第 " +
            (barAt(timeline!, clip.start) + 1) +
            "–" +
            (barAt(timeline!, clip.start + clip.length - 0.00001) + 1) +
            " 小节"
          }
          timeline={timeline!}
          key={lane.track.track_id + ":" + clip.clip_id}
          clip={clip}
          invariants={invariants}
          playhead={playing ? playhead : undefined}
          clipStartBeat={clip.start}
          drums={lane.track.sound_binding?.midi_channel === 9}
          busy={busy}
          rendering={rendering}
          auditionClip={() =>
            auditionTrack(lane.track.track_id, itemRange(clip.start, clip.start + clip.length))
          }
          close={() => setEditing(false)}
          submitValues={(noteId, values) => submitRollValues(lane.track.track_id, clip, noteId, values)}
          submit={(notes, clipLength) => {
            if (locked.current) return;
            const steps: Step[] = [
              { op: "clip_notes", clip_id: clip.clip_id, notes },
            ];
            if (clipLength !== undefined)
              steps.push({
                op: "clip_place",
                clip_id: clip.clip_id === "@legacy" ? "@created" : clip.clip_id,
                length: clipLength,
              });
            void commit(lane.track.track_id, steps);
          }}
          />
        </>
      )}
      {vocalEditRegion && vocalEditorTarget && vocalEditorCallbacks && commitVocalPatch && timeline && <VocalEditor
        key={JSON.stringify(vocalEditorTarget)}
        taskId={id} trackId={vocalEditorTarget.trackId} region={vocalEditRegion} revision={rev} timeline={timeline}
        {...vocalEditorCallbacks} onCommitPatch={commitVocalPatch}
        onAuditionInArranger={lanes.length > 1
          ? () => locateVocalAudition(vocalEditorTarget.trackId, vocalEditRegion) : undefined}
      />}
      {midiDraft && <MidiImportPanel id={id} draft={midiDraft} close={closeMidi} imported={midiImported} />}
    </section>
    {mixer && mixState && dockHandle}
    {mixer && mixState && <Mixer id={id} state={mixState} busy={busy || optimization.pending || optimization.busy} act={act}
      focus={focus} targets={targets} songEnd={songEnd} chorus={chorus}
      onFocus={track => { choose(track); setMultiTracks([]); setEditing(false); }}
      close={() => onMixer(false)} onRebind={onRebind} presetLabel={presetLabel} roles={invariants?.trackRoles}
      audition={auditionTrack} rendering={rendering} optimization={optimization}
      trackLock={trackMixLock} bar={transport.range[0]}
      preview={mixResult && <MixPreview result={mixResult} side={currentMix ? side : undefined}
        aligned={aligned} setAligned={setAligned} expired={expired} busy={switching || rendering || optimization.busy}
        mono={monoMix} setMono={setMonoMix} looping={loopMix} setLooping={setLoopMix}
        range={transport.range} sections={invariants?.sections} preview={optimization.preview} resign={optimization.resign}
        choose={next => void switchPreview(next)}/>}
      readingTrack={playback?.trackId}
      reading={playback?.revision === rev && !playback.comparisonId ? playback.meter : undefined} />}
    {recordingAvailable && vocalTarget && <VocalRecordingBar taskId={id} target={vocalTarget}
      blocked={vocalRecordingBlocked || busy} onClose={closeVocalRecording} onImported={async result => {
        await refresh();
        if (alive.current) setPick({ explicit: true, track: result.track_id, region: result.region_id });
      }} />}
    {renderReferenceDock && dockHandle}
    {renderReferenceDock?.({
      audio: referenceAudio,
      stemAudio: referenceStemAudio,
      revision: rev,
      isEmptyProject: lanes.length === 0,
      renderRange: transport.range,
      renderSeconds: timeline && beatSeconds(timeline, barBeat(timeline, transport.range[1])) -
        beatSeconds(timeline, barBeat(timeline, transport.range[0] - 1)),
      onPlay: () => {
        if (suspendWorkbenchPlayback) {
          referenceAudio.current?.pause();
          referenceStemAudio.current?.pause();
        } else audio.current?.pause();
      },
      onImported: () => { if (alive.current) void loadArrangement(++requests.current); },
      onSaved: bundle => {
        if (!alive.current) return;
        setBassReferenceId(bundle);
        setBassReferenceStart("1");
        setBassStatus("参考曲已保存，可从「重编贝斯」生成候选。");
      },
    })}
    </>
  );
}
