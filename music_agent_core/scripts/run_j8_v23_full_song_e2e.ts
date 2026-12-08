/**
 * J8 Real Three-Layer V2.3 Full-Song Acceptance E2E:
 *   J8-A (Deterministic 48-bar Three-Layer Gate, <= 180s):
 *     Style x Form orthogonal 48-bar blueprint (lofi_jazz x jazz_aaba)
 *     -> FullSongStateMachine (Anchor-First: head_a1 -> intro -> copy_section head_a2/head_a3 -> bridge_b -> solo_chorus -> outro)
 *     -> Idempotent apply_transition (drum_fill x2 idempotent_hit, cymbal_crash, turnaround_bass, cc11_fade)
 *     -> Real engine 48-bar WAV export + music_analyze(mode="audio") + music_analyze(mode="form_audit")
 *     -> Section /lock guard (blocks locked head_a1 target, allows reading head_a1 source) + Bridge localized revision.
 *
 *   J8-B (Optional Real ww.env Live-LLM 48-Bar Full-Song Run via --live-llm or J8_LIVE_LLM=1):
 *     Real LLM on lean 10-tool V2.3 surface composing a 48-bar song using form/copy_section/apply_transition/form_audit.
 */
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import {
  MCP_V2_TOOL_NAMES,
  McpCapabilityPort,
  StdioMcpClient,
} from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { FullSongStateMachine, fetchStyleBlueprint } from "../packages/music-domain/src/section-planner.ts";
import { checkLockedScopeViolation, syncMusicMemoryFromResult } from "../packages/pi-core/src/v2-tools-contract.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J8_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j8-e2e"));
const WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J8_OUTPUT_ROOT ?? join(ROOT, "build", "j8_e2e"));
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";
const WW_ENV = process.env.J8_WW_ENV ?? "/home/master/data/api/ww.env";
const RUN_LIVE_LLM = process.argv.includes("--live-llm") || process.env.J8_LIVE_LLM === "1";

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        lines.push(`D:${target}:${st.mtimeMs}`);
        for (const entry of (await readdir(target)).sort()) await walk(join(target, entry));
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

