// Run via xvfb-run on headless Linux. The target executable may be outside the checkout.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
const exe = process.argv[2] || process.env.DESKTOP_EXECUTABLE;
if (!exe) throw Error("Pass the installed application executable");
const profile = await mkdtemp(
  path.join(
    process.env.MUSIC_SMOKE_FIXTURE_PARENT || tmpdir(),
    "Master Music 安装测试 ",
  ),
);
// Keep tools, model credentials and developer configuration out of the application environment.
const env = Object.fromEntries(
  [
    "DISPLAY",
    "XAUTHORITY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "SystemRoot",
    "WINDIR",
    "LANG",
    "LC_ALL",
  ].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
);
const home = path.join(profile, "home");
await mkdir(home);
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  PATH: path.join(profile, "empty-path"),
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_CACHE_HOME: path.join(home, "cache"),
});
async function workers() {
  if (process.platform !== "linux") return [];
  const found = [];
  for (const pid of await readdir("/proc")) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      const cwd = await (
        await import("node:fs/promises")
      ).readlink("/proc/" + pid + "/cwd");
      if (cwd.startsWith(profile + path.sep)) found.push(pid);
    } catch {}
  }
  return found;
}
async function run(expression) {
  await rm(path.join(profile, "DevToolsActivePort"), { force: true });
  const proc = spawn(
    path.resolve(exe),
    [
      "--user-data-dir=" + profile,
      "--remote-debugging-port=0",
      "--disable-gpu",
    ],
    { cwd: profile, stdio: "ignore", env },
  );
  const ended = once(proc, "exit");
  let ws;
  try {
    let page;
    for (let i = 0; i < 200 && !page; i++) {
      if (proc.exitCode !== null)
        throw Error("Application exited before renderer connected");
      try {
        const [port] = (
          await readFile(path.join(profile, "DevToolsActivePort"), "utf8")
        ).split("\n");
        const pages = await (
          await fetch("http://127.0.0.1:" + port + "/json/list")
        ).json();
        page = pages.find(
          (p) => p.type === "page" && p.url.startsWith("file:"),
        );
      } catch {}
      if (!page) await delay(100);
    }
    assert.ok(page, "No local renderer");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, "open");
    let seq = 0;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++seq;
        const listener = (e) => {
          const msg = JSON.parse(e.data);
          if (msg.id === id) {
            ws.removeEventListener("message", listener);
            clearTimeout(timer);
            msg.error ? reject(Error(msg.error.message)) : resolve(msg.result);
          }
        };
        const timer = setTimeout(() => {
          ws.removeEventListener("message", listener);
          reject(Error("Timed out: " + method));
        }, 30000);
        ws.addEventListener("message", listener);
        ws.send(JSON.stringify({ id, method, params }));
      });
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      const probe = await send("Runtime.evaluate", {
        expression:
          "typeof window.desktop?.summary==='function' && !!document.querySelector('main')",
        returnByValue: true,
      });
      ready = probe.result?.value === true;
      if (!ready) await delay(50);
    }
    assert.ok(ready, "Application bridge and React window did not initialize");
    const result = await send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    assert.ok(
      !result.exceptionDetails,
      JSON.stringify(result.exceptionDetails),
    );
    if (process.platform === "linux")
      assert.ok((await workers()).length > 0, "No project worker observed");
    return result.result.value;
  } finally {
    ws?.close();
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), 5000);
    try {
      await ended;
    } finally {
      clearTimeout(timer);
    }
    for (let i = 0; i < 50 && (await workers()).length; i++) await delay(100);
    assert.deepEqual(
      await workers(),
      [],
      "Project worker remained after application exit",
    );
  }
}
try {
  const id = "a0fe71b9-1e5d-49ed-823b-cb9a3020509b";
  const written =
    await run(`(async()=>{const d=window.desktop,id='${id}';const a=await d.add(id,'钢琴','gm.piano');
    const t=a.tracks[0].track_id;const b=await d.note(id,t,60,0,1,72,a.revision);const c=await d.note(id,t,67,12,4,96,b.revision);
    const edit=await d.edit(id,t,'apply',[{op:'clip_create',start:32,length:16}],c.revision);
    const clip=edit.steps[0].clip_id,undo=await d.edit(id,t,'undo',[],edit.revision);
    await d.edit(id,t,'redo',[],undo.revision);
    return [t,c.tracks[0].note_count,clip]})()`);
  assert.equal(written[1], 2);
  const rendered =
    await run(`(async()=>{const d=window.desktop,id='${id}',s=await d.summary(id);
    if(!(await d.clips(id,s.tracks[0].track_id)).clips.some(c=>c.clip_id==='${written[2]}'))throw Error('clip did not survive reopen');
    const media=await d.renderUrl(id,0,4);if(media.revision!==s.revision)throw Error('preview revision mismatch');
    const player=document.createElement('audio');player.src=media.url;await new Promise((ok,bad)=>{player.onloadedmetadata=ok;player.onerror=()=>bad(Error('media URL failed'));});
    if(Math.abs(player.duration-8)>0.001)throw Error('media duration mismatch');
    const midi=Array.from(await d.midi(id));const wav=await d.render(id);const audio=new AudioContext();try{const decoded=await audio.decodeAudioData(wav.buffer.slice(wav.byteOffset,wav.byteOffset+wav.byteLength));
    return [s.tracks[0].track_id,s.tracks[0].sound_binding.preset_id,s.tracks[0].note_count,decoded.duration,
      decoded.getChannelData(0).some(n=>Math.abs(n)>0.001),midi];}finally{await audio.close();}})()`);
  const bytes = Buffer.from(rendered.pop());
  assert.equal(bytes.toString("ascii", 0, 4), "MThd");
  assert.ok(
    bytes.includes(Buffer.from([0x90, 60, 72])) &&
      bytes.includes(Buffer.from([0x90, 67, 96])),
  );
  assert.deepEqual(rendered, [written[0], "gm.piano", 2, 8, true]);
  console.log(
    "PASS: installed renderer → shared session → V2 MCP → Lite; project reopened; stereo playback source decodes to eight seconds with nonzero samples.",
  );
} finally {
  if (!process.env.MUSIC_SMOKE_FIXTURE_PARENT)
    await rm(profile, { force: true, recursive: true, maxRetries: 4 });
}
