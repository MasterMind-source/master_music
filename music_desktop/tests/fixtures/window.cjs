const { app, BrowserWindow, clipboard } = require("electron");
const assert = require("node:assert/strict");
const { execFile, execFileSync } = require("node:child_process");
const { once: onceEvent } = require("node:events");
const { promisify } = require("node:util");
const { mkdirSync, readFileSync, readdirSync, writeFileSync, renameSync, rmdirSync } = require("node:fs");
const path = require("node:path");
const { wireText } = require("./model-response.cjs");
const { referenceChords } = require("./reference-audio.cjs");
const { midiImportFixture } = require("./midi-import.cjs");
app.disableHardwareAcceleration();
const manual = process.env.DESKTOP_TEST_SCENARIO === "manual"
  ? require("./manual-screenshots.cjs")
  : undefined;
const offlineExample = process.env.DESKTOP_TEST_SCENARIO === "offline-example"
  ? require("./offline-example.cjs")
  : undefined;
manual?.configure(app);

async function inspectChannel(js, wait, kind) {
  const channel = "document.querySelector('.mixer-channel[data-channel=" + kind + "]')";
  await wait(channel + "?.querySelector('.channel-title button')");
  await js(channel + ".querySelector('.channel-title button[aria-expanded=false]')?.click()");
  await wait("!!" + channel + ".querySelector('.channel-detail')");
}

