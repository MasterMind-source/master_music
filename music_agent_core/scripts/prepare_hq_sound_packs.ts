import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { countWritableReferenceFiles, snapshotHostPi } from "./live-llm-audition-support.ts";
import { residualMusicProcessIds } from "./music-engine-env.ts";

const run = promisify(execFile);
const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "build/hq_sound_packs");
const ENGINE_ROOT = resolve(ROOT, "../music_engine");
const ENGINE = join(ENGINE_ROOT, "target/release/music-engine");
const ENGINE_COMMIT = "c845903";
const ARCHIVE = "../archive/v1/ardour_mcp/assets/trusted";
const PROXY = "http://127.0.0.1:7897";
const RATE = 48_000;
const MIB = 1024 ** 2;
const ROLES = ["drums", "lead", "harmony", "bass", "strings"] as const;
type Role = typeof ROLES[number];
type Format = "wavkit" | "sfz" | "sf2";
type Command = { op: string } & Record<string, unknown>;
type Reply = { request_id: string; op: string; status: string; error_code?: string; result?: unknown };
type Note = { pitch: number; start: number; length: number; velocity: number };
type Source = { location: string; revision?: string; license?: string; credit?: string; upstream_notice?: string };
type Remote = { repo: string; revision: string; credit: string; upstream_notice?: string };
type Instrument = {
  id: string;
  name: string;
  format: Format;
  path: string;
  source: Source;
  files: string[];
  zones?: number;
  decodedLimitMiB?: number;
  curation?: string;
};
type Voice = { instrument: Instrument; preset: string; notes: Note[] };
type Pack = { id: string; name: string; roles: Record<Role, Voice> };
type Metrics = { rms_dbfs: number; peak_dbfs: number; clipped_samples: number; clipping: boolean; silent: boolean };

const DRUMS = { repo: "sfzinstruments/virtuosity_drums", revision: "9f04cf9a734527edfbb0a4eee1f674e45bbf71bc",
  credit: "Versilian Studios, Karoryfer Samples and drummer Austin McMahon" };
const GUITAR = { repo: "freepats/spanish-classical-guitar", revision: "6f4eb1b092acc88f5448cea1a0001bd07b971af8",
  credit: "Roberto, FreePats project" };
const BASS = { repo: "sfzinstruments/dsmolken.double-bass", revision: "c2985eb647109d2a8f30a70071e3e163339d7396",
  credit: "D. Smolken, 1958 Otto Rubner double bass", upstream_notice: "Royalty-free for commercial and non-commercial use" };
const FONTS = [
  ["generaluser", "GeneralUser GS", "jazz_hiphop_demo", "generaluser_gs.sf2", "f45b6b4a68b6bf3d792fcbb6d7de24dc701a0f89c5900a21ef3aaece993b839a"],
  ["rhodes", "jRhodes3 1977 Mark I", "jazz_hiphop_demo", "jrhodes3_1977_mark1.sf2", "c52d2b61900c64b045e657c08e8acfee6007a09fc4ba63e38407063a05536d60"],
  ["symphony", "Symphony Hall PC88 Slow Strings", "live_imitation_demo", "symphony_hall_bank.sf2", "8d546a69f862f53b67bec3aa650cb87cd784f3a5dfe173f0158cf5683fe90357"],
] as const;

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function localPath(root: string, path: string) {
  assert(!path.includes("\\") && path.split("/").every((part) => part && part !== "." && part !== ".."),
    `Invalid instrument-relative path: ${path}`);
  return join(root, path);
}

async function writeJson(path: string, data: unknown) {
  await writeFile(path, JSON.stringify(data, null, 2) + "\n");
}

async function copy(source: string, target: string) {
  await mkdir(dirname(target), { recursive: true });
  await copyFile(source, target, constants.COPYFILE_FICLONE);
}

async function sha256(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function mapBatches<T, R>(items: readonly T[], task: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let index = 0; index < items.length; index += 8) {
    const batch = await Promise.allSettled(items.slice(index, index + 8).map(task));
    for (const result of batch) {
      if (result.status === "rejected") throw result.reason;
      results.push(result.value);
    }
  }
  return results;
}

function remoteSource(remote: Remote): Source {
  return { location: "https://github.com/" + remote.repo, revision: remote.revision,
    license: "CC0-1.0", credit: remote.credit, upstream_notice: remote.upstream_notice };
}

