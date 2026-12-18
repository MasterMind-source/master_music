import { randomUUID } from "node:crypto";
import { barBeat } from "./transport.ts";
import type { ScoreGrid, SongMeta, Summary, Track } from "./desktop-types.ts";

type Note = { start: number; length: number; pitch: number; channel: number };
type Part = Track & { notes: Note[] };
type Section = { start_bar: number; end_bar: number; name: string };
type Range = { start_bar: number; end_bar: number };
type State = Summary & { session_id: string };
const divisions = 1920; // engine ticks per quarter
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
        const ramp = linear ? `<direction-type><words>线性变速 → ${+next.bpm.toFixed(2)}</words></direction-type>` : "";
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
type Bar = ReturnType<typeof measures>[number];
type Chord = { start: number; end: number; pitches: number[] };

function voices(part: Part, bars: Bar[], step: number) {
  function snap(beat: number) {
    let lo = 0, hi = bars.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (bars[mid].start <= beat) lo = mid;
      else hi = mid;
    }
    const bar = bars[lo];
    if (beat >= bar.end) return bar.tick + bar.size;
    const local = Math.round((beat - bar.start) * divisions / step) * step;
    return bar.tick + Math.max(0, Math.min(bar.size, local));
  }
  const last = bars.at(-1)!;
  const limit = last.tick + last.size;
  const chords = new Map<string, Chord>();
  for (const n of part.notes) {
    if (n.start >= last.end || n.start + n.length <= bars[0].start) continue;
    const start = Math.min(snap(n.start), Math.max(last.tick, limit - step));
    const snappedEnd = snap(n.start + n.length);
    const end = snappedEnd > start ? snappedEnd : Math.min(limit, start + step);
    const key = start + ":" + end;
    const chord = chords.get(key) ?? { start, end, pitches: [] };
    chord.pitches.push(n.pitch);
    chords.set(key, chord);
  }
  const lanes: Chord[][] = [[]];
  for (const chord of [...chords.values()].sort((a, b) => a.start - b.start || b.end - a.end)) {
    let lane = lanes.find(v => !v.length || v.at(-1)!.end <= chord.start);
    if (!lane) {
      if (lanes.length >= 32) throw tooLarge();
      lanes.push(lane = []);
    }
    chord.pitches.sort((a, b) => a - b);
    lane.push(chord);
  }
  return lanes;
}

const types = ["whole", "half", "quarter", "eighth", "16th", "32nd", "64th", "128th", "256th", "512th"];
const drumPositions = new Map([[35, "F3"], [36, "F3"], [37, "C4"], [38, "C4"], [39, "D4"], [40, "C4"],
  [41, "A3"], [43, "B3"], [45, "D4"], [47, "E4"], [48, "F4"], [50, "G4"], [44, "D3"],
  [42, "G4"], [46, "G4"], [49, "A4"], [51, "F4"]]);

function pitchXml(pitch: number, drums: boolean, id: string) {
  if (drums) {
    const [step, octave] = drumPositions.get(pitch) ?? "E4";
    return [`<unpitched><display-step>${step}</display-step><display-octave>${octave}</display-octave></unpitched>`,
      `<instrument id="${id}-I${pitch}"/>`];
  }
  const key = pitch % 12, step = "CCDDEFFGGAAB"[key];
  const alter = [1, 3, 6, 8, 10].includes(key) ? "<alter>1</alter>" : "";
  return [`<pitch><step>${step}</step>${alter}<octave>${Math.floor(pitch / 12) - 1}</octave></pitch>`, ""];
}

