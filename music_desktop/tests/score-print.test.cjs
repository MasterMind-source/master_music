const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { execFileSync, spawnSync } = require("node:child_process");
const temp = require("./fixtures/temp-directory.cjs");
const { runScore } = require("./fixtures/run-score.cjs");

function checkRaster(file, page) {
  const data = execFileSync("pdftoppm", ["-singlefile","-f",String(page),"-scale-to-x","1000",
    "-scale-to-y","1414","-gray",file], { maxBuffer: 2 << 20 });
  const header = "P5\n1000 1414\n255\n";
  assert.equal(data.subarray(0,header.length).toString(),header);
  const pixels = data.subarray(header.length);
  const ink = pixels.subarray(145000,1335000).reduce((n,x) => n + (x < 170),0);
  assert.ok(ink > 2500, "empty staff area");
  // Four different Han glyphs. Compare normalized binary masks, allowing
  // subpixel shifts of otherwise identical .notdef boxes.
  const shapes = [];
  for (let i = 0; i < 4; i++) {
    const mask = [];
    for (let y = 44; y < 82; y++) for (let x = 436 + 32*i; x < 468 + 32*i; x++)
      mask.push(Number(pixels[y*1000+x] < 128));
    assert.ok(mask.filter(Boolean).length > 120, "empty title glyph");
    for (const other of shapes) {
      for (const offset of [-1,0,1]) {
        const diff = mask.reduce((n, bit, j) => n + (bit !== other[j + offset]), 0);
        assert.ok(diff > 100, "repeated placeholder glyph");
      }
    }
    shapes.push(mask);
  }
  return ink;
}

test("Electron prints isolated A4 scores with Chinese metadata, complete pagination and cancellation", async t => {
  const base = await temp("score-pdf-test-");
  t.after(() => fs.rm(base,{recursive:true,force:true,maxRetries:5}));
  const log = await runScore(base);
  console.log(log);
  assert.match(log,/sandbox verified/);
  const poppler = ["pdftotext","pdftoppm","pdfinfo"].every(exe => spawnSync(exe,["-v"]).status === 0);
  if (!poppler && process.platform !== "linux") {
    console.log("Poppler unavailable. Verified native printing, header, page count and sandbox.");
    return;
  }
  for (const [title, last] of [["潮汐来信",20],["节拍练习",146]]) {
    const file = path.join(base,title+".pdf");
    const info = execFileSync("pdfinfo",[file],{encoding:"utf8"});
    assert.match(info,/Page size:.*A4/);
    const pages = +info.match(/Pages:\s+(\d+)/)[1];
    assert.ok(pages > 1 && pages <= 120);
    const text = execFileSync("pdftotext",["-layout",file,"-"], {encoding:"utf8"}).split("\f");
    const ink = [];
    for (let p = 1; p <= pages; p++) {
      const compact = text[p-1].replace(/\s/g,"");
      for (const expected of [title,"作曲林晓风","作词陈雨晴",`第${p}页/共${pages}页`])
        assert.ok(compact.includes(expected), expected);
      ink.push(checkRaster(file,p));
    }
    assert.match(text[pages-1],new RegExp("\\b"+last+"\\b"));
    if (last === 20) assert.match(text[pages-1], /鼓组/);
    console.log(title, {pages, last, minInk:Math.min(...ink), lastInk:ink.at(-1), distinctHan:4});
    if (process.env.SCORE_EVIDENCE) await fs.copyFile(file,path.join(process.env.SCORE_EVIDENCE,title+".pdf"));
  }
});

const { musicXML } = require("../src/score.ts");
const { scorePages } = require("../src/score-pages.ts");
const note = (pitch, start, length) => ({ pitch, start, length, channel: 0 });
function render(notes, end_bar, key, numerator = 4, denominator = 4) {
  const project = { name: "印谱", timeline: { bpm: 80, numerator, denominator } };
  return scorePages(musicXML(project, [{ name: "钢琴", kind: "midi", notes }], {}, [],
    { start_bar: 0, end_bar }, "1/16", key));
}

