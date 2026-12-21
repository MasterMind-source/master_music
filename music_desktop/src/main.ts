import { readTheme, themeBackground } from "./preferences";
import { lifecycle } from "./lifecycle";
import { installProjects } from "./project-ipc";
import { workbenchWindow } from "./workbench-window";
import { app, BrowserWindow, Menu, protocol, session } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "master-media",
    privileges: { standard: true, secure: true, stream: true, corsEnabled: true },
  },
]);
let quitting = false;
let cleaned = false;
let terminationCode: number | undefined;
lifecycle("desktop", "start");
process.on("exit", code => lifecycle("desktop", "exit", { code }));
let shutdown: ReturnType<typeof installProjects> | undefined;
const uiFile = path.join(__dirname, "ui", "index.html");

function installApplicationMenu() {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === "darwin" ? [{ role: "appMenu" as const }] : []),
    { role: "fileMenu" },
    {
      role: "editMenu",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "pasteAndMatchStyle" },
        { role: "delete" },
        { type: "separator" },
        { role: "selectAll" },
      ],
    },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]));
}

const workbench = workbenchWindow<BrowserWindow>(async () => {
  const icon = app.isPackaged
    ? path.join(process.resourcesPath, "runtime", "master_music_logo.png")
    : path.resolve(
        __dirname,
        "../../music_agent_core/assets/master_music_logo.png",
      );
  const theme = await readTheme(app.getPath("userData"));
  const showOfflineExample = !app.isPackaged && process.env.DESKTOP_TEST_SCENARIO === "offline-example";
  const win = new BrowserWindow({
    ...(existsSync(icon) ? { icon } : {}),
    width: 1360,
    height: 850,
    autoHideMenuBar: true,
    minWidth: 680,
    minHeight: 480,
    backgroundColor: themeBackground[theme],
    webPreferences: {
      additionalArguments: [`--music-theme=${theme}`, `--music-offline-example=${showOfflineExample}`],
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js"),
    },
  });
  win.webContents.on("context-menu", (_event, { isEditable, selectionText, editFlags }) => {
    if (!isEditable && !selectionText) return;
    const menu = Menu.buildFromTemplate(isEditable ? [
      { role: "cut", enabled: editFlags.canCut },
      { role: "copy", enabled: editFlags.canCopy },
      { role: "paste", enabled: editFlags.canPaste },
      { type: "separator" },
      { role: "selectAll", enabled: editFlags.canSelectAll },
    ] : [{ role: "copy" }]);
    menu.popup({ window: win });
  });
  win.on("close", () => lifecycle("window", "closing"));
  win.webContents.on("did-finish-load", () => lifecycle("renderer", "ready", { child: win.webContents.getOSProcessId() }));
  win.webContents.on("did-start-navigation", details => {
    if (details.isMainFrame && !details.isSameDocument) shutdown?.discardMidiImports();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    lifecycle("renderer", "gone", { reason: details.reason, code: details.exitCode });
    shutdown?.discardMidiImports();
  });
  win.on("closed", () => {
    if (workbench.closed(win)) shutdown?.discardMidiImports();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.on("will-attach-webview", (event) => event.preventDefault());
  return win;
}, win => win.loadFile(uiFile));
const openWorkbench = workbench.open;
function reportStartupError(error: unknown) {
  shutdown?.disposeTelemetry();
  console.error(error);
  app.exit(1);
}

function showWorkbench() {
  if (!shutdown || quitting) return;
  const current = workbench.current();
  if (!current) {
    void openWorkbench().catch(reportStartupError);
    return;
  }
  if (current.isMinimized()) current.restore();
  current.focus();
}

if (process.platform === "win32" && app.isPackaged) {
  app.setAppUserModelId("com.squirrel.master_music.master-music-desktop");
}
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", showWorkbench);
  app.on("activate", showWorkbench);
  app.whenReady().then(() => {
    installApplicationMenu();
    shutdown = installProjects(workbench.current, uiFile);
    session.defaultSession.setPermissionRequestHandler(
      (_wc, _permission, callback) => callback(false),
    );
    return openWorkbench();
  }).catch(reportStartupError);
}
app.on("child-process-gone", (_, details) =>
  lifecycle("electron-child", "gone", { kind: details.type, reason: details.reason, code: details.exitCode }));
for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143]] as const) {
  process.once(signal, () => {
    terminationCode ??= code;
    lifecycle("desktop", "signal", { signal });
    app.quit();
  });
}
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
app.on("before-quit", (event) => {
  if (cleaned || !shutdown) {
    if (terminationCode !== undefined) app.exit(terminationCode);
    return;
  }
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  lifecycle("desktop", "shutdown-start");
  const close = shutdown;
  close.disposeTelemetry();
  const deadline = setTimeout(() => {
    lifecycle("desktop", "shutdown-deadline");
    app.exit(terminationCode ?? 1);
  }, 12_000);
  void close().then(
    () => lifecycle("desktop", "shutdown-finished"),
    error => lifecycle("desktop", "shutdown-error", { code: (error as NodeJS.ErrnoException)?.code }),
  ).finally(() => {
    clearTimeout(deadline);
    cleaned = true;
    shutdown = undefined;
    if (terminationCode === undefined) app.quit();
    else app.exit(terminationCode);
  });
});
