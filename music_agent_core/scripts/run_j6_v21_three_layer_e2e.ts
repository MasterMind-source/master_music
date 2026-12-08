/**
 * J6 Real Three-Layer V2.1 Full-Lifecycle Acceptance E2E:
 *   E11 (custom SF2 registration + auto phdr + sound_preview)
 *   -> I05 (reference MIDI style learning + 70/30 style blend + 32-bar blueprint)
 *   -> I04 + A11 (10-tool V2.1 MCP + isolated Pi v1.7.0 + MusicInvariantsMemory + SectionChunkPlanner
 *                 + 32-bar arrangement + demud/humanize/swing/CC11 + 7-scope protection + A/B cherry-pick)
 *   -> Full 32-bar WAV render + export_all_stems + objective audio/MIDI audit + save final style.
 */
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import {
  MCP_V2_TOOL_NAMES,
  McpCapabilityPort,
  StdioMcpClient,
} from "../packages/integration-port/src/mcp-client.ts";
import {
  MusicInvariantsMemory,
  SectionChunkPlanner,
  fetchStyleBlueprint,
} from "../packages/music-domain/src/index.ts";
import {
  V2_MUSIC_TOOL_NAMES,
  createPiMusicInteractiveSession,
} from "../packages/pi-core/src/music-tui-runtime.ts";
import {
  ExecutionTracer,
  IsolatedPreferenceStore,
  ModelRouter,
  RuntimeEngine,
  redactSecretsAndHostPaths,
} from "../packages/runtime-core/src/index.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J6_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j6-e2e"));
const WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J6_OUTPUT_ROOT ?? join(ROOT, "build", "j6_e2e"));
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";
const SYSTEM_SF2 = "/usr/share/soundfonts/FluidR3_GM.sf2";

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        lines.push(`D:${target}:${st.mtimeMs}`);
        for (const entry of (await readdir(target)).sort()) {
          await walk(join(target, entry));
        }
      } else {
        lines.push(`F:${target}:${st.size}:${st.mtimeMs}`);
      }
    } catch {
      lines.push(`M:${target}`);
    }
  };
  for (const t of targets) await walk(t);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

function assertNoInternalLeaks(payload: unknown, label: string): void {
  const text = JSON.stringify(payload);
  for (const tok of ["/home/", "/usr/", "/tmp/", "route_pbd_id", "internal_path", ".headless_"]) {
    assert.ok(!text.includes(tok), `internal leak (${tok}) in ${label}: ${text.slice(0, 300)}`);
  }
}

/** Minimal self-contained SMF Format 1 encoder (zero cross-repo source imports). */
function writeVlq(v: number): number[] {
  const n = Math.max(0, Math.round(v));
  const out = [n & 0x7f];
  let rem = n >>> 7;
  while (rem > 0) {
    out.push((rem & 0x7f) | 0x80);
    rem >>>= 7;
  }
  return out.reverse();
}

