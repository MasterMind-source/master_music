// Opt-in live check. Sends one synthetic prompt via the real GUI bridge.
const { app } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const profile = fs.mkdtempSync(
  path.join(require("node:os").tmpdir(), "music-live-model-"),
);
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-renderer-backgrounding");
app.commandLine.appendSwitch("disable-background-timer-throttling");
app.once("quit", () => fs.rmSync(profile, { recursive: true, force: true }));
const timer = setTimeout(() => {
  console.error("连接超时");
  app.exit(1);
}, 90000);
app.once("browser-window-created", (_, win) =>
  win.webContents.once("did-finish-load", async () => {
    try {
      const ok = await win.webContents.executeJavaScript(`(async()=>{
      const wait = async f => { for (let i=0;i<750;i++) { const v=f(); if(v) return v; await new Promise(r=>setTimeout(r,100)); } throw Error("timeout"); };
      const one = s => document.querySelector(s);
      (await wait(()=>one('[title="模型设置"]'))).click();
      const panel = await wait(()=>one("dialog[open]"));
      [...panel.querySelectorAll("button")].find(b=>b.textContent.trim()==="导入 ww").click();
      await wait(()=> one(".model-trigger").textContent.includes("ww · gpt-6.2-sol") && !panel.querySelector("fieldset").disabled);
      panel.querySelector('[aria-label="关闭模型设置"]').click();
      const workspace = JSON.parse(localStorage.getItem("music-workspace"));
      const task = workspace.active || workspace.tasks[0].id;
      const name = "GuiTrack-" + crypto.randomUUID().slice(0,8);
      await window.desktop.add(task,name,"gm.piano");
      const input = one("textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,"根据刚提供的工程摘要，只回复第一条音轨的完整名称，不要调用工具。");
      input.dispatchEvent(new Event("input",{bubbles:true}));
      (await wait(()=>one('button[aria-label="发送"]:enabled'))).click();
      return await wait(()=>one("article .assistant")?.textContent.includes(name));
    })()`);
      console.log(ok ? "ww / gpt-6.2-sol 对话通过" : "模型回复未通过检查");
      clearTimeout(timer);
      app.exit(ok ? 0 : 1);
    } catch (error) {
      clearTimeout(timer);
      console.error("ww 对话失败", error?.message === "timeout" ? "界面等待超时" : "未完成");
      app.exit(1);
    }
  }),
);
require("../dist/main.js");
