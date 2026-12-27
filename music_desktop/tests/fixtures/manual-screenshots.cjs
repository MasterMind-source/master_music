const assert = require("node:assert/strict");
const { once } = require("node:events");
const { mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { createServer } = require("node:http");
const path = require("node:path");
const { ipcMain } = require("electron");
const { answer, invokeTool } = require("./model-response.cjs");
const { probeAnswer } = require("./listening.cjs");
const { nativeAudioFFmpeg } = require("../../dist/native-audio");
const { blueprintFields, blueprintPlaceholders } = require("../../dist/composer-options");

const width = 1600, height = 1000;
const clock = Date.parse("2026-12-16T02:30:00Z");
const frames = "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))";
const query = selector => "document.querySelector(" + JSON.stringify(selector) + ")";

let elapsed = 0;

function configure(app) {
  writeFileSync(path.join(process.env.DESKTOP_TEST_PROFILE, "theme.json"), JSON.stringify("light"));
  app.commandLine.appendSwitch("force-device-scale-factor", "1");
  app.commandLine.appendSwitch("disable-lcd-text");
  app.commandLine.appendSwitch("disable-font-subpixel-positioning");
  app.commandLine.appendSwitch("lang", "zh-CN");
  Date.now = () => clock + elapsed;
  // Seed the disposable project before the first backend request so every
  // capture uses the normal workspace and the same engine session.
  let task;
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => {
    if (channel !== "desktop-project") return handle(channel, handler);
    ipcMain.handle = handle;
    handle(channel, async (event, address, op, ...args) => {
      const id = typeof address === "string" ? address : address.projectId;
      if (!task) {
        assert.match(id, /^[0-9a-f-]{36}$/i);
        task = id;
        const root = path.join(app.getPath("userData"), "tasks", id);
        const ref = "projects/tide-letter";
        mkdirSync(path.join(root, ref), { recursive: true });
        writeFileSync(path.join(root, "desktop-project-ref"), ref, { flag: "wx" });
        const project = JSON.parse(readFileSync(path.resolve(__dirname, "../../build/runtime/tide-letter.mproj.json")));
        // Keep the flute on a continuous MIDI lane for the pickup before its first clip.
        const flute = project.tracks[0];
        flute.notes = flute.clips.flatMap(clip => clip.notes.map(note => ({
          ...note, start: clip.start + note.start - clip.source_offset,
        })));
        flute.clips = [];
        writeFileSync(path.join(root, ref, "project.mproj.json"), JSON.stringify(project), { flag: "wx" });
      }
      assert.equal(id, task, "manual suite must stay in a single task");
      const result = await handler(event, address, op, ...args);
      // Keep even the closed settings dialog free of loopback addresses.
      const example = "https://api.example.invalid/v1";
      if (op === "providerList") {
        return { ...result, providers: result.providers.map(p => ({ ...p, baseUrl: example })) };
      }
      if (op === "listenStatus" && result.destination) {
        return { ...result, destination: result.destination.replace(/http:\/\/127\.0\.0\.1:\d+\/v1/u, example) };
      }
      return result;
    });
  };
}

async function capture({ app, win, js, resizeWindow }) {
  const out = process.env.DESKTOP_MANUAL_CAPTURE_DIR;
  assert.ok(out, "manual mode requires a staging directory");
  const profile = app.getPath("userData");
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
    .studio .song-overview span { flex-basis: 264px; }
    [data-workspace-view=split] .work .user-turn { margin-block: 6px; }
    [data-workspace-view=split] .work article { padding-block: 4px; }
    .studio .track-headers { width: 264px; }
    .studio .track-header .preset-pill { max-width: 156px; }
    .studio:has(.mixer-panel) .arranger, .studio .arranger:has(.piano-roll) { gap: 5px; padding-block: 5px; }
    .studio .mixer-panel { flex-basis: 344px; }
    .studio .mixer-channel:not([data-open]) { flex-basis: 178px; }
    .studio .channel-detail { max-height: 270px; }
    .studio .mixer-channel { row-gap: 2px; }
    .studio .mixer-channel .mixer-buttons { flex-wrap: wrap; }
    .studio .mixer-buttons button.preset-pill { flex: 0 0 100%; }
    .model-settings[open]:has(.provider-model-parameters) { height: 780px; }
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
    throw new Error("Manual capture did not reach " + expression);
  };
  const press = async expression => {
    await wait(`!!(${expression}) && !(${expression}).disabled`);
    await js(`(${expression}).click()`);
  };
  const select = selector => press(query(selector));
  const click = label => press(`[...document.querySelectorAll('button')].find(
    el => el.textContent.trim() === ${JSON.stringify(label)} && el.getClientRects().length && !el.closest('details:not([open])'))`);
  const settings = "dialog.model-settings[open]";
  const themeOptions = settings + " #theme-popover:popover-open";
  const telemetry = '[data-testid="telemetry-settings"]';
  const telemetryToggle = telemetry + ' [data-testid="telemetry-toggle"]';
  const composerTools = "#composer-tools:popover-open";
  const otherFunctions = composerTools + " [aria-labelledby=composer-other-functions]";
  const addToComposer = "[aria-label=添加到对话]";
  const styleGuide = '[aria-label="创作引导"]';
  const exportDialog = "dialog.export-dialog[open]:modal";
  const vocalExportToggle = `${exportDialog} [data-testid="vocal-export-toggle"]`;
  const vocalExportPanel = `${exportDialog} [data-testid="vocal-export-panel"]`;
  const setInput = (expression, value) => js(`(() => {
    const el = ${expression};
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value').set.call(el, ${JSON.stringify(value)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const input = (selector, value) => setInput(query(selector), value);
  const change = (selector, value) => js(`(() => {
    const el = ${query(selector)};
    el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  const style = async () => {
    assert.equal(await js(freezeRenderer), clock);
    await win.webContents.insertCSS(css);
    await js("document.fonts.ready.then(() => true)");
    assert.equal(await js("document.fonts.check('13px Noto Sans CJK SC')"), true);
  };
  // Check the actual controls, not just text present below a scroll fold.
  const visible = {
    "01-workspace": ".track-header, .project-result-bar .version-chip, .user-turn p, .work header .edit-song, .work header [aria-label=版本历史], .corner-control",
    "02-provider": "dialog.provider-page[open] [aria-label=供应商名称], dialog.provider-page[open] .test-provider",
    "03-connection": "dialog.provider-page[open] :is([aria-label='Base URL'], [aria-label='API Key'], [aria-label='Model ID'])",
    "04-model-test": "dialog.provider-page[open] .provider-model-parameters select, dialog.provider-page[open] .test-provider",
    "05-direct": ".project-result-bar .version-chip, .creation-mode-pill",
    "06-guided": ".assistant [aria-live], .creation-mode-pill",
    "07-blueprint": "dialog.blueprint-dialog[open] .blueprint-advanced > summary, dialog.blueprint-dialog[open] .blueprint-fields :is(input, select), dialog.blueprint-dialog[open] footer button",
    "08-piano-roll": ".roll-scroll, .velocity-row, .batch",
    "09-mixer": ".track-header, .mixer-channel, .master-meter, .fx-slot, .mixer-fader",
    "10-refine": ".transcript-content > div:nth-child(n+3) .user-turn p, .transcript-content > div:nth-child(4) .activity-details summary, .transcript-content > div:nth-child(4) .project-result-bar .version-chip",
    "11-export": `${exportDialog} .export-format-buttons :is(button, select), ${vocalExportToggle}`,
    "12-ai-mix": ".mix-dialog textarea, .mix-dialog button",
    "13-other-functions": `${addToComposer}, ${otherFunctions} small, ${otherFunctions} button`,
    "14-appearance": `${themeOptions} button, ${settings} .theme-trigger, ${settings} .shortcut-settings h3`,
    "15-telemetry": `${telemetryToggle}, ${telemetry} h3, ${telemetry} p`,
  };
  const shot = async (name, ready) => {
    console.log("Capturing", name);
    const settled = `(${ready}) && !document.querySelector('.working-card,.stop-turn,.arranger[aria-busy=true],.receipt-error,[role=alert]:not(:empty)')`;
    await wait(settled);
    await js(frames);
    await js("document.fonts.ready.then(() => {document.activeElement?.blur(); return true})");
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
        checked: el.matches('input[type=checkbox]') ? el.checked : undefined,
      })),
    }))()`);
    // Wait for the ResizeObserver, canvas paints and any transcript scrolling.
    let previous, image;
    for (let i = 0; i < 30; i++) {
      await new Promise(resolve => setTimeout(resolve, 125));
      await js(frames);
      image = await win.webContents.capturePage();
      const pixels = image.toBitmap();
      if (previous?.equals(pixels)) break;
      previous = pixels;
      assert.ok(i < 29, name + " did not settle");
    }
    assert.ok(await js(settled), name);
    assert.equal(dom.text, await js("document.body.innerText"));
    const clipped = await js(`(() => {
      const nodes = [...document.querySelectorAll(${JSON.stringify(visible[name])})];
      if (!nodes.length) return ["empty"];
      return nodes.filter(el => {
        const r = el.getBoundingClientRect();
        if (!r.width || !r.height || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return true;
        for (let parent = el.parentElement; parent; parent = parent.parentElement) {
          const box = parent.getBoundingClientRect(), style = getComputedStyle(parent);
          if (style.overflowY !== 'visible' && (r.top < box.top - 1 || r.bottom > box.bottom + 1)) return true;
          if (style.overflowX !== 'visible' && (r.left < box.left - 1 || r.right > box.right + 1)) return true;
        }
        return false;
      }).map(el => el.className || el.tagName);
    })()`);
    assert.deepEqual(clipped, [], name + " clipped: " + clipped.join(", "));
    if (await js("!!document.querySelector('.arranger')")) {
      assert.ok(await js(`['.song-overview canvas','[aria-label=编曲网格]'].every(selector => {
        const canvas = document.querySelector(selector);
        return canvas?.width > 0 && canvas.height > 0 &&
          new Set(new Uint32Array(canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data.buffer)).size > 2;
      })`), name + " empty timeline");
    }
    assert.deepEqual(image.getSize(), { width, height });
    writeFileSync(path.join(out, name + ".dom.json"), JSON.stringify(dom));
    writeFileSync(path.join(out, name + ".png"), image.toPNG());
  };

  await style();
  await wait("!!document.querySelector('.edit-song:enabled')");
  assert.deepEqual(await js(`[
    window.desktop.showOfflineExample,
    document.querySelectorAll('.open-example').length,
    getComputedStyle(document.querySelector('.desktop-shell > .window-bar')).display,
  ]`), [false, 0, "contents"]);
  await select("#project-sidebar .sidebar-footer [aria-haspopup=dialog]");
  await wait(`!!${query(settings + " .settings-sections")}`);
  await click("外观与快捷键");
  await select(settings + " .theme-trigger");
  await shot("14-appearance", `!!${query(themeOptions + " [data-palette=light][aria-pressed=true]")} &&
    ${query(settings + " .shortcut-settings")}?.innerText.includes('Alt+← / →')`);
  await js(`${query(themeOptions)}.hidePopover()`);
  await click("对话偏好");
  await wait(`!!${query(telemetryToggle + ":enabled")}`);
  await js(`${query(telemetry)}.scrollIntoView({block:'center'})`);
  await shot("15-telemetry", `!!${query(telemetryToggle + ":enabled:not(:checked)")}`);
  await select(settings + " .settings-close");
  await wait(`!${query(settings)}`);
  await select(".model-trigger[aria-label=配置模型]");
  const providerPage = "dialog.provider-page[open]";
  const field = name => `(document.querySelector('${providerPage} [aria-label=' + JSON.stringify(${JSON.stringify(name)}) + ']') || [...document.querySelectorAll('${providerPage} label')].find(label =>
    label.textContent.replace(/\\*/g, '').trim() === ${JSON.stringify(name)})?.querySelector('input'))`;
  // Use the reserved demo host for the empty form as well as the filled example.
  await wait(`!!${field("Base URL")}`);
  await js(`${field("Base URL")}.placeholder = "https://api.example.invalid/v1"`);
  await shot("02-provider", `!!document.querySelector('${providerPage}:modal') &&
    !!document.querySelector('${providerPage} .test-provider:disabled') &&
    document.querySelector('${providerPage} .provider-advanced').open === false`);
  await setInput(field("供应商名称"), "OpenAI");
  await setInput(field("Base URL"), "https://api.example.invalid/v1");
  await setInput(field("Model ID"), "gpt-5.4");
  await shot("03-connection", `${field("Base URL")}.value === 'https://api.example.invalid/v1' &&
    ${field("API Key")}.type === 'password' && ${field("Model ID")}.value === 'gpt-5.4'`);
  await click("参数");
  const effort = ".provider-model-parameters select:not([aria-label])";
  await change(effort, "high");
  await js(`${query(effort)}.scrollIntoView({block:'nearest'})`);
  await shot("04-model-test", `${query(effort)}?.value === 'high' &&
    !!document.querySelector('${providerPage} .test-provider:enabled')`);

  const id = await js("document.querySelector('main[data-project-id]')?.dataset.projectId");
  const call = code => js(`(async () => {const d = window.desktop, id = ${JSON.stringify(id)}; ${code}})()`);
  const summary = () => call("return d.summary(id)");
  assert.equal((await summary()).tracks.length, 8);
  let reply, adjustment;
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (!body.stream) {
        const audio = body.messages[0].content[1].input_audio.data;
        const content = probeAnswer(audio, nativeAudioFFmpeg(path.resolve(__dirname, "../../build/runtime")));
        return response.end(JSON.stringify({ choices: [{ message: { content } }] }));
      }
      assert.ok(reply);
      elapsed += 1200;
      if (adjustment && body.messages.at(-1).role !== "tool") {
        const steps = [{ op: "music_mix", action: "update", ...adjustment }];
        if (adjustment.track_id === "trk-2") {
          steps.push({ op: "music_mix", action: "update", track_id: "trk-3", pan: 0.44 },
            { op: "music_arrange", action: "edit_midi", track_id: "trk-1",
              notes: [{ pitch: 74, velocity: 48, start: 72, length: 1.5 }] });
        } else {
          steps.push({ op: "music_arrange", action: "edit_midi", track_id: "trk-1",
            notes: [{ pitch: 69, velocity: 54, start: 7, length: 0.4 }, { pitch: 71, velocity: 62, start: 7.5, length: 0.4 }] });
        }
        steps.push({ op: "music_analyze", mode: "form_audit", sections: [{ name: "全曲", start_bar: 0, end_bar: 20 }] },
          { op: "music_project", action: "save" });
        return invokeTool(response, "edit-" + adjustment.track_id, "music_batch", { steps });
      }
      answer(response, reply);
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const turn = async (message, response, edit) => {
    reply = response;
    adjustment = edit;
    await input("textarea[aria-label=创作想法]", message);
    await select(".submit-turn");
    await wait(`!document.querySelector('.working-card,.stop-turn') && document.body.innerText.includes(${JSON.stringify(response.split("\n").at(-1))})`);
    if (edit) {
      const state = await summary();
      assert.equal(state.dirty, false);
      assert.ok(Math.abs(state.tracks.find(t => t.track_id === edit.track_id).mix.pan - edit.pan) < 0.001);
    }
  };
  try {
    const provider = { name: "创作示例", baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
      protocol: "openai-completions", modelId: "gpt-5.4", audioInput: true, proxy: { mode: "direct" } };
    await call(`await d.providers.save(id, ${JSON.stringify(provider)})`);
    await reload();
    await style();
    await wait(`${query(".model-trigger")}?.textContent.includes("gpt-5.4")`);
    const verified = await call("return d.verifyAudioEndpoint(id, { providerId: (await d.providers.list(id)).activeProviderId, modelId: 'gpt-5.4', effort: 'auto' })");
    assert.ok(verified.ok, verified.code);
    await change(".creation-mode", "guided");
    await turn("《潮汐来信》想写傍晚的码头，有哪些方向？",
      "① 等船 · 长笛先唱，电钢琴在换气时接一句。\n\n② 离港 · 吉他弹切分，贝斯带出船身的摇晃。\n\n③ 入夜 · 弦乐慢慢铺开，最后只剩两声钢琴。\n\n选一个方向，也可以把两种画面接起来。");
    await shot("06-guided", "document.querySelector('.creation-mode').value === 'guided' && document.querySelector('.assistant').innerText.includes('③ 入夜')");
    await input("textarea[aria-label=创作想法]", "从等船写到入夜，尾声留一点空白。");
    await select("[aria-label=创作蓝图]");
    const blueprint = "dialog.blueprint-dialog[open]";
    await wait(`!!document.querySelector('${blueprint}:modal')`);
    await select(`${blueprint} .blueprint-advanced > summary`);
    const draft = {
      style: "轻爵士室内乐", mood: "黄昏，海风渐息", key: "D 大调", meter: "4/4", bpm: "108",
      duration: "20 小节", lead: "长笛", backing: "电钢琴、吉他、贝斯", space: "短混响，近景",
      structure: "前奏 2 小节，主题与变奏各 8 小节，尾声 2 小节渐弱", constraints: "长笛换气时由电钢琴接句，鼓组保持轻柔",
    };
    await change("[aria-label=主音]", "D");
    await change("[aria-label=调式]", "大调");
    await change("[aria-label=拍号]", draft.meter);
    for (const [key, value] of Object.entries(draft)) {
      if (key === "key" || key === "meter") continue;
      await input(`${blueprint} input[placeholder=${JSON.stringify(blueprintPlaceholders[key])}]`, value);
    }
    await shot("07-blueprint", `document.querySelector('${blueprint} input[role=switch]')?.checked &&
      document.querySelector('${blueprint} .blueprint-advanced[open] > summary')?.textContent === '更多选项 · 已填 7 项' &&
      [...document.querySelectorAll('${blueprint} .blueprint-fields :is(input, select)')].every(control => control.value)`);
    await click("完成");
    const pills = "[aria-label=随消息发送的蓝图]";
    await wait(`!document.querySelector('${blueprint}') && document.querySelectorAll('${pills} button').length === ${Object.keys(draft).length}`);
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('${pills} button'), button => button.title)`),
      Object.entries(draft).map(([key, value]) => `${blueprintFields[key]}：${value}`));
    assert.deepEqual(await js("(async()=> (await window.desktop.listThreads(document.querySelector('main').dataset.projectId)).find(t => t.threadId === document.querySelector('main').dataset.threadId).state.blueprint)()"), draft);
    await select("[aria-label=创作蓝图]");
    await click("清空");
    await click("完成");
    await wait(`!document.querySelector('${blueprint}, ${pills}')`);
    await change(".creation-mode", "direct");
    await turn("选等船。长笛居中，进主题前加两个轻柔的引子音。",
      "长笛已经移到中央。第二小节末尾加了两个轻轻上行的八分音符，把旋律引进第三小节。",
      { track_id: "trk-1", pan: 0 });
    await shot("05-direct", `document.querySelector('.creation-mode').value === 'direct' &&
      document.querySelector('.project-result-bar strong')?.textContent === '潮汐来信' &&
      !!document.querySelector('.project-result-bar .version-chip:enabled') &&
      !!document.querySelector('.project-result-bar .listen-controls button:enabled')`);
    await select("[aria-label=展开或收起编曲台]");
    const tracks = "document.querySelectorAll('.track-header').length";
    // Keep the sidebar visible and make room for the overview beside the 264px track headers.
    const splitter = query('[aria-label="调整编曲台宽度"]');
    await wait(`!!${splitter}`);
    for (let step = 0; step < 3; step++) {
      await js(`${splitter}.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))`);
      await js(frames);
    }
    await wait(`${tracks} === 8 && document.querySelector('.song-overview canvas')?.width > 400`);
    await click("全曲范围");
    await click("缩放全曲");
    // Leave room for the final ruler label in the narrow split view.
    const zoom = ".zoom-controls input";
    const position = await js(`Number(${query(zoom)}.value)`);
    if (position > 0) await input(zoom, position - 1);
    await js("document.querySelector('.work article').scrollTop = 0");
    await shot("01-workspace", `${tracks} === 8 && document.querySelector('main').dataset.workspaceView === 'split'`);
    await select("[aria-label=展开或收起编曲台][aria-expanded=true]");
    await turn("中间听起来还是有点挤，有什么办法？",
      "先把两件伴奏乐器分开。电钢琴往左，尼龙吉他往右，给长笛留出正中的位置。音量可以先不动。");
    await turn("就这么调。尾声再加一声轻轻的长笛，改好就保存。",
      "电钢琴移到了左侧，尼龙吉他稍微靠右。第 19 小节加了一声轻柔的长笛，最后一小节留给伴奏收尾。",
      { track_id: "trk-2", pan: -0.38 });
    const sync = await call("return d.syncState(id)");
    assert.ok(!sync.activeTurnId && !sync.pendingSaveTurnId && !sync.diskReopenRequired);
    const task = path.join(profile, "tasks", id);
    const disk = JSON.parse(readFileSync(path.join(task, readFileSync(path.join(task, "desktop-project-ref"), "utf8"), "project.mproj.json")));
    assert.equal(disk.dirty, false);
    assert.equal(sync.lastTurnOutcome.activity.delivery.saved, true);
    assert.equal(sync.lastTurnOutcome.activity.delivery.formAudit, "complete");
    assert.equal(disk.tracks[0].notes.find(n => n.start === 72).velocity, 48);
    await js(`(() => {
      const article = document.querySelector('.work article');
      article.style.paddingBottom = '132px';
      const first = article.querySelectorAll('.user-turn')[2];
      article.scrollTop += first.getBoundingClientRect().top - article.getBoundingClientRect().top - 15;
    })()`);
    await shot("10-refine", "document.querySelectorAll('.user-turn').length === 4 && [...document.querySelectorAll('.activity-details')].at(-1).innerText.includes('工程已保存')");
    await select(addToComposer);
    await wait(`!!${query(otherFunctions)}`);
    assert.deepEqual(await js(`Array.from(${query(otherFunctions)}.querySelectorAll('button:enabled'), button => button.textContent.trim())`),
      ["借鉴风格写新歌", "保留旋律换风格", "参考音频扒谱与分析", "人声录制与精修"]);
    await click("保留旋律换风格");
    await wait(`!${query(composerTools)} && ${query(styleGuide + " strong")}?.textContent === '保留旋律换风格' &&
      ${query(styleGuide)}.innerText.includes('输入目标风格')`);
    await select(addToComposer);
    await shot("13-other-functions", `!!${query(otherFunctions)} && ${query(styleGuide)}?.innerText.includes('输入目标风格')`);
    await select(addToComposer);
    await wait(`!${query(composerTools)}`);
    await click("取消引导");
    await wait(`!${query(styleGuide)}`);
    await select("[aria-label=展开或收起编曲台]");
    await click("专注编曲");
    await select("[aria-label=展开或收起侧栏][aria-expanded=true]");
    await wait("document.querySelector('.song-overview canvas')?.width > 1170");
    await click("全曲范围");
    await click("缩放全曲");
    await js(`(() => {
      const grid = document.querySelector('[aria-label=编曲网格]'), r = grid.getBoundingClientRect();
      grid.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true, cancelable:true, button:2,
        clientX:r.left+r.width*0.25, clientY:r.top+160}));
    })()`);
    await click("编辑音符");
    await wait("!!document.querySelector('.piano-roll')");
    await select(".piano-roll details summary");
    for (let i = 1; i <= 3; i++) await select(`[aria-label=音符列表] > div:nth-child(${i}) input[type=checkbox]`);
    // Collapsing the values table unmounts its checkboxes. Verify the same selection in the batch summary.
    await wait("document.querySelectorAll('[aria-label=音符列表] input:checked').length === 3");
    const selection = await js("document.querySelector('.piano-roll .batch > span').innerText");
    assert.match(selection, /力度/);
    await select(".piano-roll details summary");
    await input("[aria-label=卷帘水平缩放]", 44);
    await shot("08-piano-roll", `!document.querySelector('.piano-roll details').open &&
      document.querySelector('[aria-label=音符网格]').width > 1000 &&
      document.querySelector('.piano-roll .batch > span').innerText === ${JSON.stringify(selection)}`);
    await select("[aria-label=关闭钢琴卷帘]");
    await select(".track-name");

    // Keep five instruments, the example’s Plate Return and Master in one row.
    await call(`
      for (const t of (await d.summary(id)).tracks.slice(5)) {
        await d.sendLevel(id, t.track_id, "reverb", null, (await d.summary(id)).revision);
        await d.edit(id, t.track_id, 'apply', [{op:'track_delete'}], (await d.summary(id)).revision);
      }
      for (const [key,level] of [['trk-1',-12],['trk-2',-18],['trk-3',-15],['trk-4',-24]]) {
        await d.sendLevel(id, key, 'reverb', level, (await d.summary(id)).revision);
      }
    `);
    // Track count can settle before the last send update reaches React.
    const revision = (await summary()).revision;
    await wait(`${tracks} === 5 && document.querySelector('.bar .history-controls')?.title === '工程 r${revision}'`);
    await click("调音台");
    // Only one inspector opens at a time. Show the whole chain alongside the master meter.
    await select('[data-testid="mixer-select-master"]');
    const addMasterFx = '.fx-add[aria-label="Master FX"]';
    await select(addMasterFx);
    await click("6 段 EQ");
    await input('.mix-fx-editor [aria-label="高通 Hz"]', 30);
    await click("插入效果");
    await wait("!!document.querySelector('[data-effect=eq]')");
    await select(addMasterFx);
    await click("压缩器");
    await click("插入效果");
    await wait("!!document.querySelector('[data-effect=compressor]')");
    await select(addMasterFx);
    await click("限幅器");
    await input('.mix-fx-editor [aria-label="上限 dB"]', -1.5);
    await click("插入效果");
    await wait("!!document.querySelector('[data-effect=limiter]')");
    await select(".transport-play");
    await wait("/综合 -?[0-9.]+ LUFS/.test(document.querySelector('.master-meter')?.innerText)");
    await select(".transport-play[aria-pressed=true]");
    await js("document.querySelector('.playback-strip audio').currentTime = 0");
    await wait("document.querySelector('.playback-strip small')?.innerText.startsWith('0.0 /')");
    await shot("09-mixer", "!!document.querySelector('[data-effect=limiter]') && document.querySelectorAll('[data-channel=return]').length === 1");
    await select(".mixer-panel .mix-optimize");
    await input(".mix-dialog textarea", "让长笛更靠前，电钢琴保持温暖。收紧贝斯的低频，保留吉他的拨弦细节。");
    await shot("12-ai-mix", "!!document.querySelector('.mix-dialog[open] button.primary:enabled')");
    await click("取消");
    await select("[aria-label=关闭调音台]");
    // Closing the dock restores keyboard focus on the next frame.
    await wait("!document.querySelector('.mixer-panel') && document.activeElement.matches('[data-mixer-trigger]')");
    await js("document.activeElement.blur()");
    await click("导出");
    await shot("11-export", `!!${query(vocalExportToggle + '[aria-expanded="false"]')} && document.querySelector(".playback-strip audio")?.readyState >= 2 && ['导出 WAV','导出 MP3','导出整曲 MIDI','导出 MusicXML','导出分轨','导出 DAW 交接包'].every(label =>
      [...document.querySelectorAll('dialog.export-dialog[open] .export-actions button:enabled')].some(b => b.innerText === label))`);
    await select(vocalExportToggle);
    await wait(`!!${query(vocalExportToggle + '[aria-expanded="true"][aria-controls="vocal-export-panel"]')} &&
      !!${query(vocalExportPanel + '#vocal-export-panel')}`);
    await select(vocalExportToggle);
    await wait(`!!${query(vocalExportToggle + '[aria-expanded="false"]')} && !${query(vocalExportPanel)}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

module.exports = { configure, capture };
