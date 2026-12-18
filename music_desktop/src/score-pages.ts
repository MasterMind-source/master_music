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

type Tone = { y: number; sharp: boolean; cross: boolean; start: boolean; stop: boolean };
type Event = { tick: number; voice: number; duration: number; type: string; tones: Tone[] };
function readEvents(measure: Element, sign: string) {
  const events: Event[] = [];
  let tick = 0;
  for (const e of Array.from(measure.childNodes)) {
    if (e.nodeName === "backup") tick -= +value(e as Element, "duration");
    if (e.nodeName !== "note") continue;
    const n = e as Element;
    if (!all(n, "chord").length) {
      const duration = +value(n, "duration");
      events.push({ tick, duration, voice: +value(n, "voice"), type: value(n, "type") || "whole", tones: [] });
      tick += duration;
    }
    if (all(n, "rest").length) continue;
    const step = value(n, "step") || value(n, "display-step");
    const octave = +(value(n, "octave") || value(n, "display-octave"));
    const bottom = sign === "F" ? 18 : sign === "G" ? 30 : 23; // G2, E4, E3
    const y = 36 - ("CDEFGAB".indexOf(step) + 7 * octave - bottom) * 4.5;
    const ties = all(n, "tie").map(t => t.getAttribute("type"));
    events.at(-1)!.tones.push({ y, sharp: !!+value(n, "alter"), cross: value(n, "notehead") === "x",
      start: ties.includes("start"), stop: ties.includes("stop") });
  }
  return events;
}