async function download(remote: Remote, path: string) {
  const dest = localPath(join(OUTPUT, ".sources", remote.repo, remote.revision), path);
  try {
    const info = await lstat(dest);
    assert(info.isFile() && info.size > 0, `Invalid cached asset: ${dest}`);
    return dest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  await mkdir(dirname(dest), { recursive: true });
  const temp = dest + ".partial";
  const url = `https://raw.githubusercontent.com/${remote.repo}/${remote.revision}/${path.split("/").map(encodeURIComponent).join("/")}`;
  try {
    await run("curl", ["--disable", "--fail", "--silent", "--show-error", "--location", "--proto", "=https",
      "--proxy", PROXY, "--noproxy", "", "--connect-timeout", "8", "--max-time", "30", "--retry", "1",
      "--output", temp, url], { env: { ...process.env, https_proxy: PROXY, http_proxy: PROXY } });
    assert((await lstat(temp)).size > 0, `Empty download: ${url}`);
    await rename(temp, dest);
  } finally {
    await rm(temp, { force: true });
  }
  return dest;
}

async function copyRemote(remote: Remote, root: string, paths: readonly string[]) {
  await mapBatches(paths, async (path) => copy(await download(remote, path), localPath(root, path)));
}

function sfzSamples(text: string) {
  return [...new Set(Array.from(text.matchAll(/\bsample=([^\s]+\.(?:wav|flac))\b/giu),
    ([, path]) => path!.replaceAll("\\", "/")))];
}

async function preparePiano(assets: string): Promise<Instrument> {
  const source = join(ARCHIVE, "salamander-v3-original-44100-16");
  const root = join(assets, "salamander_piano_sfz");
  const path = join(root, "salamander_grand_v3.sfz");
  const original = await readFile(resolve(ROOT, source, "SalamanderGrandPianoV3.sfz"), "utf8");
  const layers = [[1, 26], [4, 46], [7, 64], [10, 88], [13, 112], [16, 127]];
  const lines = ["// Salamander Grand Piano V3 by Alexander Holm (CC-BY-3.0).",
    "// Wave 1 mapping uses six original attack layers with tapered sample tails.",
    "// Attribution and source: https://sfzinstruments.github.io/pianos/salamander/",
    "<global> amp_veltrack=73 ampeg_release=1 loop_mode=no_loop"];
  const samples: Array<{ file: string; pitch: number }> = [];
  const coverage = Array.from({ length: layers.length }, () => Array<number>(88).fill(0));
  for (const [, file, layer, low, high, pitch] of original.matchAll(
    /sample=44\.1khz16bit\\([A-G]#?\dv(\d+)\.wav) lokey=(\d+) hikey=(\d+) lovel=\d+(?: hivel=\d+)?(?: pitch_keycenter=(\d+))?/gu)) {
    const layerIndex = layers.findIndex(([take]) => take === Number(layer));
    if (layerIndex < 0) continue;
    const lovel = layerIndex === 0 ? 1 : layers[layerIndex - 1]![1]! + 1;
    const hivel = layers[layerIndex]![1]!;
    for (let key = Number(low); key <= Number(high); key++) coverage[layerIndex]![key - 21]!++;
    assert(pitch || file!.startsWith("C4v"), "Missing Salamander root pitch");
    const center = Number(pitch ?? 60);
    samples.push({ file: file!, pitch: center });
    lines.push(`<region> sample=samples/${file} lokey=${low} hikey=${high} pitch_keycenter=${center} lovel=${lovel} hivel=${hivel}`);
  }
  assert.equal(samples.length, 180, "Expected six layers at 30 Salamander recording pitches");
  assert(coverage.every((layer) => layer.every((count) => count === 1)), "Incomplete Salamander key coverage");
  await mkdir(join(root, "samples"), { recursive: true });
  await mapBatches(samples, async ({ file, pitch }) => {
    const seconds = pitch <= 45 ? 4.3 : pitch <= 72 ? 3.4 : 2.7;
    await run("ffmpeg", ["-nostdin", "-v", "error", "-i", resolve(ROOT, source, "44.1khz16bit", file),
      "-af", `afade=t=out:st=${(seconds - 0.45).toFixed(2)}:d=0.45`, "-t", String(seconds),
      "-map_metadata", "-1", "-c:a", "pcm_s16le", join(root, "samples", file)]);
  });
  await writeFile(path, lines.join("\n") + "\n");
  await copy(resolve(ROOT, ARCHIVE, "../../instruments/licenses/Salamander-CC-BY-3.0-legalcode.txt"), join(root, "LICENSE.txt"));
  return { id: "hq.salamander_piano", name: "Salamander Grand Piano V3", format: "sfz", path,
    source: { location: source, license: "CC-BY-3.0", credit: "Alexander Holm" },
    files: samples.map(({ file }) => join(root, "samples", file)), zones: samples.length, decodedLimitMiB: 250,
    curation: "MIDI 21–108, all 30 source pitches, layers 1/4/7/10/13/16. 44.1 kHz stereo PCM, 2.7–4.3 s caps with a 450 ms tail fade. Attack samples only." };
}

async function prepareFlute(assets: string): Promise<Instrument> {
  const source = join(ARCHIVE, "vsco2-ce-flute-susnv");
  const root = join(assets, "vsco2_flute_sfz");
  const path = join(root, "FluteSusNV.sfz");
  const original = await readFile(resolve(ROOT, source, "FluteSusNV.sfz"), "utf8");
  const text = original.replaceAll("\\", "/").replace(/\bvolume=(-?\d+)\b/gu,
    (_, value: string) => "volume=" + (Number(value) - 12)).replace("<global>", "<global>\nloop_mode=no_loop");
  const samples = sfzSamples(text);
  assert.equal(samples.length, 19);
  const defaultPath = "Woodwinds/Flute/susNV";
  assert(text.includes(`default_path=${defaultPath}/`));
  const files = samples.map((sample) => join(root, defaultPath, sample));
  await mapBatches(samples, async (sample) => {
    const file = localPath(defaultPath, sample);
    await copy(resolve(ROOT, source, file), localPath(root, file));
  });
  await writeFile(path, text);
  await copy(resolve(ROOT, ARCHIVE, "../../instruments/licenses/VSCO2-LICENSE.txt"), join(root, "LICENSE.txt"));
  return { id: "hq.vsco2_flute", name: "VSCO2 CE Flute Sustain Non-Vibrato", format: "sfz", path,
    source: { location: source, license: "CC0-1.0", credit: "Versilian Studios" },
    files, zones: samples.length,
    curation: "Original WAVs and ranges. Volume reduced by 12 dB to fit the engine opcode range, with explicit no_loop playback." };
}

// The snare and tom recordings have individual velocity steps rather than labeled RR sets.
// Pair adjacent real strikes within each curated velocity band.
const DRUM_MAPPINGS = [
  { note: 36, name: "Kick", sample: "kickmic/kick/kickmic_kick_snon", levels: 4, gain_db: -3 },
  { note: 37, name: "Sidestick", sample: "snaremic/snare/snaremic_snare_crossstick",
    takes: [[4, 5], [8, 9], [14, 16]], gain_db: -3 },
  { note: 38, name: "Snare", sample: "snaremic/snare/snaremic_snare_center",
    takes: [[8, 10], [18, 20], [31, 34]], gain_db: -4 },
  { note: 42, name: "Closed hi-hat", sample: "oh/hh/oh_hh_closed", levels: 4, gain_db: -6, choke_group: 1 },
  { note: 44, name: "Pedal hi-hat", sample: "oh/hh/oh_hh_pedal", levels: 3, gain_db: -6, choke_group: 1 },
  { note: 45, name: "Low tom", sample: "oh/ltom/oh_ltom_center",
    takes: [[4, 5], [8, 9], [14, 16]], gain_db: -3, tune_cents: -100 },
  { note: 46, name: "Open hi-hat", sample: "oh/hh/oh_hh_open", levels: 4, gain_db: -6, choke_group: 1 },
  { note: 47, name: "Low-mid tom", sample: "oh/ltom/oh_ltom_offcenter",
    takes: [[3, 4], [6, 7], [10, 12]], gain_db: -3, tune_cents: 100 },
  { note: 48, name: "High-mid tom", sample: "oh/htom/oh_htom_offcenter",
    takes: [[4, 5], [8, 9], [14, 16]], gain_db: -3, tune_cents: -100 },
  { note: 49, name: "Crash", sample: "oh/crash/oh_crash_crash", levels: 3, gain_db: -6 },
  { note: 50, name: "High tom", sample: "oh/htom/oh_htom_center",
    takes: [[4, 5], [8, 9], [14, 16]], gain_db: -3, tune_cents: 100 },
  { note: 51, name: "Ride", sample: "oh/ride/oh_ride_ride", levels: 3, gain_db: -5 },
];

async function prepareDrums(assets: string): Promise<Instrument> {
  const root = join(assets, "acoustic_drums_wavkit");
  const path = join(root, "kit.json");
  const name = "Virtuosity Acoustic Drums";
  const zones = DRUM_MAPPINGS.flatMap(({ name: _name, sample, levels, takes, ...mapping }) => {
    const bands = takes ?? Array.from({ length: levels! }, () => [1, 2, 3]);
    return bands.flatMap((positions, band) => positions.map((take, index) => ({
      ...mapping,
      sample: `Samples/${sample}_vl${takes ? take : band + 1}${takes ? "" : "_rr" + take}.flac`,
      lovel: Math.floor((band * 128) / bands.length) + (band === 0 ? 1 : 0),
      hivel: Math.floor(((band + 1) * 128) / bands.length) - 1,
      rr_group: mapping.note * 10 + band, seq_length: positions.length, seq_position: index + 1,
    })));
  });
  const samples = zones.map(({ sample }) => sample);
  assert.equal(new Set(samples).size, samples.length);
  await copyRemote(DRUMS, root, ["LICENSE", "README.md", ...samples]);
  await writeJson(path, { name, version: 1, zones });
  return { id: "hq.virtuosity_drums", name, format: "wavkit", path, source: remoteSource(DRUMS),
    files: samples.map((sample) => localPath(root, sample)), zones: zones.length,
    curation: "GM kit with three or four velocity bands and two or three distinct takes per band. Close kick/snare and overhead hats, cymbals and toms. Four tom keys use center/off-center recordings and ±100 cent tuning across the two recorded shells." };
}

async function prepareGuitar(assets: string): Promise<Instrument> {
  const root = join(assets, "acoustic_guitar_sfz");
  const manifest = "SpanishClassicalGuitar-20190618.sfz";
  const text = await readFile(await download(GUITAR, manifest), "utf8");
  const samples = sfzSamples(text);
  assert.equal(samples.length, 48, "Unexpected FreePats guitar sample mapping");
  await copyRemote(GUITAR, root, ["LICENSE", "README.md", manifest, ...samples]);
  return { id: "hq.spanish_guitar", name: "FreePats Spanish Classical Guitar", format: "sfz",
    path: join(root, manifest), source: remoteSource(GUITAR),
    files: samples.map((sample) => localPath(root, sample)), zones: samples.length, decodedLimitMiB: 200 };
}

async function prepareBass(assets: string): Promise<Instrument> {
  const root = join(assets, "upright_bass_sfz");
  const path = join(root, "rubner_pizzicato.sfz");
  const original = await readFile(await download(BASS, "d_smolken_rubner_bass_pizz.sfz"), "utf8");
  const lines = ["// 1958 Otto Rubner double bass played and mapped by D. Smolken (CC0-1.0).",
    "// Wave 1 pizzicato with two round robins per source group.", "<global> loop_mode=no_loop"];
  let zones = 0;
  for (const group of original.replace(/\/\/[^\n]*/gu, "").split("<group>").slice(1)) {
    const [defaults, ...regions] = group.split("<region>");
    const selected = regions.filter((region) => /\bsample=pizz\\pizz_\w+[ab]\.wav\b/u.test(region));
    if (selected.length === 0) continue;
    assert.equal(selected.length, 2, "Unexpected bass round-robin pair");
    lines.push("<group> " + (defaults!.match(/\b(?:lovel|hivel|group|off_by|ampeg_release)=[\d.]+/gu) ?? []).join(" "));
    for (const [index, region] of selected.entries()) {
      const opcodes = region.replaceAll("\\", "/")
        .match(/\b(?:sample=[^\s]+|(?:lokey|hikey|pitch_keycenter)=\d+)\b/gu);
      assert.equal(opcodes?.length, 4, "Incomplete bass key mapping");
      lines.push(`<region> ${opcodes!.join(" ")} seq_length=2 seq_position=${index + 1}`);
      zones++;
    }
  }
  assert.equal(zones, 62, "Unexpected musical region count for Rubner Bass");
  const text = lines.join("\n") + "\n";
  const samples = sfzSamples(text);
  await copyRemote(BASS, root, ["LICENSE", "readme.txt", ...samples]);
  await writeFile(path, text);
  return { id: "hq.rubner_bass", name: "D. Smolken Rubner Upright Bass Pizzicato", format: "sfz", path,
    source: remoteSource(BASS), files: samples.map((sample) => localPath(root, sample)), zones, decodedLimitMiB: 200,
    curation: "Original pizzicato key and velocity groups with first two takes in each group. Curated out extended noise articulations and unsupported velocity-curve and bend opcodes." };
}

async function prepareFonts(assets: string) {
  return mapBatches(FONTS, async ([id, name, demo, file, hash]): Promise<Instrument> => {
    const source = join("build", demo, "isolation/mcp-workspace/sounds", file);
    const path = join(assets, "sf2", file);
    // The published copy also serves as a verified source if the demo tree was cleaned.
    const demoPath = join(ROOT, source);
    const available = await lstat(demoPath).then(() => demoPath, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return join(OUTPUT, "assets/sf2", file);
    });
    await copy(available, path);
    assert.equal(await sha256(path), hash, `${file} differs from the local Wave 2 baseline`);
    return { id: "hq." + id, name, format: "sf2", path, source: { location: relative(ROOT, available) }, files: [path] };
  });
}

async function inventory(stage: string, instrument: Instrument) {
  const { files, path, format } = instrument;
  assert(files.length <= (format === "sfz" ? 240 : 256), `${instrument.id} file budget`);
  const zones = instrument.zones ?? 0;
  assert(zones <= 4096, `${instrument.id} zone budget`);
  const diskBytes = (await Promise.all([...new Set([path, ...files])].map(async (file) => (await lstat(file)).size)))
    .reduce((total, size) => total + size, 0);
  const decoded = format === "sf2" ? null : (await mapBatches(files, async (file) => {
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "a:0",
      "-show_entries", "stream=channels,sample_rate,time_base,duration_ts", "-of", "json", file]);
    const [stream] = JSON.parse(stdout).streams as Array<{
      channels: number; sample_rate: string; time_base: string; duration_ts: number;
    }>;
    const rate = Number(stream?.sample_rate);
    assert(stream && (stream.channels === 1 || stream.channels === 2) && rate >= 8_000 && rate <= 192_000
      && stream.time_base === "1/" + rate && Number.isSafeInteger(stream.duration_ts) && stream.duration_ts > 0,
    `Invalid sample header: ${file}`);
    return Math.round(stream.duration_ts * RATE / rate) * 2 * Float32Array.BYTES_PER_ELEMENT;
  })).reduce((total, bytes) => total + bytes, 0);
  assert(decoded === null || decoded < (instrument.decodedLimitMiB ?? 512) * MIB,
    `${instrument.id} decoded PCM exceeds budget: ${decoded} bytes`);
  return { sound_id: instrument.id, name: instrument.name, format, path: relative(stage, path),
    source: instrument.source, file_count: files.length, disk_bytes: diskBytes, decoded_pcm_bytes_48000: decoded,
    zones: instrument.zones, curation: instrument.curation };
}

