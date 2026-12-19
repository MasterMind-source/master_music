const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { app } = require("electron");

module.exports = async function example({ js, wait, click, resizeWindow, dir }) {
  const profile = app.getPath("userData");
  const active = "JSON.parse(localStorage.getItem('music-workspace')).active";
  const stamp = () => [path.join(dir, "runtime"), path.join(dir, "../assets")].map(folder =>
    [folder, ...fs.readdirSync(folder).map(name => path.join(folder, name))].map(file => [file, fs.statSync(file).mtimeMs]));
  const before = stamp(), sessions = new Set();
  const original = JSON.parse(fs.readFileSync(path.join(dir, "runtime/tide-letter.mproj.json")));
  const selector = "#project-sidebar:not([hidden]) .open-example";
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
      b.click();return true;})()`));
    await wait(`${active}!=='${previous}' && document.querySelectorAll('.track-header').length===8 &&
      document.querySelector('.playback-strip audio')?.currentTime>0 && !document.querySelector('.playback-strip audio').paused`);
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
      assert.equal(await js(`JSON.parse(localStorage.getItem('music-workspace')).tasks.find(t=>t.id==='${id}').messages.length`), 0);
    }
  }
  assert.equal(sessions.size, 2);
  assert.deepEqual(stamp(), before);
};
