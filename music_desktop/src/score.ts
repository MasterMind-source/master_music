import { randomUUID } from "node:crypto";
import { divisions, durationTypes, prepareNotation, type KeyInput, type PreparedNote } from "./score-notation.ts";
import { barBeat } from "./transport.ts";
import type { ScoreGrid, SongMeta, Summary, Track } from "./desktop-types.ts";

type Note = { start: number; length: number; pitch: number; channel: number };
type Part = Track & { notes: Note[] };
type Section = { start_bar: number; end_bar: number; name: string };
type Range = { start_bar: number; end_bar: number };
type State = Summary & { session_id: string };
const eventLimit = 20000;
const tooLarge = () => Error("曲谱事件超限，请缩短区间或减少音轨。");

// midi_events merges legacy notes and clip notes after source-window clipping.
// The page cursor is meaningful only for the original session, revision and scope.
export async function scoreParts(state: State, ids: string[] | undefined, range: Range,
  inspect: (input: Record<string, unknown>) => Promise<any>, signal: AbortSignal) {
  const tracks = state.tracks.filter(t => !ids || ids.includes(t.track_id));
  if (!tracks.length || ids && tracks.length !== ids.length) throw Error("invalid_track_ids");
  if (!Number.isSafeInteger(range.start_bar) || range.start_bar < 0 ||
      !Number.isSafeInteger(range.end_bar) || range.end_bar <= range.start_bar ||
      (range.end_bar - range.start_bar) * tracks.length > eventLimit) throw tooLarge();
  const parts: Part[] = [];
  let remaining = eventLimit;
  for (const track of tracks) {
    const notes: Note[] = [];
    if (track.kind === "midi") {
      let total: number | undefined;
      do {
        signal.throwIfAborted();
        const result = await inspect({
          view: "midi_events", event_kind: "notes", track_id: track.track_id,
          session_id: state.session_id, expected_revision: state.revision, operation_id: randomUUID(),
          ...range, offset: notes.length, limit: 128,
        });
        if (result.revision !== state.revision || result.session_id !== state.session_id ||
            result.track_id !== track.track_id) throw Error("stale_export_revision");
        const { events, page } = result;
        total ??= page.total;
        if (page.total > remaining) throw tooLarge();
        if (!Number.isSafeInteger(total) || page.total !== total || page.offset !== notes.length ||
            events.length > 128 || (!events.length && total)) throw Error("invalid_score_page");
        notes.push(...events);
        if (notes.length > page.total || page.next_offset !== (notes.length < page.total ? notes.length : null))
          throw Error("invalid_score_page");
      } while (notes.length < total!);
      remaining -= notes.length;
    }
    parts.push({ ...track, notes });
  }
  return parts;
}