function engineBatch(stage: string, cwd: string, commands: Command[]) {
  const jobs = [...commands, { op: "shutdown" }].map((command, index) => ({ ...command, request_id: String(index) }));
  const rss = join(cwd, "engine-rss-kib");
  const engine = spawnSync("timeout", ["--kill-after=5s", "110s", "/usr/bin/time", "-f", "%M", "-o", rss, ENGINE], {
    cwd, env: { ...process.env, HME_AUDIO_BACKEND: "dummy", HME_SOUND_REGISTRY: "",
      HME_ALLOWED_SOUND_DIRS: join(stage, "assets") },
    input: jobs.map((job) => JSON.stringify(job)).join("\n") + "\n",
    encoding: "utf8", timeout: 125_000, maxBuffer: 32 * MIB,
  });
  if (engine.error) throw engine.error;
  assert.equal(engine.status, 0, engine.stderr);
  const replies = engine.stdout.trim().split("\n").map((line) => JSON.parse(line) as Reply);
  assert.equal(replies.length, jobs.length, engine.stderr);
  for (const [index, reply] of replies.entries()) {
    assert.equal(reply.request_id, jobs[index]!.request_id);
    assert.equal(reply.op, jobs[index]!.op);
  }
  result(replies.pop()!);
  return { replies, rss };
}

