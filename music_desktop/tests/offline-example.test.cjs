const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const { createHash } = require("node:crypto");
const tempDirectory = require("./fixtures/temp-directory.cjs");

test("offline example matches its manifest and renders all sections with a shared wet return", async t => {
  const runtime = path.resolve(__dirname, "../build/runtime"), name = "tide-letter.mproj.json";
  const manifest = JSON.parse(await fs.readFile(path.join(runtime, "runtime-manifest.json")));
  const raw = await fs.readFile(path.join(runtime, name));
  assert.deepEqual(raw, await fs.readFile(path.resolve(__dirname, "../assets", name)));
  assert.deepEqual(manifest.assets.filter(a => a.name.endsWith(".mproj.json")), [
    { name, bytes: raw.length, sha256: createHash("sha256").update(raw).digest("hex") },
  ]);
  assert.ok(raw.length < 100000);
  const song = JSON.parse(raw);
  assert.ok(song.tracks.length >= 8 && song.tracks.length <= 12);
  const clips = song.tracks.flatMap(t => t.clips);
  const bars = Math.max(...clips.map(c => c.start + c.length)) / 4;
  assert.ok(bars >= 16 && bars <= 24);
  for (const part of ["intro", "verse", "chorus", "outro"])
    assert.ok(clips.some(c => c.clip_id.startsWith(part + "-") && c.notes.length));
  for (const track of song.tracks) {
    assert.equal(track.kind, "midi");
    assert.deepEqual(track.audio_regions, []);
    assert.equal(track.sound_binding.sound_id, "sf2.fluidr3_gm");
    assert.match(track.sound_binding.preset_id, /^gm\./);
    assert.ok(track.clips.length > 0);
  }
  const bus = song.mix_buses.returns[0];
  assert.ok(!bus.mute && bus.effects.some(f => f.effect_id === "reverb" && f.parameters.blend === 1));
  assert.ok(song.mix_buses.sends.filter(s => s.bus_id === bus.bus_id && s.gain_db > -30).length >= 2);
  const root = await tempDirectory("demo-");
  const ref = "projects/song";
  await fs.mkdir(path.join(root, ref), { recursive:true });
  await fs.writeFile(path.join(root, "desktop-project-ref"), ref);
  await fs.writeFile(path.join(root, ref, "project.mproj.json"), raw);
  const { openTask } = await import("../build/runtime/session.mjs");
  const task = await openTask(root, runtime, process.execPath);
  t.after(async () => { await task.close(); await fs.rm(root, { recursive:true, force:true }); });
  const { bytes, meter } = await task.renderPreview(0, bars);
  const wav = bytes instanceof Uint8Array ? Buffer.from(bytes) : Buffer.alloc(bytes.size);
  if (!(bytes instanceof Uint8Array)) await bytes.readInto(wav, 0);
  assert.equal(wav.readUInt16LE(20), 3);
  const levels = Array(bars).fill(0);
  const rate = wav.readUInt32LE(24);
  const data = wav.indexOf("data") + 8;
  let peak = 0, jump = 0;
  for (let i = data; i < wav.length; i += 4) {
    const sample = wav.readFloatLE(i);
    peak = Math.max(peak, Math.abs(sample));
    if (i >= data + 8) jump = Math.max(jump, Math.abs(sample - wav.readFloatLE(i - 8)));
    const b = Math.floor((i - data) / 8 / rate * song.timeline.bpm / 240);
    if (b < bars) levels[b] += sample * sample;
  }
  assert.ok(levels.every(v => v > 1) && peak > 0.1 && peak < 1 && jump < 0.5);
  assert.ok(meter.integrated_lufs > -24 && meter.true_peak_dbtp < -1);
  console.log({ bars, peak, jump, ...meter });
});
