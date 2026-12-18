const { app } = require("electron");
const assert = require("node:assert/strict");
const { themeBackground } = require("../../dist/preferences");
const { readFileSync, writeFileSync } = require("node:fs");
const path = require("node:path");

app.disableHardwareAcceleration();
const { DESKTOP_TEST_PROFILE: profile, EXPECT_THEME: expected, NEXT_THEME: next } = process.env;
app.setPath("userData", profile);
writeFileSync(path.join(profile,"model-providers.json"), JSON.stringify({activeProviderId:null,providers:[]}));
app.once("browser-window-created", (_, win) => {
  const wc = win.webContents;
  const frames = [];
  wc.once("did-navigate", () => wc.beginFrameSubscription(image => {
    if (frames.length >= 12 || image.isEmpty()) return;
    const [b,g,r,a] = image.crop({x:2,y:2,width:1,height:1}).toBitmap();
    if (a === 255) frames.push("#" + Buffer.from([r,g,b]).toString("hex"));
  }));
  wc.once("did-finish-load", async () => {
    try {
      const js = code => wc.executeJavaScript(code);
      const state = await js(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
        resolve([desktop.initialTheme, document.documentElement.dataset.theme,
          getComputedStyle(document.documentElement).getPropertyValue('--bg-canvas').trim(),
          getComputedStyle(document.documentElement).getPropertyValue('--frame').trim()]);
      })))`);
      for (let i=0; i<30 && !frames.includes(state[3]); i++) await new Promise(r => setTimeout(r,20));
      wc.endFrameSubscription();
      const native = win.getBackgroundColor().toLowerCase();
      assert.equal(native, themeBackground[expected]);
      assert.deepEqual(state.slice(0,3), [expected, expected, native]);
      assert.ok(frames.includes(state[3]), "missing painted chrome: " + frames);
      assert.ok(frames.every(color => color === native || color === state[3]), "unexpected startup flash: " + frames);
      assert.equal(await js("desktop.setTheme('constructor').then(()=>true,()=>false)"), false);
      await js(`desktop.setTheme('${next}')`);
      assert.equal(await js("document.documentElement.dataset.theme"), next);
      assert.equal(await js("desktop.initialTheme"), expected);
      assert.equal(win.getBackgroundColor().toLowerCase(), themeBackground[next]);
      assert.equal(JSON.parse(readFileSync(path.join(profile, "theme.json"))), next);
      win.close();
      app.quit();
    } catch (e) {
      console.error(e);
      app.exit(1);
    }
  });
});
require("../../dist/main.js");