test("SVG spells flats, sharps and natural recall, including negative alter without an explicit accidental", () => {
  const flat = render([note(71,0,1), note(70,1,1), note(70,2,1)], 1, { key:"D", mode:"minor" });
  assert.deepEqual(flat.match(/[♮♭♯]/g), ["♭","♮","♭"]);
  const chromatic = render([note(61,0,1), note(60,1,1)], 1, { key_unspecified:true });
  assert.deepEqual(chromatic.match(/[♮♭♯]/g), ["♯","♮"]);
  assert.doesNotMatch(chromatic, /key-signature/);
  const xml = '<score-partwise><part-list><score-part><part-name>P</part-name></score-part></part-list>' +
    '<part><measure number="1"><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time>' +
    '<clef><sign>G</sign></clef></attributes><note><pitch><step>B</step><alter>-1</alter><octave>4</octave></pitch>' +
    '<duration>4</duration><type>whole</type></note></measure></part></score-partwise>';
  assert.deepEqual(scorePages(xml).match(/[♮♭♯]/g), ["♭"]);
  // A high C/C# chord reverses for engraving. The following C# still
  // inherits the alteration of the last written tone in the chord.
  const unison = render([note(72,0,1), note(73,0,1), note(73,1,1)], 1);
  assert.deepEqual(unison.match(/[♮♭♯]/g), ["♯"]);
  const sharp = render([note(66,0,1)], 1, { key:"F#", mode:"minor" });
  assert.deepEqual(sharp.match(/[♮♭♯]/g), ["♯","♯","♯"]);
});

test("SVG keeps grand staff pairs on each A4 page and repeats signatures and split ties per staff", () => {
  const html = render([note(36,0,160), note(72,0,160)], 40, { key:"Bb", mode:"major" });
  const pages = html.match(/<svg [\s\S]*?<\/svg>/g);
  assert.ok(pages.length > 1);
  for (const page of pages) {
    const ids = [...page.matchAll(/data-staff="(\d)"/g)].map(m => +m[1]);
    assert.ok(ids.length && ids.length % 2 === 0);
    assert.deepEqual(ids, ids.map((_,i) => i % 2 + 1));
    assert.equal(page.match(/class="key-signature"/g).length, ids.length);
    assert.equal(page.match(/♭/g).length, ids.length * 2);
  }
  const rows = html.split(/<g data-part="1" data-staff="[12]">/).slice(1);
  assert.equal(rows.length, 20);
  for (const [i, row] of rows.entries()) {
    assert.equal((row.match(/class="tie incoming"/g) ?? []).length, Number(i >= 2));
    assert.equal((row.match(/class="tie outgoing"/g) ?? []).length, Number(i < rows.length - 2));
    assert.equal(row.match(/class="tie joined"/g).length, 3);
  }
});

test("SVG groups 6/8 eighths by threes and offsets dotted seconds and stacked accidentals", () => {
  const six = render([65,67,71,72,71,69].map((pitch,i) => note(pitch,i/2,.5)), 1, {}, 6, 8);
  assert.equal(six.match(/stroke-width="3.8"/g).length, 4);
  const chord = render([note(61,0,1.5), note(63,0,1.5)], 1);
  const heads = [...chord.matchAll(/translate\(([\d.]+) [\d.-]+\)"><ellipse/g)].map(m => +m[1]);
  const signs = [...chord.matchAll(/<text x="([\d.]+)" [^>]*>♯<\/text>/g)].map(m => +m[1]);
  assert.equal(Math.abs(heads[0] - heads[1]), 10);
  assert.ok(Math.abs(signs[0] - signs[1]) >= 12 && Math.max(...signs) < Math.min(...heads) - 10);
  assert.ok(chord.match(/class="dot"/g).length >= 2);
});

test("SVG renders t06, t01 and t10 without invalid coordinates or changes to the source", async () => {
  for (const id of ["t06","t01","t10"]) {
    const file = path.join(__dirname, "../../examples/v024-showcase", id, "project.mproj.json");
    const project = JSON.parse(await fs.readFile(file, "utf8"));
    const before = structuredClone(project);
    const { numerator, denominator } = project.timeline;
    const end = Math.max(...project.tracks.flatMap(t => t.notes.map(n => n.start + n.length)));
    const scope = { start_bar:0, end_bar:Math.ceil(end * denominator / (4 * numerator)) };
    const key = id === "t06" ? { key:"D", mode:"minor" } : {};
    for (const grid of ["1/8","1/16","1/32"]) {
      const xml = musicXML(project, project.tracks, {}, [], scope, grid, key);
      const html = scorePages(xml);
      assert.match(html, /<ellipse/);
      assert.doesNotMatch(html, /NaN|Infinity|undefined/);
      assert.equal((html.match(/class="tie outgoing"/g) ?? []).length,
        (html.match(/class="tie incoming"/g) ?? []).length);
      if (id === "t06") assert.match(html, /data-staff="2"/);
      for (const track of project.tracks) assert.ok(html.includes(track.name));
    }
    assert.deepEqual(project, before);
  }
});
