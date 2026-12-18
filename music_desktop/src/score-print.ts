import { BrowserWindow, session } from "electron";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

// Main process only. The IPC boundary accepts format and grid, never HTML or a URL.
export async function printScore(html: string, signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  const folder = await mkdtemp(join(tmpdir(), "score-pdf-"));
  const file = join(folder, "score.html");
  const allowed = pathToFileURL(file).href;
  const partition = "score-pdf-" + randomUUID();
  let isolated: Electron.Session | undefined;
  let win: BrowserWindow | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    await writeFile(file, html, { mode: 0o600, flag: "wx", signal });
    signal.throwIfAborted();
    isolated = session.fromPartition(partition, { cache: false });
    isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    isolated.setPermissionCheckHandler(() => false);
    isolated.webRequest.onBeforeRequest((details, reply) => {
      reply({ cancel: details.url !== allowed || details.resourceType !== "mainFrame" });
    });
    win = new BrowserWindow({
      show: false,
      webPreferences: {
        partition, javascript: false, nodeIntegration: false, contextIsolation: true,
        sandbox: true, webSecurity: true, devTools: false, webviewTag: false,
      },
    });
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", e => e.preventDefault());
    wc.on("will-frame-navigate", e => e.preventDefault());
    wc.on("will-redirect", e => e.preventDefault());
    const pdf = await new Promise<Buffer>((resolve, reject) => {
      stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      if (signal.aborted) return stop();
      timer = setTimeout(() => reject(Error("PDF 曲谱打印超时。")), 60_000);
      wc.once("render-process-gone", () => reject(Error("PDF 打印进程异常退出。")));
      wc.once("destroyed", () => reject(Error("PDF 打印窗口已关闭。")));
      wc.once("did-finish-load", () => {
        if (wc.getURL() !== allowed || signal.aborted) return reject(Error("PDF 打印页面已失效。"));
        void Promise.resolve().then(() => wc.printToPDF({ pageSize: "A4", printBackground: true, preferCSSPageSize: true,
          margins: { top: 0, bottom: 0, left: 0, right: 0 } })).then(resolve, reject);
      });
      wc.loadURL(allowed).catch(reject);
    });
    if (pdf.length > 64 << 20 || pdf.toString("ascii", 0, 5) !== "%PDF-")
      throw Error("PDF 文件无效或超出大小限制。");
    return pdf;
  } finally {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
    try {
      if (win && !win.isDestroyed()) win.destroy();
      if (isolated) {
        isolated.webRequest.onBeforeRequest(null);
        isolated.setPermissionRequestHandler(null);
        isolated.setPermissionCheckHandler(null);
        await Promise.all([isolated.closeAllConnections(), isolated.clearData(), isolated.clearCache()]);
      }
    } finally {
      await rm(folder, { recursive: true, force: true, maxRetries: 4 });
    }
  }
}
