import { useTheme, canvasColors } from "./theme";
import { visibleBarlines } from "./transport";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Clip, Note, Summary } from "./desktop-types";
import type { MusicInvariantsView } from "./sync-types";
import type { Playhead } from "./arranger-playhead";
import {
  clamp,
  humanizeNotes,
  inScale,
  interpolateVelocityBrush,
  legatoNotes,
  pitchClasses,
  rootFromKey,
  snapBeat,
  snapOptions,
  velocityAt,
  type Point,
  type RollScale,
} from "./piano-roll-utils";

type Changes = Record<string, unknown>[];
const valueFields = ["pitch", "start", "length", "velocity"] as const;
type ValueField = typeof valueFields[number];
export type NoteValues = Partial<Pick<Note, ValueField>>;
export const gridLabels: Record<(typeof snapOptions)[number][1], string> = {
  "1/4": "1/4 音符 · 1 拍",
  "1/8": "1/8 音符 · ½ 拍",
  "1/16": "1/16 音符 · ¼ 拍",
  "1/32": "1/32 音符 · ⅛ 拍",
  "1/8T": "1/8 三连音 · ⅓ 拍",
  "1/16T": "1/16 三连音 · ⅙ 拍",
};
const row = 16,
  high = 96,
  low = 24,
  H = (high - low + 1) * row;
const name = (p: number) => pitchClasses[p % 12] + (Math.floor(p / 12) - 1);
const scales: Record<RollScale, string> = {
  off: "关闭",
  major: "大调",
  minor: "小调",
  majorPentatonic: "五声大调",
  minorPentatonic: "五声小调",
  blues: "布鲁斯",
};
const drum =
  "Bass Drum 2|Kick|Side Stick|Snare|Clap|Electric Snare|Low Floor Tom|Closed Hat|High Floor Tom|Pedal Hat|Low Tom|Open Hat|Low Mid Tom|Hi Mid Tom|Crash|High Tom|Ride|China|Ride Bell|Tambourine|Splash|Cowbell|Crash 2|Vibraslap|Ride 2|Hi Bongo|Low Bongo|Mute Conga|Open Conga|Low Conga|Hi Timbale|Low Timbale|Hi Agogo|Low Agogo|Cabasa|Maracas|Short Whistle|Long Whistle|Short Guiro|Long Guiro|Claves|Hi Wood Block|Low Wood Block|Mute Cuica|Open Cuica|Mute Triangle|Open Triangle".split(
    "|",
  );
