import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import type { CapabilityOperation } from "../packages/integration-port/src/index.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import {
  capabilityResultBody, createMusicToolExecutor, V2_MUSIC_TOOL_NAMES, v2ToolSchemas, type V2MusicToolName,
} from "../packages/pi-core/src/v2-tools-contract.ts";
import { musicEngineEnv, residualMusicProcessIds } from "../scripts/music-engine-env.ts";

const formats = ["sf2", "wavkit", "sfz"] as const;

test("A19 Pi validates mixed Sound Pack formats on the ten V2 tools", async () => {
  const schemaModule = new URL("../build/pi-v1.7.0/packages/schema/dist/index.js", import.meta.url).href;
  const { compile } = await import(schemaModule) as {
    compile(schema: unknown): { check(input: unknown): boolean };
  };
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas).sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  const { check } = compile(v2ToolSchemas.music_sound);
  for (const format of [...formats, "lv2", "audio"]) {
    assert.equal(check({ action: "search", format }), true, format);
  }
  assert.equal(check({ action: "search", format: "unsupported" }), false);
});

function sampleWav(frequency: number, seconds: number): Buffer {
  const sampleRate = 48_000;
  const frames = Math.round(sampleRate * seconds);
  const wav = Buffer.alloc(44 + frames * 2);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(frames * 2, 40);
  for (let frame = 0; frame < frames; frame++) {
    const envelope = Math.min(1, frame / 96, (frames - frame) / 480);
    const tone = Math.sin(2 * Math.PI * frequency * frame / sampleRate);
    wav.writeInt16LE(Math.round(16_000 * envelope * tone), 44 + frame * 2);
  }
  return wav;
}

async function workspaceProcessIds(workspace: string): Promise<number[]> {
  const pids = residualMusicProcessIds();
  const environments = await Promise.all(pids.map((pid) =>
    readFile(`/proc/${pid}/environ`, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code ?? "")) return "";
      throw error;
    })));
  return pids.filter((_, index) => environments[index]?.split("\0").includes(`WORKSPACE=${workspace}`));
}

type Binding = { sound_id: string; preset_id: string; midi_channel: number };
type Probe = {
  track_ids: string[];
  effective_binding: Binding;
  used_fallback: boolean;
  measured_rms_dbfs: number | null;
  measured_peak_dbfs: number | null;
  error_code?: string;
};

