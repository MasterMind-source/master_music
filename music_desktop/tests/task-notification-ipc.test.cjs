const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { randomUUID } = require("node:crypto");
const Module = require("node:module");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

test("task notifications accept only the trusted main frame and restore the unfocused window on click", async () => {
  const handlers = new Map();
  const shown = [];
  const windowCalls = [];
  let desktop;
  let supported = true;
  let focused = true;
  let headless = false;
  const ui = path.resolve(__dirname, "../dist/ui/index.html");
  const url = pathToFileURL(ui).href;
  const mainFrame = { url };
  const sender = { mainFrame };
  const event = { sender, senderFrame: mainFrame };
  const window = {
    webContents: sender,
    isDestroyed: () => false,
    isFocused: () => focused,
    isMinimized: () => true,
    restore: () => windowCalls.push("restore"),
    show: () => windowCalls.push("show"),
    focus: () => windowCalls.push("focus"),
  };
  const electron = {
    app: { getPath: () => __dirname, isPackaged: false },
    protocol: { handle() {} },
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    Notification: class extends EventEmitter {
      static isSupported() { return supported; }
      constructor(payload) { super(); this.payload = payload; }
      show() {
        if (headless) throw Error("Desktop notification daemon unavailable");
        shown.push(this);
      }
    },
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
  const shutdown = installProjects(() => window, ui);
  const handler = handlers.get("desktop:notify-task-done");
  const payload = { taskId: randomUUID(), title: "工程已完成", body: "3 轨" };
  assert.throws(() => handler({ ...event, sender: { mainFrame } }, payload));
  assert.throws(() => handler({ ...event, senderFrame: { ...mainFrame } }, payload));
  mainFrame.url = "https://example.invalid/";
  assert.throws(() => handler(event, payload));
  mainFrame.url = url;
  await assert.rejects(desktop.notifyTaskDone({ ...payload, taskId: "../invalid" }));
  await assert.rejects(desktop.notifyTaskDone({ ...payload, body: "x".repeat(513) }));
  await desktop.notifyTaskDone(payload);
  focused = false;
  supported = false;
  await desktop.notifyTaskDone(payload);
  supported = true;
  headless = true;
  await desktop.notifyTaskDone(payload);
  assert.deepEqual(shown, []);
  headless = false;
  assert.equal(await desktop.notifyTaskDone(payload), undefined);
  assert.deepEqual(shown[0].payload, { title: payload.title, body: payload.body });
  shown[0].emit("click");
  assert.deepEqual(windowCalls, ["restore", "show", "focus"]);
  await shutdown();
  await assert.rejects(desktop.notifyTaskDone(payload));
});