async function runJ8ADeterministic(): Promise<Record<string, unknown>> {
  const t0 = Date.now();
  await rm(ISOLATION, { recursive: true, force: true });
  await mkdir(WORKSPACE, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  await mkdir(OUTPUT, { recursive: true });

  const mcp = new StdioMcpClient({
    cwd: INTEGRATION,
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    defaultDeadlineMs: 120_000,
    env: {
      PATH: "/usr/bin:/bin",
      ...ENGINE_ENV,
      WORKSPACE,
      HME_AUDIO_BACKEND: "dummy",
      MUSIC_MCP_TOOL_PROFILE: "v2",
    },
    toolProfile: "v2",
  });

  try {
    const tools = await mcp.connect();
    assert.equal(tools.length, MCP_V2_TOOL_NAMES.length, `expected 10 v2 tools, got ${tools.length}`);
    const port = new McpCapabilityPort(mcp);
    const memory = new MusicInvariantsMemory();
    const sm = new FullSongStateMachine();

    const invoke = async (operation: any, input: Record<string, unknown>, label: string) => {
      const res = await port.invoke({ operation, operation_id: `j8a:${label}:${Date.now()}`, input });
      assert.equal(res.status, "succeeded", `${label} failed: ${res.error_code ?? res.summary}`);
      assertNoInternalLeaks(res.result, label);
      if (res.result && typeof res.result === "object") {
        syncMusicMemoryFromResult(memory, res.result as Record<string, unknown>);
      }
      return (res.result ?? {}) as Record<string, any>;
    };

    // 1) Discover forms & create project
    const formList = await invoke("style", { action: "form_list" }, "form_list");
    assert.ok(formList.count >= 6, "expected >= 6 built-in forms");

    const proj = await invoke("project", { action: "create", name: "j8a-full-song-48bar" }, "create_project");

    // 2) Setup 48-bar orthogonal Style x Form (lofi_jazz x jazz_aaba @ 112 BPM)
    const bp = await fetchStyleBlueprint(port, {
      style_id: "lofi_jazz",
      form_id: "jazz_aaba",
      total_bars: 48,
      bpm: 112,
      key: "F",
    });
    assert.equal(bp.form_id, "jazz_aaba");
    assert.equal(bp.total_bars, 48);
    assert.equal(bp.anchor_section_id, "head_a1");
    sm.onBlueprintLoaded(bp, memory);
    assert.equal(sm.currentStage, "blueprint_loaded");

    const setup = await invoke(
      "arrange",
      {
        action: "setup_from_blueprint",
        style_id: "lofi_jazz",
        form_id: "jazz_aaba",
        total_bars: 48,
        bpm: 112,
        key: "F",
        roles: ["drums", "bass", "harmony", "strings", "lead"],
      },
      "setup_from_blueprint",
    );
    const byRole = Object.fromEntries((setup.tracks as any[]).map((t) => [t.role, t.track_id]));

    // 3) Anchor-First: draft Head A1 (bars 4..12) first and record core motif
    const rec1 = sm.currentPlanner!.nextRecommendedChunk("anchor_first");
    assert.equal(rec1?.chunk.id, "head_a1");
    assert.equal(rec1?.recommended_action, "compose_anchor");

    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.harmony,
        chords: ["Fmaj7", "Dm7", "Gm7", "C7", "Am7", "Dm7", "Gm7", "C9"],
        start_bar: 4,
        end_bar: 12,
        pattern: "syncopated",
        velocity: 78,
      },
      "head_a1_harmony",
    );
    // Add overhanging piano note + CC64 sustain in Head A1 to test copy_section clipping & closure
    await invoke(
      "arrange",
      {
        action: "edit_midi",
        track_id: byRole.harmony,
        notes: [{ pitch: 65, start: 46.5, length: 2.5, velocity: 74, channel: 0 }],
        cc: [{ controller: 64, beat: 16, value: 127, channel: 0 }],
      },
      "head_a1_harmony_sustain",
    );

    const headBassNotes = [41, 38, 43, 36, 45, 38, 43, 36].flatMap((root, i) => {
      const b = (4 + i) * 4;
      return [
        { pitch: root, start: b, length: 1.8, velocity: 88, channel: 0 },
        { pitch: root + 7, start: b + 2, length: 1.7, velocity: 84, channel: 0 },
      ];
    });
    const headDrumNotes = Array.from({ length: 8 }, (_, i) => {
      const b = (4 + i) * 4;
      return [
        { pitch: 36, start: b, length: 0.3, velocity: 94, channel: 9 },
        { pitch: 38, start: b + 1, length: 0.3, velocity: 86, channel: 9 },
        { pitch: 36, start: b + 2.5, length: 0.3, velocity: 90, channel: 9 },
        { pitch: 38, start: b + 3, length: 0.3, velocity: 88, channel: 9 },
        { pitch: 42, start: b + 0.5, length: 0.2, velocity: 68, channel: 9 },
        { pitch: 42, start: b + 1.5, length: 0.2, velocity: 66, channel: 9 },
        { pitch: 42, start: b + 2.5, length: 0.2, velocity: 68, channel: 9 },
        { pitch: 42, start: b + 3.5, length: 0.2, velocity: 66, channel: 9 },
      ];
    }).flat();
    const headLeadNotes = Array.from({ length: 8 }, (_, i) => {
      const b = (4 + i) * 4;
      const motif = [77, 76, 72, 74];
      return [
        { pitch: motif[i % 4]!, start: b + 0.5, length: 1.2, velocity: 86, channel: 0 },
        { pitch: motif[(i + 1) % 4]!, start: b + 2.0, length: 1.4, velocity: 90, channel: 0 },
      ];
    }).flat();

    await invoke("arrange", { action: "edit_midi", track_id: byRole.bass, notes: headBassNotes }, "head_a1_bass");
    await invoke("arrange", { action: "edit_midi", track_id: byRole.drums, notes: headDrumNotes }, "head_a1_drums");
    await invoke("arrange", { action: "edit_midi", track_id: byRole.lead, notes: headLeadNotes }, "head_a1_lead");
    memory.upsertMotif({ motif_id: "head_motif", section_id: "head_a1", role: "lead", summary: "F5-E5-C5-D5 swung 2-bar jazz head" });
    sm.onSectionEdited("head_a1", { memory });
    assert.equal(sm.currentStage, "anchor_drafted");

    // 4) Sparse Intro (bars 0..4: harmony + bass only -> creates instrumentation contrast!)
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.harmony,
        chords: ["Fmaj7", "Dm7", "Gm7", "C7"],
        start_bar: 0,
        end_bar: 4,
        pattern: "block",
        velocity: 58,
      },
      "intro_harmony",
    );
    await invoke(
      "arrange",
      {
        action: "edit_midi",
        track_id: byRole.bass,
        notes: [41, 38, 43, 36].map((p, i) => ({ pitch: p, start: i * 4, length: 3.2, velocity: 64, channel: 0 })),
      },
      "intro_bass",
    );
    sm.onSectionEdited("intro", { memory });

    // 5) Copy Head A1 -> Head A2 (bars 12..20) & Head A3 (bars 28..36) with variation via copy_section
    const copyA2 = await invoke(
      "arrange",
      {
        action: "copy_section",
        src_start_bar: 4,
        src_end_bar: 12,
        dst_start_bar: 12,
        velocity_scale: 1.06,
      },
      "copy_head_a2",
    );
    assert.ok(copyA2.copied_notes > 40);
    assert.ok(copyA2.clipped_overhang_count >= 1, "expected overhanging harmony note clipped");
    assert.ok((copyA2.sustain_closed_tracks as string[]).includes(byRole.harmony));
    sm.onSectionEdited("head_a2", { memory });

    // Bridge B (bars 20..28): richer harmony + strings enter + higher velocity
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.harmony,
        chords: ["Bbmaj7", "Bbmin7", "Am7", "D7", "Gm7", "C7", "Fmaj7", "C7"],
        start_bar: 20,
        end_bar: 28,
        pattern: "arpeggio",
        velocity: 92,
      },
      "bridge_harmony",
    );
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.strings,
        chords: ["Bbmaj7", "Am7", "Gm7", "C7"],
        start_bar: 20,
        end_bar: 28,
        pattern: "block",
        velocity: 84,
      },
      "bridge_strings",
    );
    await invoke(
      "arrange",
      {
        action: "copy_section",
        src_start_bar: 4,
        src_end_bar: 12,
        dst_start_bar: 20,
        track_ids: [byRole.drums, byRole.bass],
        velocity_scale: 1.05,
      },
      "bridge_rhythm",
    );
    sm.onSectionEdited("bridge_b", { memory });

    const copyA3 = await invoke(
      "arrange",
      {
        action: "copy_section",
        src_start_bar: 4,
        src_end_bar: 12,
        dst_start_bar: 28,
        velocity_scale: 1.12,
        double_octave_roles: ["lead"],
      },
      "copy_head_a3",
    );
    assert.ok(copyA3.copied_notes > copyA2.copied_notes, "expected double_octave_roles lead to add notes");
    sm.onSectionEdited("head_a3", { memory });

    // Solo Chorus (bars 36..44): climax with all 5 tracks active + high velocity
    await invoke(
      "arrange",
      {
        action: "copy_section",
        src_start_bar: 28,
        src_end_bar: 36,
        dst_start_bar: 36,
        velocity_scale: 1.15,
      },
      "solo_base",
    );
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.strings,
        chords: ["Fmaj7", "Dm7", "Gm7", "C9"],
        start_bar: 36,
        end_bar: 44,
        pattern: "block",
        velocity: 96,
      },
      "solo_strings",
    );
    sm.onSectionEdited("solo_chorus", { memory });

    // Outro (bars 44..48): thin to harmony + strings only
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.harmony,
        chords: ["Gm7", "C9", "Fmaj7", "Fmaj7"],
        start_bar: 44,
        end_bar: 48,
        pattern: "block",
        velocity: 54,
      },
      "outro_harmony",
    );
    await invoke(
      "arrange",
      {
        action: "expand_chords",
        track_id: byRole.strings,
        chords: ["Fmaj7", "Fmaj7"],
        start_bar: 44,
        end_bar: 48,
        pattern: "block",
        velocity: 50,
      },
      "outro_strings",
    );
    sm.onSectionEdited("outro", { memory });

    // 6) Apply boundary transitions + verify idempotency
    const tr1 = await invoke(
      "arrange",
      { action: "apply_transition", boundary_bar: 4, kind: "turnaround_bass", target_root_pitch: 41, seed: 11 },
      "tr_intro_to_a1",
    );
    const tr1Again = await invoke(
      "arrange",
      { action: "apply_transition", boundary_bar: 4, kind: "turnaround_bass", target_root_pitch: 41, seed: 11 },
      "tr_intro_to_a1_repeat",
    );
    assert.equal(tr1Again.idempotent_hit, true, "repeat transition must hit idempotency cache");
    assert.equal(tr1Again.transition_id, tr1.transition_id);

    await invoke("arrange", { action: "apply_transition", boundary_bar: 20, kind: "drum_fill", seed: 22 }, "tr_a2_to_bridge");
    await invoke("arrange", { action: "apply_transition", boundary_bar: 36, kind: "drum_fill", seed: 33 }, "tr_a3_to_solo");
    await invoke("arrange", { action: "apply_transition", boundary_bar: 36, kind: "cymbal_crash" }, "tr_solo_crash");
    await invoke("arrange", { action: "apply_transition", boundary_bar: 44, kind: "cc11_fade", transition_bars: 1 }, "tr_solo_to_outro");
    await invoke("arrange", { action: "apply_transition", boundary_bar: 48, kind: "cc11_fade", transition_bars: 2 }, "tr_outro_fade");
    sm.onTransitionApplied(memory);
    assert.equal(sm.currentStage, "form_audit_required");

    await invoke("mix", { action: "apply_style_mix", style_id: "lofi_jazz" }, "apply_style_mix");
    await invoke("project", { action: "save" }, "save_project");

    // 7) Export full 48-bar WAV and run objective audio + form_audit checks
    const wavRel = "artifacts/j8a_48bar_full_song.wav";
    const exported = await invoke(
      "audition_render",
      { action: "export_wav", session_id: proj.session_id, artifact: wavRel, start_bar: 0, end_bar: 48 },
      "export_48bar_wav",
    );
    assert.equal(exported.non_silent, true);

    const audioAudit = await invoke("analyze", { mode: "audio", artifact: wavRel }, "audio_audit");
    assert.equal(audioAudit.non_silent, true);
    assert.equal(audioAudit.has_clipping, false);
    assert.equal(audioAudit.export_readiness.safe, true);
    assert.ok(audioAudit.duration_seconds >= 95, `expected ~102.8s 48-bar WAV, got ${audioAudit.duration_seconds}`);

    const formAudit = await invoke(
      "analyze",
      {
        mode: "form_audit",
        artifact: wavRel,
        // Arrangement edits advance the revision beyond the cached blueprint.
        sections: bp.sections,
        export_meta: { bpm: 112, numerator: 4, denominator: 4, tail_exclude_seconds: 0.35 },
      },
      "form_audit",
    );
    assert.equal(formAudit.wav_analyzed, true);
    assert.equal(formAudit.section_count, 7);
    assert.ok(formAudit.macro_metrics.instrumentation_change_count >= 2, "expected instrumentation entrances/exits");
    assert.ok(!formAudit.flag_codes.includes("flat_energy_curve"), `unexpected flat_energy_curve: ${formAudit.flag_codes}`);
    assert.ok(!formAudit.flag_codes.includes("static_instrumentation"), `unexpected static_instrumentation: ${formAudit.flag_codes}`);
    assert.ok(!formAudit.flag_codes.includes("monotonous_loop_copy"), `unexpected monotonous_loop_copy: ${formAudit.flag_codes}`);
    sm.onFormAudited(formAudit.flag_codes, memory);

    // 8) Lock Head A1 & prove lock enforcement allows copy FROM Head A1 while blocking write INTO Head A1 + revise Bridge B
    const lock = memory.lockSection("head_a1", "user_confirmed_head");
    assert.ok(lock);
    assert.equal(
      checkLockedScopeViolation(memory, "music_arrange", { action: "copy_section", src_start_bar: 4, src_end_bar: 12, dst_start_bar: 20 }),
      undefined,
    );
    assert.equal(
      checkLockedScopeViolation(memory, "music_arrange", { action: "copy_section", src_start_bar: 20, src_end_bar: 28, dst_start_bar: 4 })?.blocked,
      true,
    );
    await invoke(
      "revise",
      { action: "humanize", track_id: byRole.harmony, start_bar: 20, end_bar: 28, timing_jitter_beats: 0.02, velocity_jitter: 6, seed: 9 },
      "revise_bridge_humanize",
    );

    // Copy deliverable WAV to build/j8_e2e for easy human audition
    const srcWav = join(WORKSPACE, "projects");
    const findWav = async (dir: string): Promise<string | undefined> => {
      if (!existsSync(dir)) return undefined;
      for (const e of await readdir(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
          const hit = await findWav(p);
          if (hit) return hit;
        } else if (e.name === "j8a_48bar_full_song.wav") return p;
      }
      return undefined;
    };
    const foundWav = await findWav(srcWav);
    const deliverable = "j8a_48bar_full_song.wav";
    assert.ok(foundWav, "expected a rendered 48-bar WAV");
    await copyFile(foundWav, join(OUTPUT, deliverable));

    await invoke("project", { action: "close" }, "close_project");
    const elapsedMs = Date.now() - t0;
    assert.ok(elapsedMs <= 180_000, `J8-A exceeded 180s budget: ${elapsedMs}ms`);

    return {
      status: "PASS",
      elapsed_ms: elapsedMs,
      total_bars: 48,
      sample_rate: audioAudit.sample_rate,
      duration_seconds: audioAudit.duration_seconds,
      peak_dbfs: audioAudit.peak_dbfs,
      rms_dbfs: audioAudit.rms_dbfs,
      has_clipping: audioAudit.has_clipping,
      clipped_samples: audioAudit.clipped_samples,
      active_ratio: 1 - audioAudit.silent_ratio,
      sha256: audioAudit.sha256,
      instrumentation_change_count: formAudit.macro_metrics.instrumentation_change_count,
      energy_curve_std: formAudit.macro_metrics.energy_curve_std,
      form_audit_flags: formAudit.flag_codes,
      deliverable,
    };
  } finally {
    await mcp.close();
  }
}