function buildReferenceSmf(): Buffer {
  const tpq = 480;
  const bpm = 104;
  const usPerQ = Math.round(60_000_000 / bpm);
  const meta = [
    0x00, 0xff, 0x51, 0x03, (usPerQ >> 16) & 0xff, (usPerQ >> 8) & 0xff, usPerQ & 0xff,
    0x00, 0xff, 0x58, 0x04, 4, 2, 24, 8,
    0x00, 0xff, 0x2f, 0x00,
  ];
  const makeTrackChunk = (bytes: number[]): Buffer => {
    const hdr = Buffer.alloc(8);
    hdr.write("MTrk", 0, "ascii");
    hdr.writeUInt32BE(bytes.length, 4);
    return Buffer.concat([hdr, Buffer.from(bytes)]);
  };
  const encodeTrack = (
    name: string,
    ch: number,
    notes: Array<{ pitch: number; start: number; length: number; velocity: number }>,
    cc: Array<{ controller: number; beat: number; value: number }> = [],
  ): Buffer => {
    const evs: Array<{ tick: number; ord: number; data: number[] }> = [];
    const nb = Buffer.from(name, "utf8");
    evs.push({ tick: 0, ord: 0, data: [0xff, 0x03, ...writeVlq(nb.length), ...nb] });
    for (const c of cc) {
      evs.push({ tick: Math.round(c.beat * tpq), ord: 1, data: [0xb0 | ch, c.controller, c.value] });
    }
    for (const n of notes) {
      const on = Math.round(n.start * tpq);
      const off = Math.max(on + 1, Math.round((n.start + n.length) * tpq));
      evs.push({ tick: on, ord: 3, data: [0x90 | ch, n.pitch, n.velocity] });
      evs.push({ tick: off, ord: 2, data: [0x80 | ch, n.pitch, 0] });
    }
    evs.sort((a, b) => a.tick - b.tick || a.ord - b.ord);
    const bytes: number[] = [];
    let prev = 0;
    for (const e of evs) {
      bytes.push(...writeVlq(e.tick - prev), ...e.data);
      prev = e.tick;
    }
    bytes.push(0x00, 0xff, 0x2f, 0x00);
    return makeTrackChunk(bytes);
  };

  const drums: Array<{ pitch: number; start: number; length: number; velocity: number }> = [];
  const bass: Array<{ pitch: number; start: number; length: number; velocity: number }> = [];
  const ep: Array<{ pitch: number; start: number; length: number; velocity: number }> = [];
  const epCc: Array<{ controller: number; beat: number; value: number }> = [];
  const lead: Array<{ pitch: number; start: number; length: number; velocity: number }> = [];
  const leadCc: Array<{ controller: number; beat: number; value: number }> = [];
  const prog = [
    { root: 41, tones: [60, 64, 65, 69] }, // Fmaj7
    { root: 38, tones: [57, 60, 62, 65] }, // Dm7
    { root: 43, tones: [58, 62, 65, 67] }, // Gm7
    { root: 36, tones: [58, 60, 64, 67] }, // C7
  ];
  for (let bar = 0; bar < 4; bar += 1) {
    const b = bar * 4;
    drums.push({ pitch: 36, start: b, length: 0.35, velocity: 102 });
    drums.push({ pitch: 36, start: b + 2.5, length: 0.35, velocity: 96 });
    drums.push({ pitch: 38, start: b + 1, length: 0.35, velocity: 94 });
    drums.push({ pitch: 38, start: b + 3, length: 0.35, velocity: 96 });
    for (let beat = 0; beat < 4; beat += 1) {
      drums.push({ pitch: 42, start: b + beat, length: 0.2, velocity: 72 });
      drums.push({ pitch: 42, start: b + beat + 0.58, length: 0.2, velocity: 60 }); // 16% swing
    }
    const ch = prog[bar]!;
    bass.push({ pitch: ch.root, start: b, length: 1.5, velocity: 92 });
    bass.push({ pitch: ch.root + 7, start: b + 2.5, length: 1.2, velocity: 86 });
    epCc.push({ controller: 64, beat: b, value: 127 }, { controller: 64, beat: b + 3.8, value: 0 });
    for (const p of ch.tones) {
      ep.push({ pitch: p, start: b, length: 1.8, velocity: 74 });
      ep.push({ pitch: p, start: b + 2, length: 1.6, velocity: 68 });
    }
    lead.push({ pitch: 77, start: b, length: 1.0, velocity: 88 });
    lead.push({ pitch: 76, start: b + 1.5, length: 1.0, velocity: 84 });
    lead.push({ pitch: 72, start: b + 2.5, length: 1.2, velocity: 90 });
    leadCc.push({ controller: 11, beat: b, value: 78 }, { controller: 11, beat: b + 2, value: 104 });
  }

  const chunks = [
    makeTrackChunk(meta),
    encodeTrack("Drums", 9, drums),
    encodeTrack("Bass", 1, bass),
    encodeTrack("Electric Piano", 2, ep, epCc),
    encodeTrack("Flute Lead", 3, lead, leadCc),
  ];
  const mthd = Buffer.alloc(14);
  mthd.write("MThd", 0, "ascii");
  mthd.writeUInt32BE(6, 4);
  mthd.writeUInt16BE(1, 8);
  mthd.writeUInt16BE(chunks.length, 10);
  mthd.writeUInt16BE(tpq, 12);
  return Buffer.concat([mthd, ...chunks]);
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  assert.ok(existsSync(ENGINE_ENV.HME_BINARY), "missing configured engine binary");
  assert.ok(existsSync(SYSTEM_SF2), "missing FluidR3 GM soundfont");

  const hostPiBefore = await snapshotHostPi();
  await rm(ISOLATION, { recursive: true, force: true });
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(WORKSPACE, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  await mkdir(OUTPUT, { recursive: true });

  const tracer = new ExecutionTracer("j6-v21-e2e");
  const preferences = new IsolatedPreferenceStore(ISOLATION);
  await preferences.update({ default_backend: "dummy", tool_profile: "v2", auto_self_check: true });
  const musicMemory = new MusicInvariantsMemory();
  const modelRouter = new ModelRouter([
    { role: "planner", providerId: "offline", modelId: "planner-v21", api: "offline-deterministic" },
    { role: "reviser", providerId: "offline", modelId: "reviser-v21", api: "offline-deterministic" },
    { role: "fallback", providerId: "offline", modelId: "fallback-v21", api: "offline-deterministic" },
  ]);

  const mcpClient = new StdioMcpClient({
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION,
    toolProfile: "v2",
    defaultDeadlineMs: 120_000,
    env: {
      PATH: "/usr/bin:/bin",
      ...ENGINE_ENV,
      WORKSPACE,
      HME_AUDIO_BACKEND: "dummy",
      MUSIC_MCP_TOOL_PROFILE: "v2",
    },
  });
  const port = new McpCapabilityPort(mcpClient);
  const runtime = new RuntimeEngine("j6-v21-e2e", "sess-j6", "main");

  const fakeTerminal = {
    columns: 100,
    rows: 32,
    kittyProtocolActive: false,
    start: () => {},
    stop: () => {},
    drainInput: async () => {},
    write: () => {},
    moveBy: () => {},
    hideCursor: () => {},
    showCursor: () => {},
    clearLine: () => {},
    clearFromCursor: () => {},
    clearScreen: () => {},
    setTitle: () => {},
    setProgress: () => {},
    setProgramStatus: () => {},
  };

  let piHandle: Awaited<ReturnType<typeof createPiMusicInteractiveSession>> | undefined;
  const invokeTracked = async (operation: any, input: Record<string, unknown>) => {
    const t0 = Date.now();
    const res = await port.invoke({ operation, operation_id: `j6:${operation}:${Date.now()}`, input });
    tracer.recordTool({
      tool: `music_${operation}`,
      action: typeof input.action === "string" ? input.action : undefined,
      status: res.status === "succeeded" ? "succeeded" : "failed",
      duration_ms: Date.now() - t0,
      batched: operation === "batch",
      retries: 0,
    });
    assert.equal(res.status, "succeeded", `${operation} failed: ${JSON.stringify(res)}`);
    return (res.result ?? {}) as Record<string, any>;
  };

  try {
    // 1) Connect real MCP v2 (10 lean tools) & mount real isolated Pi v1.7.0 (v2 profile)
    const discovered = await port.connect();
    assert.equal(discovered.length, 10);
    assert.deepEqual([...discovered].sort(), [...MCP_V2_TOOL_NAMES].sort());

    piHandle = await createPiMusicInteractiveSession({
      isolationRoot: ISOLATION,
      taskId: "j6-v21-e2e",
      mode: "mcp",
      backend: "dummy",
      runtime,
      capabilityPort: port,
      toolProfile: "v2",
      musicMemory,
      preferences,
      tracer,
      modelRouter,
      terminal: fakeTerminal,
    });
    assert.deepEqual([...piHandle.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
    assert.ok(piHandle.registeredCommands.includes("style"));
    assert.ok(piHandle.registeredCommands.includes("checkpoint"));
    assert.ok(piHandle.registeredCommands.includes("ab"));
    assert.ok(piHandle.registeredCommands.includes("lock"));
    await piHandle.interactiveMode.init();

    // 2) E11: Register custom SF2 -> auto phdr preset parse -> sound_preview melodic & drums
    const sf2Rel = "sounds/j6_custom_band.sf2";
    await mkdir(join(WORKSPACE, "sounds"), { recursive: true });
    await copyFile(SYSTEM_SF2, join(WORKSPACE, sf2Rel));
    const regSound = await invokeTracked("sound", {
      action: "register",
      sound_id: "sf2.j6_custom_band",
      name: "J6 Custom Band Pack",
      format: "sf2",
      path: sf2Rel,
      tags: ["j6", "band", "keys", "drums"],
      fallback_sound_id: "sf2.fluidr3_gm",
    });
    assertNoInternalLeaks(regSound, "sound.register");
    const parsedPresets = regSound.resource.presets as Array<Record<string, any>>;
    assert.ok(parsedPresets.length > 100);
    const drumPreset = parsedPresets.find((p) => p.bank === 128 && p.midi_channel === 9);
    assert.ok(drumPreset, "expected Ch10 drum preset parsed from SF2 phdr");

    const previewEp = await invokeTracked("sound", {
      action: "preview",
      sound_id: "sf2.j6_custom_band",
      preset_id: "sf2.b0.p4",
      artifact: "previews/j6_ep.wav",
      duration_seconds: 1.5,
    });
    assertNoInternalLeaks(previewEp, "sound.preview(ep)");
    assert.equal(previewEp.non_silent, true);
    assert.equal(previewEp.clipped, 0);

    const previewDrums = await invokeTracked("sound", {
      action: "preview",
      sound_id: "sf2.j6_custom_band",
      preset_id: drumPreset.preset_id,
      artifact: "previews/j6_drums.wav",
      duration_seconds: 1.5,
    });
    assertNoInternalLeaks(previewDrums, "sound.preview(drums)");
    assert.equal(previewDrums.non_silent, true);
    assert.equal(previewDrums.clipped, 0);

    // 3) I05: Learn style from reference MIDI -> blend 70/30 -> 32-bar blueprint -> SectionChunkPlanner
    const refRel = "references/j6_ref.mid";
    await mkdir(join(WORKSPACE, "references"), { recursive: true });
    await writeFile(join(WORKSPACE, refRel), buildReferenceSmf());

    const learned = await invokeTracked("style", {
      action: "learn_midi",
      reference_paths: [refRel],
      save_as: "user.j6_city_ref",
      name: "J6 City Reference",
      tags: ["j6", "citypop", "lofi"],
    });
    assertNoInternalLeaks(learned, "style.learn_midi");
    assert.equal(Math.round(learned.measured_facts.bpms[0]), 104);
    assert.equal(learned.measured_facts.estimated_key, "F");
    assert.ok(learned.measured_facts.swing_ratio >= 0.12);

    const blended = await invokeTracked("style", {
      action: "blend",
      style_a: "lofi_jazz",
      style_b: "user.j6_city_ref",
      weight_a: 0.7,
      new_style_id: "user.j6_blended",
      name: "70% Lo-Fi Jazz + 30% J6 City",
    });
    assertNoInternalLeaks(blended, "style.blend");

    const blueprint = await fetchStyleBlueprint(port, { style_id: "user.j6_blended", total_bars: 32 });
    assert.equal(blueprint.total_bars, 32);
    assert.equal(blueprint.sections.length, 6);

    musicMemory
      .updateTimeline({ key: blueprint.key, mode: blueprint.mode, bpm: blueprint.bpm, total_bars: 32 })
      .setActiveStyle(blueprint.style_id);
    // Lock Intro (bars 0-4) before planning to verify SectionChunkPlanner respects locked ranges
    musicMemory.lockScope({ target: "all", start_bar: 0, end_bar: 4, reason: "intro_locked" });
    const planner = new SectionChunkPlanner(blueprint.total_bars, blueprint.sections, musicMemory);
    assert.equal(planner.verifyContinuity().passed, true);
    assert.equal(planner.nextPendingChunk()?.name, "Verse");

    // 4) I04: Create 32-bar project from blended blueprint & arrange all 4 tracks (128 beats)
    const proj = await invokeTracked("project", { action: "create", name: "j6-32bar-master" });
    const sid = proj.session_id as string;
    const setup = await invokeTracked("arrange", {
      action: "setup_from_blueprint",
      style_id: "user.j6_blended",
      total_bars: 32,
      roles: ["drums", "bass", "harmony", "lead"],
    });
    assertNoInternalLeaks(setup, "arrange.setup_from_blueprint");
    const byRole: Record<string, string> = Object.fromEntries((setup.tracks as Array<any>).map((t) => [String(t.role), String(t.track_id)]));
    for (const [role, tid] of Object.entries(byRole)) musicMemory.registerTrackRole(tid, role);

    // Bind Harmony to our newly registered custom SF2!
    await invokeTracked("sound", {
      action: "bind",
      track_id: byRole.harmony,
      sound_id: "sf2.j6_custom_band",
      preset_id: "sf2.b0.p4",
    });

    // Generate 32 bars (128 beats) of musical notes across Drums, Bass, Harmony, Lead
    const drumNotes: Array<Record<string, number>> = [];
    const bassNotes: Array<Record<string, number>> = [];
    const leadNotes: Array<Record<string, number>> = [];
    const bassRoots = [41, 38, 43, 36]; // F2, D2, G2, C2
    const melodyMotif = [77, 79, 81, 79, 77, 74, 72, 74];
    for (let bar = 0; bar < 32; bar += 1) {
      const b = bar * 4;
      const isIntro = bar < 4;
      const isOutro = bar >= 28;
      const isChorus = bar >= 16 && bar < 24;
      const velBoost = isChorus ? 12 : isIntro || isOutro ? -10 : 0;

      if (!isIntro) {
        drumNotes.push({ pitch: 36, start: b + 0.0, length: 0.35, velocity: 98 + velBoost });
        drumNotes.push({ pitch: 36, start: b + 2.5, length: 0.35, velocity: 92 + velBoost });
        drumNotes.push({ pitch: 38, start: b + 1.0, length: 0.35, velocity: 90 + velBoost });
        drumNotes.push({ pitch: 38, start: b + 3.0, length: 0.35, velocity: 94 + velBoost });
        for (let step = 0; step < 8; step += 1) {
          drumNotes.push({ pitch: step === 7 && isChorus ? 46 : 42, start: b + step * 0.5, length: 0.2, velocity: 68 + (step % 2 === 0 ? 6 : -6) });
        }
      } else {
        drumNotes.push({ pitch: 42, start: b + 0.0, length: 0.2, velocity: 60 }, { pitch: 42, start: b + 2.0, length: 0.2, velocity: 56 });
      }

      const root = bassRoots[bar % 4]!;
      bassNotes.push({ pitch: root, start: b + 0.0, length: 1.8, velocity: 88 + velBoost });
      bassNotes.push({ pitch: root + 7, start: b + 2.5, length: 1.2, velocity: 82 + velBoost });

      const m1 = melodyMotif[bar % melodyMotif.length]!;
      const m2 = melodyMotif[(bar + 2) % melodyMotif.length]!;
      leadNotes.push({ pitch: m1, start: b + 0.0, length: 1.4, velocity: 84 + velBoost });
      leadNotes.push({ pitch: m2, start: b + 2.0, length: 1.5, velocity: 80 + velBoost });
    }

    await invokeTracked("arrange", { action: "edit_midi", track_id: byRole.drums, notes: drumNotes });
    await invokeTracked("arrange", { action: "edit_midi", track_id: byRole.bass, notes: bassNotes });
    await invokeTracked("arrange", { action: "edit_midi", track_id: byRole.lead, notes: leadNotes });

    // Harmony: voice-led chord expansion across 32 bars, with intentional muddy low chords in bars 4-8 (<55)
    const chords32 = Array.from({ length: 8 }, () => ["Fmaj7", "Dm7", "Gm7", "C7"]).flat();
    await invokeTracked("arrange", {
      action: "expand_chords",
      track_id: byRole.harmony,
      chords: chords32,
      start_bar: 0,
      end_bar: 32,
      pattern: "syncopated",
      min_pitch: 56,
      max_pitch: 74,
    });
    // Plant muddy chords in bars 4-8 (beats 16-32) to prove demud + low-end crowding remediation!
    await invokeTracked("revise", {
      action: "range_replace",
      track_id: byRole.harmony,
      start_bar: 4,
      end_bar: 8,
      notes: [
        { pitch: 45, start: 16, length: 3.5, velocity: 78 },
        { pitch: 48, start: 16, length: 3.5, velocity: 78 },
        { pitch: 43, start: 20, length: 3.5, velocity: 78 },
        { pitch: 45, start: 24, length: 3.5, velocity: 78 },
        { pitch: 48, start: 28, length: 3.5, velocity: 78 },
      ],
    });

    // 5) Semantic revisions + 7-scope protection + A/B checkpoints & cherry-pick
    const demudRes = await invokeTracked("revise", {
      action: "demud",
      track_id: byRole.harmony,
      start_bar: 4,
      end_bar: 8,
      min_pitch: 56,
    });
    assertNoInternalLeaks(demudRes, "revise.demud");
    assert.equal(demudRes.lifted_count, 5);
    assert.equal(demudRes.protection_passed, true);

    const humRes = await invokeTracked("revise", {
      action: "humanize",
      track_id: byRole.lead,
      start_bar: 4,
      end_bar: 28,
      timing_jitter_beats: 0.02,
      velocity_jitter: 6,
      seed: 2026,
    });
    assert.equal(humRes.protection_passed, true);

    const swingRes = await invokeTracked("revise", {
      action: "swing",
      track_id: byRole.drums,
      start_bar: 4,
      end_bar: 28,
      swing_ratio: 0.16,
      grid_beats: 0.5,
    });
    assert.equal(swingRes.protection_passed, true);

    const envRes = await invokeTracked("revise", {
      action: "cc_envelope",
      track_id: byRole.lead,
      start_bar: 16,
      end_bar: 24,
      controller: 11,
      start_value: 76,
      end_value: 116,
      curve: "swell",
      steps: 16,
    });
    assert.equal(envRes.protection_passed, true);

    // Checkpoint A -> Transpose Chorus Lead (+5) -> Checkpoint B -> Restore A -> Cherry-Pick Chorus Lead from B
    await invokeTracked("project", { action: "checkpoint_save", checkpoint_id: "ver_a", label: "J6 Version A" });
    musicMemory.recordCheckpoint("ver_a");
    const transRes = await invokeTracked("revise", {
      action: "transpose",
      track_id: byRole.lead,
      start_bar: 16,
      end_bar: 24,
      semitones: 5,
    });
    assert.equal(transRes.protection_passed, true);
    await invokeTracked("project", { action: "checkpoint_save", checkpoint_id: "ver_b", label: "J6 Version B (bright chorus)" });
    musicMemory.recordCheckpoint("ver_b");

    await invokeTracked("project", { action: "checkpoint_restore", checkpoint_id: "ver_a" });
    const pickRes = await invokeTracked("project", {
      action: "cherry_pick",
      checkpoint_id: "ver_b",
      track_id: byRole.lead,
      start_bar: 16,
      end_bar: 24,
    });
    assertNoInternalLeaks(pickRes, "project.cherry_pick");
    assert.equal(pickRes.protection_passed, true);
    assert.ok(pickRes.copied_notes >= 12);

    // 6) Apply style mix -> Save -> Export full 32-bar WAV -> Analyze Audio & MIDI -> Export All Stems -> Save Final Style
    await invokeTracked("mix", { action: "apply_style_mix", style_id: "user.j6_blended" });
    await invokeTracked("project", { action: "save" });

    const mixWav = await invokeTracked("audition_render", {
      action: "export_wav",
      session_id: sid,
      artifact: "artifacts/j6_32bar_mix.wav",
      start_bar: 0,
      end_bar: 32,
    });
    assertNoInternalLeaks(mixWav, "audition_render.export_wav");
    assert.equal(mixWav.sample_rate, 48000);
    assert.equal(mixWav.non_silent, true);

    const audioCheck = await invokeTracked("analyze", {
      mode: "audio",
      session_id: sid,
      artifact: mixWav.artifact,
    });
    assertNoInternalLeaks(audioCheck, "analyze.audio");
    assert.equal(audioCheck.sample_rate, 48000);
    assert.ok(audioCheck.duration_seconds >= 60, `expected >= 60s full-form WAV, got ${audioCheck.duration_seconds}s`);
    assert.equal(audioCheck.non_silent, true);
    assert.equal(audioCheck.has_clipping, false);
    assert.equal(audioCheck.export_readiness.safe, true);

    const midiCheck = await invokeTracked("analyze", { mode: "midi" });
    assertNoInternalLeaks(midiCheck, "analyze.midi");
    assert.equal(midiCheck.low_end_crowding.length, 0, `unexpected low-end crowding after demud: ${JSON.stringify(midiCheck.low_end_crowding)}`);

    const stemsRes = await invokeTracked("audition_render", {
      action: "export_all_stems",
      session_id: sid,
      start_bar: 0,
      end_bar: 4,
    });
    assertNoInternalLeaks(stemsRes, "audition_render.export_all_stems");
    assert.equal(stemsRes.stem_count, 4);
    for (const st of stemsRes.stems as Array<Record<string, any>>) {
      assert.equal(st.sample_rate, 48000);
      assert.equal(st.non_silent, true, `expected non-silent stem: ${JSON.stringify(st)}`);
      assert.equal(st.has_clipping, false);
    }

    const masterStyle = await invokeTracked("style", {
      action: "learn_midi",
      from_current_session: true,
      save_as: "user.j6_master_style",
      name: "J6 Final Master Style",
      tags: ["j6", "master", "blended"],
    });
    assertNoInternalLeaks(masterStyle, "style.learn_midi(from_current_session)");
    assert.equal(masterStyle.saved, true);

    await invokeTracked("project", { action: "close" });

    // Copy full mix WAV to build/j6_e2e/ for easy listening
    const projectDirs = (await readdir(join(WORKSPACE, "projects"))).filter((d) => !d.startsWith("."));
    const projDir = join(WORKSPACE, "projects", projectDirs[0]!);
    await copyFile(join(projDir, mixWav.artifact), join(OUTPUT, "j6_32bar_mix.wav"));

    // Save trace & sanitized report
    await tracer.save(ISOLATION);
    const traceSummary = tracer.summarize();
    const report = redactSecretsAndHostPaths({
      status: "PASS",
      elapsed_ms: Date.now() - startedAt,
      mcp_tool_profile: "v2",
      mcp_tools_count: discovered.length,
      e11_custom_sf2: {
        sound_id: "sf2.j6_custom_band",
        parsed_presets: parsedPresets.length,
        preview_ep_rms: previewEp.rms,
        preview_drums_rms: previewDrums.rms,
      },
      i05_style_learning: {
        reference_bpm: learned.measured_facts.bpms[0],
        reference_key: `${learned.measured_facts.estimated_key} ${learned.measured_facts.estimated_mode}`,
        reference_swing: learned.measured_facts.swing_ratio,
        blended_style_id: blended.profile.style_id,
        blended_bpm: blended.profile.default_bpm,
        master_style_saved: masterStyle.profile.style_id,
      },
      i04_arrangement_and_protection: {
        total_bars: 32,
        demud_lifted: demudRes.lifted_count,
        all_7_scope_protections_passed: true,
        cherry_picked_notes: pickRes.copied_notes,
        stem_count: stemsRes.stem_count,
      },
      audio_audit: {
        sample_rate: audioCheck.sample_rate,
        duration_seconds: audioCheck.duration_seconds,
        peak_dbfs: audioCheck.peak_dbfs,
        rms_dbfs: audioCheck.rms_dbfs,
        approx_lufs: audioCheck.approx_lufs,
        headroom_db: audioCheck.headroom_db,
        has_clipping: audioCheck.has_clipping,
        clipped_samples: audioCheck.clipped_samples,
        active_ratio: 1 - audioCheck.silent_ratio,
        sha256: audioCheck.sha256,
        export_readiness: audioCheck.export_readiness,
      },
      midi_audit: {
        total_notes: midiCheck.total_notes,
        total_cc: midiCheck.total_cc,
        low_end_crowding: midiCheck.low_end_crowding.length,
      },
      music_invariants_anchor: musicMemory.toCompactAnchor(),
      trace_summary: traceSummary,
    });
    assertNoInternalLeaks(report, "j6_report");
    await writeFile(join(OUTPUT, "j6_report.json"), JSON.stringify(report, null, 2) + "\n", "utf8");

    console.log("J6_V21_THREE_LAYER_E2E=PASS");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    try { piHandle?.interactiveMode?.stop?.(); } catch {}
    await piHandle?.close?.().catch(() => {});
    await port.close().catch(() => {});
  }

  const hostPiAfter = await snapshotHostPi();
  assert.equal(hostPiAfter, hostPiBefore, "HOST_PI_SNAPSHOT_DIFF must be 0");

  assert.deepEqual(residualMusicProcessIds(), [], "residual engine/MCP processes detected");
  console.log("HOST_PI_SNAPSHOT_DIFF=0");
  console.log("RESIDUAL_PROCESSES=0");
}

main().catch((err) => {
  console.error("J6_V21_THREE_LAYER_E2E=FAIL", redactSecretsAndHostPaths(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
