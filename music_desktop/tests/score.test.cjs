const test = require("node:test");
const assert = require("node:assert/strict");
const { DOMParser } = require("@xmldom/xmldom");
const fs = require("node:fs/promises");
const path = require("node:path");
const { musicXML, scoreParts } = require("../src/score.ts");
const { scorePages } = require("../src/score-pages.ts");
const { divisions, prepareNotation, keyContext, spellPitch, staffPlan } = require("../src/score-notation.ts");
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
        const staff = +(first(n, "staff") || 1);
        const lane = staff + ":" + voice;
        sums.set(lane, (sums.get(lane) || 0) + duration);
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
  assert.match(xml, /线性变速/);
  assert.match(html, /90 → 150 BPM/);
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

const dMinor = { key: "D", mode: "minor" };

function regularBars(count, numerator = 4, denominator = 4) {
  const beats = numerator * 4 / denominator;
  return Array.from({ length: count }, (_, i) => ({
    number: i + 1, numerator, denominator, start: i * beats, end: (i + 1) * beats,
    tick: i * beats * divisions, size: beats * divisions,
  }));
}

// These tracked showcase projects contain only legacy notes and constant meters.
// The project file has no key. Supply the known tonality separately, as the exporter will.
async function showcase(id) {
  const file = path.join(__dirname, "../../examples/v024-showcase", id, "project.mproj.json");
  const project = JSON.parse(await fs.readFile(file, "utf8"));
  const { numerator, denominator } = project.timeline;
  const end = Math.max(...project.tracks.flatMap(t => t.notes.map(n => n.start + n.length)));
  const bars = regularBars(Math.ceil(end * denominator / (4 * numerator)), numerator, denominator);
  return { project, input: { parts: project.tracks, bars } };
}

function prepared(notes, options = {}) {
  return prepareNotation({ parts: [{ ...part, notes }], bars: regularBars(1), ...options }).parts[0];
}

function chords(p) {
  return p.measures.flatMap(m => m.voices.flatMap(v => v.events.filter(e => e.kind === "chord")));
}

function checkPerformance(score, input) {
  assert.equal(score.parts.length, input.parts.length);
  for (const [i, p] of score.parts.entries()) {
    const source = input.parts[i].notes;
    const starts = [];
    assert.equal(p.measures.length, input.bars.length);
    for (const [j, m] of p.measures.entries()) {
      assert.equal(new Set(m.voices.map(v => v.staff)).size, p.staves);
      for (const v of m.voices) {
        let tick = 0;
        for (const e of v.events) {
          assert.equal(e.tick, tick);
          assert.ok(Number.isInteger(e.duration) && e.duration > 0);
          tick += e.duration;
          if (e.kind === "rest") continue;
          assert.equal(new Set(e.notes.map(n => n.pitch)).size, e.notes.length);
          for (const n of e.notes) {
            assert.equal(n.pitch, source[n.sourceIndex].pitch);
            if (!e.tieStop) starts.push(n.sourceIndex);
          }
        }
        assert.equal(tick, input.bars[j].size);
      }
    }
    assert.deepEqual(starts.sort((a,b) => a - b), source.map((_, index) => index));
  }
}