export function musicXML(state: Summary, parts: Part[], meta: SongMeta, sections: readonly Section[], range: Range,
  grid: ScoreGrid = "1/16") {
  const step = divisions * 4 / Number(grid.slice(2));
  const bars = measures(state.timeline, sections, range);
  const title = xml(state.name || "未命名曲目");
  const credits = (["composer", "lyricist", "arranger"] as const).map(key =>
    meta[key] ? `<creator type="${key}">${xml(meta[key])}</creator>` : "").join("");
  let list = "", body = "", events = 0;
  for (const [index, part] of parts.entries()) {
    const id = "P" + (index + 1);
    const audio = part.kind === "audio" && !part.notes.length;
    const name = xml(part.name) + (audio ? " · 纯音频轨（无记谱音符）" : "");
    const drums = part.sound_binding?.midi_channel === 9 || /^(gm\.drums|sf2\.b128\.)/.test(part.sound_binding?.preset_id ?? "") ||
      [part.role_hint, part.role].some(role => role === "drums" || role === "percussion") ||
      part.notes.some(n => n.channel === 9);
    // MusicXML 3.1 octaves start at 0. Transpose the written part up an
    // octave for MIDI 0–11 and restore the sounding pitch on playback.
    const shift = part.notes.some(n => n.pitch < 12) && !drums;
    if (shift && part.notes.some(n => n.pitch >= 120)) throw Error("音轨音域超出 MusicXML 3.1 八度范围。");
    const low = part.notes.length && part.notes.reduce((s, n) => s + n.pitch, 0) / part.notes.length < 60;
    const clef = drums ? "percussion" : low ? "F" : "G";
    const kit = drums ? [...new Set(part.notes.map(n => n.pitch))] : [];
    list += `<score-part id="${id}"><part-name>${name}</part-name>` +
      kit.map(p => `<score-instrument id="${id}-I${p}"><instrument-name>GM ${p}</instrument-name></score-instrument>`).join("") +
      kit.map(p => `<midi-instrument id="${id}-I${p}"><midi-channel>10</midi-channel><midi-unpitched>${p + 1}</midi-unpitched></midi-instrument>`).join("") +
      "</score-part>";
    const lanes = voices(part, bars, step);
    const cursors = lanes.map(() => 0);
    body += `<part id="${id}">`;
    for (const [i, bar] of bars.entries()) {
      const { tick, size, numerator, denominator } = bar;
      const prev = bars[i - 1];
      body += `<measure number="${bar.number}"${bar.partial ? ' implicit="yes"' : ""}>`;
      if (!prev || prev.numerator !== numerator || prev.denominator !== denominator) {
        body += `<attributes><divisions>${divisions}</divisions><time><beats>${numerator}</beats><beat-type>${denominator}</beat-type></time>` +
          `<clef><sign>${clef}</sign><line>${drums ? 3 : low ? 4 : 2}</line></clef>` +
          (shift ? "<transpose><chromatic>0</chromatic><octave-change>-1</octave-change></transpose>" : "") + "</attributes>";
      }
      if (!index) body += bar.marks;
      for (const [v, lane] of lanes.entries()) {
        if (v && (!lane[cursors[v]] || lane[cursors[v]].start >= tick + size)) continue;
        if (v) body += `<backup><duration>${size}</duration></backup>`;
        let pos = 0, total = 0;
        function fill(until: number, chord?: Chord) {
          const beat = divisions * 4 / denominator;
          while (pos < until) {
            const fullRest = !chord && pos === 0 && until === size;
            // Keep aligned halves and wholes intact. Split syncopations at the beat.
            const aligned = pos % (2 * divisions) === 0 && until - pos >= 2 * divisions;
            const available = aligned ? Math.min(until - pos, pos ? 2 * divisions : 4 * divisions)
              : Math.min(until - pos, beat - pos % beat);
            let k = types.findIndex((_, i) => divisions * 4 / 2 ** i <= available);
            // Irregular meter changes may leave a sub-512th remainder.
            if (k < 0) k = types.length - 1;
            const base = divisions * 4 / 2 ** k;
            const length = fullRest ? size : Math.min(available, base);
            const ties = chord ? [chord.start < tick + pos && "stop", chord.end > tick + pos + length && "start"].filter(Boolean) : [];
            for (const [j, pitch] of (chord?.pitches ?? [0]).entries()) {
              if (++events > eventLimit * 2) throw tooLarge();
              const [head, instrument] = chord ? pitchXml(pitch + (shift ? 12 : 0), drums, id) : [fullRest ? '<rest measure="yes"/>' : "<rest/>", ""];
              body += "<note>" + (j ? "<chord/>" : "") + head + `<duration>${length}</duration>` +
                ties.map(t => `<tie type="${t}"/>`).join("") + instrument + `<voice>${v + 1}</voice>` +
                (fullRest ? "" : `<type>${types[k]}</type>`) +
                (!fullRest && length !== base ? `<time-modification><actual-notes>${base}</actual-notes><normal-notes>${length}</normal-notes></time-modification>` : "") +
                (drums && [42, 44, 46, 49, 51].includes(pitch) ? "<notehead>x</notehead>" : "") +
                (ties.length ? "<notations>" + ties.map(t => `<tied type="${t}"/>`).join("") + "</notations>" : "") + "</note>";
              if (!j) total += length;
            }
            pos += length;
          }
        }
        while (cursors[v] < lane.length) {
          const chord = lane[cursors[v]];
          if (chord.start >= tick + size) break;
          fill(chord.start - tick);
          fill(Math.min(size, chord.end - tick), chord);
          if (chord.end > tick + size) break;
          cursors[v]++;
        }
        fill(size);
        if (total !== size) throw Error(`score_duration_mismatch: ${id}/${bar.number}/${v + 1}`);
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