function result<T>(reply: Reply): T {
  assert.equal(reply.status, "succeeded", `${reply.op}: ${reply.error_code ?? JSON.stringify(reply)}`);
  assert(reply.result && typeof reply.result === "object", `${reply.op}: Missing result`);
  return reply.result as T;
}

async function peakRss(path: string) {
  const kib = Number((await readFile(path, "utf8")).trim());
  assert(Number.isInteger(kib) && kib > 0 && kib <= MIB, `Engine peak RSS out of budget: ${kib} KiB`);
  return kib * 1024;
}

function phrase(pitches: number[], velocities = [78, 89, 96, 85], spacing = 0.8, length = 0.7): Note[] {
  return pitches.map((pitch, index) => ({ pitch, start: index * spacing, length,
    velocity: velocities[index % velocities.length]! }));
}

function binding(voice: Voice) {
  return { sound_id: voice.instrument.id, preset_id: voice.preset, midi_channel: voice.instrument.format === "wavkit" ? 9 : 0 };
}

function preview(voice: Voice, path: string): Command {
  return { op: "sound_preview", ...binding(voice), path, bpm: 120, notes: voice.notes, tail_seconds: 0.6,
    allow_fallback: false };
}

function checkPreview(reply: Reply, voice: Voice) {
  const played = result<{ non_silent: boolean; binding: ReturnType<typeof binding>; fallback_used: boolean; metrics: Metrics }>(reply);
  assert.equal(played.fallback_used, false);
  for (const [key, value] of Object.entries(binding(voice))) {
    assert.equal(played.binding[key as keyof typeof played.binding], value, voice.instrument.name);
  }
  const metrics = played.metrics;
  assert(played.non_silent && !metrics.silent && Number.isFinite(metrics.rms_dbfs) && metrics.rms_dbfs > -60,
    `${voice.instrument.name} preview RMS: ${metrics.rms_dbfs}`);
  assert(Number.isFinite(metrics.peak_dbfs) && metrics.peak_dbfs <= 0,
    `${voice.instrument.name} preview peak: ${metrics.peak_dbfs}`);
  assert.equal(metrics.clipped_samples, 0, voice.instrument.name);
  assert.equal(metrics.clipping, false, voice.instrument.name);
  return metrics;
}