test("notation t06 preserves all 386 piano attacks on both staves, spells D minor and leaves the project intact", async () => {
  const { project, input } = await showcase("t06");
  const before = structuredClone(project);
  const pitches = input.parts[0].notes.map(n => n.pitch);
  assert.deepEqual([input.parts.length, input.bars.length, pitches.length, Math.min(...pitches), Math.max(...pitches)],
    [1, 36, 386, 31, 82]);
  for (const grid of ["1/8", "1/16", "1/32"]) {
    const score = prepareNotation({ ...input, ...dMinor, grid });
    assert.equal(score.key.fifths, -1);
    checkPerformance(score, input);
    const xml = musicXML(project, project.tracks, {}, [], { ...scope, end_bar: 36 }, grid, dMinor);
    const root = validate(xml, input.bars.map(b => b.size / divisions));
    assert.equal(first(root, "fifths"), "-1");
    assert.equal(first(root, "mode"), "minor");
    assert.equal(first(root, "staves"), "2");
    assert.deepEqual(all(root, "clef").map(c => [c.getAttribute("number"), first(c, "sign")]), [["1","G"],["2","F"]]);
    for (const m of all(root, "measure")) {
      assert.ok(all(m, "backup").length);
      assert.deepEqual([...new Set(all(m, "note").map(n => first(n, "staff")))], ["1","2"]);
    }
    const hits = pitchedAttacks(root);
    assert.equal(hits.length, 386);
    assert.equal(hits.filter(n => first(n,"step") === "B" && first(n,"alter") === "-1").length, 48);
    assert.equal(hits.filter(n => first(n,"step") === "C" && first(n,"alter") === "1").length, 19);
    const [p] = score.parts;
    assert.equal(p.staves, 2);
    assert.deepEqual(p.staffSpecs.map(s => s.clef), ["treble", "bass"]);
    const attacks = chords(p).filter(e => !e.tieStop).flatMap(e => e.notes);
    assert.equal(attacks.filter(n => n.step === "B" && n.alter === -1).length, 48);
    assert.equal(attacks.filter(n => n.step === "C" && n.alter === 1).length, 19);
    for (const v of p.measures.flatMap(m => m.voices)) {
      for (const e of v.events) {
        if (e.kind === "chord") assert.ok(e.notes.every(n => (n.pitch < 60 ? 2 : 1) === v.staff));
        if (grid === "1/16" && e.kind === "rest") assert.notEqual(e.type, "32nd");
      }
    }
  }
  assert.deepEqual(project, before);
});

test("notation t01 and t10 select treble for low-average guitars and keep ensemble voices intact", async () => {
  for (const [id, count, guitars] of [["t01", 3282, ["清音吉他", "节奏吉他"]], ["t10", 930, ["指弹木吉他"]]]) {
    const { input, project } = await showcase(id);
    const xml = musicXML(project, input.parts, {}, [], { ...scope, end_bar: input.bars.length });
    const root = validate(xml, input.bars.map(b => b.size / divisions));
    const score = prepareNotation(input);
    assert.equal(input.parts.flatMap(p => p.notes).length, count);
    checkPerformance(score, input);
    const named = name => score.parts.find(p => p.name === name);
    for (const name of guitars) {
      const { notes } = input.parts.find(p => p.name === name);
      assert.ok(notes.reduce((sum, n) => sum + n.pitch, 0) / notes.length < 60);
      assert.deepEqual(named(name).staffSpecs, [{ number: 1, clef: "treble" }]);
      assert.equal(named(name).writtenOctaves, 1);
      const guitar = all(root, "part")[input.parts.findIndex(t => t.name === name)];
      assert.equal(first(guitar, "sign"), "G");
      assert.equal(first(guitar, "octave-change"), "-1");
    }
    if (id === "t10") {
      const viola = all(root, "part")[input.parts.findIndex(t => t.name === "中提琴")];
      assert.equal(first(viola, "sign"), "C");
      assert.equal(first(viola, "line"), "3");
    }
    assert.equal(named(id === "t01" ? "鼓组" : "轻打击乐").staffSpecs[0].clef, "percussion");
    assert.equal(named(id === "t01" ? "贝斯" : "大提琴").staffSpecs[0].clef, "bass");
  }
  const low = { name: "低音", notes: [note(40, 0, 1)] };
  assert.equal(staffPlan(low).staffSpecs[0].clef, "bass");
  assert.equal(staffPlan({ ...low, sound_binding: { preset_id: "gm.steel_guitar" } }).staffSpecs[0].clef, "treble");
  const drums = prepared([note(42, 0, 1, 9)], dMinor);
  assert.equal(drums.staffSpecs[0].clef, "percussion");
  assert.deepEqual(chords(drums)[0].notes[0], { pitch: 42, sourceIndex: 0, step: "G", octave: 4, alter: 0 });
});