function xml(text: string) {
  return text.replace(/[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu, "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;");
}

function measures(timeline: Summary["timeline"], sections: readonly Section[], range: Range) {
  const tempos = timeline.tempo_map?.length ? timeline.tempo_map : [{ beat: 0, bpm: timeline.bpm }];
  const meters = timeline.meter_map?.length ? timeline.meter_map : [{ ...timeline, beat: 0 }];
  let tempo = 0, meter = 0, tick = 0, directions = 0;
  const bars = [];
  for (let index = range.start_bar; index < range.end_bar; index++) {
    const start = barBeat(timeline, index), end = barBeat(timeline, index + 1);
    while (meters[meter + 1]?.beat <= start) meter++;
    const { numerator, denominator } = meters[meter];
    const size = Math.round((end - start) * divisions);
    if (size <= 0) throw Error("变拍间隔小于一个记谱时钟。");
    const partial = size !== numerator * 4 * divisions / denominator;
    let marks = "";
    for (const section of sections) {
      if (section.start_bar === index || index === range.start_bar && section.start_bar < index && section.end_bar > index)
        marks += `<direction><direction-type><rehearsal>${xml(section.name)}</rehearsal></direction-type></direction>`;
    }
    // MusicXML 3.1 has no continuous playback curve. Preserve its endpoints
    // and sample linear segments at each quarter and at bar boundaries.
    for (let beat = start; beat < end;) {
      while (tempos[tempo + 1]?.beat <= beat) tempo++;
      const point = tempos[tempo], next = tempos[tempo + 1];
      const linear = point.curve === "linear" && next;
      const bpm = linear ? point.bpm + (next.bpm - point.bpm) * (beat - point.beat) / (next.beat - point.beat) : point.bpm;
      const visible = point.beat === beat || (index === range.start_bar && beat === start);
      const offset = Math.min(size - 1, Math.round((beat - start) * divisions));
      const value = +bpm.toFixed(4);
      if (visible || linear) {
        if (++directions > eventLimit) throw tooLarge();
        const ramp = linear && Math.abs(next.bpm - bpm) >= 0.05
          ? `<direction-type><words>线性变速 → ${+next.bpm.toFixed(2)}</words></direction-type>`
          : "";
        marks += visible
          ? `<direction placement="above"><direction-type><metronome><beat-unit>quarter</beat-unit><per-minute>${value}</per-minute></metronome></direction-type>${ramp}<offset sound="yes">${offset}</offset><sound tempo="${value}"/></direction>`
          : `<sound tempo="${value}"><offset>${offset}</offset></sound>`;
      }
      beat = Math.min(next?.beat ?? Infinity, linear ? beat + 1 : Infinity);
    }
    bars.push({ start, end, tick, size, partial, numerator, denominator, marks, number: index + 1 });
    tick += size;
  }
  return bars;
}

function pitchXml({ step, octave, alter }: PreparedNote, drums: boolean) {
  if (drums) return `<unpitched><display-step>${step}</display-step><display-octave>${octave}</display-octave></unpitched>`;
  return `<pitch><step>${step}</step>${alter ? `<alter>${alter}</alter>` : ""}<octave>${octave}</octave></pitch>`;
}

export function musicXML(state: Summary, parts: Part[], meta: SongMeta, sections: readonly Section[], range: Range,
  grid: ScoreGrid = "1/16", tonality: KeyInput = {}) {
  const bars = measures(state.timeline, sections, range);
  const score = prepareNotation({ ...tonality, bars, parts, grid });
  const title = xml(state.name || "未命名曲目");
  const credits = (["composer", "lyricist", "arranger"] as const).map(key =>
    meta[key] ? `<creator type="${key}">${xml(meta[key])}</creator>` : "").join("");
  let list = "", body = "";
  for (const [index, part] of parts.entries()) {
    const id = "P" + (index + 1);
    const audio = part.kind === "audio" && !part.notes.length;
    const name = xml(part.name) + (audio ? " · 纯音频轨（无记谱音符）" : "");
    const plan = score.parts[index];
    const drums = plan.staffSpecs[0].clef === "percussion";
    const key = drums || score.key.key_unspecified ? ""
      : `<key><fifths>${score.key.fifths}</fifths><mode>${score.key.mode}</mode></key>`;
    const grand = plan.staves === 2;
    const clefs = plan.staffSpecs.map(({ number, clef }) => {
      const [sign, line] = { treble: ["G",2], bass: ["F",4], alto: ["C",3], percussion: ["percussion",3] }[clef];
      return `<clef${grand ? ` number="${number}"` : ""}><sign>${sign}</sign><line>${line}</line></clef>`;
    }).join("");
    const kit = drums ? [...new Set(part.notes.map(n => n.pitch))] : [];
    list += `<score-part id="${id}"><part-name>${name}</part-name>` +
      kit.map(p => `<score-instrument id="${id}-I${p}"><instrument-name>GM ${p}</instrument-name></score-instrument>`).join("") +
      kit.map(p => `<midi-instrument id="${id}-I${p}"><midi-channel>10</midi-channel><midi-unpitched>${p + 1}</midi-unpitched></midi-instrument>`).join("") +
      "</score-part>";
    body += `<part id="${id}">`;
    for (const [i, bar] of bars.entries()) {
      const { size, numerator, denominator } = bar;
      const prev = bars[i - 1];
      body += `<measure number="${bar.number}"${bar.partial ? ' implicit="yes"' : ""}>`;
      if (!prev || prev.numerator !== numerator || prev.denominator !== denominator) {
        body += `<attributes><divisions>${divisions}</divisions>${prev ? "" : key}` +
          `<time><beats>${numerator}</beats><beat-type>${denominator}</beat-type></time>` +
          (grand ? "<staves>2</staves>" : "") + clefs +
          (plan.writtenOctaves ? "<transpose><chromatic>0</chromatic><octave-change>-1</octave-change></transpose>" : "") + "</attributes>";
      }
      if (!index) body += bar.marks;
      for (const [v, lane] of plan.measures[i].voices.entries()) {
        if (v) body += `<backup><duration>${size}</duration></backup>`;
        let total = 0;
        for (const event of lane.events) {
          const { duration, type, dotted } = event;
          const full = event.kind === "rest" && event.fullMeasure;
          const base = 4 * divisions / 2 ** durationTypes.indexOf(type);
          // Only truncated meter changes can leave a sub-512th remainder.
          const remainder = !full && !dotted && duration !== base;
          const ties: string[] = [];
          if (event.kind === "chord") {
            if (event.tieStop) ties.push("stop");
            if (event.tieStart) ties.push("start");
          }
          const tones = event.kind === "chord" ? event.notes : [null];
          for (const [j, tone] of tones.entries()) {
            const head = tone ? pitchXml(tone, drums) : full ? '<rest measure="yes"/>' : "<rest/>";
            body += "<note>" + (j ? "<chord/>" : "") + head + `<duration>${duration}</duration>` +
              ties.map(t => `<tie type="${t}"/>`).join("") +
              (drums && tone ? `<instrument id="${id}-I${tone.pitch}"/>` : "") +
              `<voice>${lane.voice}</voice>` + (full ? "" : `<type>${type}</type>`) + (dotted ? "<dot/>" : "") +
              (tone?.accidental ? `<accidental>${tone.accidental}</accidental>` : "") +
              (remainder ? `<time-modification><actual-notes>${base}</actual-notes><normal-notes>${duration}</normal-notes></time-modification>` : "") +
              (drums && tone && [42, 44, 46, 49, 51].includes(tone.pitch) ? "<notehead>x</notehead>" : "") +
              (grand ? `<staff>${lane.staff}</staff>` : "") +
              (ties.length ? "<notations>" + ties.map(t => `<tied type="${t}"/>`).join("") + "</notations>" : "") + "</note>";
          }
          total += duration;
        }
        if (total !== size) throw Error(`score_duration_mismatch: ${id}/${bar.number}/${lane.staff}/${lane.voice}`);
      }
      body += "</measure>";
    }
    body += "</part>";
  }
  const result = `<?xml version="1.0" encoding="UTF-8"?>\n<score-partwise version="3.1"><work><work-title>${title}</work-title></work>` +
    `<identification>${credits}</identification><part-list>${list}</part-list>${body}</score-partwise>\n`;
  if (Buffer.byteLength(result) > 12 << 20) throw tooLarge();
  return result;
}
