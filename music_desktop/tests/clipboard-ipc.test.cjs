const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const { pathToFileURL } = require("node:url");
const path = require("node:path");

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
