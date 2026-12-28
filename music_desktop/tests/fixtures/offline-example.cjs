const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

// Loaded by the offline-example launcher before the app creates its window.
process.env.DESKTOP_TEST_SCENARIO = "offline-example";

module.exports = async function example({ js, wait, click, resizeWindow, dir }) {
  assert.equal(await js("desktop.showOfflineExample"), true);
  const profile = app.getPath("userData");
  const active = "document.querySelector('main[data-project-id]')?.dataset.projectId";
  const stamp = () => [path.join(dir, "runtime"), path.join(dir, "../assets")].map(folder =>
    [folder, ...fs.readdirSync(folder).map(name => path.join(folder, name))].map(file => [file, fs.statSync(file).mtimeMs]));
  const before = stamp(), sessions = new Set();
  const original = JSON.parse(fs.readFileSync(path.join(dir, "runtime/tide-letter.mproj.json")));
  const selector = "#project-sidebar:not([hidden]) .open-example";
  // The sidebar is clickable before the initial engine session has opened.
  // Session opens are serialized, so wait for its summary before timing the sample.
  await wait("!!document.querySelector('.edit-song:enabled')");
  for (const compact of [false, true]) {
    if (compact) await resizeWindow(820, 600);
    await wait(`document.querySelector('main').dataset.compact === '${compact}'`);
    if (await js("document.querySelector('#project-sidebar').hidden")) {
      await js("document.querySelector('[aria-controls=project-sidebar]').click()");
    }
    await wait(`!!document.querySelector('${selector}:enabled')`);
    assert.deepEqual(await js("Array.from(document.querySelectorAll('button.open-example'), b => b.textContent.trim())"),
      ["打开离线示例工程"]);
    const previous = await js(active);
    const start = Date.now();
    assert.ok(await js(`(()=>{const b=document.querySelector('${selector}'),r=b.getBoundingClientRect();
      if (!b.contains(document.elementFromPoint(r.left+r.width/2,r.top+r.height/2))) return false;
      b.click();return true;})()`, true));
    const opened = `${active}!=='${previous}' && document.querySelectorAll('.track-header').length===8`;
    await wait(opened);
    await wait(`document.querySelector('.playback-strip audio')?.currentTime>0 &&
      !document.querySelector('.playback-strip audio').paused && ${opened}`);
    const elapsed = Date.now() - start;
    console.log(compact ? "compact sidebar" : "wide sidebar", "playback", elapsed, "ms");
    const budgetMs = process.platform === "win32" ? 15000 : (process.env.CI ? 10000 : 5000);
    assert.ok(elapsed < budgetMs, `sample playback took ${elapsed}ms (budget ${budgetMs}ms)`);
    const id = await js(active), root = path.join(profile, "tasks", id);
    const ref = fs.readFileSync(path.join(root, "desktop-project-ref"), "utf8");
    const project = JSON.parse(fs.readFileSync(path.join(root, ref, "project.mproj.json")));
    assert.notEqual(project.session_id, original.session_id);
    assert.equal(project.commit_identity, undefined);
    sessions.add(project.session_id);
    assert.ok(!fs.readdirSync(profile).some(file => /^\.?example-/.test(file)));
    await js("document.querySelector('.transport-play').click()");
    await wait("document.querySelector('.transport-play').ariaPressed==='false'");
    if (!compact) {
      const initial = await js(`desktop.summary('${id}')`);
      const voice = initial.tracks[0];
      await js(`desktop.lockScope('${id}',{target:'${voice.track_id}',start_bar:0,end_bar:512,reason:'混音锁'})`);
      const failure = await js(`desktop.mixerEdit('${id}',{target:'return',id:'reverb',gain_db:-8},${initial.revision}).then(()=>'',e=>e.message)`);
      assert.match(failure, /locked_scope/);
      await wait("document.querySelector('.lock-guidance')?.innerText.includes('共享混响')");
      assert.ok((await js("document.querySelector('.lock-guidance').innerText")).includes(voice.name));
      await click("填入建议");
      await wait("document.querySelector('textarea[aria-label=创作想法]')?.value.includes('共享混响')");
      await wait("!!document.querySelector('.mix-lock[aria-pressed=true]')");
      assert.equal((await js(`desktop.summary('${id}')`)).revision, initial.revision);
      assert.equal(await js(`(async()=> (await window.desktop.listThreads('${id}'))[0].state.messages.length)()`), 0);
    }
  }
  assert.equal(sessions.size, 2);
  assert.deepEqual(stamp(), before);
};

