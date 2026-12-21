const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { pathToFileURL } = require("node:url");
const { isDeepStrictEqual } = require("node:util");

const binary = process.env.HME_BINARY || path.resolve(__dirname,
  "../../music_engine/target/release", process.platform === "win32" ? "music-engine.exe" : "music-engine");
const integration = path.resolve(__dirname, "../../music_integration");
const testUrl = pathToFileURL(__filename).href;
const rate = 48_000;
const timeout = 60_000;

// Inclusive minimum, inclusive maximum, default. Keep this independent of production exports.
const specs = {
  noise_reduction: {
    reduction_db: [0, 24, 12], sensitivity: [0.5, 2, 1], smoothing: [0, 1, 0.5], mix: [0, 1, 1],
  },
  deesser: {
    frequency_hz: [4000, 10000, 6800], threshold_db: [-48, 0, -24],
    max_reduction_db: [0, 24, 8], ratio: [1.5, 12, 4], mix: [0, 1, 1],
  },
};
const profilePattern = "^[A-Za-z0-9_-]{1,64}$";
const validProfileIds = ["A", "Az0_-".repeat(12) + "abcd", null];
const invalidProfileIds = ["", "a".repeat(65), "a/b", "a.b", "a b", "a\n", "é", 1];

function integrationModule(name, tsImport) {
  const built = path.join(integration, "dist", name + ".js");
  return existsSync(built) ? import(pathToFileURL(built).href) :
    tsImport(pathToFileURL(path.join(integration, name + ".ts")).href, testUrl);
}

