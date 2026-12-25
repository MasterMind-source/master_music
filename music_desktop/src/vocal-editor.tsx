import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { createPlayhead } from "./arranger-playhead";
import type { VocalEditSpec, VocalNoteBubble, VocalPatchInput } from "./desktop-types";
import { describeError } from "./error-codes";
import { clamp, inScale, pitchClasses } from "./piano-roll-utils";
import { canvasColors, useTheme } from "./theme";
import { beatSeconds, secondsBeat, visibleBarlines } from "./transport";
import {
  buildMergePatch, buildNotePatch, buildResetPatch, buildScalePatch, buildSplitPatch,
  createVocalEditorController, frameToX, hitTestNote, mapWarpFrame, midiToY,
  noteBounds, reduceVocalEditor, scaleSettings, xToFrame, yToMidi,
} from "./vocal-editor-model";
import type { VocalEditorProps, VocalLayout, VocalNoteHit, VocalWindow } from "./vocal-editor-model";

const rulerWidth = 44;
const rulerHeight = 36;
const highMidi = 84;
const lowMidi = 36;
const pitchRows = highMidi - lowMidi + 1;
const pitchName = (midi: number) => pitchClasses[midi % 12] + (Math.floor(midi / 12) - 1);
const modes = {
  chromatic: ["半音阶", "off"],
  major: ["大调", "major"],
  minor: ["小调", "minor"],
  pentatonic_major: ["五声大调", "majorPentatonic"],
  pentatonic_minor: ["五声小调", "minorPentatonic"],
} as const;
const emptyWindow: VocalWindow = { notes: [], pitch_frames: [] };
const emptyRanges: readonly Range[] = [];
const percent = (value: number) => `${Math.round(value * 100)}%`;
type Settings = ReturnType<typeof scaleSettings>;
type Palette = ReturnType<typeof canvasColors>;
type Range = Pick<VocalNoteBubble, "start_frame" | "end_frame">;
type Point = { x: number; y: number };
type Size = { width: number; height: number };
type Gesture = { id: number; start: Point } & (
  { kind: "seek" } |
  { kind: "note"; hit: VocalNoteHit; layout: VocalLayout; move?: { dx: number; dy: number; layout: VocalLayout } }
);
type Audition = {
  moving: boolean;
  frame: number;
  source?: { node: AudioBufferSourceNode; started: number; end: number };
};

function editorError(error: unknown) {
  const fields = error as { code?: unknown; message?: unknown } | undefined;
  const message = typeof fields?.message === "string" ? fields.message : typeof error === "string" ? error : "";
  const prefix = /^(?:Error:\s*)?(?:Error invoking remote method ['"][^'"]+['"]:\s*)?(?:Error:\s*)?/;
  const code = typeof fields?.code === "string" ? fields.code : message.replace(prefix, "").split(/[:\s]/)[0];
  const guidance = describeError({ code });
  if (guidance.code.startsWith("MM-VOCAL-")) return { code: guidance.code, title: guidance.title };
  const mapped = describeError({ code: "vocal_synth_failed" });
  return { code: mapped.code, title: mapped.title };
}

function drawingContext(canvas: HTMLCanvasElement | null, { width, height }: Size, dpr: number) {
  if (!canvas || width <= 0 || height <= 0) return;
  const w = Math.round(width * dpr), h = Math.round(height * dpr);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const g = canvas.getContext("2d");
  g?.setTransform(dpr, 0, 0, dpr, 0, 0);
  g?.clearRect(0, 0, width, height);
  return g;
}

function plot(g: CanvasRenderingContext2D, width: number, height: number) {
  g.beginPath();
  g.rect(rulerWidth, rulerHeight, width, height);
  g.clip();
  g.translate(rulerWidth, rulerHeight);
}

