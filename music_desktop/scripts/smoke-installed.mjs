// Run via xvfb-run on headless Linux. The target executable may be outside the checkout.
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, readFile, readdir, rm, mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { bundledSkillVersion, verifiedSkills } from "./skill-resources.mjs";
import { promisify } from "node:util";
const exe = process.argv[2] || process.env.DESKTOP_EXECUTABLE;
if (!exe) throw Error("Pass the installed application executable");
const [mode, receipt] = process.argv.slice(3);
const seed = mode === "--seed-preview";
const upgrade = mode === "--reopen-upgrade";
if (mode && (!(seed || upgrade) || !receipt || !process.env.MUSIC_SMOKE_FIXTURE_PARENT))
  throw Error("Upgrade smoke requires an isolated profile and receipt");
const previous = upgrade ? JSON.parse(await readFile(receipt, "utf8")) : undefined;
const profile = upgrade ? previous.profile : await mkdtemp(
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
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "OMP_THREAD_LIMIT",
    "RAYON_NUM_THREADS",
  ].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])),
);
const home = path.join(profile, "home");
if (!upgrade) await mkdir(home);
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  APPDATA: path.join(home, "AppData", "Roaming"),
  LOCALAPPDATA: path.join(home, "AppData", "Local"),
  PATH: path.join(profile, "empty-path"),
  TEMP: profile,
  TMP: profile,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_CACHE_HOME: path.join(home, "cache"),
});