async function verifyInstrument(stage: string, previews: string, voice: Voice, label: string, variations: Record<string, Voice> = {}) {
  const instrument = voice.instrument;
  const data = await inventory(stage, instrument);
  const directory = join(previews, label);
  await mkdir(directory, { recursive: true });
  const tests = { instrument: voice, ...variations };
  const { replies, rss } = engineBatch(stage, directory, [
    { op: "sound_register", sound_id: instrument.id, format: instrument.format, path: instrument.path,
      allowed_roots: [join(stage, "assets")] },
    ...Object.entries(tests).map(([name, voice]) => preview(voice, `${name}.wav`)),
  ]);
  const { resource } = result<{ resource: { sound_id: string; format: string; ignored_opcodes?: Record<string, number> } }>(replies[0]!);
  assert.equal(resource.sound_id, instrument.id);
  assert.equal(resource.format, instrument.format);
  const ignored_opcodes = resource.ignored_opcodes ?? {};
  console.log(instrument.id, "registered", instrument.format === "sfz" ? { ignored_opcodes } : "");
  return { ...data, ignored_opcodes, peak_rss_bytes: await peakRss(rss),
    previews: Object.fromEntries(Object.entries(tests).map(([name, voice], index) => [name, {
      artifact: relative(stage, join(directory, `${name}.wav`)), notes: voice.notes, preset_id: voice.preset,
      ...checkPreview(replies[index + 1]!, voice),
    }])) };
}