async function project(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "music-vocal-fx-"));
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "ignore"], signal: t.signal });
  const closed = new Promise(resolve => child.once("close", resolve));
  let transportError;
  for (const stream of [child, child.stdin]) stream.on("error", error => { transportError = error.code; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const responses = lines[Symbol.asyncIterator]();
  t.after(async () => {
    lines.close();
    child.stdin.end();
    child.kill();
    await closed;
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });

  let sequence = 0;
  async function request(op, fields = {}) {
    const request_id = `vocal-fx-${++sequence}`;
    child.stdin.write(JSON.stringify({ op, request_id, ...fields }) + "\n");
    const line = await responses.next();
    assert.ok(!line.done, `${op}: engine closed its JSONL stream (${transportError ?? "EOF"})`);
    let response;
    try {
      response = JSON.parse(line.value);
    } catch {
      assert.fail(`${op}: engine returned malformed JSONL`);
    }
    assert.ok(response.op === op && response.request_id === request_id, `${op}: mismatched JSONL response`);
    return response;
  }
  async function call(op, fields) {
    const response = await request(op, fields);
    const code = /^[a-z_0-9]+$/i.test(response.error_code ?? "") ? response.error_code : "unknown";
    assert.ok(response.status === "succeeded", `${op} failed (${code})`);
    return response.result;
  }

  await call("create", { path: path.join(root, "project"), schema_version: "2.0", sample_rate: rate });
  return { root, call, request };
}

function assertAgentEffect(schema, effectId, parameters) {
  const condition = schema.allOf.find(rule => rule.if?.properties?.effect_id?.const === effectId);
  const properties = Object.fromEntries(Object.entries(parameters).map(([name, [minimum, maximum, value]]) =>
    [name, { type: "number", minimum, maximum, default: value }]));
  assert.ok(condition?.if.required.includes("effect_id"), `agent schema condition for ${effectId}`);
  for (const key of ["parameters", "params"]) {
    const map = condition.then.properties[key];
    assert.equal(map.additionalProperties, false);
    assert.deepEqual(map.properties, properties, `agent ${effectId}.${key}`);
  }
}

test("vocal FX parameters and profile IDs agree across all five layers", { timeout }, async t => {
  const fromIntegration = createRequire(path.join(integration, "package.json"));
  const { tsImport } = fromIntegration("tsx/esm/api");
  const wire = await integrationModule("mix-wire", tsImport);
  const mcp = await integrationModule("packages/mcp-server/tools", tsImport);
  const agent = await tsImport("../../music_agent_core/packages/pi-core/src/v2-tool-schemas.ts", testUrl);
  const compiledMixer = path.resolve(__dirname, "../dist/mixer-edit.js");
  const desktop = existsSync(compiledMixer) ? require(compiledMixer) :
    fromIntegration("tsx/cjs/api").require("../src/mixer-edit.ts", __filename);

  assert.deepEqual(wire.vocalFxParameterSpecs, specs);
  assert.deepEqual(desktop.VOCAL_FX_PARAM_SPECS, specs);
  assert.equal(wire.noiseProfileIdPattern.source, profilePattern);
  assert.equal(mcp.V2_TOOL_NAMES.length, 10);
  assert.equal(mcp.ALL_TOOL_NAMES.length, 27);
  assert.deepEqual(agent.V2_MUSIC_TOOL_NAMES, mcp.V2_TOOL_NAMES);
  assert.equal(Object.keys(agent.v2ToolSchemas).length, 10);

  const agentMix = agent.v2ToolSchemas.music_mix;
  const trackChain = agentMix.properties.tracks.items.properties.effects.items;
  for (const schema of [agentMix, trackChain]) {
    assert.deepEqual(schema.properties.profile_id.anyOf, [{ type: "string", pattern: profilePattern }, { type: "null" }]);
  }
  const directProfileRule = agentMix.allOf.find(rule => rule.else?.if?.required?.includes("profile_id")).else;
  const chainProfileRule = trackChain.allOf.find(rule => rule.if?.required?.includes("profile_id"));
  for (const rule of [directProfileRule, chainProfileRule]) {
    assert.ok(rule.then.required.includes("effect_id"));
    assert.equal(rule.then.properties.effect_id.const, "noise_reduction");
  }

  const engine = await project(t);
  const discovery = await engine.call("discover");
  assert.equal(discovery.capabilities.find(cap => cap.capability_id === "engine.mix.control")?.vocal_fx_v1, true);
  assert.equal(discovery.desktop_edit.vocal_fx_v1, true);

  const desktopState = {
    schema_version: "2.0", vocal_fx_v1: true,
    tracks: [{ track_id: "voice", kind: "audio", effects: [] }],
  };
  const desktopInsert = effect => desktop.mixerPatch(desktopState,
    { target: "track", id: "voice", action: "add", effect }).tracks[0].effects[0];
  const mcpInsert = effect => mcp.parseToolInput("music_mix", {
    action: "mix_composite", tracks: [{ track_id: "voice", effects: [effect] }],
  }).tracks[0].effects[0];
  const mcpDescription = mcp.toolSchemas.music_mix.shape.parameters.description;

  for (const [slot, [effect_id, parameters]] of Object.entries(specs).entries()) {
    const defaults = Object.fromEntries(Object.entries(parameters).map(([key, spec]) => [key, spec[2]]));
    const ranges = Object.fromEntries(Object.entries(parameters).map(([key, spec]) => [key, spec.slice(0, 2)]));
    assert.deepEqual(wire.effectRanges[effect_id], ranges);
    assert.deepEqual(desktop.EFFECT_PARAM_RANGES[effect_id], ranges);
    assert.deepEqual(wire.effectDefaults[effect_id], defaults);
    for (const schema of [agentMix, trackChain]) assertAgentEffect(schema, effect_id, parameters);

    const address = { node_id: "master", slot, effect_id };
    const attached = await engine.call("effect_attach", { ...address, ...mcpInsert({ effect_id }) });
    assert.deepEqual(attached.effect.parameters, defaults, `engine ${effect_id} defaults`);
    const inserted = desktopInsert({ effect_id });
    assert.deepEqual(inserted.parameters, defaults, `desktop ${effect_id} defaults`);
    const tracks = [{ ...desktopState.tracks[0], effects: [inserted] }];
    const remove = { target: "track", id: "voice", action: "remove", index: 0 };
    for (const state of [
      { schema_version: "1.0", vocal_fx_v1: true },
      { schema_version: "2.0" },
      { schema_version: "2.0", vocal_fx_v1: false },
    ]) {
      assert.throws(() => desktop.mixerPatch({ ...state, tracks }, remove),
        /vocal_fx_v1_required/, `remove ${effect_id} with ${JSON.stringify(state)}`);
    }
    assert.deepEqual(desktop.mixerPatch({ ...desktopState, tracks }, remove).tracks[0].effects, []);
    for (const [name, [min, max, value]] of Object.entries(parameters)) {
      assert.ok(mcpDescription.includes(`${name} ${min}..${max} (default ${value})`), `MCP ${effect_id}.${name} spec`);
      for (const accepted of new Set([min, value, max])) {
        const effect = { effect_id, parameters: { [name]: accepted } };
        const info = `${effect_id}.${name} = ${accepted}`;
        assert.equal(mcpInsert(effect).parameters[name], accepted, `MCP ${info}`);
        assert.equal(desktopInsert(effect).parameters[name], accepted, `desktop ${info}`);
        const changed = await engine.call("effect_set", { ...address, parameters: effect.parameters });
        assert.equal(changed.effect.parameters[name], accepted, `engine ${info}`);
      }
      for (const rejected of [min - 0.001, max + 0.001]) {
        const effect = { effect_id, parameters: { [name]: rejected } };
        const info = `${effect_id}.${name} = ${rejected}`;
        assert.throws(() => mcpInsert(effect), { code: "effect_parameter_range" }, `MCP ${info}`);
        assert.throws(() => desktopInsert(effect), `desktop ${info}`);
        const response = await engine.request("effect_set", { ...address, parameters: effect.parameters });
        assert.equal(response.status, "failed", `engine ${info}`);
        assert.equal(response.error_code, "effect_parameter_range", `engine ${info}`);
      }
    }
  }

  const noise = { node_id: "master", slot: 0, effect_id: "noise_reduction" };
  const previous = desktopInsert({ effect_id: noise.effect_id, profile_id: "previous" });
  const boundState = { ...desktopState, tracks: [{ ...desktopState.tracks[0], effects: [previous] }] };
  for (const profile_id of validProfileIds) {
    if (profile_id !== null) assert.ok(wire.noiseProfileIdPattern.test(profile_id));
    const effect = { effect_id: noise.effect_id, profile_id };
    assert.equal(mcpInsert(effect).profile_id, profile_id);
    const updated = desktop.mixerPatch(boundState, {
      target: "track", id: "voice", action: "parameters", index: 0, parameters: {}, profile_id,
    }).tracks[0].effects[0];
    assert.equal(updated.profile_id, profile_id);
    const changed = await engine.call("effect_set", { ...noise, profile_id });
    assert.equal(changed.effect.profile_id ?? null, profile_id);
  }
  for (const profile_id of invalidProfileIds) {
    if (typeof profile_id === "string") assert.equal(wire.noiseProfileIdPattern.test(profile_id), false);
    const effect = { effect_id: noise.effect_id, profile_id };
    assert.throws(() => mcpInsert(effect));
    assert.throws(() => desktopInsert(effect));
    const response = await engine.request("effect_set", { ...noise, profile_id });
    assert.equal(response.status, "failed");
    assert.equal(response.error_code, "invalid_noise_profile_id");
  }
  const invalidBinding = { effect_id: "deesser", profile_id: "room" };
  assert.throws(() => mcpInsert(invalidBinding), { code: "effect_parameter_invalid" });
  assert.throws(() => desktopInsert(invalidBinding));
  assert.equal((await engine.request("effect_set", { node_id: "master", slot: 1, ...invalidBinding })).error_code,
    "effect_parameter_invalid");
});

async function writeMonoWav(file, frames, sample) {
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(rate, 24);
  wav.writeUInt32LE(rate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let i = 0; i < frames; i++) wav.writeInt16LE(Math.round(sample(i) * 32767), 44 + i * 2);
  await writeFile(file, wav);
}

async function readRender(file, frames) {
  const wav = await readFile(file);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");
  const chunks = new Map();
  for (let offset = 12; offset + 8 <= wav.length;) {
    const size = wav.readUInt32LE(offset + 4);
    const end = offset + 8 + size;
    assert.ok(end <= wav.length, "truncated WAV chunk");
    chunks.set(wav.toString("ascii", offset, offset + 4), wav.subarray(offset + 8, end));
    offset = end + size % 2;
  }
  const format = chunks.get("fmt ");
  const data = chunks.get("data");
  assert.ok(format?.length >= 16 && data, "WAV has format and sample data");
  assert.equal(format.readUInt16LE(0), 3, "export uses IEEE float samples");
  assert.equal(format.readUInt16LE(2), 2);
  assert.equal(format.readUInt32LE(4), rate);
  assert.equal(format.readUInt16LE(14), 32);
  assert.equal(data.length, frames * 8);
  const samples = new Float32Array(frames * 2);
  for (let i = 0; i < samples.length; i++) samples[i] = data.readFloatLE(i * 4);
  assert.ok(samples.every(Number.isFinite), "every exported sample must be finite");
  return samples;
}

function rms(samples, start, end) {
  let squares = 0;
  for (let i = start * 2; i < end * 2; i++) squares += samples[i] ** 2;
  return Math.sqrt(squares / ((end - start) * 2));
}

function toneLevel(samples, hz, start, end) {
  let power = 0;
  for (let channel = 0; channel < 2; channel++) {
    let real = 0, imaginary = 0;
    for (let i = start; i < end; i++) {
      const phase = 2 * Math.PI * hz * i / rate;
      const value = samples[i * 2 + channel];
      real += value * Math.cos(phase);
      imaginary += value * Math.sin(phase);
    }
    power += real ** 2 + imaginary ** 2;
  }
  return Math.sqrt(power) / (end - start);
}

function levelChangeDb(before, after) {
  assert.ok(Number.isFinite(before) && before > 0, "reference window has measurable signal");
  assert.ok(Number.isFinite(after) && after > 0, "processed window has measurable signal");
  return 20 * Math.log10(after / before);
}

async function learnProfile(engine, region, source, start, end) {
  const learned = await engine.call("audio_learn_noise_profile", {
    track_id: region.track_id, region_id: region.region_id,
    start_sample: start, end_sample: end, expected_revision: region.revision,
  });
  const { profile_id, profile, revision, undo_group_id } = learned;
  assert.ok(typeof profile_id === "string" && new RegExp(profilePattern).test(profile_id));
  assert.equal(revision, region.revision + 1);
  assert.ok(typeof undo_group_id === "string" && undo_group_id.length > 0);
  assert.ok(profile.sample_rate === rate && profile.start_frame === start && profile.frame_count === end - start,
    "noise profile uses the requested frame window");
  assert.ok(profile.source_sha256 === createHash("sha256").update(source).digest("hex"),
    "noise profile is bound to the imported WAV digest");
  assert.ok(Array.isArray(profile.bins) && profile.bins.length === 128 &&
    profile.bins.every(bin => Number.isFinite(bin) && bin > 0), "noise profile has 128 finite positive bins");
  const single = await engine.call("audio_noise_profile_query", { profile_id });
  const all = await engine.call("audio_noise_profile_query");
  assert.equal(single.revision, revision);
  assert.equal(all.revision, revision);
  assert.ok(single.profile_id === profile_id && isDeepStrictEqual(single.profile, profile),
    "single-profile query returns the learned profile");
  assert.ok(isDeepStrictEqual(all.noise_profiles?.[profile_id], profile),
    "profile-list query includes the learned profile");
  return learned;
}

function setChain(engine, track_id, expected_revision, effects) {
  return engine.call("desktop_edit", {
    action: "mix_composite", expected_revision, payload: { tracks: [{ track_id, effects }] },
  });
}

async function render(engine, trackId, name, frames) {
  const file = path.join(engine.root, name + ".wav");
  await engine.call("export_wav", {
    path: file, track_ids: [trackId], start_samples: 0, end_samples: frames, tail_seconds: 0,
  });
  return readRender(file, frames);
}

test("L1-cleanup-noise-deess renders and attenuates broadband room tone and sibilance", { timeout }, async t => {
  const engine = await project(t);
  const frames = 2.5 * rate;
  const source = path.join(engine.root, "voice.wav");
  const sine = (frame, frequency) => Math.sin(2 * Math.PI * frequency * frame / rate);
  const vowel = frame => 0.15 * sine(frame, 220) + 0.08 * sine(frame, 440) +
    0.04 * sine(frame, 1100) + 0.025 * sine(frame, 2200);
  let seed = 12345;
  const white = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) | 0;
    return seed / 0x80000000;
  };
  // Voss-McCartney pink noise with a white component, continuous through segments A and B.
  const octaves = Array(9).fill(0);
  await writeMonoWav(source, frames, i => {
    if (i >= 2 * rate) return 0.72 * sine(i, 6500);
    for (let octave = 0; octave < octaves.length; octave++) {
      if (i % (2 ** (octave + 1)) === 0) octaves[octave] = white();
    }
    const room = 0.003 * (white() + octaves.reduce((sum, band) => sum + band, 0));
    return room + (i >= rate ? vowel(i) : 0);
  });

  const region = await engine.call("audio_import", { path: source, track_name: "Synthetic voice" });
  const dry = await render(engine, region.track_id, "dry", frames);
  const learned = await learnProfile(engine, region, await readFile(source), 0, rate);
  await setChain(engine, region.track_id, learned.revision, [
    { effect_id: "noise_reduction", profile_id: learned.profile_id }, { effect_id: "deesser" },
  ]);
  const wet = await render(engine, region.track_id, "wet", frames);
  // Measure away from the segment boundaries so attack, release and STFT edges do not dominate.
  const roomChange = levelChangeDb(rms(dry, 6000, 42_000), rms(wet, 6000, 42_000));
  assert.ok(roomChange <= -6, `room tone changed by ${roomChange.toFixed(2)} dB`);
  const sibilance = samples => toneLevel(samples, 6500, 98_400, 117_600);
  const sibilanceChange = levelChangeDb(sibilance(dry), sibilance(wet));
  assert.ok(sibilanceChange <= -6, `6.5 kHz tone changed by ${sibilanceChange.toFixed(2)} dB`);
  const { project: saved } = await engine.call("project_dump");
  assert.equal(saved.minimum_app_version, "0.3.0");

  const vowelFile = path.join(engine.root, "vowel.wav");
  await writeMonoWav(vowelFile, rate, vowel);
  const pure = await engine.call("audio_import", { path: vowelFile, track_name: "Pure vowel" });
  const vowelDry = await render(engine, pure.track_id, "vowel-dry", rate);
  await setChain(engine, pure.track_id, pure.revision, [{ effect_id: "deesser" }]);
  const vowelWet = await render(engine, pure.track_id, "vowel-wet", rate);
  const vowelChange = levelChangeDb(rms(vowelDry, 0, rate), rms(vowelWet, 0, rate));
  assert.ok(Math.abs(vowelChange) < 0.05, `de-esser changed the pure vowel by ${vowelChange.toFixed(4)} dB`);
});