async function verifyRuntime() {
  const runtime = process.platform === "darwin"
    ? path.resolve(path.dirname(exe), "../Resources/runtime")
    : path.resolve(path.dirname(exe), "resources/runtime");
  const manifest = JSON.parse(await readFile(path.join(runtime, "runtime-manifest.json"), "utf8"));
  const suffix = process.platform === "win32" ? ".exe" : "";
  const engine = "music-engine" + suffix;
  const required = new Set([engine, "FluidR3_GM.sf2", "FluidR3.txt",
    "mcp.mjs", "session.mjs", "pi-worker.mjs", "ptc-worker.mjs", "open_sound_index.json"]);
  // The frozen upgrade seed predates WORLD and the bundled example.
  if (!seed) {
    required.add("WORLD-LICENSE.txt");
    required.add("tide-letter.mproj.json");
  }
  if (process.platform === "win32")
    assert.equal(manifest.decoder_provider, "bundled", "Windows package must include its audio decoder");
  if (manifest.decoder_provider === "bundled") {
    required.add("decoders/ffmpeg" + suffix);
    required.add("decoders/ffprobe" + suffix);
    required.add("decoders/LICENSE.txt");
  }
  const version = seed ? "0.2.2" : bundledSkillVersion;
  const skills = await verifiedSkills(path.join(runtime, "skills"), version);
  console.log(`PASS: ${version} verified ${skills.size} official skill SHA-256 pins.`);
  for (const id of skills.keys()) required.add(`skills/${id}/SKILL.md`);
  for (const entry of manifest.assets) {
    if (entry.name.startsWith("skills/")) assert.ok(required.has(entry.name), entry.name);
    else assert.match(entry.name, /^(?:decoders\/)?[\w.-]+$/u);
    assert.ok(entry.name !== "." && entry.name !== "..");
    const asset = path.join(runtime, entry.name);
    assert.equal((await stat(asset)).size, entry.bytes, entry.name);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(asset)) digest.update(chunk);
    assert.equal(digest.digest("hex"), entry.sha256, entry.name);
    required.delete(entry.name);
  }
  assert.deepEqual([...required], [], "missing assets in installed runtime");
  if (!seed) {
    const name = "tide-letter.mproj.json";
    assert.deepEqual(await readFile(path.join(runtime, name)),
      await readFile(new URL("../assets/" + name, import.meta.url)), "unexpected offline example");
  }
  for (const dependency of manifest.bundled_js_packages) {
    for (const notice of dependency.notices) {
      assert.match(notice, /^notices\/[\w.-]+$/u);
      assert.ok((await stat(path.join(runtime, notice))).size > 0, notice);
    }
  }
  console.log("PASS: installed runtime assets match the package manifest.");
  const opts = { env, windowsHide: true, timeout: 20000 };
  if (!seed) {
    const request = { op: "discover", request_id: "installed-discover" };
    const { error, status, signal, stdout, stderr } = spawnSync(path.join(runtime, engine), [], {
      ...opts,
      cwd: profile,
      env: { ...env, HME_FLUIDR3_GM_SF2: path.join(runtime, "FluidR3_GM.sf2") },
      encoding: "utf8",
      input: JSON.stringify(request) + "\n",
    });
    if (error) throw new Error(`Installed ${engine} could not run discover: ${error.message}`, { cause: error });
    assert.equal(status, 0, `Installed ${engine} discover exited with ${status ?? signal}: ${stderr.trim()}`);
    assert.equal(stderr.trim(), "", `Installed ${engine} discover wrote to stderr`);
    const response = JSON.parse(stdout);
    assert.equal(response.status, "succeeded", stdout);
    assert.equal(response.request_id, request.request_id);
    const audio = response.result.capabilities.find(cap =>
      cap.capability_id === "engine.audio.import" && cap.availability === "available");
    for (const capability of ["world_vocal_v1", "vocal_preview_v1"])
      assert.equal(audio?.[capability], true, `Installed ${engine} discover is missing ${capability}`);
    console.log("PASS: installed music-engine launches and discover reports WORLD and vocal preview capabilities.");
  }
  if (manifest.decoder_provider !== "bundled") return;

  const exec = promisify(execFile);
  const ffmpeg = path.join(runtime, "decoders", "ffmpeg" + suffix);
  const ffprobe = path.join(runtime, "decoders", "ffprobe" + suffix);
  const sample = path.join(profile, upgrade ? "decoder-upgrade.mp3" : "decoder.mp3");
  await exec(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.25",
    "-c:a", "libmp3lame", sample], opts);
  const { stdout } = await exec(ffprobe, ["-v", "error", "-show_entries", "stream=codec_name",
    "-of", "json", sample], opts);
  assert.ok(JSON.parse(stdout).streams.some((stream) => stream.codec_name === "mp3"));
  const decoded = await exec(ffmpeg, ["-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error", "-i", sample, "-f", "s16le", "-"], {
    ...opts, encoding: "buffer",
  });
  assert.ok(decoded.stdout.length > 16000 && decoded.stdout.some((sampleByte) => sampleByte !== 0));
  console.log("PASS: bundled FFmpeg and FFprobe encode, inspect, and decode MP3.");
}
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
  await once(proc, "spawn");
  let ws;
  try {
    let page;
    const startup = AbortSignal.timeout(30000);
    for (let i = 0; i < 200 && !page && !startup.aborted; i++) {
      if (proc.exitCode !== null || proc.signalCode !== null)
        throw Error("Application exited before renderer connected");
      try {
        const [port] = (
          await readFile(path.join(profile, "DevToolsActivePort"), "utf8")
        ).split("\n");
        const pages = await (
          await fetch("http://127.0.0.1:" + port + "/json/list", { signal: startup })
        ).json();
        page = pages.find(
          (p) => p.type === "page" && p.url.startsWith("file:"),
        );
      } catch {}
      if (!page) await delay(100);
    }
    assert.ok(page, "No local renderer");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await once(ws, "open", { signal: AbortSignal.timeout(15000) });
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
    if (proc.exitCode === null && proc.signalCode === null) {
      const ended = once(proc, "exit", { signal: AbortSignal.timeout(10000) });
      const timer = setTimeout(() => proc.kill("SIGKILL"), 5000).unref();
      try {
        proc.kill("SIGTERM");
        await ended;
      } finally {
        clearTimeout(timer);
        proc.unref();
      }
    }
    for (let i = 0; i < 50 && (await workers()).length; i++) await delay(100);
    assert.deepEqual(
      await workers(),
      [],
      "Project worker remained after application exit",
    );
  }
}

const id = "a0fe71b9-1e5d-49ed-823b-cb9a3020509b";
const legacyId = "b341e88e-f23b-486d-b31e-056c9957e043";
const legacyRef = "projects/legacy";
const legacyFile = new URL("./fixtures/schema-1.0.mproj.json", import.meta.url);

async function seedLegacy() {
  const root = path.join(profile, "tasks", legacyId);
  await mkdir(path.join(root, legacyRef), { recursive: true });
  await writeFile(path.join(root, legacyRef, "project.mproj.json"), await readFile(legacyFile), { flag: "wx" });
  await writeFile(path.join(root, "desktop-project-ref"), legacyRef, { flag: "wx" });
}

