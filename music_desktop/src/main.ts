import { installProjects } from "./project-ipc";
import { app, BrowserWindow, protocol, session } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "master-media",
    privileges: { standard: true, secure: true, stream: true },
  },
]);
let current: BrowserWindow | null = null;
let shutdown: (() => Promise<void>) | undefined;
const uiFile = path.join(__dirname, "ui", "index.html");
const openWorkbench = async () => {
  const icon = app.isPackaged
    ? path.join(process.resourcesPath, "runtime", "master_music_logo.png")
    : path.resolve(
        __dirname,
        "../../music_agent_core/assets/master_music_logo.png",
      );
  const win = new BrowserWindow({
    ...(existsSync(icon) ? { icon } : {}),
    width: 1360,
    height: 850,
    minWidth: 680,
    minHeight: 480,
    backgroundColor: "#fafafa",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });
  current = win;
  win.on("closed", () => {
    current = null;
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  await win.loadFile(uiFile);
};
app
  .whenReady()
  .then(async () => {
    shutdown = installProjects(() => current, uiFile);
    session.defaultSession.setPermissionRequestHandler(
      (_wc, _permission, callback) => callback(false),
    );
    await openWorkbench();
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) void openWorkbench();
    });
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", (event) => {
  if (!shutdown) return;
  event.preventDefault();
  const close = shutdown;
  shutdown = undefined;
  close().finally(() => app.quit());
});
