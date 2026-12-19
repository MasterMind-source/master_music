import { accidentalMemory, beatGroup, durationTypes } from "./score-notation.ts";
import { DOMParser, type Element } from "@xmldom/xmldom";

// Read only the MusicXML emitted by score.ts. Never copy XML nodes, attributes
// or unescaped text into the printable document.
const all = (e: Element, tag: string) => Array.from(e.getElementsByTagName(tag));
const value = (e: Element, tag: string) => e.getElementsByTagName(tag)[0]?.textContent ?? "";
function label(x: number, y: number, text: string, size = 15, anchor = "start", max = 60, bold = false) {
  const chars = Array.from(text.replace(/\s+/gu, " ").trim());
  const safe = (chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join(""))
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#39;");
  return `<text x="${x}" y="${y}" font-size="${size}" text-anchor="${anchor}" font-weight="${bold ? 700 : 400}">${safe}</text>`;
}
const line = (x: number, y: number, end: number, bottom: number, width = 1) =>
  `<path d="M${x} ${y}L${end} ${bottom}" stroke="black" stroke-width="${width}"/>`;
const at = (x: number, y: number, content: string) => `<g transform="translate(${x} ${y})">${content}</g>`;

function clef(sign: string) {
  if (sign === "percussion") return '<path d="M7 7h5v22H7zM16 7h5v22h-5z"/>';
  if (sign === "C") return '<path d="M2 0h4v36H2zM8 0h1.5v36H8zM10 18L14 10Q15 16 18 15C25 13 20 -3 15 3A3 3 0 1 1 12 2C25 -8 31 19 16 17L14 18L16 19C31 17 25 44 12 34A3 3 0 1 1 15 33C20 39 25 23 18 21Q15 20 14 26Z"/>';
  if (sign === "F") return '<path d="M2 32C27 22 23 -2 10 -1Q0 0 1 10A4 4 0 1 0 4 5C10 -7 25 7 2 32"/><circle cx="24" cy="5" r="2"/><circle cx="24" cy="14" r="2"/>';
  return '<path d="M15 33C2 26 18 15 23 26C27 38 4 40 5 26C6 14 27 6 17 -13C12 -10 9 -3 12 9L20 45Q21 54 10 50Q22 56 22 45L13 7Q11 -4 17 -8C22 3 0 14 1 26C2 43 29 41 27 25C25 10 0 24 15 33"/><circle cx="12" cy="47" r="4"/>';
}

function rest(type: string, flags: number) {
  if (type === "whole" || type === "half") return `<rect x="-6" y="${type === "whole" ? -9 : -4}" width="12" height="4"/>`;
  if (!flags) return '<path d="M-4 -15L5 -5L0 1L6 9Q-5 4 0 15Q-11 5 1 5L-5 -2L1 -8Z"/>';
  let shape = line(5, -9, -2, 3 + 6 * flags, 1.7);
  for (let f = 0; f < flags; f++)
    shape += at(-2 * f, 6 * f, '<circle cx="-2" cy="-8" r="3"/><path d="M-4 -7Q0 -2 5 -9Q0 -5 -4 -7"/>');
  return shape;
}

const symbol = (name: string) => name === "flat" ? "♭" : name === "sharp" ? "♯" : name === "natural" ? "♮" : "";
function keySignature(fifths: number, sign: string) {
  if (!fifths || sign === "percussion") return "";
  const positions = fifths < 0 ? [4, 1, 5, 2, 6, 3, 7] : [0, 3, -1, 2, 5, 1, 4];
  return '<g class="key-signature">' + positions.slice(0, Math.abs(fifths)).map((pos, i) =>
    label(6 + i * 12, (pos + (sign === "F" ? 2 : sign === "C" ? 1 : 0)) * 4.5 + 6, fifths < 0 ? "♭" : "♯", 20, "middle")).join("") + "</g>";
}