async function verifyPack(stage: string, previews: string, pack: Pack) {
  const directory = join(stage, pack.id);
  await mkdir(directory);
  const path = join(directory, "sound_pack.json");
  const instruments = [...new Set(ROLES.map((role) => pack.roles[role].instrument))];
  assert.deepEqual([...new Set(instruments.map(({ format }) => format))].sort(), ["sf2", "sfz", "wavkit"]);
  const roles = Object.fromEntries(ROLES.map((role) => [role, binding(pack.roles[role])]));
  await writeJson(path, { pack_id: pack.id, name: pack.name, version: "1.0", roles,
    sounds: instruments.map(({ id, format, path }) => ({ sound_id: id, format, path: relative(directory, path) })) });
  const cwd = join(previews, pack.id);
  await mkdir(cwd, { recursive: true });
  const { replies, rss } = engineBatch(stage, cwd, [
    { op: "sound_pack_import", path, allow_external_paths: true, allowed_roots: [join(stage, "assets")] },
    { op: "create", path: "project", name: pack.name, sample_rate: RATE },
    { op: "project_apply", project: { tracks: ROLES.map((role) => ({ track_id: role, name: role, role, kind: "midi" })) } },
    { op: "sound_pack_apply", pack_id: pack.id },
    { op: "project_dump" }, { op: "close" },
    ...ROLES.map((role) => preview(pack.roles[role], `${role}.wav`)),
  ]);
  const imported = result<{ pack: { pack_id: string }; created_sound_ids: string[] }>(replies[0]!);
  assert.equal(imported.pack.pack_id, pack.id);
  assert.deepEqual(imported.created_sound_ids.sort(), instruments.map(({ id }) => id).sort());
  result(replies[1]!);
  result(replies[2]!);
  const applied = result<{ track_ids: string[] }>(replies[3]!);
  assert.deepEqual(applied.track_ids.sort(), [...ROLES].sort());
  const { project } = result<{ project: { tracks: Array<{ track_id: string; role: Role; sound_binding: Record<string, unknown> }> } }>(replies[4]!);
  assert.equal(project.tracks.length, 5);
  for (const { track_id, role, sound_binding } of project.tracks) {
    assert.equal(track_id, role);
    for (const [key, value] of Object.entries(binding(pack.roles[role]))) assert.equal(sound_binding[key], value);
  }
  result(replies[5]!);
  console.log(pack.id, "imported and applied to five MIDI tracks");
  return { pack_id: pack.id, manifest: relative(stage, path), imported_sound_ids: imported.created_sound_ids,
    applied_track_ids: applied.track_ids, peak_rss_bytes: await peakRss(rss),
    roles: Object.fromEntries(ROLES.map((role, index) => {
      const voice = pack.roles[role];
      const metrics = checkPreview(replies[index + 6]!, voice);
      console.log(pack.id, role, voice.instrument.format, metrics.rms_dbfs, metrics.peak_dbfs);
      return [role, { ...binding(voice), preview: { artifact: relative(stage, join(cwd, `${role}.wav`)), ...metrics } }];
    })) };
}

