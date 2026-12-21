const assert = require("node:assert/strict");
const { app, dialog } = require("electron");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { execFileSync } = require("node:child_process");
const { readFileSync, writeFileSync, renameSync, readdirSync, appendFileSync } = require("node:fs");
const path = require("node:path");
const { answer, invokeTool } = require("./model-response.cjs");
const { probeAnswer, assertRefineTools } = require("./listening.cjs");
const { nativeAudioFFmpeg } = require("../../dist/native-audio");

module.exports = async function batch8({ win, js, wait, click, inputValue, resizeWindow, dir, inspectChannel }) {
  const profile = app.getPath("userData");
  const ffmpeg = nativeAudioFFmpeg(path.join(dir, "runtime"));
  const open = dialog.showOpenDialog, save = dialog.showSaveDialog;
  const query = selector => "document.querySelector(" + JSON.stringify(selector) + ")";
  const press = async selector => {
    await wait(query(selector) + " && !" + query(selector) + ".disabled");
    await js(query(selector) + ".click()");
  };
  const workspace = "JSON.parse(localStorage.getItem('music-workspace'))";
  const active = "(" + workspace + ".active || " + workspace + ".tasks[0].id)";
  await wait("!!" + query(".run-trigger"));
  const id = await js(active);
  const call = code => js(`(async()=>{const d=window.desktop,id='${id}';${code}})()`);
  const summary = () => call("return d.summary(id)");
  const quiet = () => wait("document.querySelector('.arranger')?.getAttribute('aria-busy')==='false'");
  const frames = () => js("new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))");
  const bounds = async selector => {
    await frames();
    const failures = await js(`(()=>{
      const root=${query(selector)}, fail=[];
      if(!root?.getClientRects().length || root.scrollWidth>root.clientWidth+2) fail.push('overflow '+root?.scrollWidth+'/'+root?.clientWidth);
      if(document.querySelector('button button')) fail.push('nested button');
      const controls=[...root.querySelectorAll('button,input,select,summary')].filter(b=>b.offsetWidth && b.offsetHeight && !b.closest('[hidden]'));
      for(const [i,a] of controls.entries()) for(const b of controls.slice(i+1)){
        if(a.contains(b)||b.contains(a)) continue;
        const x=a.getBoundingClientRect(),y=b.getBoundingClientRect();
        if(Math.min(x.right,y.right)>Math.max(x.left,y.left)+2 && Math.min(x.bottom,y.bottom)>Math.max(x.top,y.top)+2)
          fail.push([a.ariaLabel||a.innerText,b.ariaLabel||b.innerText]);
      }
      return fail;
    })()`);
    assert.deepEqual(failures, [], selector + " " + JSON.stringify(failures));
  };
  const hitTargets = async selector => {
    assert.deepEqual(await js(`Array.from(document.querySelectorAll(${JSON.stringify(selector)})).filter(b => {
      const r = b.getBoundingClientRect(), hit = document.elementFromPoint(r.x + r.width/2, r.y + r.height/2);
      return !r.width || r.top < 0 || r.bottom > innerHeight || !b.contains(hit);
    }).map(b => b.outerHTML)`), []);
  };
  const resize = async (width, height) => {
    resizeWindow(width, height);
    // Window decorations can subtract pixels from the Xvfb screen.
    const debuggerApi = win.webContents.debugger;
    if (!debuggerApi.isAttached()) debuggerApi.attach();
    await debuggerApi.sendCommand("Emulation.setDeviceMetricsOverride", {width,height,deviceScaleFactor:1,mobile:false});
    await wait(`innerWidth===${width} && innerHeight===${height}`);
    await frames();
  };
  let mode = "chat", track, held = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    if (body.stream) {
      if (mode === "refine") assertRefineTools(body.tools);
      if (mode === "hold-chat") { held++; return; }
      // The resume point advances only on a confirmed save, not a dirty mix edit.
      if (mode === "chat" && body.messages.at(-1).tool_call_id === "chat")
        return invokeTool(res, "save", "music_project", { action: "save" });
      if (body.messages.at(-1).role === "tool") return answer(res, "已调整", {prompt_tokens: 430, completion_tokens: 12, total_tokens: 442});
      return invokeTool(res, mode, "music_mix", { action: "update", track_id: track, pan: mode === "chat" ? 0.1 : 0.31 });
    }
    const [prompt, audio] = body.messages[0].content;
    const probe = prompt.text.startsWith("Listen to the five");
    if (!probe && mode === "hold-listen") { held++; return; }
    const content = probe ? probeAnswer(audio.input_audio.data, ffmpeg)
      : JSON.stringify({ findings: [{track_id:track, start_bar:0, end_bar:1, category:"stereo"}] });
    res.end(JSON.stringify({ choices:[{message:{content}}] }));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const provider = {name:"Offline fixture", baseUrl:"http://127.0.0.1:" + server.address().port + "/v1",
      protocol:"openai-completions", modelId:"gpt-6.3-astra", apiKey:"private-fixture-canary", audioInput:true};
    await call(`await d.providers.save(id,${JSON.stringify(provider)})`);
    const reload = once(win.webContents, "did-finish-load");
    win.webContents.reload();
    await reload;
    await wait("document.querySelector('.model-trigger')?.textContent.includes('gpt-6.3-astra')");
    await resize(1600,1000);
    await press(".pane-toggle[aria-expanded=false]");
    const sfz = path.join(profile,"glass.sfz"), wav = path.join(profile,"tap.wav"), flac = path.join(profile,"rim.flac");
    execFileSync(ffmpeg, ["-nostdin","-hide_banner","-threads","1","-filter_threads","1","-v","error","-f","lavfi","-i","sine=frequency=470:duration=0.7",wav]);
    execFileSync(ffmpeg, ["-nostdin","-hide_banner","-threads","1","-filter_threads","1","-v","error","-i",wav,flac]);
    writeFileSync(sfz,"<region> key=60 sample=tap.wav unsupported_test=5");
    const settings = async () => {
      if (await js("document.querySelector('#project-sidebar').hidden")) await press("[aria-controls=project-sidebar]");
      await click("设置", "#project-sidebar:not([hidden]) .sidebar-footer");
      await click("音源库", ".model-settings[open] .settings-sections");
      await wait("!!document.querySelector('.sound-resource-card')");
    };
    const close = () => press("[aria-label=关闭模型设置]");
    const add = async files => {
      dialog.showOpenDialog = async (_w, o) => {
        assert.ok(o.properties.includes("multiSelections"));
        assert.deepEqual(o.filters[0].extensions, ["sf2","sfz","wav","flac"]);
        return {canceled:false,filePaths:files};
      };
      await click("添加 SF2 / SFZ / WAV / FLAC…");
      await wait("document.querySelector('.sound-library-settings')?.textContent.includes('已添加 " + files.length + " 个音源')");
    };
    await settings();
    await add([sfz,wav,flac]);
    const sounds = await call("return (await d.sounds(id)).filter(s=>s.managed)");
    assert.deepEqual(sounds.map(s=>s.format).sort(),["sfz","wavkit","wavkit"]);
    await press(".opcode-report summary");
    await wait("document.querySelector('.opcode-report[open]')?.innerText.includes('unsupported_test')");
    await bounds(".sound-library-settings");
    await close();
    const preset = await call("return (await d.presets(id)).find(p=>p.source==='glass')");
    track = (await call(`return d.add(id,'玻璃琴','${preset.id}')`)).addedTrack;
    await wait("document.querySelector('.track-header .preset-pill')?.textContent.includes('glass')");
    await settings();
    await js(`[...document.querySelectorAll('.sound-resource-card:has(.opcode-report) button')].find(b=>b.textContent==='改名').click()`);
    await inputValue("[aria-label=音源显示名]","玻璃钟");
    await click("保存名称");
    await wait("document.querySelector('.sound-library-settings')?.textContent.includes('曾用名 · glass')");
    await wait("document.querySelector('.track-header .preset-pill')?.textContent.includes('玻璃钟')");
    await close();
    await press(".track-header .preset-pill");
    await wait("document.querySelector('.sound-browser .preset-list')?.textContent.includes('玻璃钟')");
    await press("[aria-label=关闭音色库]");
    const source = JSON.parse(readFileSync(path.join(profile,".sound-library","sound_registry.json"))).sounds.find(s=>s.sound_id===preset.soundId);
    renameSync(source.internal_path, source.internal_path+".offline");
    await settings();
    await wait("document.querySelector('.missing-sounds')?.textContent.includes('玻璃琴')");
    assert.match(await js("document.querySelector('.missing-sounds').innerText"),/播放、导出和听审已阻止/);
    assert.equal(await js("document.querySelector('.missing-sounds select').value"),"");
    await assert.rejects(call("return d.renderUrl(id,0,1)"), /missing_dependency/);
    await add([sfz]);
    await wait("!!document.querySelector('.missing-sounds optgroup[label^=SHA-256] option')");
    await resize(820,600);
    await bounds(".sound-library-settings");
    dialog.showOpenDialog = async () => ({canceled:false,filePaths:[sfz]});
    await click("重连原文件");
    await wait("!document.querySelector('.missing-sounds')");
    assert.equal((await summary()).tracks[0].sound_binding.sound_id,preset.soundId);
    await close();
    const repaired = JSON.parse(readFileSync(path.join(profile,".sound-library","sound_registry.json"))).sounds.find(s=>s.sound_id===preset.soundId);
    renameSync(repaired.internal_path, repaired.internal_path+".unavailable");
    await settings();
    await wait("!!document.querySelector('.missing-sounds optgroup[label^=SHA-256] option')");
    await js("document.querySelector('.missing-sounds select').selectedIndex=1");
    await click("确认替代");
    await wait("!document.querySelector('.missing-sounds')");
    const replacement = (await summary()).tracks[0].sound_binding;
    assert.notEqual(replacement.sound_id,preset.soundId);
    assert.equal(replacement.resource_digest,source.resource_digest);
    await close();
    await resize(1600,1000);
    await click("调音台");
    await wait("!!document.querySelector('.mixer-channel')");
    await inspectChannel(js, wait, "master");
    await press(".transport-play");
    await wait("document.querySelector('.master-meter')?.textContent.includes('静音')");
    assert.doesNotMatch(await js("document.querySelector('.master-meter').textContent"), /NaN|Infinity/);
    await press(".transport-play[aria-pressed=true]");
    await call(`const s=await d.summary(id);await d.note(id,'${track}',60,0,1,98,s.revision);return d.add(id,'钢琴','gm.piano')`);
    await wait("document.querySelectorAll('.mixer-channel[data-channel=track]').length===2");
    assert.equal(await js("document.querySelectorAll('.mixer-channel[data-channel=return]').length"), 2);
    assert.equal(await js("document.querySelectorAll('.mixer-channel[data-channel=master]').length"), 1);
    await inspectChannel(js, wait, "track");
    for (const [send, db] of [["混响发送",-12],["延迟发送",-16]]) {
      const selector = '.mixer-fader input[aria-label$="'+send+'"]';
      await inputValue(selector,db);
      await js(query(selector)+".dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}))");
      await wait(query(selector)+".closest('label').textContent.includes('"+db+".0 dB')");
      await quiet();
    }
    assert.deepEqual((await summary()).mix_buses.sends.map(s=>s.gain_db),[-12,-16]);
    const toggle = async (name, state) => {
      const selector = '.mixer-buttons button[aria-label="'+name+'"]';
      await press(selector);
      await wait(query(selector)+".ariaPressed==='"+state+"'");
      await quiet();
    };
    await toggle("玻璃琴 独奏",true);
    await toggle("钢琴 独奏",true);
    await toggle("钢琴 静音",true);
    assert.match(await js("document.querySelector('.mix-notice').innerText"),/独奏中 · 2 轨[\s\S]*静音 · 1 轨/);
    await click("清除全部独奏");
    await wait("!document.querySelector('.mix-notice strong')");
    await quiet();
    assert.ok((await summary()).tracks.every(t=>!t.mix.solo));
    await click("循环");
    await wait("document.querySelector('.loop-control[data-active=true]')?.innerText.includes('1–4 小节')");
    await inspectChannel(js, wait, "master");
    await press(".transport-play");
    await wait("/综合 -?[0-9.]+ LUFS/.test(document.querySelector('.master-meter')?.innerText)");
    assert.match(await js("document.querySelector('.master-meter').innerText"), /LRA[\s\S]*真峰值 -?[0-9.]+ dBTP/);
    await press(".transport-play[aria-pressed=true]");
    for (const [w,h] of [[1600,1000],[820,600]]) {
      await resize(w,h);
      await bounds(".bar");
      await bounds(".mixer-channel");
      await bounds(".mix-notice");
    }
    const sidebar = "#project-sidebar:not([hidden])";
    const sidebarToggle = ".sidebar-toggle[aria-controls=project-sidebar]";
    const returnToChat = ".pane-toggle[aria-label=返回对话]";
    for (const width of [680, 950, 820]) {
      await resize(width, 600);
      assert.deepEqual(await js(`[document.querySelectorAll('${sidebarToggle}').length,
        document.querySelectorAll('${returnToChat}').length]`), [1, 1]);
      await hitTargets(`${sidebarToggle}, ${returnToChat}`);
      await press(sidebarToggle);
      await wait("!!" + query(sidebar));
      await hitTargets(`${sidebarToggle}, ${returnToChat}`);
      await press(returnToChat);
      await wait("document.querySelector('main').dataset.workspaceView === 'chat' && " +
        "document.querySelector('#project-sidebar').hidden && document.activeElement === document.querySelector('.work textarea')");
      await press(".pane-toggle[aria-label=编曲台]");
      await wait("document.querySelector('main').dataset.workspaceView === 'studio'");
    }
    await bounds(".studio > header");
    await hitTargets(".studio > header button");
    if (!await js("!!" + query(sidebar))) await press("[aria-controls=project-sidebar]");
    await wait("!!" + query(sidebar));
    await bounds(sidebar);
    assert.ok(await js(`${query(sidebar)}.scrollHeight <= ${query(sidebar)}.clientHeight + 1`));
    await hitTargets(".corner-control, #project-sidebar .sidebar-actions button, #project-sidebar .projects-label button");
    await press("nav button[aria-label=新建分组]");
    await wait("!!document.querySelector('.new-project-dialog[open] input')");
    await press(".new-project-dialog footer button[type=button]");
    let picked = false;
    dialog.showOpenDialog = async () => { picked=true; return {canceled:true,filePaths:[]}; };
    try {
      await press("#project-sidebar .open-project");
      await wait("!document.querySelector('#project-sidebar .open-project').disabled");
      assert.ok(picked);
    } finally { dialog.showOpenDialog=open; }
    await resize(1600,1000);
    await press(".pane-toggle[aria-expanded=true]");
    await wait("!document.querySelector('#studio-pane')");
    const songTitle = "玻璃琴 · 夜航";
    const rename = ".work > header [aria-label=编辑曲名]";
    await wait(query(rename) + "?.getClientRects().length");
    await hitTargets(rename);
    await press(rename);
    await inputValue(".work > header input[aria-label=曲名]", songTitle);
    await press(".song-title form button");
    await wait(`document.querySelector('.work > header .edit-song span')?.textContent === ${JSON.stringify(songTitle)}`);
    const chat = async text => {
      await js(`(()=>{const e=document.querySelector('.work textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(text)});
        e.dispatchEvent(new Event('input',{bubbles:true}));})()`);
      await press("[aria-label=发送]");
    };
    await chat("调整玻璃琴的声像 private-chat-canary /home/private/music");
    const result = ".project-result-bar";
    await wait(`document.querySelector('${result} strong')?.textContent === ${JSON.stringify(songTitle)}`);
    await bounds(result);
    const writtenRevision = (await summary()).revision;
    assert.equal(await js(query(result + " .version-chip") + ".textContent.trim()"), `修订 ${writtenRevision}`);
    await press(".run-trigger");
    await wait("document.querySelector('.run-panel[open] .resume-point')?.textContent.includes('已确认工程保存')");
    await press(".run-panel[open] .run-timeline:not([open]) summary");
    await wait("document.querySelectorAll('.run-timeline[open] .turn-budget progress').length===2 && !!document.querySelector('.run-timeline[open] li')");
    assert.match(await js("document.querySelector('.turn-budget label b').textContent"), /^累计 [\d,]+$/);
    assert.deepEqual(await js("[...document.querySelectorAll('.turn-budget progress')].map(e=>e.max)"), [256,600000]);
    assert.ok(await js("[...document.querySelectorAll('.turn-budget progress')].every(e=>e.value>0)"));
    const checkpoint = ".run-timeline[open] > p:first-of-type";
    await wait(`${query(checkpoint)}?.textContent.includes('工程 r${writtenRevision}')`);
    assert.match(await js(query(checkpoint) + ".textContent"), new RegExp(`工程 r${writtenRevision}(?: / 引擎 e\\d+)?$`));
    assert.ok(await js(`[...document.querySelectorAll('.run-timeline[open] li')].some(row =>
      row.querySelector('strong').textContent === '工程操作' && row.querySelector('[data-status=succeeded]') &&
      /^\\d+(?:\\.\\d+)? (?:ms|s)$/.test(row.children[3].textContent) &&
      /r\\d+.*e\\d+/.test(row.lastElementChild.textContent))`));
    await press(".run-timeline summary");
    await wait("!document.querySelector('.run-timeline').open");
    await press(".run-timeline summary");
    const point = await js(query(checkpoint) + ".textContent");
    const ledger = path.join(profile,".run-ledger");
    const part = readdirSync(ledger).find(f=>f.endsWith(".ndjson"));
    appendFileSync(path.join(ledger,part), '{"record":');
    await press(".run-key button");
    await wait(`document.querySelector('.run-panel > [role=status]')?.textContent === '部分运行记录暂不可用。' &&
      [...document.querySelectorAll('.run-timeline[open] > p')].some(p => p.textContent.includes('partial_tail'))`);
    assert.equal(await js(query(checkpoint) + ".textContent"), point);
    await bounds(".run-panel");
    await resize(820,600);
    await bounds(".run-panel");
    await resize(1600,1000);
    const output = path.join(profile,"diagnostics.json");
    dialog.showSaveDialog = async (_w, options) => {
      assert.ok(options.defaultPath.endsWith(".json"));
      return { canceled:false,filePath:output };
    };
    await press(".run-panel .diagnostic-action button");
    await wait("document.querySelector('.diagnostic-action small')?.innerText.includes('已导出诊断报告')");
    const json = readFileSync(output,"utf8");
    const bundle = JSON.parse(json);
    assert.equal(bundle.schemaVersion,1);
    assert.equal(bundle.ledger.gap,"partial_tail");
    const allowed = ["schemaVersion","desktopVersion","engineVersion","protocol","stage","durationMs","errorCode",
      "project_revision","engine_revision","receipts","ledger"];
    assert.ok(Object.keys(bundle).every(k=>allowed.includes(k)));
    assert.ok(bundle.receipts.every(r=>Object.keys(r).every(k=>["status","writeState","confirmedRevision","durationMs","errorCode"].includes(k))));
    assert.ok(bundle.receipts.length && Number.isInteger(bundle.engine_revision));
    assert.deepEqual(bundle,JSON.parse(JSON.stringify(await call("return d.diagnostics(id)"))));
    assert.doesNotMatch(json,/private-|canary|\/home|localhost|127\.0\.0\.1|玻璃琴|apiKey|operation_id|tool_calls/);
    assert.ok(!json.includes(profile));
    await press("[aria-label=关闭运行记录]");
    await click("查看编曲台", result);
    await wait("!!document.querySelector('.arranger')");
    await press(".transport-play[aria-pressed=false]");
    await wait("!!document.querySelector('.transport-play[aria-pressed=true]') && document.querySelector('.playback-strip audio')?.currentTime > 0");
    await press(".transport-play[aria-pressed=true]");
    const listen = ".project-result-bar .listen-controls span button";
    assert.equal(await js(query(listen)+".disabled"),true);
    const verified = await call("return d.verifyAudioEndpoint(id,{providerId:(await d.providers.list(id)).activeProviderId,modelId:'gpt-6.3-astra',effort:'auto'})");
    assert.equal(verified.ok,true,verified.code);
    mode = "refine";
    const before = await summary();
    await press(listen);
    await press(".listen-dialog[open] button.primary");
    const undo = "[...document.querySelectorAll('.project-result-bar button')].find(b=>b.textContent==='撤销本次优化')";
    await wait("!!"+undo);
    assert.equal((await summary()).tracks[0].mix.pan,0.31);
    await js(undo+".click()");
    await wait("document.querySelector('.project-result-bar').innerText.includes('无法撤销')");
    assert.deepEqual((await summary()).tracks,before.tracks);
    await wait(`${query(listen)}.disabled && ${query(listen)}.parentElement.title.includes('工程已更新')`);
    await press(result + " .version-chip");
    const history = "dialog.version-history[open]";
    await wait(`document.querySelector('${history}:modal .version-row[aria-pressed=true]')?.textContent.includes('修订 ${writtenRevision}')`);
    const current = await summary();
    const historyAudio = `${history} audio[aria-label^=历史版本试听]`;
    await click(`选定历史版本 · 修订 ${writtenRevision}`, history);
    await wait(`${query(historyAudio)}?.readyState >= 2 && !${query(historyAudio)}.paused && ${query(historyAudio)}.currentTime > 0`);
    const historicalUrl = await js(query(historyAudio) + ".src");
    await click("当前版本", history);
    const currentAudio = `${history} audio[aria-label=当前版本试听]`;
    await wait(`${query(currentAudio)}?.readyState >= 2 && !${query(currentAudio)}.paused && ${query(currentAudio)}.currentTime > 0`);
    assert.notEqual(await js(query(currentAudio) + ".src"), historicalUrl);
    assert.deepEqual(await summary(), current);
    await click("恢复这个版本", history);
    await wait(`document.querySelector('${history} .version-confirm')?.textContent.includes('先保存为保护版本')`);
    await click("取消", history);
    await wait(`!document.querySelector('${history} .version-confirm')`);
    assert.deepEqual(await summary(), current);
    await press(history + " [aria-label=关闭版本历史]");
    await wait("!document.querySelector('.version-history')");
    assert.equal(await js("document.querySelectorAll('button button').length"),0);

    // Keep a live lease in the first task and a separate turn in the second.
    const newTask = async () => {
      const old = await js(active);
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'n',ctrlKey:true,cancelable:true}))");
      await wait(active+"!=='"+old+"'");
      return js(active);
    };
    mode = "hold-listen";
    await press(".bar .bar-more-trigger");
    await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
    await press(".bar .listen-controls span button");
    await press(".listen-dialog[open] button.primary");
    await wait("document.querySelector('.bar .refine-stop')?.textContent.includes('听审中')");
    for (let n = 0; n < 150 && !held; n++) await new Promise(r=>setTimeout(r,20));
    assert.equal(held,1);
    const other = await newTask();
    await wait("document.querySelector('.model-trigger')?.textContent.includes('gpt-6.3-astra')");
    mode = "hold-chat";
    await chat("等待新指令");
    await wait("!!document.querySelector('.working-card')");
    for (let n = 0; n < 150 && held < 2; n++) await new Promise(r=>setTimeout(r,20));
    assert.equal(held,2);
    const third = await newTask();
    await wait("document.querySelectorAll('.thread-row .refine-stop').length===2");
    await press(".thread-row .chat-stop");
    await wait("!document.querySelector('.thread-row .chat-stop')");
    assert.ok((await call("return d.refineStates(id)"))[id].running);
    assert.equal((await js("window.desktop.syncState('"+other+"')")).activeTurnId,undefined);
    await press(".thread-row .refine-stop");
    await wait("!document.querySelector('.thread-row .refine-stop')");
    assert.equal((await call("return d.refineStates(id)"))[id].phase,"cancel");
    assert.equal(await js(active),third);
    assert.equal((await summary()).revision,before.revision+2);
  } finally {
    dialog.showOpenDialog = open;
    dialog.showSaveDialog = save;
    server.closeAllConnections();
    server.close();
  }
};