test("A19 Agent Core → stdio MCP → Lite renders an SF2, WavKit and SFZ Sound Pack", {
  timeout: 90_000,
  skip: !existsSync(resolve(import.meta.dirname, "../../music_engine/wave0/0C_sf2_spike/control.sf2"))
    ? "local SF2 Sound Pack fixture unavailable"
    : process.env.HME_ENGINE_KIND === "ardour" ? "requires the Lite engine" : false,
}, async (t) => {
  const build = resolve(import.meta.dirname, "../build");
  await mkdir(build, { recursive: true });
  const workspace = await mkdtemp(join(build, "a19-mixed-pack-"));
  const engine = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: "lite" });
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath,
    args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: resolve(import.meta.dirname, "../../music_integration"),
    env: { PATH: "/usr/bin:/bin", ...engine, WORKSPACE: workspace, HOME: workspace, TMPDIR: workspace, HME_AUDIO_BACKEND: "dummy" },
    toolProfile: "v2",
  }));
  t.after(async () => {
    try {
      await port.close();
      assert.deepEqual(await workspaceProcessIds(workspace), [], "residual MCP or music-engine processes for A19");
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  let sequence = 0;
  async function call<Result extends Record<string, unknown>>(
    tool: V2MusicToolName, operation: CapabilityOperation, input: Record<string, unknown>,
  ): Promise<Result> {
    const response = await execute(tool, input, { operation, operation_id: `a19:${++sequence}`, input },
      (request) => port.invoke(request));
    const body = capabilityResultBody(response);
    assert.equal(response.status, "succeeded", `${tool} ${input.action ?? input.mode ?? input.view}: ${JSON.stringify(body)}`);
    return body as Result;
  }

  const tools = await port.connect();
  assert.equal(tools.length, 10);
  assert.deepEqual([...tools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  const live = await workspaceProcessIds(workspace);
  assert.equal(live.length, 2, "expected one MCP server and one Lite engine");
  assert.ok(live.includes(port.client.process?.pid ?? -1));

  const parts = [
    { role: "lead", format: "sf2", path: "lead.sf2", pitch: 72,
      binding: { sound_id: "a19.lead", preset_id: "sf2.b0.p0", midi_channel: 0 } },
    { role: "drums", format: "wavkit", path: "drums", pitch: 36,
      binding: { sound_id: "a19.kit", preset_id: "wavkit.default", midi_channel: 9 } },
    { role: "harmony", format: "sfz", path: "keys.sfz", pitch: 60,
      binding: { sound_id: "a19.keys", preset_id: "sfz.default", midi_channel: 0 } },
  ];
  const packDir = join(workspace, "mixed");
  const packId = "a19-mixed";
  const defaultGainDb = -12;
  await mkdir(join(packDir, "drums"), { recursive: true });
  await Promise.all([
    copyFile(resolve(import.meta.dirname, "../../music_engine/wave0/0C_sf2_spike/control.sf2"), join(packDir, "lead.sf2")),
    writeFile(join(packDir, "drums/kick.wav"), sampleWav(104, 0.26)),
    writeFile(join(packDir, "drums/kit.json"), JSON.stringify({
      name: "A19 Kit", version: 1, zones: [{ note: 36, sample: "kick.wav" }],
    })),
    writeFile(join(packDir, "keys.wav"), sampleWav(262, 1)),
    writeFile(join(packDir, "keys.sfz"), "<region> sample=keys.wav lokey=36 hikey=84 pitch_keycenter=c4\n"),
    writeFile(join(packDir, "sound_pack.json"), JSON.stringify({
      pack_id: packId,
      sounds: parts.map(({ format, path, binding }) => ({ format, path, sound_id: binding.sound_id })),
      roles: Object.fromEntries(parts.map(({ role, binding }) => [role, { ...binding, default_gain_db: defaultGainDb }])),
    })),
  ]);
  const imported = await call<{ created_sound_ids: string[] }>("music_sound", "sound", { action: "pack_import", path: "mixed" });
  assert.deepEqual(imported.created_sound_ids, parts.map(({ binding }) => binding.sound_id));
  await call("music_project", "project", { action: "create", name: "A19 Mixed Pack" });
  const tracks = [];
  for (const part of parts) {
    const { track_id } = await call<{ track_id: string }>("music_arrange", "arrange", {
      action: "create_track", kind: "midi", name: part.role,
    });
    tracks.push({ ...part, track_id });
  }
  type Summary = { revision: number; tracks: Array<{ track_id: string; role: string; sound_binding: Binding; mix: { volume_db: number } }> };
  const summary = () => call<Summary>("music_inspect", "inspect_view", { view: "summary" });
  const before = await summary();
  const trackIds = tracks.map(({ track_id }) => track_id);
  const applied = await call<{ revision: number; track_ids: string[] }>("music_sound", "sound", {
    action: "pack_apply", pack_id: packId, apply_default_mix: true,
    track_role_map: Object.fromEntries(tracks.map(({ track_id, role }) => [track_id, role])),
    expected_revision: before.revision, operation_id: "a19-apply-mixed-pack",
  });
  assert.equal(applied.revision, before.revision + 1);
  assert.deepEqual([...applied.track_ids].sort(), [...trackIds].sort());
  const bound = await summary();
  assert.equal(bound.revision, applied.revision);
  for (const { track_id, role, binding, pitch } of tracks) {
    const track = bound.tracks.find((item) => item.track_id === track_id);
    assert.ok(track, role);
    assert.equal(track.role, role);
    assert.partialDeepStrictEqual(track.sound_binding, binding);
    assert.equal(track.mix.volume_db, defaultGainDb);
    await call("music_arrange", "arrange", {
      action: "edit_midi", track_id,
      notes: [{ pitch, start: 0, length: 0.75, velocity: 85, channel: binding.midi_channel }],
    });
  }

  const calibration = await call<{ probe_count: number; probes: Probe[] }>("music_sound", "sound", {
    action: "calibrate", track_ids: trackIds, duration_seconds: 0.5,
  });
  assert.equal(calibration.probe_count, 3);
  for (const { track_id, role, binding } of tracks) {
    const probe = calibration.probes.find(({ track_ids }) => track_ids.includes(track_id));
    assert.ok(probe, role);
    assert.equal(probe.error_code, undefined, role);
    assert.partialDeepStrictEqual(probe.effective_binding, binding);
    assert.equal(probe.used_fallback, false, role);
    assert.ok(probe.measured_rms_dbfs !== null && probe.measured_rms_dbfs > -60, role);
    assert.ok(probe.measured_peak_dbfs !== null && probe.measured_peak_dbfs < 0, role);
  }
  assert.ok(memory.snapshot().calibration_evidence?.binding_fingerprint);
  assert.deepEqual(await workspaceProcessIds(workspace), live, "calibration workers must exit");

  const range = { start_bar: 0, end_bar: 1 };
  const analyze = async (artifact: string) => {
    const audio = await call<{ non_silent: boolean; clipped_samples: number; sha256: string }>(
      "music_analyze", "analyze", { mode: "audio", artifact },
    );
    assert.equal(audio.non_silent, true, artifact);
    assert.equal(audio.clipped_samples, 0, artifact);
    return audio;
  };
  const wav = "artifacts/mixed.wav";
  await call("music_audition_render", "audition_render", { action: "export_wav", artifact: wav, ...range });
  const audio = await analyze(wav);
  for (const { track_id, role } of tracks) {
    const artifact = `artifacts/${role}.wav`;
    await call("music_audition_render", "audition_render", { action: "export_stem", artifact, track_id, ...range });
    await analyze(artifact);
  }
  const midiArtifact = "artifacts/mixed.mid";
  const midi = await call<{ bytes: number; sha256: string }>("music_audition_render", "audition_render", {
    action: "export_midi", artifact: midiArtifact,
  });
  const projects = (await readdir(join(workspace, "projects"), { withFileTypes: true })).filter((entry) => entry.isDirectory());
  assert.equal(projects.length, 1);
  const project = join(workspace, "projects", projects[0]!.name);
  const wavBytes = await readFile(join(project, wav));
  assert.equal(wavBytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(wavBytes.toString("ascii", 8, 12), "WAVE");
  assert.equal(createHash("sha256").update(wavBytes).digest("hex"), audio.sha256);
  const midiBytes = await readFile(join(project, midiArtifact));
  assert.equal(midiBytes.length, midi.bytes);
  assert.equal(createHash("sha256").update(midiBytes).digest("hex"), midi.sha256);
  assert.equal(midiBytes.toString("ascii", 0, 4), "MThd");
  assert.equal(midiBytes.readUInt32BE(4), 6, "SMF header length");
  assert.equal(midiBytes.readUInt16BE(8), 1, "SMF format");
  assert.equal(midiBytes.readUInt16BE(10), 4, "one conductor track and three instrument tracks");
  await call("music_project", "project", { action: "close" });
});
