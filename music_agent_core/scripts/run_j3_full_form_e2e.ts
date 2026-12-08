/**
 * J3 Real Three-Layer Full-Form (32-Bar) Composition + Analysis Self-Check & Auto-Fix E2E.
 * Runs real isolated Pi (with A10 + A09 + 18 MCP tools) + real music_integration@f885c09 + real Ardour 9.10 + ww model.
 */
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { buildLongFormPlan, evaluateArrangementHeuristics, evaluateTechnicalSelfCheck } from "../packages/music-domain/src/index.ts";
import { createRealPiSession, MUSIC_TOOL_NAMES } from "../packages/pi-core/src/real-pi.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine, type ProofObligation } from "../packages/runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

const ROOT = resolve(process.cwd());
const ISOLATION = resolve(process.env.J3_ISOLATION_ROOT ?? join(ROOT, "build", "isolation", "j3-e2e"));
const INTEGRATION_WORKSPACE = join(ISOLATION, "integration-workspace");
const OUTPUT = resolve(process.env.J3_OUTPUT_ROOT ?? join(ROOT, "build", "j3_e2e"));
const EVENT_DIR = join(ISOLATION, "events");
const WW_ENV = process.env.J3_WW_ENV ?? "/home/master/data/api/ww.env";
const STEP_TIMEOUT_MS = Number(process.env.J3_STEP_TIMEOUT_MS ?? 360_000);
const ENGINE_ENV = musicEngineEnv();
const INTEGRATION = "/home/master/data/workspace/projects/msater_music/music_integration";

type Profile = { provider_id: string; model_id: string; base_url: string; api_key: string; api: string };

async function loadProfile(): Promise<Profile> {
  const text = await readFile(WW_ENV, "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, "");
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) throw new Error("ww.env missing API fields");
  const protocol = (values.API_PROTOCOL ?? "openai-completions").toLowerCase();
  return {
    provider_id: values.API_PROVIDER ?? "ww",
    model_id: values.API_MODEL,
    base_url: new URL(values.API_BASE_URL).toString().replace(/\/$/u, ""),
    api_key: values.API_KEY,
    api: protocol === "responses" || protocol === "openai-responses" ? "openai-responses" : "openai-completions",
  };
}

async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function findFiles(rootDir: string, predicate: (p: string) => boolean): Promise<string[]> {
  if (!existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (predicate(p)) found.push(p);
    }
  };
  await walk(rootDir);
  return found.sort();
}

async function snapshotHostPi(): Promise<string> {
  const targets = ["/home/master/.local/bin/pi", "/home/master/data/apps/ai/agent/pi", "/home/master/.pi"];
  const lines: string[] = [];
  const walk = async (target: string): Promise<void> => {
    try {
      const st = statSync(target);
      if (st.isDirectory()) {
        for (const entry of (await readdir(target)).sort()) await walk(join(target, entry));
      } else lines.push(`${target}:${st.size}:${Math.trunc(st.mtimeMs)}`);
    } catch { lines.push(`${target}:MISSING`); }
  };
  for (const t of targets) await walk(t);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

async function countWritableReferencePiFiles(): Promise<number> {
  const refPi = resolve(ROOT, "..", "reference", "pi");
  if (!existsSync(refPi)) return 0;
  let writable = 0;
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) await walk(p);
      else if (entry.isFile() && (statSync(p).mode & 0o222) !== 0) writable += 1;
    }
  };
  await walk(refPi);
  return writable;
}

