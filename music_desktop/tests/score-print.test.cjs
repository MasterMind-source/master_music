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