type Tone = {
  id: string; step: string; octave: number; alter: number; accidental: string; y: number; dx: number; column: number;
  cross: boolean; start: boolean; stop: boolean;
};
type Event = {
  tick: number; voice: number; duration: number; type: string; dotted: boolean; tones: Tone[]; up: boolean; dx: number;
};
type Slot = { left: number; right: number };
function readEvents(measure: Element, signs: string[], fifths: number, beat: number, slots: Map<number, Slot>) {
  const rows = signs.map(() => [] as Event[]);
  let tick = 0;
  for (const e of Array.from(measure.childNodes)) {
    if (e.nodeName === "backup") tick -= +value(e as Element, "duration");
    if (e.nodeName === "forward") tick += +value(e as Element, "duration");
    if (e.nodeName !== "note") continue;
    const n = e as Element;
    const index = (+value(n, "staff") || 1) - 1, events = rows[index], sign = signs[index];
    if (!all(n, "chord").length) {
      const duration = +value(n, "duration");
      events.push({ tick, duration, voice: +value(n, "voice") || 1, type: value(n, "type") || "whole",
        dotted: !!all(n, "dot").length, tones: [], up: true, dx: 0 });
      tick += duration;
    }
    if (all(n, "rest").length) continue;
    const step = value(n, "step") || value(n, "display-step");
    const octave = +(value(n, "octave") || value(n, "display-octave"));
    const bottom = sign === "F" ? 18 : sign === "G" ? 30 : sign === "C" ? 24 : 23;
    const y = 36 - ("CDEFGAB".indexOf(step) + 7 * octave - bottom) * 4.5;
    const ties = all(n, "tie").map(t => t.getAttribute("type"));
    const alter = +value(n, "alter");
    const id = all(n, "instrument")[0]?.getAttribute("id") ?? step + octave + ":" + alter;
    events.at(-1)!.tones.push({ id, step, octave, alter, accidental: value(n, "accidental"),
      y, dx: 0, column: 0, cross: value(n, "notehead") === "x", start: ties.includes("start"), stop: ties.includes("stop") });
  }
  const recall = accidentalMemory(fifths);
  for (const [index, events] of rows.entries()) {
    const multiple = events.some(n => n.voice > 1);
    let heads: Tone[] = [], columns: number[][] = [], previous = -1;
    let beam: Event | undefined;
    for (const n of events.sort((a, b) => a.tick - b.tick)) {
      if (previous !== n.tick) {
        heads = [];
        columns = [];
        previous = n.tick;
      }
      const slot = slots.get(n.tick) ?? { left: 11, right: 13 };
      slots.set(n.tick, slot);
      if (!n.tones.length) continue;
      // Resolve accidentals in MusicXML order before reversing a down-stem chord.
      for (const t of n.tones) {
        const inferred = t.stop || signs[index] === "percussion" ? undefined : recall(index + 1, t.step, t.octave, t.alter);
        t.accidental = symbol(t.accidental || inferred || "");
      }
      n.tones.sort((a, b) => b.y - a.y);
      n.up = multiple ? n.voice % 2 === 1 : n.tones[0].y + n.tones.at(-1)!.y > 36;
      // A single beam keeps its direction even when it crosses the middle line.
      if (flaggedTypes.includes(n.type)) {
        if (!multiple && beam && beam.tick + beam.duration === n.tick && Math.floor(beam.tick / beat) === Math.floor(n.tick / beat))
          n.up = beam.up;
        beam = n;
      }
      if (!n.up) n.tones.reverse();
      let last = Infinity;
      for (const t of n.tones) {
        // Alternate seconds on either side of the same stem.
        if (Math.abs(t.y - last) < 8) t.dx = n.up ? 10 : -10;
        last = t.dx ? Infinity : t.y;
        for (const h of heads) {
          if (Math.abs(h.y - t.y) < 8) n.dx = Math.max(n.dx, h.dx + 11 - t.dx);
        }
      }
      for (const t of n.tones) {
        t.dx += n.dx;
        heads.push(t);
        if (t.accidental) {
          let col = 0;
          while (columns[col]?.some(y => Math.abs(y - t.y) < 21)) col++;
          (columns[col] ??= []).push(t.y);
          t.column = col;
        }
      }
      slot.left = Math.max(slot.left, 11 - Math.min(0, ...heads.map(t => t.dx)) + columns.length * 12,
        n.tones.some(t => t.stop) && !n.tick ? 22 : 0);
      slot.right = Math.max(slot.right, Math.max(...n.tones.map(t => t.dx)) + (n.dotted ? 17 : 13));
    }
  }
  return rows;
}