async function main(): Promise<void> {
  const hostBefore = await snapshotHostPi();
  const profile = await loadProfile();
  const plan = buildLongFormPlan({ totalBars: 32, style: "pop_ballad", key: "C", bpm: 120, roles: ["drums", "bass", "harmony", "lead"] });
  const heuristics = evaluateArrangementHeuristics(plan);

  await rm(ISOLATION, { recursive: true, force: true });
  await rm(OUTPUT, { recursive: true, force: true });
  await mkdir(INTEGRATION_WORKSPACE, { recursive: true });
  await configureIsolatedPiEnvironment(ISOLATION);
  await mkdir(EVENT_DIR, { recursive: true });
  await mkdir(OUTPUT, { recursive: true });

  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION,
    env: { PATH: "/usr/bin:/bin", ...ENGINE_ENV, WORKSPACE: INTEGRATION_WORKSPACE, HME_AUDIO_BACKEND: "dummy" },
    defaultDeadlineMs: 180_000,
  });
  const tools = await client.connect();
  assert.equal(tools.length, MUSIC_TOOL_NAMES.length, `expected ${MUSIC_TOOL_NAMES.length} tools, got ${tools.length}`);
  const port = new McpCapabilityPort(client);
  const log = await TaskEventLog.open({ directory: EVENT_DIR, taskId: "j3-full-form", sessionId: "j3-session", branchId: "main" });
  const runtime = await RuntimeEngine.create("j3-full-form", "j3-session", "main", log, {
    maxRemediation: 1,
    maxSteps: 512,
    allowedTools: ["music.*"],
    taskType: "orchestration",
  });
  let proof: ProofObligation = { id: "j3-init", description: "live MCP ready", verify: () => true };
  runtime.registerProofObligations([proof]);

  const pi = await createRealPiSession(ISOLATION, runtime, {
    providerId: profile.provider_id,
    modelId: profile.model_id,
    baseUrl: profile.base_url,
    apiKey: profile.api_key,
    api: profile.api,
    capabilityPort: port,
    autoSettle: false,
    keepRecentToolTurns: 2,
  });

  const copyOut = async (fileName: string): Promise<{ path: string; bytes: number; sha256: string } | undefined> => {
    const matches = await findFiles(INTEGRATION_WORKSPACE, (p) => p.endsWith(fileName));
    if (!matches.length) return undefined;
    const dest = join(OUTPUT, fileName);
    await copyFile(matches[0]!, dest);
    const data = await readFile(dest);
    return { path: relative(ROOT, dest), bytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  };

  try {
    // Round 1: Compose 32-bar 4-track full-form piece + export full mix WAV, Lead stem WAV, and full .mid + analyze!
    const r1Start = Date.now();
    const sectionsText = plan.sections.map((s) => `${s.name} [bars ${s.start_bar}-${s.end_bar}, energy=${s.energy}]`).join("; ");
    const prompt1 = `Round 1 (J3 32-Bar Full-Form Multi-Instrument Composition + Stems + MIDI + Technical Self-Check).
Use ONLY music_* tools and aggressively combine calls with music_batch (each step: {"op":"<tool_name>", ...args}) to finish quickly.
Create a complete 32-bar (128 beats), 120 BPM, 4/4 C-major piece following this exact 6-section form:
${sectionsText}
Follow these register separation rules so there are NO low-end collisions:
- "Drums": sf2.fluidr3_gm / gm.drums_standard (Ch10 Kick=36, Snare=38, HH=42/46, Crash=49) across bars 4..32 (sparse intro or light hat in bars 0..4, full groove in Verse/Chorus, breakdown in Bridge, gentle Outro).
- "Electric Bass": sf2.fluidr3_gm / gm.electric_bass_finger, strictly in MIDI 36..52 (E2..E3) across all 32 bars (root/fifth motion matching I-V-vi-IV / bridge contrast).
- "Electric Piano": sf2.fluidr3_gm / gm.electric_piano, strictly in MIDI 57..72 (A3..C5, NEVER below MIDI 55!) with CC64 sustain pedal events across all 32 bars, clear breathing rests between sections.
- "Flute Lead": sf2.fluidr3_gm / gm.flute, strictly in MIDI 72..86 (C5..D6, well above Electric Piano) with phrasing velocity dynamics and CC11 expression events, soaring climax in Chorus (bars 16..24).
Use music_batch:
1) Batch 1: music_create_project(name="j3-32bar-song"), music_set_timeline(bpm=120,numerator=4,denominator=4), and 4 music_create_track calls.
2) Batch 2: 4 music_bind_sound calls + 4 music_midi_edit calls covering all 32 bars (beats 0..128) + 4 music_mix_update calls (Drums -8dB pan 0, Bass -7dB pan 0, Electric Piano -11dB pan -0.25, Flute Lead -8dB pan 0.15).
3) Batch 3: music_save_verify, music_export_artifact(artifact="artifacts/j3_v1.wav", format="wav", start_bar=0, end_bar=32), music_export_artifact(artifact="artifacts/j3_lead_stem.wav", format="stem", track_id=<Flute Lead track_id>, start_bar=0, end_bar=32), music_export_artifact(artifact="artifacts/j3_full.mid", format="midi"), then music_analyze_audio(artifact="artifacts/j3_v1.wav") and music_analyze_midi().
Stop right after both analyses succeed.`;

    await withDeadline(pi.exercise(prompt1), STEP_TIMEOUT_MS, "j3_round1_timeout");
    const r1Ms = Date.now() - r1Start;

    const summary1 = (await port.invoke({ operation: "session_summary", operation_id: "j3:r1:summary", input: { include_notes: false } })).result as any;
    const tracks1: any[] = Array.isArray(summary1?.tracks) ? summary1.tracks : [];
    const leadTrack = tracks1.find((t) => /flute|lead/i.test(String(t.name))) ?? tracks1[tracks1.length - 1];
    const pianoTrack = tracks1.find((t) => /piano|keys|harmony/i.test(String(t.name))) ?? tracks1[2];

    // Ensure full-mix WAV, lead stem WAV, and MIDI exist (copy to build/j3_e2e)
    let v1File = await copyOut("j3_v1.wav");
    let stemFile = await copyOut("j3_lead_stem.wav");
    let midiFile = await copyOut("j3_full.mid");
    if (!stemFile && leadTrack?.track_id) {
      await port.invoke({ operation: "export_artifact", operation_id: "j3:r1:stem", artifact: "artifacts/j3_lead_stem.wav", input: { format: "stem", track_id: leadTrack.track_id, start_bar: 0, end_bar: 32 } });
      stemFile = await copyOut("j3_lead_stem.wav");
    }
    if (!midiFile) {
      await port.invoke({ operation: "export_artifact", operation_id: "j3:r1:mid", artifact: "artifacts/j3_full.mid", input: { format: "midi" } });
      midiFile = await copyOut("j3_full.mid");
    }
    assert.ok(v1File, "j3_v1.wav missing");
    assert.ok(stemFile, "j3_lead_stem.wav missing");
    assert.ok(midiFile && midiFile.bytes > 64, "j3_full.mid missing or empty");

    const audio1 = (await port.invoke({ operation: "analyze_audio", operation_id: "j3:r1:audio", input: { artifact: "artifacts/j3_v1.wav" } })).result as any;
    const midi1 = (await port.invoke({ operation: "analyze_midi", operation_id: "j3:r1:midi", input: {} })).result as any;
    assert.equal(audio1.evidence_layer, "fact");
    assert.equal(audio1.non_silent, true);
    assert.ok(audio1.duration_seconds >= 60, `expected 32-bar >=60s audio, got ${audio1.duration_seconds}s`);
    assert.equal(midi1.evidence_layer, "fact");
    assert.ok(midi1.analyzed_bars >= 30, `expected >=30 analyzed bars, got ${midi1.analyzed_bars}`);

    let check1 = evaluateTechnicalSelfCheck({ audio: audio1, midi: midi1, attempt: 0, maxAutoFixes: 1 });
    let injectedDefect = false;

    // Round 2: Prove real self-check -> detect -> auto-remediate-once -> re-verify closed loop!
    // If Round 1 had zero technical issues, deterministically inject a real low-end crowding + gain clipping defect on Electric Piano bars 24..28 so the ears genuinely catch it and fix it once.
    let preFixAudio = audio1;
    let preFixMidi = midi1;
    if (check1.decision === "PASS_TECHNICAL_AWAIT_HUMAN_AUDITION" && pianoTrack?.track_id) {
      injectedDefect = true;
      await port.invoke({
        operation: "midi_range_replace",
        operation_id: "j3:inject:low-crowd",
        track_id: pianoTrack.track_id,
        input: { start_bar: 24, end_bar: 28 },
        notes: [
          { pitch: 40, start: 96, length: 4, velocity: 120 },
          { pitch: 43, start: 100, length: 4, velocity: 120 },
          { pitch: 45, start: 104, length: 4, velocity: 120 },
          { pitch: 48, start: 108, length: 4, velocity: 120 },
        ],
      });
      await port.invoke({ operation: "mix_update", operation_id: "j3:inject:clip", track_id: pianoTrack.track_id, input: { volume_db: 6 } });
      await port.invoke({ operation: "export_artifact", operation_id: "j3:inject:wav", artifact: "artifacts/j3_injected_defect.wav", input: { format: "wav", start_bar: 24, end_bar: 28 } });
      preFixAudio = (await port.invoke({ operation: "analyze_audio", operation_id: "j3:inject:aa", input: { artifact: "artifacts/j3_injected_defect.wav" } })).result as any;
      preFixMidi = (await port.invoke({ operation: "analyze_midi", operation_id: "j3:inject:am", input: { start_bar: 24, end_bar: 28 } })).result as any;
      check1 = evaluateTechnicalSelfCheck({ audio: preFixAudio, midi: preFixMidi, attempt: 0, maxAutoFixes: 1 });
    }
    assert.equal(check1.decision, "AUTO_REMEDIATE_ONCE", `expected self-check to trigger AUTO_REMEDIATE_ONCE, got ${JSON.stringify(check1)}`);

    const r2Start = Date.now();
    const prompt2 = `Round 2 (J3 Technical Self-Check Auto-Remediation Once).
Our objective technical analysis detected these factual issues: ${JSON.stringify(check1.facts)}.
Recommended single-pass remediation actions: ${JSON.stringify(check1.remediation_actions)}.
Perform ONE concise music_batch fix right now:
1. Fix the Electric Piano track (${pianoTrack?.track_id}) in bars 24..28 (start_bar=24, end_bar=28) via music_midi_range_replace so all notes sit cleanly in MIDI 60..72 (above MIDI 55, no low-end crowding or overlap with Bass/Flute) with CC64 sustain, and restore balanced gain (volume_db=-11) via music_mix_update to eliminate any overload/clipping.
2. Save via music_save_verify and export the repaired full 32-bar mix to artifacts/j3_v2.wav (format="wav", start_bar=0, end_bar=32).
3. Call music_analyze_audio(artifact="artifacts/j3_v2.wav") and music_analyze_midi(start_bar=24, end_bar=28) to verify the repair.
Preserve Drums, Bass, Flute Lead, and bars 0..24 untouched.`;

    await withDeadline(pi.exercise(prompt2), STEP_TIMEOUT_MS, "j3_round2_timeout");
    const r2Ms = Date.now() - r2Start;

    const v2File = await copyOut("j3_v2.wav");
    assert.ok(v2File, "j3_v2.wav missing");
    const audio2 = (await port.invoke({ operation: "analyze_audio", operation_id: "j3:r2:audio", input: { artifact: "artifacts/j3_v2.wav" } })).result as any;
    const midi2Slice = (await port.invoke({ operation: "analyze_midi", operation_id: "j3:r2:midi", input: { start_bar: 24, end_bar: 28 } })).result as any;
    const check2 = evaluateTechnicalSelfCheck({ audio: audio2, midi: midi2Slice, attempt: 1, maxAutoFixes: 1 });

    assert.equal(audio2.non_silent, true);
    assert.equal(audio2.has_clipping, false, "repaired j3_v2.wav must have zero clipping");
    assert.equal((midi2Slice.low_end_crowding ?? []).length, 0, "repaired bars 24..28 must have zero low-end crowding");
    assert.notEqual(v1File.sha256, v2File.sha256, "j3_v2.wav should differ from j3_v1.wav");

    proof = {
      id: "j3-full-form-and-self-check",
      description: "32-bar full mix + stem + MIDI + real audio/MIDI analysis self-check remediation verified",
      verify: () => audio2.non_silent && !audio2.has_clipping && (midi2Slice.low_end_crowding ?? []).length === 0 && Boolean(stemFile && midiFile),
    };
    runtime.registerProofObligations([proof]);
    const gate = await runtime.settle();
    assert.equal(gate.verdict, "VERIFIED");

    const finalProbe = pi.probe;
    await pi.close();
    await port.close();
    await runtime.flush();
    await log.close();
    await new Promise((r) => setTimeout(r, 500));

    const residualPids = residualMusicProcessIds();
    const hostAfter = await snapshotHostPi();
    const refWritable = await countWritableReferencePiFiles();

    const summary = redactSecretsAndHostPaths({
      j3_status: "PASS",
      model: { provider_id: profile.provider_id, model_id: profile.model_id },
      plan_bars: plan.total_bars,
      sections: plan.sections.map((s) => ({ name: s.name, bars: [s.start_bar, s.end_bar], energy: s.energy })),
      heuristics_evidence_layer: heuristics.evidence_layer,
      round1: {
        wall_clock_ms: r1Ms,
        wav: v1File,
        stem: stemFile,
        midi: midiFile,
        audio_analysis: audio1,
        midi_analysis_summary: {
          analyzed_bars: midi1.analyzed_bars,
          track_count: midi1.track_count,
          total_notes: midi1.total_notes,
          total_cc: midi1.total_cc,
          technical_flags: midi1.technical_flags,
        },
      },
      self_check_closed_loop: {
        defect_injected_for_proof: injectedDefect,
        detected_facts: check1.facts,
        triggered_decision: check1.decision,
        remediation_actions: check1.remediation_actions,
        post_fix_wall_clock_ms: r2Ms,
        post_fix_wav: v2File,
        post_fix_audio: {
          duration_seconds: audio2.duration_seconds,
          peak_dbfs: audio2.peak_dbfs,
          rms_dbfs: audio2.rms_dbfs,
          has_clipping: audio2.has_clipping,
          non_silent: audio2.non_silent,
          coarse_spectrum_energy: audio2.coarse_spectrum_energy,
          technical_flags: audio2.technical_flags,
        },
        post_fix_midi_slice: {
          low_end_crowding: midi2Slice.low_end_crowding,
          register_overlaps: midi2Slice.register_overlaps,
          technical_flags: midi2Slice.technical_flags,
        },
        post_fix_decision: check2.decision,
        human_audition_required: check2.human_audition_required,
      },
      perf_totals: {
        input_tokens: finalProbe.input_tokens,
        output_tokens: finalProbe.output_tokens,
        tool_calls: finalProbe.modelToolCalls.length,
        batch_calls: finalProbe.batchCalls ?? 0,
        folded_tool_results: finalProbe.foldedToolResults ?? 0,
        saved_context_chars: finalProbe.savedContextChars ?? 0,
      },
      gates: {
        HOST_PI_SNAPSHOT_DIFF: hostBefore === hostAfter ? 0 : 1,
        REFERENCE_PI_WRITABLE_FILES: refWritable,
        NO_RESIDUAL_PROCESSES: residualPids.length === 0 ? "PASS" : `FAIL:${residualPids.length}`,
      },
    });

    await writeFile(join(OUTPUT, "j3_summary.json"), `${JSON.stringify(summary, null, 2)}\n`, "utf8");
    console.log(JSON.stringify(summary, null, 2));
  } catch (err) {
    try { await pi.close(); } catch {}
    try { await port.close(); } catch {}
    try { await runtime.flush(); } catch {}
    try { await log.close(); } catch {}
    throw err;
  }
}

main().catch((err) => {
  console.error(String(redactSecretsAndHostPaths(String(err))));
  process.exit(1);
});