module.exports.checkRestyle = async function checkRestyle({ js, wait, click, task }) {
  const root = path.join(app.getPath("userData"), "tasks", task);
  const ref = fs.readFileSync(path.join(root, "desktop-project-ref"), "utf8");
  const project = () => JSON.parse(fs.readFileSync(path.join(root, ref, "project.mproj.json")));
  const summary = () => js(`desktop.summary('${task}')`);
  const guide = "[aria-label=创作引导]";
  const field = label => `document.querySelector(${JSON.stringify(`${guide} [aria-label="${label}"]`)})`;
  const setInput = (label, value) => js(`(() => {
    const input = ${field(label)};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const confirmText = "确认骨架，保存保护版本并重编";
  const confirm = `Array.from(document.querySelectorAll('${guide} button')).find(b => b.textContent.trim() === '${confirmText}')`;
  const send = async text => {
    await js(`(() => {
      const field = document.querySelector('.work textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, ${JSON.stringify(text)});
      field.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await wait("!!document.querySelector('.work [aria-label=发送]:enabled')");
    await js("document.querySelector('.work [aria-label=发送]').click()");
  };
  await js("document.querySelector('.studio [aria-label=收起编曲台]').click()");
  await wait("!document.querySelector('#studio-pane')");
  const before = project();
  const revision = (await summary()).revision;
  assert.equal(before.tracks[0].role, "melody");
  assert.deepEqual(await js("Array.from(document.querySelectorAll('.edit-song:enabled span'), e=>e.textContent)"), [before.name]);
  await send("/restyle 爵士摇摆");
  await wait(`!!${field("骨架调性")}`);
  await setInput("骨架调性", "C");
  await setInput("第 1 段名称", "A");
  await setInput("第 1 段和弦", Array(5).fill("C G Am F").join(" "));
  await click("核对段落", guide);
  await wait(`(${confirm})?.matches(':enabled')`);
  assert.equal(await js(`${field("骨架调性")}.value`), "C");
  assert.equal(await js(`${field("第 1 段名称")}.value`), "A");
  assert.equal(await js(`${field("第 1 段和弦")}.value`), Array(5).fill("C G Am F").join(" "));
  assert.equal(await js(`${field("第 1 段小节")}.textContent`), "1–20");
  await setInput("第 1 段和弦", Array(4).fill("C G Am F").join(" "));
  await wait(`(${confirm})?.matches(':disabled')`);
  await click("添加段落", guide);
  await setInput("第 2 段名称", "A");
  await setInput("第 2 段和弦", "C G Am F");
  await wait(`${field("第 1 段小节")}?.textContent === '1–16' && ${field("第 2 段小节")}?.textContent === '17–20'`);
  await click("核对段落", guide);
  await wait(`document.body.innerText.includes('段落名称需唯一') && ${field("第 2 段名称")}?.value === 'A' && !(${confirm})`);
  await setInput("第 2 段名称", "B");
  await click("核对段落", guide);
  await wait(`(${confirm})?.matches(':enabled') && ${field("第 2 段名称")}?.value === 'B'`);
  assert.equal((await summary()).revision, revision);
  await click(confirmText, guide);
  await wait(`document.querySelector('${guide}')?.textContent.includes('版本历史与回滚')`);
  const after = project();
  const arranged = (await summary()).revision;
  assert.ok(arranged > revision);
  assert.equal(after.session_id, before.session_id);
  assert.deepEqual(after.tracks.map(t => t.track_id), before.tracks.map(t => t.track_id));
  for (const [i, track] of before.tracks.entries()) {
    if (["bass", "strings", "drums", "harmony"].includes(track.role)) {
      assert.notDeepEqual(after.tracks[i].clips, track.clips);
      assert.ok(after.tracks[i].clips.some(clip => clip.notes.length));
    } else assert.deepEqual(after.tracks[i], track);
  }
  await click("试听", guide);
  await wait("document.querySelector('audio[aria-label=命令试听]')?.currentTime > 0");
  await click("版本历史与回滚", guide);
  const safety = "[...document.querySelectorAll('.version-history[open] .version-row')].find(row => row.querySelector('.version-summary')?.textContent === '重编前保护版本')";
  await wait(`${safety}?.querySelector('.version-row-meta span').textContent === '修订 ${revision}'`);
  await js(safety + ".click()");
  await click("选定历史版本 · 修订 " + revision, ".version-history");
  await wait("document.querySelector('.version-audition audio')?.currentTime > 0");
  await click("恢复这个版本", ".version-history");
  await click("确认恢复", ".version-history");
  await wait("document.querySelector('.version-result')?.textContent.includes('已保存为保护版本')");
  assert.ok((await summary()).revision > arranged);
  assert.deepEqual(project().tracks, before.tracks);
};
