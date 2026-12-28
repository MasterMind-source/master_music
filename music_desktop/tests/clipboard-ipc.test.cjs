const assert = require("node:assert/strict");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");
const { mkdtemp, realpath, rm, writeFile } = require("node:fs/promises");

// Electron runs this same file as its main entry with a fresh, offline profile.
if (process.type === "browser") {
  const { app } = require("electron");
  app.disableHardwareAcceleration();
  app.setPath("userData", process.env.DESKTOP_TEST_PROFILE);
  app.once("browser-window-created", (_, win) => {
    win.webContents.once("did-finish-load", async () => {
      try {
        await checkWorkbenchPaste(win);
        console.log("clipboard checks complete");
        app.quit();
      } catch (error) {
        console.error(error);
        process.emit("SIGTERM"); // Let main shut down its workers before exiting.
      }
    });
  });
  require("../dist/main.js");
  return;
}

const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const os = require("node:os");

test("copyText uses native clipboard only for the authorized main frame and bounded strings", async () => {
  const handlers = new Map();
  const writes = [];
  let desktop;
  let current;
  const ui = path.resolve(__dirname, "../dist/ui/index.html");
  const mainFrame = { url: pathToFileURL(ui).href };
  const sender = { mainFrame };
  const event = { sender, senderFrame: mainFrame };
  const electron = {
    app: { getPath: () => __dirname, isPackaged: false },
    protocol: { handle() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    clipboard: { writeText: text => writes.push(text) },
    contextBridge: { exposeInMainWorld: (_, api) => { desktop = api; } },
    ipcRenderer: { invoke: async (channel, ...args) => handlers.get(channel)(event, ...args) },
  };
  const original = Module._load;
  let installProjects;
  try {
    Module._load = function (id, ...args) {
      return id === "electron" ? electron : original.call(this, id, ...args);
    };
    ({ installProjects } = require("../dist/project-ipc.js"));
    require("../dist/preload.js");
  } finally {
    Module._load = original;
  }
  const close = installProjects(() => current, ui);
  const clipboardRead = /clipboard|readText|paste/i;
  assert.deepEqual(Object.keys(desktop).filter(key => clipboardRead.test(key)), []);
  assert.deepEqual([...handlers.keys()].filter(key => clipboardRead.test(key)), []);
  await assert.rejects(desktop.copyText("无窗口"));
  current = { webContents: sender };
  assert.equal(await desktop.copyText("乐句 🎵\n第二行"), undefined);
  const handler = handlers.get("desktop:copy-text");
  assert.throws(() => handler({ ...event, sender: { mainFrame } }, "other window"));
  assert.throws(() => handler({ ...event, senderFrame: { ...mainFrame } }, "subframe"));
  assert.throws(() => handler({ ...event, senderFrame: null }, "detached frame"));
  mainFrame.url = "https://example.invalid/";
  assert.throws(() => handler(event, "foreign navigation"));
  mainFrame.url = pathToFileURL(ui).href;
  await assert.rejects(desktop.copyText({ text: "not a string" }));
  await assert.rejects(desktop.copyText("X".repeat(256 * 1024 + 1)));
  await close();
  await assert.rejects(desktop.copyText("关闭后"));
  assert.deepEqual(writes, ["乐句 🎵\n第二行"]);
});

test("main and preload never read clipboard text, including through desktop-project", () => {
  for (const file of ["main", "project-ipc", "preload"]) {
    const source = require("node:fs").readFileSync(path.join(__dirname, "../dist", file + ".js"), "utf8");
    assert.doesNotMatch(source, /\bclipboard\s*\.\s*read\w*\b|\breadText\b/i, file);
  }
});

test("Linux workbench supports native paste with the menu bar hidden", {
  skip: process.platform !== "linux",
}, async () => {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), "music-paste-"));
  try {
    await writeFile(path.join(profile, "model-providers.json"), JSON.stringify({ activeProviderId: null, providers: [] }));
    const electron = require("electron");
    const args = ["--ozone-platform=x11", __filename];
    const { stdout } = await promisify(execFile)(
      process.env.DISPLAY ? electron : "xvfb-run",
      process.env.DISPLAY ? args : ["-a", electron, ...args],
      {
        timeout: 45000,
        env: { ...process.env, DESKTOP_TEST_PROFILE: profile, MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills") },
      },
    );
    assert.match(stdout, /clipboard checks complete/);
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});