test("notation distinguishes absent or unspecified keys from explicit major and minor signatures", () => {
  for (const key of [{}, { ...dMinor, key_unspecified: true }, { key: "D" }, { key: "?", mode: "major" }]) {
    const score = prepareNotation({ parts: [part], bars: regularBars(1), ...key });
    assert.deepEqual(score.key, { key_unspecified: true, fifths: null });
    assert.deepEqual(spellPitch(70, score.key), { step: "A", alter: 1, octave: 4 });
  }
  for (const [key, mode, fifths, step, alter] of [
    ["D", "minor", -1, "B", -1], ["Bb", "major", -2, "B", -1],
    ["F#", "minor", 3, "A", 1], ["C", "major", 0, "A", 1],
  ]) {
    const context = keyContext({ key, mode });
    assert.deepEqual(context, { key_unspecified: false, key, mode, fifths });
    assert.deepEqual(spellPitch(70, context), { step, alter, octave: 4 });
  }
  assert.deepEqual(spellPitch(65, keyContext({ key: "F#", mode: "minor" })), { step: "E", alter: 1, octave: 4 });
});

test("notation remembers naturals across voices by octave, resets at barlines and skips ties", () => {
  const p = prepared([note(70,0,.5), note(71,.5,1.5), note(71,1,.25), note(83,1.5,.5),
    note(70,2,.5), note(71,3,1.5), note(71,4.5,.5), note(67,0,1)], { bars: regularBars(2), ...dMinor });
  const voiceOf = index => p.measures[0].voices.find(v =>
    v.events.some(e => e.kind === "chord" && e.notes.some(n => n.sourceIndex === index))).voice;
  assert.notEqual(voiceOf(1), voiceOf(2));
  const starts = chords(p).filter(e => !e.tieStop).flatMap(e => e.notes).sort((a,b) => a.sourceIndex - b.sourceIndex);
  assert.deepEqual(starts.map(n => n.accidental), [undefined, "natural", undefined, "natural", "flat", "natural", "natural", undefined]);
  const continuation = chords(p).find(e => e.tieStop && e.notes[0].sourceIndex === 5);
  assert.equal(continuation.notes[0].accidental, undefined);
});

test("notation groups 6/8 in dotted quarters and ties a syncopation across beats and bars", () => {
  const bars = regularBars(2, 6, 8);
  const p = prepared([note(60,0,1.5), note(62,2.5,2.5)], { bars });
  assert.equal(p.measures[0].groupTicks, divisions * 1.5);
  assert.deepEqual(chords(p).map(e => [e.tick / divisions, e.type, e.dotted, e.tieStop, e.tieStart]), [
    [0, "quarter", true, false, false], [2.5, "eighth", false, false, true],
    [0, "quarter", true, true, true], [1.5, "eighth", false, true, false],
  ]);
  const silent = prepared([note(64,1.5,1.5)], { bars });
  assert.equal(silent.measures[0].voices[0].events[0].dotted, true);
  assert.equal(silent.measures[1].voices[0].events[0].fullMeasure, true);
});

test("notation keeps aligned 4/4 lengths, exposes the midpoint and clips to a partial bar", () => {
  const p = prepared([note(60,0,4), note(62,5,2), note(64,8,1.5)], { bars: regularBars(3) });
  assert.deepEqual(chords(p).map(e => [e.type, e.dotted, e.tieStop, e.tieStart]), [
    ["whole", false, false, false], ["quarter", false, false, true],
    ["quarter", false, true, false], ["quarter", true, false, false],
  ]);
  const bars = [{ ...regularBars(1)[0], number: 2, start: 4, end: 5.5, size: 1.5 * divisions }];
  const clipped = prepared([note(50,0,1), note(60,3,4), note(70,5.5,1)], { bars });
  assert.deepEqual(chords(clipped).map(e => [e.notes[0].sourceIndex, e.duration / divisions, e.tieStart, e.tieStop]),
    [[1, 1.5, false, false]]);
});

