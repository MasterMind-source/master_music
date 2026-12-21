import { readTheme, themeBackground } from "./preferences";
import { lifecycle } from "./lifecycle";
import { installProjects } from "./project-ipc";
import type { MicGrantManager, PendingMicGrant } from "./desktop-types";
import { workbenchWindow } from "./workbench-window";
import { app, BrowserWindow, Menu, protocol, session } from "electron";
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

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
const uiUrl = pathToFileURL(uiFile).href;
const taskUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const micLifetime = 15_000;
let gestureUntil = 0;
let pendingMic: PendingMicGrant | undefined;

function trustedFrame(sender: Electron.WebContents | null | undefined, frame: Electron.WebFrameMain | null | undefined) {
  return !!sender && !!frame && !sender.isDestroyed() && sender === workbench.current()?.webContents &&
    frame === sender.mainFrame && frame.url === uiUrl;
}

function clearMic() {
  clearTimeout(pendingMic?.timer);
  pendingMic = undefined;
  gestureUntil = 0;
}

function validMic(sender: Electron.WebContents, taskId: string) {
  const grant = pendingMic;
  if (!grant || sender.isDestroyed() || sender.id !== grant.contentsId || grant.taskId !== taskId) return false;
  try {
    if (!quitting && Date.now() < grant.expiresAt && trustedFrame(sender, grant.frame) &&
        grant.isActive(taskId) === true) return true;
  } catch {
    // Fail closed if the frame or task disappeared during shutdown.
  }
  clearMic();
  return false;
}

// Inject into installProjects so the recording handler never imports the app entry point.
// Only desktop-recording/requestMicGrant may issue, after trustedSender and task validation.
export const micGrants: MicGrantManager = {
  issue(event, taskId, isActive) {
    const now = Date.now();
    if (quitting || !trustedFrame(event.sender, event.senderFrame) || !event.sender.isFocused() ||
        now >= gestureUntil || typeof taskId !== "string" || !taskUuid.test(taskId) ||
        typeof isActive !== "function" || isActive(taskId) !== true)
      return { granted: false, expiresAt: 0, reason: "mic_grant_denied" };
    clearMic();
    const expiresAt = now + micLifetime;
    pendingMic = {
      contentsId: event.sender.id, frame: event.sender.mainFrame, taskId, isActive, expiresAt,
      timer: setTimeout(clearMic, micLifetime).unref(),
    };
    return { granted: true, expiresAt };
  },
  has: validMic,
  revoke(sender, taskId) {
    if (pendingMic?.contentsId === sender.id && pendingMic.taskId === taskId) clearMic();
  },
};

function uiOrigin(origin: string) {
  return origin === "file://" || origin === "file:///" || origin === uiUrl;
}

function audioOnly(types: unknown) {
  return Array.isArray(types) && types.length === 1 && types[0] === "audio";
}

function installPermissions(ses: Electron.Session) {
  // A file origin can serialize to "null". Bind media requests to the actual
  // workbench document as well as checking Origin on the protocol response.
  ses.webRequest.onBeforeRequest((details, reply) => {
    reply({ cancel: details.url.startsWith("master-media:") && !trustedFrame(details.webContents, details.frame) });
  });
  ses.setPermissionCheckHandler((sender, permission, origin, details) => {
    // Electron checks a single mediaType, then requests an array of mediaTypes.
    if (permission !== "media" || !sender || !pendingMic || details.isMainFrame !== true ||
        details.requestingUrl !== uiUrl || details.mediaType !== "audio" ||
        ("mediaTypes" in details && !audioOnly(details.mediaTypes)) ||
        !uiOrigin(origin) || details.embeddingOrigin !== undefined ||
        (details.securityOrigin !== undefined && !uiOrigin(details.securityOrigin))) return false;
    return validMic(sender, pendingMic.taskId);
  });
  ses.setPermissionRequestHandler((sender, permission, callback, details) => {
    if (permission !== "media" || !sender || !pendingMic || details.isMainFrame !== true ||
        details.requestingUrl !== uiUrl || !validMic(sender, pendingMic.taskId))
      return callback(false);
    // Consume before invoking Chromium, including malformed or mixed requests.
    clearMic();
    const { mediaTypes, securityOrigin } = details as Electron.MediaAccessPermissionRequest;
    callback(audioOnly(mediaTypes) && (!("mediaType" in details) || details.mediaType === "audio") &&
      (securityOrigin === undefined || uiOrigin(securityOrigin)));
  });
}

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
  // A single recent native activation must accompany the isolated preload's
  // trusted record-button click. Never take a userGesture flag over IPC.
  win.webContents.on("before-mouse-event", (_event, mouse) => {
    if (mouse.type === "mouseUp" && mouse.button === "left") gestureUntil = Date.now() + 1_000;
  });
  win.webContents.on("before-input-event", (_event, input) => {
    if (!input.isAutoRepeat && ((input.key === "Enter" && input.type === "keyDown") ||
        (input.key === " " && input.type === "keyUp"))) gestureUntil = Date.now() + 1_000;
  });
  win.on("close", () => {
    clearMic();
    lifecycle("window", "closing");
  });
  win.webContents.on("destroyed", clearMic);
  win.webContents.on("did-finish-load", () => lifecycle("renderer", "ready", { child: win.webContents.getOSProcessId() }));
  win.webContents.on("did-start-navigation", details => {
    if (details.isMainFrame) clearMic();
    if (details.isMainFrame && !details.isSameDocument) shutdown?.discardMidiImports();
  });
  win.webContents.on("render-process-gone", (_event, details) => {
    clearMic();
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
    installPermissions(session.defaultSession);
    const install: (window: typeof workbench.current, uiFile: string, grants: MicGrantManager) =>
      ReturnType<typeof installProjects> = installProjects;
    shutdown = install(workbench.current, uiFile, micGrants);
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
  clearMic();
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