function fingerprint(data) {
  return { bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
}

function checkMix(song, locks, track) {
  const voice = song.tracks[0];
  assert.equal(voice.track_id, track);
  assert.equal(voice.mix.input_trim_db, -2);
  assert.equal(voice.effects[0].effect_id, "compressor");
  assert.equal(voice.effects[0].parameters.blend, 0.25);
  const send = song.mix_buses.sends.find(s => s.track_id === track && s.bus_id === "reverb");
  assert.equal(send?.gain_db, -9);
  const bus = song.mix_buses.returns.find(b => b.bus_id === "reverb");
  assert.equal(bus?.gain_db, -4);
  assert.equal(bus.effects[0].effect_id, "reverb");
  assert.deepEqual(locks, [{ scope_id: track + ":0-512", target: track, start_bar: 0, end_bar: 512, reason: "混音锁" }]);
}

async function snapshot(track) {
  const projects = {};
  let invariants;
  for (const [schema, task] of [["1.0", legacyId], ["2.0", id]]) {
    const root = path.join(profile, "tasks", task);
    const ref = await readFile(path.join(root, "desktop-project-ref"), "utf8");
    const file = path.resolve(root, ref, "project.mproj.json");
    assert.ok(file.startsWith(root + path.sep), "Project escaped smoke task");
    const data = await readFile(file);
    const song = JSON.parse(data);
    assert.equal(song.schema_version, schema);
    if (schema === "1.0") assert.deepEqual(data, await readFile(legacyFile));
    projects[schema] = { ref, ...fingerprint(data) };
    if (schema === "2.0") {
      const memory = await readFile(path.join(root, "music_invariants.json"));
      const { hash, ...core } = JSON.parse(memory);
      assert.equal(core.schema_version, 2);
      assert.equal(hash, fingerprint(Buffer.from(JSON.stringify(core))).sha256.slice(0, 16));
      const { session_id, ...persistent } = core;
      assert.match(session_id, /^sess-[a-f0-9-]+$/);
      assert.equal(song.minimum_app_version, "0.2.2");
      checkMix(song, core.locked_scopes, track);
      invariants = { ...fingerprint(memory), persistent: fingerprint(Buffer.from(JSON.stringify(persistent))) };
    }
  }
  return { projects, invariants };
}

async function reopenExample() {
  const copy = await run(`(async()=>{
    const d=window.desktop,copy=await d.openExample('${id}'),s=await d.summary(copy.id);
    return {id:copy.id,name:s.name,tracks:s.tracks.map(t=>[t.track_id,t.note_count])};
  })()`);
  assert.equal(copy.name, "潮汐来信");
  assert.equal(copy.tracks.length, 8);
  const result = await run(`(async()=>{
    const d=window.desktop,id=${JSON.stringify(copy.id)},s=await d.summary(id);
    const wav=await d.render(id),audio=new AudioContext();
    try {
      const decoded=await audio.decodeAudioData(wav.buffer.slice(wav.byteOffset,wav.byteOffset+wav.byteLength));
      return {id,name:s.name,tracks:s.tracks.map(t=>[t.track_id,t.note_count]),
        audible:decoded.getChannelData(0).some(n=>Math.abs(n)>0.001)};
    } finally { await audio.close(); }
  })()`);
  assert.deepEqual(result, { ...copy, audible: true });
  console.log("PASS: tide-letter.mproj.json matched source, reopened and rendered eight tracks.");
}

async function reopenLegacy() {
  const rendered = await run(`(async()=>{
    const d=window.desktop,id='${legacyId}',s=await d.summary(id);
    const wav=await d.render(id),audio=new AudioContext();
    try {
      const decoded=await audio.decodeAudioData(wav.buffer.slice(wav.byteOffset,wav.byteOffset+wav.byteLength));
      return [s.schema_version,s.tracks.length,s.tracks[0].name,s.tracks[0].note_count,
        decoded.getChannelData(0).some(n=>Math.abs(n)>0.001)];
    } finally { await audio.close(); }
  })()`);
  assert.deepEqual(rendered, ["1.0", 1, "旧版钢琴", 1, true]);
  console.log("PASS: Schema 1.0 reopened and rendered non-silent PCM.");
}

try {
  await verifyRuntime();
  // Check the installer's effects before the upgraded app can touch either task.
  if (upgrade) assert.deepEqual(await snapshot(previous.written[0]),
    { projects: previous.projects, invariants: previous.invariants }, "Upgrade changed a project or music_invariants.json");
  const written = upgrade ? previous.written :
    await run(`(async()=>{const d=window.desktop,id='${id}';const a=await d.add(id,'钢琴','gm.piano');
    const t=a.tracks[0].track_id;const b=await d.note(id,t,60,0,1,72,a.revision);const c=await d.note(id,t,67,12,4,96,b.revision);
    const edit=await d.edit(id,t,'apply',[{op:'clip_create',start:32,length:16}],c.revision);
    const clip=edit.steps[0].clip_id,undo=await d.edit(id,t,'undo',[],edit.revision);
    await d.edit(id,t,'redo',[],undo.revision);
    const mix=async patch=>d.mixerEdit(id,patch,(await d.summary(id)).revision);
    await mix({target:'track',id:t,action:'trim',input_trim_db:-2});
    await mix({target:'track',id:t,action:'add',effect:{effect_id:'compressor',parameters:{blend:0.25}}});
    await d.sendLevel(id,t,'reverb',-9,(await d.summary(id)).revision);
    await mix({target:'return',id:'reverb',gain_db:-4});
    await d.lockScope(id,{target:t,start_bar:0,end_bar:512,reason:'混音锁'});
    return [t,c.tracks[0].note_count,clip]})()`);
  assert.equal(written[1], 2);
  if (seed) await seedLegacy();
  const before = seed ? await snapshot(written[0]) : previous;
  const rendered =
    await run(`(async()=>{const d=window.desktop,id='${id}',s=await d.summary(id);
    if(s.schema_version!=="2.0")throw Error("expected Schema 2.0");
    const locks=(await d.syncState(id)).invariants.lockedScopes;
    const denied=await d.mixerEdit(id,{target:'return',id:'reverb',gain_db:-5},s.revision)
      .then(()=>false,e=>e.message.includes('locked_scope'));
    if(!denied)throw Error('track lock did not protect its shared return');
    if(!(await d.clips(id,s.tracks[0].track_id)).clips.some(c=>c.clip_id==='${written[2]}'))throw Error('clip did not survive reopen');
    const media=await d.renderUrl(id,0,4,s.tracks[0].track_id);if(media.revision!==s.revision)throw Error('preview revision mismatch');
    const player=document.createElement('audio');player.src=media.url;await new Promise((ok,bad)=>{player.onloadedmetadata=ok;player.onerror=()=>bad(Error('media URL failed'));});
    if(Math.abs(player.duration-8)>0.001)throw Error('media duration mismatch');
    const midi=Array.from(await d.midi(id));const wav=await d.render(id);const audio=new AudioContext();try{const decoded=await audio.decodeAudioData(wav.buffer.slice(wav.byteOffset,wav.byteOffset+wav.byteLength));
    const pcm=decoded.getChannelData(0);
    return {song:s,locks,midi,duration:decoded.duration,audible:pcm.some(n=>Math.abs(n)>0.001),
      wetTail:pcm.subarray(8*decoded.sampleRate).some(n=>Math.abs(n)>0.00001)};
    }finally{await audio.close();}})()`);
  const bytes = Buffer.from(rendered.midi);
  checkMix(rendered.song, rendered.locks, written[0]);
  assert.equal(bytes.toString("ascii", 0, 4), "MThd");
  assert.ok(
    bytes.includes(Buffer.from([0x90, 60, 72])) &&
      bytes.includes(Buffer.from([0x90, 67, 96])),
  );
  const piano = rendered.song.tracks[0];
  assert.equal(piano.sound_binding.preset_id, "gm.piano");
  assert.equal(piano.note_count, 2);
  assert.ok(rendered.audible);
  // The isolated piano is eight seconds. The master includes the shared reverb tail.
  const { duration } = rendered;
  assert.ok(duration > 8 && rendered.wetTail, "missing audible return tail");
  if (upgrade) assert.ok(Math.abs(duration - previous.duration) <= 0.001, "upgrade changed wet mix duration");
  console.log("PASS: Schema 2.0 reopened with FX, send, locked return and audible tail.", duration);
  if (seed || upgrade) {
    await reopenLegacy();
    const after = await snapshot(written[0]);
    assert.deepEqual(after.projects, before.projects, "Reopening or rendering changed a project");
    // First reopen populates track roles and resets revision. Each MCP restart
    // then rebinds session_id and the derived hash, even without a musical edit.
    if (seed) await writeFile(receipt, JSON.stringify({ profile, written, ...after, duration }), { flag: "wx" });
    else assert.deepEqual(after.invariants.persistent, before.invariants.persistent, "Changed persistent invariants");
    console.log("PASS: both project digests, music_invariants.json checksum and lock verified.");
  }
  if (!seed) await reopenExample();
  console.log(
    "PASS: installed renderer → shared session → V2 MCP → Lite; eight-second piano stem and non-silent mix.",
  );
} finally {
  if (!process.env.MUSIC_SMOKE_FIXTURE_PARENT)
    await rm(profile, { force: true, recursive: true, maxRetries: 4 });
}
