import { installProjects } from "./project-ipc";
import { app, BrowserWindow, protocol, session } from "electron";
import { spawn } from "node:child_process";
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
    autoHideMenuBar: true,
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
function handleSquirrelEvent(): boolean {
  if (process.platform !== "win32" || !app.isPackaged) return false;
  app.setAppUserModelId("com.squirrel.master_music.master-music-desktop");
  const event = process.argv[1];
  if (event === "--squirrel-obsolete") {
    app.quit();
    return true;
  }
  const shortcut =
    event === "--squirrel-install" || event === "--squirrel-updated"
      ? "--createShortcut"
      : event === "--squirrel-uninstall"
        ? "--removeShortcut"
        : undefined;
  if (!shortcut) return false;
  const update = path.resolve(path.dirname(process.execPath), "..", "Update.exe");
  const child = spawn(update, [shortcut, path.basename(process.execPath)], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.on("error", (error) => console.error(error));
  child.unref();
  app.quit();
  return true;
}

function reportStartupError(error: unknown) {
  console.error(error);
  app.exit(1);
}

function showWorkbench() {
  if (!shutdown) return;
  if (!current) {
    void openWorkbench().catch(reportStartupError);
    return;
  }
  if (current.isMinimized()) current.restore();
  current.focus();
}

if (!handleSquirrelEvent()) {
  if (!app.requestSingleInstanceLock()) app.quit();
  else {
    app.on("second-instance", showWorkbench);
    app.on("activate", showWorkbench);
    app.whenReady().then(() => {
      shutdown = installProjects(() => current, uiFile);
      session.defaultSession.setPermissionRequestHandler(
        (_wc, _permission, callback) => callback(false),
      );
      return openWorkbench();
    }).catch(reportStartupError);
  }
}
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
