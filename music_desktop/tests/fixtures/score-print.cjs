const { app, BrowserWindow, session } = require("electron");
const { printScore } = require("../../dist/score-print.js");
const { withScore } = require("./score-project.cjs");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { fileURLToPath } = require("node:url");

app.disableHardwareAcceleration();
const base = process.env.DESKTOP_TEST_PROFILE;
app.setPath("userData", base);
app.on("window-all-closed", () => {});
const windows = [], partitions = new Set(), files = [];
let denied, opened, printed = 0;
app.on("session-created", s => {
  if (s.isPersistent()) return;
  const wr = s.webRequest, original = wr.onBeforeRequest.bind(wr);
  wr.onBeforeRequest = listener => {
    if (listener) denied = details => {
      let result;
      listener(details, reply => { result = reply.cancel; });
      return result;
    };
    return original(listener);
  };
});
app.on("browser-window-created", (_, win) => {
  windows.push(win);
  const wc = win.webContents;
  const open = wc.setWindowOpenHandler.bind(wc);
  wc.setWindowOpenHandler = handler => { opened = handler; return open(handler); };
  const print = wc.printToPDF.bind(wc);
  let loaded = false;
  wc.once("did-finish-load", () => { loaded = true; });
  wc.printToPDF = async options => {
    assert.ok(loaded && !win.isVisible());
    assert.equal(options.pageSize,"A4");
    assert.equal(options.printBackground,true);
    const prefs = wc.getLastWebPreferences();
    assert.equal(prefs.javascript,false);
    assert.equal(prefs.sandbox,true);
    assert.equal(prefs.nodeIntegration,false);
    assert.equal(prefs.contextIsolation,true);
    assert.ok(!prefs.preload);
    assert.ok(!wc.session.isPersistent() && wc.session !== session.defaultSession && !partitions.has(wc.session));
    partitions.add(wc.session);
    const allowed = wc.getURL();
    files.push(fileURLToPath(allowed));
    assert.equal(denied({ url: allowed, resourceType:"mainFrame" }),false);
    for (const url of [allowed + ".other","https://example.invalid","file:///etc/passwd","master-media://private/"])
      assert.equal(denied({ url, resourceType:"mainFrame" }),true);
    assert.equal(denied({ url:allowed, resourceType:"image" }),true);
    assert.equal(opened({ url:"about:blank" }).action,"deny");
    for (const name of ["will-navigate","will-frame-navigate","will-redirect"]) {
      let blocked = false;
      wc.emit(name, { preventDefault() { blocked = true; } });
      assert.ok(blocked);
    }
    printed++;
    return print(options);
  };
});

async function verifyCleanup() {
  assert.ok(windows.every(w => w.isDestroyed()));
  assert.equal(BrowserWindow.getAllWindows().length,0);
  for (const file of files) await assert.rejects(fs.stat(path.dirname(file)), { code:"ENOENT" });
}

async function main() {
  const signal = new AbortController().signal;
  if (process.env.SCORE_HTML) {
    const bytes = await printScore(await fs.readFile(path.join(base,"print.html"),"utf8"),signal);
    await fs.writeFile(path.join(base,"out.pdf"),bytes);
    await verifyCleanup();
    return;
  }
  for (const name of ["潮汐来信","节拍练习"]) await withScore(base, name, async ({ task, count, root }) => {
    const output = path.join(root,"out");
    await fs.mkdir(output);
    let pages;
    const result = await task.exportFiles("pdf",output,0,count,undefined,signal,randomUUID(),"wav","1/16",
      (html, signal) => {
        pages = html.match(/<svg /g).length;
        assert.ok(pages > 1 && pages <= 120);
        return printScore(html, signal);
      });
    assert.equal(result.count,1);
    const pdf = await fs.readFile(path.join(output,result.folder,"曲谱.pdf"));
    assert.equal(pdf.subarray(0,5).toString(),"%PDF-");
    assert.equal((pdf.toString("latin1").match(/\/Type\s*\/Page\b/g) ?? []).length,pages);
    await fs.writeFile(path.join(base,name+".pdf"),pdf);
    console.log(name,"bars",count,"pages",pages,"bytes",pdf.length);
    await verifyCleanup();
    if (name === "节拍练习") {
      const initial = windows.length;
      await assert.rejects(task.exportFiles("pdf",output,0,4000,undefined,signal,randomUUID(),"wav","1/8",printScore),/120 页/);
      assert.equal(windows.length,initial);
      return;
    }
    const job = randomUUID();
    let stopped;
    app.once("browser-window-created", (_, w) => w.webContents.once("did-finish-load", () => {
      stopped = task.cancelExport(job);
    }));
    await assert.rejects(task.exportFiles("package",output,0,1,undefined,signal,job,"wav","1/32",printScore),
      { code:"export_cancelled" });
    assert.ok(stopped);
    await stopped;
    await verifyCleanup();
    assert.deepEqual(await fs.readdir(output),[result.folder]);
    assert.deepEqual(await fs.readdir(path.join(root,"projects/song/.tmp")),[]);
    assert.deepEqual(await fs.readdir(path.join(root,".tmp/export-cancel")),[]);
  });
  assert.equal(printed,2);
  console.log("sandbox verified, cancelled package cleaned, printed",printed,"destroyed",windows.length);
}
app.whenReady().then(main).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
