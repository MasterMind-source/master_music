const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs/promises");
const path = require("node:path");
const tempDirectory = require("./fixtures/temp-directory.cjs");
const { readTheme, saveTheme, readSongMeta, writeSongMeta } = require("../dist/preferences");

async function setup(t) {
  const root = await tempDirectory("song-meta-");
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test("strict built CSP and bounded, closed theme preference", async t => {
  const html = await fs.readFile(path.join(__dirname, "../dist/ui/index.html"), "utf8");
  assert.match(html, /script-src 'self'; style-src 'self';/);
  assert.doesNotMatch(html, /unsafe-inline|<script(?![^>]+ src=)/);
  const root = await setup(t);
  assert.equal(await readTheme(root), "light");
  for (const theme of ["light", "dark", "eyecare", "neon"]) {
    await saveTheme(root, theme);
    assert.equal(await readTheme(root), theme);
  }
  for (const value of ["Dark", "__proto__", "../light", {}, null]) {
    await assert.rejects(saveTheme(root, value));
    await fs.writeFile(path.join(root, "theme.json"), JSON.stringify(value));
    assert.equal(await readTheme(root), "light");
  }
  await fs.writeFile(path.join(root, "theme.json"), "{");
  assert.equal(await readTheme(root), "light");
});

test("song metadata accepts only seven strings and counts encoded JSON bytes before atomic replacement", async t => {
  const root = await setup(t);
  const file = path.join(root, "song-meta.json");
  assert.deepEqual(await readSongMeta(root), {});
  const data = { lyricist: "词", composer: "曲", arranger: "编", vocalist: "唱", artist: "乐队", genre: "民谣", comment: "一\n二" };
  await writeSongMeta(root, data);
  assert.deepEqual(await readSongMeta(root), data);
  const boundary = { comment: "曲" + "x".repeat(32768 - Buffer.byteLength('{"comment":"曲"}')) };
  if (process.platform === "win32") {
    const beforeIno = (await fs.stat(file, { bigint: true })).ino;
    await writeSongMeta(root, boundary);
    assert.notEqual((await fs.stat(file, { bigint: true })).ino, beforeIno);
  } else {
    const old = await fs.open(file, "r");
    try {
      await writeSongMeta(root, boundary);
      assert.deepEqual(JSON.parse(await old.readFile("utf8")), data);
    } finally { await old.close(); }
  }
  assert.equal((await fs.stat(file)).size, 32768);
  for (const value of [null, [], { title: "alias" }, { path: "../" }, { artist: 0 },
    { genre: {} }, { genre: "a\0b" }, JSON.parse('{"__proto__":"test"}'), { comment: boundary.comment + "x" }])
    await assert.rejects(writeSongMeta(root, value));
  assert.deepEqual(await readSongMeta(root), boundary);
  assert.deepEqual(await fs.readdir(root), ["song-meta.json"]);
  await fs.appendFile(file, " ");
  await assert.rejects(readSongMeta(root));
  await fs.writeFile(file, '{"bad":"x"}');
  await assert.rejects(readSongMeta(root));
  await assert.rejects(writeSongMeta(root + "/../escape", {}));
});

test("song metadata refuses linked directories, files and dangling links", async t => {
  const root = await setup(t);
  const task = path.join(root, "task");
  const target = path.join(root, "external");
  await fs.mkdir(task);
  const alias = path.join(root, "linked");
  await fs.symlink(task, alias, "junction");
  await assert.rejects(writeSongMeta(alias, {}));
  await assert.rejects(readSongMeta(alias));
  await fs.writeFile(target, "{}");
  const file = path.join(task, "song-meta.json");
  await fs.link(target, file);
  await assert.rejects(readSongMeta(task));
  await assert.rejects(writeSongMeta(task, {}));
  await fs.unlink(file);
  if (process.platform === "win32") {
    try { await fs.symlink(target, file); } catch (e) { if (e.code === "EPERM") return; throw e; }
  } else await fs.symlink(target, file);
  await assert.rejects(readSongMeta(task));
  await assert.rejects(writeSongMeta(task, { artist: "x" }));
  assert.equal(await fs.readFile(target, "utf8"), "{}");
  await fs.unlink(target);
  await assert.rejects(writeSongMeta(task, {}));
});