async function checkWorkbenchPaste(win) {
  const { Menu, clipboard } = require("electron");
  const { once } = require("node:events");
  const { setTimeout: delay } = require("node:timers/promises");
  const wc = win.webContents;
  const js = code => wc.executeJavaScript(code);
  async function wait(expression) {
    for (let i = 0; i < 200; i++) {
      if (await js(expression)) return;
      await delay(25);
    }
    assert.fail("Timed out waiting for " + expression);
  }
  win.focus();
  wc.focus();
  await wait('document.hasFocus() && !!document.querySelector(".model-trigger[aria-label=配置模型]")');
  assert.equal(win.isMenuBarVisible(), false);
  clipboard.writeText("permission-test");
  assert.ok(await js('navigator.clipboard.readText().then(() => false, e => e.name === "NotAllowedError")'));
  const roles = menu => menu.items.map(item => item.role).filter(Boolean);
  const edit = Menu.getApplicationMenu().items.find(item => item.role === "editmenu");
  assert.deepEqual(roles(edit.submenu), ["undo", "redo", "cut", "copy", "paste", "pasteandmatchstyle", "delete", "selectall"]);

  // Observe the actual Menu built by main. Activate its native role directly so
  // the test does not depend on system menu labels, geometry or external tools.
  let popup;
  const show = Menu.prototype.popup;
  Menu.prototype.popup = function (options) {
    popup = this;
    return show.call(this, options);
  };
  wc.emit("context-menu", {}, { isEditable: false, selectionText: "" });
  assert.equal(popup, undefined);
  wc.emit("context-menu", {}, { isEditable: false, selectionText: "乐句" });
  assert.deepEqual(roles(popup), ["copy"]);
  popup.closePopup(win);

  async function check(label, type, prefix) {
    const field = type === "textarea" ? 'document.querySelector(".work textarea[aria-label=创作想法]")'
      : `(document.querySelector('dialog.provider-page[open] [aria-label=' + JSON.stringify(${JSON.stringify(label)}) + ']') || [...document.querySelectorAll("dialog.provider-page[open] label")].find(l => l.textContent.replace(/\\*/g, "").trim() === ${JSON.stringify(label)})?.querySelector("input"))`;
    // The composer renders read-only while the initial thread sync is pending.
    await wait(`${field}?.matches(":read-write")`);
    for (const method of ["Ctrl+V", "Shift+Insert", "native", "context"]) {
      const [actualType, focused, x, y] = await js(`(() => {
        const field = ${field};
        field.scrollIntoView({ block: "center", behavior: "instant" });
        field.focus();
        field.select();
        const rect = field.getBoundingClientRect();
        return [field.type, document.activeElement === field, Math.round(rect.x + 10), Math.round(rect.y + rect.height / 2)];
      })()`);
      assert.equal(actualType, type, label);
      assert.ok(focused, label);
      const value = prefix + method;
      clipboard.writeText(value);
      if (method === "context") {
        popup = undefined;
        const opened = once(wc, "context-menu", { signal: AbortSignal.timeout(3000) });
        for (const type of ["mouseDown", "mouseUp"]) {
          wc.sendInputEvent({ type, x, y, button: "right", clickCount: 1 });
        }
        const [, params] = await opened;
        assert.ok(params.isEditable, label);
        assert.deepEqual(roles(popup), ["cut", "copy", "paste", "selectall"]);
        if (type === "password") {
          assert.equal(popup.items.find(item => item.role === "cut").enabled, false);
          assert.equal(popup.items.find(item => item.role === "copy").enabled, false);
        }
        const paste = popup.items.find(item => item.role === "paste");
        assert.ok(paste.enabled, label);
        popup.closePopup(win);
        paste.click({}, win, wc);
      } else if (method === "native") {
        wc.paste();
      } else {
        const ctrl = method === "Ctrl+V";
        for (const type of ["keyDown", "keyUp"]) {
          wc.sendInputEvent({ type, keyCode: ctrl ? "V" : "Insert", modifiers: [ctrl ? "control" : "shift"] });
        }
      }
      await wait(`${field}.value === ${JSON.stringify(value)}`);
    }
  }
  await check("Chat", "textarea", "乐句 🎵 ");
  await js('document.querySelector(".model-trigger[aria-label=配置模型]").click()');
  await wait('!!document.querySelector("dialog.provider-page[open] input[aria-label=供应商名称]")');
  await check("API Key", "password", "fake-key-");
  await check("Base URL", "url", "https://example.invalid/");
  await check("Model ID", "text", "test-model-");
  await js('document.querySelector("dialog.provider-page[open] .provider-advanced summary").click()');
  await js(`(() => {
    const proxy = document.querySelector('[aria-label=全局代理]');
    proxy.value = "manual";
    proxy.dispatchEvent(new Event("change", { bubbles: true }));
  })()`);
  await check("代理地址", "password", "http://127.0.0.1:8080/");
}
