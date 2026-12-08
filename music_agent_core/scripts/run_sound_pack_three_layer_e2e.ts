import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { CapabilityOperation, CapabilityRequest } from "../packages/integration-port/src/index.ts";
import { MCP_V2_TOOL_NAMES, McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { capabilityResultBody, createMusicToolExecutor, V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";

async function main() {
  const startedAt = Date.now();
  const engine = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: process.env.HME_ENGINE_KIND ?? "lite" });
  const integration = resolve(process.env.MUSIC_INTEGRATION_DIR ?? "../music_integration");
  const fixture = resolve("../music_engine/wave0/0C_sf2_spike/control.sf2");
  const workspace = await mkdtemp(join(tmpdir(), "music-pack-e2e-"));
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath,
    args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: integration,
    env: { PATH: "/usr/bin:/bin", ...engine, WORKSPACE: workspace, HME_AUDIO_BACKEND: "dummy" },
    toolProfile: "v2",
  }));
  const memory = new MusicInvariantsMemory();
  const execute = createMusicToolExecutor(memory);
  let nextId = 0;
  const invoke = async (tool: string, operation: CapabilityOperation, input: Record<string, unknown>, errorCode?: string) => {
    const request: CapabilityRequest = { operation, operation_id: `sound-pack-e2e:${++nextId}`, input };
    const response = await execute(tool, input, request, (call) => port.invoke(call));
    if (errorCode) assert.equal(response.error_code, errorCode, tool);
    else assert.equal(response.status, "succeeded", `${tool}: ${response.error_code ?? response.status}`);
    return capabilityResultBody(response) as Record<string, any>;
  };
  const sound = (action: string, fields: Record<string, unknown> = {}, errorCode?: string) =>
    invoke("music_sound", "sound", { action, ...fields }, errorCode);
  const summary = () => invoke("music_inspect", "inspect_view", { view: "summary" });

  let evidence;
  try {
    const discovered = await port.connect();
    assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
    assert.deepEqual([...discovered].sort(), [...MCP_V2_TOOL_NAMES].sort());
    const liveProcessIds = residualMusicProcessIds();
    assert.ok(liveProcessIds.includes(port.client.process?.pid ?? -1), "process check must detect the live MCP server");
    assert.ok(liveProcessIds.length >= 2, "process check must detect the live engine");

    await mkdir(join(workspace, "input"));
    await copyFile(fixture, join(workspace, "input", "local.sf2"));
    const packId = "e2e-folk";
    const binding = { sound_id: "sf2.e2e.local", preset_id: "sf2.b0.p0", midi_channel: 0 };
    const lead = { ...binding, default_gain_db: -9, default_pan: 0.25 };
    await writeFile(join(workspace, "input", "sound_pack.json"), JSON.stringify({
      pack_id: packId, name: "E2E Folk", tags: ["acoustic"],
      sounds: [{ sound_id: binding.sound_id, path: "local.sf2" }], roles: { lead },
    }));
    const args = { pack_id: packId };
    const imported = await sound("pack_import", { path: "input" });
    assert.deepEqual(imported.created_sound_ids, [binding.sound_id]);
    const listed = await sound("pack_list", { tag: "ACOUSTIC", query: "e2e" });
    assert.deepEqual(listed.packs.map((pack: { pack_id: string }) => pack.pack_id), [packId]);
    assert.deepEqual((await sound("pack_get", args)).pack.roles, { lead });

    await invoke("music_project", "project", { action: "create", name: "Sound Pack E2E" });
    const { track_id } = await invoke("music_arrange", "arrange", { action: "create_track", kind: "midi", name: "Unknown Part" });
    await invoke("music_arrange", "arrange", {
      action: "edit_midi", track_id,
      notes: [60, 64, 67, 72].map((pitch, start) => ({ pitch, start, length: 0.9, velocity: 90 })),
    });
    const before = await summary();
    const apply = { ...args, track_role_map: { [track_id]: "lead" }, apply_default_mix: true,
      operation_id: "apply-sound-pack", expected_revision: before.revision };
    const applied = await sound("pack_apply", apply);
    assert.equal(applied.revision, before.revision + 1);
    assert.equal(applied.idempotent_replay, false);
    assert.deepEqual(applied.track_ids, [track_id]);
    const replay = await sound("pack_apply", apply);
    const replayRevision = replay.revision;
    assert.deepEqual(replay, { ...applied, idempotent_replay: true });
    await sound("pack_apply", { ...apply, operation_id: "stale-sound-pack" }, "stale_expected_revision");

    const batchInput = {
      expected_revision: applied.revision,
      steps: [{ op: "music_sound", action: "pack_apply", ...apply,
        operation_id: "batch-apply-sound-pack", expected_revision: applied.revision }],
    };
    const batchRequest: CapabilityRequest = { operation: "batch", operation_id: "sound-pack-batch",
      expected_revision: applied.revision, input: batchInput };
    const batch = async () => {
      const result = await execute("music_batch", batchInput, batchRequest, (call) => port.invoke(call));
      assert.equal(result.status, "succeeded", result.error_code);
      return capabilityResultBody(result) as { revision: number; steps: Array<{ response: { idempotent_replay: boolean; revision: number } }> };
    };
    const batched = await batch();
    assert.equal(batched.revision, applied.revision + 1);
    assert.equal(batched.steps[0]?.response.idempotent_replay, false);
    assert.equal(batched.steps[0]?.response.revision, batched.revision);
    const batchReplay = await batch();
    assert.equal(batchReplay.revision, batched.revision);
    assert.equal(batchReplay.steps[0]?.response.idempotent_replay, true);
    assert.equal(batchReplay.steps[0]?.response.revision, batched.revision);

    const after = await summary();
    assert.equal(after.revision, batched.revision);
    assert.equal(memory.snapshot().revision, after.revision);
    const track = after.tracks.find((item: { track_id: string }) => item.track_id === track_id);
    assert.equal(track.role, "lead");
    assert.equal(memory.snapshot().track_roles[track_id], "lead");
    for (const [key, value] of Object.entries(binding)) assert.equal(track.sound_binding[key], value);
    assert.equal(track.mix.volume_db, -9);
    assert.equal(track.mix.pan, 0.25);

    const packExport = await sound("pack_export", { pack_id: "e2e-exported", name: "Reusable Folk" });
    assert.equal(packExport.artifact, "sound_pack.json");
    const exportedManifest = JSON.parse(await readFile(join(workspace, packExport.artifact), "utf8"));
    assert.deepEqual(exportedManifest.roles, { lead });

    const wav = "artifacts/sound-pack.wav";
    const rendered = await invoke("music_audition_render", "audition_render", { action: "export_wav", artifact: wav, start_bar: 0, end_bar: 1 });
    assert.equal(rendered.revision, after.revision);
    const audit = await invoke("music_analyze", "analyze", { mode: "audio", artifact: wav });
    assert.equal(audit.sample_rate, 48_000);
    assert.equal(audit.non_silent, true);
    assert.equal(audit.clipped_samples, 0);
    assert.equal(audit.export_readiness.safe, true);
    const activeRatio = 1 - audit.silent_ratio;
    assert.ok(activeRatio > 0);
    const projects = (await readdir(join(workspace, "projects"), { withFileTypes: true })).filter((entry) => entry.isDirectory());
    assert.equal(projects.length, 1);
    const bytes = await readFile(join(workspace, "projects", projects[0]!.name, wav));
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(createHash("sha256").update(bytes).digest("hex"), audit.sha256);

    assert.equal((await sound("pack_delete", args)).deleted, true);
    await sound("pack_get", args, "pack_missing");
    assert.deepEqual((await sound("pack_list")).packs, []);
    assert.equal((await summary()).revision, after.revision);
    await invoke("music_project", "project", { action: "close" });
    evidence = {
      status: "PASS", tools: discovered.length, engine_kind: engine.HME_ENGINE_KIND,
      revisions: { before: before.revision, applied: applied.revision, replay: replayRevision,
        batch: batched.revision, batch_replay: batchReplay.revision },
      track_role: track.role, volume_db: track.mix.volume_db, pan: track.mix.pan,
      sample_rate: audit.sample_rate, duration_seconds: audit.duration_seconds,
      peak_dbfs: audit.peak_dbfs, rms_dbfs: audit.rms_dbfs, clipped_samples: audit.clipped_samples,
      active_ratio: activeRatio, wav_sha256: audit.sha256,
    };
  } finally {
    await port.close();
    await rm(workspace, { recursive: true, force: true });
  }
  assert.deepEqual(residualMusicProcessIds(), [], "residual engine/MCP processes detected");
  console.log(JSON.stringify({ ...evidence, elapsed_ms: Date.now() - startedAt, residual_processes: 0 }, null, 2));
}

main().catch((error: unknown) => {
  console.error("SOUND_PACK_THREE_LAYER_E2E=FAIL", redactSecretsAndHostPaths(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
