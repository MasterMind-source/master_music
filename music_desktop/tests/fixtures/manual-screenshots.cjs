const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { readFileSync, renameSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const { dialog, ipcMain } = require("electron");
const { answer, invokeTool } = require("./model-response.cjs");
const { midiImportFixture } = require("./midi-import.cjs");
const { probeAnswer, assertRefineTools } = require("./listening.cjs");
const { nativeAudioFFmpeg } = require("../../dist/native-audio");

const width = 1600, height = 1000;
const clock = Date.parse("2026-12-16T02:30:00Z");
const frames = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const query = selector => "document.querySelector(" + JSON.stringify(selector) + ")";

function configure(app) {
  writeFileSync(path.join(process.env.DESKTOP_TEST_PROFILE, "theme.json"), JSON.stringify("light"));
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  app.commandLine.appendSwitch("disable-lcd-text");
  app.commandLine.appendSwitch("disable-font-subpixel-positioning");
  app.commandLine.appendSwitch("lang", "zh-CN");
  Date.now = () => clock;
  // Managed sound identities are visible in the library.
  let nextId = 0;
  crypto.randomUUID = () => "00000000-0000-4000-8000-" + (++nextId).toString(16).padStart(12, "0");

  // Keep the real Ledger stages and revision markers. Present fixed timings
  // so machine load and the loopback response time cannot change the PNG.
  const handle = ipcMain.handle.bind(ipcMain);
  const timings = { settled: 320, tool: 45, integration: 35, turn: 760 };
  ipcMain.handle = (channel, handler) => {
    if (channel !== "desktop-project") return handle(channel, handler);
    ipcMain.handle = handle;
    handle(channel, async (event, id, op, ...args) => {
      const result = await handler(event, id, op, ...args);
      if (op === "listenStatus" && result.destination) {
        return { ...result, destination: result.destination.replace(/http:\/\/127\.0\.0\.1:\d+\/v1/u, "https://api.example.invalid/v1") };
      }
      if (op !== "timeline") return result;
      // Display the recent turn, without background reads from project setup.
      return result.slice(0, 12).map((row, i) => ({
        ...row, timestamp: clock - i * 1000,
        duration_ms: row.duration_ms === undefined ? undefined : timings[row.stage] ?? 48,
      }));
    });
  };
}

async function capture({ app, win, js, resizeWindow }) {
  const out = process.env.DESKTOP_MANUAL_CAPTURE_DIR;
  assert.ok(out, "manual mode requires a staging directory");
  const profile = app.getPath("userData");
  const runtime = path.resolve(__dirname, "../../build/runtime");
  const ffmpeg = nativeAudioFFmpeg(runtime);
  const reload = async () => {
    const ready = once(win.webContents, "did-finish-load");
    win.webContents.reload();
    await ready;
  };
  const cdp = win.webContents.debugger;
  cdp.attach();
  resizeWindow(width, height);
  await cdp.sendCommand("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await cdp.sendCommand("Emulation.setTimezoneOverride", { timezoneId: "Asia/Shanghai" });
  await cdp.sendCommand("Emulation.setLocaleOverride", { locale: "zh-CN" });
  await cdp.sendCommand("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-color-scheme", value: "light" },
  ] });
  const freezeRenderer = `
    Date = new Proxy(Date, {
      construct: (target, args) => Reflect.construct(target, args.length ? args : [${clock}]),
      apply: () => new Date().toString(),
    });
    Date.now = () => ${clock};
    localStorage.setItem('music-notify-sound', 'false');
    localStorage.setItem('music-notify-desktop', 'false');
    localStorage.setItem('music-sidebar-open', 'true');
    const canvasFont = Object.getOwnPropertyDescriptor(CanvasRenderingContext2D.prototype, 'font');
    Object.defineProperty(CanvasRenderingContext2D.prototype, 'font', {
      ...canvasFont,
      set(value) {
        canvasFont.set.call(this, value
          .replace('system-ui, sans-serif', '"Noto Sans CJK SC", sans-serif')
          .replace('ui-monospace, SFMono-Regular, Menlo, monospace', '"Noto Sans Mono CJK SC", monospace'));
      },
    });
    Date.now();
  `;
  await js(freezeRenderer);
  await reload();
  const css = `
    :root, button, input, textarea, select, kbd, .preset-mark { font-family: "Noto Sans CJK SC", sans-serif !important; }
    code, pre { font-family: "Noto Sans Mono CJK SC", monospace !important; }
    *, *::before, *::after {
      animation: none !important; transition: none !important;
      caret-color: transparent !important; scroll-behavior: auto !important;
    }
  `;
  const wait = async expression => {
    for (let n = 0; n < 300; n++) {
      if (await js(expression)) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error("Manual capture did not reach " + expression + "\n" + await js("document.body.innerText"));
  };
  const press = async expression => {
    await wait(`!!(${expression}) && !(${expression}).disabled`);
    await js(`(${expression}).click()`);
  };
  const select = selector => press(query(selector));
  const click = label => press(`[...document.querySelectorAll('button')].find(
    el => el.textContent.trim() === ${JSON.stringify(label)} && el.getClientRects().length && !el.closest('details:not([open])'))`);
  const input = (selector, value) => js(`(() => {
    const el = ${query(selector)};
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const settings = async tab => {
    await select("[aria-label=设置]");
    await click(tab);
  };
  const closeSettings = () => select("[aria-label=关闭模型设置]");
  const style = async () => {
    assert.equal(await js(freezeRenderer), clock);
    await win.webContents.insertCSS(css);
    await js("document.fonts.ready.then(() => true)");
    assert.equal(await js("document.fonts.check('13px Noto Sans CJK SC')"), true);
  };
  const shot = async (name, ready) => {
    await wait(ready);
    assert.equal(await js("document.documentElement.dataset.theme"), "light");
    win.webContents.sendInputEvent({ type: "mouseMove", x: 0, y: 0 });
    await js(frames);
    assert.deepEqual(await js("[innerWidth, innerHeight, devicePixelRatio]"), [width, height, 1]);
    const dom = await js(`(() => ({
      text: document.body.innerText,
      dom: [...document.body.querySelectorAll('*')].filter(el => !el.matches('style, script')).map(el => ({
        text: [...el.childNodes].filter(node => node.nodeType === Node.TEXT_NODE).map(node => node.textContent),
        attributes: [...el.attributes].map(attr => [attr.name, attr.value]),
        value: el.matches('input, textarea, select') ? el.value : undefined,
      })),
    }))()`);
    const image = await win.webContents.capturePage();
    assert.deepEqual(image.getSize(), { width, height });
    writeFileSync(path.join(out, name + ".dom.json"), JSON.stringify(dom));
    writeFileSync(path.join(out, name + ".png"), image.toPNG());
  };

  await style();
  // The asynchronous project summary replaces the title placeholder behind the wizard.
  await wait("!!document.querySelector('.edit-song:enabled')");
  await shot("01-welcome", "!!document.querySelector('.connect-ai button') && !!document.querySelector('.welcome-actions')");
  await click("连接 AI");
  const providers = ".preset-categories button:nth-child(2)";
  await select(providers);
  await shot("02-provider", `${query(providers)}?.ariaPressed === "true" && document.querySelectorAll(".preset-choices button").length === 4 &&
    ${query(".wizard-heading")}?.innerText.includes("1 / 3")`);
  await select("[aria-label=OpenAI]");
  await input(".connection-address input", "https://api.example.invalid/v1");
  await shot("03-connection", `${query(".wizard-heading")}?.innerText.includes("2 / 3")`);
  await click("下一步");
  await shot("04-model-test", `${query(".wizard-heading")}?.innerText.includes("3 / 3")`);

  const active = "(() => {const w = JSON.parse(localStorage.getItem('music-workspace')); return w.active || w.tasks[0].id})()";
  const id = await js(active);
  const call = code => js(`(async () => {const d = window.desktop, id = ${JSON.stringify(id)}; ${code}})()`);
  let track, refining = false, mixing = false;
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (body.stream) {
        if (mixing) {
          assert.deepEqual(body.tools.map(t => t.function.name).sort(),
            ["music_batch", "music_inspect", "music_mix", "music_skill"]);
          if (body.messages.at(-1).role === "tool") return answer(response, "调低钟琴并把声像稍向中央移动，让钢琴主题更清楚。降低主输出，给强拍留出余量。");
          return invokeTool(response, "mix-balance", "music_mix", {
            action: "mix_composite", master: { gain_db: -4 },
            tracks: [{ track_id: track, mix: { pan: 0.16, gain_db: -3 } }],
          });
        }
        if (refining) assertRefineTools(body.tools);
        if (body.messages.at(-1).role === "tool") {
          return answer(response, refining ? "已收窄钟琴声像，给主旋律留出空间。"
            : "《雾港晨光》的八小节草稿已就绪。钢琴引出主题，弦乐铺底，贝斯稳定重拍，钟琴在句末回应。", {
            prompt_tokens: 12540, completion_tokens: 680, total_tokens: 13220,
          });
        }
        return invokeTool(response, refining ? "refine-pan" : "draft-pan", "music_mix",
          { action: "update", track_id: track, pan: refining ? 0.16 : 0.32 });
      }
      const [prompt, audio] = body.messages[0].content;
      const content = prompt.text.startsWith("Listen to the five")
        ? probeAnswer(audio.input_audio.data, ffmpeg)
        : JSON.stringify({ findings: [{ track_id: track, start_bar: 0, end_bar: 2, category: "stereo" }] });
      response.end(JSON.stringify({ choices: [{ message: { content } }] }));
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const open = dialog.showOpenDialog, save = dialog.showSaveDialog;
  try {
    const provider = { name: "演示模型", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      protocol: "openai-completions", modelId: "demo-music", audioInput: true, proxy: { mode: "direct" } };
    await call(`await d.providers.save(id, ${JSON.stringify(provider)})`);
    await reload();
    await style();
    await wait(`${query(".model-trigger")}?.textContent.includes("demo-music")`);
    await click("打开编曲台");
    const sample = path.join(profile, "柔和钟琴.wav");
    const sfz = path.join(profile, "潮汐钟琴.sfz");
    execFileSync(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=520:duration=0.7", sample]);
    writeFileSync(sfz, "<region> key=60 sample=柔和钟琴.wav unsupported_demo=5\n");
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sfz, sample] });
    await settings("音源库");
    await click("添加 SF2 / SFZ / WAV / FLAC…");
    await wait(`${query(".sound-library-settings")}?.innerText.includes("已添加 2 个音源")`);
    await shot("08a-sound-import", "document.querySelectorAll('.sound-resource-card').length === 3");
    await select(".opcode-report summary");
    await press(`[...document.querySelectorAll('.sound-resource-card:has(.opcode-report) button')]
      .find(button => button.textContent === '改名')`);
    await input("[aria-label=音源显示名]", "晨光钟琴");
    await shot("08-sound-library", "!!document.querySelector('.opcode-report[open]') && !!document.querySelector('[aria-label=音源显示名]')");
    await click("保存名称");
    await wait(`${query(".sound-library-settings")}?.innerText.includes("曾用名 · 潮汐钟琴")`);
    await closeSettings();

    const preset = await call("return (await d.presets(id)).find(p => p.source === '晨光钟琴')");
    assert.ok(preset);
    const parts = [
      { name: "钢琴 · 主题", preset: "gm.piano", pitches: [62, 65, 69, 72, 69, 65, 64, 67], step: 1, length: 0.75, velocity: 81 },
      { name: "弦乐 · 铺底", preset: "gm.string_ensemble", pitches: [50, 53, 55, 57], step: 4, length: 3.85, velocity: 63 },
      { name: "贝斯 · 根音", preset: "gm.acoustic_bass", pitches: [38, 41, 43, 45], step: 2, length: 1.5, velocity: 76 },
      { name: "钟琴 · 回应", preset: preset.id, pitches: [60], step: 4, length: 0.6, velocity: 69 },
    ];
    track = await call(`
      const parts = ${JSON.stringify(parts)};
      let s = await d.summary(id);
      s = await d.setTimeline(id, 86, 4, 4, s.revision);
      let track;
      for (const part of parts) {
        const added = await d.add(id, part.name, part.preset);
        track = added.addedTrack;
        const steps = [];
        for (let start = 0; start < 32; start += 8) {
          steps.push({ op: 'clip_create', start, length: 8 });
          steps.push({ op: 'clip_notes', clip_id: '@created', notes: Array.from({ length: 8 / part.step }, (_, i) => ({
            pitch: part.pitches[(start / 8 + i) % part.pitches.length],
            start: i * part.step, length: part.length, velocity: part.velocity,
          })) });
        }
        const edited = await d.edit(id, track, 'apply', steps, added.revision);
        if (edited.error) throw Error(edited.error);
      }
      return track;
    `);
    await wait("document.querySelectorAll('.track-header').length === 4 && document.querySelector('.arranger')?.getAttribute('aria-busy') === 'false'");
    const verified = await call("return d.verifyAudioEndpoint(id, { providerId: (await d.providers.list(id)).activeProviderId, modelId: 'demo-music', effort: 'auto' })");
    assert.equal(verified.ok, true, verified.code);

    await input(".work textarea", "为《雾港晨光》写八小节室内乐：钢琴、弦乐、贝斯和一点钟琴，留出呼吸感。");
    await select(".work [aria-label=发送]");
    await shot("05-workspace", "!!document.querySelector('.result-actions .direct-play:enabled') && !!document.querySelector('.result-actions .listen-controls button:enabled')");

    await select(".run-trigger");
    await shot("06-run-ledger", "document.querySelectorAll('.turn-budget progress').length === 3 && !!document.querySelector('.run-timeline li') && /r\\d+/.test(document.querySelector('.resume-point')?.textContent)");
    await select("[aria-label=关闭运行记录]");

    refining = true;
    await select(".result-actions .listen-controls span button");
    await select(".listen-dialog[open] button.primary");
    await shot("10-listen-undo", "[...document.querySelectorAll('.result-actions .listen-controls button')].some(b => !b.disabled && b.textContent === '撤销本次优化')");
    await click("撤销本次优化");
    await wait(`${query(".result-actions .listen-controls")}?.innerText.includes("无法撤销")`);

    await click("专注编曲");
    const sidebar = "[aria-label=展开或收起侧栏]";
    await select(sidebar + "[aria-expanded=true]");
    // Fit only after ResizeObserver has committed the full-width timeline.
    await wait('document.querySelector(".song-overview canvas")?.width > 1300');
    await click("缩放全曲");
    await click("调音台");
    await select('.fx-add[aria-label="钢琴 · 主题 FX"]');
    await click("软饱和");
    await input('.mix-fx-editor [aria-label="驱动 dB"]', 4);
    await input('.mix-fx-editor [aria-label="湿声"]', 0.35);
    await shot("07a-saturation", "document.querySelector('.mix-fx-editor')?.innerText.includes('0.35')");
    await click("返回通道");
    await select('.fx-add[aria-label="钟琴 · 回应 FX"]');
    await input('.mix-fx-editor [aria-label="高通 Hz"]', 120);
    await wait('document.querySelector(".eq-response polyline")?.points.length > 1');
    await click("插入效果");
    await wait('!!document.querySelector(".mixer-channel[data-channel=track] [data-effect=eq]")');
    for (const [name, level] of [["Trim", -2], ["混响发送", -12], ["延迟发送", -18]]) {
      const fader = query(`.mixer-fader input[aria-label="钟琴 · 回应 ${name}"]`);
      await input(`.mixer-fader input[aria-label="钟琴 · 回应 ${name}"]`, level);
      await js(`${fader}.dispatchEvent(new KeyboardEvent('keyup', { key: 'ArrowRight', bubbles: true }))`);
      await wait(`${fader}.closest('label').innerText.includes("${level}.0 dB") && document.querySelector('.arranger')?.getAttribute('aria-busy') === 'false'`);
    }
    await select('.fx-add[aria-label="Master FX"]');
    await click("限幅器");
    await input('.mix-fx-editor [aria-label="上限 dB"]', -1.5);
    await click("插入效果");
    await wait('!!document.querySelector(".mixer-channel[data-channel=master] [data-effect=limiter]")');
    await click("循环");
    await select('.mixer-buttons [aria-label="钟琴 · 回应 独奏"]');
    await wait(`${query(".mix-notice")}?.innerText.includes("独奏中")`);
    await select('.mixer-buttons [aria-label="贝斯 · 根音 静音"]');
    await wait(`${query(".mix-notice")}?.innerText.includes("静音")`);
    const lock = '.mixer-buttons [aria-label="钢琴 · 主题 混音锁"]';
    await select(lock);
    await wait(`${query(lock)}.ariaPressed === 'true'`);
    await select(".transport-play");
    await wait("/综合 -?[0-9.]+ LUFS/.test(document.querySelector('.master-meter')?.innerText)");
    await select(".transport-play[aria-pressed=true]");
    await js("const player = document.querySelector('.arranger audio'); if (player) player.currentTime = 0;");
    await wait(`${query(".playback-strip small")}?.innerText.startsWith("0.0 /")`);
    const fullyVisible = selector => js(`(() => {
      const body = document.querySelector(".mixer-body");
      const panel = body.getBoundingClientRect();
      const nodes = body.querySelectorAll(${JSON.stringify(selector)});
      return nodes.length > 0 && [...nodes].every(el => {
        const r = el.getBoundingClientRect();
        return r.width && r.height && r.left >= panel.left && r.right <= panel.right &&
          r.top >= panel.top && r.bottom <= panel.bottom;
      });
    })()`);
    assert.ok(await js("document.querySelector('.mixer-strips').scrollWidth <= document.querySelector('.mixer-strips').clientWidth"));
    assert.ok(await fullyVisible(".mixer-strips .mini-meter, .master-meter, .fx-slot"), "clipped mixer");
    await shot("07-arranger-mixer", "!!document.querySelector('.mix-notice') && /LUFS.*LRA.*dBTP/s.test(document.querySelector('.master-meter')?.innerText)");

    await select(lock);
    await wait(`${query(lock)}.ariaPressed === 'false'`);
    await click("清除全部独奏");
    await wait(`!${query(".mix-notice strong")}`);
    await select('.mixer-buttons [aria-label="贝斯 · 根音 静音"]');
    await wait("!document.querySelector('.mix-notice')");
    mixing = true;
    await select(".mixer-panel .mix-optimize");
    await select(".mix-dialog[open] button.primary");
    await wait("document.querySelector('.mixer-panel .mix-history:enabled')?.textContent.includes('切换原版') && document.querySelectorAll('.mix-preview button:enabled').length === 2 && document.querySelector('.mix-preview input')?.checked");
    await select(".mixer-panel .mix-facts summary");
    await select(".mix-preview [data-side=after]");
    const audio = query(".playback-strip audio");
    await wait(`${audio}?.readyState >= 2 && !${audio}.paused`);
    await js(`${audio}.pause(); ${audio}.currentTime = 7`);
    await shot("07b-mix-ab", `${audio}.paused && !${audio}.seeking && ${query(".mono-check")}?.ariaPressed === "false" &&
      ${query(".mix-preview [data-side=after]")}?.ariaPressed === "true" &&
      ${query(".mixer-panel .mix-facts details[open]")}?.innerText.includes("volume_db")`);
    assert.ok(await fullyVisible(".mix-preview, .mix-facts details[open], .mix-readings"), "clipped mix result");
    await click("退出 A/B");
    await select(sidebar + "[aria-expanded=false]");
    await click("返回并排");
    const sound = JSON.parse(readFileSync(path.join(profile, ".sound-library", "sound_registry.json"), "utf8"))
      .sounds.find(sound => sound.sound_id === preset.soundId);
    renameSync(sound.internal_path, sound.internal_path + ".offline");
    await settings("音源库");
    await shot("09-relink", `${query(".missing-sounds")}?.innerText.includes("钟琴 · 回应")`);
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [sfz] });
    await click("重连原文件");
    await wait(`!${query(".missing-sounds")}`);
    await closeSettings();

    const reference = path.join(profile, "参考旋律.mid");
    writeFileSync(reference, midiImportFixture());
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [reference] });
    await click("专注编曲");
    await click("参考曲");
    await click("选择音频或 MIDI 并分析");
    await shot("11-reference", `${query("#reference-dock")}?.innerText.includes("参考旋律.mid") && !!document.querySelector('[aria-label="MIDI 拍位诊断"]')`);
    await select("[aria-label=关闭参考曲]");
    await settings("技能");
    await input(".settings-pane input[type=search]", "ref-");
    await wait("document.querySelectorAll('.skill-card').length === 10");
    await shot("12-skills", `${query(".settings-pane")}?.innerText.includes("$ref-")`);
    await click("对话偏好");
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: path.join(out, "demo-diagnostics.json") });
    await click("导出脱敏诊断包");
    await shot("13-diagnostics", `${query(".diagnostic-action small")}?.innerText.startsWith("已导出脱敏")`);
  } finally {
    dialog.showOpenDialog = open;
    dialog.showSaveDialog = save;
    server.closeAllConnections();
    server.close();
  }
}

module.exports = { configure, capture };