async function checkNativeAudioIPC(js, task, { wait, click, closeReference, openReference, referenceFile, refRevision }) {
  const { createServer } = require("node:http");
  const profile = app.getPath("userData");
  const pick = { modelId: "gpt-6.3-astra", effort: "auto" };
  const captured = [];
  let refineTrack, mixMode;
  const expectedNote = "音色与乐器：柔和。\n空间与混响：偏干。\n乐句与情绪：平稳。\n编曲对比与听审：无明显爆音。";
  const { encodeNativeAudio, nativeAudioFFmpeg } = require("../../dist/native-audio");
  const ffmpeg = nativeAudioFFmpeg(path.resolve(__dirname, "../../build/runtime"));
  const {probeAnswer, assertRefineTools}=require("./listening.cjs");
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (body.messages) {
        if (body.stream) {
          const {invokeTool,answer}=require("./model-response.cjs");
          if (mixMode) {
            assert.deepEqual(body.tools.map(t => t.function.name).sort(), ["music_batch", "music_inspect", "music_mix", "music_skill"]);
            if (mixMode === "noop" || body.messages.at(-1).role === "tool") return answer(res, "完成");
            assert.ok(JSON.stringify(body.messages).includes("空间自然"));
            if (mixMode === "quiet") return invokeTool(res, "quiet-pan", "music_mix", {
              action: "update", track_id: refineTrack, pan: -0.23,
            });
            if (mixMode === "peak") return invokeTool(res, "over", "music_mix", {
              action: "mix_composite",
              master: { gain_db: 6, effects: [{ effect_id: "eq", parameters: { master_gain: 20 } }] },
              tracks: [{ track_id: refineTrack, mix: { gain_db: 6 },
                effects: [{ effect_id: "compressor", parameters: { makeup: 30 } }] }],
            });
            return invokeTool(res, "mix-fixture", "music_mix", {
              action: "mix_composite", master: { gain_db: -15 },
              tracks: [{ track_id: refineTrack, mix: { pan: 0.23 }, effects: [{ effect_id: "compressor", parameters: { threshold: -30 } }] }],
            });
          }
          assertRefineTools(body.tools);
          if(body.messages.at(-1).role==="tool") return answer(res,"完成");
          return invokeTool(res,"call-pan","music_mix",{action:"update",track_id:refineTrack,pan:0.31});
        }
        const [instruction,input]=body.messages[0].content;
        const content=instruction.text.startsWith("Listen to the five")
          ? probeAnswer(input.input_audio.data,ffmpeg)
          : JSON.stringify({findings:[{track_id:refineTrack,start_bar:0,end_bar:1,category:"stereo"}]});
        return res.end(JSON.stringify({choices:[{message:{content}}]}));
      }
      const [prompt, audio] = body.input[0].content;
      assert.equal(body.tools, undefined);
      const data = audio.input_audio.data;
      assert.equal(body.model, pick.modelId);
      captured.push(data);
      // Only the render button's first attempt is rejected. The retry must stay on this model.
      assert.equal(audio.input_audio.format, captured.length === 4 ? "wav" : "mp3");
      if (captured.length === 3) return res.writeHead(415).end();
      const text = prompt.text.startsWith("Listen to the five") ? probeAnswer(data,ffmpeg) : expectedNote;
      res.end(JSON.stringify({ output: [{ type: "message", content: [{ type: "output_text", text }] }],
        usage: { input_tokens: 99999 } }));
    } catch {
      res.writeHead(500).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await onceEvent(server, "listening");
  const call = code => js(`(async()=>{const d=window.desktop,id=${JSON.stringify(task)},pick=${JSON.stringify(pick)};${code}})()`);
  const persisted = () => {
    const dir = path.join(profile, "tasks", task);
    return Object.fromEntries(readdirSync(dir, { recursive: true }).filter(name =>
      /chat|context|calibrat/i.test(path.basename(name)) && name.endsWith(".json"))
      .map(name => [name, readFileSync(path.join(dir, name), "utf8")]));
  };
  try {
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    await closeReference();
    await js("document.querySelector('.model-trigger').click()");
    await wait("!!document.querySelector('dialog.provider-page[open]')");
    await js("document.querySelector('.provider-advanced summary').click()");
    await click("编辑连接 JSON");
    const draft = { name: "Audio fixture", protocol: "openai-responses", baseUrl, modelId: "text-default",
      modelOptions: [{ id: pick.modelId, audioInput: true }] };
    await js(`(()=>{const field=document.querySelector('.config-json textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,${JSON.stringify(JSON.stringify(draft))});
      field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
    await click("应用配置");
    await click("添加", "dialog.provider-page[open] .provider-footer");
    await wait("document.querySelector('.model-trigger').textContent.includes('text-default')");
    await js("document.querySelector('[aria-label=关闭模型设置]').click()");
    await js("document.querySelector('.model-trigger').click()");
    await wait("!!document.querySelector('.choose-model')");
    await js("document.querySelector('.choose-model').click()");
    await wait("!!document.querySelector('.model-choice[data-model-id=\"gpt-6.3-astra\"]')");
    await js("document.querySelector('.model-choice[data-model-id=\"gpt-6.3-astra\"]').click()");
    await wait("document.querySelector('.model-trigger').textContent.includes('gpt-6.3-astra')");
    pick.providerId = await call("return (await d.providers.list(id)).activeProviderId");
    await click("设置", "#project-sidebar:not([hidden]) .sidebar-footer");
    await click("模型连接");
    await click("检测音频连接");
    await wait("document.querySelector('.audio-capability-card')?.textContent.includes('音频检测通过，可以使用听感笔记和听审')");
    await js("document.querySelector('[aria-label=关闭模型设置]').click()");
    await openReference();
    const card = "document.querySelector('[aria-label=听感笔记]')";
    await wait(card + "?.querySelector('summary small').textContent === '已就绪'");
    await js(card + ".querySelector('summary').click()");
    const consent = card + ".querySelector('input[type=checkbox]')";
    const listen = async () => {
      await wait(consent + "?.checked === false");
      await js(consent + ".click()");
      await click("生成听感笔记", "[aria-label=听感笔记]");
      await wait(card + ".querySelector('pre')?.textContent === " + JSON.stringify(expectedNote));
      assert.equal(await js(consent + ".checked"), false);
    };
    await listen();
    assert.equal(captured.length, 2);
    const reference = await encodeNativeAudio(ffmpeg, referenceFile, "audio/wav", { start: 0.5, end: 9.75 }, AbortSignal.timeout(5000));
    assert.ok(reference.equals(Buffer.from(captured[1], "base64")), "reference uses absolute source times");
    await js(`(()=>{const select=${card}.querySelector('select');select.value='render';
      select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
    await wait("!" + card + ".querySelector('pre')");
    await listen();
    assert.equal(captured.length, 4);
    const retry = Buffer.from(captured[3], "base64");
    assert.equal(retry.toString("ascii", 0, 4), "RIFF");
    assert.equal(retry.readUInt32LE(24), 8000);
    assert.ok(retry.length + Buffer.from(captured[2], "base64").length <= 2097152);
    // The only note begins on beat zero. Reusing the reference offset cuts it out.
    const onset = execFileSync(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error",
      "-f", "mp3", "-i", "pipe:0", "-t", "0.25", "-f", "s16le", "-ac", "1", "pipe:1"],
      { input: Buffer.from(captured[2], "base64") });
    assert.ok(new Int16Array(onset.buffer, onset.byteOffset, onset.length / 2).some(sample => Math.abs(sample) > 100));
    assert.ok(await call("return (await d.audioCapabilityStatus(id,pick)).verified"));
    const history = await call("return localStorage.getItem('music-workspace')");
    const stored = persisted();
    const context = await call("return (await d.syncState(id)).contextUsage");

    const replies = await call(`
      const ref=await d.currentReference(id), summary=await d.summary(id);
      const {endpointKey:targetEndpoint}=await d.audioCapabilityStatus(id,pick);
      const sources=[
        {kind:"reference",referenceId:ref.reference_id,readingKey:ref.reading_key},
        {kind:"stem",trackId:summary.tracks[0].track_id,revision:summary.revision,startBar:0,endBar:1},
        {kind:"render",revision:summary.revision,startBar:0,endBar:1}
      ];
      const results=[];
      for(const source of sources){
        const start=source.kind==="reference" ? ref.range.start : 0;
        results.push(await d.analyzeListeningNote(id,{turnId:crypto.randomUUID(),source,
          clipRange:{start,end:start+1},targetEndpoint,consent:true},pick));
      }
      return results;`);
    for (const reply of replies) {
      assert.equal(reply.note, expectedNote, JSON.stringify(reply));
      assert.equal(reply.usage.inputTokens, 99999);
    }
    assert.equal(captured.length, 7);
    const stale = await call(`
      const before=await d.audioCapabilityStatus(id,pick);
      await d.providers.save(id,{id:pick.providerId,apiKey:"fixture-rotated"});
      const after=await d.audioCapabilityStatus(id,pick);
      return [before.verified,after.verified,before.endpointKey===after.endpointKey];`);
    assert.deepEqual(stale, [true, false, false]);
    assert.equal(await call("return localStorage.getItem('music-workspace')"), history);
    assert.deepEqual(persisted(), stored);
    assert.deepEqual(await call("return (await d.syncState(id)).contextUsage"), context);

    const trigger="document.querySelector('.bar .listen-controls button')";
    await wait(trigger+"?.disabled === true");
    const before=await call("return d.summary(id)");
    assert.equal(before.revision, refRevision, "reference listening must not edit the project");
    refineTrack=before.tracks[0].track_id;
    const verified=await call(`
      await d.providers.save(id,{id:pick.providerId,protocol:"openai-completions",modelId:pick.modelId,audioInput:true});
      return d.verifyAudioEndpoint(id,pick);`);
    assert.equal(verified.ok,true);
    await wait(trigger+"?.disabled === false");
    await js("document.querySelector('.bar .bar-more-trigger')?.click()");
    await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
    await js(trigger+".click()");
    await wait("!!document.querySelector('.listen-dialog[open] textarea')");
    await click("同意发送并优化");
    await wait("document.querySelector('#arranger-more-menu .listen-controls')?.textContent.includes('撤销本次优化')");
    await js("document.querySelector('.bar .bar-more-trigger')?.click()");
    await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
    await click("撤销本次优化");
    await wait("[...document.querySelectorAll('.bar .listen-controls button:disabled')].some(b => b.textContent === '工程已更新，无法撤销')");
    const restored=await call("return d.summary(id)");
    assert.deepEqual(restored.tracks,before.tracks);
    assert.equal(restored.revision,before.revision+2);
    const apply = "document.querySelector('[data-testid=mix-apply]')";
    const launch = async (mode, source) => {
      mixMode = mode;
      await wait(`document.querySelector('${source} .mix-optimize')?.disabled === false`);
      await js(`document.querySelector('${source} .mix-optimize').click()`);
      await wait("document.querySelector('.mix-dialog[open] textarea')");
      await js("document.querySelector('.mix-dialog textarea').value = '空间自然'");
      await click("开始混音");
      await wait("!document.querySelector('.mix-dialog[open]')");
    };
    await launch("peak", ".bar");
    await wait(apply + "?.disabled === false");
    assert.deepEqual(await call("return d.summary(id)"), restored);
    await click("应用此混音");
    await wait("document.querySelector('.mixer-panel [role=alert]')?.textContent.replaceAll('−', '-').includes('-0.3 dBTP')");
    assert.equal(await call("return (await d.syncState(id)).diskReopenRequired"), false);
    assert.deepEqual(await call("return d.summary(id)"), restored);
    await launch("success", ".mixer-panel");
    await wait(apply + "?.disabled === false", 600);
    assert.deepEqual(await call("return d.summary(id)"), restored);
    assert.ok(await js("document.querySelector('[data-testid=mix-b]').textContent.includes('候选 B')"));
    await click("应用此混音");
    await wait("document.querySelector('.mix-result')?.textContent.includes('已应用')");
    const mixed = await call("return d.summary(id)");
    const group = mixed.edit_history.undo_group_id;
    assert.ok(group);
    assert.equal(mixed.tracks[0].mix.pan, 0.23);
    assert.equal(await js("document.querySelectorAll('.mix-result .mix-readings > div').length"), 2);
    for (const label of ["LUFS", "LRA", "dBTP"]) {
      assert.ok(await js(`[...document.querySelectorAll('.mix-readings > div')].every(r => r.textContent.includes('${label}'))`));
    }
    const audio = "document.querySelector('.playback-strip audio')";
    const a = "document.querySelector('.mix-preview [data-side=before]')";
    const b = "document.querySelector('.mix-preview [data-side=after]')";
    const align = "document.querySelector('.mix-preview input')";
    const mono = "document.querySelector('[data-testid=mix-mono]')";
    assert.ok(await js(align + ".checked && !" + align + ".disabled"));
    assert.equal(mixed.tracks[0].effects[0].effect_id, "compressor");
    await inspectChannel(js, wait, "track");
    await wait("document.querySelector('.mixer-channel[data-changed] .fx-slot[data-changed][data-effect=compressor]') !== null");
    for (const fact of [refineTrack, "模型说明", "完成", "音色与动态", "压缩器", "右23%", "compressor", "GR"])
      assert.ok(await js("document.querySelector('.mix-facts')?.textContent.includes(" + JSON.stringify(fact) + ")"), fact);
    // Mix matching and downmixing run on the Web Audio node, not the media element.
    await js(`(() => {
      const create = AudioContext.prototype.createGain;
      AudioContext.prototype.createGain = function (...args) {
        return window.mixGain = create.apply(this, args);
      };
      window.restoreGain = () => { AudioContext.prototype.createGain = create; delete window.mixGain; };
    })()`);
    await js(a + ".click()");
    await wait(audio + "?.readyState >= 2 && !" + audio + ".paused && " + a + ".ariaPressed === 'true'");
    const source = await js(audio + ".src");
    const attenuated = await js("window.mixGain.gain.value");
    await js(align + ".click()");
    const volume = await js("window.mixGain.gain.value");
    assert.ok(attenuated > 0 && attenuated < volume);
    await js(align + ".click()");
    await js(audio + ".currentTime = 0.4");
    await js(b + ".click()");
    await wait(`${b}.ariaPressed === 'true' && ${audio}?.readyState >= 2 && !${audio}.paused && ${audio}.currentTime >= 0.4`);
    assert.notEqual(await js(audio + ".src"), source);
    const sourceB = await js(audio + ".src");
    assert.equal(await js("window.mixGain.gain.value"), volume);
    assert.ok(await js(audio + ".currentTime < 1.2"));
    await js(`${audio}.pause(); ${audio}.currentTime = 0.3`);
    await js(a + ".click()");
    const paused = `${audio}?.readyState >= 2 && ${audio}.paused && Math.abs(${audio}.currentTime - 0.3) < 0.02`;
    await wait(`${a}.ariaPressed === 'true' && ${paused}`);
    assert.equal(await js("window.mixGain.gain.value"), attenuated);
    await js(mono + ".click()");
    await wait(`${mono}?.ariaPressed === 'true' && ${paused}`);
    assert.equal(await js("window.mixGain.channelCount"), 1);
    assert.equal(await js(audio + ".src"), source);
    await js(mono + ".click()");
    await wait(`${mono}?.ariaPressed === 'false' && ${paused}`);
    assert.equal(await js("window.mixGain.channelCount"), 2);
    await js("window.restoreGain(); delete window.restoreGain");
    assert.equal(await js(audio + ".src"), source);
    assert.deepEqual(await call("return d.summary(id)"), mixed);
    // Mono reuses A. Fill the third slot and evict A, then B. The UI requires a valid pair.
    await call("await d.renderUrl(id, 0, 1); await d.renderUrl(id, 0, 1)");
    const status = url => call("return d.previewStatus(id, " + JSON.stringify(url) + ")");
    assert.equal(await status(source), "preview_expired");
    assert.equal(await status(sourceB), "ready");
    await js(a + ".click()");
    await wait(a + ".disabled && " + b + ".disabled && !!document.querySelector('[data-testid=mix-resign]')");
    await call("await d.renderUrl(id, 0, 1)");
    assert.equal(await status(sourceB), "preview_expired");
    await click("重新获取试听");
    await wait("!" + a + ".disabled && !" + b + ".disabled");
    assert.deepEqual(await call("return d.summary(id)"), mixed);
    await click("撤销");
    await wait(`(async()=> (await window.desktop.summary('${task}')).edit_history.redo_group_id === '${group}')()`);
    const back = await call("return d.summary(id)");
    assert.equal(back.edit_history.redo_group_id, group);
    assert.deepEqual(back.tracks, before.tracks);
    await click("重做");
    await wait(`(async()=> (await window.desktop.summary('${task}')).edit_history.undo_group_id === '${group}')()`);
    const again = await call("return d.summary(id)");
    assert.equal(again.edit_history.undo_group_id, group);
    assert.deepEqual(again.tracks, mixed.tracks);
    assert.equal(again.revision, mixed.revision + 2);
    // A different edit leaves B stale even after undo exposes the same group.
    await call(`return d.gain(id, ${JSON.stringify(refineTrack)}, -8, ${again.revision})`);
    await wait("!document.querySelector('.mix-history') && document.querySelector('.mixer-channel input[aria-label$=增益]')?.value === '-8'");
    await wait("!!document.querySelector('[data-testid=mix-refresh-b]')");
    await click("撤销");
    await wait(`(async()=> (await window.desktop.summary('${task}')).edit_history.undo_group_id === '${group}')()`);
    assert.equal(await js("document.querySelectorAll('.mix-history').length"), 0);
    await call("return d.gain(id, (await d.summary(id)).tracks[0].track_id, -100, (await d.summary(id)).revision)");
    await wait("document.querySelector('.mixer-channel input[aria-label$=增益]')?.value === '-100'");
    const quiet = await call("return d.summary(id)");
    await launch("quiet", ".mixer-panel");
    await wait(apply + "?.disabled === false");
    assert.ok(await js(align + ".disabled && !" + align + ".checked && document.querySelector('.mix-preview').textContent.includes('缺少有效 LUFS')"));
    await click("放弃");
    await wait("!document.querySelector('.mix-result')");
    assert.deepEqual(await call("return d.summary(id)"), quiet);
    await launch("noop", ".mixer-panel");
    await wait("document.querySelector('.mixer-panel .mix-result')?.textContent.includes('本次未修改混音')");
    assert.equal(await js("document.querySelectorAll('.mix-history, .mix-preview').length"), 0);
    assert.deepEqual(await call("return d.summary(id)"), quiet);
    await click("撤销");
    await wait(`(async()=> (await window.desktop.summary('${task}')).edit_history.undo_group_id === '${group}')()`);
    await click("撤销");
    await wait(`(async()=> (await window.desktop.summary('${task}')).edit_history.redo_group_id === '${group}')()`);
    await openReference();
    const final = await call("return d.summary(id)");
    assert.deepEqual(final.tracks, before.tracks);
    return final.revision;
  } finally {
    server.closeAllConnections();
    server.close();
    if (pick.providerId) await call("await d.providers.delete(id,pick.providerId)");
  }
}

function toneWave(frames) {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(96000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++)
    wav.writeInt16LE(Math.round(6000 * Math.sin(frame / 32)), 44 + frame * 2);
  return wav;
}

function registerPreviewFixtures(workspace, runtime) {
  const wav = toneWave(9600);
  writeFileSync(path.join(workspace, "audition-fixture.wav"), wav);
  writeFileSync(path.join(workspace, "audition-fixture.sfz"), "<region> sample=audition-fixture.wav key=26\n");
  writeFileSync(path.join(workspace, "audition-fixture.json"), JSON.stringify({
    name: "Fixture Kit", version: 1, zones: [{ note: 85, sample: "audition-fixture.wav" }],
  }));
  const sf2 = path.join(runtime, "FluidR3_GM.sf2");
  const sources = [
    { sound_id: "fixture.sf2", format: "sf2", name: "Fixture SF2", path: sf2 },
    { sound_id: "fixture.sfz", format: "sfz", name: "Fixture SFZ", path: "audition-fixture.sfz" },
    { sound_id: "fixture.wavkit", format: "wavkit", name: "Fixture Kit", path: "audition-fixture.json" },
  ];
  const result = execFileSync(path.join(runtime, process.platform === "win32" ? "music-engine.exe" : "music-engine"), {
    encoding: "utf8",
    cwd: workspace,
    env: { ...process.env, HME_AUDIO_BACKEND: "dummy", HME_FLUIDR3_GM_SF2: sf2,
      HME_ALLOWED_SOUND_DIRS: [workspace, runtime].join(path.delimiter),
      HME_SOUND_REGISTRY: path.join(workspace, "sound_registry.json") },
    input: sources.map(source => JSON.stringify({ op: "sound_register", ...source })).join("\n") + "\n",
  });
  assert.deepEqual(result.trim().split("\n").map(line => JSON.parse(line).status),
    sources.map(() => "succeeded"), result);
}

async function checkSong({ js, wait, inputValue, task }) {
  const call = code => js(`(async()=>{const d=desktop,id='${task}';${code}})()`);
  const before = await call("return d.summary(id)");
  const priorTitle = !before.name?.trim() || before.name.trim() === "我的创作" || before.name.trim().toLowerCase() === "untitled"
    ? "未命名曲目" : before.name.trim();
  const title = "document.querySelector('.edit-song span')?.textContent";
  const press = async selector => {
    const element = `document.querySelector(${JSON.stringify(selector)})`;
    await wait(`${element} && !${element}.disabled`);
    await js(element + ".click()");
  };
  const local = await call(`return d.lockScope(id,{target:'${before.tracks[0].track_id}',start_bar:0,end_bar:1})`);
  assert.equal(await js("document.querySelectorAll('.edit-song').length"), 1);
  await wait(title + "===" + JSON.stringify(priorTitle));
  await press(".edit-song");
  await inputValue(".song-title input", "雨后 · 7/8");
  await press(".song-title form button");
  await wait(title + "==='雨后 · 7/8'");
  await wait("document.querySelector('.bar .history-controls')?.title === '工程 r" + (await call("return (await d.summary(id)).revision")) + "'");
  await press(".history-controls [aria-label=撤销]");
  await wait(title + "===" + JSON.stringify(priorTitle));
  await press(".history-controls [aria-label=重做]");
  await wait(title + "==='雨后 · 7/8'");
  await call(`await d.unlockScope(id,'${local.scope_id}')`);
  const global = await call("return d.lockScope(id,{target:'all',start_bar:0,end_bar:1})");
  await wait("document.querySelector('.edit-song').disabled");
  await assert.rejects(call("await d.renameProject(id,'拒绝', (await d.summary(id)).revision)"), /locked_scope/);
  await call(`await d.unlockScope(id,'${global.scope_id}')`);
  await wait("!document.querySelector('.edit-song').disabled");
  assert.equal((await call("return d.summary(id)")).name, "雨后 · 7/8");

  await press(".song-controls .song-info-trigger");
  await wait("!!document.querySelector('.song-info [name=artist]')");
  assert.ok(await js(`[...document.querySelectorAll('.song-info footer button')].every(b => {
    const rect = b.getBoundingClientRect();
    return b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight &&
      b.contains(document.elementFromPoint(rect.x+rect.width/2, rect.y+rect.height/2));
  })`));
  await inputValue(".song-info [name=artist]", "小乐队");
  await press(".song-info .primary");
  await wait("!document.querySelector('.song-info')");
  const file = path.join(app.getPath("userData"), "tasks", task, "song-meta.json");
  assert.deepEqual(JSON.parse(readFileSync(file)), {artist:"小乐队"});
  await assert.rejects(call("await d.setSongMeta(id,{title:'bad'})"), /无效歌曲信息/);
  await assert.rejects(call("await d.setSongMeta(id,{comment:'曲'.repeat(12000)})"), /32 KiB/);
  await assert.rejects(call("await d.getSongMeta('../outside')"), /无效任务/);
  await call("await Promise.all(['甲','乙'].map(artist=>d.setSongMeta(id,{artist})))");
  assert.deepEqual(await call("return d.getSongMeta(id)"), {artist:"乙"});
}

function contrast(a, b) {
  const luminance = rgb => rgb.slice(0,3).map(n => n / 255)
    .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4)
    .reduce((y, n, i) => y + n * [0.2126,0.7152,0.0722][i], 0);
  const x = luminance(a), y = luminance(b);
  return (Math.max(x,y) + 0.05) / (Math.min(x,y) + 0.05);
}

async function selectTheme(js, wait, theme) {
  const picker = "dialog.model-settings[open] #theme-popover";
  await wait("!!document.querySelector('dialog.model-settings[open] .theme-trigger')");
  await js("document.querySelector('dialog.model-settings[open] .theme-trigger').click()");
  await wait(`!!document.querySelector('${picker}:popover-open')`);
  await js(`document.querySelector('${picker}:popover-open [data-palette=${theme}]').click()`);
  await wait(`document.querySelector('${picker} [data-palette=${theme}]')?.ariaPressed==='true' &&
    !document.querySelector('${picker}:popover-open')`);
}

async function checkThemeColors(js, wait, click) {
  const tabs = ".model-settings[open] .settings-sections";
  for (const theme of ["dark","eyecare","neon","light"]) {
    await click("外观与快捷键", tabs);
    await selectTheme(js, wait, theme);
    await click("音源库", tabs);
    await wait("!!document.querySelector('.sound-library-toolbar .settings-primary')");
    const result = await js(`(async()=>{
      const button = document.querySelector('.sound-library-toolbar .settings-primary');
      await Promise.all(button.getAnimations().map(animation=>animation.finished));
      const style = getComputedStyle(button);
      const token = key => getComputedStyle(document.documentElement).getPropertyValue('--'+key).trim().slice(1).match(/../g).map(v=>parseInt(v,16));
      return {text:style.color.match(/\\d+/g).map(Number),bg:style.backgroundColor.match(/\\d+/g).map(Number),
        accent:token('accent'), ink:token('ink'), surface:token('bg-canvas'), faint:token('ink-faint')};
    })()`);
    assert.deepEqual(result.bg,result.accent,theme);
    assert.ok(contrast(result.text,result.bg)>=4.5 && contrast(result.ink,result.surface)>=4.5 &&
      contrast(result.faint,result.surface)>=4.5, theme + " AA");
  }
}

async function checkSubsetExports({ js, wait, click, task, dialog }) {
  const session = code => js(`(async () => {
    const d = window.desktop, id = ${JSON.stringify(task)};
    ${code}
  })()`);
  const names = ["Export Lead", "Export Outside", "Export Bass", "Export Spare"];
  const tracks = await session(`
    for (const [index, name] of ${JSON.stringify(names)}.entries()) {
      const preset = index === 1 || index === 2 ? 'gm.unknown' : 'gm.piano';
      const added = await d.add(id, name, preset);
      await d.note(id, added.addedTrack, 48 + index * 4, 0, 1, 90, added.revision);
    }
    return (await d.summary(id)).tracks;
  `);
  assert.deepEqual(tracks.map(track => !!track.sound_binding), [true, false, false, true]);
  const headers = "document.querySelectorAll('.track-header .track-name')";
  await wait(`${headers}.length === 4`);
  const pressTrack = (index, modifier) => js(`${headers}[${index}].dispatchEvent(
    new MouseEvent('click', { bubbles: true, cancelable: true, ${modifier ? `${modifier}: true` : ""} })
  )`);
  const selected = "Array.from(document.querySelectorAll('.track-header[data-multi-selected=true] .track-name'), name => name.textContent)";
  const expectTracks = (expression, indices) => wait(
    `JSON.stringify(${expression}) === ${JSON.stringify(JSON.stringify(indices.map(index => names[index])))}`,
  );
  await pressTrack(0);
  await pressTrack(2, "ctrlKey");
  await expectTracks(selected, [0, 2]);
  await pressTrack(0, "metaKey");
  await expectTracks(selected, [2]);
  await pressTrack(2, "shiftKey");
  await expectTracks(selected, [0, 1, 2]);
  await pressTrack(0);
  await expectTracks(selected, []);
  assert.equal(await js("document.querySelector('.track-header[data-selected=true] .track-name').textContent"), names[0]);
  await pressTrack(2, "metaKey");
  await expectTracks(selected, [0, 2]);

  const modal = "dialog.export-dialog[open]";
  const status = `document.querySelector('${modal} footer [role=status]')?.textContent`;
  const closeExport = async () => {
    await js(`document.querySelector('${modal} [aria-label=关闭导出]').click()`);
    await wait(`!document.querySelector('${modal}') &&
      document.activeElement.matches('.bar button[aria-haspopup=dialog]') && document.activeElement.textContent === '导出'`);
  };
  const checked = "Array.from(document.querySelectorAll('dialog.export-dialog[open] .export-track-chip input:checked'), input => input.nextElementSibling.textContent)";
  await click("导出");
  await expectTracks(checked, [0, 2]);
  assert.ok(await js(`(() => {
    const dialog = document.querySelector('${modal}'), list = dialog.querySelector('.export-track-list');
    const style = getComputedStyle(list), box = dialog.getBoundingClientRect();
    return dialog.matches(':modal') && style.overflowY === 'auto' &&
      Math.abs(parseFloat(style.maxHeight) - innerHeight * .25) < 1 &&
      Math.abs(box.left + box.right - innerWidth) <= 2 && Math.abs(box.top + box.bottom - innerHeight) <= 2;
  })()`));
  await click("全选", modal);
  await expectTracks(checked, [0, 1, 2, 3]);
  await click("仅当前轨", modal);
  await expectTracks(checked, [2]);
  await click("清空", modal);
  await expectTracks(checked, []);
  assert.equal(await js("Array.from(document.querySelectorAll('dialog.export-dialog[open] .export-format-buttons button')).filter(button => button.disabled).length"), 9);
  for (const [index, checkedIndices] of [[0, [0]], [1, [0, 1]], [1, [0]], [2, [0, 2]]]) {
    await js(`document.querySelectorAll('${modal} .export-track-chip input')[${index}].click()`);
    await expectTracks(checked, checkedIndices);
  }

  const root = path.join(process.env.DESKTOP_TEST_PROFILE, "subset-exports");
  mkdirSync(root);
  const pickDirectory = dialog.showOpenDialog;
  let picks = 0;
  try {
    dialog.showOpenDialog = async (_window, options) => {
      assert.ok(options.properties.includes("openDirectory"));
      picks++;
      return { canceled: false, filePaths: [root] };
    };
    await click("导出分轨", modal);
    const recovery = `document.querySelector('${modal} [aria-label=音源处理]')?.textContent`;
    await wait(`${recovery}?.includes('绑定默认音色并导出')`);
    assert.match(await js(recovery), /以下音轨需要绑定音色 · Export Bass/);
    assert.doesNotMatch(await js(recovery), /Export Outside/);
    assert.equal(picks, 0);
    await click("绑定默认音色并导出", modal);
    await wait(`${status}?.includes('已导出 3 个文件')`);
    assert.equal(picks, 1);
    const [stems] = readdirSync(root);
    assert.deepEqual(readdirSync(path.join(root, stems)).sort(), ["01 Export Lead.wav", "02 Export Bass.wav", "manifest.json"]);
    const afterBinding = await session("return (await d.summary(id)).tracks");
    assert.equal(afterBinding[2].sound_binding?.preset_id, "gm.piano");
    for (const index of [0, 1, 3]) assert.deepEqual(afterBinding[index], tracks[index]);

    await closeExport();
    await click("导出");
    await expectTracks(checked, [0, 2]);
    await click("导出 MP3", modal);
    await wait(`${status}?.includes('已导出 2 个文件')`);
    assert.equal(picks, 2);
    const folders = readdirSync(root).filter(folder => folder !== stems);
    assert.equal(folders.length, 1);
    assert.deepEqual(readdirSync(path.join(root, folders[0])).sort(), ["manifest.json", "混音.mp3"]);
    assert.ok(readFileSync(path.join(root, folders[0], "混音.mp3")).length > 0);
    assert.deepEqual(await session("return (await d.summary(id)).tracks"), afterBinding);
    for (const [button, file] of [["导出 MusicXML", "曲谱.musicxml"], ["导出 PDF 曲谱", "曲谱.pdf"]]) {
      await wait("!!document.querySelector('dialog.export-dialog[open] .export-actions label select')");
      assert.deepEqual(await js("Array.from(document.querySelector('dialog.export-dialog[open] .export-actions label select').options,o=>o.value)"),
        ["1/16","1/8","1/32"]);
      await js("(()=>{const s=document.querySelector('dialog.export-dialog[open] .export-actions label select');s.value='1/32';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
      const previous = await js(status);
      await click(button, modal);
      await wait(`${status}?.includes('已导出 1 个文件') && ${status} !== ${JSON.stringify(previous)}`);
      const folder = readdirSync(root).find(name => readdirSync(path.join(root,name)).includes(file));
      assert.ok(folder, file);
      const bytes = readFileSync(path.join(root,folder,file));
      if (file.endsWith(".pdf")) assert.equal(bytes.subarray(0,5).toString(),"%PDF-");
      else assert.equal(bytes.toString().match(/<score-part id=/g)?.length,2);
    }
    await closeExport();
  } finally {
    dialog.showOpenDialog = pickDirectory;
  }
}

async function checkMidiImport({ win, js, wait, click, task, dialog }) {
  const root = app.getPath("userData");
  const chosen = path.join(root, "编曲导入.mid");
  const dropped = path.join(root, "拖入编曲.midi");
  const data = midiImportFixture();
  writeFileSync(chosen, data);
  writeFileSync(dropped, data);
  const staging = path.join(root, "tasks", task, ".midi-staging");
  const summary = () => js(`window.desktop.summary(${JSON.stringify(task)})`);
  const clips = track => js(`window.desktop.clips(${JSON.stringify(task)}, ${JSON.stringify(track)})`);
  const panel = "document.querySelector('.midi-import-dialog[open]')";
  const grid = "document.querySelector('[aria-label=编曲网格]')";
  const rowCount = "document.querySelectorAll('.track-header').length";
  const trigger = "[...document.querySelectorAll('.arranger .bar button')].find(b => b.textContent.trim() === '导入 MIDI')";
  const moreTrigger = "document.querySelector('.arranger .bar .bar-more-trigger')";
  const press = (keyCode, modifiers = []) => {
    win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
  };
  const history = async (key, modifiers = ["control"]) => {
    await js(`${grid}.focus()`);
    press(key, modifiers);
  };
  const assertStage = () => {
    const files = readdirSync(staging);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9-]{36}\.mid$/);
    assert.deepEqual(readFileSync(path.join(staging, files[0])), data);
  };
  const waitClean = async () => {
    for (let i = 0; i < 100; i++) {
      if (readdirSync(staging).length === 0) return;
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    assert.deepEqual(readdirSync(staging), []);
  };
  const picker = dialog.showOpenDialog;
  const previousSize = win.getSize();
  try {
    win.setSize(820, 590);
    await wait(`innerWidth <= 950 && ${rowCount} === 0 && !${trigger}.disabled`);
    dialog.showOpenDialog = async (_window, options) => {
      assert.deepEqual(options.filters, [{ name: "MIDI", extensions: ["mid", "midi"] }]);
      return { canceled: false, filePaths: [chosen] };
    };
    await js(`${moreTrigger}.click()`);
    await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
    await js(`${trigger}.focus(); ${trigger}.click()`);
    await wait(panel);
    assertStage();
    const content = await js(`${panel}.innerText`);
    assert.match(content, /编曲导入\.mid/);
    assert.match(content, /Yamaha Grand Piano\s+sf2\.b0\.p0/);
    assert.match(content, /2 音符 · 2 CC · 音高 60–72/);
    assert.match(content, /通道 10 · 鼓组/);
    assert.match(content, /sf2\.b128\.p0/);
    assert.match(content, /音符保留原始节奏，不做量化/);
    assert.equal(await js(`${panel}.querySelectorAll('input:checked').length`), 2);
    assert.equal(await js(`${panel}.querySelector('select').disabled`), false);
    assert.equal(await js(`${panel}.querySelector('select').value`), "keep");
    await js(`${panel}.querySelectorAll('li input')[1].click()`);
    await js(`${panel}.querySelector('.midi-import-options input').click()`);
    await js(`(() => {
      const select = ${panel}.querySelector('select');
      select.value = 'apply';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await click("确认导入");
    await wait(`!${panel} && ${rowCount} === 1 && document.activeElement === ${moreTrigger}`);
    await waitClean();
    const first = await summary();
    const firstTrack = first.tracks[0].track_id;
    assert.match(firstTrack, /^midi-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}-0$/);
    assert.deepEqual([first.timeline.bpm, first.timeline.numerator, first.timeline.denominator], [100, 7, 8]);
    assert.equal(first.tracks[0].sound_binding.preset_id, "sf2.b0.p0");
    const noteClips = await clips(firstTrack);
    assert.deepEqual(noteClips.clips[0].notes.map(note => note.start), [0, 88]);
    const zoom = `JSON.parse(localStorage.getItem(${JSON.stringify("arranger-" + task)})).zoom`;
    const fullView = await js(`({zoom: ${zoom}, width: ${grid}.width, scroll: document.querySelector('.timeline').scrollLeft})`);
    assert.ok(fullView.zoom < 18 && fullView.scroll === 0 && 89 * fullView.zoom < fullView.width);
    await click("缩放全曲");
    assert.equal(await js(zoom), fullView.zoom);

    await js(`(() => {
      const grid = ${grid}, bounds = grid.getBoundingClientRect();
      grid.dispatchEvent(new MouseEvent('dblclick', { bubbles: true,
        clientX: bounds.left + ${zoom} * 0.5, clientY: bounds.top + 55 }));
    })()`);
    await wait("document.querySelector('[aria-label=音符网格]')");
    await history("Z");
    await wait(`${rowCount} === 0 && !document.querySelector('[aria-label=音符网格]')`);
    assert.equal((await summary()).timeline.numerator, 4);
    await history("Y");
    await wait(`${rowCount} === 1`);
    const redone = await summary();
    assert.equal(redone.tracks[0].track_id, firstTrack);
    assert.deepEqual((await clips(firstTrack)).clips, noteClips.clips);

    // Obtain a Chromium file backed by the real path, then drop it through
    // the visible compact timeline target and the ordinary isolated preload.
    const debuggerApi = win.webContents.debugger;
    await js(`document.body.append(Object.assign(document.createElement('input'),
      { type: 'file', id: 'midi-drop-fixture', hidden: true }))`);
    debuggerApi.attach("1.3");
    try {
      const { root: dom } = await debuggerApi.sendCommand("DOM.getDocument");
      const { nodeId } = await debuggerApi.sendCommand("DOM.querySelector", {
        nodeId: dom.nodeId, selector: "#midi-drop-fixture",
      });
      await debuggerApi.sendCommand("DOM.setFileInputFiles", { nodeId, files: [dropped] });
    } finally {
      debuggerApi.detach();
    }
    const drop = async () => {
      assert.equal(await js(`(() => {
        const timeline = document.querySelector('.timeline');
        const bounds = timeline.getBoundingClientRect(), arranger = timeline.closest('.arranger').getBoundingClientRect();
        const target = document.elementFromPoint(bounds.left + bounds.width / 2,
          (bounds.top + Math.min(bounds.bottom, arranger.bottom)) / 2);
        if (!timeline.contains(target)) return false;
        const transfer = new DataTransfer();
        transfer.items.add(document.querySelector('#midi-drop-fixture').files[0]);
        ${grid}.focus();
        target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        return true;
      })()`), true);
      await wait(panel);
      assertStage();
    };
    await drop();
    assert.match(await js(`${panel}.innerText`), /拖入编曲\.midi/);
    assert.equal(await js(`${panel}.querySelector('select').disabled`), true);
    assert.match(await js(`${panel}.innerText`), /工程已有音轨，只能保留当前速度与拍号/);
    await js(`${panel}.querySelector('li input').focus()`);
    press("Space");
    await wait(`!${panel}.querySelector('li input').checked`);
    press("Z", ["control"]);
    assert.equal((await summary()).revision, redone.revision, "dialog shortcuts must not edit the project");
    assert.equal(await js("document.querySelector('.transport-play').getAttribute('aria-pressed')"), "false");
    press("Escape");
    await wait(`!${panel} && document.activeElement === ${grid}`);
    await waitClean();

    await history("Z");
    await wait(`${rowCount} === 0`);
    await drop();
    await click("确认导入");
    await wait(`!${panel} && ${rowCount} === 2`);
    const second = await summary();
    assert.notEqual(second.tracks[0].track_id, firstTrack, "a re-import after undo needs a fresh UUID");
    assert.equal(second.timeline.numerator, 4, "keep preserves the restored project timeline");
    assert.deepEqual((await clips(second.tracks[0].track_id)).clips[0].notes.map(note => note.start), [8, 96]);
    await waitClean();
    await drop();
    await click("确认导入");
    await wait(`!${panel} && ${rowCount} === 4`);
    await history("Z");
    await wait(`${rowCount} === 2`);
    assert.deepEqual((await summary()).tracks, second.tracks);
    await history("Z", ["control", "shift"]);
    await wait(`${rowCount} === 4`);
    await waitClean();
  } finally {
    dialog.showOpenDialog = picker;
    win.setSize(...previousSize);
  }
}

async function checkAudioClipEditing(js) {
  const id = await js("crypto.randomUUID()");
  const call = (method, ...args) => js(`window.desktop[${JSON.stringify(method)}](...${JSON.stringify([id, ...args])})`);
  const summary = () => call("summary");
  await call("add", "Keys", "gm.piano");
  const before = await summary();
  assert.equal(before.audio_envelope_v1, true);

  const profile = app.getPath("userData");
  const source = path.join(profile, "audio-clip-editing.wav");
  const wav = referenceChords();
  writeFileSync(source, wav);
  const { dialog } = require("electron");
  const picker = dialog.showOpenDialog;
  let imported;
  try {
    dialog.showOpenDialog = async (_window, options) => {
      assert.ok(options.properties.includes("openFile"));
      return { canceled: false, filePaths: [source] };
    };
    imported = await call("importSample", null, 1, before.revision);
  } finally {
    dialog.showOpenDialog = picker;
  }
  assert.ok(imported, "the fixture WAV imports through desktop IPC");
  const { track_id, undo_track_id, region_id } = imported;
  const edit = (action, payload, revision) => call("edit", track_id, action, payload, revision);
  const regions = state => state.tracks.find(track => track.track_id === track_id).audio_regions;
  const afterImport = await summary();
  assert.equal(undo_track_id, track_id);
  assert.equal(afterImport.edit_history.undo, undo_track_id);
  assert.equal(afterImport.tracks.length, before.tracks.length + 1);
  assert.deepEqual(regions(afterImport).map(region => region.region_id), [region_id]);

  const undone = await call("edit", undo_track_id, "undo", [], imported.revision);
  const afterUndo = await summary();
  assert.deepEqual(afterUndo.tracks, before.tracks);
  assert.equal(afterUndo.edit_history.redo, undo_track_id);
  const media = path.join(profile, "tasks", id, "media", imported.source);
  assert.deepEqual(readFileSync(media), wav);
  const redone = await call("edit", undo_track_id, "redo", [], undone.revision);
  assert.deepEqual((await summary()).tracks, afterImport.tracks);

  const envelope = { gain_db: -5.5, fade_in_samples: 600, fade_out_samples: 1200 };
  const gained = await edit("audio_envelope", { region_id, ...envelope }, redone.revision);
  const original = regions(afterImport)[0];
  assert.deepEqual(regions(await summary()), [{ ...original, ...envelope }]);
  const start = original.position_samples + 1200;
  const length = original.length_samples - 3600;
  const trimmed = await edit("apply", [
    { op: "audio_crop", region_id, start_sample: start, length_samples: length, source_offset_samples: 1200 },
  ], gained.revision);
  const samplesPerBeat = afterImport.timeline.sample_rate * 60 / afterImport.timeline.bpm;
  const trimmedRegion = {
    ...original, ...envelope, position_samples: start, length_samples: length, offset_samples: 1200,
    start_beat: start / samplesPerBeat, end_beat: (start + length) / samplesPerBeat,
    max_length_samples: original.length_samples - 1200,
  };
  assert.deepEqual(regions(await summary()), [trimmedRegion]);
  await edit("apply", [{ op: "audio_crop", region_id, source_offset_samples: 1800 }], trimmed.revision);
  const expected = [{ ...trimmedRegion, offset_samples: 1800, max_length_samples: original.length_samples - 1800 }];
  assert.deepEqual(regions(await summary()), expected);

  // Fork saves the original and releases its engine session. Summary reopens it from disk.
  const copy = await call("forkProject");
  try {
    assert.deepEqual(regions(await summary()), expected);
    assert.deepEqual(readFileSync(media), wav);
  } finally {
    await js(`window.desktop.deleteProject({ projectId: ${JSON.stringify(copy.id)}, confirmDeleteProject: true })`);
  }
}

function observeVocalCaptureHandlers() {
  const { ipcMain, session } = require("electron");
  const operations = new Map();
  const permissions = {};
  const handle = ipcMain.handle;
  ipcMain.handle = function (channel, handler) {
    if (channel === "desktop-project" || channel === "desktop-recording") operations.set(channel, handler);
    if (operations.size === 2) ipcMain.handle = handle;
    return handle.call(this, channel, handler);
  };
  app.whenReady().then(() => {
    const ses = session.defaultSession;
    for (const [kind, setter] of [
      ["check", "setPermissionCheckHandler"],
      ["request", "setPermissionRequestHandler"],
    ]) {
      const set = ses[setter];
      ses[setter] = function (handler) {
        permissions[kind] = handler;
        ses[setter] = set;
        return set.call(this, handler);
      };
    }
  });
  return { operations, permissions };
}

async function checkVocalWorklet(js) {
  const result = await js(`(async () => {
    const violations = [];
    const onViolation = event => violations.push([event.effectiveDirective, event.blockedURI]);
    document.addEventListener("securitypolicyviolation", onViolation);
    const context = new AudioContext({ sinkId: { type: "none" } });
    const url = new URL("./vocal-capture-worklet.js", document.baseURI).href;
    let error = null;
    try {
      await context.audioWorklet.addModule(url);
      const worklet = new AudioWorkletNode(context, "vocal-capture", {
        processorOptions: { channels: 1, chunkFrames: 128, credits: 1 },
      });
      worklet.port.close();
    } catch (failure) {
      error = String(failure);
    } finally {
      await context.close();
      await new Promise(resolve => setTimeout(resolve, 0));
      document.removeEventListener("securitypolicyviolation", onViolation);
    }
    return {
      url, error, violations,
      csp: document.querySelector('meta[http-equiv="Content-Security-Policy"]').content,
    };
  })()`);
  const { pathToFileURL } = require("node:url");
  assert.equal(result.url, pathToFileURL(path.resolve(__dirname, "../../dist/ui/vocal-capture-worklet.js")).href);
  const directives = result.csp.split(";").map(directive => directive.trim());
  assert.ok(directives.includes("connect-src 'none'"));
  assert.ok(directives.includes("script-src 'self'"));
  assert.deepEqual(result.violations, []);
  assert.equal(result.error, null);
}

async function checkVocalPermissions(win, js, id, permissions) {
  assert.equal(typeof permissions.check, "function");
  assert.equal(typeof permissions.request, "function");
  const sender = win.webContents;
  const details = { isMainFrame: true, requestingUrl: sender.getURL() };
  const check = (mediaType = "audio", permission = "media", extra = {}) =>
    permissions.check(sender, permission, "file://", { ...details, mediaType, ...extra });
  const request = (mediaTypes = ["audio"], permission = "media") => {
    const decisions = [];
    permissions.request(sender, permission, value => decisions.push(value), { ...details, mediaTypes });
    assert.equal(decisions.length, 1);
    return decisions[0];
  };

  assert.equal(check(), false);
  assert.equal(request(), false);
  const requireGesture = { granted: false, expiresAt: 0, reason: "user_gesture_required" };
  assert.deepEqual(await js(`window.desktop.recording.requestMicGrant(${JSON.stringify(id)})`), requireGesture);

  // Use the real sandboxed preload and native input. Consult the installed
  // permission callbacks directly so the cases do not depend on an OS mic.
  await js(`(() => {
    const button = document.createElement("button");
    button.id = "fixture-record-mic";
    button.type = "button";
    button.dataset.recordMic = ${JSON.stringify(id)};
    button.textContent = "Fixture microphone";
    Object.assign(button.style, { position: "fixed", top: "40px", left: "40px", zIndex: "2147483647" });
    document.body.append(button);
    button.addEventListener("click", event => {
      window.fixtureMicClick = {
        trusted: event.isTrusted,
        grant: window.desktop.recording.requestMicGrant(${JSON.stringify(id)}),
      };
    });
  })()`);
  assert.deepEqual(await js(`(async () => {
    document.getElementById("fixture-record-mic").click();
    return [window.fixtureMicClick.trusted, await window.fixtureMicClick.grant];
  })()`), [false, requireGesture]);
  win.focus();
  sender.focus();
  const point = await js(`(() => {
    const r = document.getElementById("fixture-record-mic").getBoundingClientRect();
    return { x: Math.floor(r.left + r.width / 2), y: Math.floor(r.top + r.height / 2) };
  })()`);
  async function clickGrant() {
    await js("delete window.fixtureMicClick");
    sender.sendInputEvent({ type: "mouseMove", ...point });
    for (const type of ["mouseDown", "mouseUp"])
      sender.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
    return js(`(async () => {
      const deadline = performance.now() + 5000;
      while (!window.fixtureMicClick && performance.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 10));
      if (!window.fixtureMicClick?.trusted) throw Error("expected a trusted record-button click");
      return window.fixtureMicClick.grant;
    })()`);
  }
  async function grant() {
    const start = Date.now();
    const result = await clickGrant();
    assert.equal(result.granted, true, JSON.stringify(result));
    assert.ok(result.expiresAt > Date.now() && result.expiresAt <= start + 20_000);
    return result;
  }

  await js('document.getElementById("fixture-record-mic").removeAttribute("data-record-mic")');
  assert.deepEqual(await clickGrant(), requireGesture);
  await js(`document.getElementById("fixture-record-mic").dataset.recordMic = ${JSON.stringify(id)}`);
  await grant();
  assert.equal(check("video"), false);
  assert.equal(check("audio", "media", { mediaTypes: ["audio", "video"] }), false);
  assert.equal(check("audio", "notifications"), false);
  assert.equal(request([], "notifications"), false);
  assert.equal(check("audio", "media", { isMainFrame: false }), false);
  assert.equal(check("audio", "media", { requestingUrl: "file:///other.html" }), false);
  assert.equal(check(), true);
  assert.equal(request(["video"]), false);
  assert.equal(request(), false, "a rejected video request consumes the pending grant");

  await grant();
  assert.equal(request(["audio", "video"]), false);
  await grant();
  assert.equal(check(), true);
  assert.equal(request(), true);
  assert.equal(check(), false);
  assert.equal(request(), false, "successful permission requests consume the grant");
  assert.deepEqual(await js(`window.desktop.recording.requestMicGrant(${JSON.stringify(id)})`), requireGesture);

  const expiring = await grant();
  const now = Date.now;
  try {
    Date.now = () => expiring.expiresAt;
    assert.equal(check(), false);
    assert.equal(request(), false);
  } finally {
    Date.now = now;
  }
  await grant();
  await js(`window.desktop.recording.revokeMicGrant(${JSON.stringify(id)})`);
  assert.equal(check(), false);
  assert.equal(request(), false);
  return { grant, clickGrant, request };
}

async function checkVocalCapture(win, js, { operations, permissions }) {
  const { createHash, randomUUID } = require("node:crypto");
  const { existsSync, statSync } = require("node:fs");
  const fs = require("node:fs/promises");
  const { setTimeout: delay } = require("node:timers/promises");
  const { VocalTakeSession } = require("../../src/vocal-take-session.ts");
  const id = process.env.DESKTOP_TEST_VOCAL_TASK;
  const root = path.join(app.getPath("userData"), "tasks", id);
  const media = path.join(root, "media");
  const staging = path.join(media, ".vocal-capture");
  const summary = () => project("summary");
  function project(method, ...args) {
    return js(`window.desktop[${JSON.stringify(method)}](...${JSON.stringify([id, ...args])})`);
  }
  function record(method, ...args) {
    return js(`window.desktop.recording[${JSON.stringify(method)}](...${JSON.stringify(args)})`);
  }
  const sampleRate = 48000;
  const options = { sampleRate, channels: 1, maxDurationSec: 1 };
  const begin = (settings = options) => record("beginCapture", id, settings);
  const invalid = (call, code) => assert.rejects(call, new RegExp(`\\b${code}\\b`));
  assert.equal(await js("typeof require + '/' + typeof process"), "undefined/undefined");
  const sender = win.webContents;
  const event = { sender, senderFrame: sender.mainFrame };
  const projectHandler = operations.get("desktop-project");
  const recordingHandler = operations.get("desktop-recording");
  assert.equal(typeof projectHandler, "function");
  assert.equal(typeof recordingHandler, "function");
  await invalid(begin(), "recording_inactive_task");
  const before = await project("addAudio", "Fixture vocals");
  const trackId = before.tracks.at(-1).track_id;
  assert.equal(before.tracks.at(-1).kind, "audio");
  assert.equal(before.audio_stream_v1, true);
  assert.deepEqual(readdirSync(staging), []);
  assert.deepEqual(readdirSync(media), [".vocal-capture"]);
  await invalid(recordingHandler(event, id, "unknownMethod"), "recording_forbidden");
  await invalid(recordingHandler({ ...event, senderFrame: null }, id, "beginCapture", options), "recording_forbidden");
  await invalid(record("beginCapture", "invalid-id", options), "recording_forbidden");
  const other = randomUUID();
  await invalid(record("beginCapture", other, options), "recording_inactive_task");
  assert.equal(existsSync(path.join(path.dirname(root), other)), false);
  for (const method of await js("Object.keys(window.desktop.recording)"))
    await invalid(projectHandler(event, id, method), "recording_forbidden");

  const mic = await checkVocalPermissions(win, js, id, permissions);
  await invalid(begin(), "mic_grant_required");
  async function start(settings) {
    await mic.grant();
    const capture = await begin(settings);
    assert.equal(mic.request(), true);
    return capture;
  }
  function write(sessionId, seq, pcm, taskId = id) {
    return js(`window.desktop.recording.writeCaptureChunk(...${JSON.stringify([taskId, sessionId, seq])}, ${pcm})`);
  }
  const writeSample = (sessionId, seq) => write(sessionId, seq, "new Float32Array([0.25]).buffer");

  // Hold the first payload write open to exercise queue admission deterministically.
  const gate = Promise.withResolvers();
  const open = fs.open;
  fs.open = async function (file, flags, ...args) {
    const handle = await open.call(this, file, flags, ...args);
    if (flags === "wx+" && typeof file === "string" && path.dirname(file) === staging && file.endsWith(".part")) {
      const fileWrite = handle.write.bind(handle);
      handle.write = async (bytes, offset, length, position) => {
        if (position > 0) await gate.promise;
        return fileWrite(bytes, offset, length, position);
      };
    }
    return handle;
  };
  let sessionId;
  try {
    const capture = await start({ ...options, maxDurationSec: 16 / sampleRate });
    ({ sessionId } = capture);
    assert.equal(capture.maxInflightChunks, 4);
    assert.equal(capture.maxBytes, 16 * 4);
    assert.equal(readdirSync(staging).filter(name => name.endsWith(".part")).length, 1);
    await js(`window.desktop.summary(${JSON.stringify(other)})`);
    await invalid(write(sessionId, 0, "new Float32Array([0.25]).buffer", other), "recording_invalid_session");
    await invalid(record("beginCapture", other, options), "mic_grant_required");
    await invalid(writeSample(sessionId, 1), "recording_invalid_seq");
    await invalid(write(sessionId, 0, "new ArrayBuffer(3)"), "recording_invalid_pcm");
    await invalid(write(sessionId, 0, "new Float32Array([NaN]).buffer"), "recording_invalid_pcm");
    await invalid(write(sessionId, 0, "new Float32Array(17).buffer"), "recording_quota_exceeded");
    const overflow = await js(`(async () => {
      const count = ${capture.maxInflightChunks};
      const write = seq => window.desktop.recording.writeCaptureChunk(
        ...${JSON.stringify([id, sessionId])}, seq, new Float32Array([0.25]).buffer);
      window.fixtureAcks = Promise.allSettled(Array.from({ length: count }, (_, seq) => write(seq)));
      let timer;
      try {
        return await Promise.race([
          write(count).then(() => "extra write accepted", error => error.message),
          new Promise(resolve => { timer = setTimeout(() => resolve("extra write stalled"), 5000); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    })()`);
    assert.match(overflow, /\brecording_backpressure\b/);
  } finally {
    fs.open = open;
    gate.resolve();
  }
  const acks = await js("window.fixtureAcks");
  assert.deepEqual(acks.map(({ status, value }) => [status, value?.ackSeq, value?.totalFrames]),
    [["fulfilled", 0, 1], ["fulfilled", 1, 2], ["fulfilled", 2, 3], ["fulfilled", 3, 4]]);
  await invalid(writeSample(sessionId, 3), "recording_invalid_seq");
  await invalid(write(sessionId, 4, "new Float32Array(13).buffer"), "recording_quota_exceeded");
  assert.equal((await writeSample(sessionId, 4)).ackSeq, 4);
  await record("cancelCapture", id, sessionId);
  assert.deepEqual(readdirSync(staging), []);
  await invalid(writeSample(sessionId, 5), "recording_invalid_session");
  await invalid(begin(), "mic_grant_required");

  const takeSession = new VocalTakeSession(id, {
    commitTake: (...args) => record("commitTake", ...args),
    discardTake: (...args) => record("discardTake", ...args),
  });
  const captures = [];
  for (const [index, amplitude] of [0.25, 0.5, 0.75].entries()) {
    const { sessionId: captureId } = await start();
    const frames = 4800 + index * 480;
    const pattern = [amplitude, -amplitude, 0, amplitude / 2];
    const pcm = `Float32Array.from({length: ${frames}}, (_, i) => ${JSON.stringify(pattern)}[i % 4]).buffer`;
    assert.deepEqual(await write(captureId, 0, pcm), { ackSeq: 0, totalFrames: frames, bufferedBytes: 0 });
    const take = await record("finishCapture", id, captureId);
    assert.equal(take.frames, frames);
    assert.equal(take.durationSec, frames / sampleRate);
    assert.equal(take.sampleRate, sampleRate);
    assert.equal(take.channels, 1);
    assert.match(take.previewUrl, /^master-media:\/\/preview\/[a-f0-9-]{36}$/);
    await invalid(record("finishCapture", id, captureId), "recording_invalid_session");
    const names = readdirSync(staging).filter(name => !captures.some(capture => capture.name === name));
    assert.equal(names.length, 1);
    const [name] = names;
    assert.match(name, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.wav$/);
    const file = path.join(staging, name);
    const bytes = readFileSync(file);
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
    assert.equal(bytes.toString("ascii", 8, 16), "WAVEfmt ");
    assert.equal(bytes.readUInt16LE(20), 1);
    assert.equal(bytes.readUInt16LE(22), 1);
    assert.equal(bytes.readUInt32LE(24), sampleRate);
    assert.equal(bytes.readUInt16LE(34), 24);
    assert.equal(bytes.toString("ascii", 36, 40), "JUNK");
    assert.equal(bytes.readUInt32LE(40), 8);
    assert.equal(bytes.toString("ascii", 44, 56), "MMVOCAL1data");
    assert.equal(bytes.readUInt32LE(56), frames * 3);
    assert.equal(bytes.length, 60 + frames * 3);
    assert.deepEqual(pattern.map((_, i) => bytes.readIntLE(60 + i * 3, 3)), pattern.map(sample => sample * 8388608));
    assert.equal(take.sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.equal(takeSession.addTake(take), true);
    captures.push({ take, name, file, bytes });
  }
  assert.equal(new Set(captures.map(({ take }) => take.previewUrl)).size, 3);
  await invalid(mic.clickGrant(), "recording_quota_exceeded");
  await invalid(begin(), "recording_quota_exceeded");
  assert.equal((await summary()).revision, before.revision);

  for (const { take } of [captures[0], captures[2], captures[1]]) {
    assert.equal(takeSession.setAuditioningTake(take.takeId), true);
    const active = takeSession.getState();
    assert.equal(active.auditioningTakeId, take.takeId);
    assert.equal(active.selectedTakeId, captures[2].take.takeId);
    const preview = active.takes.find(entry => entry.takeId === active.auditioningTakeId);
    const duration = await js(`(async () => {
      const audio = new Audio();
      audio.crossOrigin = "anonymous";
      try {
        return await new Promise((resolve, reject) => {
          audio.onloadedmetadata = () => resolve(audio.duration);
          audio.onerror = () => reject(Error(audio.error?.message ?? "take preview failed"));
          audio.src = ${JSON.stringify(preview.previewUrl)};
        });
      } finally {
        audio.removeAttribute("src");
        audio.load();
      }
    })()`);
    assert.ok(Math.abs(duration - take.durationSec) < 0.001, "loaded the full active take preview");
  }
  const selected = captures[1];
  assert.equal(takeSession.selectTake(selected.take.takeId), true);
  assert.equal(takeSession.getState().auditioningTakeId, null);
  const placement = { trackId, expectedRevision: before.revision, startSample: 4800 };
  const input = { ...placement, takeId: selected.take.takeId, stagedToken: selected.take.stagedToken };
  await invalid(record("commitTake", other, input), "recording_invalid_take");
  await invalid(record("commitTake", id, { ...input, stagedToken: randomUUID() }), "recording_invalid_take");
  // A failed discard revokes commit immediately but keeps the file reachable for retry.
  const discarded = captures[0];
  const { unlink } = fs;
  let attempts = 0;
  fs.unlink = async file => {
    if (file === discarded.file && ++attempts === 1) throw Object.assign(Error("locked"), { code: "EPERM" });
    return unlink(file);
  };
  try {
    const { takeId, stagedToken } = discarded.take;
    await invalid(takeSession.discardTake(takeId), "recording_io_error");
    assert.equal(attempts, 1);
    assert.deepEqual(readFileSync(discarded.file), discarded.bytes);
    await invalid(record("commitTake", id, { ...placement, takeId, stagedToken }), "recording_invalid_take");
    await takeSession.discardTake(takeId);
    assert.equal(attempts, 2);
    assert.equal(existsSync(discarded.file), false);
    assert.deepEqual(takeSession.getState().discardErrors, []);
  } finally {
    fs.unlink = unlink;
  }
  const staged = statSync(selected.file, { bigint: true });
  const durable = path.join(media, selected.name);
  const moves = [], copies = [];
  const { syncBuiltinESMExports } = require("node:module");
  const { rename, copyFile } = fs;
  fs.rename = async (from, to, ...args) => {
    if (from === selected.file || to === durable) moves.push([from, to]);
    return rename(from, to, ...args);
  };
  fs.copyFile = async (from, to, ...args) => {
    if (from === selected.file || to === durable) copies.push([from, to]);
    return copyFile(from, to, ...args);
  };
  syncBuiltinESMExports();
  let committed;
  try {
    committed = await takeSession.commitSelectedTake(placement);
  } finally {
    fs.rename = rename;
    fs.copyFile = copyFile;
    syncBuiltinESMExports();
  }
  assert.deepEqual(moves, [[selected.file, durable]]);
  assert.deepEqual(copies, []);
  const after = await summary();
  assert.equal(committed.source, selected.name);
  assert.equal(committed.track_id, trackId);
  assert.equal(committed.undo_track_id, trackId);
  assert.equal(committed.revision, before.revision + 1);
  assert.equal(committed.position_samples, placement.startSample);
  assert.equal(after.edit_history.undo, trackId);
  assert.deepEqual(after.tracks.flatMap(track => track.audio_regions ?? []).map(region => [region.region_id, region.source]),
    [[committed.region_id, selected.name]]);
  const state = takeSession.getState();
  assert.equal(state.committedTakeId, selected.take.takeId);
  assert.deepEqual(state.takes.map(take => take.takeId), [selected.take.takeId]);
  assert.deepEqual(state.discardErrors, []);
  assert.deepEqual(readdirSync(staging), []);
  assert.deepEqual(readdirSync(media).sort(), [".vocal-capture", selected.name]);

  function assertSameMedia() {
    const file = statSync(durable, { bigint: true });
    assert.ok(staged.ino > 0n, "filesystem must expose the staged file identity");
    assert.deepEqual([file.dev, file.ino, file.nlink], [staged.dev, staged.ino, 1n], "commit moves the same file");
    assert.deepEqual(readFileSync(durable), selected.bytes);
  }
  assertSameMedia();
  await invalid(record("commitTake", id, input), "recording_invalid_take");
  for (const { take } of captures)
    await invalid(record("discardTake", id, take.takeId), "recording_invalid_take");
  const undone = await project("edit", committed.undo_track_id, "undo", [], committed.revision);
  const afterUndo = await summary();
  assert.deepEqual(afterUndo.tracks, before.tracks);
  assert.equal(afterUndo.edit_history.redo, committed.undo_track_id);
  assertSameMedia();
  const redone = await project("edit", committed.undo_track_id, "redo", [], undone.revision);
  const afterRedo = await summary();
  assert.equal(afterRedo.revision, redone.revision);
  assert.deepEqual(afterRedo.tracks, after.tracks);
  assertSameMedia();

  const disconnected = await start();
  await writeSample(disconnected.sessionId, 0);
  assert.equal(readdirSync(staging).filter(name => name.endsWith(".part")).length, 1);
  const reloaded = onceEvent(sender, "did-finish-load");
  sender.reload();
  await reloaded;
  const deadline = Date.now() + 5000;
  while (readdirSync(staging).length && Date.now() < deadline) await delay(20);
  assert.deepEqual(readdirSync(staging), []);
  await invalid(record("finishCapture", id, disconnected.sessionId), "recording_invalid_session");
  assertSameMedia();
}

function observeVocalEditorIPC(comparison) {
  const { ipcMain } = require("electron");
  const calls = [];
  const handle = ipcMain.handle;
  ipcMain.handle = function (channel, handler) {
    if (channel !== "desktop-project") return handle.call(this, channel, handler);
    ipcMain.handle = handle;
    return handle.call(this, channel, async (event, address, op, ...args) => {
      const id = typeof address === "string" ? address : address.projectId;
      if (id === comparison?.id && op === "previewVocal") {
        const [request] = args;
        comparison.requests.push(request);
        return { ...request, url: comparison.url, preview_generation: 1, sample_rate: 48000 };
      }
      const result = await handler(event, address, op, ...args);
      if (id === comparison?.id && op === "syncState") return { ...result, vocalCandidate: comparison.card };
      if (op === "vocalAnalyze" || op === "vocalDryPreview" ||
          (op === "edit" && ["vocal_patch", "undo", "redo"].includes(args[1]))) {
        calls.push({ id, op, args, result });
      }
      return result;
    });
  };
  return calls;
}

async function checkVocalRetuneComparison(win, js, comparison) {
  const { dialog } = require("electron");
  const { randomUUID } = require("node:crypto");
  const { setTimeout: delay } = require("node:timers/promises");
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const hook = name => query(`[data-testid="vocal-retune-${name}"]`);
  const scope = query('[aria-label="修音试听范围"]');
  const original = query('[aria-label="修音前试听"]');
  const retuned = query('[aria-label="修音后试听"]');
  const active = "document.querySelector('main[data-project-id]')?.dataset.projectId";
  async function wait(condition) {
    const deadline = Date.now() + 15000;
    do {
      const value = await js(condition);
      if (value) return value;
      await delay(30);
    } while (Date.now() < deadline);
    throw Error(`Vocal comparison timeout waiting for ${condition}\n${await js("document.body.innerText")}`);
  }
  // Use the loaded initial project so a pending new-project switch cannot change the owner.
  await wait(`!!${query(".edit-song:enabled")}`);
  const id = await wait(active);
  const threadId = await wait("document.querySelector('main')?.dataset.threadId");
  const call = (method, ...args) => js(`window.desktop[${JSON.stringify(method)}](...${JSON.stringify([id, ...args])})`);
  const source = path.join(app.getPath("userData"), "vocal-comparison.wav");
  const wav = vocalEditorWave(48000);
  writeFileSync(source, wav);
  const picker = dialog.showOpenDialog;
  let imported;
  try {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [source] });
    imported = await call("importSample", null, 0, (await call("summary")).revision);
  } finally {
    dialog.showOpenDialog = picker;
  }
  const { track_id, region_id, revision } = imported;
  const turnId = randomUUID();
  let binding = { txn_id: randomUUID(), candidate_revision: 1 };
  const window = { start_samples: 0, end_samples: (wav.length - 44) / 2 };
  // Supply a settled candidate card and use local media for the mocked preview
  // response. Backend isolation and actual candidate audio are covered separately.
  Object.assign(comparison, { id, url: (await call("renderUrl", 0, 1)).url, card: {
    ...binding, projectId: id, ownerThreadId: threadId, turnId, baseRevision: revision, receipts: [], state: "pending",
    targets: [{ track_id, region_id, ...window, changed_note_ranges: [], vocal_edit: null }],
  } });
  await js(`(async () => {
    const id = ${JSON.stringify(id)};
    const threadId = ${JSON.stringify(threadId)};
    const { state } = (await window.desktop.listThreads(id)).find(thread => thread.threadId === threadId);
    await window.desktop.saveThreadDraft(id, threadId, { ...state,
      messages: ['修音试听'], replies: { 0: '候选已就绪' }, turnIds: { 0: ${JSON.stringify(turnId)} },
    });
  })()`);
  const reloaded = onceEvent(win.webContents, "did-finish-load");
  win.webContents.reload();
  await reloaded;

  const expected = trackIds => [false, true].map(bypass_vocal_edit => ({
    ...binding, ...window, ...(trackIds && { track_ids: trackIds }), bypass_vocal_edit,
  }));
  const ready = `${original}?.readyState >= 1 && ${retuned}?.readyState >= 1`;
  await wait(`!!${hook("card")}`);
  await wait(ready);
  assert.equal(await js(`!${scope}`), true);
  assert.deepEqual(comparison.requests, expected([track_id]));

  const playAndSwitch = async () => {
    await win.webContents.executeJavaScript(`(async () => {
      ${retuned}.currentTime = 0.35;
      await ${retuned}.play();
      ${hook("ab-original")}.click();
    })()`, true);
    await wait(`${retuned}.paused && !${original}.paused && !${original}.hidden`);
    assert.ok(Math.abs(await js(`${original}.currentTime - ${retuned}.currentTime`)) < 0.2);
  };
  await playAndSwitch();
  const singleTrackRequests = expected([track_id]);
  const backing = await call("add", "Fixture backing", "gm.piano");
  await wait(`${hook("status")}.textContent.includes('候选已失效')`);
  // An arrangement change expires the old candidate. Use a new binding on the new revision.
  binding = { ...binding, txn_id: randomUUID() };
  comparison.card = { ...comparison.card, ...binding, baseRevision: backing.revision };
  win.webContents.send("sync-state", id, await call("syncState"));
  await wait(`${scope}?.value === 'solo' && ${ready}`);
  await playAndSwitch();
  const changeScope = value => js(`(() => {
    const select = ${scope};
    select.value = ${JSON.stringify(value)};
    select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  await js(`window.soloVocalPlayer = ${original}`);
  await changeScope("mix");
  await wait(`${ready} && ${original} !== window.soloVocalPlayer`);
  assert.ok(await js("window.soloVocalPlayer.paused"));
  assert.match(await js(`${hook("card")}.innerText`), /所有轨道的修音/);
  assert.deepEqual(comparison.requests, [...singleTrackRequests, ...expected([track_id]), ...expected()]);
  await js(`${hook("ab-retuned")}.click()`);
  await playAndSwitch();
  await changeScope("solo");
  await wait(`${ready} && !${hook("card")}.innerText.includes('所有轨道的修音')`);
  assert.deepEqual(comparison.requests, [...singleTrackRequests, ...expected([track_id]), ...expected(), ...expected([track_id])]);
  assert.equal((await call("summary")).revision, backing.revision);
}

function vocalEditorWave(sampleRate) {
  const pitches = [60, 62, 64];
  const phraseFrames = Math.round(sampleRate * 0.65);
  const frames = phraseFrames * pitches.length;
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (const [index, pitch] of pitches.entries()) {
    const hz = 440 * 2 ** ((pitch + 0.27 - 69) / 12);
    for (let i = 0; i < phraseFrames; i++) {
      const time = i / sampleRate - 0.06;
      const envelope = Math.max(0, Math.min(1, time / 0.02, (0.52 - time) / 0.02));
      const phase = 2 * Math.PI * hz * time;
      const tone = 10000 * Math.sin(phase) + 3000 * Math.sin(2 * phase) + 1500 * Math.sin(3 * phase);
      wav.writeInt16LE(Math.round(envelope * tone), 44 + (index * phraseFrames + i) * 2);
    }
  }
  return wav;
}

async function checkVocalEditor(win, js, calls) {
  const { dialog } = require("electron");
  const { setTimeout: delay } = require("node:timers/promises");
  const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const hook = name => query(`[data-testid="${name}"]`);
  const editor = hook("vocal-editor");
  const canvas = hook("vocal-editor-canvas");
  const entry = hook("vocal-edit-open");
  const play = hook("vocal-editor-play");
  const toggle = hook("vocal-editor-ab-toggle");
  const playhead = query(".vocal-editor-playhead");
  const active = "document.querySelector('main[data-project-id]')?.dataset.projectId";
  const ready = `${editor}?.getAttribute('aria-busy') === 'false' && !${play}.disabled`;
  const boxes = "window.fixtureVocalCanvas.boxes";
  const sampleRate = 48000;
  const profile = app.getPath("userData");
  const source = path.join(profile, "vocal-editor.wav");
  const wav = vocalEditorWave(sampleRate);
  writeFileSync(source, wav);

  async function wait(label, condition) {
    const deadline = Date.now() + 30000;
    do {
      const error = await js(`${editor}?.querySelector('[role=alert]')?.textContent`);
      assert.ok(!error, error);
      const value = typeof condition === "string" ? await js(condition) : condition();
      if (value) return value;
      await delay(40);
    } while (Date.now() < deadline);
    throw Error(`Vocal Editor timeout waiting for ${label}\n${await js("document.body.innerText")}`);
  }
  async function click(element) {
    await wait(element, `${element}?.getClientRects().length && !${element}.disabled`);
    await js(`${element}.click()`);
  }
  const call = (id, method, ...args) =>
    js(`window.desktop[${JSON.stringify(method)}](...${JSON.stringify([id, ...args])})`);
  async function withPicker(file, property, action) {
    const picker = dialog.showOpenDialog;
    try {
      dialog.showOpenDialog = async (_owner, options) => {
        assert.ok(options.properties.includes(property));
        return { canceled: false, filePaths: [file] };
      };
      return await action();
    } finally {
      dialog.showOpenDialog = picker;
    }
  }
  const importVocal = (id, revision, beat = 0) =>
    withPicker(source, "openFile", () => call(id, "importSample", null, beat, revision));
  const historyAt = revision => `${query(".history-controls")}?.title === '工程 r${revision}'`;
  async function mouse(type, element, x, y, modifiers = []) {
    const point = await js(`(() => {
      const { left, top, width, height } = ${element}.getBoundingClientRect();
      return { x: Math.round(left + (${x} ?? width / 2)), y: Math.round(top + (${y} ?? height / 2)) };
    })()`);
    if (type === "mouseDown") {
      assert.ok(await js(`${element}.contains(document.elementFromPoint(${point.x}, ${point.y}))`),
        "Electron input point must hit the intended control");
    }
    win.webContents.sendInputEvent({ type, ...point, button: "left", clickCount: 1, modifiers });
  }
  const nextFrame = () => js("new Promise(resolve => requestAnimationFrame(() => resolve()))");
  async function gesture(element, x = null, y = null, dx = 0, dy = 0, afterMove) {
    await js(`${element}.scrollIntoView({ block: 'nearest', inline: 'nearest' })`);
    await mouse("mouseMove", element, x, y);
    await mouse("mouseDown", element, x, y);
    await nextFrame();
    if (dx || dy) {
      await mouse("mouseMove", element, x + dx, y + dy, ["leftButtonDown"]);
      if (afterMove) await afterMove();
    }
    await mouse("mouseUp", element, x === null ? null : x + dx, y === null ? null : y + dy);
    await nextFrame();
  }

  // Use the initial project after the renderer has loaded it. A new-project
  // click can switch away while the fixture is still importing into this ID.
  await wait("initial project ready", `!!${query(".edit-song:enabled")}`);
  const id = await wait("active project", active);
  const summary = () => call(id, "summary");
  assert.equal((await summary()).schema_version, "2.0");
  const { addedTrack: midiTrack, revision: midiRevision } = await call(id, "add", "Fixture keys", "gm.piano");
  const midi = await call(id, "edit", midiTrack, "apply", [{ op: "clip_create", start: 0, length: 4 }], midiRevision);
  const regionStart = 2;
  const imported = await importVocal(id, midi.revision, regionStart);
  assert.ok(imported, "imported synthetic vocal");
  const { track_id: trackId, region_id: regionId } = imported;
  const before = await summary();
  assert.equal(before.revision, imported.revision);
  assert.equal(await js(active), id);
  const vocalEdit = state => state.tracks.find(track => track.track_id === trackId)
    .audio_regions.find(region => region.region_id === regionId).vocal_edit ?? null;
  assert.equal(vocalEdit(before), null);
  await click(query(".pane-toggle"));
  await click(query(".studio-focus"));
  await wait("vocal entry", `${entry}?.getClientRects().length && !${entry}.disabled`);
  assert.deepEqual(await js(`[${entry}.dataset.trackId, ${entry}.dataset.regionId]`), [trackId, regionId]);
  assert.equal(await js(`document.querySelectorAll('[data-testid=vocal-edit-open]').length`), 1);

  // Observe the overlay's actual note drawings so pointer positions follow
  // canvas scaling, scrolling and reflow without copying its layout math.
  await js(`(() => {
    const prototype = CanvasRenderingContext2D.prototype;
    const { clearRect, roundRect } = prototype;
    const state = window.fixtureVocalCanvas = { boxes: [] };
    prototype.clearRect = function (...args) {
      if (this.canvas.dataset.testid === 'vocal-editor-canvas') state.boxes = [];
      return clearRect.apply(this, args);
    };
    prototype.roundRect = function (x, y, width, height, ...args) {
      if (this.canvas.dataset.testid === 'vocal-editor-canvas') {
        const { a, d, e, f } = this.getTransform();
        state.boxes.push({ x: x + e / a, y: y + f / d + height / 2, width, height });
      }
      return roundRect.call(this, x, y, width, height, ...args);
    };
    state.restore = () => {
      prototype.clearRect = clearRect;
      prototype.roundRect = roundRect;
      delete window.fixtureVocalCanvas;
    };
  })()`);

  try {
    win.focus();
    await click(entry);
    await wait("initial analysis and note bubbles", `${ready} && ${canvas}?.width > 0 && ${boxes}.length >= 3`);
    assert.equal(await js(`${play}.textContent.trim()`), "干声试听");
    assert.match(await js(`${play}.title`), /无伴奏/);
    const { result: analysis } = await wait("analysis receipt",
      () => calls.find(call => call.id === id && call.op === "vocalAnalyze"));
    assert.equal(analysis.sample_rate, sampleRate);
    assert.equal(analysis.total_frames, (wav.length - 44) / 2);
    const initialNoteCount = await js(`${boxes}.length`);
    const defaultStrength = Number(await js(`${hook("vocal-editor-strength")}.value`));
    assert.equal(defaultStrength, 0.8);
    await js(`window.fixtureVocalCanvas.canvas = ${canvas}`);

    let revision = before.revision;
    const edits = () => calls.filter(call => call.id === id && call.op === "edit");
    async function edit(action, operation, noteCount) {
      const previousRevision = revision;
      revision++;
      await wait(`${operation ?? action} at revision ${revision}`,
        `${historyAt(revision)} && ${ready} && ${boxes}.length === ${noteCount}`);
      assert.equal(await js(`${canvas} === window.fixtureVocalCanvas.canvas`), true);
      const receipt = edits().at(-1);
      assert.equal(edits().length, revision - before.revision);
      assert.deepEqual(receipt.args.slice(0, 2), [trackId, action]);
      assert.equal(receipt.args[3], previousRevision);
      assert.equal(receipt.result.revision, revision);
      if (operation) {
        assert.equal(receipt.args[2].region_id, regionId);
        assert.equal(receipt.args[2].patch.op, operation);
      }
      const state = await summary();
      assert.equal(state.revision, revision);
      if (operation) assert.deepEqual(receipt.result.vocal_edit, vocalEdit(state));
      return vocalEdit(state);
    }
    const noteBox = index => js(`${boxes}[${index}]`);
    async function selectNote(index) {
      const { x, y, width } = await noteBox(index);
      await gesture(canvas, x + width / 2, y);
    }
    const previews = () => calls.filter(call => call.id === id && call.op === "vocalDryPreview");
    await selectNote(0);
    await wait("selected note", `${hook("vocal-editor-note-bar")} && ${ready}`);
    let bubble = await noteBox(0);
    await gesture(canvas, bubble.x + bubble.width / 2, bubble.y, 0, -(bubble.height + 3),
      () => wait("drag preview", () => previews().find(call => call.args[0].vocal_edit)));
    const pitched = await edit("vocal_patch", "set", initialNoteCount);
    const [pitchNote] = pitched.note_overrides;
    assert.equal(pitchNote.pitch_shift_cents, 100);
    const pitchRevision = revision;

    bubble = await noteBox(0);
    await gesture(canvas, bubble.x + bubble.width - 2, bubble.y, 12);
    const warped = await edit("vocal_patch", "warp", initialNoteCount);
    assert.deepEqual(warped.note_overrides, pitched.note_overrides);
    assert.ok(warped.warp_anchors.some(anchor => anchor.src_frame === pitchNote.end_frame &&
      anchor.dst_frame > anchor.src_frame));
    const warpRevision = revision;

    await selectNote(0);
    await click(hook("vocal-editor-note-split"));
    const split = await edit("vocal_patch", "split", initialNoteCount + 1);
    const [splitFrame] = split.split_frames;
    assert.ok(pitchNote.start_frame < splitFrame && splitFrame < pitchNote.end_frame);
    const splitRevision = revision;
    await selectNote(0);
    await click(hook("vocal-editor-note-merge"));
    const merged = await edit("vocal_patch", "merge", initialNoteCount);
    assert.deepEqual(merged.merge_ranges, [{ start_frame: pitchNote.start_frame, end_frame: pitchNote.end_frame }]);
    assert.ok(!merged.split_frames?.length);
    const mergeRevision = revision;

    bubble = await noteBox(0);
    const seekX = bubble.x + bubble.width / 2;
    const abPreview = [];
    for (const bypass of [true, false]) {
      await gesture(canvas, seekX, 18);
      const startPosition = await js(`${playhead}.style.transform`);
      await click(toggle);
      await wait("A/B mode", `${toggle}.getAttribute('aria-pressed') === '${bypass}'`);
      assert.equal(await js(`${playhead}.style.transform`), startPosition, "A/B keeps the seek position");
      const previewIndex = previews().length;
      await gesture(play);
      const { args: [request], result } = await wait("A/B preview", () => previews()[previewIndex]);
      assert.deepEqual([request.track_id, request.region_id, request.bypass_edit ?? false], [trackId, regionId, bypass]);
      assert.equal(request.vocal_edit, undefined, "A/B uses the committed edit");
      assert.deepEqual([result.start_frame, result.end_frame, result.sample_rate],
        [request.start_frame, request.end_frame, sampleRate]);
      assert.ok(result.frames > 0);
      assert.equal(Buffer.from(result.wav_base64, "base64").toString("ascii", 0, 4), "RIFF");
      await wait("A/B playback reaches the end",
        `${play}.textContent.trim() === '干声试听' && ${playhead}.style.transform !== ${JSON.stringify(startPosition)}`);
      abPreview.push({ bypass, startFrame: result.start_frame, endFrame: result.end_frame, sha256: result.content_sha256 });
    }
    assert.ok(abPreview[0].startFrame > 0);
    assert.equal(abPreview[0].startFrame, abPreview[1].startFrame);
    assert.equal(abPreview[0].endFrame, abPreview[1].endFrame);
    assert.notEqual(abPreview[0].sha256, abPreview[1].sha256);
    assert.equal((await summary()).revision, mergeRevision);

    await click(query(".history-controls [aria-label=撤销]"));
    assert.deepEqual(await edit("undo", null, initialNoteCount + 1), split);
    const undoRevision = revision;
    await click(query(".history-controls [aria-label=重做]"));
    assert.deepEqual(await edit("redo", null, initialNoteCount), merged);
    const redoRevision = revision;
    await click(query('.playback-scope button:last-child'));
    await click(hook("vocal-editor-audition-in-arranger"));
    await wait("editor closed and Arranger restored", `!${editor} && !${canvas} && ${entry}?.getClientRects().length`);

    const grid = query('[aria-label="编曲网格"]');
    const saved = `JSON.parse(localStorage.getItem(${JSON.stringify(`arranger-${id}`)}) ?? '{}')`;
    await wait("vocal region and playhead focused", `${saved}.head === ${regionStart} && document.activeElement === ${grid}`);
    assert.deepEqual(await js(`${saved}.pick`), { explicit: true, track: trackId, region: regionId });
    assert.equal(await js(`${query('.playback-scope button:first-child')}.getAttribute('aria-pressed')`), "true");
    const transport = query(".transport-play");
    await js(`document.addEventListener('playing', event => {
      window.arrangerAuditionStart = event.target.currentTime;
    }, { capture: true, once: true })`);
    await click(transport);
    await wait("arranger playback starts", "Number.isFinite(window.arrangerAuditionStart)");
    const start = await js("window.arrangerAuditionStart");
    const region = before.tracks.find(track => track.track_id === trackId).audio_regions.find(item => item.region_id === regionId);
    assert.ok(Math.abs(start - region.position_samples / sampleRate) < 0.1);
    await click(transport);
    assert.equal((await summary()).revision, redoRevision);
    await js(`(() => {
      const target = ${grid};
      const bounds = target.getBoundingClientRect();
      const header = document.querySelector('.track-header .track-name').getBoundingClientRect();
      const zoom = JSON.parse(localStorage.getItem(${JSON.stringify(`arranger-${id}`)}) ?? '{}').zoom ?? 18;
      target.dispatchEvent(new MouseEvent('dblclick', { bubbles: true,
        clientX: bounds.left + zoom, clientY: header.top + header.height / 2 }));
    })()`);
    await wait("MIDI PianoRoll", `${query('[aria-label="音符网格"]')} && !${editor}`);
    await click(query('[aria-label="关闭钢琴卷帘"]'));

    const legacyDir = path.join(profile, "schema-1");
    mkdirSync(legacyDir);
    writeFileSync(path.join(legacyDir, "project.mproj.json"), readFileSync(
      path.resolve(__dirname, "../../../examples/knock-fate-showcase/project/project.mproj.json")));
    const legacyId = await withPicker(legacyDir, "openDirectory", async () => {
      await click(query(".open-project"));
      return wait("active legacy project", `${active} !== ${JSON.stringify(id)} && ${active}`);
    });
    const legacyBefore = await call(legacyId, "summary");
    assert.equal(legacyBefore.schema_version, "1.0");
    const legacyImport = await importVocal(legacyId, legacyBefore.revision);
    assert.ok(legacyImport, "imported the same synthetic vocal into Schema 1.0");
    assert.equal((await call(legacyId, "summary")).schema_version, "1.0");
    await wait("legacy audio track in Arranger", `${historyAt(legacyImport.revision)} &&
      document.querySelectorAll('.track-header').length === ${legacyBefore.tracks.length + 1}`);
    assert.equal(await js(`!${entry} && !${editor}`), true);

    return {
      scenario: "vocal-editor", schemaVersion: before.schema_version, sampleRate, entryVisible: true,
      editorOpened: true, defaultStrength, initialNoteCount, pitchEdited: true, timingWarped: true,
      noteSplit: true, notesMerged: true, abPreview, undoRestored: true, redoRestored: true,
      editorClosed: true, midiDoubleClick: true, schema1EntryHidden: true,
      revisions: { imported: before.revision, pitch: pitchRevision, warp: warpRevision, split: splitRevision,
        merge: mergeRevision, undo: undoRevision, redo: redoRevision },
    };
  } finally {
    await js("window.fixtureVocalCanvas.restore()");
  }
}

const vocalEditor = (process.env.DESKTOP_TEST_SCENARIO ?? process.env.SCENARIO) === "vocal-editor"
  ? observeVocalEditorIPC()
  : undefined;
const vocalComparison = process.env.DESKTOP_TEST_SCENARIO === "vocal-comparison" ? { requests: [] } : undefined;
if (vocalComparison) observeVocalEditorIPC(vocalComparison);
const vocalCapture = process.env.DESKTOP_TEST_SCENARIO === "vocal-capture"
  ? observeVocalCaptureHandlers()
  : undefined;

// Session.fetch has no workbench frame. Exercise Range and HEAD on the actual
// registered handler, and keep the window's media playback checks below.
let serveMedia;
if (process.env.DESKTOP_TEST_SCENARIO === "workbench") {
  app.whenReady().then(() => {
    const { protocol } = require("electron");
    const handle = protocol.handle;
    protocol.handle = function (scheme, handler) {
      if (scheme === "master-media") {
        serveMedia = handler;
        protocol.handle = handle;
      }
      return handle.call(this, scheme, handler);
    };
  });
}

writeFileSync(
  path.join(process.env.DESKTOP_TEST_PROFILE, "model-providers.json"),
  JSON.stringify({ activeProviderId: null, providers: [] }),
  { flag: "wx" },
);
app.setPath("userData", process.env.DESKTOP_TEST_PROFILE);
// The UI fixture asserts deterministic fallback chord boundaries.
process.env.HME_AMT_MODEL_DIR = path.join(process.env.DESKTOP_TEST_PROFILE, "offline-model-fixture");
process.env.HME_AMT_CACHE_DIR = path.join(process.env.DESKTOP_TEST_PROFILE, "stem-cache-fixture");

app.once("browser-window-created", (_event, win) => {
  const resizeWindow = (width, height) => {
    win.setPosition(0, 0);
    win.setContentSize(width, height);
  };
  resizeWindow(1360, 820);
  win.webContents.once("did-finish-load", async () => {
    try {
      const js = (code, userGesture = false) => win.webContents.executeJavaScript(code, userGesture).catch(error => { throw Error(code + '\n' + error.message); });
      if (manual) {
        await manual.capture({ app, win, js, resizeWindow });
        win.close();
        app.quit();
        return;
      }
      if (process.env.DESKTOP_TEST_SCENARIO === "audio-clip-editing") {
        await checkAudioClipEditing(js);
        win.close();
        app.quit();
        return;
      }
      if (vocalCapture || process.env.DESKTOP_TEST_SCENARIO === "vocal-worklet") {
        if (vocalCapture) await checkVocalCapture(win, js, vocalCapture);
        else await checkVocalWorklet(js);
        win.close();
        app.quit();
        return;
      }
      if (vocalEditor) {
        console.log(JSON.stringify(await checkVocalEditor(win, js, vocalEditor)));
        win.close();
        app.quit();
        return;
      }
      if (vocalComparison) {
        await checkVocalRetuneComparison(win, js, vocalComparison);
        win.close();
        app.quit();
        return;
      }
      assert.equal(
        await js("typeof require + '/' + typeof process"),
        "undefined/undefined",
      );
      const wait = async (expression, attempts = 300) => {
        for (let i = 0; i < attempts; i++) {
          if (await js(expression)) return;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw Error(
          "Timeout " + expression + " " + (await js("document.body.innerText")),
        );
      };
      const currentProject = "document.querySelector('main[data-project-id]')?.dataset.projectId";
      // did-finish-load precedes async workspace discovery. Never let it
      // select the temporary skills project that this fixture deletes.
      await wait(currentProject);
      const initialProject = await js(currentProject);
      const skills = await js(`(async () => {
        const api = window.desktop.skills;
        const id = crypto.randomUUID(), other = crypto.randomUUID();
        const skillId = "ipc-fixture-" + id;
        const input = { id: skillId, name: "IPC fixture", description: "Validate native skills IPC", body: "测试正文" };
        await api.saveUser(id, input);
        const detail = await api.get(id, skillId);
        const pinned = (await api.setProjectPinned(id, skillId, true)).find(skill => skill.id === skillId);
        const elsewhere = (await api.list(other)).find(skill => skill.id === skillId);
        const off = (await api.setMode(id, skillId, "off")).find(skill => skill.id === skillId);
        await api.deleteUser(id, skillId);
        const deleted = !(await api.list(id)).some(skill => skill.id === skillId);
        const legacy = [{ id: skillId, name: input.name, body: input.body, enabled: true }];
        const first = await api.migrateLegacy(id, legacy);
        const second = await api.migrateLegacy(id, legacy);
        await api.deleteUser(id, skillId);
        await window.desktop.initWorkspaceProject(id, "default");
        await window.desktop.deleteProject({ projectId: id, confirmDeleteProject: true });
        return { body: detail.body, pinned: pinned.projectPinned, elsewhere: elsewhere.projectPinned,
          mode: off.mode, deleted, migrated: [first.migrated, second.migrated],
          migratedMode: second.skills.find(skill => skill.id === skillId).mode };
      })()`);
      assert.deepEqual(skills, { body: "测试正文", pinned: true, elsewhere: false, mode: "off", deleted: true, migrated: [1, 0], migratedMode: "pinned" });
      assert.equal(await js(currentProject), initialProject);
      await js(`window.desktop.listThreads('${initialProject}')`);
      const currentThread = "document.querySelector('main[data-thread-id]')?.dataset.threadId";
      const threadState = (expression, project = currentProject) => `(async () => {
        const threads = await window.desktop.listThreads(${project});
        const state = threads.find(t => t.threadId === ${currentThread})?.state;
        return state && (${expression});
      })()`;
      const button = (label, root = "body") =>
        `Array.from(document.querySelector(${JSON.stringify(root)})?.querySelectorAll('button') ?? []).find(b =>
          b.textContent.trim() === ${JSON.stringify(label)} && b.getClientRects().length &&
          !b.matches(':disabled') && !b.closest('details:not([open]), [hidden]'))`;
      const click = async (label, root) => {
        await wait("!!" + button(label, root));
        await js(button(label, root) + ".click()");
      };
      const clickMore = async (label) => {
        await js("document.querySelector('.arranger .bar .bar-more-trigger')?.click()");
        await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
        await click(label, "#arranger-more-menu");
      };
      const inputValue = (selector, value) => js(`(() => {
        const input = document.querySelector(${JSON.stringify(selector)});
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      const checkSkillFilters = async (panel, item) => {
        const cards = `document.querySelectorAll(${JSON.stringify(`${panel} ${item}`)})`;
        const ids = `Array.from(${cards}, card => card.querySelector('.skill-id-tag').textContent)`;
        const search = `${panel} input[type=search]`;
        const filter = async (label) => {
          const chip = `Array.from(document.querySelectorAll(${JSON.stringify(`${panel} .skill-filter-chip`)}))
            .find(button => button.textContent === ${JSON.stringify(label)})`;
          await js(`${chip}.click()`);
          await wait(`${chip}.getAttribute('aria-pressed') === 'true'`);
        };
        const expectIds = expected => wait(`JSON.stringify(${ids}) === ${JSON.stringify(JSON.stringify(expected))}`);
        await filter("官方");
        await filter("曲风");
        await inputValue(search, "$CLASSICAL-PIANO");
        await expectIds(["$classical-piano"]);
        await filter("工艺");
        await expectIds([]);
        await inputValue(search, "$clean-mixing-spatial");
        await expectIds(["$clean-mixing-spatial"]);
        await filter("自定义");
        await expectIds([]);
        await inputValue(search, "");
        await filter("我的");
        await expectIds(["$audit-checklist"]);
        await inputValue(search, "核对低频平衡");
        await expectIds(["$audit-checklist"]);
        await filter("项目");
        await expectIds([]);
        await inputValue(search, "$project-filter-fixture");
        await expectIds(["$project-filter-fixture"]);
        await filter("已启用");
        await expectIds([]);
        await click("清空筛选");
        await wait(`${cards}.length >= 10 && document.querySelector(${JSON.stringify(search)}).value === ''`);
      };
      const gesture = async (
        selector,
        x,
        y,
        dx,
        dy,
        alt = false,
        count = 1,
        shift = false,
      ) => {
        const [left, top] = await js(
          "(()=>{const r=document.querySelector(" +
            JSON.stringify(selector) +
            ").getBoundingClientRect();return [r.left,r.top]})()",
        );
        const send = (type, a, b, mods = []) =>
          win.webContents.sendInputEvent({
            type,
            x: Math.round(left + a),
            y: Math.round(top + b),
            button: "left",
            clickCount: count,
            modifiers: [
              ...(alt ? ["alt"] : []),
              ...(shift ? ["shift"] : []),
              ...mods,
            ],
          });
        send("mouseMove", x, y);
        send("mouseDown", x, y);
        await new Promise((r) => setTimeout(r, 25));
        send("mouseMove", x + dx, y + dy, ["leftButtonDown"]);
        await new Promise((r) => setTimeout(r, 25));
        send("mouseUp", x + dx, y + dy);
      };
      const dir = path.join(__dirname, "../../build");
      mkdirSync(dir, { recursive: true });
      const screenshot = async (name) => {
        await js("new Promise(resolve => requestAnimationFrame(()=>requestAnimationFrame(resolve)))");
        const img = await win.webContents.capturePage();
        assert.ok(!img.isEmpty());
        writeFileSync(path.join(dir, name), img.toPNG());
      };
      await wait(
        "document.querySelectorAll('.empty .hero-logo').length === 1 && document.querySelector('.hero-logo').naturalWidth > 0",
      );
      assert.ok(app.hasSingleInstanceLock());
      assert.equal(await js("document.querySelector('.desktop-shell > .window-bar').getClientRects().length"), 0);
      assert.equal(await js("document.querySelectorAll('[aria-label=后退], [aria-label=前进]').length"), 0);
      if (offlineExample) {
        await offlineExample({ js, wait, click, resizeWindow, dir });
        const task = await js("document.querySelector('main[data-project-id]')?.dataset.projectId");
        await checkSong({ js, wait, inputValue, task });
        await offlineExample.checkRestyle({ js, wait, click, task });
        win.close();
        app.quit();
        return;
      }
      assert.deepEqual(await js("[desktop.showOfflineExample, document.querySelectorAll('.open-example').length]"), [false, 0]);
      if (process.env.DESKTOP_TEST_SCENARIO === "batch8") {
        await require("./batch8.cjs")({ win, js, wait, click, inputValue, resizeWindow, dir, inspectChannel });
        win.close();
        app.quit();
        return;
      }
      const sameProfile = `--user-data-dir=${app.getPath("userData")}`;
      const sameApp = path.join(__dirname, "../..");
      const launchAgain = [
        ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
        sameProfile,
        sameApp,
      ];
      if (process.env.MUSIC_SINGLE_ELECTRON === "1") {
        assert.equal(app.emit("second-instance", {}, launchAgain, process.cwd(), {}), true);
      } else await Promise.all([
        onceEvent(app, "second-instance", { signal: AbortSignal.timeout(10000) }),
        promisify(execFile)(process.execPath, launchAgain, { timeout: 10000 }),
      ]);
      assert.deepEqual(BrowserWindow.getAllWindows(), [win]);
      assert.equal(await js("!!document.querySelector('.studio')"),false);
      const sidebar = "#project-sidebar:not([hidden])";
      const toggleSidebar = () => js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'b',ctrlKey:true,cancelable:true}))");
      const studioToggle = () => js("document.querySelector('.pane-toggle').click()");
      await wait(`!!document.querySelector('${sidebar}')`);
      assert.deepEqual(await js(`Array.from(document.querySelectorAll('${sidebar} .sidebar-actions:first-child button'), b => b.textContent.trim())`),
        ["新建工程", "打开工程", "搜索对话"]);
      assert.deepEqual(await js(`Array.from(document.querySelectorAll('${sidebar} .sidebar-footer button'), b => b.textContent.trim())`),
        ["音色库", "设置"]);
      assert.equal(await js("document.querySelectorAll('nav[aria-label=项目导航]').length"), 1);
      await js("document.querySelector('[aria-label=配置模型]').click()");
      await wait("!!document.querySelector('dialog.provider-page[open] input[aria-label=供应商名称]') && !document.querySelector('[aria-label=供应商预设]')");
      await js("document.querySelector('[aria-label=关闭模型设置]').click()");
      await studioToggle();
      await wait("!!document.querySelector('.arranger')");
      assert.ok(
        await js(
          "!!document.querySelector('.studio .arranger') && !!document.querySelector('.work textarea')",
        ),
      );
      assert.equal(
        await js(
          "(()=>{const e=new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true,isComposing:true});document.querySelector('textarea').dispatchEvent(e);return e.defaultPrevented})()",
        ),
        false,
      );
      const splitter = "document.querySelector('[role=separator][aria-label=调整编曲台宽度]')";
      const initialWidth = await js(`Number(${splitter}.getAttribute('aria-valuenow'))`);
      const minWidth = await js(`Number(${splitter}.getAttribute('aria-valuemin'))`);
      const maxWidth = await js(`Number(${splitter}.getAttribute('aria-valuemax'))`);
      await toggleSidebar();
      await wait(`document.querySelector('#project-sidebar').hidden && Number(${splitter}.getAttribute('aria-valuemax')) > ${maxWidth}`);
      await toggleSidebar();
      await wait(`document.querySelector('${sidebar}') && Number(${splitter}.getAttribute('aria-valuenow')) === ${initialWidth}`);

      const stepKey = initialWidth < maxWidth ? "ArrowLeft" : "ArrowRight";
      const steppedWidth = stepKey === "ArrowLeft"
        ? Math.min(maxWidth, initialWidth + 32)
        : Math.max(minWidth, initialWidth - 32);
      await js(`${splitter}.focus(); ${splitter}.dispatchEvent(new KeyboardEvent('keydown', { key:${JSON.stringify(stepKey)}, bubbles:true, cancelable:true }))`);
      await wait(`Number(${splitter}.getAttribute('aria-valuenow')) === ${steppedWidth}`);
      await js(`${splitter}.dispatchEvent(new MouseEvent('dblclick', { bubbles:true }))`);
      await wait(`Number(${splitter}.getAttribute('aria-valuenow')) === ${initialWidth}`);
      await click("专注编曲");
      await wait("getComputedStyle(document.querySelector('.work')).display === 'none' && !!document.querySelector('.studio .arranger')");
      await click("返回并排");
      await wait("document.querySelector('main').dataset.workspaceView === 'split'");
      resizeWindow(850, 690);
      await wait("innerWidth === 850 && document.querySelector('main').dataset.workspaceView === 'studio'");
      await js("document.querySelector('.pane-toggle[aria-label=返回对话]').click()");
      await wait("getComputedStyle(document.querySelector('.studio')).display === 'none' && document.activeElement === document.querySelector('.work textarea')");
      await click("编曲台");
      await wait("document.querySelector('main').dataset.workspaceView === 'studio'");
      resizeWindow(1360, 820);
      await wait("innerWidth > 950 && document.querySelector('main').dataset.workspaceView === 'split'");
      await js("document.querySelector('[title=编曲时间线]').click()");await wait("!document.querySelector('.studio')");
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'E',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}))");
      await wait("document.querySelector('main').dataset.workspaceView === 'split'");
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'E',ctrlKey:true,shiftKey:true,bubbles:true,cancelable:true}))");
      await wait("!document.querySelector('.studio')");
      const docked = "(()=>{const f=document.querySelector('.work>form').getBoundingClientRect(),w=document.querySelector('.work').getBoundingClientRect();return Math.abs(w.bottom-f.bottom-17)<2 && Math.abs((f.left+f.right-w.left-w.right)/2)<2})()";
      await wait(docked);
      assert.ok(await js("!document.querySelector('.composer-project')"));
      assert.ok(await js(`(() => {
        const article = document.querySelector('.work article').getBoundingClientRect();
        const empty = document.querySelector('.empty').getBoundingClientRect();
        return Math.abs((article.top + article.bottom - empty.top - empty.bottom) / 2) < 2;
      })()`));
      const switchMode = async (mode, capture = false) => {
        await gesture(".assistant-mode",7,10,0,0);
        await wait("document.querySelector('.assistant-mode select').matches(':open')");
        await wait("(()=>{const r=document.querySelector('.assistant-mode option:last-child').getBoundingClientRect(),b=document.querySelector('.assistant-mode').getBoundingClientRect();return r.height>0 && r.bottom<=b.top && r.top>=0})()");
        if(capture) await screenshot("desktop-permission-picker.png");
        await gesture(".assistant-mode option[value="+mode+"]",30,10,0,0);
        await wait("document.querySelector('.creation-mode').value==="+JSON.stringify(mode)+" && !document.querySelector('.assistant-mode select:open')");
      };
      await gesture(".assistant-mode span",2,7,52,0);
      assert.equal(await js("window.getSelection().toString()"),"");
      if (await js("!!document.querySelector('.assistant-mode select:open')")) {
        win.webContents.sendInputEvent({type:"keyDown",keyCode:"Escape"});win.webContents.sendInputEvent({type:"keyUp",keyCode:"Escape"});
        await wait("!document.querySelector('.assistant-mode select:open')");
      }
      await switchMode("ask", true);await switchMode("direct");
      assert.deepEqual(await js("Array.from(document.querySelector('.creation-mode').options, option => option.textContent)"),
        ["自由创作", "引导追问", "仅建议"]);
      const assets = '.composer-assets [aria-label="现场资产"]';
      await wait(`document.querySelector('${assets}')?.children.length === 5 &&
        !document.querySelector('${assets}').textContent.includes('未核对')`);
      assert.deepEqual(await js(`Array.from(document.querySelector('${assets}').children, item => item.textContent.split(' ')[0])`),
        ["参考", "已学曲风", "待选录音", "音源", "候选"]);
      const catalog = "details.capability-catalog";
      assert.equal(await js(`document.querySelector('${catalog}').open`), false);
      await js(`document.querySelector('${catalog} > summary').click()`);
      await wait(`document.querySelector('${catalog}[open]') && ${docked}`);
      const composer = "document.querySelector('.work > form > textarea')";
      const editComposer = value => js(`(() => {
        const input = ${composer};
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, ${JSON.stringify(value)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await editComposer("让低频留点空间。");
      await click("候选混音", catalog);
      await wait(`${composer}.value.startsWith('让低频留点空间。') && ${composer}.value.includes('A/B 对比') && document.activeElement === ${composer}`);
      await editComposer("我想先听听处理前后的人声。");
      await wait(`${composer}.value === '我想先听听处理前后的人声。' && !document.querySelector('.user-turn')`);
      assert.equal(await js(`document.querySelector('${catalog}').open`), false);
      await editComposer("");
      await screenshot("desktop-new-chat.png");
      await js("document.querySelector('.thread-row .thread-menu summary').click()");
      await click("置顶");
      await wait("document.querySelectorAll('.pinned-list .task-link').length===1 && !document.querySelector('.project-folder .task-link')");
      await js("document.querySelector('.pinned-list .thread-menu summary').click()");
      await click("取消置顶");
      await wait("!!document.querySelector('.project-folder .task-link')");
      await toggleSidebar();
      await wait("document.querySelector('#project-sidebar').hidden && document.activeElement.getAttribute('aria-controls') === 'project-sidebar'");
      await toggleSidebar();
      await wait(`document.querySelector('${sidebar}')?.contains(document.activeElement)`);
      await js("document.querySelector('[aria-label=添加到对话]').click()");
      await wait("!!document.querySelector('#composer-tools:popover-open')");
      assert.deepEqual(await js(`Array.from(document.querySelectorAll(
        '#composer-tools [aria-labelledby=composer-other-functions] button'), button => button.textContent.trim())`),
      ["借鉴风格写新歌", "保留旋律换风格", "参考音频扒谱与分析", "人声录制与精修"]);
      assert.equal(await js("document.querySelector('.work footer .assistant-mode')?.querySelector('select')?.getAttribute('aria-label')"),
        "对话模式");
      assert.equal(await js("document.querySelector('.skill-trigger')?.closest('#composer-tools')"), null);
      win.webContents.sendInputEvent({type:"keyDown",keyCode:"Escape"});
      win.webContents.sendInputEvent({type:"keyUp",keyCode:"Escape"});
      await wait("!document.querySelector('#composer-tools:popover-open')");
      await js("document.querySelector('[title=编曲时间线]').click()");
      await click("设置", sidebar + " .sidebar-footer");
      const openMoreSettings = async () => {
        const more = "document.querySelector('.settings-pane details:has(.ptc-setting) > summary')";
        await wait(more + "?.textContent === '更多设置'");
        await js(more + ".click()");
      };
      const ptcSwitch = "document.querySelector('.settings-pane details[open] .ptc-setting input[role=switch]')";
      await openMoreSettings();
      await wait(ptcSwitch+"?.checked === true");
      await screenshot("desktop-settings-ptc.png");
      await js(ptcSwitch+".click()");await wait("localStorage.getItem('music-ptc')==='false'");
      const notificationSwitches = [
        ["任务完成提示音", "music-notify-sound"],
        ["窗口失焦时系统通知", "music-notify-desktop"],
      ].map(([label, key]) => [
        `Array.from(document.querySelectorAll('.notification-settings label'))
          .find(label => label.textContent.trim() === ${JSON.stringify(label)})?.querySelector('input[role=switch]')`,
        key,
      ]);
      for (const [control, key] of notificationSwitches) {
        await wait(`${control}?.checked === true`);
        await js(`${control}.click()`);
        await wait(`localStorage.getItem(${JSON.stringify(key)}) === 'false'`);
      }
      const ptcReload = new Promise(resolve=>win.webContents.once("did-finish-load",resolve));win.webContents.reload();await ptcReload;
      await click("设置", sidebar + " .sidebar-footer");
      await openMoreSettings();
      await wait(ptcSwitch+"?.checked === false");
      for (const [control] of notificationSwitches) await wait(`${control}?.checked === false`);
      const settingsBounds = () => js("(()=>{const {width,height}=document.querySelector('.model-settings').getBoundingClientRect();return [width,height]})()");
      const dialogSize = await settingsBounds();
      assert.ok(await js("document.querySelector('.settings-sections').getBoundingClientRect().right<=document.querySelector('.settings-pane').getBoundingClientRect().left"));
      const styleSelector =
        "document.querySelector('.settings-pane select.style-trigger[aria-label=回复风格]')";
      assert.equal(await js(styleSelector + ".value"), "producer");
      assert.deepEqual(
        await js(
          "Array.from(" + styleSelector + ".options, option => option.value)",
        ),
        ["producer", "detailed", "creative", "concise"],
      );
      await js(
        "(()=>{const select=" +
          styleSelector +
          ";select.value='detailed';select.dispatchEvent(new Event('change',{bubbles:true}));})()",
      );
      await wait("localStorage.getItem('music-reply-style')==='detailed'");
      assert.equal(await js(styleSelector + ".value"), "detailed");
      assert.match(await js(styleSelector + ".title"), /分段解析乐理/);
      const auditionTask = await js("document.querySelector('main[data-project-id]')?.dataset.projectId");
      registerPreviewFixtures(path.join(process.env.DESKTOP_TEST_PROFILE, "tasks", auditionTask), path.join(dir, "runtime"));
      await click("音源库");
      await wait("document.querySelector('.settings-pane .resource-row')?.innerText.includes('SF2')");
      assert.deepEqual(await settingsBounds(), dialogSize);
      await checkThemeColors(js, wait, click);
      // Switching back from appearance remounts the library before its IPC load completes.
      await wait(`document.querySelector('.sound-library-settings [aria-label^="试听音源"]:enabled')`);
      await js("document.querySelector('.sound-library-settings [aria-label^=\"试听音源\"]').click()");
      await click("播放试听");
      await wait("document.querySelector('.model-settings[open] .settings-sound-audition audio')?.readyState >= 2");
      assert.equal(await js("!!document.querySelector('.sound-browser')"), false);
      await click("停止试听");
      await wait("!document.querySelector('.settings-sound-audition audio')");
      assert.equal(await js("document.querySelector('.sound-format-notes').open"), false);
      for (const name of ["Fixture SF2", "Fixture SFZ", "Fixture Kit"]) {
        const auditionButton = `document.querySelector('[aria-label="试听音源 ${name}"]')`;
        await wait(auditionButton);
        await js(`${auditionButton}.click()`);
        await click("播放试听");
        await wait("document.querySelector('.model-settings[open] .settings-sound-audition audio')?.currentTime > 0");
      }
      await click("停止试听");
      const fixtureDialog = require("electron").dialog;
      const originalSoundPicker = fixtureDialog.showOpenDialog;
      const invalidSound = path.join(process.env.DESKTOP_TEST_PROFILE, "not-a-soundfont.txt");
      writeFileSync(invalidSound, "not an sf2 file");
      try {
        fixtureDialog.showOpenDialog = async (_window, options) => {
          assert.ok(options.properties.includes("multiSelections"));
          return { canceled: false, filePaths: [path.join(dir, "runtime", "FluidR3_GM.sf2"), invalidSound] };
        };
        await click("添加 SF2 / SFZ / WAV / FLAC…");
        await wait("document.querySelector('.sound-library-settings [role=alert]')?.textContent.includes('not-a-soundfont.txt')");
        await js("document.querySelector('[aria-label=\"删除音源 FluidR3_GM\"]').click()");
        await click("确认删除");
        await wait("![...document.querySelectorAll('.sound-resource-card strong')].some(e=>e.textContent==='FluidR3_GM')");
      } finally {
        fixtureDialog.showOpenDialog = originalSoundPicker;
      }
      await click("精选索引");
      await wait("document.querySelectorAll('.sound-resource-card').length===28");
      assert.deepEqual(await settingsBounds(), dialogSize);
      assert.match(await js("document.querySelector('.sound-library-settings').innerText"), /TimGM6mb[\s\S]*GeneralUser GS/);
      const chooseCategory = value => js(`(()=>{const e=document.querySelector('[aria-label=筛选音源类别]');e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('change',{bubbles:true}));})()`);
      await chooseCategory("原声鼓组");
      await wait("document.querySelectorAll('.sound-resource-card').length===3");
      await chooseCategory("管弦乐");
      await wait("document.querySelectorAll('.sound-resource-card').length===3");
      await chooseCategory("电子合成");
      await wait("document.querySelectorAll('.sound-resource-card').length===10");
      assert.match(await js("document.querySelector('.sound-library-settings').innerText"), /VCSL 现代舞曲钢琴[\s\S]*下载并配置/);
      await chooseCategory("");
      await wait("document.querySelectorAll('.sound-resource-card').length===28");
      if (process.env.MUSIC_DESKTOP_TEST_DOWNLOAD === "1") {
        const name = "FreePats · 卡林巴";
        const card = `[...document.querySelectorAll('.sound-resource-card')].find(card=>card.querySelector('strong').textContent===${JSON.stringify(name)})`;
        await wait(`${card}?.querySelector('button.settings-primary:enabled')`);
        await js(`${card}.querySelector('button.settings-primary').click()`);
        await wait(`${card}?.querySelector('.settings-card-title span')?.textContent==='已安装' || !!document.querySelector('.sound-library-settings [role=alert]')`, 1900);
        assert.equal(await js(`${card}.querySelector('.settings-card-title span')?.textContent`),
          "已安装", await js("document.querySelector('.sound-library-settings [role=alert]')?.textContent"));
        await js(`${card}.querySelector('[aria-label="试听音源 ${name}"]').click()`);
        await click("播放试听");
        await wait("document.querySelector('.model-settings[open] .settings-sound-audition audio')?.readyState >= 2");
        await js("[...document.querySelectorAll('.sound-library-tabs button')].find(b=>b.textContent.startsWith('本地音源')).click()");
        assert.equal(await js("!!document.querySelector('.settings-sound-audition audio')"), false);
        await wait(`${card}?.textContent.includes('索引下载')`);
        await js(`document.querySelector('[aria-label="删除音源 ${name}"]').click()`);
        await click("确认删除");
        await wait(`!${card}`);
      }
      await js(`window.desktop.saveProjectSkill(${JSON.stringify(auditionTask)}, {
        id: 'project-filter-fixture', name: '项目筛选演示', description: '测试项目技能来源',
        category: 'custom', body: '项目技能正文',
      })`);
      await js("[...document.querySelectorAll('.model-settings .settings-sections button')].find(b=>b.textContent==='技能').click()");
      await wait("document.querySelectorAll(\"[aria-label='官方精选库'] .skill-card\").length >= 8");
      await click("新建技能");
      await js(`(()=>{const d=document.querySelector('.skill-editor'),set=(el,cls,value)=>{Object.getOwnPropertyDescriptor(cls.prototype,'value').set.call(el,value);el.dispatchEvent(new Event('input',{bubbles:true}))};const inputs=d.querySelectorAll('input[type=text],input:not([type])');set(inputs[0],HTMLInputElement,'审听清单');set(inputs[1],HTMLInputElement,'audit-checklist');set(inputs[2],HTMLInputElement,'核对低频平衡');set(d.querySelector('textarea'),HTMLTextAreaElement,'注意贝斯与底鼓的平衡')})()`);
      await click("保存技能");
      await wait("document.querySelector(\"[aria-label='我的技能'] .skill-card\")?.textContent.includes('审听清单')");
      await checkSkillFilters(".model-settings[open] .settings-pane", ".skill-card");
      assert.deepEqual(await settingsBounds(), dialogSize);
      await screenshot("desktop-settings-skills.png");
      await js("document.querySelector('[aria-label=关闭模型设置]').click()");
      await js("document.querySelector('.skill-trigger').click()");
      await wait("!!document.querySelector('.skill-panel:popover-open')");
      await checkSkillFilters(".skill-panel:popover-open", ".skill-panel-item");
      await js("[...document.querySelectorAll('.skill-panel-item')].find(item=>item.textContent.includes('审听清单')).querySelector('input[type=checkbox]').click()");
      await wait("document.querySelector('.skill-pin-count')?.textContent === '1'");
      await js("document.querySelector('.skill-panel').hidePopover()");
      const createProject = async (name) => {
        await js(`document.querySelector('${sidebar} button[aria-label=新建分组]').click()`);
        await js(`(()=>{const e=document.querySelector('.new-project-dialog input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,${JSON.stringify(name)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        const before = await js(currentProject);
        await click("创建分组");
        await wait("!document.querySelector('.new-project-dialog[open]')");
        const trigger = `document.querySelector('[aria-label=' + CSS.escape(${JSON.stringify(name + " · 新建曲目")}) + ']')`;
        await wait(`!!${trigger} && !${trigger}.disabled`);
        await js(`${trigger}.click()`);
        await wait(`${currentProject} !== ${JSON.stringify(before)}`);
      };
      const draft = async (value) =>
        js(
          "(()=>{const t=document.querySelector('textarea');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(t," +
            JSON.stringify(value) +
            ");t.setSelectionRange(t.value.length,t.value.length);t.dispatchEvent(new Event('input',{bubbles:true}));})()",
        );
      await draft("$classic");
      await wait("document.querySelector('.skill-mention-menu [role=option]')?.textContent.includes('$classical-piano')");
      await js("document.querySelector('.work textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
      await wait("document.querySelector('.work textarea').value === '$classical-piano '");
      await draft("保留草稿");
      await wait("document.querySelector('.work textarea').value === '保留草稿' && !document.querySelector('.composer-hint')");
      await js("document.querySelector('.work textarea').focus()");
      if (process.platform === "darwin") {
        win.webContents.selectAll();
      } else {
        win.webContents.sendInputEvent({type:"keyDown",keyCode:"A",modifiers:["control"]});
        win.webContents.sendInputEvent({type:"keyUp",keyCode:"A",modifiers:["control"]});
      }
      await wait("(()=>{const t=document.querySelector('.work textarea');return t.value.slice(t.selectionStart,t.selectionEnd)==='保留草稿'})()");
      await js("document.querySelector('[aria-label=发送]').click()");
      await wait(
        "document.querySelector('form [role=status]')?.textContent.includes('配置模型')",
      );
      assert.equal(
        await js("document.querySelector('textarea').value"),
        "保留草稿",
      );
      await click("打开模型设置");
      await wait("!!document.querySelector('dialog[open]')");
      await click("添加供应商");
      const providerPage = "dialog.provider-page[open]";
      const advanced = providerPage + " .provider-advanced";
      const formInput = label => `(document.querySelector('${providerPage} [aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']') || [...document.querySelectorAll('${providerPage} label')].find(l =>
        l.textContent.replace(/\\*/g, '').trim() === ${JSON.stringify(label)})?.querySelector('input'))`;
      const editValue = (selector, value) => js(`(() => {
        const field = ${selector};
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(value)});
        field.dispatchEvent(new Event('input', {bubbles: true}));
      })()`);
      await wait(`!!document.querySelector('${providerPage} [aria-label=供应商名称]') &&
        !document.querySelector('${providerPage} [aria-label=供应商预设]') &&
        document.querySelector('${advanced}').open === false`);
      assert.deepEqual(await settingsBounds(), dialogSize);
      assert.equal(await js(formInput("上下文窗口（tokens）") + ".value"), "128000");
      assert.deepEqual(await js(`(({ value, placeholder }) => [value, placeholder])(${formInput("用户配置上限（tokens）")})`), ["", "自动（未知模型默认 8192）"]);
      await screenshot("desktop-provider-presets.png");
      await js(`(() => { const s = document.querySelector('${providerPage} select[aria-label=接口协议]'); s.value = 'anthropic-messages'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
      assert.equal(await js(`document.querySelector('${providerPage} select[aria-label=接口协议]').value`), "anthropic-messages");
      let streamTurns = 0;
      let advicePrompt, desktopProgramResult;
      let finishReply, replyHeld, finishAfterReload, finishSteered;
      const requests = [], modelCalls=[], ptcCatalogs=[], temperatures=[];
      const currentDirectives = messages => messages.map(wireText).findLast(text => text.includes("\n\n本轮指令（来自编辑器）"));
      const snapshotFor = messages => JSON.parse(messages.map(wireText)
        .findLast(text => text.startsWith("工程快照（来自编辑器）")).split("\n")[1]);
      const held = new Promise((resolve) => {
        replyHeld = resolve;
      });
      let inspectionTrack;
      const providerServer = require("node:http").createServer(
        async (req, res) => {
          let raw = "";
          for await (const chunk of req) raw += chunk;
          const body = raw ? JSON.parse(raw) : undefined;
          const hostRequest = body?.stream && /宿主确认测试（(曲风库|融合)）/.exec(wireText(body.messages.at(-1)));
          if (hostRequest) {
            const hostAction = hostRequest[1] === "曲风库" ? { kind: "style", params: { operation: "list" } } :
              { kind: "blend", params: { styleIds: ["pop", "jazz", "rock"] } };
            const delta = { role: "assistant", content: JSON.stringify({ hostAction }) };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
            return;
          }
          if (body?.stream && (body.messages.at(-1)?.tool_call_id === "late-midi-page" ||
              JSON.stringify(body.messages.at(-1)).includes("查看远处的 MIDI 音符"))) {
            const done = body.messages.at(-1).tool_call_id === "late-midi-page";
            const delta = done ? {role:"assistant",content:"远处的音符已读取。"} :
              {role:"assistant",tool_calls:[{index:0,id:"late-midi-page",type:"function",
                function:{name:"music_inspect", arguments:JSON.stringify({
                  view:"midi_events",track_id:inspectionTrack,start_beat:448,end_beat:456,
                })}}]};
            res.writeHead(200,{"content-type":"text/event-stream"});
            res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:done?"stop":"tool_calls"}]})+"\n\ndata: [DONE]\n\n");
            return;
          }
          if (body?.stream && (body.messages.at(-1)?.tool_call_id==="desktop-ptc" || JSON.stringify(body.messages.at(-1)).includes("PTC桌面运行测试"))) {
            const last=body.messages.at(-1), isResult=last.tool_call_id==="desktop-ptc";
            if(isResult) desktopProgramResult=JSON.parse(last.content);
            const delta=isResult?{role:"assistant",content:"桌面测试完成"}:{role:"assistant",tool_calls:[{index:0,id:"desktop-ptc",type:"function",
              function:{name:"music_program",arguments:JSON.stringify({code:"return call('music_inspect',{view:'summary'}).tracks.length"})}}]};
            res.writeHead(200,{"content-type":"text/event-stream"});
            res.end("data: "+JSON.stringify({choices:[{index:0,delta,finish_reason:isResult?"stop":"tool_calls"}]})+"\n\ndata: [DONE]\n\n");return;
          }
          if (body?.stream && JSON.stringify(body.messages.at(-1)).includes("单独发送的新消息")) {
            advicePrompt = currentDirectives(body.messages);
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: "新消息单独完成" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
            return;
          }
          if (body?.stream && JSON.stringify(body.messages.at(-1)).includes("生成期间刷新窗口")) {
            const delta = { role: "assistant", tool_calls: [{ index: 0, id: "reload-inspect", type: "function",
              function: { name: "music_inspect", arguments: '{"view":"summary"}' } }] };
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end("data: " + JSON.stringify({ choices: [{ index: 0, delta, finish_reason: "tool_calls" }] }) + "\n\ndata: [DONE]\n\n");
            return;
          }
          if (body?.stream) {
            ptcCatalogs.push(body.tools?.some(t=>t.function.name==="music_program"));
            requests.push(body.messages); modelCalls.push([body.model,body.reasoning_effort]);
            temperatures.push(body.temperature);
            if (streamTurns === 10 && JSON.stringify(body.messages.at(-1)).includes("验证失败入口")) {
              streamTurns++;
              res.writeHead(401, { "content-type": "application/json" });
              res.end(JSON.stringify({ error: { message: "fixture credential failure" } }));
              return;
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            const chunk = (delta, finish_reason = null) =>
              res.write(
                "data: " +
                  JSON.stringify({
                    id: "local",
                    object: "chat.completion.chunk",
                    created: 1,
                    model: "studio-local",
                    choices: [{ index: 0, delta, finish_reason }],
                  }) +
                  "\n\n",
              );
            if (++streamTurns === 1) {
              chunk({
                role: "assistant",
                reasoning_content: "先检查当前工程。",
              });
              chunk(
                {
                  tool_calls: [
                    {
                      index: 0,
                      id: "inspect-1",
                      type: "function",
                      function: {
                        name: "music_inspect",
                        arguments: '{"view":"summary"}',
                      },
                    },
                  ],
                },
                "tool_calls",
              );
            } else if (streamTurns === 2) {
              res.flushHeaders();
              await new Promise((resolve) => {
                finishReply = resolve;
                replyHeld();
              });
              chunk({ role: "assistant", content: "工程检查完成。" }, "stop");
            } else if (streamTurns === 15) {
              chunk({ role: "assistant", tool_calls: [{ index: 0, id: "create-once-ui", type: "function",
                function: { name: "music_arrange", arguments: JSON.stringify({ action: "create_track", kind: "midi", name: "补存测试轨" }) } }] }, "tool_calls");
            } else if (streamTurns === 17) {
              chunk({ role: "assistant", content: "刷新期间" });
              await new Promise(resolve => { finishAfterReload = resolve; });
              chunk({ content: "已完成" }, "stop");
            } else if ([5, 7, 13].includes(streamTurns)) {
              chunk({ role: "assistant", reasoning_content: "准备继续。" });
              chunk({ content: "暂停前的部分文字。" });
              if (streamTurns === 7) {
                await new Promise(r => { finishSteered = r; });
                chunk({ content: "原计划结束" }, "stop");
              } else return;
            } else {
              chunk(
                { role: "assistant", content: "并行回复 " + streamTurns +
                    (streamTurns === 6 ? "\n\n" + Array.from({ length: 14 }, (_, n) => "续作核对项 " + (n + 1)).join("\n\n") : "") },
                "stop",
              );
            }
            res.end("data: [DONE]\n\n");
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify(
              req.url.endsWith("/models")
                ? { data: [{ id: "studio-local" }, {id:"gpt-6.2-sol"}] }
                : { choices: [] },
            ),
          );
        },
      );
      await new Promise((resolve) =>
        providerServer.listen(0, "127.0.0.1", resolve),
      );
      try {
        const returnToProviders = () => js("document.querySelector('[aria-label=返回供应商列表]').click()");
        await editValue(formInput("供应商名称"), "工作连接");
        await returnToProviders();
        await click("继续编辑", ".settings-guard[open]");
        assert.equal(await js(formInput("供应商名称") + ".value"), "工作连接");
        await returnToProviders();
        await click("放弃修改并离开", ".settings-guard[open]");
        await click("添加供应商");
        await editValue(formInput("供应商名称"), "Ollama");
        await editValue(formInput("Base URL"), "http://127.0.0.1:" + providerServer.address().port + "/v1");
        await js(`document.querySelector('${advanced} summary').click()`);
        await js("(()=>{const s=document.querySelector('[aria-label=全局代理]');s.value='direct';s.dispatchEvent(new Event('change',{bubbles:true}))})()");
        await js(`document.querySelector('${advanced} summary').click()`);
        await wait(`!document.querySelector('${advanced}').open`);
        await js(`document.querySelector('${advanced} summary').click()`);
        assert.equal(await js("document.querySelector('[aria-label=全局代理]').value"), "direct");
        await click("获取模型列表", providerPage);
        await click("studio-local", providerPage);
        await click("参数", providerPage);
        await js("(()=>{const e=[...document.querySelectorAll('.provider-model-parameters label')].find(l=>l.textContent==='采样温度').querySelector('input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'0.35');e.dispatchEvent(new Event('input',{bubbles:true}));})()");
        await click("测试连接", providerPage);
        await wait(
          "document.querySelector('dialog.provider-page[open] > output')?.textContent === '连接成功'",
        );
        await click("编辑连接 JSON", advanced + "[open]");
        const setRaw = value => js(`(()=>{const e=document.querySelector('[aria-label="连接配置 JSON"]');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event('input',{bubbles:true}))})()`);
        const config=JSON.parse(await js("document.querySelector('.config-json textarea').value"));
        assert.equal(config.apiKey,undefined);
        await setRaw("{");await click("应用配置");await wait("!!document.querySelector('.config-json [role=alert]')");
        await setRaw(JSON.stringify({...config,notes:"本地编曲模型"}));await click("应用配置");await wait("!document.querySelector('.config-json textarea')");
        resizeWindow(700,520);
        await wait("innerWidth===700");
        assert.ok(await js("(()=>{const r=document.querySelector('.provider-footer .settings-primary').getBoundingClientRect();const pane=document.querySelector('.provider-body');return r.right<=innerWidth&&r.bottom<=innerHeight&&pane.scrollHeight>pane.clientHeight&&document.documentElement.scrollWidth<=innerWidth})()"));
        resizeWindow(1360,820);
        await wait("innerWidth>950");
        assert.deepEqual(await settingsBounds(), dialogSize);
        await screenshot("desktop-provider-form.png");
        await click("添加", providerPage + " .provider-footer");
        await wait("!document.querySelector('dialog.provider-page') && document.querySelector('.provider-card .provider-note')?.textContent==='本地编曲模型'");
        await wait(
          "document.querySelector('.model-trigger').textContent.includes('studio-local · 自动')",
        );
        const settingsCard = name => `[...document.querySelectorAll('.provider-card')].find(card=>card.querySelector('strong').textContent===${JSON.stringify(name)})`;
        await click("添加供应商");
        await editValue(formInput("供应商名称"), "备用连接");
        await editValue(formInput("Base URL"), "http://127.0.0.1:" + providerServer.address().port + "/v1");
        await editValue(formInput("Model ID"), "spare-model");
        await click("添加", providerPage + " .provider-footer");
        await wait("document.querySelector('.model-trigger').textContent.includes('studio-local')");
        const standby = settingsCard("备用连接");
        const original = settingsCard("Ollama");
        await wait(`!!${standby}`);
        const providerSearch = "document.querySelector('[aria-label=搜索模型供应商]')";
        await editValue(providerSearch, "spare-model");
        await wait("document.querySelectorAll('.provider-card').length===1");
        await click("用于此对话");
        await wait("document.querySelector('.model-trigger').textContent.includes('spare-model')");
        await editValue(providerSearch, "");
        await js(`${standby}.querySelector('summary').click()`);
        await click("设为新对话默认");
        await wait(`${standby}.textContent.includes('新对话默认')`);
        await click("用于此对话");
        await wait("document.querySelector('.model-trigger').textContent.includes('studio-local')");
        assert.ok(await js(`${standby}.textContent.includes('新对话默认')`));
        await js(`${original}.querySelector('summary').click()`);
        await click("设为新对话默认");
        await wait(`${original}.textContent.includes('新对话默认')`);
        await js(`${standby}.querySelector('summary').click()`);
        await click("删除供应商");
        await click("确认删除");
        await wait(`!${standby}`);
        assert.deepEqual(await settingsBounds(), dialogSize);
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        const keyPress = (keyCode) => {
          win.webContents.sendInputEvent({type:"keyDown",keyCode}); win.webContents.sendInputEvent({type:"keyUp",keyCode});
        };
        const openEffort = async () => {await js("document.querySelector('.model-trigger').click()");await wait("!!document.querySelector('.model-panel:popover-open .effort-card')")};
        const openModels = async () => {await openEffort();await js("document.querySelector('.choose-model').click()");await wait("document.activeElement===document.querySelector('.model-filter input')")};
        await openEffort();
        await wait("!!document.querySelector('.fixed-effort') && !document.querySelector('.effort-scale input')");
        await js("document.querySelector('.choose-model').click()");
        await wait("document.activeElement===document.querySelector('.model-filter input')");
        await js("(()=>{const e=document.activeElement;Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,'6.2-sol');e.dispatchEvent(new Event('input',{bubbles:true}))})()");
        await wait("document.querySelectorAll('.model-choice').length===1");
        assert.equal(await js("document.querySelectorAll('.model-choice .model-capabilities, .model-tier-tip').length"), 0);
        assert.equal(await js("document.querySelector('.model-choice').textContent.includes('待验证')"), false);
        keyPress("Enter");await wait("!document.querySelector('.model-panel:popover-open') && document.querySelector('.model-trigger').textContent.includes('gpt-6.2-sol')");
        await js("document.querySelector('[title=编曲时间线]').click()");
        await wait("!document.querySelector('.studio')");
        await openEffort();
        const anchored = "(()=>{const a=document.querySelector('.model-trigger').getBoundingClientRect(),b=document.querySelector('.model-panel').getBoundingClientRect();const expectedLeft=Math.max(10,Math.min((a.left+a.right-b.width)/2,innerWidth-b.width-10));return Math.abs(a.top-b.bottom-4)<1.5 && Math.abs(b.left-expectedLeft)<1.5 && b.top>=0})()";
        await wait(anchored);
        await wait("document.activeElement?.type==='range'");
        const effortLabel = label => wait("document.querySelector('.effort-scale input').getAttribute('aria-valuetext')===" + JSON.stringify(label));
        const resetEffort = async () => {
          await wait("!document.querySelector('.reset-effort').disabled && document.querySelector('.reset-effort').title.includes('高')");
          await js("document.querySelector('.reset-effort').click()");
          await effortLabel("高");
          await wait("document.querySelector('.reset-effort').disabled");
          await js("document.querySelector('.effort-scale input').focus()");
        };
        const switchCreation = value => js(`(()=>{const select=document.querySelector('.creation-mode');
          select.value=${JSON.stringify(value)};select.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        await effortLabel("高");
        keyPress("Home"); await effortLabel("自动");
        await resetEffort();
        keyPress("Home"); await effortLabel("自动");
        keyPress("Right"); await effortLabel("低");
        await resetEffort();
        keyPress("Left"); await effortLabel("中");
        keyPress("Right"); await effortLabel("高");
        const thumb = await js("(()=>{const e=document.querySelector('.effort-scale input');return 12 + (e.clientWidth-24)*Number(e.value)/Number(e.max)})()");
        await gesture(".effort-scale input",thumb,12,0,0);
        await screenshot("desktop-reasoning.png");
        resizeWindow(700,520);await wait("innerWidth===700");await wait(docked);await wait(anchored);
        await js("document.querySelector('.choose-model').click()");
        await wait("document.activeElement===document.querySelector('.model-filter input')");
        assert.ok(await js("(()=>{const e=document.querySelector('.model-manage').getBoundingClientRect();return e.bottom<=innerHeight && e.left>=0 && e.top>=0})()"));
        keyPress("Escape");await wait("!!document.querySelector('.model-panel:popover-open .effort-scale')");
        keyPress("Escape");await wait("!document.querySelector('.model-panel:popover-open') && document.activeElement===document.querySelector('.model-trigger')");
        resizeWindow(1360,820);await wait("innerWidth>950");
        await js("document.querySelector('[title=编曲时间线]').click()");await wait("!!document.querySelector('.studio')");
        await draft("检查当前工程");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('.working-card .thinking-preview')?.textContent.includes('先检查当前工程。')",
        );
        assert.match(wireText(requests[0].find(message => message.role === "system")), /展开完整的乐理与编曲解析/);
        assert.match(currentDirectives(requests[0]), /<reply_style>\ndetailed\n<\/reply_style>/);
        assert.doesNotMatch(wireText(requests[0].find(message => message.role === "system")), /注意贝斯与底鼓的平衡/);
        assert.match(requests[0].map(wireText).join("\n"), /注意贝斯与底鼓的平衡/);
        assert.deepEqual(modelCalls[0],["gpt-6.2-sol","high"]);
        await wait(
          "document.querySelector('.working-card .receipt-header')?.textContent==='检查工程完成'",
        );
        assert.equal(await js("document.querySelector('.working-card .activity-details').open"), false);
        await js("document.querySelector('.working-card .activity-details > summary').click()");
        await js(
          "document.querySelector('.working-card .thinking-preview summary').click()",
        );
        await wait(
          "document.querySelector('.working-card .thinking-preview').open",
        );
        await wait("document.querySelector('.working-card [role=status]')?.textContent.includes('工具已返回，等待模型响应')");
        assert.match(await js("document.querySelector('.working-card .working-time').textContent"), /^\d+秒$/);
        await held;
        await gesture(".assistant-mode",7,10,0,0);
        await wait("!!document.querySelector('.assistant-mode select:open')");
        keyPress("Escape");
        await wait("!document.querySelector('.assistant-mode select:open') && !!document.querySelector('.working-card')");
        await wait(docked);
        assert.equal(await js("!!document.querySelector('.composer-project')"),false);
        await gesture(".user-turn p",25,12,0,0,false,2);
        await wait("window.getSelection().toString().trim().length>0");
        assert.equal(
          await js("document.querySelector('.user-turn p').textContent"),
          "检查当前工程",
        );
        assert.equal(await js("document.querySelector('.bubble')"), null);
        assert.equal(
          await js(
            "getComputedStyle(document.querySelector('.user-turn')).textAlign",
          ),
          "right",
        );
        await draft("跟进队列关键词");
        await js("document.querySelector('[aria-label=发送]').click()");
        await draft("移除这条");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelectorAll('.message-queue li').length===2");
        await js(
          "document.querySelector('.message-queue li:last-child button:last-child').click()",
        );
        await wait("document.querySelectorAll('.message-queue li').length===1");

        await click("设置", sidebar + " .sidebar-footer");
        await openMoreSettings();
        await js(ptcSwitch+".click()");await wait("localStorage.getItem('music-ptc')==='true'");
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        await js(`(async()=>{const d=window.desktop,id=crypto.randomUUID();try {await d.summary(id);await d.chat(id,'PTC桌面运行测试',undefined,crypto.randomUUID(),undefined,false,{ptc:true})} finally {await d.deleteProject({ projectId: id, confirmDeleteProject: true })}})()`);
        assert.equal(desktopProgramResult?.status,"succeeded");assert.equal(desktopProgramResult?.output,0);
        await openModels();await js("document.querySelector('.model-choice[title=studio-local]').click()");
        await createProject("第二项目");
        await wait(
          "!!document.querySelector('.task-link [aria-label=生成中]')",
        );
        await wait("!!document.querySelector('.thread-row .chat-stop:enabled')");
        const other = await js(
          "document.querySelector('main[data-project-id]')?.dataset.projectId",
        );
        const projectB = (code) =>
          js(
            `(async()=>{const d=window.desktop,id=${JSON.stringify(other)};${code}})()`,
          );
        const midi = await projectB(
          "return await d.add(id,'并行音轨','gm.piano')",
        );
        assert.equal(midi.tracks.length, 1);
        assert.equal(streamTurns, 2);
        await wait("document.querySelector('.track-name')?.textContent === '并行音轨'");
        await js("document.querySelector('.track-name').click()");
        await click("设置", sidebar + " .sidebar-footer");
        await js("[...document.querySelectorAll('.model-settings .settings-sections button')].find(b=>b.textContent==='技能').click()");
        await js("[...document.querySelectorAll('.skill-card')].find(card=>card.textContent.includes('classical-piano')).querySelectorAll('.skill-mode-switch button')[2].click()");
        await wait("[...document.querySelectorAll('.skill-card')].find(card=>card.textContent.includes('classical-piano'))?.dataset.mode==='off'");
        await js("[...document.querySelectorAll('.skill-card')].find(card=>card.textContent.includes('classical-piano')).querySelectorAll('.skill-mode-switch button')[0].click()");
        await wait("[...document.querySelectorAll('.skill-card')].find(card=>card.textContent.includes('classical-piano'))?.dataset.mode==='auto'");
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        await draft("独立线程");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('.assistant')?.textContent.includes('并行回复 3')",
        );
        assert.equal(streamTurns, 3);
        assert.deepEqual(snapshotFor(requests[2]).selection, { track_id: midi.addedTrack });
        assert.equal(
          await js(
            "!!document.querySelector('.task-link [aria-label=生成中]')",
          ),
          true,
        );

        // Real OS-style file drag via Chromium, including webUtils path extraction.
        const sample = path.join(
          process.env.DESKTOP_TEST_PROFILE,
          "外部采样.wav",
        );
        // Four beats at 120 BPM leave a splittable clip after trimming one beat.
        writeFileSync(sample, toneWave(4 * 24000));
        await wait("document.querySelectorAll('.track-header').length===1");
        const [x, y] = await js(
          "(()=>{const r=document.querySelector('[aria-label=编曲网格]').getBoundingClientRect();return [Math.round(r.left+72),Math.round(r.top+50)]})()",
        );
        win.webContents.debugger.attach("1.3");
        try {
          const data = { items: [], files: [sample], dragOperationsMask: 1 };
          for (const type of ["dragEnter", "dragOver", "drop"])
            await win.webContents.debugger.sendCommand(
              "Input.dispatchDragEvent",
              { type, x, y, data },
            );
        } finally {
          win.webContents.debugger.detach();
        }
        await wait("document.querySelectorAll('.track-header').length===2");
        const audioTrack = (
          await projectB("return (await d.summary(id)).tracks[1]")
        ).track_id;
        const regions = `(await window.desktop.regions(${JSON.stringify(other)},${JSON.stringify(audioTrack)})).regions`;
        await wait(`(async()=>${regions}[0]?.start_beat===4)()`);
        assert.equal(
          (await projectB("return (await d.summary(id)).tracks[1]")).name,
          "外部采样",
        );
        await gesture("[aria-label=编曲网格]", 90, 112, 36, 0);
        await wait(`(async()=>${regions}[0]?.start_beat===6)()`);
        await wait(
          "document.querySelector('.arranger').getAttribute('aria-busy')==='false'",
        );
        const beforeTrim = await js(`(async()=>${regions}[0])()`);
        assert.equal(beforeTrim.length_samples, 4 * 24000);
        await gesture(".audio-clip-trim-right", 4, 8, -18, 0);
        await wait(
          `(async()=>${regions}[0]?.length_samples===${beforeTrim.length_samples - 24000})()`,
        );
        const trimmed = await js(`(async()=>${regions}[0])()`);
        await click("循环此片段");
        await wait(`Number(document.querySelector('[aria-label=试听起始小节]').value)===${Math.floor(trimmed.start_beat / 4) + 1}
          && Number(document.querySelector('[aria-label=试听结束小节]').value)===${Math.ceil(trimmed.end_beat / 4)}
          && [...document.querySelectorAll('.bar button')].some(b=>b.textContent==='循环' && b.getAttribute('aria-pressed')==='true')`);
        await click("循环");
        await click("分割");
        await wait(`(async()=>${regions}.length===2)()`);
        assert.deepEqual(await js(`(async()=>${regions}.map(r=>r.length_samples))()`),
          [Math.floor(trimmed.length_samples / 2), Math.ceil(trimmed.length_samples / 2)]);
        await wait("document.querySelector('.arranger').getAttribute('aria-busy')==='false'");
        await js("[...document.querySelectorAll('.arranger .actions button')].find(b=>b.textContent==='复制').click()");
        await wait(`(async()=>${regions}.length===3)()`);
        const [, tail, copy] = await js(`(async()=>${regions})()`);
        assert.equal(copy.position_samples, tail.position_samples + tail.length_samples);
        assert.equal(copy.offset_samples, tail.offset_samples);
        await click("撤销");
        await wait(`(async()=>${regions}.length===2)()`);
        await click("撤销");
        await wait(`(async()=>${regions}.length===1)()`);
        await clickMore("保存快照");
        await js(
          "document.querySelector('[aria-label=快照名称]').value='移动后'",
        );
        await click("保存", ".checkpoint-popover");
        await wait("!document.querySelector('.checkpoint-popover')");
        await click("120 BPM · 4/4");
        await js(
          "(()=>{const bpm=document.querySelector('[name=bpm]'); bpm.value='90'; bpm.form.elements.numerator.value='3'})()",
        );
        await click("应用");
        await wait(
          "document.querySelector('.bpm-pill')?.textContent.includes('90 BPM · 3/4')",
        );
        await js("document.querySelector('.song-controls .version-history-trigger').click()");
        const movedSnapshot = "[...document.querySelectorAll('.version-history[open] .version-row')].find(row => row.querySelector('.version-summary')?.textContent === '移动后')";
        await wait("!!" + movedSnapshot);
        await js(movedSnapshot + ".click()");
        await wait(movedSnapshot + ".ariaPressed === 'true'");
        await click("恢复这个版本", ".version-history");
        await click("确认恢复", ".version-history");
        await wait("document.querySelector('.version-result')?.textContent.includes('已保存为保护版本')");
        await js("document.querySelector('[aria-label=关闭版本历史]').click()");
        await wait(
          "document.querySelector('.bpm-pill')?.textContent.includes('120 BPM · 4/4')",
        );
        await wait(`(async()=>${regions}[0]?.start_beat===6)()`);
        assert.equal(streamTurns, 3);

        // Admit more than four tasks, checking that the busy LRU task survives.
        await projectB(`const temporary = Array.from({length: 3}, () => crypto.randomUUID());
          for (const task of temporary) await d.summary(task);
          for (const task of temporary) await d.deleteProject({ projectId: task, confirmDeleteProject: true });`);
        assert.equal(streamTurns, 3);
        assert.equal(
          await js(
            "!!document.querySelector('.task-link [aria-label=生成中]')",
          ),
          true,
        );

        finishReply();
        await wait(
          "!!document.querySelector('.task-link [aria-label=有新回复]')",
        );
        assert.equal(streamTurns, 3);
        assert.equal(await js("!document.querySelector('.working-card')"), true);
        await js(
          "window.dispatchEvent(new KeyboardEvent('keydown',{key:'k',ctrlKey:true,cancelable:true}))",
        );
        await wait("!!document.querySelector('[aria-label=搜索标题或消息]')");
        await js(
          "(()=>{const t=document.querySelector('[aria-label=搜索标题或消息]');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(t,'检查当前工程');t.dispatchEvent(new Event('input',{bubbles:true}));})()",
        );
        await wait(
          "document.querySelectorAll('#search-results [role=option]').length===1",
        );
        await js("document.querySelector('[aria-label=搜索标题或消息]').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
        await wait("!document.querySelector('.conversation-search')");
        await wait("document.querySelector('article')?.textContent.includes('并行回复 4')");
        await wait(threadState("Object.values(state.replies ?? {}).some(reply => reply.includes('并行回复 4'))"));
        await wait("document.querySelector('.activity-skill-badge')?.textContent.includes('审听清单')");
        assert.equal(snapshotFor(requests[3]).selection, undefined);
        assert.equal(ptcCatalogs[0],false);assert.equal(ptcCatalogs[2],true);assert.equal(ptcCatalogs[3],false);
        assert.doesNotMatch(requests[2].map(wireText).join("\n"), /注意贝斯与底鼓的平衡/);
        assert.match(requests[3].map(wireText).join("\n"), /注意贝斯与底鼓的平衡/);
        assert.deepEqual(modelCalls[3],["gpt-6.2-sol","high"]); // Queued before switching back to studio-local.
        await js("document.querySelector('.activity-summary summary').click()");
        await wait(
          "document.querySelector('.activity-summary details[open] .activity-tools')?.textContent.includes('检查工程')",
        );
        await wait(
          "document.querySelector('.assistant').textContent.includes('工程检查完成。')",
        );
        await wait(
          threadState("state.activity?.[0]?.tools[0]?.phase === 'done'"),
        );
        assert.ok(await js("!document.querySelector('.assistant .continue-chat')"));
        const copiedTexts = [];
        const writeClipboard = clipboard.writeText;
        clipboard.writeText = text => copiedTexts.push(text);
        try {
          const assistant = "document.querySelector('.assistant')";
          const userActions = "document.querySelector('.user-turn .reply-actions')";
          await js(`${assistant}.querySelector('[aria-label=复制回复]').click()`);
          await wait(`${assistant}.querySelector('.reply-copy-feedback[role=status]')?.textContent === '已复制'`);
          assert.deepEqual(await js(`Array.from(${userActions}.querySelectorAll('button'), button => button.textContent)`), ["复制", "编辑"]);
          await js(`${userActions}.querySelector('button:first-child').click()`);
          await wait(`${userActions}.querySelector('button:first-child')?.textContent === '已复制'`);
          assert.deepEqual(copiedTexts, ["工程检查完成。", "检查当前工程"]);
        } finally {
          clipboard.writeText = writeClipboard;
        }
        await js(
          "document.querySelector('.user-turn button:last-child').click()",
        );
        assert.equal(await js("document.activeElement.value"), "检查当前工程");
        await draft("生成一半后暂停");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('article').textContent.includes('暂停前的部分文字。')",
        );
        await js(
          "document.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))",
        );
        await wait(
          "document.querySelector('.paused-tag')?.textContent==='已暂停'",
        );
        await wait(
          threadState("state.activity?.[2]?.thinking.includes('准备继续。')"),
        );
        await click("核对磁盘", ".recovery-card");
        await click("在新对话继续", ".recovery-card");
        await wait("document.querySelector('.work textarea')?.value.includes('生成一半后暂停')");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('article').textContent.includes('并行回复 6')",
        );
        assert.doesNotMatch(JSON.stringify(requests[5]), /暂停前的部分文字/);
        assert.match(JSON.stringify(requests[5]), /工程快照（来自编辑器）/);

        await draft("等待插话");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('.streaming-reply')?.textContent.includes('暂停前的部分文字。')",
        );
        const composerInput = "document.querySelector('[aria-label=创作想法]')";
        const queueEditor = "document.querySelector('textarea[aria-label=编辑待发送消息]')";
        const sendKey = (target, key, modifiers = {}) =>
          js(`${target}.dispatchEvent(new KeyboardEvent('keydown', ${JSON.stringify({ key, bubbles: true, cancelable: true, ...modifiers })}))`);
        await js("document.querySelector('[aria-label=创作记录]').scrollTop=40");
        await wait("!!document.querySelector('.scroll-bottom')");
        await switchCreation("guided");
        await draft("先等一等");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('.message-queue li button')?.textContent==='优先排队'");
        await js("document.querySelector('.message-queue li button').click()");
        await switchCreation("direct");
        await draft("优先执行");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelectorAll('.message-queue li').length===2");
        await draft("另外一条草稿\n第二行\n第三行");
        await wait(`${composerInput}.clientHeight > 44`);
        await js(`${composerInput}.focus();${composerInput}.setSelectionRange(0,0)`);
        await sendKey(composerInput, "ArrowUp");
        await wait(`${composerInput}.value==='等待插话'`);
        await sendKey(composerInput, "Escape");
        await wait(`${composerInput}.value==='另外一条草稿\\n第二行\\n第三行'`);
        await sendKey(composerInput, "ArrowUp", { altKey: true });
        await wait(`document.activeElement===${queueEditor} && ${queueEditor}.value==='优先执行'`);
        await sendKey(queueEditor, "Escape");
        await wait(`!${queueEditor} && document.activeElement===${composerInput}`);
        assert.equal(await js(`${composerInput}.value`), "另外一条草稿\n第二行\n第三行");
        await js(`${composerInput}.setSelectionRange(0,0)`);
        await sendKey(composerInput, "ArrowUp");
        await wait(`${composerInput}.value==='等待插话'`);
        const readingThread = await js("document.querySelector('.task-link[aria-current=page]').closest('[data-project-id]').dataset.projectId");
        await js(`document.querySelector('.thread-row[data-project-id="${other}"] .task-link').click()`);
        await wait(`document.querySelector('.thread-row[data-project-id="${other}"] .task-link').ariaCurrent === 'page'`);
        await js(`document.querySelector('.thread-row[data-project-id="${readingThread}"] .task-link').click()`);
        await wait("!!document.querySelector('.scroll-bottom') && document.querySelector('[aria-label=创作记录]').scrollTop===40");
        assert.equal(await js(`${composerInput}.value`), "另外一条草稿\n第二行\n第三行");
        await js(
          "document.querySelector('.message-queue li:last-child button').click()",
        );
        await wait("document.querySelector('.working-card')?.textContent.includes('本轮纠正')");
        await js("window.fixtureDetails=document.querySelector('.working-card .activity-details');window.fixtureDetails.open=true");
        await js("document.querySelector('button[aria-label=\"编辑待发送消息 先等一等\"]').click()");
        await wait(`document.activeElement===${queueEditor}`);
        finishSteered();
        await wait("document.querySelector('article').textContent.includes('并行回复 8') && !document.querySelector('.working-card')");
        assert.ok(await js("window.fixtureDetails.open && !!window.fixtureDetails.closest('.activity-summary')"));
        assert.equal(streamTurns, 8);
        await js(`(()=>{const input=${queueEditor};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,'改为后续提问');input.dispatchEvent(new Event('input',{bubbles:true}));})()`);
        await click("保存修改");
        await wait(
          "document.querySelector('article').textContent.includes('并行回复 9')",
        );
        assert.match(requests[7].at(-1).content[0].text, /优先执行/);
        assert.equal(requests[8].at(-1).content[0].text, "改为后续提问");
        assert.match(currentDirectives(requests[8]), /引导追问模式/);
        assert.doesNotMatch(currentDirectives(requests[7]), /引导追问模式/);
        assert.equal(await js(`${composerInput}.value`), "另外一条草稿\n第二行\n第三行");
        await click("返回最新");
        await wait("!document.querySelector('.scroll-bottom')");
        assert.equal(
          await js("document.querySelectorAll('.paused-tag').length"),
          0,
        );

        await js("document.querySelector('.chat-menu summary').click()");
        await click("新开上下文");
        await wait("!!document.querySelector('.context-divider')");
        await draft("重开后的第一轮");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait(
          "document.querySelector('article').textContent.includes('并行回复 10')",
        );
        assert.doesNotMatch(
          JSON.stringify(requests[9]),
          /暂停前的部分文字|优先执行/,
        );
        await click("设置", sidebar + " .sidebar-footer");
        await click("外观与快捷键", ".model-settings[open] .settings-sections");
        const shortcuts = "document.querySelector('.model-settings[open] .shortcut-settings')";
        await wait(`${shortcuts}?.textContent.includes('Alt+← / →')`);
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'/',ctrlKey:true,cancelable:true}))");
        await wait(`!!${shortcuts}`);
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        await js(
          "document.querySelector('.context-divider').scrollIntoView({block:'center'})",
        );
        await js(
          "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );
        await screenshot("workbench-linux.png");

        const projectSkill = await projectB(`
          const draft = await d.saveProjectSkill(id, {
            id: "fork-reference", name: "Fork reference", description: "Project reference facts", body: "Reference facts",
          });
          if (draft.mode !== "off" || draft.projectPinned) throw Error("Unexpected initial skill authorization");
          await d.skills.setMode(id, draft.id, "auto", draft);
          await d.skills.setProjectPinned(id, draft.id, true, draft);
          return d.skills.get(id, draft.id);
        `);
        const fork = await projectB("return d.forkProject(id)");
        const copied = (code) =>
          js(
            `(async()=>{const d=window.desktop,id=${JSON.stringify(fork.id)};${code}})()`,
          );
        assert.deepEqual(await copied('return d.skills.get(id, "fork-reference")'), projectSkill);
        await copied('await d.deleteProjectSkill(id, "fork-reference")');
        assert.deepEqual(await projectB('return d.skills.get(id, "fork-reference")'), projectSkill);
        const savedChat = id => {
          const root = path.join(process.env.DESKTOP_TEST_PROFILE, "tasks", id);
          const { activeThreadId } = JSON.parse(readFileSync(path.join(root, "threads", "manifest.json")));
          return { threadId: activeThreadId, history: JSON.parse(readFileSync(path.join(root, "threads", activeThreadId, "desktop-chat.json"))) };
        };
        const sourceChat = savedChat(other), forkChat = savedChat(fork.id);
        assert.notEqual(forkChat.threadId, sourceChat.threadId);
        assert.equal(forkChat.history.lastAckedEditSeq, 0);
        assert.deepEqual(forkChat.history.messages.map(({ role, content }) => ({ role, content })),
          sourceChat.history.messages.map(({ role, content }) => ({ role, content })));
        const branch = await copied("return d.summary(id)");
        assert.deepEqual(
          branch.tracks,
          (await projectB("return d.summary(id)")).tracks,
        );
        const previewSeconds = await copied(`
          const { url } = await d.renderUrl(id, 0, 44, ${JSON.stringify(audioTrack)});
          const player = new Audio();
          player.preload = 'metadata';
          try {
            return await new Promise((resolve, reject) => {
              player.onloadedmetadata = () => resolve(player.duration);
              player.onerror = () => reject(new Error(player.error?.message || 'preview failed'));
              player.src = url;
            });
          } finally {
            player.removeAttribute('src');
            player.load();
          }
        `);
        assert.ok(Math.abs(previewSeconds - 88) < 0.01, `preview duration ${previewSeconds}`);
        await copied(
          "const s=await d.summary(id); return d.pan(id,s.tracks[0].track_id,0.6,s.revision)",
        );
        assert.equal(
          (await copied("return d.summary(id)")).tracks[0].mix.pan,
          0.6,
        );
        assert.equal(
          (await projectB("return d.summary(id)")).tracks[0].mix.pan,
          0,
        );
        await copied("return d.deleteProject({ projectId: id, confirmDeleteProject: true })");
        const beforeQueuedCancel = streamTurns;
        const cancelled = await js(`(async()=> {
          const d = window.desktop, id = crypto.randomUUID(), turnId = crypto.randomUUID();
          const { activeThreadId } = await d.initWorkspaceProject(id, "default");
          const address = { projectId: id, threadId: activeThreadId };
          const opening = d.summary(address);
          const queued = d.chat(address, '取消排队轮次', undefined, turnId);
          await d.cancelChat(address, turnId);
          await opening;
          const reply = await queued;
          const state = await d.syncState(address);
          await d.deleteProject({ projectId: id, confirmDeleteProject: true });
          return { reply, state, turnId };
        })()`);
        assert.deepEqual(cancelled.reply, { paused: true });
        assert.equal(cancelled.state.lastCommittedTurnId, undefined);
        assert.equal(streamTurns, beforeQueuedCancel);
        await js(`document.querySelector('.thread-row[data-project-id="${other}"] .task-link').click()`);
        await wait("document.querySelectorAll('.track-header').length===2");
        await js("document.querySelectorAll('.track-name')[0].click()");
        await switchCreation("guided");
        await draft("验证失败入口");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("!!document.querySelector('.chat-failure .chat-failure-meta summary')");
        await js("document.querySelector('.chat-failure .chat-failure-meta summary').click()");
        await wait("document.querySelector('.chat-failure-meta[open] .chat-failure-code')?.textContent === 'http_401'");
        await js("[...document.querySelectorAll('.chat-failure button')].find(button => button.textContent === '模型设置').click()");
        await wait("!!document.querySelector('dialog.model-settings[open]')");
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        await js("document.querySelectorAll('.track-name')[1].click()");
        await wait("document.querySelectorAll('.track-header')[1].dataset.selected==='true'");
        await switchCreation("direct");
        await js("[...document.querySelectorAll('.chat-failure button')].find(button => button.textContent === '重试').click()");
        await wait("document.querySelector('article').textContent.includes('并行回复 12')");
        assert.deepEqual(snapshotFor(requests[10]).selection, { track_id: midi.addedTrack });
        assert.deepEqual(snapshotFor(requests[11]).selection, snapshotFor(requests[10]).selection);
        assert.match(currentDirectives(requests[10]), /引导追问模式/);
        assert.match(currentDirectives(requests[11]), /引导追问模式/);
        await draft("等待队列恢复");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('.streaming-reply')?.textContent.includes('暂停前的部分文字。')");
        await draft("导出工程，重启后再确认");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('.message-queue li')?.textContent.includes('导出工程，重启后再确认')");
        await js("document.querySelector('[aria-label=停止当前回复]').click()");
        await wait("!!document.querySelector('.paused-tag') && !document.querySelector('.working-card')");

        await switchMode("ask");
        assert.match(await projectB("return d.command(id, '/imitate generate', true).then(()=>'unexpected', e=>e.message)"), /本轮仅提供建议，不能执行此命令/);
        assert.match(await projectB("return d.chat(id, '无效模式', undefined, undefined, undefined, true, {creationMode:'blueprint'}).then(()=> 'unexpected', e=>e.message)"), /创作模式无效/);
        await draft("单独发送的新消息");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('article').textContent.includes('新消息单独完成') && !document.querySelector('.working-card')");
        assert.match(advicePrompt, /本轮仅提供建议/);
        await switchMode("direct");
        assert.equal(streamTurns, 13); // No request (and therefore no export/tool invocation) for the held item.
        assert.equal(await js("document.querySelector('.message-queue li span').textContent"), "导出工程，重启后再确认");
        const loaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
        win.webContents.reload();
        await loaded;
        await wait("document.querySelector('.message-queue li button')?.textContent==='确认发送'");
        assert.equal(streamTurns, 13);
        await click("确认发送");
        await wait(threadState("Object.values(state.replies ?? {}).includes('并行回复 14')", JSON.stringify(other)));
        assert.deepEqual(snapshotFor(requests[13]).selection, { track_id: audioTrack });
        assert.equal(await js("document.querySelectorAll('.message-queue li').length"), 0);
        const chatFile = path.join(process.env.DESKTOP_TEST_PROFILE, "tasks", other, "threads", await js(currentThread), "desktop-chat.json");
        const saveReceipt = "[...document.querySelectorAll('.user-turn')].find(e=>e.querySelector('p').textContent==='创建补存测试轨')?.nextElementSibling";
        renameSync(chatFile, chatFile + ".fixture-backup");
        mkdirSync(chatFile);
        try {
          await draft("创建补存测试轨");
          await js("document.querySelector('[aria-label=发送]').click()");
          await wait("[...document.querySelectorAll('button')].some(b=>b.textContent==='补存记录')");
          await js(`${saveReceipt}.querySelector('.activity-details > summary').click()`);
          await wait(`${saveReceipt}?.querySelector('.activity-details[open] > small')?.textContent.includes('1 次工程更新')`);
          assert.match(await js(`${saveReceipt}.querySelector('.receipt-header').textContent`), /创建音轨已更新至 r\d+/);
          assert.equal(streamTurns, 16);
        } finally {
          rmdirSync(chatFile);
          renameSync(chatFile + ".fixture-backup", chatFile);
        }
        await click("补存记录");
        await wait("![...document.querySelectorAll('button')].some(b=>b.textContent==='补存记录') && document.querySelector('article').textContent.includes('并行回复 16')");
        assert.equal(streamTurns, 16);
        const savedProject = await projectB("return d.summary(id)");
        assert.equal(savedProject.tracks.filter(t => t.name === "补存测试轨").length, 1);
        const resultBar = `${saveReceipt}?.parentElement.querySelector('.assistant .project-result-bar')`;
        await wait(`${resultBar}?.previousElementSibling?.matches('[aria-live=polite]') &&
          ${resultBar}.previousElementSibling.textContent.includes('并行回复 16')`);
        assert.equal(await js("document.querySelectorAll('button button').length"), 0);
        assert.equal(await js(`${resultBar}.querySelector('.listen-controls span button').textContent.trim()`), "试听与优化");
        assert.equal(await js(`${resultBar}.querySelector('.version-chip').textContent.trim()`), `修订 ${savedProject.revision}`);
        await studioToggle();
        await wait("!document.querySelector('#studio-pane')");
        await js(`${resultBar}.querySelector('.version-chip').click()`);
        await wait(`document.querySelector('.version-history[open] .version-row[aria-pressed=true]')?.textContent.includes('修订 ${savedProject.revision}')`);
        await js("document.querySelector('[aria-label=关闭版本历史]').click()");
        await wait("!document.querySelector('.version-history')");
        await js(`[...${resultBar}.querySelectorAll('button')].find(b => b.textContent === '查看编曲台').click()`);
        await wait("!!document.querySelector('#studio-pane .arranger')");
        await draft("生成期间刷新窗口");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('.streaming-reply')?.textContent.includes('刷新期间')");
        const liveTurn = await projectB("return (await d.syncState(id)).activeTurnId");
        assert.ok(liveTurn);
        const reloadDuringChat = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
        win.webContents.reload();
        await reloadDuringChat;
        await wait("!!document.querySelector('.working-card .working-status [role=status]')?.textContent");
        assert.equal(await projectB("return (await d.syncState(id)).activeTurnId"), liveTurn);
        assert.equal(await js("document.querySelector('article .working-card')?.previousElementSibling?.querySelector('p')?.textContent"), "生成期间刷新窗口");
        assert.match(await js("document.querySelector('article .working-card .receipt-header').textContent"), /检查工程完成/);
        assert.equal(await js("document.querySelector('article').textContent.includes('对话已中断')"), false);
        await draft("刷新后的追问");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('.message-queue')?.textContent.includes('刷新后的追问')");
        assert.equal(streamTurns, 17);
        finishAfterReload();
        await wait("document.querySelector('article')?.textContent.includes('刷新期间已完成')");
        assert.equal(await js("[...document.querySelectorAll('.user-turn')].find(e=>e.querySelector('p').textContent==='生成期间刷新窗口').nextElementSibling.querySelector('.receipt-header')?.textContent"), "检查工程完成");
        assert.equal(await js("document.querySelector('article').textContent.includes('对话已中断')"), false);
        await wait("document.querySelector('article')?.textContent.includes('并行回复 18')");
        assert.equal(streamTurns, 18);
        const optionA = await projectB("return d.add(id,'候选电贝斯','gm.piano')");
        const optionB = await projectB("return d.add(id,'候选合成贝斯','gm.piano')");
        await wait("[...document.querySelectorAll('.track-name')].some(e=>e.textContent==='候选合成贝斯')");
        await draft("把候选降一点。");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.body.textContent.includes('要调整哪条音轨？')");
        assert.equal(streamTurns, 18); // The picker itself does not call the provider.
        const choices = ".work fieldset:not(.chat-failure)";
        assert.deepEqual(await js(`Array.from(document.querySelectorAll('${choices} button'), b => b.textContent)`),
          ["候选电贝斯", "候选合成贝斯"]);
        assert.equal(await projectB("return (await d.summary(id)).tracks.find(t => t.name === '候选电贝斯').track_id"), optionA.addedTrack);
        await click("候选合成贝斯", choices);
        await wait("!document.querySelector('.working-card') && document.querySelector('article').textContent.includes('没有收到与目标音轨和音量相符的成功回执')");
        assert.equal(snapshotFor(requests[18]).selection.track_id, optionB.addedTrack);
        assert.equal(requests[18].at(-1).content[0].text, "把候选合成贝斯降一点。");
        inspectionTrack = optionB.addedTrack;
        await projectB(`return d.note(id, ${JSON.stringify(inspectionTrack)}, 48, 450, 1, 90, (await d.summary(id)).revision)`);
        await draft("查看远处的 MIDI 音符");
        await js("document.querySelector('[aria-label=发送]').click()");
        await wait("document.querySelector('article').textContent.includes('远处的音符已读取。') && !document.querySelector('.working-card')");
        const midiReceipt = "[...document.querySelectorAll('.activity-tools li')].find(row=>row.textContent.includes('读取 MIDI 音符'))";
        assert.match(await js(`${midiReceipt}.textContent`), /第 113–114 小节 · 本页 1 项/);
        assert.equal(await js(`${midiReceipt}.closest('details').open`), false);
        const locateMidi = `${midiReceipt}.closest('.turn-activity').querySelector('.activity-locate')`;
        assert.equal(await js(`${locateMidi}.textContent`), "定位结果");
        await js(`${locateMidi}.click()`);
        await wait("document.querySelector('.track-header[data-selected=true] .track-name')?.textContent === '候选合成贝斯' && document.querySelector('[aria-label=试听起始小节]')?.value === '113' && document.querySelector('[aria-label=试听结束小节]')?.value === '114' && document.querySelector('.timeline')?.scrollLeft > 0");

        const timelineZoom = `JSON.parse(localStorage.getItem('arranger-' + ${JSON.stringify(other)}))?.zoom`;
        await wait(`Number.isFinite(${timelineZoom})`);
        const initialZoom = await js(timelineZoom);
        for (const [label, ratio] of [["放大时间线", 1.25], ["缩小时间线", 1 / 1.25]]) {
          for (let step = 0; step < 2; step++) {
            const previous = await js(timelineZoom);
            const control = `document.querySelector('[aria-label=${label}]')`;
            await wait(`${control}?.disabled === false`);
            await js(control + ".click()");
            await wait(`Math.abs(${timelineZoom} / ${previous} - ${ratio}) < 1e-6`);
          }
        }
        assert.ok(Math.abs(await js(timelineZoom) - initialZoom) < 1e-6);
        await js("document.querySelector('.timeline').scrollLeft = 160");
        await wait("document.querySelector('.timeline').scrollLeft > 0");
        await click("缩放全曲");
        await wait(`${timelineZoom} < ${initialZoom} && document.querySelector('.timeline').scrollLeft === 0`);

        await js(`document.querySelector('.thread-row[data-project-id="${readingThread}"] .task-link').click()`);
        await wait(`document.querySelector('.thread-row[data-project-id="${readingThread}"] .task-link').ariaCurrent === 'page' &&
          document.querySelector('.user-turn p')?.textContent.includes('生成一半后暂停')`);
        await wait("!document.querySelector('.track-header')");
        const studioOpen = await js("!!document.querySelector('.studio')");
        if(studioOpen) {await js("document.querySelector('[title=编曲时间线]').click()");await wait("!document.querySelector('.studio')")}
        await openModels();await js("document.querySelector('.model-choice[title^=\"gpt-6.2-sol\"]').click()");await openEffort();
        await wait("document.activeElement===document.querySelector('.effort-scale input')");await wait(anchored);
        await js("Promise.all(document.querySelector('.model-panel').getAnimations().map(a=>a.finished))");
        const highX = await js("(()=>{const e=document.querySelector('.effort-scale input');return 12 + (e.clientWidth-24)*3/Number(e.max)})()");
        await wait("(()=>{const e=document.querySelector('.effort-scale input'),r=e.getBoundingClientRect();return document.elementFromPoint(r.left+"+highX+",r.top+12)===e})()");
        await gesture(".effort-scale input",12,12,highX-12,0);
        await wait("document.querySelector('.effort-scale input').getAttribute('aria-valuetext')==='高'");
        await screenshot("desktop-conversation-reasoning.png");keyPress("Escape");await wait("!document.querySelector('.model-panel:popover-open')");
        assert.deepEqual(await js("Array.from(document.querySelector('.creation-mode').options, o => o.value)"), ["direct", "guided", "ask"]);
        const blueprint = "dialog.blueprint-dialog[open]";
        const blueprintAdvanced = `${blueprint} .blueprint-advanced`;
        const advancedSummary = `${blueprintAdvanced} > summary`;
        const pills = "[aria-label=随消息发送的蓝图]";
        const enabled = `document.querySelector('${blueprint} input[role=switch]')?.checked`;
        const openBlueprint = async () => {
          await gesture("[aria-label=创作蓝图]", 15, 10, 0, 0);
          await wait(`!!document.querySelector('${blueprint}:modal .blueprint-advanced:not([open])')`);
          assert.deepEqual(await js(`Array.from(document.querySelectorAll('${blueprint} form > .blueprint-fields > label'),
            label => label.firstElementChild.textContent)`), ["曲风 / 风格", "情绪 / 意象", "目标小节数 / 时长", "主奏乐器"]);
        };
        const expandBlueprint = async () => {
          await js(`document.querySelector('${advancedSummary}').click()`);
          await wait(`!!document.querySelector('${blueprintAdvanced}[open]')`);
        };
        const finishBlueprint = async () => {
          await click("完成", blueprint);
          await wait(`!document.querySelector('${blueprint}') &&
            document.activeElement === document.querySelector('[aria-label=创作蓝图]')`);
        };
        const selectBlueprint = (label, value) => js(`(() => {
          const select = document.querySelector('${blueprint} select[aria-label="${label}"]');
          select.value = ${JSON.stringify(value)};
          select.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        const sendBlueprint = async (message, mode) => {
          const reply = JSON.stringify("并行回复 " + (streamTurns + 1));
          await gesture(".submit-turn", 15, 15, 0, 0);
          await wait(`!document.querySelector('.working-card') && [...document.querySelectorAll('.assistant [aria-live]')].some(el => el.textContent === ${reply})`);
          assert.equal(await js("[...document.querySelectorAll('.user-turn')].at(-1).querySelector('p').textContent"), message);
          assert.equal(await js(`!!document.querySelector('${blueprint}, ${pills}')`), false);
          assert.equal(requests.at(-1).at(-1).content[0].text, message);
          const directives = currentDirectives(requests.at(-1));
          assert.equal(directives.includes("引导追问模式"), mode === "guided");
          assert.equal(directives.includes("本轮仅提供建议"), mode === "ask");
        };
        const blueprintSize = win.getContentSize();
        resizeWindow(820, 600);
        await wait("innerWidth === 820 && innerHeight === 600 && document.querySelector('main').dataset.workspaceView === 'chat'");
        await wait("document.querySelector('#project-sidebar').hidden");
        await switchCreation("guided");
        assert.ok(await js("document.querySelector('.submit-turn').disabled"));
        await openBlueprint();
        assert.equal(await js(enabled), true);
        await expandBlueprint();
        await selectBlueprint("主音", "D");
        await selectBlueprint("调式", "多利亚");
        await editValue(`[...document.querySelectorAll('${blueprint} label')].find(e => e.textContent.includes('主奏乐器')).querySelector('input')`, "大提琴");

        const layout = await js(`(async () => {
          await document.fonts.ready;
          const dialog = document.querySelector('${blueprint}'), fields = dialog.querySelector('.blueprint-fields');
          const rect = el => el.getBoundingClientRect();
          const hit = el => {
            const r = rect(el);
            return !el.disabled && r.width > 0 && r.height > 0 &&
              el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
          };
          const box = rect(dialog);
          const centered = Math.abs(box.left + box.right - innerWidth) <= 2 &&
            Math.abs(box.top + box.bottom - innerHeight) <= 2;
          const controls = [...fields.querySelectorAll('input, select')];
          const unreachable = [];
          for (const el of controls) {
            el.scrollIntoView({block:'nearest', behavior:'instant'});
            await new Promise(resolve => requestAnimationFrame(resolve));
            const r = rect(el), clip = rect(fields);
            const visible = r.top >= clip.top && r.bottom <= clip.bottom && r.left >= clip.left && r.right <= clip.right;
            const clickable = hit(el);
            if (!visible || !clickable) unreachable.push({
              field: el.getAttribute('aria-label') || el.placeholder, clickable,
              rect: r.toJSON(), clip: clip.toJSON(), scrollTop: fields.scrollTop,
            });
          }
          fields.scrollTop = fields.scrollHeight;
          await new Promise(resolve => requestAnimationFrame(resolve));
          const bottomGap = rect(fields).bottom - rect(controls.at(-1)).bottom;
          const composer = rect(document.querySelector('.submit-turn'));
          return {
            centered, unreachable, bottomGap, scrollRange: fields.scrollHeight - fields.clientHeight,
            rows: fields.querySelectorAll(':scope > label, details[open] label, details[open] .blueprint-field-group').length,
            contained: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight &&
              fields.clientWidth >= fields.scrollWidth && fields.clientHeight <= innerHeight * 0.62,
            footer: [...dialog.querySelectorAll('footer input, footer button')].every(hit),
            modal: !document.querySelector('.submit-turn').contains(document.elementFromPoint(
              composer.x + composer.width/2, composer.y + composer.height/2)),
          };
        })()`);
        const { bottomGap, scrollRange, ...geometry } = layout;
        assert.deepEqual(geometry, { centered: true, unreachable: [], rows: 11, contained: true, footer: true, modal: true });
        assert.ok(bottomGap >= 6, JSON.stringify({ bottomGap, scrollRange }));
        console.log("Blueprint at maximum scroll", { bottomGap, scrollRange });
        await screenshot("desktop-blueprint-820x600.png");
        await gesture(".blueprint-advanced label:last-child input", 12, 10, 0, 0);
        await wait("document.activeElement.matches('.blueprint-advanced label:last-child input')");
        await gesture(".blueprint-enable", 12, 10, 0, 0);
        await wait(enabled + " === false");
        await js(`document.querySelector('${advancedSummary}').click()`);
        await wait(`document.querySelector('${blueprintAdvanced}:not([open]) > summary')?.textContent === '更多选项 · 已填 1 项'`);
        await finishBlueprint();
        assert.ok(await js("document.querySelector('.submit-turn').disabled"));
        assert.equal(await js(`!!document.querySelector('${pills}')`), false);
        await switchMode("ask");
        const beforeAdvice = await projectB("return d.summary(id)");
        await draft("先听听想法");
        await sendBlueprint("先听听想法", "ask");
        assert.deepEqual(await projectB("return d.summary(id)"), beforeAdvice);
        await switchMode("guided");

        await openBlueprint();
        await wait(`document.querySelector('${advancedSummary}')?.textContent === '更多选项 · 已填 1 项'`);
        await expandBlueprint();
        await wait(enabled + " === false && document.querySelector('[aria-label=主音]').value === 'D'");
        await gesture(".blueprint-enable", 12, 10, 0, 0);
        await finishBlueprint();
        await wait(`document.querySelectorAll('${pills} button').length === 2 && !document.querySelector('.submit-turn').disabled`);
        await gesture('[aria-label="移除主奏乐器：大提琴"]', 12, 10, 0, 0);
        await wait(`document.querySelectorAll('${pills} button').length === 1`);
        await openBlueprint();
        const lead = `[...document.querySelectorAll('${blueprint} label')].find(e => e.textContent.includes('主奏乐器')).querySelector('input')`;
        assert.equal(await js(lead + ".value"), "");
        await editValue(lead, "大提琴");
        await finishBlueprint();
        await sendBlueprint("创作蓝图\n\n- 调式与主音：D 多利亚\n- 主奏乐器：大提琴", "guided");

        resizeWindow(...blueprintSize);
        await wait("innerWidth > 950 && document.querySelector('main').dataset.compact === 'false'");
        await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
        await switchCreation("direct");
        await openBlueprint();
        await expandBlueprint();
        await selectBlueprint("调式", "__custom__");
        await selectBlueprint("拍号", "__custom__");
        const customKey = "document.querySelector('[aria-label=自定义调式与主音]')";
        const customMeter = "document.querySelector('[aria-label=自定义拍号]')";
        await wait(`!!${customKey} && !!${customMeter}`);
        await editValue(customKey, "E 弗拉门戈调式");
        await editValue(customMeter, "11/8");
        await finishBlueprint();
        await sendBlueprint("创作蓝图\n\n- 调式与主音：E 弗拉门戈调式\n- 拍号：11/8", "direct");
        const card = ".host-action-card";
        await js("void (window.stopHostCapture = desktop.onHostAction(proposal => { if (proposal) window.lastHostToken = proposal.token }))");
        const requestHostCard = async (request, title) => {
          await draft(request);
          await js("document.querySelector('.work .submit-turn').click()");
          await wait(`${button("确认", card)}?.closest('article')?.querySelector('${card} > strong')?.textContent === ${JSON.stringify(title)}`);
          assert.ok(await js(`(() => {
            const card = document.querySelector('${card}'), article = card.closest('article');
            const c = card.getBoundingClientRect(), a = article.getBoundingClientRect();
            return a.left <= c.left && c.right <= a.right && c.width > 0 &&
              !card.textContent.includes(window.lastHostToken) && !card.textContent.includes('hostAction');
          })()`));
        };
        await requestHostCard("宿主确认测试（曲风库）", "查看曲风库");
        await click("确认", card);
        await wait(`document.querySelector('${card} p[role=status]')?.textContent.includes(' · ') && !document.querySelector('${card} button')`);
        assert.match(await js("desktop.confirmHostAction(window.lastHostToken).then(() => 'unexpected', error => error.message)"), /提议已过期/);
        await requestHostCard("宿主确认测试（融合）", "融合并保存曲风");
        await click("确认", card);
        await wait(`document.querySelector('${card} p')?.textContent.includes('请先选择两种曲风')`);
        await click("继续对话", card);
        await wait(`document.activeElement === ${composer} && ${composer}.value.includes('请先选择两种曲风')`);
        await requestHostCard("宿主确认测试（曲风库）", "查看曲风库");
        await click("取消", card);
        await wait(`document.querySelector('${card} p')?.textContent === '已取消提议。'`);
        await requestHostCard("宿主确认测试（曲风库）", "查看曲风库");
        await js(`desktop.command(${currentProject}, '/tracks')`);
        await wait(`!!document.querySelector('${card} [role=alert]') && !document.querySelector('${card} button')`);
        await js("window.stopHostCapture(); delete window.stopHostCapture; delete window.lastHostToken");
        if (studioOpen) { await studioToggle(); await wait("!!document.querySelector('.studio')"); }
        await openModels();await click("管理模型连接…");
        assert.ok(temperatures.some((temperature, i) => temperature === 0.35 && modelCalls[i][0] === "studio-local"));
        await wait("!!document.querySelector('dialog[open]')");
        await js("document.querySelector('.provider-actions summary').click()");
        await click("删除供应商");await click("确认删除");
        await wait(
          "document.querySelector('.model-trigger').textContent==='配置模型'",
        );
      } finally {
        providerServer.closeAllConnections();
        providerServer.close();
      }
      await js("document.querySelector('[aria-label=关闭模型设置]').click()");
      await draft("/");
      await wait("document.querySelectorAll('.slash-menu button').length===13");
      assert.deepEqual(await js(`Array.from(document.querySelectorAll('.slash-menu button'),
        button => [button.firstChild.textContent.trim(), !!button.querySelector('small')?.textContent])`),
        ["/read", "/learn-audio", "/imitate", "/transcribe", "/restyle", "/fuse", "/tracks",
          "/play", "/stop", "/pack", "/export", "/compact", "/help"].map((command) => [command, true]));
      await draft("/tracks");
      await js("document.querySelector('[aria-label=发送]').click()");
      await wait(
        "[...document.querySelectorAll('.user-turn p')].some(p=>p.textContent==='/tracks')",
      );
      const undoButton = "document.querySelector('.history-controls [aria-label=撤销]')";
      const redoButton = "document.querySelector('.history-controls [aria-label=重做]')";
      await wait(`${undoButton}?.disabled && ${redoButton}?.disabled`);
      assert.deepEqual(await js(`[${undoButton}, ${redoButton}].map(button => [
        button.textContent.trim(), button.querySelector('svg')?.getAttribute('width'),
        button.querySelector('.sr-only')?.textContent,
      ])`), [["撤销", "15", "撤销"], ["重做", "15", "重做"]]);
      assert.equal(await js("document.querySelector('.bar .bar-primary').firstElementChild.className"), "history-controls");
      await click("添加第一条音轨");
      await wait("document.querySelectorAll('.preset-list>div').length>1");
      const referenceDock = "document.querySelector('#studio-pane .reference-setup')";
      const referenceTrigger = "document.querySelector('.arranger [data-reference-trigger]')";
      const moreBarTrigger = "document.querySelector('.arranger .bar .bar-more-trigger')";
      const openReference = async () => {
        await wait(`${referenceTrigger} && !${referenceTrigger}.disabled`);
        await js(moreBarTrigger + ".click()");
        await wait("!!document.querySelector('#arranger-more-menu:popover-open')");
        await js(referenceTrigger + ".click()");
        await wait(referenceDock);
      };
      const closeReference = async () => {
        await js("document.querySelector('.reference-setup [aria-label=关闭参考曲]').click()");
        await wait("!" + referenceDock);
      };
      const checkDockLayout = async (selector = ".sound-browser") => {
        const layout = await js(`(() => {
          const dock = document.querySelector('#studio-pane ' + ${JSON.stringify(selector)});
          const arranger = document.querySelector('#studio-pane .arranger');
          const timeline = arranger.querySelector('.timeline');
          const bounds = dock.getBoundingClientRect();
          const arrangerBounds = arranger.getBoundingClientRect();
          const timelineBounds = timeline.getBoundingClientRect();
          // The arranger clips its scrolling contents to the visible viewport.
          const visibleTop = Math.max(timelineBounds.top, arrangerBounds.top);
          const visibleBottom = Math.min(timelineBounds.bottom, arrangerBounds.bottom);
          const target = document.elementFromPoint(timelineBounds.left + timelineBounds.width / 2,
            (visibleTop + visibleBottom) / 2);
          const next = arranger.nextElementSibling;
          const adjacent = next === dock || (next?.classList.contains('studio-split-resize') && next.nextElementSibling === dock);
          return { adjacent, dockTop: bounds.top,
            dockHeight: bounds.height, arrangerBottom: arrangerBounds.bottom, visibleTop, visibleBottom,
            timelineHit: timeline.contains(target) };
        })()`);
        assert.ok(layout.adjacent && layout.dockHeight > 0 && layout.arrangerBottom <= layout.dockTop + 1 &&
          layout.visibleBottom > layout.visibleTop && layout.visibleBottom <= layout.dockTop + 1 && layout.timelineHit,
          JSON.stringify(layout));
      };
      // At compact widths the empty prompt is already hidden even without a dock.
      assert.equal(await js("getComputedStyle(document.querySelector('.arranger-empty')).display"), "none");
      await checkDockLayout();
      const collapseDock = "document.querySelector('[aria-label=折叠音色库][aria-expanded=true]')";
      const expandDock = "document.querySelector('[aria-label=展开音色库][aria-expanded=false]')";
      await js(`${collapseDock}.click()`);
      await wait(`${expandDock} && !document.querySelector('.sound-browser-body')`);
      await checkDockLayout();
      await js(`${expandDock}.click()`);
      await wait(`${collapseDock} && document.querySelectorAll('.preset-list>div').length > 1`);
      const wideSize = win.getSize();
      win.setContentSize(820, 600);
      await wait("innerWidth <= 950 && document.querySelector('.desktop-shell').dataset.workspaceView === 'studio'");
      await openReference();
      await wait("!document.querySelector('.sound-browser')");
      assert.equal(await js("getComputedStyle(document.querySelector('.arranger-empty')).display"), "none");
      await checkDockLayout(".reference-setup");
      assert.equal(await js("document.activeElement.getAttribute('aria-label')"), "关闭参考曲");
      assert.equal(await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',
        { key: 'Escape', bubbles: true, cancelable: true }))`), false);
      await wait(`!${referenceDock} && document.activeElement === ${moreBarTrigger}`);
      await click("＋ 音轨");
      await wait("document.querySelector('.sound-browser')");
      await checkDockLayout();
      assert.deepEqual(await js("[innerWidth,innerHeight]"), [820,600]);
      const mixerTrigger = "document.querySelector('.arranger [data-mixer-trigger]')";
      for (const [label, selector, inMore] of [
        ["调音台",".mixer-panel", false], ["参考曲",".reference-setup", true], ["调音台",".mixer-panel", false],
        ["＋ 音轨",".sound-browser", false], ["参考曲",".reference-setup", true], ["＋ 音轨",".sound-browser", false],
        ["调音台",".mixer-panel", false],
      ]) {
        if (inMore) await clickMore(label);
        else await click(label);
        await wait(`document.activeElement.closest('${selector}')`);
        assert.equal(await js("document.querySelectorAll('.sound-browser,.reference-setup,.mixer-panel').length"), 1);
        await checkDockLayout(selector);
        assert.equal(await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}))"), true);
      }
      assert.equal(await js("document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))"), false);
      await wait(`!document.querySelector('.mixer-panel') && document.activeElement === ${mixerTrigger}`);
      await click("＋ 音轨");
      await wait("document.querySelector('.sound-browser')");
      win.setSize(...wideSize);
      await wait("innerWidth > 950 && document.querySelector('.desktop-shell').dataset.workspaceView === 'split'");
      await js("document.querySelector('.sound-browser').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))");
      await wait("!document.querySelector('.sound-browser')");
      await click("添加第一条音轨");
      await wait("document.querySelectorAll('.preset-list>div').length>1");
      await js("document.querySelector('[aria-label=关闭音色库]').click()");
      await wait("!document.querySelector('.sound-browser')");
      await click("添加第一条音轨");
      await wait("document.querySelectorAll('.preset-list>div').length>1");
      await click("创建音轨");
      await wait(
        "document.querySelectorAll('.track-header').length===1 && !document.querySelector('.sound-browser')",
      );
      await click("运行记录");
      await wait("!!document.querySelector('.run-panel[open] .run-timeline summary')");
      await js("document.querySelector('.run-panel .run-timeline summary').click()");
      const pendingEdits = await js(`(async () => {
        const id = document.querySelector('main[data-project-id]')?.dataset.projectId;
        return (await window.desktop.syncState(id)).pendingManualEdits;
      })()`);
      assert.match(pendingEdits.at(-1).summary, /^add: /);
      await wait(`document.querySelector('.run-timeline[open] .sync-badge')?.innerText.startsWith('${pendingEdits.length} 项手动修改')`);
      await js("document.querySelector('[aria-label=关闭运行记录]').click()");
      win.setContentSize(820, 600);
      await wait("innerWidth === 820 && innerHeight === 600 && document.querySelector('.desktop-shell').dataset.workspaceView === 'studio'");
      await click("调音台");
      await wait("!!document.querySelector('.mixer-channel[data-channel=track]')");
      await checkDockLayout(".mixer-panel");
      const dockHeight = await js("document.querySelector('.mixer-panel').offsetHeight");
      await inspectChannel(js, wait, "track");
      await js("document.querySelector('.mixer-channel[data-channel=track] .fx-add').click()");
      await wait("!!document.querySelector('.mix-fx-editor')");
      const curve = "document.querySelector('.eq-response polyline').getAttribute('points')";
      const flat = await js(curve);
      assert.equal(await js("document.querySelectorAll('.eq-response :is(circle, [tabindex], [draggable])').length"), 0);
      await inputValue('.mix-fx-editor [aria-label="频段 2 dB"]', 6);
      const boost = await js(curve);
      assert.notEqual(boost, flat);
      await inputValue('.mix-fx-editor [aria-label="输出 dB"]', -3);
      assert.notEqual(await js(curve), boost);
      await js("document.querySelector('.fx-apply input').click()");
      assert.equal(await js(curve), flat);
      assert.ok(await js(`(() => {
        const input = document.querySelector('.mix-fx-editor input');
        input.focus();
        return document.activeElement === input &&
          input.dispatchEvent(new KeyboardEvent('keydown',{key:'z',ctrlKey:true,bubbles:true,cancelable:true}));
      })()`));
      await checkDockLayout(".mixer-panel");
      assert.equal(await js("document.querySelector('.mixer-panel').offsetHeight"), dockHeight);
      const rulerCanvas = ".timeline-content canvas";
      await js("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
      const hit = await js(`(() => {
        const grid = document.querySelector('.timeline-content canvas');
        const {left, top} = grid.getBoundingClientRect();
        const target = document.elementFromPoint(left + 180, top + 12);
        grid.addEventListener("pointerdown", e => { grid.dataset.hit = String(e.isTrusted); }, {once:true});
        return { grid: target === grid, left, top, target: target?.outerHTML.slice(0, 120) };
      })()`);
      assert.ok(hit.grid, JSON.stringify(hit));
      await gesture(rulerCanvas, 180, 12, 0, 0);
      assert.deepEqual(await js(`(() => {
        const grid = document.querySelector('.timeline-content canvas');
        return [grid.dataset.hit, document.activeElement.tagName, document.activeElement === grid];
      })()`), ["true", "CANVAS", true]);
      await js("document.querySelector('[aria-label=关闭调音台]').click()");
      win.setSize(...wideSize);
      await wait("innerWidth > 950 && document.querySelector('.desktop-shell').dataset.workspaceView === 'split'");
      const task = await js(
        "document.querySelector('main[data-project-id]')?.dataset.projectId",
      );
      const desktop = (code) =>
        js(
          "(async()=>{const id=" +
            JSON.stringify(task) +
            ",d=window.desktop,t=(await d.summary(id)).tracks[0].track_id;" +
            code +
            "})()",
        );
      assert.deepEqual(await desktop(`
        const input={target:t,start_bar:0,end_bar:1};
        const invalid = [{ ...input, target: 'lead' }, {...input,start_bar:-1}, {...input,start_bar:1},
          {...input,end_bar:NaN}, {...input,end_bar:Infinity}, {...input,end_bar:513},
          {...input,end_bar:'1'}, {...input,reason:'x'.repeat(257)}, {...input,scope_id:'override'}];
        return (await Promise.allSettled([...invalid.map(value=>d.lockScope(id,value)),
          d.unlockScope(id,''),d.unlockScope(id,'x'.repeat(257))])).map(result=>result.status);
      `), Array(11).fill("rejected"));
      await click("锁定当前试听区间");
      await wait("!!document.querySelector('[aria-label^=移除锁定]')");
      assert.deepEqual(await desktop("return (await d.syncState(id)).invariants.lockedScopes.map(({target,start_bar,end_bar})=>[target,start_bar,end_bar]);"), [["all", 0, 4]]);
      await js("document.querySelector('[aria-label^=移除锁定]').click()");
      await wait("!document.querySelector('[aria-label^=移除锁定]')");
      await js("document.querySelector('.preset-pill').click()");
      await wait("document.querySelectorAll('.preset-list>div').length>1");
      const sourceRevision = await desktop(
        "return (await d.summary(id)).revision",
      );
      await js(
        "document.querySelectorAll('.preset-list>div')[1].lastElementChild.click()",
      );
      await wait("!!document.querySelector('[aria-label=停止试听]')");
      await js("document.querySelector('[aria-label=停止试听]')?.click()");
      assert.equal(
        await desktop("return (await d.summary(id)).revision"),
        sourceRevision,
      );
      await js(
        "document.querySelectorAll('.preset-list>div')[1].firstElementChild.click()",
      );
      await click("绑定音色");
      await wait("!document.querySelector('.sound-browser')");
      assert.equal(
        await desktop("return (await d.summary(id)).tracks.length"),
        1,
      );
      const track = await desktop("return t"),
        clips =
          "(await window.desktop.clips(" +
          JSON.stringify(task) +
          "," +
          JSON.stringify(track) +
          ")).clips";
      const check = async (condition) => {
        await wait("(async()=>" + clips + condition + ")()");
        await wait(
          "document.querySelector('.arranger').getAttribute('aria-busy')==='false'",
        );
      };
      const boundRevision = await desktop(
        "return (await d.summary(id)).revision",
      );
      await wait(
        `document.querySelector('.bar .history-controls')?.title === '工程 r${boundRevision}'`,
      );
      const grid = "[aria-label=编曲网格]";
      await gesture(grid, 18, 55, 72, 0);
      await check(".some(c=>c.start===1&&c.length===4)");
      await gesture(grid, 30, 55, 36, 0);
      await check(".some(c=>c.start===3)");
      await gesture(grid, 64, 55, 90, 0, true);
      await check(".length===2");
      assert.ok(await js(`!${undoButton}.disabled && ${redoButton}.disabled`));
      const copiedClips = await js(`(async()=>${clips})()`);
      await click("撤销");
      await check(".length===1");
      assert.ok(await js(`!${redoButton}.disabled`));
      await click("重做");
      await check(".length===2");
      assert.deepEqual(await js(`(async()=>${clips})()`), copiedClips);
      assert.ok(await js(`!${undoButton}.disabled && ${redoButton}.disabled`));

      const pressFocusedKey = async (selector, keyCode, modifiers = ["control"]) => {
        assert.ok(await js(`(() => {
          const target = document.querySelector(${JSON.stringify(selector)});
          target.focus();
          return document.activeElement === target;
        })()`));
        win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      };
      await pressFocusedKey(grid, "Z");
      await check(".length===1");
      await pressFocusedKey(".track-header .track-name", "Z", ["control", "shift"]);
      await check(".length===2");
      await pressFocusedKey(".bar .transport-play", "Z");
      await check(".length===1");
      await pressFocusedKey(".bar .transport-play", "Y");
      await check(".length===2");

      const historyKeyAllowed = (selector, repeat = false) => js(`(() => {
        const target = document.querySelector(${JSON.stringify(selector)});
        target.focus();
        return target.dispatchEvent(new KeyboardEvent("keydown", {
          key: "z", ctrlKey: true, bubbles: true, cancelable: true, repeat: ${repeat},
        }));
      })()`);
      const historyRevision = await desktop("return (await d.summary(id)).revision");
      assert.equal(await historyKeyAllowed(grid, true), false);
      assert.equal(await historyKeyAllowed('.bar input[aria-label="试听起始小节"]'), true);
      assert.equal(await historyKeyAllowed(".bar select"), true);
      await js("window.dispatchEvent(new KeyboardEvent('keydown',{key:'/',ctrlKey:true,cancelable:true}))");
      await wait("!!document.querySelector('.model-settings[open] .shortcut-settings')");
      assert.equal(await historyKeyAllowed(".model-settings[open] .theme-trigger"), true);
      await js("document.querySelector('[aria-label=关闭模型设置]').click()");
      assert.equal(await desktop("return (await d.summary(id)).revision"), historyRevision);
      await openReference();
      const isolatedKeys = await js(`(() => {
        const close = document.activeElement;
        const seen = [];
        const keydown = event => seen.push(event.key);
        window.addEventListener('keydown', keydown);
        try {
          for (const key of [{key: " ", code: "Space"}, {key: "z", ctrlKey: true}, {key: "z", metaKey: true}]) {
            close.dispatchEvent(new KeyboardEvent('keydown', { ...key, bubbles: true, cancelable: true }));
          }
        } finally { window.removeEventListener('keydown', keydown); }
        return seen;
      })()`);
      assert.deepEqual(isolatedKeys, []);
      assert.equal(await desktop("return (await d.summary(id)).revision"), historyRevision);
      assert.equal(await js("document.querySelector('.transport-play').getAttribute('aria-pressed')"), "false");
      await closeReference();
      await wait(`document.activeElement === ${moreBarTrigger}`);

      await click("撤销");
      await check(".length===1");
      const arrangerKey = (key, extra = {}) =>
        js(`document.querySelector(${JSON.stringify(grid)}).dispatchEvent(new KeyboardEvent('keydown',{
          key:${JSON.stringify(key)}, bubbles:true, cancelable:true, ...${JSON.stringify(extra)}
        }))`);
      await gesture(grid, 65, 55, 0, 0);
      await arrangerKey("d", { ctrlKey: true });
      await check(".some(c=>c.start===7)&&" + clips + ".length===2");
      await arrangerKey("Delete");
      await check(".length===1");
      await arrangerKey("v");
      assert.ok(
        await js(
          "!![...document.querySelectorAll('.bar button[aria-pressed=true]')].find(b=>b.textContent==='选择')",
        ),
      );
      await arrangerKey("b");
      await js(`(() => {
        const grid = document.querySelector(${JSON.stringify(grid)});
        const r = grid.getBoundingClientRect();
        grid.dispatchEvent(new MouseEvent('contextmenu',{
          bubbles:true, cancelable:true, button:2, clientX:r.left+65, clientY:r.top+55,
        }));
      })()`);
      await wait(
        "document.querySelector('.clip-context-menu')?.textContent.includes('在播放头分割')",
      );
      await click("编辑音符");
      await wait("!!document.querySelector('.piano-roll')");
      assert.equal(await js("document.querySelector('[aria-label=音符网格]').height"), 73 * 16);
      assert.equal(await js("document.querySelector('[aria-label=音阶高亮]').value"), "major");
      assert.equal(await js(`document.querySelector('.roll-scroll').dispatchEvent(new WheelEvent('wheel',
        {ctrlKey:true,deltaY:-100,cancelable:true,bubbles:true}))`), false);
      await wait("Number(document.querySelector('[aria-label=卷帘水平缩放]').value)>80");
      await js(`(() => {
        const zoom = document.querySelector('[aria-label=卷帘水平缩放]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(zoom,80);
        zoom.dispatchEvent(new Event('input',{bubbles:true}));
      })()`);
      await wait("document.querySelector('[aria-label=卷帘水平缩放]').value==='80'");
      await js("document.querySelector('.roll-scroll').scrollIntoView({block:'center',inline:'nearest'})");
      const offset = await js(
        "document.querySelector('.roll-scroll').scrollTop",
      );
      await gesture("[aria-label=音符网格]", 12, offset + 40, 62, 0);
      await check("[0].notes.length===1");
      await gesture("[aria-label=音符网格]", 30, offset + 40, 0, 0);
      await click("应用相对力度");
      await check("[0].notes[0].velocity===86");
      await click("撤销");
      await check("[0].notes[0].velocity===80");
      await clickMore("选区力度");
      await wait("document.querySelector('[aria-label=调整选区力度]')?.textContent.includes('小节')");
      await js("document.querySelector('[aria-label=调整选区力度]').requestSubmit()");
      await check("[0].notes[0].velocity===75");
      await wait("document.querySelector('.transport-status')?.textContent.includes('已调整 1 个音符')");
      await click("撤销");
      await check("[0].notes[0].velocity===80");
      await js("document.querySelector('[aria-label=力度轨]').scrollIntoView({block:'nearest',inline:'nearest'})");
      await gesture("[aria-label=力度轨]", 21, 40, 0, -22);
      await check("[0].notes[0].velocity!==80");
      await click("撤销");
      await check("[0].notes[0].velocity===80");
      await js("document.querySelector('.roll-scroll').scrollIntoView({block:'center',inline:'nearest'})");
      await gesture("[aria-label=音符网格]", 92, offset + 88, 60, 0);
      await check("[0].notes.length===2");
      await gesture("[aria-label=音符网格]", 168, offset + 120, 72, 0);
      await check("[0].notes.length===3");
      const beforeBrush = await desktop("return (await d.summary(id)).revision");
      await js("document.querySelector('[aria-label=力度轨]').scrollIntoView({block:'nearest',inline:'nearest'})");
      await gesture("[aria-label=力度轨]", 21, 65, 160, -50);
      await check("[0].notes.every(n=>n.velocity!==80) && new Set(" + clips + "[0].notes.map(n=>n.velocity)).size===3");
      assert.equal(await desktop("return (await d.summary(id)).revision"), beforeBrush + 1);
      await click("撤销");
      await check("[0].notes.every(n=>n.velocity===80)");
      await gesture("[aria-label=音符网格]", 30, offset + 40, 0, 0);
      await gesture(
        "[aria-label=音符网格]",
        110,
        offset + 88,
        0,
        0,
        false,
        1,
        true,
      );
      await click("应用相对力度");
      await check("[0].notes.filter(n=>n.velocity===86).length===2");
      await click("撤销");
      await check("[0].notes.every(n=>n.velocity===80)");
      const key = (key, extra = {}) =>
        js(`document.querySelector('[aria-label=音符网格]').dispatchEvent(new KeyboardEvent('keydown',{
        key:${JSON.stringify(key)}, bubbles:true, cancelable:true, ...${JSON.stringify(extra)}
      }))`);
      const notesBeforeNudge = await js(`(async()=> (${clips})[0].notes)()`);
      await js("document.querySelector('[aria-label=音符网格]').focus()");
      await key("a", { ctrlKey: true });
      await key("ArrowUp");
      await check(
        `[0].notes.every(n=>n.pitch===${JSON.stringify(Object.fromEntries(notesBeforeNudge.map((n) => [n.note_id, n.pitch + 1])))}[n.note_id])`,
      );
      await click("撤销");
      await check(
        `[0].notes.every(n=>n.pitch===${JSON.stringify(Object.fromEntries(notesBeforeNudge.map((n) => [n.note_id, n.pitch])))}[n.note_id])`,
      );
      await click("+8va");
      await check(
        `[0].notes.every(n=>n.pitch===${JSON.stringify(Object.fromEntries(notesBeforeNudge.map((n) => [n.note_id, n.pitch + 12])))}[n.note_id])`,
      );
      await click("撤销");
      await check(
        `[0].notes.every(n=>n.pitch===${JSON.stringify(Object.fromEntries(notesBeforeNudge.map((n) => [n.note_id, n.pitch])))}[n.note_id])`,
      );
      await js("document.querySelector('[aria-label=音符网格]').focus()");
      await key("d", { ctrlKey: true });
      await check("[0].notes.length===6 && " + clips + "[0].length>4");
      await click("撤销");
      await check("[0].notes.length===3 && " + clips + "[0].length===4");
      await click("琴键发声");
      const preAudition = await desktop(
        "return (await d.summary(id)).revision",
      );
      await js(
        "document.querySelector('[aria-label=钢琴键盘]').dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}))",
      );
      assert.equal(
        await desktop("return (await d.summary(id)).revision"),
        preAudition,
      );
      const rollHead = "document.querySelector('.roll-playhead')";
      const rollAudio = "document.querySelector('.playback-strip audio')";
      const rollWidths = "['.roll-scroll', '.roll-grid', '.velocity-scroll'].map(s => document.querySelector(s).scrollWidth)";
      const clipStartSeconds = await desktop(`
        const { timeline } = await d.summary(id);
        const { clips } = await d.clips(id, t);
        return clips[0].start * 60 / timeline.bpm;
      `);
      await inputValue('[aria-label="试听起始小节"]', 1);
      await inputValue('[aria-label="试听结束小节"]', 8);
      await click("▶ 播放");
      await wait(`${rollHead} && ${rollAudio}?.readyState >= 2`);
      await js(`${rollAudio}.currentTime = ${clipStartSeconds + 0.25}`);
      await wait(`${rollHead}?.getClientRects().length === 1`);
      const inRangeWidths = await js(rollWidths);
      await js(`${rollAudio}.currentTime = ${rollAudio}.duration * 0.9`);
      await wait(`${rollAudio}?.seeking === false && ${rollHead}?.style.display === 'none'`);
      assert.deepEqual(await js(`[${rollHead}.getClientRects().length, ${rollHead}.style.transform]`), [0, "translateX(0px)"]);
      assert.deepEqual(await js(rollWidths), inRangeWidths);
      await click("停止");
      const auditionTrack = await desktop("return (await d.summary(id)).tracks.find(track => track.track_id === t).name");
      await click("试听此片段");
      await wait(`document.querySelector('.bar .transport-playback-state')?.textContent === ${JSON.stringify("单轨「" + auditionTrack + "」")}`);
      assert.equal(
        await desktop("return (await d.summary(id)).revision"),
        preAudition,
      );
      await js("document.querySelector('[aria-label=关闭钢琴卷帘]').click()");
      await click("调音台");
      await wait("document.querySelectorAll('.mixer-channel').length===4");
      const idleMixer = "document.querySelector('.arranger').getAttribute('aria-busy')==='false'";
      const lock = "document.querySelector('.mixer-buttons .mix-lock')";
      await js(lock + ".click()");
      await wait(lock + ".ariaPressed === 'true' && " + idleMixer);
      assert.equal(await desktop("return (await d.syncState(id)).invariants.lockedScopes[0].target === t"), true);
      await js(lock + ".click()");
      await wait(lock + ".ariaPressed === 'false' && " + idleMixer);
      assert.equal(await desktop("return (await d.syncState(id)).invariants.lockedScopes.length"), 0);
      const fullState = `(await window.desktop.summary('${task}'))`;
      const updated = async condition => wait(`(async()=> ${idleMixer} && ${condition})()`);
      const reverb = ".mixer-channel[data-channel=return]";
      await inputValue(reverb + " input[aria-label$=增益]", "-6");
      await js(`document.querySelector('${reverb} input[aria-label$=增益]').dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}))`);
      await updated(fullState + ".mix_buses?.returns?.[0]?.gain_db === -6");
      await inspectChannel(js, wait, "return");
      await js(`document.querySelector('${reverb} .fx-open').click()`);
      await inputValue(".mix-fx-editor [aria-label=阻尼]", "0.65");
      await click("应用调整");
      await updated(fullState + ".mix_buses?.returns?.[0]?.effects[0].parameters.damping === 0.65");
      await click("撤销");
      await updated(fullState + ".mix_buses?.returns?.[0]?.effects[0].parameters.damping === undefined");
      await click("撤销");
      await updated("!" + fullState + ".mix_buses?.returns");
      await click("返回通道");
      await inspectChannel(js, wait, "track");
      await js("document.querySelector('.mixer-channel[data-channel=track] .fx-add').click()");
      assert.equal(await js("document.querySelectorAll('.eq-band select').length"), 6);
      await click("软饱和");
      await inputValue(".mix-fx-editor [aria-label='驱动 dB']", "8");
      await click("插入效果");
      await updated(fullState + ".tracks[0].effects.some(e => e.effect_id==='saturation' && e.parameters.drive_db===8)");
      await click("撤销");
      await updated("!" + fullState + ".tracks[0].effects.some(e => e.effect_id==='saturation')");
      const strip = ".mixer-channel[data-channel=track]";
      const press = async selector => {
        const element = "document.querySelector(" + JSON.stringify(selector) + ")";
        await wait(element + "?.disabled === false");
        await js(element + ".click()");
      };
      const chain = fullState + ".tracks[0].effects";
      const insert = async label => {
        await press(strip + " .fx-add");
        await click(label);
        await click("插入效果");
        await wait("!document.querySelector('.mix-fx-editor') && " + idleMixer);
      };
      await press(reverb + " .mixer-buttons button");
      await updated(fullState + ".mix_buses.returns[0].mute === true");
      await inputValue(reverb + " input[aria-label$=声像]", "-25");
      await js(`document.querySelector('${reverb} input[aria-label$=声像]').dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}))`);
      await updated(fullState + ".mix_buses.returns[0].pan === -0.5");
      await click("撤销");
      await updated(fullState + ".mix_buses.returns[0].pan !== -0.5");
      await click("撤销");
      await updated("!" + fullState + ".mix_buses?.returns");
      await insert("限幅器");
      await insert("合唱");
      await press(strip + " .fx-add");
      await click("延迟");
      const bpm = await desktop("return (await d.summary(id)).timeline.bpm");
      await press(".delay-beats button:nth-of-type(3)");
      const ms = Math.round(45000 / bpm * 100) / 100;
      assert.equal(await js("document.querySelector('.mix-fx-editor [aria-label=\"时间 ms\"]').valueAsNumber"), ms);
      await inputValue('.mix-fx-editor [aria-label="高通 Hz"]', 90);
      await inputValue('.mix-fx-editor [aria-label="低通 Hz"]', 8800);
      await click("插入效果");
      await updated(chain + ".some(f => f.effect_id === 'delay' && f.parameters.time_ms === " + ms +
        " && f.parameters.hp_freq === 90 && f.parameters.lp_freq === 8800)");
      const order = chain + ".map(f => f.effect_id).join(',')";
      await press(strip + " [aria-label=上移延迟]");
      await updated(order + " === 'delay,chorus,limiter'");
      await press(strip + " [aria-label=下移延迟]");
      await updated(order + " === 'chorus,delay,limiter'");
      assert.equal(await js("document.querySelector('[aria-label=下移延迟]').disabled"), true);
      assert.equal(await js("document.querySelectorAll('[aria-label=上移限幅器]').length"), 0);
      await press(strip + " [aria-label=旁通合唱]");
      await updated(chain + "[0].bypassed === true");
      await insert("压缩器");
      await press(strip + " [data-effect=compressor] .fx-open");
      await inputValue('.mix-fx-editor [aria-label="湿声"]', 0.48);
      await click("应用调整");
      await updated(chain + "[2].parameters.blend === 0.48");
      await js(`(() => { const input = document.querySelector('[aria-label=侧链源]');
        input.value = 'reverb'; input.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await updated(fullState + ".mix_buses?.sidechains?.[0]?.source_id === 'reverb'");
      await click("返回通道");
      await press(strip + " [aria-label=删除压缩器]");
      await updated(order + " === 'chorus,delay,limiter' && !" + fullState + ".mix_buses?.sidechains?.length");
      await click("撤销");
      await updated(chain + "[2].effect_id === 'compressor' && " + fullState + ".mix_buses.sidechains[0].source_id === 'reverb'");
      for (const name of ["压缩器", "合唱", "延迟", "限幅器"]) {
        await press(strip + " [aria-label=删除" + name + "]");
        await wait("!document.querySelector('" + strip + " [aria-label=删除" + name + "]') && " + idleMixer);
      }
      await pressFocusedKey(strip + " input[aria-label$=增益]", "Left", ["shift"]);
      await updated(fullState + ".tracks[0].mix.volume_db === -0.01");
      await pressFocusedKey(strip + " input[aria-label$=增益]", "Right", ["shift"]);
      await updated(fullState + ".tracks[0].mix.volume_db === 0");
      for (const [name, value] of [
        ["Trim", -3],
        ["声像", 25],
        ["增益", -6],
      ]) {
        await js(`(() => {
          const input = [...document.querySelectorAll('.mixer-fader input')].find(input => input.ariaLabel.endsWith(${JSON.stringify(name)}));
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${value});
          input.dispatchEvent(new Event('input',{bubbles:true}));
          input.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}));
        })()`);
        const field = name === "声像" ? "pan" : name === "Trim" ? "input_trim_db" : "volume_db";
        await wait(
          `(async()=> (await window.desktop.summary(${JSON.stringify(task)})).tracks[0].mix.${field}===${name === "声像" ? 0.5 : value})()`,
        );
        await wait(
          "document.querySelector('.arranger').getAttribute('aria-busy')==='false'",
        );
        await js(`Array.from(document.querySelectorAll('.mixer-fader')).find(label =>
          label.querySelector('span').textContent === ${JSON.stringify(name)}).querySelector('output')
          .dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`);
        await wait(`(async()=> (await window.desktop.summary(${JSON.stringify(task)})).tracks[0].mix.${field}===0)()`);
        await wait("document.querySelector('.arranger').getAttribute('aria-busy')==='false'");
      }
      win.setContentSize(1360, 930);
      await js(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
      );
      await screenshot("arranger-linux.png");
      win.setContentSize(1360, 820);
      await click("调音台");
      await desktop(
        "for(let i=1;i<32;i++){const s=await d.add(id,'测试 '+i,'gm.piano');await d.note(id,s.addedTrack,48+i,i===31?1199:i*32,1,72,s.revision);}return true;",
      );
      await wait("document.querySelectorAll('.track-header').length===32");
      const beforeOverview = await desktop(
        "return (await d.summary(id)).revision",
      );
      const overview = "canvas[aria-label=全曲概览]";
      await gesture(overview, 250, 12, 0, 0);
      await wait("document.querySelector('.timeline').scrollLeft > 0");
      const scrolled = await js(
        "document.querySelector('.timeline').scrollLeft",
      );
      await gesture(overview, 250, 12, -100, 0);
      assert.ok(
        (await js("document.querySelector('.timeline').scrollLeft")) < scrolled,
      );
      await js(
        `document.querySelector(${JSON.stringify(overview)}).dispatchEvent(new MouseEvent('dblclick',{bubbles:true}))`,
      );
      await wait("document.querySelector('.timeline').scrollLeft === 0");
      assert.equal(
        await desktop("return (await d.summary(id)).revision"),
        beforeOverview,
      );
      const timings = await js(
        "(async()=>{const rows=[...document.querySelectorAll('.track-header')],times=[];for(const row of rows.slice(1)){const t=performance.now();row.querySelector('.track-name').click();await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));if(row.dataset.selected!=='true')throw Error('track selection lost');times.push(performance.now()-t)}return times.sort((a,b)=>a-b)})()",
      );
      writeFileSync(
        path.join(dir, "cached-selection.json"),
        JSON.stringify({
          tracks: 32,
          bpm: 120,
          end_beat: 1200,
          selections: timings.length,
          p95_ms: timings[Math.ceil(timings.length * 0.95) - 1],
        }),
      );
      await createProject("第三项目");
      await wait("document.querySelectorAll('.project-folder').length===3");
      await wait(
        "JSON.parse(localStorage.getItem('music-workspace')).projects.length===3",
      );
      const newThread = await js(currentProject);
      const firstThread = await js(currentThread);
      const newThreadRow = `document.querySelector('.thread-row[data-project-id="${newThread}"] .task-link')`;
      await wait(`${newThreadRow}?.ariaCurrent === 'page' &&
        ${newThreadRow}.closest('.project-folder').querySelector('.project-heading button span').textContent === '第三项目'`);
      assert.ok(await js(`${newThreadRow}.parentElement.draggable`));
      const songTitle = "归档中的曲名";
      await wait("!!document.querySelector('.edit-song:enabled')");
      await js("document.querySelector('.edit-song').click()");
      await inputValue(".song-title input", songTitle);
      await click("保存", ".song-title");
      await wait(`${newThreadRow}.textContent.trim() === ${JSON.stringify(songTitle)}`);
      const openThreadMenu = () => js("document.querySelector('.thread-picker > summary').click()");
      await openThreadMenu();
      await click("重命名对话", ".thread-picker");
      await inputValue(".thread-picker input", "旧对话");
      await click("保存名称", ".thread-picker");
      await wait("document.querySelector('.thread-picker > summary').textContent.includes('旧对话')");
      await openThreadMenu();
      await click("归档对话", ".thread-picker");
      await wait(`${currentThread} !== ${JSON.stringify(firstThread)} && ${currentProject} === ${JSON.stringify(newThread)}`);
      const replacement = await js(currentThread);
      await js("document.querySelector('#project-sidebar:not([hidden]) button[title^=搜索对话]').click()");
      await inputValue("[aria-label=搜索标题或消息]", songTitle);
      await wait("document.querySelectorAll('#search-results [role=option]').length === 2");
      assert.equal(await js("document.querySelector('#search-results [role=option]').id"), "hit-" + replacement);
      await js("document.querySelector('#search-results [role=option]:last-child').click()");
      await wait(`${currentThread} === ${JSON.stringify(firstThread)} && document.querySelector('.work > header').textContent.includes('已归档')`);
      await openThreadMenu();
      await click("恢复对话", ".thread-picker");
      await wait(`${currentThread} === ${JSON.stringify(firstThread)} && !document.querySelector('.work > header').textContent.includes('已归档')`);
      await js(`document.querySelector('.thread-row[data-project-id="${task}"] .task-link').click()`);
      await wait(`${currentProject} === ${JSON.stringify(task)}`);
      // Hold a provider request open while an edit traverses the real preload/IPC bridge.
      const { createServer } = require("node:http");
      const { once } = require("node:events");
      const server = createServer();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const incoming = once(server, "request");
      try {
        const baseUrl = "http://127.0.0.1:" + server.address().port;
        await desktop(`window.modelProbe = d.providers.test(id, {
          name:"Mock", modelId:"test", baseUrl:${JSON.stringify(baseUrl)}
        }); window.unsubscribeSync = d.onSyncState((taskId, state) => {
          if(taskId === id) window.lastSync = state;
        });`);
        const [, response] = await incoming;
        const revision = await desktop(
          "return (await d.gain(id,t,-5,(await d.summary(id)).revision)).revision",
        );
        assert.equal(response.destroyed, false);
        response.end(JSON.stringify({choices:[]}));
        assert.ok((await js("window.modelProbe")).ok);
        await wait("window.lastSync?.revision === " + revision);
        assert.deepEqual(
          await desktop("return d.syncState(id)"),
          await js("window.lastSync"),
        );
        await js("window.unsubscribeSync()");
      } finally {
        server.closeAllConnections();
        server.close();
      }
      await js(
        "document.querySelector('.project-folder:last-of-type .task-link').click()",
      );
      await js(`(async()=> {
        const id = ${JSON.stringify(newThread)}, d = window.desktop;
        const s = await d.add(id, '恢复测试贝斯', 'gm.unknown');
        if (!s.bindError) throw Error('expected unbound track');
        await d.note(id, s.addedTrack, 48, 0, 1, 90, s.revision);
      })()`);
      await wait(
        "document.querySelector('.preset-pill')?.textContent === '未绑定音色'",
      );
      await click("▶ 播放");
      await wait(
        "document.querySelector('.transport-status')?.textContent.includes('恢复测试贝斯')",
      );
      await click("自动绑定默认音色并试听");
      await wait(
        "(()=>{const a=document.querySelector('.playback-strip audio');return a?.src.startsWith('master-media:') && a.readyState>=2 && !a.paused && a.currentTime>0})()",
      );
      await wait(
        "document.querySelector('.preset-pill')?.textContent === 'gm.acoustic_bass'",
      );
      const beforeTargetDraft = await js("document.querySelector('[aria-label=创作想法]').value");
      await draft("把这条降 3 dB。");
      await wait("document.querySelector('[aria-label=对话选区]')?.textContent.includes('先在编曲台选中')");
      const currentMessages = threadState('state.messages.length', JSON.stringify(newThread));
      const countBeforeTarget = await js(currentMessages);
      await js("document.querySelector('[aria-label=创作想法]').form.requestSubmit()");
      assert.equal(await js("document.querySelector('[aria-label=创作想法]').value"), "把这条降 3 dB。");
      assert.equal(await js(currentMessages), countBeforeTarget);
      await draft(beforeTargetDraft);
      await js("document.querySelector('.track-name').click()");
      await wait("document.querySelector('[aria-label=对话选区]')?.textContent.includes('随消息发送 · 恢复测试贝斯')");
      await click("仅选中轨");
      await wait(
        "document.querySelector('.playback-scope button:last-child').ariaPressed==='true'",
      );
      const stemRev = await js(
        `(async()=> (await window.desktop.summary(${JSON.stringify(newThread)})).revision)()`,
      );
      await arrangerKey(" ", { code: "Space" });
      await wait(
        "document.querySelector('.bar .transport-playback-state')?.textContent === '单轨「恢复测试贝斯」'",
      );
      assert.equal(
        await js(
          `(async()=> (await window.desktop.summary(${JSON.stringify(newThread)})).revision)()`,
        ),
        stemRev,
      );
      const bassThread = JSON.stringify(newThread);
      const bassOriginal = await js(`(async()=> {
        const d=window.desktop, id=${bassThread};
        return (await d.clips(id, (await d.summary(id)).tracks[0].track_id)).clips;
      })()`);
      await clickMore("重编贝斯");
      await wait("document.querySelector('[aria-label=生成贝斯候选]')?.textContent.includes('分析音频、校准并保存和弦')");
      await js(`(() => {
        const input = document.querySelector('[aria-label=生成贝斯候选] input');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Am F C G');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await click("生成候选");
      await wait("document.querySelector('[aria-label=贝斯候选对比]')?.textContent.includes('指定和弦')", 900);
      await wait("document.querySelector('.playback-strip audio')?.readyState >= 2");
      const auditionUrl = await js("document.querySelector('.playback-strip audio').src");
      const changeAuditionEnd = value => js(`(() => {
        const input = document.querySelector('[aria-label=试听结束小节]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(String(value))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await changeAuditionEnd(3);
      await wait("document.querySelector('[aria-label=对话选区]')?.textContent.includes('1–3 小节') && document.querySelector('.playback-strip audio')?.paused");
      assert.equal(await js("!!" + button("应用候选")), false);
      await click("返回候选选区");
      await wait("document.querySelector('[aria-label=对话选区]')?.textContent.includes('1–4 小节') && !!" + button("应用候选"));
      assert.equal(await js("document.querySelector('.playback-strip audio').src"), auditionUrl);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), stemRev);
      await js("document.querySelector('.audition-loudness summary').click()");
      assert.match(await js("document.querySelector('.audition-loudness').innerText"), /原版 A · -?[\d.]+ LUFS · 真峰值 -?[\d.]+ dBTP/);
      assert.match(await js("document.querySelector('.audition-loudness').innerText"), /候选 B · -?[\d.]+ LUFS · 真峰值 -?[\d.]+ dBTP/);
      const defaultVolume = await js("document.querySelector('.playback-strip audio').volume");
      await js("(()=>{const a=document.querySelector('.playback-strip audio');a.pause();a.currentTime=0.6})()");
      await click("音量匹配");
      await wait("document.querySelector('.audition-loudness summary').textContent.includes('目标')");
      const matchedB = await js("document.querySelector('.playback-strip audio').volume");
      await click("原版 A");
      await wait(`(() => {
        const a = document.querySelector('.playback-strip audio');
        return document.querySelector('.bar .transport-playback-state')?.textContent === '原版' &&
          a.readyState >= 1 && a.paused && Math.abs(a.currentTime - 0.6) < 0.05;
      })()`);
      const matchedA = await js("document.querySelector('.playback-strip audio').volume");
      assert.ok(matchedA <= defaultVolume && matchedB <= defaultVolume);
      assert.ok(Math.min(matchedA, matchedB) < defaultVolume);
      await click("音量匹配");
      await wait("!document.querySelector('.audition-loudness summary').textContent.includes('目标')");
      assert.equal(await js("document.querySelector('.playback-strip audio').volume"), defaultVolume);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), stemRev);
      const noteText = "这一拍的贝斯留点空间";
      await click("标记此处");
      await wait("document.querySelector('.audition-notes form')?.textContent.includes('原版 A')");
      await js(`(() => {
        const input = document.querySelector('[aria-label=批注文字]');
        input.value = ${JSON.stringify(noteText)};
      })()`);
      await click("保存批注");
      const [note] = await js(`JSON.parse(localStorage.getItem('audition-notes-' + ${bassThread}))`);
      assert.equal(note.revision, stemRev);
      assert.equal(note.trackId, await js(`(async()=> (await window.desktop.summary(${bassThread})).tracks[0].track_id)()`));
      assert.equal(note.variant, "original");
      assert.equal(note.bar, 1);
      assert.ok(Math.abs(note.beatInBar - 2.2) < 0.05, JSON.stringify(note));
      const messageCount = await js(threadState('state.messages.length', bassThread));
      await js(`(() => {
        const input = document.querySelector('textarea');
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '保留已有草稿');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await click("带入对话");
      await wait(`document.querySelector('textarea')?.value.includes(${JSON.stringify(noteText)})`);
      assert.match(await js("document.querySelector('textarea').value"), /^保留已有草稿\n\n试听批注/);
      assert.equal(await js(threadState('state.messages.length', bassThread)), messageCount);
      await click("候选 B");
      await wait("document.querySelector('.bar .transport-playback-state')?.textContent === '候选'");
      await click("定位");
      await wait(`(() => {
        const a = document.querySelector('.playback-strip audio');
        return document.querySelector('.bar .transport-playback-state')?.textContent === '原版' &&
          a.readyState >= 1 && a.paused && Math.abs(a.currentTime - 0.6) < 0.05;
      })()`);
      await click("舍弃候选");
      await wait("!document.querySelector('[aria-label=贝斯候选对比]')");
      assert.match(await js("document.querySelector('.audition-notes').textContent"), /这一拍的贝斯留点空间/);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), stemRev);
      await clickMore("重编贝斯");
      assert.equal(await js("document.querySelector('[aria-label=生成贝斯候选] input').value"), "Am F C G");
      await click("生成候选");
      await wait("document.querySelector('[aria-label=贝斯候选对比]')?.textContent.includes('指定和弦')", 900);
      await click("应用候选");
      await wait("document.querySelector('.transport-status')?.textContent.includes('已应用「恢复测试贝斯」')");
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), stemRev + 1);
      await click("撤销本次应用");
      await wait("document.querySelector('.arranger').getAttribute('aria-busy')==='false'");
      assert.deepEqual(await js(`(async()=> {
        const d=window.desktop, id=${bassThread};
        return (await d.clips(id, (await d.summary(id)).tracks[0].track_id)).clips;
      })()`), bassOriginal);
      const referenceFile = path.join(process.env.DESKTOP_TEST_PROFILE, "reference-chords.wav");
      writeFileSync(referenceFile, referenceChords({ sustained: true }));
      const referenceDialog = require("electron").dialog;
      const pickReference = referenceDialog.showOpenDialog;
      let refRevision = await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`);
      const calibrationInput = (bpm) => js(`(() => {
        const panel = document.querySelector('[aria-label=参考曲校准]');
        const input = panel.querySelector('[name=bpm]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(bpm)});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        const meter = panel.querySelector('[name=meter]');
        meter.value = '4/4';
        meter.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      try {
        referenceDialog.showOpenDialog = async () => ({ canceled: false, filePaths: [referenceFile] });
        await js("document.querySelector('.composer-plus').click()");
        await wait("document.querySelector('#composer-tools:popover-open')");
        await js("document.querySelector('#composer-tools [aria-label=打开参考曲]').click()");
        await wait(referenceDock);
        assert.equal(await js("document.querySelectorAll('.reference-setup').length"), 1);
        await closeReference();
        await wait("document.activeElement === document.querySelector('.composer-plus')");
        await openReference();
        await click("选择音频或 MIDI 并分析");
        await wait("document.querySelector('.reference-dock-body strong')?.textContent === 'reference-chords'");
        assert.deepEqual(await js(`Array.from(${referenceDock}.querySelectorAll('[name=meter] option'), option => option.value)`),
          ["", "2/4", "3/4", "4/4", "5/4", "6/8", "7/8", "12/8"]);
        await click("提取参考和弦");
        await wait("document.querySelector('[aria-label=参考曲校准]')?.textContent.includes('没有可用和弦')");
        assert.equal(await js("!!" + button("保存参考曲")), false);
        const facts = await js(`(async()=> {
          const d = window.desktop, id = ${bassThread};
          const ref = await d.currentReference(id);
          const preview = await d.extractReference(id, ref.reading_key, {}, "solo_monophonic");
          const asset = { previewId: preview.preview_id };
          const draft = await d.generateReferenceSkillDraft(id, asset, "Audition note");
          const saved = await d.saveProjectSkill(id, draft);
          await d.deleteProjectSkill(id, saved.id);
          const amt = await d.getAmtStatus(id);
          return { evidence: preview.fact_profile.evidence_layer, mode: preview.source_mode,
            draftMode: saved.mode, digest: saved.bodySha256, draft: draft.markdown, note: draft.listeningNote,
            providers: amt.availableProviders };
        })()`);
        assert.equal(facts.evidence, "fact");
        assert.equal(facts.mode, "solo_monophonic");
        assert.equal(facts.draftMode, "off");
        assert.match(facts.digest, /^[a-f0-9]{64}$/u);
        assert.ok(Buffer.byteLength(facts.draft) <= 8192);
        assert.equal(facts.note, "Audition note");
        assert.ok(facts.providers.includes("deterministic_draft"));
        const audioSelector = "document.querySelector('[aria-label=参考原音]')";
        await wait(audioSelector + "?.readyState >= 2");
        await js(`(async()=> {
          const audio = ${audioSelector};
          await audio.play();
          audio.pause();
          audio.currentTime = 0.5;
        })()`);
        await wait(audioSelector + "?.seeking === false");
        const originalUrl = await js(audioSelector + ".src");
        await js("Array.from(document.querySelectorAll('[aria-label=参考曲校准] summary')).find(e => e.textContent === '分析片段').click()");
        await click("以播放位置设起点");
        await js(audioSelector + ".currentTime = 9.75");
        await wait(audioSelector + "?.seeking === false");
        await click("以播放位置设终点");
        await click("分析此片段");
        await wait("document.querySelector('[aria-label=参考曲校准]')?.textContent.includes('分段分析')");
        assert.equal(await js(audioSelector + ".src"), originalUrl);
        assert.equal(await js(audioSelector + ".currentTime"), 9.75);
        // The real refine click and its grouped undo each advance the revision.
        refRevision = await checkNativeAudioIPC(js, JSON.parse(bassThread), {
          wait, click, closeReference, openReference, referenceFile, refRevision,
        });
        await wait(audioSelector + "?.readyState >= 2");
        await js(audioSelector + ".currentTime = 0.75");
        await wait(audioSelector + "?.seeking === false");
        await click("标为首拍");
        await wait("document.querySelector('[aria-label=参考曲首拍]')?.textContent.includes('0.750 秒 · 提取时生效')");
        await calibrationInput("120");
        await click("提取参考和弦");
        await wait("document.querySelector('[aria-label=参考曲校准]')?.textContent.includes('校准 r1')");
        assert.match(await js("document.querySelector('[aria-label=参考曲校准]').textContent"), /从标记的首拍 0\.750 秒划分固定小节/);
        assert.deepEqual(await js(`window.desktop.referenceHarmonySources(${bassThread})`), []);
        await js(audioSelector + ".currentTime = 1.125");
        await wait(audioSelector + "?.seeking === false");
        await click("标为首拍");
        const save = `Array.from(${referenceDock}.querySelectorAll('button')).find(button => button.textContent === '保存参考曲')`;
        await wait(`${referenceDock}.dataset.draftStale === 'true' && (${save})?.disabled`);
        await click("＋ 音轨");
        await wait(`!${referenceDock} && document.querySelector('.sound-browser')`);
        await openReference();
        await wait(`!document.querySelector('.sound-browser') && ${referenceDock}.dataset.draftStale === 'true'`);
        await wait("document.querySelector('[aria-label=参考曲首拍]')?.textContent.includes('1.125 秒 · 提取时生效')");
        await click("撤销本次首拍调整");
        await wait(`${referenceDock}.dataset.draftStale === 'false' && ${referenceDock}.textContent.includes('校准 r1')`);
        const consent = "document.querySelector('.reference-setup .reference-confidence input[type=checkbox]')";
        if (await js("!!" + consent)) {
          assert.equal(await js("!!" + button("保存参考曲")), false);
          await js(consent + ".click()");
        }
        await click("保存参考曲");
      } finally {
        referenceDialog.showOpenDialog = pickReference;
      }
      await wait(`${referenceDock}.textContent.includes('参考曲已保存')`);
      assert.equal(await js("!!document.querySelector('[aria-label=生成贝斯候选]')"), false);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), refRevision);
      // Install a two-stem cache fixture and verify that both ranged URLs survive issuance.
      const libraryPath = path.join(process.env.DESKTOP_TEST_PROFILE, "tasks", JSON.parse(bassThread), "references", "library.json");
      const originalLibrary = readFileSync(libraryPath);
      const library = JSON.parse(originalLibrary);
      const fixtureBundle = library.bundles.find(bundle => bundle.manifest.validity === "valid");
      const cacheKey = "a".repeat(64);
      mkdirSync(process.env.HME_AMT_CACHE_DIR, { mode: 0o700 });
      const cacheDirectory = path.join(process.env.HME_AMT_CACHE_DIR, cacheKey);
      mkdirSync(cacheDirectory, { mode: 0o700 });
      const sample = referenceChords({ sustained: true });
      for (const stem of ["bass", "vocals"]) writeFileSync(path.join(cacheDirectory, stem + ".wav"), sample);
      fixtureBundle.manifest.amt.stem_cache_key = cacheKey;
      const measurement = { active_lufs: -22, spectral_centroid_hz: 440, stereo_width: 0,
        spectrum_bands: { sub: 0, low: 0, low_mid: 0, mid: 1, presence: 0, air: 0 } };
      fixtureBundle.fact_profile.stems = {
        bass: { ...measurement, integrated_lufs: -22 }, vocals: { ...measurement, integrated_lufs: -18 },
      };
      writeFileSync(libraryPath, JSON.stringify(library));
      try {
        const lookup = `window.desktop.getReferenceStems(${bassThread}, { bundleId: ${JSON.stringify(fixtureBundle.manifest.bundle_id)} })`;
        const firstStems = await js(lookup);
        assert.equal(firstStems.length, 2);
        // The old URLs still own their lease when the replacement request starts.
        const stems = await js(lookup);
        const heard = [];
        await assert.rejects(win.webContents.session.fetch(stems[0].url), /ERR_BLOCKED_BY_CLIENT/);
        for (const stem of stems) {
          const response = await serveMedia(new Request(stem.url, { headers: { Range: "bytes=0-3" } }));
          heard.push([stem.name, stem.relative_lufs, response.status, await response.text()]);
          await js(`window.desktop.releaseReferenceAudio(${bassThread}, ${JSON.stringify(stem.url)})`);
        }
        assert.deepEqual(heard, [["bass", -4, 206, "RIFF"], ["vocals", 0, 206, "RIFF"]]);
        await closeReference();
        await openReference();
        const original = "document.querySelector('[aria-label=参考原音]')";
        await wait(original + "?.readyState >= 2");
        const originalUrl = await js(original + ".src");
        const dockUrls = [originalUrl];
        for (const name of ["贝斯", "人声"]) {
          const stemButton = `Array.from(${referenceDock}.querySelectorAll('.reference-stem-switcher button'))
            .find(button => button.firstElementChild?.textContent === ${JSON.stringify(name)})`;
          await wait(`!!(${stemButton})`);
          await js(`(${stemButton}).click()`);
          const stemAudio = `document.querySelector('[aria-label="${name} 分轨试听"]')`;
          await wait(stemAudio + "?.readyState >= 2");
          dockUrls.push(await js(stemAudio + ".src"));
        }
        await click("＋ 音轨");
        await wait(`!${referenceDock} && document.querySelector('.sound-browser')`);
        for (const url of dockUrls) {
          assert.equal((await serveMedia(new Request(url, { method: "HEAD" }))).status, 404);
        }
        await js("document.querySelector('[aria-label=关闭音色库]').click()");
        await wait("!document.querySelector('.sound-browser')");

      } finally {
        writeFileSync(libraryPath, originalLibrary);
      }
      await clickMore("重编贝斯");
      await wait("document.querySelector('[aria-label=生成贝斯候选] select')?.selectedIndex === 1");
      await click("生成候选");
      await wait("document.querySelector('.bass-reference-source')?.textContent.includes('校准 r1')");
      assert.match(await js("document.querySelector('.bass-reference-source').textContent"), /C \/ C/);
      assert.match(await js("document.querySelector('.bass-reference-source').textContent"), /原音 0\.75–8\.75 秒/);
      await wait("document.querySelector('.playback-strip audio')?.readyState >= 2");
      const referencePlayback = await js("document.querySelector('.playback-strip audio').src");
      await js("document.querySelector('.project-folder:first-of-type .task-link').click()");
      await wait(`document.querySelector('main[data-project-id]')?.dataset.projectId !== ${bassThread} &&
        !document.querySelector('[aria-label=贝斯候选对比]') &&
        document.querySelector('.playback-strip audio')?.src !== ${JSON.stringify(referencePlayback)}`);
      await js("document.querySelector('.project-folder:last-of-type .task-link').click()");
      await wait(`document.querySelector('main[data-project-id]')?.dataset.projectId === ${bassThread}`);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), refRevision);
      await openReference();
      const savedPanel = "document.querySelector('[aria-label=参考曲校准]')";
      await wait(`${savedPanel}.textContent.includes('参考曲已保存') && !${savedPanel}.hidden`);
      const savedSelector = `Array.from(${savedPanel}.querySelectorAll("select"))
        .find(element => element.options[0]?.textContent.includes("重新绑定"))`;
      await wait(`!!(${savedSelector})`);
      await js(`(() => {
        const select = ${savedSelector};
        select.value = ${JSON.stringify(fixtureBundle.manifest.bundle_id)};
        select.dispatchEvent(new Event("change", { bubbles: true }));
      })()`);
      await wait(`(async()=> (await window.desktop.currentReference(${bassThread})).saved)()`);
      await wait("document.querySelector('[aria-label=参考原音]')?.readyState >= 2");
      await closeReference();
      await clickMore("重编贝斯");
      await wait("document.querySelector('[aria-label=生成贝斯候选] select')?.options.length === 2");
      await js(`(() => {
        const select = document.querySelector('[aria-label=生成贝斯候选] select');
        select.selectedIndex = 1;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await click("生成候选");
      await wait("document.querySelector('.bass-reference-source')?.textContent.includes('校准 r1')");
      await click("原版 A");
      await wait("document.querySelector('.bar .transport-playback-state')?.textContent === '原版'");
      await click("候选 B");
      await wait("document.querySelector('.bar .transport-playback-state')?.textContent === '候选'");
      await click("应用候选");
      await wait("document.querySelector('.transport-status')?.textContent.includes('已应用「恢复测试贝斯」')");
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), refRevision + 1);
      await click("撤销");
      await wait("document.querySelector('.arranger').getAttribute('aria-busy')==='false'");
      assert.deepEqual(await js(`(async()=> {
        const d=window.desktop, id=${bassThread};
        return (await d.clips(id, (await d.summary(id)).tracks[0].track_id)).clips;
      })()`), bassOriginal);
      const afterReferenceUndo = await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`);
      await clickMore("重编贝斯");
      await wait("document.querySelector('[aria-label=生成贝斯候选] select')?.selectedIndex === 1");
      await click("生成候选");
      await wait("document.querySelector('.bass-reference-source')?.textContent.includes('校准 r1')");
      await openReference();
      await wait("!!document.querySelector('[aria-label=参考曲校准] [name=bpm]')");
      const referenceAudio = "document.querySelector('[aria-label=参考原音]')";
      await wait(referenceAudio + "?.readyState >= 2");
      await click("定位首拍");
      await wait(referenceAudio + "?.currentTime === 0.75");
      await js(referenceAudio + ".currentTime = 1.125");
      await wait(referenceAudio + "?.seeking === false");
      await click("标为首拍");
      await click("撤销本次首拍调整");
      assert.match(await js("document.querySelector('[aria-label=参考曲首拍]').textContent"), /0\.750 秒$/);
      await click("标为首拍");
      await click("提取参考和弦");
      await wait("document.querySelector('[aria-label=参考曲校准]')?.textContent.includes('校准 r2')");
      await closeReference();
      assert.equal(await js(referenceAudio), null);
      await click("应用候选");
      await wait("document.querySelector('.transport-status')?.textContent.includes('参考资产已更新')");
      await wait("!document.querySelector('[aria-label=贝斯候选对比]')");
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), afterReferenceUndo);
      await openReference();
      await wait(referenceAudio + "?.readyState >= 2");
      await js("Array.from(document.querySelectorAll('[aria-label=参考曲校准] summary')).find(e => e.textContent === '分析片段').click()");
      await js(referenceAudio + ".currentTime = 5");
      await wait(referenceAudio + "?.seeking === false");
      await click("以播放位置设起点");
      await click("分析此片段");
      await wait(`(async()=> (await window.desktop.currentReference(${bassThread}))?.range.start === 5)()`);
      await wait("document.querySelector('[aria-label=参考曲校准] small')?.textContent.includes('5.0–9.8 秒')");
      await click("标为首拍");
      await calibrationInput("120");
      await click("提取参考和弦");
      await wait("document.querySelector('[aria-label=参考曲校准]')?.textContent.includes('2/2 小节有和弦')");
      const consent = "document.querySelector('.reference-setup .reference-confidence input[type=checkbox]')";
      if (await js("!!" + consent)) await js(consent + ".click()");
      await click("保存参考曲");
      await wait(`${referenceDock}.textContent.includes('参考曲已保存')`);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), afterReferenceUndo);
      await closeReference();
      await clickMore("重编贝斯");
      await wait("document.querySelector('[aria-label=生成贝斯候选]')?.textContent.includes('可用范围 1–2 小节')");
      assert.equal(await js("document.querySelector('[aria-label=生成贝斯候选] button[type=submit], [aria-label=生成贝斯候选] button:not([type])')?.disabled"), true);
      await wait("document.querySelector('[aria-label=生成贝斯候选]')?.textContent.includes('可缩短工程选区')");
      await changeAuditionEnd(2);
      await js(`(() => {
        const input = document.querySelector('[aria-label=生成贝斯候选] input[type=number]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '2');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await click("从第 1 小节开始");
      await wait("document.querySelector('[aria-label=生成贝斯候选]')?.textContent.includes('参考第 1–2 小节')");
      await changeAuditionEnd(4);
      const handoffDir = path.join(process.env.DESKTOP_TEST_PROFILE, "handoff-test");
      mkdirSync(handoffDir);
      try {
        referenceDialog.showOpenDialog = async () => ({ canceled: false, filePaths: [handoffDir] });
        const modal = "dialog.export-dialog[open]";
        const status = `document.querySelector('${modal} footer [role=status]')?.textContent`;
        await click("导出");
        await wait("document.querySelector('dialog.export-dialog[open] [aria-label=导出范围] small')?.textContent.includes('1–4 小节')");
        await click("导出 DAW 交接包", modal);
        await wait(`${status}?.includes('Master Music 交接-')`);
        const [folder] = readdirSync(handoffDir);
        const manifest = JSON.parse(readFileSync(path.join(handoffDir, folder, "交接清单.json"), "utf8"));
        assert.equal(manifest.origin_samples, 0);
        assert.equal(manifest.source_range.end_bar - manifest.source_range.start_bar, 4);
        assert.ok(manifest.stems.some(stem => stem.track_name === "恢复测试贝斯"));
        assert.ok(Array.isArray(manifest.returns));

        await wait("!!document.querySelector('[aria-label=资料包主混音格式]')");
        assert.deepEqual(await js("Array.from(document.querySelector('[aria-label=资料包主混音格式]').options, o => o.value)"),
          ["wav", "flac", "mp3", "m4a"]);
        await js("(()=>{const s=document.querySelector('[aria-label=资料包主混音格式]');s.value='flac';s.dispatchEvent(new Event('change',{bubbles:true}));})()");
        await click("导出作品资料包", modal);
        await wait(`${status}?.includes('Master Music 作品-')`);
        const bundle = readdirSync(handoffDir).find(name => name.startsWith("Master Music 作品-"));
        for (const name of ["混音.flac", "曲谱.musicxml", "曲谱.pdf"])
          assert.ok(readdirSync(path.join(handoffDir, bundle)).includes(name));

        await click("导出歌曲简介", modal);
        await wait(`${status}?.includes('已导出 1 个文件到 Master Music 导出-')`);
        const brief = readdirSync(handoffDir).find(name => name.startsWith("Master Music 导出-"));
        assert.deepEqual(readdirSync(path.join(handoffDir, brief)), ["歌曲简介.md"]);
        // Hold the queued directory chooser open while cancellation crosses the real bridge.
        referenceDialog.showOpenDialog = async () => {
          await new Promise(resolve => setTimeout(resolve, 500));
          return { canceled: false, filePaths: [handoffDir] };
        };

        await click("导出 M4A", modal);
        await click("取消导出", modal);
        await wait(`${status}?.includes('导出已取消')`);
        assert.equal(readdirSync(handoffDir).length, 3);
        await js("document.querySelector('dialog.export-dialog[open] [aria-label=关闭导出]').click()");
        await wait("!document.querySelector('dialog.export-dialog')");
      } finally {
        referenceDialog.showOpenDialog = pickReference;
      }
      await js("document.querySelector('[aria-label=展开或收起编曲台]').click()");
      await wait("!document.querySelector('.arranger')");
      await js("document.querySelector('[aria-label=展开或收起编曲台]').click()");
      await wait(`document.querySelector('.audition-notes')?.textContent.includes(${JSON.stringify(noteText)})`);
      const sameNamed = await js(`(async()=> (await window.desktop.add(${bassThread}, '恢复测试贝斯', 'gm.acoustic_bass')).addedTrack)()`);
      const selectedTrack = `JSON.parse(localStorage.getItem('arranger-' + ${bassThread}))?.pick?.track`;
      await wait("document.querySelectorAll('.track-name').length === 2");
      await js("document.querySelectorAll('.track-name')[1].click()");
      await wait(`${selectedTrack} === ${JSON.stringify(sameNamed)}`);
      await js("document.querySelector('.audition-notes summary').click()");
      const beforeNoteLocate = await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`);
      await click("定位");
      await wait(`${selectedTrack} === ${JSON.stringify(note.trackId)}`);
      assert.equal(await js(`(async()=> (await window.desktop.summary(${bassThread})).revision)()`), beforeNoteLocate);
      await js(`document.querySelector('.thread-row[data-project-id="${task}"] .task-link').click()`);
      await wait(`${currentProject} === ${JSON.stringify(task)}`);
      const recovered = await js(`(async()=> {
        const { projectId, threadId } = document.querySelector('main').dataset;
        const { state: task } = (await window.desktop.listThreads(projectId)).find(t => t.threadId === threadId);
        const state = await window.desktop.syncState({ projectId, threadId });
        const index = Object.keys(task.turnIds).find(key => task.turnIds[key] === state.lastCommittedTurnId);
        if (index === undefined) throw Error('No committed turn to restore');
        (task.interrupted ??= {})[index] = true;
        delete task.replies[index];
        delete task.paused?.[index];
        task.turnIds[task.messages.length] = crypto.randomUUID();
        task.messages.push('重启前未完成的请求');
        await window.desktop.saveThreadDraft(projectId, threadId, task);
        return state.lastTurnOutcome.text;
      })()`);
      const reloaded = new Promise((resolve) => win.webContents.once("did-finish-load", resolve));
      win.webContents.reload();
      await reloaded;
      await wait("document.querySelector('article')?.textContent.includes(" + JSON.stringify(recovered) + ")");
      await wait("document.querySelector('article')?.textContent.includes('对话已中断')");
      assert.equal(await js(`[...document.querySelectorAll('.paused-tag')].filter(tag =>
        tag.textContent === '对话已中断').length`), 1);
      assert.equal(await js(`[...document.querySelectorAll('.paused-tag')].find(tag =>
        tag.textContent === '对话已中断').parentElement.querySelector('.continue-chat')?.textContent.trim()`), "核对磁盘");

      // A native-picked folder is bound before the renderer opens the first engine session.
      const folder = path.join(process.env.DESKTOP_TEST_PROFILE,"音乐文件夹");
      mkdirSync(folder);
      const {dialog} = require("electron");
      const oldPicker = dialog.showOpenDialog;
      try {
        dialog.showOpenDialog = async () => ({canceled:false,filePaths:[folder]});
        await js(`document.querySelector('${sidebar} button[aria-label=新建分组]').click()`);await click("选择项目文件夹…");
        await wait("JSON.parse(localStorage.getItem('music-workspace')).groups.some(p=>p.title==='音乐文件夹')");
        await wait("!document.querySelector('.new-project-dialog[open]')");
        const folderProject = await js(currentProject);
        const first = await js(currentThread);
        assert.ok(readFileSync(path.join(folder,".master-music","chats",folderProject,"desktop-project-ref"),"utf8"));
        await draft("留在第一条对话的草稿");
        await openThreadMenu();
        await click("新建对话", ".thread-picker");
        await wait(`${currentThread} !== ${JSON.stringify(first)} && document.querySelector('.work textarea').value === ''`);
        const second = await js(currentThread);
        assert.equal(await js(currentProject), folderProject);
        assert.equal(readdirSync(path.join(folder, ".master-music", "chats")).filter(name => name === folderProject).length, 1);
        const navigateConversation = keyCode => {
          win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers: ["alt"] });
          win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers: ["alt"] });
        };
        navigateConversation("Left");
        await wait(`${currentThread} === ${JSON.stringify(first)} && document.querySelector('.work textarea').value === '留在第一条对话的草稿'`);
        navigateConversation("Right");
        await wait(`${currentThread} === ${JSON.stringify(second)}`);
        await js(`document.querySelector('${sidebar} button[aria-label=新建分组]').click()`);await js("document.querySelector('.new-project-dialog footer button[type=button]').click()");
        assert.equal(await js(currentThread), second);
      } finally { dialog.showOpenDialog=oldPicker; }
      await createProject("子集导出验证");
      await wait("JSON.parse(localStorage.getItem('music-workspace')).groups.some(p => p.title === '子集导出验证')");
      const exportTask = await js("document.querySelector('main[data-project-id]')?.dataset.projectId");
      if (!await js("!!document.querySelector('#studio-pane')")) await studioToggle();
      await checkSubsetExports({ js, wait, click, task: exportTask, dialog });
      await checkSong({ js, wait, inputValue, task: exportTask });
      const meterRevision = await js(`(async () => {
        const d = window.desktop, id = ${JSON.stringify(exportTask)};
        const summary = await d.summary(id);
        const meter = await d.setTimeline(id, 120, 7, 8, summary.revision);
        const created = await d.edit(id, meter.tracks[0].track_id, "apply",
          [{ op: "clip_create", start: 1, length: 8 }], meter.revision);
        return created.revision;
      })()`);
      await wait(`document.querySelector('.bar .history-controls')?.title === '工程 r${meterRevision}'`);
      const ruler = "document.querySelector('[aria-label=编曲网格]')";
      const zoom = "JSON.parse(localStorage.getItem(" + JSON.stringify("arranger-" + exportTask) + ")).zoom";
      await js(`(() => {
        const ruler = ${ruler};
        const bounds = ruler.getBoundingClientRect();
        ruler.dispatchEvent(new MouseEvent('dblclick', { bubbles: true,
          clientX: bounds.left + ${zoom} * 2, clientY: bounds.top + 55 }));
      })()`);
      await wait("document.querySelector('[aria-label=音符网格]')");
      const palettes = new Set();
      for (const theme of ["dark", "eyecare", "neon", "light"]) {
        await click("设置", sidebar + " .sidebar-footer");
        await click("外观与快捷键", ".model-settings[open] .settings-sections");
        await selectTheme(js, wait, theme);
        await js("document.querySelector('[aria-label=关闭模型设置]').click()");
        const { line, samples } = await js(`(() => {
          const token = getComputedStyle(document.documentElement).getPropertyValue('--barline').trim();
          const sample = (cv, x, other, y) => {
            const context = cv.getContext('2d');
            return [x,x-2,x+2,other].map(p=>Array.from(context.getImageData(p,y,1,1).data.slice(0,3)));
          };
          return { line: token.slice(1).match(/../g).map(v=>parseInt(v,16)), samples: [
            sample(${ruler}, Math.round(${zoom} * 3.5), Math.round(${zoom} * 4), 2),
            sample(document.querySelector('[aria-label=音符网格]'), 200, 280, 0)
          ] };
        })()`);
        palettes.add(line.join());
        for (const [bar, ...neighbors] of samples) {
          assert.deepEqual(bar, line, theme + " 7/8 barline");
          for (const near of neighbors) assert.ok(contrast(bar, near) >= 1.2, theme + " barline neighborhood");
        }
      }
      assert.equal(palettes.size, 4);
      await js(`(async () => {
        for (let i=0; i<18; i++) await desktop.addAudio('${exportTask}', '多轨滚动校验 · ' + i + ' · ' + '和声'.repeat(14));
      })()`);
      await wait("document.querySelectorAll('.track-header').length===22");
      await click("导出");
      await wait("document.querySelectorAll('dialog.export-dialog[open] .export-track-chip').length === 22");
      assert.equal(await js(`(() => {
        const list=document.querySelector('dialog.export-dialog[open] .export-track-list'), last=list.lastElementChild.querySelector('input');
        last.scrollIntoView({block:'nearest'});
        const r=last.getBoundingClientRect(), checked=last.checked;
        const hit=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        if (hit!==last || !list.scrollTop || list.scrollWidth>list.clientWidth+1) return false;
        hit.click();
        return last.checked!==checked;
      })()`), true);
      await js("document.querySelector('dialog.export-dialog[open] [aria-label=关闭导出]').click()");
      await wait("!document.querySelector('dialog.export-dialog')");
      await createProject("MIDI 直接导入验证");
      await wait("JSON.parse(localStorage.getItem('music-workspace')).groups.some(p => p.title === 'MIDI 直接导入验证')");
      const midiTask = await js("document.querySelector('main[data-project-id]')?.dataset.projectId");
      if (!await js("!!document.querySelector('#studio-pane')")) await studioToggle();
      await checkMidiImport({ win, js, wait, click, task: midiTask, dialog });
      win.setSize(820, 600);
      assert.equal(win.getSize()[0], 820);
      await wait("innerWidth <= 950");
      const midiRefFile = path.join(app.getPath("userData"), "参考曲.MIDI");
      writeFileSync(midiRefFile, midiImportFixture());
      const oldMidiPicker = dialog.showOpenDialog;
      try {
        dialog.showOpenDialog = async (_owner, options) => {
          assert.ok(["mid", "midi", "wav"].every(ext => options.filters[0].extensions.includes(ext)));
          return { canceled: false, filePaths: [midiRefFile] };
        };
        await openReference();
        await click("选择音频或 MIDI 并分析");
        const diagnostic = "document.querySelector('[aria-label=\"MIDI 拍位诊断\"]')";
        await wait(diagnostic);
        await checkDockLayout(".reference-setup");
        assert.match(await js(diagnostic + ".textContent"), /480 PPQ.*2 条逻辑轨.*100 BPM.*100.00%.*8.00 拍/);
        assert.equal(await js(referenceDock + ".querySelectorAll('audio, [name=source_mode], [aria-label*=试听], [aria-label*=听感]').length"), 0);
        assert.equal(await js(referenceDock + ".querySelectorAll('.reference-track-item').length"), 2);
        const before = await js(`window.desktop.summary('${midiTask}')`);
        await inputValue(".reference-setup [name=bpm]", "108");
        await wait(referenceDock + ".dataset.draftStale === 'true'");
        await click("应用校准并重算");
        await wait(referenceDock + ".textContent.includes('108 BPM · 7/8 · 校准 r1')");
        await click("保存参考曲");
        await wait(referenceDock + ".textContent.includes('参考曲已保存')");
        await js(`${referenceDock}.querySelector('[name=bpm]').focus()`);
        for (const [keyCode, modifiers] of [["Space", []], ["Z", ["control"]], ["Escape", []]]) {
          win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
          win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        }
        await wait(`!${referenceDock} && document.activeElement === ${moreBarTrigger}`);
        assert.equal(await js("document.querySelector('.transport-play').getAttribute('aria-pressed')"), "false");
        assert.equal((await js(`window.desktop.summary('${midiTask}')`)).revision, before.revision);
        // Fork releases the original session. The next read must follow the persisted pointer.
        await js(`desktop.setSongMeta('${midiTask}',{genre:'民谣'})`);
        const copy = await js(`window.desktop.forkProject('${midiTask}')`);
        assert.deepEqual(await js(`desktop.getSongMeta('${copy.id}')`), {genre:'民谣'});
        await js(`window.desktop.deleteProject({ projectId: '${copy.id}', confirmDeleteProject: true })`);
        await openReference();
        await wait(`${diagnostic} && ${referenceDock}.textContent.includes('参考曲已保存')`);
        assert.equal(await js(referenceDock + ".querySelectorAll('audio').length"), 0);
        await click("生成项目参考技能", ".reference-setup");
        await wait(referenceDock + ".querySelector('.reference-skill-preview')?.textContent.includes('## 17-28')");
        await click("启用并固定");
        await wait(referenceDock + ".textContent.includes('已启用并固定')");
        await click("生成项目参考技能", ".reference-setup");
        await wait(referenceDock + ".textContent.includes('已关闭')");
        await closeReference();
      } finally {
        dialog.showOpenDialog = oldMidiPicker;
      }
      win.close();
      app.quit();
    } catch (e) {
      console.error(e);
      if (manual) {
        // Let Main shut down its engine and worker children before Electron exits.
        process.emit("SIGTERM");
        return;
      }
      app.exit(1);
    }
  });
});
require("../../dist/main.js");
