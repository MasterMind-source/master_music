const test = require("node:test");
const assert = require("node:assert/strict");
const { DOMParser } = require("@xmldom/xmldom");
const fs = require("node:fs/promises");
const path = require("node:path");
const { musicXML, scoreParts } = require("../src/score.ts");
const { scorePages } = require("../src/score-pages.ts");
const { withScore } = require("./fixtures/score-project.cjs");
const temp = require("./fixtures/temp-directory.cjs");

const all = (node, name) => Array.from(node.getElementsByTagName(name));
const first = (node, name) => all(node, name)[0]?.textContent;
function validate(xml, sizes) {
  const doc = new DOMParser({ onError: (level, message) => assert.fail(level + message) }).parseFromString(xml, "application/xml");
  const root = doc.documentElement;
  assert.equal(root.tagName, "score-partwise");
  assert.equal(root.getAttribute("version"), "3.1");
  const ids = name => all(root, name).map(e => e.getAttribute("id"));
  assert.deepEqual(ids("part"), ids("score-part"));
  assert.ok(ids("part").length);
  for (const part of all(root, "part")) {
    const bars = all(part, "measure");
    assert.equal(bars.length, sizes.length);
    const divisions = +first(part, "divisions");
    assert.ok(Number.isInteger(divisions) && divisions > 0);
    let meter;
    for (const [i, m] of bars.entries()) {
      const capacity = sizes[i] * divisions;
      if (first(m, "beats")) meter = +first(m, "beats") * 4 / +first(m, "beat-type");
      assert.equal(m.getAttribute("implicit") === "yes", meter !== sizes[i]);
      const sums = new Map();
      let cursor = 0;
      for (const n of Array.from(m.childNodes)) {
        if (n.nodeName === "backup") {
          assert.equal(cursor, capacity);
          cursor -= +first(n, "duration");
          assert.equal(cursor, 0);
        }
        if (n.nodeName !== "note") continue;
        assert.equal(["pitch","unpitched","rest"].filter(k => all(n,k).length).length, 1);
        const voice = +first(n, "voice"), duration = +first(n, "duration");
        assert.ok(Number.isInteger(voice) && voice > 0 && Number.isInteger(duration) && duration > 0);
        assert.deepEqual(all(n,"tie").map(t => t.getAttribute("type")), all(n,"tied").map(t => t.getAttribute("type")));
        if (all(n, "chord").length) continue;
        sums.set(voice, (sums.get(voice) || 0) + duration);
        cursor += duration;
      }
      assert.equal(cursor, capacity);
      for (const total of sums.values()) assert.equal(total, capacity);
    }
  }
  return root;
}

const note = (pitch, start, length, channel = 0) => ({ pitch, start, length, channel });
const state = { name: "雨 & <潮>", timeline: { bpm: 90, numerator: 4, denominator: 4 } };
const scope = { start_bar: 0, end_bar: 1 };
const part = { name: "钢琴", kind: "midi", notes: [note(60, 0, 1)] };
const signal = new AbortController().signal;
test("MusicXML 3.1 conserves every voice, handles truncated meters, ramps, percussion, sections and text", () => {
  const bad = '"<&></text><script>alert(1)</script>\'\x01';
  const xml = musicXML({ ...state, timeline: { ...state.timeline,
    meter_map: [{ beat: 0, numerator: 4, denominator: 4 }, { beat: 5.5, numerator: 3, denominator: 8 }],
    tempo_map: [{ beat: 0, bpm: 90, curve: "linear" }, { beat: 6, bpm: 150 }] } },
    [{ ...part, name: bad, notes: [note(40, 0, 6), note(43, 0, 6), note(41, 0.25, 1)] },
      { ...part, notes: [note(38, 1, 1, 9)] }, { name: "环境", kind: "audio", notes: [] }],
    { composer: bad, lyricist: "词 & 曲" }, [{ name: "主歌 <A>", start_bar: 1, end_bar: 3 }], { ...scope, end_bar: 3 });
  const root = validate(xml, [4,1.5,1.5]);
  assert.equal(first(root, "work-title"), state.name);
  assert.equal(first(root, "creator"), bad.slice(0,-1));
  assert.equal(first(root, "part-name"), bad.slice(0,-1));
  assert.equal(first(root, "rehearsal"), "主歌 <A>");
  assert.deepEqual(all(root,"sign").map(e => e.textContent), ["F","F","percussion","percussion","G","G"]);
  for (const tag of ["chord","tie","tied","rest","backup","unpitched"]) assert.ok(all(root,tag).length);
  assert.deepEqual(all(root,"sound").map(e => +e.getAttribute("tempo")), [90,100,110,120,130,140,145,150]);
  assert.equal(first(all(root,"direction").at(-1),"offset"), "960");
  const audio = all(root,"part").at(-1);
  assert.match(all(root,"part-name").at(-1).textContent, /纯音频轨（无记谱音符）/);
  assert.equal(all(audio,"pitch").length + all(audio,"unpitched").length, 0);
  assert.match(xml, /&quot;&lt;&amp;&gt;/);
  const html = scorePages(xml);
  assert.doesNotMatch(html, /<script|<img|<iframe|javascript:/i);
  assert.match(html, /线性变速/);
});

