import { useState } from "react";
import type { BassComparison, Summary } from "./desktop-types";
import { barAt, barBeat, beatSeconds, secondsBeat } from "./transport";

type AuditionPoint = {
  candidateId: string;
  revision: number;
  trackId?: string;
  trackName: string;
  variant: "original" | "candidate";
  offset: number;
  beat: number;
  bar: number;
  beatInBar: number;
};
export type AuditionNote = AuditionPoint & { id: string; text: string };

function storageKey(taskId: string) {
  return "audition-notes-" + taskId;
}

export function removeAuditionNotes(taskId: string) {
  try {
    localStorage.removeItem(storageKey(taskId));
  } catch {}
}

export function auditionPoint(
  comparison: BassComparison & { trackName: string },
  variant: AuditionPoint["variant"],
  timeline: Summary["timeline"],
  offset: number,
): AuditionPoint {
  const firstBeat = barBeat(timeline, comparison.start_bar);
  const firstSecond = beatSeconds(timeline, firstBeat);
  const endSecond = beatSeconds(timeline, barBeat(timeline, comparison.end_bar));
  // The render interval is half-open. Marking after playback ends uses its last sample.
  const lastOffset = Math.max(0, endSecond - firstSecond - 1 / (timeline.sample_rate ?? 48000));
  const position = Math.min(Math.max(0, offset), lastOffset);
  const beat = Math.max(firstBeat, secondsBeat(timeline, firstSecond + position));
  const bar = barAt(timeline, beat);
  const denominator = timeline.meter_map?.filter(meter => meter.beat <= beat).at(-1)?.denominator ?? timeline.denominator;
  const within = 1 + (beat - barBeat(timeline, bar)) * denominator / 4;
  return {
    candidateId: comparison.candidate_id, revision: comparison.revision, trackId: comparison.track_id, trackName: comparison.trackName,
    variant, offset: position, beat, bar: bar + 1, beatInBar: Math.floor((within + 1e-8) * 100) / 100,
  };
}

function label(note: AuditionPoint) {
  const version = note.variant === "original" ? "原版 A" : "候选 B";
  return `「${note.trackName}」第 ${note.bar} 小节第 ${note.beatInBar} 拍 · ${version} · 工程 r${note.revision}`;
}

function validNote(note: AuditionNote | null): note is AuditionNote {
  return !!note && typeof note.id === "string" && typeof note.text === "string" &&
    typeof note.trackName === "string" && typeof note.candidateId === "string" &&
    (note.trackId === undefined || typeof note.trackId === "string") &&
    (note.variant === "original" || note.variant === "candidate") &&
    [note.revision, note.beat, note.bar, note.beatInBar, note.offset].every(Number.isFinite);
}

export function AuditionNotes({ taskId, canMark, capture, locate, onUseNote }: {
  taskId: string;
  canMark: boolean;
  capture: () => AuditionPoint | undefined;
  locate: (note: AuditionNote) => void;
  onUseNote: (text: string) => void;
}) {
  const [notes, setNotes] = useState<AuditionNote[]>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey(taskId)) ?? "[]");
      return Array.isArray(saved) ? saved.filter(validNote) : [];
    } catch {
      return [];
    }
  });
  const [draft, setDraft] = useState<AuditionPoint>();
  const [expanded, setExpanded] = useState(false);
  const [writeFailed, setWriteFailed] = useState(false);
  function update(next: AuditionNote[]) {
    setNotes(next);
    try {
      localStorage.setItem(storageKey(taskId), JSON.stringify(next));
      setWriteFailed(false);
    } catch {
      setWriteFailed(true);
    }
  }
  // Keep the mark control beside A/B playback and the saved notes available after discard.
  if (!canMark && !draft && !notes.length && !writeFailed) return null;
  return (
    <section className="playback-strip audition-notes" aria-label="试听批注">
      {canMark && !draft && <button onClick={() => setDraft(capture())}>标记此处</button>}
      {draft && (
        <form onSubmit={event => {
          event.preventDefault();
          const text = String(new FormData(event.currentTarget).get("note") ?? "").trim();
          update([{ ...draft, id: crypto.randomUUID(), text }, ...notes]);
          setDraft(undefined);
          setExpanded(true);
        }}>
          <small>{label(draft)}</small>
          <input name="note" autoFocus aria-label="批注文字" placeholder="写下想调整的地方（可留空）" maxLength={500} />
          <button>保存批注</button>
          <button type="button" onClick={() => setDraft(undefined)}>取消</button>
        </form>
      )}
      {!!notes.length && (
        <details open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
          <summary>试听批注 · {notes.length}</summary>
          <ul>
            {notes.map(note => (
              <li key={note.id}>
                <div>{label(note)}</div>
                {note.text && <div className="audition-note-text">{note.text}</div>}
                <button onClick={() => locate(note)}>定位</button>
                <button onClick={() => onUseNote(`试听批注（供参考）\n${label(note)}${note.text ? "\n" + note.text : ""}`)}>带入对话</button>
                <button onClick={() => update(notes.filter(item => item.id !== note.id))}>删除批注</button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {writeFailed && <small role="status">批注未能保存到本机，当前窗口仍可使用。</small>}
    </section>
  );
}