type Tie = { x: number; side: number };
const flaggedTypes: readonly string[] = durationTypes.slice(3);
const arc = (a: number, b: number, y: number, bend: number, kind: string) =>
  `<path class="tie ${kind}" d="M${a} ${y + bend * 4}q${(b-a)/2} ${bend * 8} ${b-a} 0" stroke="black" stroke-width="1.5" fill="none"/>`;
const dot = (x: number, y: number) => `<circle class="dot" cx="${x}" cy="${y}" r="1.8"/>`;
function restBounds(type: string, flags: number): [number, number] {
  if (type === "whole") return [-9, -5];
  if (type === "half") return [-4, 0];
  if (!flags) return [-15, 15];
  return [-9, 3 + 6 * flags];
}

function restY(event: Event, events: Event[], voiceRank: Map<number, number>, placed: [number, number][]) {
  const flags = flaggedTypes.indexOf(event.type) + 1;
  const [relTop, relBottom] = restBounds(event.type, flags);
  const rank = voiceRank.get(event.voice) ?? 0;
  const count = voiceRank.size;
  // Upper voices prefer above-center placement; lower voices prefer below-center placement.
  const base = count <= 1 ? 18 : rank === 0 ? 4.5 : rank === count - 1 ? 31.5 : 18;
  const dir = rank === 0 ? -1 : 1;
  const blocked: [number, number][] = [...placed];
  for (const other of events) {
    if (other.tick !== event.tick || !other.tones.length) continue;
    for (const t of other.tones) blocked.push([t.y - 6, t.y + 6]);
  }
  const fits = (y: number) => {
    const top = y + relTop - 2, bottom = y + relBottom + 2;
    return blocked.every(([a, b]) => bottom <= a || top >= b);
  };
  if (fits(base)) return base;
  for (let step = 1; step <= 12; step++) {
    for (const sign of [dir, -dir]) {
      const candidate = base + sign * step * 4.5;
      if (candidate >= -24 && candidate <= 64 && fits(candidate)) return candidate;
    }
  }
  return base;
}

function voiceOrder(events: Event[]) {
  const sums = new Map<number, { total: number; count: number }>();
  for (const n of events) {
    const entry = sums.get(n.voice) ?? { total: 0, count: 0 };
    for (const t of n.tones) {
      entry.total += t.y;
      entry.count++;
    }
    sums.set(n.voice, entry);
  }
  const ordered = [...sums.entries()].sort((a, b) => {
    const meanA = a[1].count ? a[1].total / a[1].count : 18;
    const meanB = b[1].count ? b[1].total / b[1].count : 18;
    return meanA - meanB || a[0] - b[0];
  });
  return new Map(ordered.map(([voice], index) => [voice, index]));
}