function drawBase(g: CanvasRenderingContext2D, size: Size, v: VocalLayout, colors: Palette,
  settings: Settings, region: VocalEditorProps["region"], timeline: VocalEditorProps["timeline"],
  endFrame: number, sampleRate: number, pitchFrames: VocalWindow["pitch_frames"], hop: number) {
  const width = size.width - rulerWidth, height = size.height - rulerHeight;
  if (width <= 0 || height <= 0) return;
  const matchesScale = (midi: number) => inScale(midi, settings.scale_root, modes[settings.scale_mode][1]);
  g.fillStyle = colors["bg-canvas"];
  g.fillRect(0, 0, size.width, size.height);
  g.save();
  plot(g, width, height);
  for (let midi = highMidi; midi >= lowMidi; midi--) {
    const y = midiToY(midi, v) - v.rowHeight / 2;
    g.fillStyle = matchesScale(midi) ? colors["bg-canvas"] : colors["bg-subtle"];
    g.fillRect(0, y, width, v.rowHeight);
    g.fillStyle = midi % 12 === 0 ? colors["line-strong"] : colors.line;
    g.fillRect(0, Math.floor(y), width, 1);
  }

  const peaks = region.peaks;
  g.fillStyle = colors.wave;
  g.globalAlpha = 0.20;
  const envelope = (frame: number, next: number, amplitude: number) => {
    const left = Math.max(0, frameToX(frame, v));
    const right = Math.min(width, frameToX(Math.min(endFrame, next), v));
    if (right <= left || !Number.isFinite(amplitude)) return;
    const h = height * clamp(amplitude, 0, 1) * 0.76;
    g.fillRect(left, (height - h) / 2, Math.max(1, right - left), h);
  };
  if (peaks?.length) {
    const stride = Math.ceil(region.length_samples / peaks.length) * sampleRate / timeline.sample_rate;
    peaks.forEach((peak, index) => {
      const frame = v.startFrame + index * stride;
      envelope(frame, frame + stride, peak);
    });
  } else {
    for (const frame of pitchFrames) {
      if (frame.start_frame + hop > v.startFrame)
        envelope(Math.max(v.startFrame, frame.start_frame), frame.start_frame + hop, frame.rms);
    }
  }
  g.restore();

  g.fillStyle = colors["bg-sidebar"];
  g.fillRect(0, 0, size.width, rulerHeight);
  g.fillRect(0, rulerHeight, rulerWidth, height);
  g.save();
  g.beginPath();
  g.rect(0, rulerHeight, rulerWidth, height);
  g.clip();
  g.font = "11px ui-monospace, monospace";
  g.textBaseline = "middle";
  g.textAlign = "right";
  for (let midi = highMidi; midi >= lowMidi; midi--) {
    const y = rulerHeight + midiToY(midi, v);
    g.fillStyle = matchesScale(midi) ? colors["ink-muted"] : colors["ink-faint"];
    if (midi % 12 === 0 || v.rowHeight >= 19) g.fillText(pitchName(midi), rulerWidth - 8, y);
    g.fillRect(rulerWidth - 3, Math.round(y), 3, 1);
  }
  g.restore();

  const leftSeconds = (xToFrame(0, v) - v.startFrame) / sampleRate;
  const rightSeconds = (xToFrame(width, v) - v.startFrame) / sampleRate;
  const regionSeconds = region.position_samples / timeline.sample_rate;
  const pixelsPerSecond = v.pixelsPerFrame * sampleRate;
  g.save();
  g.beginPath();
  g.rect(rulerWidth, 0, width, size.height);
  g.clip();
  g.font = "10px ui-monospace, monospace";
  g.textBaseline = "middle";
  let lastLabel = -Infinity;
  for (const { bar, beat } of visibleBarlines(timeline,
    secondsBeat(timeline, regionSeconds + leftSeconds), secondsBeat(timeline, regionSeconds + rightSeconds))) {
    const second = beatSeconds(timeline, beat) - regionSeconds;
    const x = frameToX(v.startFrame + second * sampleRate, v) + rulerWidth;
    g.fillStyle = colors.barline;
    g.fillRect(Math.round(x), 0, 1, size.height);
    if (x - lastLabel >= 28) {
      g.fillStyle = colors["ink-muted"];
      g.fillText(String(bar + 1), x + 4, 9);
      lastLabel = x;
    }
  }
  const step = [0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60].find(seconds => seconds * pixelsPerSecond >= 62) ?? 60;
  for (let tick = Math.ceil(leftSeconds / step); tick * step <= rightSeconds; tick++) {
    const time = tick * step;
    const x = rulerWidth + frameToX(v.startFrame + time * sampleRate, v);
    g.fillStyle = colors.line;
    g.fillRect(Math.round(x), rulerHeight - 5, 1, 5);
    g.fillStyle = colors["ink-muted"];
    g.fillText(`${Number(time.toFixed(2))} s`, x + 4, 26);
  }
  g.restore();

  g.fillStyle = colors.line;
  g.fillRect(0, rulerHeight - 1, size.width, 1);
  g.fillRect(rulerWidth - 1, 0, 1, size.height);
}

function highlighted(note: Range, ranges: readonly Range[]) {
  return ranges.some(range => range.start_frame < note.end_frame && note.start_frame < range.end_frame);
}

function drawOverlay(g: CanvasRenderingContext2D, size: Size, v: VocalLayout, colors: Palette,
  window: VocalWindow, selection: readonly VocalNoteBubble[], ranges: readonly Range[],
  edit: VocalEditSpec | null, preview: VocalEditSpec | undefined, original: boolean, hop: number, endFrame: number) {
  const width = Math.min(size.width - rulerWidth, frameToX(endFrame, v)), height = size.height - rulerHeight;
  if (width <= 0 || height <= 0) return;
  const shown = original ? null : preview ?? edit;
  const boxes = window.notes.map(note => {
    const bounds = noteBounds(note, v, shown);
    const pitchDelta = preview && !original ? bounds.y - noteBounds(note, v, edit).y : 0;
    return { note, bounds, pitchDelta };
  });
  g.save();
  plot(g, width, height);
  g.font = "10px ui-monospace, monospace";
  g.textBaseline = "middle";
  for (const { note, bounds: { left, right, y, height: row } } of boxes) {
    if (right <= 0 || left >= width || y < -row || y > height + row) continue;
    const selected = selection.some(item => item.start_frame === note.start_frame);
    const ai = highlighted(note, ranges);
    const bubble = Math.max(1, right - left - 1);
    g.beginPath();
    g.roundRect(left + 0.5, y - row / 2 + 1.5, bubble, row - 3, 4);
    g.fillStyle = colors.ink;
    g.globalAlpha = selected ? 0.19 : 0.10;
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = ai ? colors["focus-ring"] : selected ? colors.ink : colors["ink-faint"];
    g.lineWidth = ai || selected ? 1.5 : 0.75;
    g.stroke();
    if (bubble >= 30) {
      g.fillStyle = colors.ink;
      const midi = clamp(Math.round(yToMidi(y, v)), 0, 127);
      g.fillText(pitchName(midi), left + 5, y, bubble - 9);
    }
  }

  g.beginPath();
  g.strokeStyle = "#d94848";
  g.lineWidth = 1.35;
  g.lineJoin = "round";
  let previous = -Infinity, noteIndex = 0;
  for (const frame of window.pitch_frames) {
    if (!(frame.f0_hz > 0)) {
      previous = -Infinity;
      continue;
    }
    const hz = original ? frame.f0_hz : frame.target_f0_hz ?? frame.f0_hz;
    if (!(hz > 0)) { previous = -Infinity; continue; }
    const center = frame.start_frame + hop / 2;
    while (boxes[noteIndex]?.note.end_frame <= center) noteIndex++;
    const box = boxes[noteIndex];
    const pitchDelta = box && box.note.start_frame <= center ? box.pitchDelta : 0;
    const x = frameToX(mapWarpFrame(center, shown?.warp_anchors), v);
    const y = midiToY(69 + 12 * Math.log2(hz / 440), v) + pitchDelta;
    if (frame.start_frame - previous <= hop) g.lineTo(x, y);
    else {
      // A voiced island may contain just one hop.
      g.moveTo(x, y);
      g.lineTo(x + 0.5, y);
    }
    previous = frame.start_frame;
  }
  g.stroke();
  g.restore();
}