type Drag = {
  a: Point;
  b: Point;
  mode: "create" | "box" | "move" | "resize";
  ids: number[];
  members: ReadonlySet<number>;
  extend: boolean;
};
type VelocityDrag = {
  origin: Point;
  previous: Point;
  anchor?: { noteId: number; x: number };
  brushing: boolean;
  values: Map<number, number>;
};
function point(e: React.PointerEvent<HTMLCanvasElement>) {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: e.clientX - r.left, y: e.clientY - r.top };
}
export function PianoRoll({
  clip,
  title,
  timeline,
  drums,
  invariants,
  playhead,
  clipStartBeat,
  busy,
  rendering,
  auditionClip,
  close,
  submit,
  submitValues,
}: {
  clip: Clip;
  title: string;
  timeline: Summary["timeline"];
  drums: boolean;
  invariants?: Pick<MusicInvariantsView, "key" | "mode">;
  playhead?: Playhead;
  clipStartBeat: number;
  busy: boolean;
  rendering: boolean;
  auditionClip: () => void;
  close: () => void;
  submit: (notes: Changes, clipLength?: number) => void;
  submitValues: (noteId: number, values: NoteValues) => void;
}) {
  const theme = useTheme();
  const colors = useMemo(canvasColors, [theme]);
  const [ids, select] = useState<number[]>([]),
    [tool, setTool] = useState("铅笔"),
    [grid, snap] = useState(0.25),
    [px, setPx] = useState(80),
    [quant, preview] = useState<{ notes: Note[]; grid: number; start: number; end: number }>(),
    [expanded, expand] = useState(false),
    [valuesOpen, setValuesOpen] = useState(false);
  const focusedValue = useRef<{
    input: HTMLInputElement;
    noteId: number;
    field: ValueField;
    initialValue: number;
  }>(null);
  const [rootOverride, setRoot] = useState<number>();
  const [scaleOverride, setScale] = useState<RollScale>();
  const root = rootOverride ?? rootFromKey(invariants?.key ?? "C");
  const scale = drums ? "off" : (scaleOverride ?? invariants?.mode ?? "off");
  const [delta, setDelta] = useState(6),
    [velocity, setVelocity] = useState(80),
    [drag, setDrag] = useState<Drag>(),
    [brushValues, setBrushValues] = useState<ReadonlyMap<number, number>>();
  const brush = useRef<VelocityDrag>(null);
  const [auditionEnabled, setAuditionEnabled] = useState(true);
  const context = useRef<AudioContext>(null);
  const lastPitch = useRef<number>(null);
  const roll = useRef<HTMLElement>(null);
  const pointer = useRef<{ el: HTMLCanvasElement; id: number }>(null);
  useEffect(
    () => () => {
      void context.current?.close().catch(() => {});
    },
    [],
  );
  function audition(pitch: number) {
    if (!auditionEnabled || typeof AudioContext === "undefined") return;
    try {
      const ctx = (context.current ??= new AudioContext());
      if (ctx.state === "suspended") void ctx.resume().catch(() => {});
      const tone = ctx.createOscillator();
      const gain = ctx.createGain();
      const now = ctx.currentTime;
      tone.type = "triangle";
      tone.frequency.value = 440 * 2 ** ((pitch - 69) / 12);
      gain.gain.setValueAtTime(0, now);
      gain.gain.linearRampToValueAtTime(0.045, now + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.23);
      tone.connect(gain).connect(ctx.destination);
      tone.onended = () => {
        tone.disconnect();
        gain.disconnect();
      };
      tone.start(now);
      tone.stop(now + 0.24);
    } catch {}
  }
  function pitchAt(p: Point) {
    return clamp(high - Math.floor(p.y / row), low, high);
  }
  function capture(e: React.PointerEvent<HTMLCanvasElement>) {
    e.currentTarget.setPointerCapture(e.pointerId);
    pointer.current = { el: e.currentTarget, id: e.pointerId };
  }
  function cancelDrag() {
    const captured = pointer.current;
    pointer.current = null;
    if (captured?.el.hasPointerCapture(captured.id))
      captured.el.releasePointerCapture(captured.id);
    setDrag(undefined);
    brush.current = null;
    setBrushValues(undefined);
    lastPitch.current = null;
  }
  const keys = useRef<HTMLCanvasElement>(null),
    cv = useRef<HTMLCanvasElement>(null),
    lane = useRef<HTMLCanvasElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    velScroll = useRef<HTMLDivElement>(null);
  const W = Math.min(32000, Math.max(480, Math.ceil(clip.length * px))),
    start = clip.source_offset,
    end = start + clip.length;
  const notes = useMemo(
    () => clip.notes.filter((n) => n.start < end && n.start + n.length > start),
    [clip.notes, start, end],
  );
  const members = useMemo(() => new Set(ids), [ids]);
  const selected = useMemo(
    () => notes.filter((n) => members.has(n.note_id)),
    [notes, members],
  );
  const quantOpen = quant?.notes === selected && quant.grid === grid &&
    quant.start === start && quant.end === end;
  if (quant && !quantOpen) preview(undefined);
  function commitFocusedValue() {
    const edit = focusedValue.current;
    focusedValue.current = null;
    if (!edit) return;
    const value = edit.input.valueAsNumber;
    if (!Number.isFinite(value) || value === edit.initialValue) return;
    submitValues(edit.noteId, { [edit.field]: value });
  }
  const snapped = (v: number) => snapBeat(v, grid);
  const quantized = quantOpen ? selected.map((note) => ({
    ...note,
    start: clamp(start + snapped(note.start - start), start, end - 0.001),
  })) : undefined;
  const xOf = (n: Note) => (n.start - start) * px,
    yOf = (n: Note) => (high - n.pitch) * row;
  const stems = useMemo(
    () =>
      notes.map((note) => ({
        noteId: note.note_id,
        x: Math.max(2, (note.start - start) * px) + 3,
      })),
    [notes, start, px],
  );
  const playheadLine = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const line = playheadLine.current;
    if (!line || !playhead) return;
    const draw = (beat: number) => {
      const x = (beat - clipStartBeat) * px;
      const inRange = x >= 0 && x < Math.min(W, clip.length * px);
      line.style.display = inRange ? "" : "none";
      line.style.transform = `translateX(${inRange ? x : 0}px)`;
    };
    draw(playhead.read());
    return playhead.subscribe(draw);
  }, [playhead, clipStartBeat, px, W, clip.length]);

  function updateBrush(gesture: VelocityDrag, p: Point) {
    const from = gesture.brushing ? gesture.previous : gesture.origin;
    gesture.brushing ||= Math.abs(p.x - gesture.origin.x) >= 4;
    if (gesture.brushing) {
      for (const [noteId, value] of interpolateVelocityBrush(stems, from, p))
        gesture.values.set(noteId, value);
    }
    if (
      gesture.anchor &&
      (!gesture.brushing || Math.abs(p.x - gesture.anchor.x) < 4)
    )
      gesture.values.set(gesture.anchor.noteId, velocityAt(p.y));
    gesture.previous = p;
  }

  function updateNotes(updates: Note[]) {
    if (updates.length)
      void submit(updates.map((note) => ({ ...note, action: "update" })));
  }
  function noteAt(p: Point) {
    return notes
      .slice()
      .reverse()
      .find(
        (n) =>
          p.x >= xOf(n) &&
          p.x < xOf(n) + n.length * px &&
          p.y >= yOf(n) &&
          p.y < yOf(n) + row,
      );
  }
  function rightEdge(p: Point, n: Note) {
    return xOf(n) + n.length * px - p.x < 6;
  }
  function transform(n: Note, d: Drag) {
    const dx = snapped((d.b.x - d.a.x) / px);
    return d.mode === "resize"
      ? {
          ...n,
          length: clamp(
            n.length + dx,
            Math.min(grid, n.length),
            Math.max(n.length, end - n.start),
          ),
        }
      : {
          ...n,
          start: clamp(n.start + dx, 0, end - 0.001),
          pitch: clamp(n.pitch - Math.round((d.b.y - d.a.y) / row), 0, 127),
        };
  }
  function created(d: Drag) {
    const a = clamp(
      start + snapped(Math.min(d.a.x, d.b.x) / px),
      start,
      end - 0.001,
    );
    return {
      start: a,
      length: Math.min(
        end - a,
        Math.max(grid, snapped(Math.abs(d.b.x - d.a.x) / px)),
      ),
      pitch: pitchAt(d.a),
      velocity: clamp(velocity, 1, 127),
    };
  }
  function remove() {
    if (selected.length && !busy)
      void submit(
        selected.map((n) => ({ action: "delete", note_id: n.note_id })),
      );
  }
  function moveNotes(dt: number, dp: number) {
    if (busy || !selected.length || pointer.current) return;
    if (
      selected.some(
        (n) =>
          (dt && (n.start + dt < 0 || n.start + dt >= end)) ||
          n.pitch + dp < 0 ||
          n.pitch + dp > 127,
      )
    )
      return;
    void submit(
      selected.map((n) => ({
        ...n,
        action: "update",
        start: n.start + dt,
        pitch: n.pitch + dp,
      })),
    );
    if (dp) audition(selected[0].pitch + dp);
  }
  function duplicateNotes() {
    if (busy || !selected.length || pointer.current) return;
    const first = Math.min(...selected.map((note) => note.start));
    const last = Math.max(...selected.map((note) => note.start + note.length));
    const gap = Math.max(grid, Math.ceil((last - first) / grid) * grid);
    const duplicateEnd = last + gap;
    void submit(
      selected.map(({ pitch, start, length, velocity, channel }) => ({
        action: "add",
        pitch,
        start: start + gap,
        length,
        velocity,
        channel,
      })),
      duplicateEnd > end ? duplicateEnd - start : undefined,
    );
  }
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      const target =
        e.target instanceof Element ? e.target : document.activeElement;
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.keyCode === 229 ||
        document.querySelector("dialog[open],.sound-browser") ||
        target?.closest("input,textarea,select,[contenteditable=true]")
      )
        return;
      if (e.key === "Escape" && pointer.current) {
        cancelDrag();
        e.preventDefault();
      }
      if (!roll.current?.contains(document.activeElement)) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
        e.preventDefault();
        select(notes.map((n) => n.note_id));
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        if (!e.repeat) duplicateNotes();
        return;
      }
      const dx =
        e.key === "ArrowLeft" ? -grid : e.key === "ArrowRight" ? grid : 0;
      const dp = e.key === "ArrowUp" ? 1 : e.key === "ArrowDown" ? -1 : 0;
      if (
        (dx || dp) &&
        selected.length &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        moveNotes(dx, dp);
      }
      if (["Delete", "Backspace"].includes(e.key) && selected.length) {
        e.preventDefault();
        remove();
      }
    };
    window.addEventListener("keydown", fn);
    return () => window.removeEventListener("keydown", fn);
  });
  useLayoutEffect(() => {
    const viewport = scroll.current;
    const pitch = notes.length
      ? notes.reduce((sum, note) => sum + note.pitch, 0) / notes.length
      : 60;
    if (viewport)
      viewport.scrollTop =
        (high - clamp(pitch, low, high) + 0.5) * row -
        viewport.clientHeight / 2;
    cv.current?.focus({ preventScroll: true });
  }, [clip.clip_id]);
  useEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    const zoom = (event: WheelEvent) => {
      const delta = event.deltaY || event.deltaX;
      if ((!event.ctrlKey && !event.altKey) || !delta) return;
      event.preventDefault();
      setPx((current) =>
        clamp(Math.round(current * (delta > 0 ? 1 / 1.12 : 1.12)), 40, 200),
      );
    };
    viewport.addEventListener("wheel", zoom, { passive: false });
    return () => viewport.removeEventListener("wheel", zoom);
  }, []);
  useLayoutEffect(() => {
    const g = cv.current?.getContext("2d"),
      k = keys.current?.getContext("2d"),
      v = lane.current?.getContext("2d");
    if (!g || !k || !v) return;
    k.fillStyle = colors["bg-canvas"];
    k.fillRect(0, 0, 64, H);
    k.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
    for (let p = high; p >= low; p--) {
      const y = (high - p) * row,
        black = [1, 3, 6, 8, 10].includes(p % 12),
        isRoot = scale !== "off" && p % 12 === root;
      g.fillStyle = !inScale(p, root, scale)
        ? colors["bg-hover"]
        : black
          ? colors["bg-sidebar"]
          : colors["bg-canvas"];
      g.fillRect(0, y, W, row);
      g.fillStyle = p % 12 === 0 ? colors.line : colors["bg-subtle"];
      g.fillRect(0, y + row - 1, W, 1);
      if (black) {
        k.fillStyle = colors["black-key"];
        k.beginPath();
        k.roundRect(0, y + 1, 41, row - 2, [0, 3, 3, 0]);
        k.fill();
      } else {
        k.fillStyle = colors.line;
        k.fillRect(0, y + row - 1, 64, 1);
      }
      if (isRoot) {
        k.fillStyle = black ? colors["key-label"] : colors["ink-muted"];
        k.fillRect(4, y + 6, 4, 4);
      }
      if (drums || p % 12 === 0 || isRoot) {
        k.fillStyle = black && drums ? colors["key-label"] : colors["ink-faint"];
        k.textAlign = drums ? "left" : "right";
        k.fillText(
          drums ? (drum[p - 35] ?? "") : name(p),
          drums ? 4 : 58,
          y + 11.5,
          56,
        );
      }
    }
    k.textAlign = "left";
    k.fillStyle = colors.line;
    k.fillRect(63, 0, 1, H);
    v.fillStyle = colors["bg-sidebar"];
    v.fillRect(0, 0, W, 76);
    v.fillStyle = colors["bg-hover"];
    v.fillRect(0, 38, W, 1);
    for (let i = 0; i * grid * px < W; i++) {
      const beat = i * grid,
        x = beat * px;
      g.fillStyle = v.fillStyle = beat % 1 === 0 ? colors.line : colors["bg-subtle"];
      g.fillRect(x, 0, 1, H);
      v.fillRect(x, 0, 1, 76);
    }
    g.fillStyle = v.fillStyle = colors.barline;
    for (const { beat } of visibleBarlines(timeline, clipStartBeat, clipStartBeat + W / px)) {
      const x = (beat - clipStartBeat) * px;
      g.fillRect(x, 0, 1, H);
      v.fillRect(x, 0, 1, 76);
    }
    function rect(
      n: Pick<Note, "start" | "length" | "pitch" | "velocity">,
      active: boolean,
    ) {
      const x = Math.max(0, (n.start - start) * px),
        y = (high - n.pitch) * row,
        width = Math.max(
          4,
          (Math.min(end, n.start + n.length) - start) * px - x - 1,
        );
      g!.fillStyle = active ? colors.accent : colors.ink;
      g!.globalAlpha = active ? 1 : 0.78 + (n.velocity / 127) * 0.21;
      g!.beginPath();
      g!.roundRect(x + 1, y + 1.5, width, row - 3, 4);
      g!.fill();
      g!.globalAlpha = 1;
      if (active) {
        g!.lineWidth = 1.5;
        g!.strokeStyle = colors.ink;
        g!.stroke();
        g!.lineWidth = 1;
      }
      if (width >= 26) {
        g!.font = "600 10px ui-monospace, SFMono-Regular, Menlo, monospace";
        g!.fillStyle = colors["bg-canvas"];
        g!.fillText(name(n.pitch), x + 5, y + 11.5, width - 8);
      }
    }
    for (const n of notes) {
      const chosen = members.has(n.note_id),
        shown =
          drag &&
          (drag.mode === "move" || drag.mode === "resize") &&
          drag.members.has(n.note_id)
            ? transform(n, drag)
            : n;
      rect(shown, chosen);
      const value = brushValues?.get(n.note_id) ?? n.velocity;
      const sx = Math.max(2, xOf(n));
      const stemH = Math.max(3, (value * 64) / 127);
      const sy = 73 - stemH;
      v.fillStyle =
        chosen || brushValues?.has(n.note_id) ? colors.ink : colors["ink-faint"];
      v.beginPath();
      v.roundRect(sx + 1, sy + 2, 4, stemH, 2);
      v.fill();
      v.beginPath();
      v.arc(sx + 3, sy + 2, 3.2, 0, Math.PI * 2);
      v.fill();
    }
    if (drag) {
      if (drag.mode === "create") rect(created(drag), true);
      if (drag.mode === "box") {
        g.strokeStyle = colors["focus-ring"];
        g.strokeRect(
          drag.a.x,
          drag.a.y,
          drag.b.x - drag.a.x,
          drag.b.y - drag.a.y,
        );
      }
    }
  }, [
    theme, colors,
    notes,
    members,
    drag,
    brushValues,
    root,
    scale,
    drums,
    start,
    end,
    grid,
    px,
    W,
    timeline,
    clipStartBeat,
    velocity,
  ]);
  function finish(d: Drag) {
    if (d.mode === "create") void submit([created(d)]);
    else if (d.mode === "box") {
      const hits = notes.filter(
        (n) =>
          xOf(n) < Math.max(d.a.x, d.b.x) &&
          xOf(n) + n.length * px >= Math.min(d.a.x, d.b.x) &&
          yOf(n) < Math.max(d.a.y, d.b.y) &&
          yOf(n) + row >= Math.min(d.a.y, d.b.y),
      );
      select([
        ...new Set([...(d.extend ? d.ids : []), ...hits.map((n) => n.note_id)]),
      ]);
    } else if (Math.abs(d.b.x - d.a.x) > 2 || Math.abs(d.b.y - d.a.y) > 2)
      void submit(
        notes
          .filter((n) => d.members.has(n.note_id))
          .map((n) => ({ ...transform(n, d), action: "update" })),
      );
  }
  return (
    <section
      ref={roll}
      className={"piano-roll " + (expanded ? "expanded" : "")}
    >
      <div className="roll-toolbar">
        <strong>{title}</strong>
        <button disabled={rendering} onClick={auditionClip}>
          试听此片段
        </button>
        <div className="note-transpose" role="group" aria-label="移调">
          {(
            [
              [-12, "-8va"],
              [-1, "-1"],
              [1, "+1"],
              [12, "+8va"],
            ] as const
          ).map(([steps, label]) => (
            <button
              key={steps}
              disabled={busy || !selected.length}
              onClick={() => moveNotes(0, steps)}
            >
              {label}
            </button>
          ))}
        </div>
        {["选择", "铅笔"].map((t) => (
          <button key={t} aria-pressed={tool === t} onClick={() => setTool(t)}>
            {t}
          </button>
        ))}
        <button
          aria-pressed={auditionEnabled}
          onClick={() => setAuditionEnabled(!auditionEnabled)}
        >
          琴键发声
        </button>
        <select
          aria-label="吸附"
          value={grid}
          onChange={(e) => snap(+e.target.value)}
        >
          {snapOptions.map(([g, key]) => (
            <option key={g} value={g}>
              {gridLabels[key]}
            </option>
          ))}
        </select>
        <label className="roll-zoom">
          缩放
          <input
            aria-label="卷帘水平缩放"
            aria-valuetext={`${px} 像素/拍`}
            type="range"
            min={40}
            max={200}
            value={px}
            onChange={(event) => setPx(event.currentTarget.valueAsNumber)}
          />
        </label>
        {!drums && (
          <>
            <select
              aria-label="音阶根音"
              value={root}
              onChange={(event) => setRoot(Number(event.currentTarget.value))}
            >
              {pitchClasses.map((pitch, index) => (
                <option key={pitch} value={index}>
                  {pitch}
                </option>
              ))}
            </select>
            <select
              aria-label="音阶高亮"
              value={scale}
              onChange={(event) =>
                setScale(event.currentTarget.value as RollScale)
              }
            >
              {Object.entries(scales).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </>
        )}
        <button onClick={() => expand(!expanded)}>
          {expanded ? "折叠" : "展开"}
        </button>
        <button aria-label="关闭钢琴卷帘" onClick={close}>
          ×
        </button>
        {selected.length > 0 && (
          <>
            <button
              disabled={busy}
              onClick={() => updateNotes(legatoNotes(clip.notes, ids, end))}
            >
              连音
            </button>
            <button
              disabled={busy}
              onClick={() => updateNotes(humanizeNotes(selected, start, end))}
            >
              人性化
            </button>
            <button
              aria-pressed={quantOpen}
              onClick={() => preview(quantOpen ? undefined : { notes: selected, grid, start, end })}
            >
              量化预览
            </button>
            {quantized && (
              <>
                <button
                  disabled={busy}
                  onClick={() => {
                    if (busy) return;
                    updateNotes(quantized);
                    preview(undefined);
                  }}
                >
                  确认量化
                </button>
                <small>
                  {quantized.map((note, i) => `${selected[i].start}→${note.start}`).join(" ")}
                </small>
              </>
            )}
          </>
        )}
      </div>
      <div
        className="roll-scroll"
        ref={scroll}
        onScroll={(e) => {
          if (velScroll.current)
            velScroll.current.scrollLeft = e.currentTarget.scrollLeft;
        }}
      >
        <div className="roll-canvases">
          <canvas
            ref={keys}
            width={64}
            height={H}
            style={{ cursor: "pointer" }}
            aria-label="钢琴键盘"
            onPointerDown={(e) => audition(pitchAt(point(e)))}
          />
          <div className="roll-grid">
            <canvas
              aria-label="音符网格"
              tabIndex={0}
              ref={cv}
              width={W}
              height={H}
              onPointerDown={(e) => {
                if (busy || pointer.current || e.button !== 0) return;
                const a = point(e);
                if (a.x >= clip.length * px) return;
                e.currentTarget.focus({ preventScroll: true });
                const n = noteAt(a);
                if (n || tool === "铅笔") {
                  const pitch = n?.pitch ?? pitchAt(a);
                  lastPitch.current = pitch;
                  audition(pitch);
                }
                const next = n
                  ? e.shiftKey
                    ? [...new Set([...ids, n.note_id])]
                    : members.has(n.note_id)
                      ? ids
                      : [n.note_id]
                  : ids;
                if (n) select(next);
                capture(e);
                setDrag({
                  a,
                  b: a,
                  ids: next,
                  members: next === ids ? members : new Set(next),
                  mode: n
                    ? rightEdge(a, n)
                      ? "resize"
                      : "move"
                    : tool === "铅笔"
                      ? "create"
                      : "box",
                  extend: e.shiftKey,
                });
              }}
              onPointerMove={(e) => {
                const b = point(e);
                const n = noteAt(b);
                e.currentTarget.style.cursor =
                  drag?.mode === "resize" || (!drag && n && rightEdge(b, n))
                    ? "ew-resize"
                    : drag?.mode === "move"
                      ? "grabbing"
                      : n && !drag
                        ? "grab"
                        : tool === "铅笔"
                          ? "crosshair"
                          : "";
                if (pointer.current?.id !== e.pointerId || !drag) return;
                const next = { ...drag, b };
                setDrag(next);
                const original = noteAt(drag.a);
                if (drag.mode === "move" && original) {
                  const pitch = transform(original, next).pitch;
                  if (pitch !== lastPitch.current) {
                    lastPitch.current = pitch;
                    audition(pitch);
                  }
                }
              }}
              onPointerCancel={cancelDrag}
              onLostPointerCapture={cancelDrag}
              onPointerUp={(e) => {
                if (pointer.current?.id !== e.pointerId) return;
                if (drag) finish({ ...drag, b: point(e) });
                cancelDrag();
              }}
            />
            {playhead && (
              <div
                ref={playheadLine}
                className="roll-playhead"
                aria-hidden="true"
                style={{ left: 0, display: "none", willChange: "transform" }}
              />
            )}
          </div>
        </div>
      </div>
      <div className="velocity-row">
        <small>力度</small>
        <div
          ref={velScroll}
          className="velocity-scroll"
          onScroll={(e) => {
            if (scroll.current)
              scroll.current.scrollLeft = e.currentTarget.scrollLeft;
          }}
        >
          <canvas
            aria-label="力度轨"
            ref={lane}
            width={W}
            height={76}
            onPointerDown={(e) => {
              if (busy || pointer.current || e.button !== 0) return;
              const p = point(e);
              const value = velocityAt(p.y);
              const anchor = stems
                .flatMap((stem, i) =>
                  Math.abs(stem.x - p.x) < 8
                    ? [
                        {
                          ...stem,
                          distance: Math.abs(notes[i].velocity - value),
                        },
                      ]
                    : [],
                )
                .sort((a, b) => a.distance - b.distance)[0];
              const values = new Map<number, number>();
              if (anchor) {
                select([anchor.noteId]);
                values.set(anchor.noteId, value);
              }
              brush.current = {
                origin: p,
                previous: p,
                anchor,
                brushing: false,
                values,
              };
              setBrushValues(new Map(values));
              capture(e);
            }}
            onPointerMove={(e) => {
              if (pointer.current?.id !== e.pointerId || !brush.current) return;
              updateBrush(brush.current, point(e));
              setBrushValues(new Map(brush.current.values));
            }}
            onPointerUp={(e) => {
              if (pointer.current?.id !== e.pointerId || !brush.current) return;
              updateBrush(brush.current, point(e));
              const { values } = brush.current;
              updateNotes(
                notes.flatMap((note) => {
                  const next = values.get(note.note_id);
                  return next !== undefined && next !== note.velocity
                    ? [{ ...note, velocity: next }]
                    : [];
                }),
              );
              cancelDrag();
            }}
            onPointerCancel={cancelDrag}
            onLostPointerCapture={cancelDrag}
          />
        </div>
      </div>
      <div className="batch">
        <span>
          {selected.length
            ? selected.map((n) => name(n.pitch)).join(", ") +
              " · 力度 " +
              Math.min(...selected.map((n) => n.velocity)) +
              "–" +
              Math.max(...selected.map((n) => n.velocity))
            : "未选择音符"}
        </span>
        <input
          aria-label="相对力度"
          type="number"
          value={delta}
          onChange={(e) => setDelta(+e.target.value)}
        />
        <button
          disabled={busy || !selected.length}
          onClick={() =>
            submit(
              selected.map((n) => ({
                ...n,
                action: "update",
                velocity: clamp(n.velocity + delta, 1, 127),
              })),
            )
          }
        >
          应用相对力度
        </button>
        <input
          aria-label="绝对力度"
          type="number"
          min={1}
          max={127}
          value={velocity}
          onChange={(e) => setVelocity(+e.target.value)}
        />
        <button
          disabled={busy || !selected.length}
          onClick={() =>
            submit(
              selected.map((n) => ({
                ...n,
                action: "update",
                velocity: clamp(velocity, 1, 127),
              })),
            )
          }
        >
          统一力度
        </button>
      </div>
      <details onToggle={(e) => {
        const { open } = e.currentTarget;
        if (!open) {
          // Native collapse can hide the input before React receives its blur.
          focusedValue.current?.input.blur();
          commitFocusedValue();
        }
        setValuesOpen(open);
      }}>
        <summary>数值表</summary>
        {valuesOpen && <div aria-label="音符列表">
          {notes.map((n) => (
            <div key={n.note_id}>
              <label>
                <input
                  type="checkbox"
                  checked={members.has(n.note_id)}
                  onChange={(e) =>
                    select(
                      e.target.checked
                        ? [...ids, n.note_id]
                        : ids.filter((i) => i !== n.note_id),
                    )
                  }
                />
                {name(n.pitch)} · 力度 {n.velocity}
              </label>
              {valueFields.map(
                (k, i) => (
                  <label key={k}>
                    {["音高", "起点", "时值", "力度"][i]}
                    <input
                      type="number"
                      key={n[k]}
                      defaultValue={n[k]}
                      disabled={busy}
                      step={i === 1 || i === 2 ? grid : 1}
                      onFocus={(e) => {
                        commitFocusedValue();
                        focusedValue.current = {
                          input: e.currentTarget,
                          noteId: n.note_id,
                          field: k,
                          initialValue: e.currentTarget.valueAsNumber,
                        };
                      }}
                      onBlur={(e) => {
                        if (focusedValue.current?.input === e.currentTarget)
                          commitFocusedValue();
                      }}
                    />
                  </label>
                ),
              )}
            </div>
          ))}
        </div>}
      </details>
    </section>
  );
}