async function runJ8BLiveLlm(): Promise<Record<string, unknown>> {
  const text = await readFile(WW_ENV, "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (m) values[m[1]!] = m[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) {
    throw new Error("ww.env missing API credentials for J8-B");
  }
  const isoB = join(ISOLATION, "j8b-live");
  const wsB = join(isoB, "integration-workspace");
  await rm(isoB, { recursive: true, force: true });
  await mkdir(wsB, { recursive: true });
  await configureIsolatedPiEnvironment(isoB);

  const mcp = new StdioMcpClient({
    cwd: INTEGRATION,
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    defaultDeadlineMs: 120_000,
    env: {
      PATH: "/usr/bin:/bin",
      ...ENGINE_ENV,
      WORKSPACE: wsB,
      HME_AUDIO_BACKEND: "dummy",
      MUSIC_MCP_TOOL_PROFILE: "v2",
    },
    toolProfile: "v2",
  });

  const eventLog = await TaskEventLog.open({ directory: join(isoB, "events"), taskId: "j8b-live", sessionId: "s1", branchId: "b1" });
  const runtime = await RuntimeEngine.create("j8b-live", "s1", "b1", eventLog);
  const memory = new MusicInvariantsMemory();
  const tracer = new ExecutionTracer("j8b-live");
  const t0 = Date.now();

  try {
    await mcp.connect();
    const port = new McpCapabilityPort(mcp);
    const piHandle = await createRealPiSession(isoB, runtime, {
      providerId: values.API_PROVIDER ?? "ww",
      modelId: values.API_MODEL,
      baseUrl: new URL(values.API_BASE_URL).toString().replace(/\/$/u, ""),
      apiKey: values.API_KEY,
      api: (values.API_PROTOCOL ?? "openai-completions").toLowerCase().includes("responses")
        ? "openai-responses"
        : "openai-completions",
      capabilityPort: port,
      toolProfile: "v2",
      musicMemory: memory,
      tracer,
      autoSettle: false,
    });

    try {
      const prompt = [
        "Compose a complete 48-bar Jazz Hip-Hop full song using ONLY the 10 music_* tools.",
        "Follow this exact V2.3 full-song workflow cleanly and concisely (use music_batch where helpful):",
        "1. Create project 'j8b-jazz-hiphop', then call music_arrange(action='setup_from_blueprint', style_id='lofi_jazz', form_id='jazz_aaba', total_bars=48, bpm=108, key='F', roles=['drums','bass','harmony','lead']).",
        "2. Draft Head A1 (bars 4-12) first with expand_chords on Harmony + concise groove notes on Drums, Bass, and Lead.",
        "3. Draft a sparse Intro (bars 0-4) with Harmony only (no drums/lead for instrumentation contrast).",
        "4. Use music_arrange(action='copy_section') to copy Head A1 (bars 4-12) to Head A2 (bars 12-20, velocity_scale=1.06) and Head A3 (bars 28-36, velocity_scale=1.12, double_octave_roles=['lead']).",
        "5. Draft Bridge B (bars 20-28), Solo Chorus (bars 36-44, copy from 28-36 with velocity_scale=1.15), and sparse Outro (bars 44-48, Harmony only).",
        "6. Call music_arrange(action='apply_transition') at least twice (e.g., drum_fill at bar 20 and cc11_fade at bar 48).",
        "7. Apply style mix, save project, export full 48-bar WAV to 'artifacts/j8b_full_song.wav' (start_bar=0, end_bar=48).",
        "8. Run music_analyze(mode='audio', artifact='artifacts/j8b_full_song.wav') AND music_analyze(mode='form_audit', artifact='artifacts/j8b_full_song.wav'), then summarize the metrics concisely.",
      ].join("\n");

      let deadlineTimer: NodeJS.Timeout | undefined;
      const probe = await Promise.race([
        piHandle.exercise(prompt),
        new Promise<never>((_, rej) => {
          deadlineTimer = setTimeout(() => rej(new Error("j8b_timeout_600s")), 600_000);
        }),
      ]).finally(() => {
        if (deadlineTimer) clearTimeout(deadlineTimer);
      });
      const summary = tracer.summarize();
      return {
        status: "PASS",
        elapsed_ms: Date.now() - t0,
        input_tokens: probe.input_tokens,
        output_tokens: probe.output_tokens,
        tool_calls: summary.tool_calls,
        active_form_id: memory.snapshot().active_form_id,
        song_stage: memory.snapshot().song_stage,
      };
    } finally {
      await piHandle.close();
    }
  } finally {
    await runtime.flush();
    await eventLog.close();
    await mcp.close();
  }
}

async function main() {
  const hostBefore = await snapshotHostPi();
  const j8a = await runJ8ADeterministic();
  const j8b = RUN_LIVE_LLM ? await runJ8BLiveLlm() : { status: "SKIPPED (pass --live-llm to run)" };
  const hostAfter = await snapshotHostPi();
  assert.equal(hostBefore, hostAfter, "HOST_PI_SNAPSHOT_DIFF != 0!");

  assert.deepEqual(residualMusicProcessIds(), [], "residual engine/MCP processes detected");
  const report = { j8a, j8b, host_pi_snapshot_diff: 0, residual_processes: 0 };
  await writeFile(join(OUTPUT, "j8_report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  console.log(JSON.stringify(report, null, 2));
  console.log("HOST_PI_SNAPSHOT_DIFF=0");
  console.log("RESIDUAL_PROCESSES=0");
  console.log("J8_V23_FULL_SONG_E2E=PASS");
}

main().catch((err) => {
  console.error("J8_V23_FULL_SONG_E2E=FAIL", redactSecretsAndHostPaths(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