async function publish(stage: string, names: string[]) {
  // Keep the previous verified outputs available for rollback until all replacements are in place.
  const backups = join(stage, ".previous");
  await mkdir(backups);
  const saved: string[] = [];
  const published: string[] = [];
  try {
    for (const name of names) {
      try {
        await rename(join(OUTPUT, name), join(backups, name));
        saved.push(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      await rename(join(stage, name), join(OUTPUT, name));
      published.push(name);
    }
  } catch (error) {
    for (const name of published.reverse()) await rename(join(OUTPUT, name), join(stage, name));
    for (const name of saved.reverse()) await rename(join(backups, name), join(OUTPUT, name));
    throw error;
  }
}

async function main() {
  const engineCommit = execFileSync("git", ["-C", ENGINE_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  assert(engineCommit.startsWith(ENGINE_COMMIT), `Expected music_engine@${ENGINE_COMMIT}, found ${engineCommit}`);
  const engineHash = await sha256(ENGINE);
  const hostBefore = await snapshotHostPi();
  assert.equal(await countWritableReferenceFiles(ROOT), 0, "reference/pi contains writable files");
  assert.deepEqual(residualMusicProcessIds(), [], "Existing music engine or MCP process");
  await mkdir(OUTPUT, { recursive: true });
  assert((await lstat(OUTPUT)).isDirectory(), "Expected a real HQ pack output directory");
  const lock = join(OUTPUT, ".prepare.lock");
  await mkdir(lock);
  try {
    const stage = await mkdtemp(join(OUTPUT, ".prepare-"));
    try {
      const assets = join(stage, "assets");
      const previews = join(stage, "previews");
      const build = await Promise.allSettled([
        preparePiano(assets), prepareFlute(assets), prepareDrums(assets), prepareFonts(assets),
        prepareGuitar(assets), prepareBass(assets),
      ] as const);
      function built<T>(entry: PromiseSettledResult<T>) {
        if (entry.status === "rejected") throw entry.reason;
        return entry.value;
      }
      const [piano, flute, drums] = [built(build[0]), built(build[1]), built(build[2])];
      const [generalUser, rhodes, symphony] = built(build[3]);
      assert(generalUser && rhodes && symphony, "Missing local SF2 bank");
      const sampler = (instrument: Instrument, notes: Note[]): Voice =>
        ({ instrument, preset: instrument.format + ".default", notes });
      const font = (instrument: Instrument, program: number, notes: Note[]): Voice =>
        ({ instrument, preset: `sf2.b0.p${program}`, notes });
      const guitarNotes = phrase([48, 55, 60, 64, 67, 64, 60, 55]);
      const bassNotes = phrase([36, 43, 45, 46, 43, 40, 38, 36], [88, 79, 93, 82]);
      const nylon = font(generalUser, 24, guitarNotes);
      const finger = font(generalUser, 33, bassNotes);
      const acoustic = font(generalUser, 32, bassNotes);
      const required = {
        drums: sampler(drums, phrase([36, 42, 37, 46, 44, 38, 45, 47, 48, 50, 49, 51], [98, 76, 92, 84], 0.4, 0.3)),
        piano: sampler(piano, phrase([48, 55, 60, 64, 67, 72, 76, 72])),
        flute: sampler(flute, phrase([60, 64, 67, 72, 76, 79], [72, 84, 80], 1.15, 1)),
        rhodes: font(rhodes, 0, phrase([48, 55, 60, 64, 67, 64, 60, 55])),
        strings: font(symphony, 49, phrase([55, 60, 64, 67], [88, 83, 90, 85], 2, 1.9)),
      };
      const drumChecks = Object.fromEntries(DRUM_MAPPINGS.map(({ note }) => [`gm-${note}`,
        phrase(Array<number>(12).fill(note), [23, 23, 23, 52, 52, 52, 82, 82, 82, 115, 115, 115], 0.55, 0.25)]));
      const extra = Object.fromEntries(Object.entries({
        ...drumChecks,
        "hi-hat-choke": phrase([46, 42, 46, 44], [105, 90, 105, 90], 0.27, 0.22),
      }).map(([name, notes]) => [name, sampler(drums, notes)]));
      const pianoChecks = {
        "keyboard-range": sampler(piano, phrase([21, 24, 36, 48, 60, 72, 84, 96, 108])),
        "velocity-layers": sampler(piano, phrase([60, 60, 60, 60, 60, 60], [23, 39, 55, 76, 100, 122])),
      };
      const instrumentReports = [];
      instrumentReports.push(await verifyInstrument(stage, previews, required.drums, "drums", extra));
      instrumentReports.push(await verifyInstrument(stage, previews, required.piano, "piano", pianoChecks));
      instrumentReports.push(await verifyInstrument(stage, previews, required.flute, "flute"));
      instrumentReports.push(await verifyInstrument(stage, previews, required.rhodes, "rhodes"));
      instrumentReports.push(await verifyInstrument(stage, previews, required.strings, "strings"));
      instrumentReports.push(await verifyInstrument(stage, previews, nylon, "generaluser", {
        "finger-bass": finger, "acoustic-bass": acoustic,
      }));

      const fallbacks: { instrument: string; source: Source; reason: string; actual: string }[] = [];
      async function useOptional(entry: PromiseSettledResult<Instrument>, label: string, directory: string, remote: Remote, notes: Note[]) {
        try {
          if (entry.status === "rejected") throw entry.reason;
          const voice = sampler(entry.value, notes);
          instrumentReports.push(await verifyInstrument(stage, previews, voice, label));
          return voice;
        } catch (error) {
          fallbacks.push({ instrument: label, source: remoteSource(remote), reason: message(error), actual: "GeneralUser GS SF2" });
          console.error(label, "fallback:", message(error));
          await rm(join(assets, directory), { recursive: true, force: true });
          await rm(join(previews, label), { recursive: true, force: true });
          return undefined;
        }
      }

      const guitar = await useOptional(build[4], "guitar", "acoustic_guitar_sfz", GUITAR, guitarNotes);
      const bass = await useOptional(build[5], "bass", "upright_bass_sfz", BASS, bassNotes);
      const packs: Pack[] = [
        { id: "hq_pop_ballad_pack", name: "HQ Pop Ballad", roles: {
          drums: required.drums, lead: required.piano, harmony: guitar ?? nylon, bass: bass ?? finger, strings: required.strings,
        } },
        { id: "hq_jazz_lofi_pack", name: "HQ Jazz Lo-Fi", roles: {
          drums: required.drums, lead: required.flute, harmony: required.rhodes, bass: bass ?? acoustic, strings: required.strings,
        } },
      ];
      const reports = [];
      for (const pack of packs) reports.push(await verifyPack(stage, previews, pack));
      const resources = new Map(instrumentReports.map((instrument) => [instrument.sound_id, instrument]));
      const packReports = reports.map((pack) => ({ ...pack, roles: Object.fromEntries(Object.entries(pack.roles).map(([role, entry]) => {
        const { format, name, path, source, file_count, disk_bytes, decoded_pcm_bytes_48000, ignored_opcodes } = resources.get(entry.sound_id)!;
        return [role, { ...entry, format, name, path, source, file_count, disk_bytes, decoded_pcm_bytes_48000, ignored_opcodes }];
      })) }));
      const gates = {
        host_pi_snapshot_diff: Number(hostBefore !== await snapshotHostPi()),
        reference_pi_writable_files: await countWritableReferenceFiles(ROOT),
        residual_music_processes: residualMusicProcessIds().length,
      };
      assert.deepEqual(Object.values(gates), [0, 0, 0]);
      await writeJson(join(stage, "manifest_report.json"), {
        status: "PASS", engine: { commit: engineCommit, binary_sha256: engineHash, sample_rate: RATE },
        import_options: { allow_external_paths: true, allowed_roots: ["assets"] },
        budgets: { sample_files_per_instrument: 256, zones_per_instrument: 4096, decoded_pcm_bytes_per_instrument: 512 * MIB,
          process_residency_bytes: 1024 * MIB },
        gates, fallbacks, packs: packReports, instruments: instrumentReports,
        accounting: "file_count counts sample files (one bank file for SF2). disk_bytes also includes the SFZ or WavKit mapping. Decoded PCM assumes stereo f32 at the engine preview rate. Peak RSS is the observed engine process maximum.",
      });
      await publish(stage, ["assets", ...packs.map(({ id }) => id), "previews", "manifest_report.json"]);
      console.log("HOST_PI_SNAPSHOT_DIFF=0\nREFERENCE_PI_WRITABLE_FILES=0\nRESIDUAL_PROCESSES=0");
      console.log(join(OUTPUT, "manifest_report.json"));
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

main().catch(async (error: unknown) => {
  console.error("V3.3 Wave 1 failed:", message(error));
  console.error(`REFERENCE_PI_WRITABLE_FILES=${await countWritableReferenceFiles(ROOT)}`);
  console.error(`RESIDUAL_PROCESSES=${residualMusicProcessIds().length}`);
  process.exitCode = 1;
});