function staff(events: Event[], xAt: (tick: number) => number, width: number, beat: number,
  origin: number, ties: Map<string, Tie>, endLine: boolean) {
  let svg = "";
  const multiple = events.some(n => n.voice > 1);
  const rank = multiple ? voiceOrder(events) : new Map<number, number>();
  const placedRests = new Map<number, [number, number][]>();
  const stems: { x: number; y: number; up: boolean; flags: number; event: Event }[] = [];
  const size = events.reduce((max, n) => Math.max(max, n.tick + n.duration), 0);
  for (const n of events) {
    const center = xAt(n.tick), x = center + n.dx, up = n.up;
    const flags = flaggedTypes.indexOf(n.type) + 1;
    if (!n.tones.length) {
      if (multiple && n.type === "whole") continue;
      let y = 18;
      if (multiple) {
        const list = placedRests.get(n.tick) ?? [];
        y = restY(n, events, rank, list);
        const [relTop, relBottom] = restBounds(n.type, flags);
        list.push([y + relTop - 2, y + relBottom + 2]);
        placedRests.set(n.tick, list);
      }
      svg += at(n.type === "whole" ? width / 2 : x, y, rest(n.type, flags));
      if (n.dotted) svg += dot(x + 10, y - 4.5);
      continue;
    }
    const ys = n.tones.map(t => t.y);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    const left = center + Math.min(0, ...n.tones.map(t => t.dx));
    const right = center + Math.max(...n.tones.map(t => t.dx));
    for (let h = -9; h >= top; h -= 9) svg += line(left - 8, h, right + 8, h);
    for (let h = 45; h <= bottom; h += 9) svg += line(left - 8, h, right + 8, h);
    const dots = new Set<number>();
    for (const t of n.tones) {
      const y = t.y, head = center + t.dx;
      if (t.accidental) svg += label(left - 16 - 12 * t.column, y + 6, t.accidental, 20, "middle");
      svg += at(head, y, t.cross ? line(-4, -4, 4, 4, 2) + line(-4, 4, 4, -4, 2)
        : `<ellipse rx="5" ry="3.4" transform="rotate(-22)" stroke="black" stroke-width="1.6" fill="${["half","whole"].includes(n.type) ? "white" : "black"}"/>`);
      if (n.dotted) {
        let dy = y % 9 ? y : y - 4.5;
        while (dots.has(dy)) dy += up ? -9 : 9;
        dots.add(dy);
        svg += dot(right + 10, dy);
      }
      const side = up ? 1 : -1;
      const id = n.voice + ":" + t.id;
      if (t.stop) {
        const from = ties.get(id);
        svg += from ? arc(from.x - origin, head - 5, y, from.side, "joined") : arc(1, head - 5, y, side, "incoming");
        ties.delete(id);
      }
      if (t.start) {
        if (endLine && n.tick + n.duration === size) svg += arc(head + 5, width - 1, y, side, "outgoing");
        else ties.set(id, { x: origin + head + 5, side });
      }
    }
    if (n.type !== "whole")
      stems.push({ x: x + (up ? 4.7 : -4.7), y: up ? top - 29 : bottom + 29, flags, up, event: n });
  }
  // Beam adjacent short notes within one beat of one voice.
  stems.sort((a, b) => a.event.voice - b.event.voice || a.event.tick - b.event.tick);
  for (let i = 0; i < stems.length;) {
    const first = stems[i], direction = first.up ? 1 : -1;
    let end = i + 1;
    while (first.flags && end < stems.length && stems[end].flags && stems[end].up === first.up &&
        stems[end].event.voice === first.event.voice &&
        stems[end].event.tick === stems[end-1].event.tick + stems[end-1].event.duration &&
        Math.floor(stems[end].event.tick / beat) === Math.floor(first.event.tick / beat)) end++;
    const group = stems.slice(i, end);
    const base = (first.up ? Math.min : Math.max)(...group.map(s => s.y));
    for (const [k, stem] of group.entries()) {
      const ys = stem.event.tones.map(t => t.y);
      svg += line(stem.x, first.up ? Math.max(...ys) : Math.min(...ys), stem.x, base, 1.4);
      for (let f = 0; f < stem.flags; f++) {
        const y = base + direction * 5.8 * f;
        if (group.length === 1)
          svg += at(stem.x, y, `<path transform="scale(1 ${direction})" d="M0 0C1 8 14 8 8 21C10 11 2 11 0 7Z"/>`);
        else if (group[k + 1]?.flags > f) svg += line(stem.x, y, group[k + 1].x, y, 3.8);
        else if (!(group[k - 1]?.flags > f)) svg += line(stem.x, y, stem.x + (k ? -8 : 8), y, 3.8);
      }
    }
    i = end;
  }
  return svg;
}