function Parameter({ label, hook, value, min = 0, max = 1, step = 0.01, format = percent, disabled, apply }: {
  label: string; hook: string; value: number; min?: number; max?: number; step?: number;
  format?: (value: number) => string; disabled: boolean; apply: (value: number) => void;
}) {
  const [draft, setDraft] = useState<number>();
  const pending = useRef<number | undefined>(undefined);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const adjusting = useRef(false);
  useEffect(() => {
    if (disabled) discard();
    return () => clearTimeout(timer.current);
  }, [disabled]);
  function discard() {
    clearTimeout(timer.current);
    adjusting.current = false;
    pending.current = undefined;
    setDraft(undefined);
  }
  function finish() {
    const next = pending.current;
    discard();
    if (!disabled && next !== undefined && next !== value) apply(next);
  }
  return <label className="vocal-editor-parameter">
    {label}
    <input type="range" min={min} max={max} step={step} value={draft ?? value} disabled={disabled}
      data-testid={hook} aria-valuetext={format(draft ?? value)}
      onChange={event => {
        const next = event.currentTarget.valueAsNumber;
        pending.current = next;
        setDraft(next);
        clearTimeout(timer.current);
        if (!adjusting.current) timer.current = setTimeout(finish, 220);
      }}
      onPointerDown={event => {
        clearTimeout(timer.current);
        adjusting.current = true;
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onKeyDown={() => { adjusting.current = true; }}
      onPointerUp={finish} onKeyUp={finish} onBlur={finish}
      onPointerCancel={discard} onLostPointerCapture={finish} />
    <output>{format(draft ?? value)}</output>
  </label>;
}

type VocalEditorViewProps = VocalEditorProps & {
  candidateKey?: string;
  candidateEdit?: VocalEditSpec | null;
  highlightedSourceSha256?: string;
  onClearHighlights?: () => void;
  onAuditionInArranger?: () => void;
};

export function VocalEditor(props: VocalEditorViewProps) {
  const region = props.candidateKey ? { ...props.region, vocal_edit: props.candidateEdit ?? undefined } : props.region;
  return <VocalEditorCanvas key={props.candidateKey ?? "live"} {...props} region={region} />;
}

function VocalEditorCanvas(props: VocalEditorViewProps) {
  const { region, timeline, candidateKey } = props;
  const [controller] = useState(() => createVocalEditorController(props));
  const [localPlayhead] = useState(() => createPlayhead(secondsBeat(timeline, region.position_samples / timeline.sample_rate)));
  const playhead = props.playhead ?? localPlayhead;
  const [state, setState] = useState(controller.state);
  const [hop, setHop] = useState(0);
  const [analysisAttempt, retryAnalysis] = useState(0);
  const [analysisLoading, setAnalysisLoading] = useState(true);
  const [error, setError] = useState<ReturnType<typeof editorError>>();
  const [windowData, setWindowData] = useState(emptyWindow);
  const [selection, select] = useState<VocalNoteBubble[]>([]);
  const [preview, setPreview] = useState<VocalEditSpec>();
  const [gesturing, setGesturing] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [size, setSize] = useState({ width: 0, height: 0, dpr: 1 });
  const [scroll, setScroll] = useState({ x: 0, y: 0 });
  const [zoom, setZoom] = useState({ x: 130, y: 15 });
  const viewport = useRef<HTMLDivElement>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const scrollAfterZoom = useRef<Point | undefined>(undefined);
  const gesture = useRef<Gesture | undefined>(undefined);
  const centered = useRef(false);
  const centeredHighlight = useRef<readonly Range[] | undefined>(undefined);
  const sourcePath = useRef(region.source);
  const active = useRef(true);
  const writing = useRef(false);
  const audio = useRef<AudioContext | undefined>(undefined);
  const audition = useRef<Audition | undefined>(undefined);
  const animation = useRef(0);
  const dragTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastDragAudio = useRef(-Infinity);
  const theme = useTheme();
  const colors = useMemo(canvasColors, [theme]);

  const { edit, abBypass, context } = state;
  const highlightedNoteRanges = !props.highlightedSourceSha256 || props.highlightedSourceSha256 === context.sourceSha256
    ? props.highlightedNoteRanges ?? emptyRanges : emptyRanges;
  const settings = useMemo(() => scaleSettings(edit ?? undefined), [edit]);
  const sampleRate = context.sampleRate || timeline.sample_rate;
  const sourceStart = Math.min(Math.round(region.offset_samples * sampleRate / timeline.sample_rate),
    Math.max(0, context.totalFrames - 1));
  const sourceEnd = Math.min(context.totalFrames,
    Math.round((region.offset_samples + region.length_samples) * sampleRate / timeline.sample_rate));
  const regionSeconds = region.position_samples / timeline.sample_rate;
  const regionBeat = secondsBeat(timeline, regionSeconds);
  const width = Math.max(0, size.width - rulerWidth);
  const height = Math.max(0, size.height - rulerHeight);
  const contentWidth = Math.max(size.width, rulerWidth + (sourceEnd - sourceStart) * zoom.x / sampleRate);
  const contentHeight = Math.max(size.height, rulerHeight + pitchRows * zoom.y);
  const layout = useMemo<VocalLayout>(() => ({
    startFrame: sourceStart, pixelsPerFrame: zoom.x / sampleRate, highMidi, rowHeight: zoom.y,
    scrollLeft: scroll.x, scrollTop: scroll.y,
  }), [sourceStart, zoom, sampleRate, scroll]);
  const anchors = abBypass ? undefined : edit?.warp_anchors;
  const pageStride = Math.max(1, hop * 32);
  const queryStart = Math.max(0, Math.floor(mapWarpFrame(xToFrame(0, layout), anchors, true) / pageStride) * pageStride - hop);
  const queryEnd = Math.min(context.totalFrames, Math.ceil(mapWarpFrame(
    Math.min(sourceEnd, xToFrame(width, layout)), anchors, true) / pageStride) * pageStride + hop);
  const busy = !hop || committing || gesturing || sourceStart >= sourceEnd;
  const editBlocked = busy || !!candidateKey;

  function beatFor(frame: number) {
    return secondsBeat(timeline, regionSeconds + (frame - sourceStart) / sampleRate);
  }

  function frameFor(beat: number) {
    return sourceStart + Math.round((beatSeconds(timeline, beat) - regionSeconds) * sampleRate);
  }

  function currentFrame() {
    const job = audition.current;
    if (job?.moving) {
      if (!job.source || !audio.current) return job.frame;
      const frames = Math.round((audio.current.currentTime - job.source.started) * sampleRate);
      return clamp(job.frame + frames, job.frame, job.source.end);
    }
    const frame = frameFor(playhead.read());
    return frame >= sourceStart && frame <= sourceEnd
      ? frame : clamp(controller.state.auditionFrame, sourceStart, sourceEnd);
  }

  function stopAudio() {
    const job = audition.current;
    audition.current = undefined;
    cancelAnimationFrame(animation.current);
    if (job?.source) {
      job.source.node.onended = null;
      job.source.node.stop();
      job.source.node.disconnect();
      job.source = undefined;
    }
  }

  function clearDragAudio() {
    clearTimeout(dragTimer.current);
    dragTimer.current = undefined;
    lastDragAudio.current = -Infinity;
  }

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      controller.cancelPending();
      clearDragAudio();
      stopAudio();
      const context = audio.current;
      audio.current = undefined;
      if (context) void context.close().catch(() => {});
    };
  }, [controller]);

  useLayoutEffect(() => {
    const old = controller.state;
    controller.sync(props);
    const next = controller.state;
    const sourceChanged = sourcePath.current !== region.source;
    sourcePath.current = region.source;
    if (next === old) return;
    const before = old.context, after = next.context;
    if (sourceChanged || before.sourceSha256 !== after.sourceSha256 || before.sampleRate !== after.sampleRate ||
        before.totalFrames !== after.totalFrames || before.taskId !== after.taskId ||
        before.trackId !== after.trackId || before.regionId !== after.regionId) {
      setHop(0);
      setAnalysisLoading(true);
      setWindowData(emptyWindow);
      centered.current = false;
      scrollAfterZoom.current = { x: 0, y: 0 };
    } else if (before.revision !== after.revision || old.edit !== next.edit) {
      setWindowData(emptyWindow);
    }
    gesture.current = undefined;
    clearDragAudio();
    stopAudio();
    setGesturing(false);
    setPlaying(false);
    setPreview(undefined);
    select([]);
    setState(next);
  }, [props, controller]);

  useLayoutEffect(() => {
    localPlayhead.move(regionBeat);
  }, [localPlayhead, region.region_id, regionBeat]);

  useEffect(() => {
    if (hop || !active.current) return;
    let current = true;
    setError(undefined);
    setAnalysisLoading(true);
    void controller.analyze().then(result => {
      if (!current || !active.current) return;
      if (!result) throw Error("invalid_vocal_analysis");
      setState(controller.state);
      setHop(result.hop_samples);
    }).catch(reason => {
      if (current && active.current) setError(editorError(reason));
    }).finally(() => {
      if (current && active.current) setAnalysisLoading(false);
    });
    return () => { current = false; };
  }, [controller, hop, region.source, context.taskId, context.trackId, context.regionId, context.sourceSha256,
    context.sampleRate, context.totalFrames, context.revision, analysisAttempt]);

  useEffect(() => {
    if (!hop || width <= 0 || queryStart >= queryEnd || gesturing || committing) return;
    let current = true;
    const timer = setTimeout(() => {
      void controller.queryWindow(queryStart, queryEnd).then(result => {
        if (current && active.current && result) setWindowData(result);
      }).catch(reason => {
        if (current && active.current) setError(editorError(reason));
      });
    }, 45);
    return () => { current = false; clearTimeout(timer); };
  }, [controller, hop, width, queryStart, queryEnd, gesturing, committing, context]);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view) return;
    const measure = () => setSize({
      width: view.clientWidth, height: view.clientHeight, dpr: window.devicePixelRatio || 1,
    });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    window.addEventListener("resize", measure);
    return () => { observer.disconnect(); window.removeEventListener("resize", measure); };
  }, []);

  useLayoutEffect(() => {
    const view = viewport.current;
    if (!view || !height) return;
    if (hop && width && highlightedNoteRanges.length && centeredHighlight.current !== highlightedNoteRanges) {
      centeredHighlight.current = highlightedNoteRanges;
      const first = highlightedNoteRanges.reduce((best, range) => {
        const start = mapWarpFrame(range.start_frame, anchors);
        const end = mapWarpFrame(range.end_frame, anchors);
        return end > sourceStart && start < sourceEnd ? Math.min(best, Math.max(sourceStart, start)) : best;
      }, Infinity);
      if (Number.isFinite(first)) {
        view.scrollLeft = Math.max(0, (first - sourceStart) * zoom.x / sampleRate - width / 8);
        centered.current = false;
        setScroll({ x: view.scrollLeft, y: view.scrollTop });
        return;
      }
    }
    if (scrollAfterZoom.current) {
      const { x, y } = scrollAfterZoom.current;
      scrollAfterZoom.current = undefined;
      view.scrollLeft = x;
      view.scrollTop = y;
    } else if (!centered.current && windowData.notes.length) {
      const mean = windowData.notes.reduce((sum, note) => sum + note.center_midi, 0) / windowData.notes.length;
      view.scrollTop = (highMidi + 0.5 - clamp(mean, lowMidi, highMidi)) * zoom.y - height / 2;
      centered.current = true;
    } else return;
    setScroll({ x: view.scrollLeft, y: view.scrollTop });
  }, [contentWidth, contentHeight, height, zoom, region.source, windowData.notes,
    anchors, highlightedNoteRanges, hop, sampleRate, sourceStart, sourceEnd, width]);

  useEffect(() => {
    const view = viewport.current;
    if (!view) return;
    function wheel(event: WheelEvent) {
      if (!view || (!event.ctrlKey && !event.altKey && !event.shiftKey && !gesture.current)) return;
      event.preventDefault();
      if (gesture.current) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientHeight : 1;
      const delta = (event.deltaY || event.deltaX) * unit;
      if (event.ctrlKey || event.altKey) {
        const bounds = view.getBoundingClientRect();
        const x = Math.max(0, event.clientX - bounds.left - rulerWidth);
        const y = Math.max(0, event.clientY - bounds.top - rulerHeight);
        const factor = Math.exp(-clamp(delta, -200, 200) * 0.0025);
        const next = {
          x: event.ctrlKey ? clamp(zoom.x * factor, 24, 1600) : zoom.x,
          y: event.altKey ? clamp(zoom.y * factor, 8, 42) : zoom.y,
        };
        scrollAfterZoom.current = {
          x: (view.scrollLeft + x) * next.x / zoom.x - x,
          y: (view.scrollTop + y) * next.y / zoom.y - y,
        };
        setZoom(next);
      } else view.scrollLeft += delta;
    }
    view.addEventListener("wheel", wheel, { passive: false });
    return () => view.removeEventListener("wheel", wheel);
  }, [zoom]);

  const waveformFrames = region.peaks?.length ? emptyWindow.pitch_frames : windowData.pitch_frames;
  useLayoutEffect(() => {
    const g = drawingContext(base.current, size, size.dpr);
    if (g) drawBase(g, size, layout, colors, settings, region, timeline, sourceEnd, sampleRate, waveformFrames, hop);
  }, [size, layout, colors, settings, region, timeline, sourceEnd, sampleRate, waveformFrames, hop]);

  useLayoutEffect(() => {
    const g = drawingContext(overlay.current, size, size.dpr);
    if (g) drawOverlay(g, size, layout, colors, windowData, selection, highlightedNoteRanges, edit, preview, abBypass, hop, sourceEnd);
  }, [size, layout, colors, windowData, selection, highlightedNoteRanges, edit, preview, abBypass, hop, sourceEnd]);

  useLayoutEffect(() => {
    const node = line.current;
    if (!node) return;
    const draw = (beat: number) => {
      const frame = sourceStart + Math.round((beatSeconds(timeline, beat) - regionSeconds) * sampleRate);
      const x = frameToX(frame, layout);
      node.hidden = !hop || frame < sourceStart || frame > sourceEnd || x < 0 || x >= width;
      if (!node.hidden) node.style.transform = `translateX(${x}px)`;
    };
    draw(playhead.read());
    return playhead.subscribe(draw);
  }, [playhead, layout, sourceStart, sourceEnd, regionSeconds, timeline, sampleRate, width, hop]);

  function seek(frame: number) {
    const next = clamp(frame, sourceStart, sourceEnd);
    if (next !== controller.state.auditionFrame) setState(controller.dispatch({ type: "seek", frame: next }));
    playhead.move(beatFor(next));
    return next;
  }

  function prepareAudio() {
    const context = audio.current ?? (audio.current = new AudioContext());
    void context.resume().catch(() => {});
    return context;
  }

  async function playWindow(job: Audition, end: number) {
    try {
      const context = prepareAudio();
      const result = await controller.dryPreview(job.frame, end);
      if (audition.current !== job) return;
      if (!result) throw Error("vocal_synth_failed");
      // Direct WAV decoding works under the renderer's default-deny CSP.
      const decoded = atob(result.wav_base64);
      const bytes = new Uint8Array(decoded.length);
      for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
      const buffer = await context.decodeAudioData(bytes.buffer);
      if (audition.current !== job) return;
      await context.resume();
      if (audition.current !== job) return;
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.connect(context.destination);
      const started = context.currentTime;
      node.start(started);
      job.source = { node, started, end: result.end_frame };
      node.onended = () => {
        node.disconnect();
        if (audition.current !== job) return;
        job.source = undefined;
        job.frame = result.end_frame;
        cancelAnimationFrame(animation.current);
        if (job.moving) playhead.move(beatFor(job.frame));
        if (job.moving && job.frame < sourceEnd) {
          void playWindow(job, Math.min(sourceEnd, job.frame + sampleRate * 8));
        } else {
          audition.current = undefined;
          if (job.moving) {
            seek(job.frame);
            setPlaying(false);
          }
        }
      };
      if (job.moving) {
        const tick = () => {
          if (audition.current !== job || !job.source) return;
          playhead.move(beatFor(currentFrame()));
          animation.current = requestAnimationFrame(tick);
        };
        tick();
      }
    } catch (reason) {
      if (audition.current !== job || !active.current) return;
      stopAudio();
      if (job.moving) setPlaying(false);
      setError(editorError(reason));
    }
  }

  function startPlayback(frame: number) {
    if (frame >= sourceEnd) return;
    setError(undefined);
    const job = { moving: true, frame };
    audition.current = job;
    setPlaying(true);
    void playWindow(job, Math.min(sourceEnd, frame + sampleRate * 8));
  }

  function togglePlayback() {
    if (busy) return;
    const frame = currentFrame();
    if (audition.current?.moving) {
      stopAudio();
      controller.cancelPending();
      seek(frame);
      setState(controller.state);
      setPlaying(false);
    } else {
      startPlayback(seek(frame >= sourceEnd ? sourceStart : frame));
    }
  }

  function toggleAB() {
    if (busy) return;
    const resume = audition.current?.moving;
    const frame = currentFrame();
    stopAudio();
    seek(frame);
    setState(controller.dispatch({ type: "toggleAB" }));
    setPlaying(false);
    if (resume) startPlayback(frame);
  }

  async function commit(run: () => ReturnType<typeof controller.commitPatch>, clearSelection = false) {
    if (candidateKey || writing.current || !active.current) return;
    writing.current = true;
    setCommitting(true);
    setError(undefined);
    const frame = currentFrame();
    stopAudio();
    setPlaying(false);
    playhead.move(beatFor(frame));
    try {
      const result = await run();
      if (result && active.current && clearSelection) {
        select([]);
        setWindowData(emptyWindow);
      }
    } catch (reason) {
      controller.cancelPending();
      if (active.current) setError(editorError(reason));
    } finally {
      writing.current = false;
      if (active.current) {
        setState(controller.state);
        setCommitting(false);
        setPreview(undefined);
      }
    }
  }

  function change(build: () => VocalPatchInput, clearSelection = false) {
    if (!editBlocked) void commit(() => controller.commitPatch(build()), clearSelection);
  }

  const pointerStart = useRef({ startClientX: 0, startClientY: 0, firstSelection: false });

  function point(event: ReactPointerEvent<HTMLCanvasElement>, start?: Point) {
    // Keep the pointer-down coordinate system even if the canvas moves.
    if (start) {
      const { startClientX, startClientY } = pointerStart.current;
      return { x: start.x + (event.clientX - startClientX), y: start.y + (event.clientY - startClientY) };
    }
    const box = event.currentTarget.getBoundingClientRect();
    return { x: event.clientX - box.left - rulerWidth, y: event.clientY - box.top - rulerHeight };
  }

  function startGesture(event: ReactPointerEvent<HTMLCanvasElement>) {
    if (busy || writing.current || gesture.current || event.button !== 0) return;
    const p = point(event);
    if (p.x < 0 || p.x > width || xToFrame(p.x, layout) > sourceEnd) return;
    pointerStart.current = { startClientX: event.clientX, startClientY: event.clientY, firstSelection: !selection.length };
    if (p.y >= 0) {
      if (candidateKey) return;
      const hit = hitTestNote(windowData.notes, p.x, p.y, layout, abBypass ? null : edit);
      if (!hit) { if (!event.shiftKey) select([]); return; }
      // Keep the first selection's parameter bar from moving the note under the pointer.
      if (selection.length) select(previous => event.shiftKey
        ? previous.some(note => note.start_frame === hit.note.start_frame)
          ? previous.filter(note => note.start_frame !== hit.note.start_frame)
          : [...previous, hit.note]
        : [hit.note]);
      gesture.current = { id: event.pointerId, kind: "note", start: p, hit, layout };
      try { prepareAudio(); } catch { /* Playback reports the error if a preview is requested. */ }
    } else {
      gesture.current = { id: event.pointerId, kind: "seek", start: p };
      stopAudio();
      setPlaying(false);
      controller.cancelPending();
      seek(xToFrame(p.x, layout));
      setState(controller.state);
    }
    setGesturing(true);
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function queueDragAudio() {
    if (dragTimer.current !== undefined) return;
    dragTimer.current = setTimeout(() => {
      dragTimer.current = undefined;
      const drag = gesture.current;
      if (drag?.kind !== "note" || !drag.move) return;
      lastDragAudio.current = performance.now();
      stopAudio();
      const next = controller.dispatch({ type: "moveDrag", ...drag.move });
      const candidate = next.drag?.overlay?.preview;
      if (!candidate) return;
      const frame = Math.max(sourceStart, mapWarpFrame(drag.hit.note.start_frame, candidate.warp_anchors));
      const end = Math.min(sourceEnd, frame + Math.round(sampleRate * 0.38));
      if (Math.round(frame) >= Math.round(end)) return;
      const job = { moving: false, frame };
      audition.current = job;
      void playWindow(job, end);
    }, Math.max(0, 120 - (performance.now() - lastDragAudio.current)));
  }

  function moveNote(drag: Extract<Gesture, { kind: "note" }>, p: Point, auditionMove: boolean) {
    const dx = p.x - drag.start.x, dy = p.y - drag.start.y;
    if (!drag.move && Math.abs(drag.hit.part === "body" ? dy : dx) < 2) return;
    if (!drag.move) {
      const frame = currentFrame();
      stopAudio();
      setPlaying(false);
      seek(frame);
      if (controller.state.abBypass) setState(controller.dispatch({ type: "toggleAB" }));
      controller.dispatch({ type: "beginDrag", hit: drag.hit });
    }
    if (drag.move?.dx === dx && drag.move?.dy === dy) return;
    drag.move = { dx, dy, layout: drag.layout };
    // Paint every pointer move. Only sampled positions go to the audition channel.
    try {
      const next = reduceVocalEditor(controller.state, { type: "moveDrag", ...drag.move });
      setPreview(next.drag?.overlay?.preview);
      if (auditionMove) queueDragAudio();
    } catch (reason) {
      clearDragAudio();
      stopAudio();
      setPreview(undefined);
      setError(editorError(reason));
    }
  }

  function moveGesture(event: ReactPointerEvent<HTMLCanvasElement>) {
    const current = gesture.current;
    const p = point(event, current?.start);
    if (!current) {
      const hit = !busy && p.y >= 0 && hitTestNote(windowData.notes, p.x, p.y, layout, abBypass ? null : edit);
      event.currentTarget.style.cursor = hit ? hit.part === "body" ? "grab" : "ew-resize"
        : p.x >= 0 && p.y < 0 ? "col-resize" : "";
      return;
    }
    if (current.id !== event.pointerId) return;
    if (current.kind === "seek") seek(xToFrame(p.x, layout));
    else {
      event.currentTarget.style.cursor = current.hit.part === "body" ? "grabbing" : "ew-resize";
      moveNote(current, p, true);
    }
  }

  function finishGesture(event: ReactPointerEvent<HTMLCanvasElement>, accept: boolean) {
    const current = gesture.current;
    if (current?.id !== event.pointerId) return;
    gesture.current = undefined;
    clearDragAudio();
    setGesturing(false);
    event.currentTarget.style.cursor = "";
    if (current.kind === "seek") {
      if (accept) seek(xToFrame(point(event, current.start).x, layout));
      return;
    }
    if (accept) {
      if (pointerStart.current.firstSelection) select([current.hit.note]);
      moveNote(current, point(event, current.start), false);
    }
    if (!current.move) return;
    stopAudio();
    if (accept) {
      const move = current.move;
      void commit(() => {
        controller.dispatch({ type: "moveDrag", ...move });
        return controller.endDrag();
      });
    } else {
      controller.cancelPending();
      setState(controller.state);
      setPreview(undefined);
    }
  }

  function close() {
    active.current = false;
    gesture.current = undefined;
    clearDragAudio();
    stopAudio();
    const context = audio.current;
    audio.current = undefined;
    if (context) void context.close().catch(() => {});
    controller.close();
  }

  const note = selection.at(-1);
  const middle = note ? Math.floor((note.start_frame + note.end_frame) / 2) : 0;
  const override = edit?.note_overrides?.find(item => item.start_frame <= middle && middle < item.end_frame);
  const noteIndex = note ? windowData.notes.findIndex(item => item.start_frame === note.start_frame) : -1;
  const adjacent = noteIndex < 0 ? undefined : [windowData.notes[noteIndex + 1], windowData.notes[noteIndex - 1]]
    .find(item => item && mapWarpFrame(item.start_frame, anchors) < sourceEnd &&
      mapWarpFrame(item.end_frame, anchors) > sourceStart);
  const merge = selection.length > 1 ? selection : note && adjacent ? [note, adjacent] : [];
  const noteSettings = (values: Parameters<typeof buildNotePatch>[2]) => {
    if (note) change(() => buildNotePatch(region.region_id, note, values, edit));
  };
  const scale = (values: Partial<Settings>) => change(() => buildScalePatch(region.region_id, { ...settings, ...values }));
  const aiHighlightedCount = windowData.notes.filter(item => highlighted(item, highlightedNoteRanges) &&
    mapWarpFrame(item.start_frame, anchors) < Math.min(sourceEnd, xToFrame(width, layout)) &&
    mapWarpFrame(item.end_frame, anchors) > xToFrame(0, layout)).length;

  return <section className="vocal-editor" data-testid="vocal-editor" aria-label="人声修音" aria-busy={analysisLoading || committing}>
    <div className="vocal-editor-toolbar" aria-label="全局修音参数">
      <label>调式参照
        <select data-testid="vocal-editor-scale-root" aria-label="调式根音" value={settings.scale_root} disabled={editBlocked}
          onChange={event => scale({ scale_root: Number(event.currentTarget.value) })}>
          {pitchClasses.map((pitch, index) => <option key={pitch} value={index}>{pitch}</option>)}
        </select>
        <select data-testid="vocal-editor-scale-mode" aria-label="调式" value={settings.scale_mode} disabled={editBlocked}
          onChange={event => scale({ scale_mode: event.currentTarget.value as Settings["scale_mode"] })}>
          {Object.entries(modes).map(([mode, [label]]) => <option key={mode} value={mode}>{label}</option>)}
        </select>
      </label>
      <Parameter label="力度" hook="vocal-editor-strength" value={settings.strength} disabled={editBlocked}
        apply={strength => scale({ strength })} />
      <Parameter label="稳固" hook="vocal-editor-stability" value={settings.stability} disabled={editBlocked}
        apply={stability => scale({ stability })} />
      <Parameter label="颤音保留" hook="vocal-editor-vibrato" value={settings.vibrato_preserve} disabled={editBlocked}
        apply={vibrato_preserve => scale({ vibrato_preserve })} />
      <button type="button" data-testid="vocal-editor-ab-toggle" aria-label="原声 / 修音 A/B"
        aria-pressed={abBypass} disabled={busy} onClick={toggleAB}>
        原声 / 修音 A/B · {abBypass ? "原声" : "修音"}
      </button>
      <button type="button" data-testid="vocal-editor-play" title="当前仅播人声干声，无伴奏"
        disabled={busy} onClick={togglePlayback}>
        {playing ? "停止干声试听" : "干声试听"}
      </button>
      <button type="button" data-testid="vocal-editor-reset-all" disabled={editBlocked}
        onClick={() => change(() => buildResetPatch(region.region_id), true)}>全部重置</button>
      <button type="button" className="vocal-editor-close" data-testid="vocal-editor-close" onClick={close}>返回编曲台</button>
      {props.onAuditionInArranger && !candidateKey && <button type="button" data-testid="vocal-editor-audition-in-arranger"
        disabled={committing || gesturing} onClick={() => { close(); props.onAuditionInArranger?.(); }}>
        回到编曲台带伴奏试听 · 返回后按空格播放
      </button>}
      {highlightedNoteRanges.length > 0 && props.onClearHighlights &&
        <button type="button" onClick={props.onClearHighlights}>清除 AI 高亮</button>}
    </div>
    {candidateKey && <div className="vocal-editor-status" data-testid="vocal-editor-read-only" role="status">
      候选只读，请在对话中采纳或放弃后再编辑。
    </div>}
    {note && !candidateKey && <div className="vocal-editor-note-bar" data-testid="vocal-editor-note-bar" aria-label="音块参数">
      <Parameter key={`drift-${note.start_frame}`} label="漂移" hook="vocal-editor-note-drift" value={override?.drift_scale ?? 1}
        disabled={busy} apply={drift_scale => noteSettings({ drift_scale })} />
      <Parameter key={`vibrato-${note.start_frame}`} label="颤音" hook="vocal-editor-note-vibrato" value={override?.vibrato_scale ?? 1}
        max={2} disabled={busy} apply={vibrato_scale => noteSettings({ vibrato_scale })} />
      <Parameter key={`gain-${note.start_frame}`} label="单字音量" hook="vocal-editor-note-gain" value={override?.gain_db ?? 0}
        min={-24} max={12} step={0.5} format={value => `${value} dB`} disabled={busy} apply={gain_db => noteSettings({ gain_db })} />
      <label><input type="checkbox" data-testid="vocal-editor-note-bypass" checked={override?.bypass ?? false} disabled={busy}
        onChange={event => noteSettings({ bypass: event.currentTarget.checked })} />旁路</label>
      <button type="button" data-testid="vocal-editor-note-split" disabled={busy || note.end_frame - note.start_frame < 2}
        onClick={() => {
          const frame = Math.round(mapWarpFrame(currentFrame(), anchors, true));
          change(() => buildSplitPatch(region.region_id, note,
            frame > note.start_frame && frame < note.end_frame ? frame : middle), true);
        }}>切分</button>
      <button type="button" data-testid="vocal-editor-note-merge" disabled={busy || merge.length < 2}
        onClick={() => change(() => buildMergePatch(region.region_id, merge), true)}>合并</button>
      <button type="button" data-testid="vocal-editor-note-reset" disabled={busy}
        onClick={() => change(() => buildResetPatch(region.region_id, note, edit))}>重置音块</button>
    </div>}
    {analysisLoading && <div className="vocal-editor-status" role="status">正在分析人声音高…</div>}
    {error && <div className="vocal-editor-status vocal-editor-error" role="alert">
      <span>{error.code} · {error.title}</span>
      {!hop && <button type="button" onClick={() => retryAnalysis(value => value + 1)}>重新分析</button>}
    </div>}
    <div className="vocal-editor-scroll" ref={viewport} onScroll={event => {
      const { scrollLeft: x, scrollTop: y } = event.currentTarget;
      setScroll({ x, y });
    }}>
      <div className="vocal-editor-surface" style={{ width: contentWidth, height: contentHeight }}>
        <div className="vocal-editor-canvases" style={{ width: size.width, height: size.height }}>
          <canvas ref={base} aria-hidden="true" />
          <canvas ref={overlay} data-testid="vocal-editor-canvas" data-ai-highlighted-count={aiHighlightedCount}
            tabIndex={0} aria-label="人声音高与时间标尺"
            onPointerDown={startGesture} onPointerMove={moveGesture}
            onPointerUp={event => finishGesture(event, true)} onPointerCancel={event => finishGesture(event, false)}
            onLostPointerCapture={event => finishGesture(event, false)} />
          <div className="roll-playhead vocal-editor-playhead" ref={line} hidden aria-hidden="true" />
          {highlightedNoteRanges.length > 0 && <span className="vocal-editor-ai-badge">AI 调整</span>}
        </div>
      </div>
    </div>
  </section>;
}