test("notation jointly quantizes onset and length, preserves short attacks and separates rapid repeats from chords", () => {
  // Snapping .11 and .66 independently would turn the .55-beat note into .75.
  const notes = [note(60,.06,.04), note(64,0,.1), note(60,0,.05), note(67,.11,.55), note(69,1,.25)];
  const before = structuredClone(notes);
  const p = prepared(notes);
  const starts = chords(p).filter(e => !e.tieStop);
  const repeats = starts.filter(e => e.notes.some(n => n.pitch === 60)).sort((a,b) => a.tick - b.tick);
  assert.deepEqual(repeats.map(e => [e.tick / divisions, e.notes.find(n => n.pitch === 60).sourceIndex]), [[0, 2], [.125, 0]]);
  assert.deepEqual(repeats[0].notes.map(n => n.pitch), [60,64]);
  assert.ok(repeats[0].duration <= repeats[1].tick);
  assert.equal(starts.find(e => e.notes[0].pitch === 67).duration, divisions / 2);
  assert.equal(starts.find(e => e.notes[0].pitch === 69).duration, divisions / 4);
  assert.deepEqual(notes, before);
  const tail = [3.94, 3.96, 3.98].map(start => note(72, start, .02));
  for (const grid of ["1/8", "1/16", "1/32"]) {
    const hits = chords(prepared(tail, { grid })).filter(e => !e.tieStop);
    assert.deepEqual(hits.map(e => e.notes.map(n => n.sourceIndex)), [[0], [1], [2]]);
    assert.ok(hits[0].tick < hits[1].tick && hits[1].tick < hits[2].tick);
    assert.equal(hits[2].tick + hits[2].duration, 4 * divisions);
  }
});

function pitchedAttacks(root) {
  return all(root, "note").filter(n => all(n, "pitch").length &&
    !all(n, "tie").some(t => t.getAttribute("type") === "stop"));
}

test("MusicXML key input controls signatures and accidental recall without assuming a key", () => {
  const notes = [70,71,71,70,61,60,71,71].map((pitch, i) => note(pitch, i * .5, .5));
  notes.push(note(71, 4, 1));
  const exportKey = key => musicXML(state, [{ ...part, notes }], {}, [], { ...scope, end_bar: 2 }, undefined, key);
  const root = validate(exportKey(dMinor), [4,4]);
  assert.deepEqual(pitchedAttacks(root).map(n => first(n,"accidental")),
    [undefined, "natural", undefined, "flat", "sharp", "natural", "natural", undefined, "natural"]);
  assert.match(exportKey({ key: "Bb", mode: "major" }), /<fifths>-2<\/fifths>/);
  assert.match(exportKey({ key: "F#", mode: "minor" }), /<fifths>3<\/fifths>/);
  assert.match(exportKey({ key: "C", mode: "major" }), /<fifths>0<\/fifths>/);
  for (const key of [undefined, { ...dMinor, key_unspecified: true }, { key: "D" }]) {
    assert.doesNotMatch(exportKey(key), /<key>|<fifths>/);
    assert.equal(exportKey(key), exportKey(undefined));
  }
});

test("MusicXML keeps rapid repeated pitches distinct even at the end of the selected bar", () => {
  const notes = [0,.02,.04,3.94,3.96,3.98].map(start => note(60, start, .02));
  for (const grid of ["1/8", "1/16", "1/32"]) {
    const xml = musicXML(state, [{ ...part, notes }], {}, [], scope, grid);
    const root = validate(xml, [4]);
    assert.equal(pitchedAttacks(root).length, notes.length);
    assert.equal(all(root, "chord").length + all(root, "backup").length, 0);
  }
});

test("MusicXML spells dotted values and ties at 4/4 midpoint, compound beats and barlines", () => {
  for (const [numerator, denominator, notes, expected] of [
    [4,4, [note(60,1,2), note(62,4,1.5)], [["quarter",false,"start"],["quarter",false,"stop"],["quarter",true,""]]],
    [6,8, [note(60,0,1.5), note(62,2.5,2.5)], [["quarter",true,""],["eighth",false,"start"],
      ["quarter",true,"stop,start"],["eighth",false,"stop"]]],
  ]) {
    const xml = musicXML({ ...state, timeline: { bpm: 90, numerator, denominator } },
      [{ ...part, notes }], {}, [], { ...scope, end_bar: 2 });
    const root = validate(xml, Array(2).fill(numerator * 4 / denominator));
    assert.doesNotMatch(xml, /time-modification/);
    assert.deepEqual(all(root, "pitch").map(({ parentNode: n }) =>
      [first(n,"type"), !!all(n,"dot").length, all(n,"tie").map(t => t.getAttribute("type")).join(",")]), expected);
  }
});