export function scorePages(xml: string) {
  const root = new DOMParser().parseFromString(xml, "application/xml").documentElement!;
  const title = value(root, "work-title");
  const authors = all(root, "creator").map(c => {
    const role = c.getAttribute("type");
    return (role === "composer" ? "作曲" : role === "lyricist" ? "作词" : "编曲") + "  " + c.textContent;
  }).join("     /     ");
  const names = all(root, "part-name").map(e => e.textContent ?? "");
  const parts = all(root, "part").map(p => {
    const bars = all(p, "measure");
    const signs = all(bars[0], "clef").map(c => value(c, "sign"));
    const fifths = +value(bars[0], "fifths");
    return { signs, fifths, bars };
  });
  const pages: string[] = [];
  const right = 946, left = 54;
  const start = 100 + Math.max(...parts.map(p => Math.abs(p.fifths))) * 12, capacity = right - start;
  let y = 145, page = "", bytes = 0;
  function finish() {
    if (pages.length >= 120) throw Error("PDF 曲谱超过 120 页，请缩短区间或减少音轨。");
    bytes += Buffer.byteLength(page);
    if (bytes > 20 << 20) throw Error("曲谱页面过大。");
    pages.push(page);
    page = "";
    y = 145;
  }
  let beats = 0, unit = 0, quarter = 0;
  function column(measure: Element, index: number) {
    const changed = !!value(measure, "beats");
    if (changed) {
      beats = +value(measure, "beats");
      unit = +value(measure, "beat-type");
      quarter = +value(measure, "divisions");
    }
    const headingParts: string[] = [];
    let lastRampTarget: number | undefined;
    for (const d of all(measure, "direction")) {
      const bpmText = value(d, "per-minute"), offset = +value(d, "offset");
      if (!bpmText) {
        const reh = value(d, "rehearsal").trim();
        if (reh) headingParts.push(reh);
        continue;
      }
      const bpmNum = +Number(bpmText).toFixed(1);
      const words = value(d, "words").trim();
      const rampMatch = /→\s*([\d.]+)/.exec(words);
      const prefix = offset ? `+${+(offset / quarter).toFixed(2)} ` : "";
      if (rampMatch) {
        const targetNum = +Number(rampMatch[1]).toFixed(1);
        lastRampTarget = targetNum;
        headingParts.push(Math.abs(targetNum - bpmNum) >= 0.05
          ? `${prefix}${bpmNum} → ${targetNum} BPM`
          : `${prefix}${bpmNum} BPM`);
      } else {
        if (offset && lastRampTarget !== undefined && Math.abs(bpmNum - lastRampTarget) < 0.05) continue;
        headingParts.push(`${prefix}${bpmNum} BPM${words ? " " + words : ""}`);
      }
    }
    const heading = headingParts.join(" · ");
    const slots = new Map<number, Slot>();
    const beat = beatGroup({ numerator: beats, denominator: unit }, quarter);
    const rows = parts.map(p => readEvents(p.bars[index], p.signs, p.fifths, beat, slots));
    const ticks = [...slots.keys()].sort((a, b) => a - b);
    // Keep the existing fixed measure layout. Reserve extra room only at
    // attacks that need accidental columns, displaced heads or dots.
    let span = 0;
    const positions = ticks.map(tick => {
      const { left, right } = slots.get(tick)!;
      const x = span + left;
      span += left + right;
      return x;
    });
    const headingWidth = [...heading].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? 12 : 7), 0);
    const minimum = Math.max(
      172,
      Math.min(span + 10, capacity - 32),
      Math.min(headingWidth + 46, Math.floor((capacity - 32) / 2)),
    );
    if (minimum > capacity - 32 || span > (capacity - 42) * 1.35) throw Error("单小节过密，请降低曲谱量化精度。");
    return { rows, ticks, positions, span, beats, unit, beat, heading, number: measure.getAttribute("number")!,
      partial: measure.getAttribute("implicit") === "yes", minimum, changed };
  }
  type Column = ReturnType<typeof column>;
  function system(columns: Column[], length: number, last: boolean) {
    const extra = (capacity - length) / columns.length;
    const dimensions = parts.map((part, p) => {
      const staves = part.signs.map((sign, i) => {
        let above = 39, below = 68;
        for (const c of columns) {
          const staffEvents = c.rows[p][i];
          const multiple = staffEvents.some(n => n.voice > 1);
          const rank = multiple ? voiceOrder(staffEvents) : new Map<number, number>();
          const placed = new Map<number, [number, number][]>();
          for (const n of staffEvents) {
            if (!n.tones.length && multiple && n.type !== "whole") {
              const flags = flaggedTypes.indexOf(n.type) + 1;
              const list = placed.get(n.tick) ?? [];
              const ry = restY(n, staffEvents, rank, list);
              const [relTop, relBottom] = restBounds(n.type, flags);
              list.push([ry + relTop - 2, ry + relBottom + 2]);
              placed.set(n.tick, list);
              above = Math.max(above, 10 - (ry + relTop));
              below = Math.max(below, ry + relBottom + 18);
              continue;
            }
            for (const t of n.tones) {
              above = Math.max(above, (n.up ? 34 : 19) - t.y);
              below = Math.max(below, (n.up ? 19 : 34) + t.y);
            }
          }
        }
        return { sign, above, below };
      });
      const height = staves.reduce((sum, s) => sum + s.above + s.below, 0);
      return { staves, height };
    });
    const total = dimensions.reduce((sum, d) => sum + d.height + 14, 18);
    if (page && total <= 1190 && y + total > 1335) finish();
    let first = true;
    for (const [p, part] of parts.entries()) {
      // The whole part, including both piano staves, moves as one unit.
      const { staves, height } = dimensions[p];
      if (page && y + height + (first ? 32 : 14) > 1335) {
        finish();
        first = true;
      }
      const audio = names[p].includes("纯音频轨（无记谱音符）");
      const name = audio ? names[p].split(" · 纯音频轨")[0] : names[p];
      const headingY = y + 8;
      y += first ? 32 : 14;
      page += label(left, y, `${String(p + 1).padStart(2, "0")}   ${name}`, 15, "start", 50, true);
      if (audio) page += label(right, y, "纯音频轨（无记谱音符）", 15, "end");
      const firstTop = y + staves[0].above;
      for (const [i, { sign, above, below }] of staves.entries()) {
        const top = y + above;
        const ties = new Map<string, Tie>();
        page += `<g data-part="${p + 1}" data-staff="${i + 1}">`;
        for (let h = 0; h <= 36; h += 9) page += line(left, top + h, right, top + h);
        page += line(left, firstTop, left, top + 36, 1.8) + at(left + 7, top, clef(sign));
        if (part.fifths) page += at(98, top, keySignature(part.fifths, sign));
        let x = start;
        for (const [j, c] of columns.entries()) {
          if (first && !i) {
            page += label(x, headingY, c.number + (c.partial ? "*" : ""), 14, "start", 10, true);
            page += label(x + 32, headingY, c.heading, 12);
          }
          if (c.changed) {
            page += label(x + 10, top + 16, String(c.beats), 19, "middle", 3, true);
            page += label(x + 10, top + 34, String(c.unit), 19, "middle", 3, true);
            x += 32;
          }
          const w = c.minimum + extra;
          const position = (tick: number) => {
            const slot = c.ticks.indexOf(tick);
            const spare = w - 10 - c.span;
            return 5 + c.positions[slot] * Math.min(1, (w - 10) / c.span) + Math.max(0, spare) * slot / c.ticks.length;
          };
          page += at(x, top, staff(c.rows[p][i], position, w, c.beat, x, ties, j === columns.length - 1));
          x += w;
          page += line(x, top, x, top + 36, 1.5);
        }
        if (last) page += line(right - 5, top, right - 5, top + 36, 3);
        page += "</g>";
        y = top + below;
      }
      first = false;
    }
    y += 18;
  }
  let row: Column[] = [], used = 0;
  for (const [i, m] of parts[0].bars.entries()) {
    const c = column(m, i);
    if (row.length && (row.length === 4 || used + c.minimum + (c.changed ? 32 : 0) > capacity)) {
      system(row, used, false);
      row = [];
      used = 0;
    }
    used += c.minimum + (c.changed ? 32 : 0);
    row.push(c);
  }
  system(row, used, true);
  finish();
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Master Music</title><style>@page{size:A4;margin:0}body{margin:0;background:white}
svg{display:block;width:210mm;height:296.5mm;break-after:page;font-family:"Noto Sans CJK SC","Microsoft YaHei","PingFang SC","SimHei",sans-serif}
svg:last-child{break-after:auto}</style></head><body>` + pages.map((content, i) =>
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1414">' +
    label(500, 76, title, 32, "middle", 27, true) + label(500, 111, authors, 17, "middle", 51) +
    line(left, 127, right, 127) + content + line(left, 1340, right, 1340) +
    label(left, 1369, "MASTER MUSIC    /    曲谱", 14, "start", 40, true) +
    label(right, 1369, `第 ${i + 1} 页   /   共 ${pages.length} 页`, 15, "end") +
    "</svg>").join("") + "</body></html>";
}