test("MusicXML grids quantize onsets and ends, default 1/16", () => {
  for (const [grid, start] of [[undefined,.25],["1/16",.25],["1/8",.5],["1/32",.375]]) {
    const xml = musicXML(state, [{ ...part, notes: [note(65,.36,.12)] }], {}, [], scope, grid);
    const root = validate(xml, [4]);
    let rest = 0;
    for (const n of all(root,"note")) {
      if (!all(n,"rest").length) break;
      rest += +first(n,"duration");
    }
    assert.equal(rest / +first(root,"divisions"), start);
  }
});

test("MusicXML reads engine-clipped notes with source offset, legacy notes and selected range", async t => {
  const dir = await temp("score-clip-");
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await withScore(dir, "裁剪", async ({ task }) => {
    const result = await task.exportFiles("musicxml", dir, 1, 2, ["trk-1","trk-2"]);
    const xml = await fs.readFile(path.join(dir, result.folder, "曲谱.musicxml"), "utf8");
    const root = validate(xml, [4]);
    assert.equal(all(root,"measure")[0].getAttribute("number"), "2");
    const pitches = all(root,"pitch");
    assert.deepEqual(pitches.map(p => first(p, "step")), ["C","D","E"]);
    assert.deepEqual(pitches.map(p => +first(p.parentNode, "duration") / +first(root,"divisions")), [.5,.5,.5]);
    await assert.rejects(task.exportFiles("musicxml", dir, 0, 2, undefined, undefined, undefined, "wav", "1/4"), /invalid_export_options/);
  }, song => {
    const [legacy, track] = song.tracks;
    song.tracks = [legacy,track];
    song.mix_buses = {};
    const n = (note_id, pitch, start, length) => ({ ...note(pitch,start,length), velocity: 88, note_id });
    legacy.clips = [];
    legacy.notes = [n(1,60,3,1.5)];
    track.clips = [{ clip_id: "clip-1", start: 5, source_offset: 2, length: 2, notes: [
      n(2,62,1,1.5), n(3,64,3.5,1), n(4,69,4.5,1)], cc: [] }];
  });
});

test("MusicXML rejects stale sessions, broken cursors, excess events and over 120 pages", async () => {
  const before = { tracks: [{ ...part, track_id:"a" }], session_id:"s", revision:5 };
  const read = data => scoreParts(before, undefined, scope, async input => {
    assert.equal(input.expected_revision,5);
    return { track_id:"a", session_id:"s", revision:5, ...data };
  }, signal);
  await assert.rejects(read({revision:6}), /stale/);
  await assert.rejects(read({session_id:"t"}), /stale/);
  await assert.rejects(read({page:{total:20001}}), /超限/);
  await assert.rejects(read({page:{offset:0,total:1,next_offset:0},events:part.notes}), /invalid_score_page/);
  const xml = musicXML(state, [part], {}, [], { ...scope, end_bar:4000 });
  assert.throws(() => scorePages(xml), /120 页/);
});

test("MusicXML exports all eight 潮汐来信 tracks and 146 bars of 节拍练习 through real paged inspection", async t => {
  const dir = await temp("score-xml-");
  t.after(() => fs.rm(dir, { recursive:true, force:true }));
  for (const name of ["潮汐来信","节拍练习"]) await withScore(dir, name, async ({ task, state, count }) => {
    assert.ok(count >= 16);
    const result = await task.exportFiles("musicxml", dir, 0, count);
    assert.equal(result.count,1);
    const xml = await fs.readFile(path.join(dir,result.folder,"曲谱.musicxml"),"utf8");
    if (process.env.SCORE_EVIDENCE) await fs.writeFile(path.join(process.env.SCORE_EVIDENCE,name+".musicxml"),xml);
    const root = validate(xml, Array(count).fill(4));
    assert.equal(first(root,"work-title"),name);
    assert.equal(all(root,"part").length,name === "潮汐来信" ? 8 : 1);
    const starts = all(root,"note").filter(n => !all(n,"rest").length && !all(n,"tie").some(t => t.getAttribute("type")==="stop"));
    assert.equal(starts.length, name === "潮汐来信" ? 636 : 1086);
    assert.equal((await task.summary()).revision, state.revision);
    console.log(name, count, "bars", starts.length, "notes");
  });
});