function staff(events: Event[], xAt: (tick: number) => number, width: number, beat: number) {
  let svg = "";
  const multiple = events.some(n => n.voice > 1);
  const altered = new Set<number>();
  const stems: { x: number; y: number; up: boolean; flags: number; event: Event }[] = [];
  const ordered = [...events].sort((a, b) => a.tick - b.tick);
  const offsets = new Map<Event, number>();
  for (let i = 0; i < ordered.length; i++) {
    const n = ordered[i];
    const clash = multiple && ordered.slice(Math.max(0, i - 32), i).some(other => other.tick === n.tick &&
      n.tones.some(t => other.tones.some(b => Math.abs(b.y - t.y) <= 4.5)));
    offsets.set(n, xAt(n.tick) + (clash ? 11 : 0));
  }
  for (const n of ordered) {
    const x = offsets.get(n)!;
    const flags = ["eighth", "16th", "32nd", "64th", "128th", "256th", "512th"].indexOf(n.type) + 1;
    if (!n.tones.length) {
      if (multiple && n.type === "whole") continue;
      svg += at(n.type === "whole" ? width / 2 : x, multiple ? (n.voice % 2 ? -5 : 41) : 18, rest(n.type, flags));
      continue;
    }
    const ys = n.tones.map(t => t.y);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    const up = multiple ? n.voice % 2 === 1 : top + bottom > 36;
    for (let h = -9; h >= top; h -= 9) svg += line(x - 9, h, x + 9, h);
    for (let h = 45; h <= bottom; h += 9) svg += line(x - 9, h, x + 9, h);
    let previous = Infinity;
    for (const t of n.tones) {
      const y = t.y, dx = Math.abs(y - previous) < 8 ? (up ? 10 : -10) : 0;
      previous = dx ? Infinity : y;
      if (altered.has(y) !== t.sharp) {
        svg += at(x - 15 + Math.min(0, dx), y, t.sharp
          ? '<path d="M-2 -8V10M2 -10V8" stroke="black"/><path d="M-5 -3L5 -6V-3L-5 0ZM-5 4L5 1V4L-5 7Z"/>'
          : '<path d="M-2 -10V4L2 2V10M-2 -2L2 -4V3" fill="none" stroke="black" stroke-width="1.6"/>');
        if (t.sharp) altered.add(y); else altered.delete(y);
      }
      svg += at(x + dx, y, t.cross ? line(-4, -4, 4, 4, 2) + line(-4, 4, 4, -4, 2)
        : `<ellipse rx="5" ry="3.4" transform="rotate(-22)" stroke="black" stroke-width="1.6" fill="${["half","whole"].includes(n.type) ? "white" : "black"}"/>`);
      const side = up ? 1 : -1;
      if (t.start || t.stop && !n.tick) {
        const arc = (a: number, b: number) =>
          `<path d="M${a} ${y + side * 4}q${(b-a)/2} ${side * 8} ${b-a} 0" stroke="black" stroke-width="1.5" fill="none"/>`;
        if (t.start) svg += arc(x + 4, xAt(n.tick + n.duration) - 5);
        if (t.stop && !n.tick) svg += arc(1, x - 5);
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
  const parts = all(root, "part").map(p => ({ sign: value(p, "sign"), bars: all(p, "measure") }));
  const pages: string[] = [];
  const right = 946, left = 54, start = 100, capacity = right - start;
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
    const heading = all(measure, "direction").map(d => {
      const bpm = value(d, "per-minute"), offset = +value(d, "offset");
      return bpm ? (offset ? `+${+(offset / quarter).toFixed(2)}  ` : "") +
        `${+Number(bpm).toFixed(1)} BPM ${value(d, "words")}` : value(d, "rehearsal");
    }).join("  ·  ");
    const rows = parts.map(p => readEvents(p.bars[index], p.sign));
    const ticks = [...new Set(rows.flatMap(row => row.map(n => n.tick)))].sort((a, b) => a - b);
    const minimum = Math.max(172, ticks.length * 24 + 18, [...heading].length * 13 + 52);
    if (minimum > capacity - 32) throw Error("单小节过密，请降低曲谱量化精度。");
    return { rows, ticks, beats, unit, beat: quarter * 4 / unit, heading, number: measure.getAttribute("number")!,
      partial: measure.getAttribute("implicit") === "yes", minimum, changed };
  }
  type Column = ReturnType<typeof column>;
  function system(columns: Column[], length: number, last: boolean) {
    const extra = (capacity - length) / columns.length;
    // Avoid splitting a multi-track system across pages if it fits on a fresh sheet.
    if (parts.length > 1 && page && y + parts.length * 134 + 35 > 1335) finish();
    let first = true;
    for (const [p, part] of parts.entries()) {
      const ys = columns.flatMap(c => c.rows[p].flatMap(n => n.tones.map(t => t.y)));
      const above = Math.max(39, 19 - Math.min(0, ...ys));
      const below = Math.max(68, 19 + Math.max(36, ...ys));
      if (y + above + below + 35 > 1335) {
        finish();
        first = true;
      }
      const top = y + above + (first ? 32 : 14);
      const audio = names[p].includes("纯音频轨（无记谱音符）");
      const name = audio ? names[p].split(" · 纯音频轨")[0] : names[p];
      page += label(left, y + (first ? 33 : 14), `${String(p + 1).padStart(2, "0")}   ${name}`, 15, "start", 50, true);
      if (audio) page += label(right, y + (first ? 33 : 14), "纯音频轨（无记谱音符）", 15, "end");
      for (let h = 0; h <= 36; h += 9) page += line(left, top + h, right, top + h);
      page += line(left, top, left, top + 36, 1.8) + at(left + 7, top, clef(part.sign));
      let x = start;
      for (const [j, c] of columns.entries()) {
        const meter = !j || c.changed;
        if (first) {
          page += label(x, y + 8, c.number + (c.partial ? "*" : ""), 14, "start", 10, true);
          page += label(x + 40, y + 8, c.heading, 13);
        }
        if (meter) {
          page += label(x + 10, top + 16, String(c.beats), 19, "middle", 3, true);
          page += label(x + 10, top + 34, String(c.unit), 19, "middle", 3, true);
          x += 32;
        }
        const w = c.minimum + extra;
        const position = (tick: number) => {
          const slot = c.ticks.indexOf(tick);
          return slot < 0 ? w : 22 + (w - 18) * slot / c.ticks.length;
        };
        page += at(x, top, staff(c.rows[p], position, w, c.beat));
        x += w;
        page += line(x, top, x, top + 36, 1.5);
      }
      if (last) page += line(right - 5, top, right - 5, top + 36, 3);
      y = top + below;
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
    used += c.minimum + (!row.length || c.changed ? 32 : 0);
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
