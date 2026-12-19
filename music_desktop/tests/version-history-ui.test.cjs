const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { buildSync } = require("esbuild");

const { outputFiles } = buildSync({
  entryPoints: [path.join(__dirname, "../src/version-history.tsx")],
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom"],
});
const ui = {};
new Function("module", "require", outputFiles[0].text)(ui, require);
const { appendVersionPage, conversationLabel, findVersion, projectTitle, versionAudio, versionError, versionProblem } = ui.exports;

const chat = (id, turnId, revision = 4) => ({
  id, turnId, revision, kind: "chat", valid: true, missingAssets: [],
});

test("version links prefer the originating turn across pages and reopened revisions", () => {
  const sameRevision = chat("new", "new-turn");
  const wanted = chat("old", "old-turn");
  const first = appendVersionPage(undefined, { items: [sameRevision], total: 3, hasMore: true });
  assert.equal(findVersion(first, { revision: 4, turnId: "old-turn" }), undefined);

  const protection = { ...chat("backup", undefined, 5), kind: "protection" };
  const second = appendVersionPage(first, { items: [sameRevision, wanted, protection], total: 3, hasMore: false });
  assert.deepEqual(second.items, [sameRevision, wanted, protection]);
  assert.equal(second.offset, 4);
  assert.equal(second.total, 3);
  assert.equal(findVersion(second, { revision: 4, turnId: "old-turn" }), wanted);
  assert.equal(findVersion(second, { revision: 4, turnId: "missing-turn" }), undefined);
  assert.equal(findVersion(second, { id: "backup" }), protection);
});

test("unusable versions explain why and translate recoverable desktop errors", () => {
  const version = chat("a", "turn");
  assert.equal(versionProblem(version), undefined);
  assert.match(versionProblem({ ...version, valid: false }).reason, /快照无法读取/);
  assert.match(versionProblem({ ...version, kind: "partial" }).reason, /不含完整工程/);
  const missing = versionProblem({ ...version, missingAssets: ["音频素材 bass.wav", "SoundFont 乐器"] });
  assert.match(missing.reason, /bass\.wav.*原来的位置.*音源库/);

  const ipc = message => Error("Error invoking remote method 'project': Error: " + message);
  assert.match(versionError(ipc("有尚未采纳的候选，请先采纳或放弃混音后再恢复版本。"), ""), /调音台采纳或放弃/);
  assert.match(versionError(ipc("版本缺少资源，请先找回SoundFont 乐器"), ""), /SoundFont.*音源库/);
  assert.match(versionError(ipc("版本记录或工程快照损坏、缺失或不可读"), ""), /选择另一条/);
  assert.match(versionError(ipc("stale_expected_revision"), ""), /工程已更新/);
  assert.match(versionError(ipc("恢复前备份失败"), ""), /目录权限和磁盘空间/);
});

test("historical audition uses only its own audio and verifies the returned version", async () => {
  const calls = [];
  const aud = async (...args) => {
    calls.push(["history", ...args]);
    return { version: chat("v4", "turn"), url: "historical-audio" };
  };
  const api = {
    auditionVersion: aud,
    async renderUrl(...args) {
      calls.push(["current", ...args]);
      return { revision: 7, url: "current-audio" };
    },
  };
  const selected = { kind: "history", versionId: "v4" };
  assert.equal(await versionAudio(api, "project", selected, 12), "historical-audio");
  assert.equal(await versionAudio(api, "project", { kind: "current", revision: 7 }, 12), "current-audio");
  await assert.rejects(versionAudio(api, "project", { ...selected, versionId: "other" }, 12), /未就绪/);
  await assert.rejects(versionAudio(api, "project", { kind: "current", revision: 8 }, 12), /stale_expected_revision/);
  const failed = { ...api, auditionVersion: async () => { throw Error("版本缺少资源"); } };
  await assert.rejects(versionAudio(failed, "project", selected, 12), /缺少资源/);
  assert.deepEqual(calls, [
    ["history", "project", "v4"], ["current", "project", 0, 12],
    ["history", "project", "other"], ["current", "project", 0, 12],
  ]);
});

test("real song titles survive blank and default names while old prompt labels drop away", () => {
  const name = "一首比旧版首条消息截断长度更长的曲名 · 回到海边";
  assert.equal(projectTitle(" 我的创作 ", "\n", " " + name), name);
  assert.equal(projectTitle("Untitled", " untitled ", name), name);
  assert.equal(projectTitle(name, "旧标题"), name);
  assert.equal(projectTitle(undefined, "", "我的创作", "Untitled"), undefined);

  const first = "这是一条以前会被截断并当成工程名称显示的创作指令";
  assert.equal(conversationLabel(first.slice(0, 22), first), undefined);
  assert.equal(conversationLabel("Make a soft jazz song ", "Make a soft jazz song with brushed drums"), undefined);
  assert.equal(conversationLabel("这是一条指令", "创作蓝图\n\n- 曲风：爵士\n\n这是一条指令"), undefined);
  assert.equal(conversationLabel("蓝图创作"), undefined);
  assert.equal(conversationLabel(first.slice(0, 22), first, true), first.slice(0, 22));
  assert.equal(conversationLabel(" 潮汐来信 "), "潮汐来信");
});