test("L3 local vocal learns a source-bound room-tone profile and renders safely", { timeout }, async t => {
  const manifestPath = process.env.MUSIC_VOCAL_CORPUS_MANIFEST;
  if (!manifestPath) return t.skip("Set MUSIC_VOCAL_CORPUS_MANIFEST to run the local fixture");
  const root = path.dirname(manifestPath);
  const unavailable = "Local vocal fixture unavailable";
  let source, window;
  try {
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const entry = manifest.entries?.find(item => item.tier === "L3");
    if (!entry?.path) return t.skip(unavailable);
    const audio = path.resolve(root, entry.path);
    const notesPath = path.join(root, "private/notes.json");
    const notes = JSON.parse(await readFile(notesPath, "utf8"));
    const take = notes.takes?.find(item => path.resolve(path.dirname(notesPath), item.file) === audio);
    window = take?.noise_floor_window_s;
    if (!window) return t.skip(unavailable);
    source = await readFile(audio);
  } catch (error) {
    if (error.code === "ENOENT") return t.skip(unavailable);
    assert.fail("Cannot read the local vocal fixture");
  }
  assert.ok(Array.isArray(window) && window.length === 2 && window.every(Number.isFinite) &&
    window[0] >= 0 && window[0] < window[1], "Invalid local noise-floor window");
  const [start, end] = window.map(seconds => Math.round(seconds * rate));

  const engine = await project(t);
  const staged = path.join(engine.root, "local-vocal.wav");
  await writeFile(staged, source);
  const region = await engine.call("audio_import", { path: staged, track_name: "Local vocal" });
  const learned = await learnProfile(engine, region, source, start, end);
  const dry = await render(engine, region.track_id, "dry", region.length_samples);
  await setChain(engine, region.track_id, learned.revision, [
    { effect_id: "noise_reduction", profile_id: learned.profile_id }, { effect_id: "deesser" },
  ]);
  const wet = await render(engine, region.track_id, "wet", region.length_samples);
  assert.ok(wet.every(sample => Math.abs(sample) < 1), "every local vocal sample must be below 0 dBFS");
  assert.ok(levelChangeDb(rms(dry, start, end), rms(wet, start, end)) <= -6,
    "local room-tone attenuation must be at least 6 dB");
});
