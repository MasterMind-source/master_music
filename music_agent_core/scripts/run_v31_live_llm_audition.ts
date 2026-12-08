import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import type { CapabilityOperation, CapabilityPort } from "../packages/integration-port/src/index.ts";
import { MCP_V2_TOOL_NAMES, McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";
import { ExecutionTracer } from "../packages/runtime-core/src/trace.ts";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { countWritableReferenceFiles, loadWwProfile, measureLoudness, redactText, snapshotHostPi } from "./live-llm-audition-support.ts";
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "build", "v31_live_llm_audition");
const INTEGRATION = resolve(ROOT, "../music_integration");
const ENGINE = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: process.env.HME_ENGINE_KIND ?? "lite" });
const RANGE = { start_bar: 0, end_bar: 32 };
const TURN_MS = 180_000;
const SONG_MS = 540_000;
const PACK_ID = "v31-audition";
const ROLES = ["drums", "bass", "harmony", "lead", "strings"] as const;
type Role = typeof ROLES[number];

const JAZZ_SOUNDS = "build/jazz_hiphop_demo/isolation/mcp-workspace/sounds";
const LIVE_SOUNDS = "build/live_imitation_demo/isolation/mcp-workspace/sounds";
const FONTS = {
  generaluser: { dir: JAZZ_SOUNDS, file: "generaluser_gs.sf2", name: "GeneralUser GS" },
  salamander: { dir: JAZZ_SOUNDS, file: "salamander_grand_piano.sf2", name: "Salamander Grand Piano" },
  rhodes: { dir: JAZZ_SOUNDS, file: "jrhodes3_1977_mark1.sf2", name: "jRhodes3 1977 Mark I" },
  symphony: { dir: LIVE_SOUNDS, file: "symphony_hall_bank.sf2", name: "Symphony Hall" },
};
type Font = keyof typeof FONTS;
type Instrument = readonly [font: Font, bank: number, program: number, name: string, fallback: string];
const SONGS = [
  {
    id: "song1_pop_ballad_hybrid", style: "pop_ballad", preset: "pop_ballad_band", bpm: 76, key: "D",
    brief: "Warm East-Asian pop ballad. Let fingerpicked nylon guitar and a singing piano melody lead the verse, then lift into a broader chorus with bass, drums and warm strings. Use pentatonic color, lyrical pickups, and a gentle piano answer in the outro.",
    instruments: {
      drums: ["generaluser", 128, 0, "Standard kit", "gm.drums_standard"],
      bass: ["generaluser", 0, 33, "Finger Bass", "gm.electric_bass_finger"],
      harmony: ["generaluser", 0, 24, "Nylon Guitar", "gm.nylon_guitar"],
      lead: ["salamander", 0, 0, "Salamander Grand Piano", "gm.piano"],
      strings: ["symphony", 0, 49, "PC88 Slow Strings", "gm.string_ensemble"],
    },
  },
  {
    id: "song2_lofi_jazz_hybrid", style: "lofi_jazz", preset: "jazz_combo_modular", bpm: 86, key: "F",
    brief: "Late-night lo-fi / modern jazz. Feature mellow Rhodes comping, upright bass, soft drums, a restrained string pad and a breathy alto sax. Use conversational syncopation, chord tones on accented landings and chromatic approaches that resolve. Give the bridge a distinct rhythmic answer.",
    instruments: {
      drums: ["generaluser", 128, 8, "Room kit", "gm.drums_standard"],
      bass: ["generaluser", 0, 32, "Acoustic Bass", "gm.acoustic_bass"],
      harmony: ["rhodes", 0, 0, "jRhodes3 1977 Mark I", "gm.electric_piano"],
      lead: ["generaluser", 0, 65, "Alto Sax", "gm.alto_sax"],
      strings: ["symphony", 0, 49, "PC88 Slow Strings", "gm.string_ensemble"],
    },
  },
] as const satisfies readonly { id: string; style: string; preset: string; bpm: number; key: string; brief: string; instruments: Record<Role, Instrument> }[];
type Song = typeof SONGS[number];

async function stageSoundPack(workspace: string, song: Song) {
  const sounds = [];
  const missing: string[] = [];
  const soundsDir = join(workspace, "sounds");
  await mkdir(soundsDir, { recursive: true });
  for (const font of Object.keys(FONTS) as Font[]) {
    const { dir, file, name } = FONTS[font];
    try {
      await copyFile(join(ROOT, dir, file), join(soundsDir, file), constants.COPYFILE_FICLONE);
      sounds.push({ sound_id: `sf2.v31.${font}`, path: file, name });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      missing.push(file);
    }
  }
  const palette = ROLES.map((role) => {
    const [font, bank, program, name, gm] = song.instruments[role];
    const fallback = missing.includes(FONTS[font].file);
    return {
      role, name: fallback ? gm : name, fallback,
      sound_id: fallback ? "sf2.fluidr3_gm" : `sf2.v31.${font}`,
      preset_id: fallback ? gm : `sf2.b${bank}.p${program}`,
      midi_channel: role === "drums" ? 9 : 0,
    };
  });
  const roles = Object.fromEntries(palette.map(({ role, sound_id, preset_id, midi_channel }) =>
    [role, { sound_id, preset_id, midi_channel }]));
  await writeFile(join(soundsDir, "sound_pack.json"), JSON.stringify({ pack_id: PACK_ID, name: song.id, sounds, roles }));
  return { sounds, missing, palette };
}

type Fields = Record<string, unknown>;
// MCP has tool-specific JSON result bodies on the shared capability port.
type ResultBody = Record<string, any>;
type ToolEvidence = { tool: string; input: Fields; body: ResultBody; ok: boolean; revision?: number };
function recordCall(evidence: ToolEvidence[], tool: string, input: Fields, body: ResultBody, ok: boolean, revision?: number) {
  evidence.push({ tool, input, body, ok, revision });
  if (tool !== "music_batch" || !Array.isArray(input.steps) || !Array.isArray(body.steps)) return;
  for (const { index, response } of body.steps) {
    const { op, ...step } = (input.steps[index] ?? {}) as Fields;
    if (typeof op === "string" && response && typeof response === "object") {
      recordCall(evidence, op, step, response,
        !response.error_code && !["failed", "rejected", "uncertain", "partial_failure"].includes(response.status),
        response.revision ?? revision);
    }
  }
}

function summarizeCall({ tool, input, body, ok, revision }: ToolEvidence) {
  return { tool, action: input.action ?? input.mode, stage: input.stage, section_id: input.section_id,
    format: input.format, ok, revision, error_code: body.error_code };
}

const completeRange = ({ start_bar, end_bar, track_id, track_ids, section_id }: Fields) =>
  start_bar === 0 && end_bar === 32 && track_id === undefined && track_ids === undefined && section_id === undefined;

async function runSong(song: Song, runRoot: string, profile: Awaited<ReturnType<typeof loadWwProfile>>) {
  const started = Date.now();
  const deadline = started + SONG_MS;
  const isolation = join(runRoot, song.id);
  const workspace = join(isolation, "mcp-workspace");
  await configureIsolatedPiEnvironment(isolation);
  const soundPack = await stageSoundPack(workspace, song);
  process.env.TMPDIR = workspace;
  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION,
    env: {
      PATH: "/usr/bin:/bin", ...ENGINE, WORKSPACE: workspace, HOME: process.env.HOME, TMPDIR: workspace,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      HME_AUDIO_BACKEND: "dummy", HME_FLUIDR3_GM_SF2: "/usr/share/soundfonts/FluidR3_GM.sf2",
      MUSIC_MCP_TOOL_PROFILE: "v2",
    },
    toolProfile: "v2",
    defaultDeadlineMs: TURN_MS,
  });
  const port = new McpCapabilityPort(client);
  const evidence: ToolEvidence[] = [];
  const postExport: { action: string; ok: boolean }[] = [];
  const turnReports: { phase: string; elapsed_ms: number; status: string }[] = [];
  const tracedPort: CapabilityPort = {
    async invoke(request, signal) {
      const response = await port.invoke(request, signal);
      const { tool } = port.callHistory.at(-1)!;
      recordCall(evidence, tool, request.input as Fields, (response.result ?? {}) as ResultBody,
        response.status === "succeeded" && !response.error_code, response.revision);
      return response;
    },
  };
  const memory = new MusicInvariantsMemory();
  const tracer = new ExecutionTracer(song.id);
  const eventLog = await TaskEventLog.open({ directory: join(isolation, "events"), taskId: song.id, sessionId: "live", branchId: "main" });
  let runtime: RuntimeEngine | undefined;
  let pi: Awaited<ReturnType<typeof createRealPiSession>> | undefined;
  let sequence = 0;
  const call = async (operation: CapabilityOperation, input: Fields, audit = false): Promise<ResultBody> => {
    const response = await port.invoke({ operation, operation_id: `harness:${++sequence}`, input });
    const ok = response.status === "succeeded" && !response.error_code;
    if (audit) postExport.push({ action: String(input.mode ?? input.action ?? operation), ok });
    assert.ok(ok, `${song.id} harness ${input.mode ?? input.action ?? operation}: ${response.error_code ?? response.status}`);
    return response.result as ResultBody;
  };
  const find = (tool: string, matches: (entry: ToolEvidence) => boolean) =>
    [...evidence].reverse().find((entry) => entry.ok && entry.tool === tool && matches(entry));
  const stage = (name: string) => find("music_arrange", ({ input, body }) =>
    input.action === "apply_arranger_stage" && input.arranger_id === "generic_seam" && input.stage === name &&
    body.tracks_updated?.some((track: ResultBody) => track.notes_written > 0));
  const wav = `artifacts/${song.id}.wav`;
  const midi = `artifacts/${song.id}.mid`;

  try {
    runtime = await RuntimeEngine.create(song.id, "live", "main", eventLog);
    assert.deepEqual([...await client.connect()].sort(), [...MCP_V2_TOOL_NAMES].sort());
    const live = residualMusicProcessIds();
    assert.ok(live.includes(client.process?.pid ?? -1) && live.length >= 2, "MCP and Lite engine must both be live");
    const imported = await call("sound", { action: "pack_import", path: "sounds" });
    assert.deepEqual([...imported.created_sound_ids].sort(), soundPack.sounds.map(({ sound_id }) => sound_id).sort());
    pi = await createRealPiSession(isolation, runtime, {
      ...profile, capabilityPort: tracedPort, toolProfile: "v2", musicMemory: memory, tracer, autoSettle: false,
    });
    assert.ok(pi.probe.available && pi.probe.providerRegistered, "isolated Pi model session unavailable");
    assert.deepEqual([...pi.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());

    const modelStarted = Date.now();
    const exercise = async (phase: string, prompt: string) => {
      const t0 = Date.now();
      const timeout = Math.min(TURN_MS, deadline - t0);
      if (timeout <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      const run = pi!.exercise(prompt);
      try {
        const probe = await Promise.race([run, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), timeout); })]);
        if (!probe) {
          await pi!.session.abort();
          await run;
        }
        const status = !probe ? "deadline" : probe.lastStopReason === "error" ? "model_error" : "completed";
        turnReports.push({ phase, status, elapsed_ms: Date.now() - t0 });
        console.log(`${song.id} ${phase} ${status} (${pi!.probe.modelToolCalls.length} model calls)`);
      } finally {
        clearTimeout(timer);
      }
    };

    await exercise("setup_and_accompaniment", [
      `Compose the first of three phases of a 32-bar piece. ${song.brief}`,
      "Use only the active 10 music tools. Finish this phase after accompaniment, then await the Lead phase.",
      `1. Call music_style(action="seam_list"), then music_project(action="create", name="${song.id}").`,
      `2. Call music_arrange with ${JSON.stringify({
        action: "setup_from_blueprint", style_id: song.style, form_id: "compact_6part", total_bars: 32,
        arrangement_preset: song.preset, arranger_id: "generic_seam", arranger_mode: "delegate_stage",
        apply_soundbox_mix: true, roles: ROLES, realizer_ids: { strings: "orchestral_strings_realizer" },
        bpm: song.bpm, key: song.key,
      })}.`,
      `3. The local HQ Sound Pack "${PACK_ID}" is already registered. Call music_sound(action="pack_apply", pack_id="${PACK_ID}", apply_default_mix=false) using track_role_map mapping each returned track ID to its role, current expected_revision and unique operation_id. Palette: ${soundPack.palette.map(({ role, name }) => `${role}: ${name}`).join(", ")}.`,
      '4. Call music_arrange(action="apply_arranger_stage", arranger_id="generic_seam", stage="accompaniment", start_bar=0, end_bar=32) using current expected_revision and a unique operation_id. Get current revision with music_inspect(view="summary") if absent. Carry forward each successful revision.',
    ].join("\n"));
    const setup = find("music_arrange", ({ input, body }) => input.action === "setup_from_blueprint" &&
      input.apply_soundbox_mix === true && body.arrangement_spec?.arrangement_preset === song.preset);
    assert.ok(setup, `${song.id} model did not complete blueprint setup (${turnReports.at(-1)?.status ?? "deadline"})`);
    assert.equal(setup.body.blueprint.total_bars, 32);
    assert.equal(setup.body.blueprint.form_id, "compact_6part");
    assert.equal(setup.body.blueprint.style_id, song.style);
    assert.ok(setup.body.soundbox_mix_applied?.reverbs_attached > 0, "Soundbox Lite reverb missing");
    const { sections } = setup.body.blueprint;
    const leadId = setup.body.tracks.find((track: ResultBody) => track.role === "lead")?.track_id;
    assert.ok(leadId, "setup did not create Lead");
    if (!stage("accompaniment")) {
      const state = await call("inspect_view", { view: "summary", include_notes: false });
      const packApplied = find("music_sound", ({ input }) => input.action === "pack_apply" && input.pack_id === PACK_ID);
      await exercise("finish_accompaniment", [
        "Continue this open 32-bar project from its current state. Complete only the following calls.",
        !packApplied ? `The Sound Pack still needs to be applied. Use music_sound(action="pack_apply", pack_id="${PACK_ID}", apply_default_mix=false, expected_revision=${state.revision}, operation_id="finish-pack"). Map the five tracks to their blueprint roles. Then use the returned revision for accompaniment.` : "",
        `Call music_arrange(action="apply_arranger_stage", arranger_id="generic_seam", stage="accompaniment", start_bar=0, end_bar=32, operation_id="finish-accompaniment") with ${packApplied ? `expected_revision=${state.revision}` : "the revision returned by the Sound Pack call"}.`,
      ].filter(Boolean).join("\n"));
    }
    assert.ok(stage("accompaniment"), `${song.id} model did not complete generic accompaniment`);
    assert.ok(find("music_style", ({ input }) => input.action === "seam_list"), "model did not discover the seams");

    await exercise("lead_glue_and_transition", [
      `Phase 2 for ${song.id}. ${song.brief}`,
      `Two-Step Motif: first write a memorable 2–4 bar phrase on Lead track ${leadId} inside the director's current opening section (anchor/verse). Submit this as its own music_arrange(action="edit_midi") call so the motif can be remembered.`,
      "Then develop that motif in the rest of the active lead sections. Build an expanding chorus, preserve natural breath gaps, contrast the bridge, and resolve a short outro echo. Keep chorus phrases related to the core motif by rhythm or contour.",
      `Sections (bars, zero-based and end-exclusive): ${JSON.stringify(sections.map(({ id, start_bar, end_bar, active_roles }: ResultBody) => ({ id, start_bar, end_bar, active_roles })))}. Read the setup blueprint chord progression already in context and align melodic chord tones to it.`,
      'Use absolute beat starts in each note {pitch,start,length,velocity}, 4 beats per bar. Keep the lead mostly between pitches 64 and 84. Vary note length and velocity. Aim for 2–4 events per active bar with occasional held notes and spaces. Batch the later Lead writes if useful. Preserve existing accompaniment.',
      'After Lead is in place, call music_arrange(action="apply_arranger_stage", arranger_id="generic_seam", stage="glue", start_bar=0, end_bar=32) with current expected_revision and unique operation_id. Then call music_arrange(action="apply_transition", kind="drum_fill", boundary_bar=16) or an equivalent musical transition at a real section boundary.',
      "Stop after the transition. The next phase handles the audits and final export.",
    ].join("\n"));

    const beforeFinish = await call("inspect_view", { view: "summary", include_notes: false });
    const finishing = [
      `Phase 3 for ${song.id}. Finish this existing project.`,
      !memory.snapshot().motifs.length ? "Complete the requested Two-Step Motif Lead before auditing." : "",
      !stage("glue") ? 'Complete generic_seam stage="glue" (current revision and unique operation ID) before auditing.' : "",
      !find("music_arrange", ({ input }) => input.action === "apply_transition") ? "Add a drum_fill at bar 16." : "",
      beforeFinish.timeline.bpm !== song.bpm
        ? `The session reads ${beforeFinish.timeline.bpm} BPM. Before exporting, call music_project(action="set_timeline", bpm=${song.bpm}, numerator=4, denominator=4).`
        : "",
      `Save the project. Export full bars [0,32) to "${wav}" with music_audition_render(action="export_wav", start_bar=0, end_bar=32) and SMF1 to "${midi}" with music_audition_render(action="export_midi"). These are the V2 surface for music_export_artifact.`,
      'Run music_analyze(mode="midi") with start_bar=0, end_bar=32 and the setup blueprint sections. Run music_analyze(mode="stem_audit", start_bar=0, end_bar=32).',
      `Run music_analyze(mode="form_audit", artifact="${wav}") with the same blueprint sections and music_analyze(mode="audio", artifact="${wav}").`,
      `Sections for both MIDI and form, with original blueprints' harmony: ${JSON.stringify(sections.map(
        ({ id, name, role, start_bar, end_bar, harmony_progression, active_roles, melody_directive }: ResultBody) =>
          ({ id, name, role, start_bar, end_bar, harmony_progression, active_roles, melody_directive }),
      ))}.`,
      "A flat music_batch may group save and exports or group the audits. Keep tool calls focused on these deliverables.",
      "Summarize briefly from the observed audits. Keep the project open for verification.",
    ].filter(Boolean).join("\n");
    await exercise("audit_and_export", finishing);
    const llmProbe = pi.probe;
    const llmElapsed = Date.now() - modelStarted;
    await pi.close();
    pi = undefined;

    const motif = memory.snapshot().motifs[0];
    assert.ok(motif, "model did not establish a Lead motif");
    assert.ok(stage("glue"), "model did not write generic glue");
    const transition = find("music_arrange", ({ input }) => input.action === "apply_transition");
    assert.ok(transition, "model did not apply a transition");
    assert.deepEqual(llmProbe.blockedToolCalls, []);

    // From here onward the harness reads the project and publishes artifacts without arranging or mixing.
    const summary = await call("inspect_view", { view: "summary", include_notes: false });
    assert.equal(summary.tracks.length, ROLES.length);
    const bindings = soundPack.palette.map((expected) => {
      const planned = setup.body.tracks.find((track: ResultBody) => track.role === expected.role);
      const track = summary.tracks.find((candidate: ResultBody) => candidate.track_id === planned?.track_id);
      assert.ok(track?.note_count > 0, `${expected.role} has no notes`);
      for (const key of ["sound_id", "preset_id", "midi_channel"] as const) {
        assert.equal(track.sound_binding?.[key], expected[key], `final ${expected.role} ${key} differs from the Sound Pack`);
      }
      return { ...expected, note_count: track.note_count };
    });
    const projects = join(workspace, "projects");
    const projectDirs = (await readdir(projects, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    assert.equal(projectDirs.length, 1, "expected one project in the isolated song workspace");
    const projectDir = join(projects, projectDirs[0]!.name);
    assertIsolatedPath(workspace, projectDir, "project");

    async function exportFile(artifact: string, format: "wav" | "midi") {
      const path = join(projectDir, artifact);
      assertIsolatedPath(projectDir, path, "export");
      const llm = find("music_audition_render", ({ input, body }) => body.artifact === artifact &&
        input.action === (format === "wav" ? "export_wav" : "export_midi") && (format !== "wav" || completeRange(input))) ??
        find("music_export_artifact", ({ input, body }) => body.artifact === artifact &&
          input.format === format && (format !== "wav" || completeRange(input)));
      const existing = await readFile(path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      const fromModel = llm !== undefined && llm.revision === summary.revision && existing !== undefined &&
        createHash("sha256").update(existing).digest("hex") === llm.body.sha256;
      const exported = fromModel ? llm.body : await call("audition_render", {
        action: format === "wav" ? "export_wav" : "export_midi", artifact,
        ...(format === "wav" ? RANGE : {}),
      }, true);
      const bytes = fromModel ? existing : await readFile(path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      assert.equal(sha256, exported.sha256, `${format} hash does not match export`);
      return { path, bytes, sha256, source: fromModel ? "llm" : "harness" };
    }
    const audioFile = await exportFile(wav, "wav");
    const midiFile = await exportFile(midi, "midi");
    assert.equal(audioFile.bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(audioFile.bytes.toString("ascii", 8, 12), "WAVE");
    assert.equal(midiFile.bytes.toString("ascii", 0, 4), "MThd");
    assert.equal(midiFile.bytes.readUInt16BE(8), 1, "SMF type 1 required");
    assert.ok(midiFile.bytes.readUInt16BE(10) >= ROLES.length);

    const sameSections = (input: Fields) => Array.isArray(input.sections) && input.sections.length === sections.length &&
      input.sections.every((section, index) => ["id", "start_bar", "end_bar"].every((key) => section[key] === sections[index][key]));
    const analysis = async (mode: string, input: Fields, matches: (entry: ToolEvidence) => boolean) => {
      const llm = find("music_analyze", (entry) => entry.input.mode === mode && entry.revision === summary.revision && matches(entry));
      return llm?.body ?? call("analyze", { mode, ...input }, true);
    };
    const symbolic = await analysis("midi", { ...RANGE, sections }, ({ input, body }) =>
      completeRange(input) && sameSections(input) && Number.isFinite(body.ctnctr) && Number.isFinite(body.pcs) &&
      (input.sections as ResultBody[]).every((section, index) =>
        JSON.stringify(section.harmony_progression) === JSON.stringify(sections[index].harmony_progression)));
    const stems = await analysis("stem_audit", RANGE, ({ input, body }) =>
      completeRange(input) && body.stems?.length === ROLES.length && !input.policy_id && !input.balance_policy);
    const form = await analysis("form_audit", { sections, artifact: wav }, ({ input, body }) =>
      audioFile.source === "llm" && input.artifact === wav && body.wav_analyzed === true && sameSections(input));
    // Read the published bytes independently of the model's audio call and its thresholds.
    const audio = await call("analyze", { mode: "audio", artifact: wav }, true);
    assert.equal(audio.sha256, audioFile.sha256);
    assert.equal(audio.non_silent, true);
    assert.equal(audio.clipped_samples, 0);
    assert.ok(Number.isFinite(audio.peak_dbfs) && audio.peak_dbfs < 0);
    assert.equal(audio.sample_rate, 48_000);
    assert.equal(audio.channels, 2);
    assert.ok(Math.abs(audio.duration_seconds - (32 * 4 * 60) / summary.timeline.bpm) < 0.01, "WAV must cover 32 bars");
    const loudness = measureLoudness(audioFile.path);
    assert.equal(form.wav_analyzed, true);
    assert.ok(Number.isFinite(form.macro_metrics.chorus_vs_verse_delta_db));
    assert.ok(Number.isFinite(symbolic.ctnctr) && Number.isFinite(symbolic.pcs));
    assert.equal(stems.stems.length, ROLES.length);

    for (const [artifact, file] of [[wav, audioFile], [midi, midiFile]] as const) {
      const destination = join(OUTPUT, artifact.split("/").at(-1)!);
      assertIsolatedPath(ROOT, destination, "published artifact");
      const staged = join(isolation, artifact.split("/").at(-1)!);
      await copyFile(file.path, staged);
      await rename(staged, destination);
    }
    const lilWarnings = symbolic.lil_warnings.filter(({ code }: ResultBody) => code === "lil_actual_warning");
    return {
      id: song.id, style: song.style, preset: song.preset, bpm: summary.timeline.bpm, requested_bpm: song.bpm,
      key: setup.body.blueprint.key, form_id: setup.body.blueprint.form_id, bars: 32,
      elapsed_ms: Date.now() - started, llm_elapsed_ms: llmElapsed, llm_turns: turnReports,
      llm_tool_call_count: llmProbe.modelToolCalls.length, llm_tool_calls: [...llmProbe.modelToolCalls],
      trace_summary: tracer.summarize(), tool_evidence: evidence.map(summarizeCall),
      harness_post_export: postExport, staged_fonts: soundPack.sounds, missing_fonts: soundPack.missing,
      sound_bindings: bindings, soundbox: setup.body.soundbox_mix_applied, motif,
      transition: { kind: transition.input.kind, boundary_bar: transition.input.boundary_bar },
      wav: { file: `${song.id}.wav`, source: audioFile.source, bytes: audioFile.bytes.length, sha256: audioFile.sha256,
        sample_rate: audio.sample_rate, channels: audio.channels, duration_seconds: audio.duration_seconds,
        non_silent: audio.non_silent, ...loudness, approx_lufs: audio.approx_lufs, peak_dbfs: audio.peak_dbfs,
        clipped_samples: audio.clipped_samples },
      midi: { file: `${song.id}.mid`, source: midiFile.source, bytes: midiFile.bytes.length, sha256: midiFile.sha256,
        format: 1, tracks: midiFile.bytes.readUInt16BE(10) },
      lil_actual_warnings: lilWarnings, actual_lil_warning_count: lilWarnings.length, ctnctr: symbolic.ctnctr, pcs: symbolic.pcs,
      chorus_vs_verse_delta_db: form.macro_metrics.chorus_vs_verse_delta_db, form_flags: form.flag_codes,
      lead_checks: form.lead_checks,
      stem_audit: { passed: stems.passed, blocking_flags: stems.blocking_flags,
        stems: stems.stems.map(({ role, status, peak_dbfs, rms_dbfs, note_count }: ResultBody) =>
          ({ role, status, peak_dbfs, rms_dbfs, note_count })) },
    };
  } catch (error) {
    // Retain call outcomes for a failed attempt without publishing tool payloads or provider text.
    const failures = { llm_turns: turnReports, tool_evidence: evidence.map(summarizeCall), harness_post_export: postExport };
    await writeFile(join(isolation, "incomplete.json"), redactText(JSON.stringify(failures, null, 2)));
    throw error;
  } finally {
    try {
      await pi?.close();
    } finally {
      try {
        await client.close();
      } finally {
        try {
          await runtime?.flush();
        } finally {
          await eventLog.close();
        }
      }
    }
  }
}

async function main() {
  const started = Date.now();
  const hostBefore = await snapshotHostPi();
  assert.equal(await countWritableReferenceFiles(ROOT), 0, "reference Pi contains writable files");
  assert.equal(residualMusicProcessIds().length, 0, "existing music-engine/headless_engine/MCP processes");
  assert.equal(ENGINE.HME_ENGINE_KIND, "lite", "the showcase requires Lite");
  await access(ENGINE.HME_BINARY, constants.X_OK);
  assertIsolatedPath(ROOT, OUTPUT, "audition output");
  await mkdir(OUTPUT, { recursive: true });
  const runRoot = await mkdtemp(join(OUTPUT, "isolation-"));
  const profile = await loadWwProfile();
  const songs = [];
  const failures = [];
  try {
    for (const song of SONGS) {
      try {
        songs.push(await runSong(song, runRoot, profile));
      } catch (error) {
        const message = redactText(error instanceof Error ? error.message : String(error));
        failures.push({ song: song.id, message });
        console.error(song.id, message);
      }
    }
  } finally {
    const host_pi_snapshot_diff = Number(hostBefore !== await snapshotHostPi());
    const reference_pi_writable_files = await countWritableReferenceFiles(ROOT);
    const residual_process_count = residualMusicProcessIds().length;
    const passed = songs.length === SONGS.length && !host_pi_snapshot_diff && !reference_pi_writable_files && !residual_process_count;
    const report = redactSecretsAndHostPaths({
      status: passed ? "PASS" : "FAIL", elapsed_ms: Date.now() - started, date_utc: new Date().toISOString(),
      profile: { model_id: redactText(profile.modelId), tool_profile: "v2", tool_count: 10, engine: "lite" },
      songs, failures, host_pi_snapshot_diff, reference_pi_writable_files, residual_process_count,
    });
    const target = join(OUTPUT, "report.json");
    assertIsolatedPath(ROOT, target, "report");
    const json = JSON.stringify(report, (_key, value: unknown) => typeof value === "string" ? redactText(value) : value, 2);
    await writeFile(join(runRoot, "report.json"), `${json}\n`);
    await rename(join(runRoot, "report.json"), target);
    console.log(`HOST_PI_SNAPSHOT_DIFF=${host_pi_snapshot_diff}`);
    console.log(`REFERENCE_PI_WRITABLE_FILES=${reference_pi_writable_files}`);
    console.log(`RESIDUAL_PROCESSES=${residual_process_count}`);
    console.log(`V31_LIVE_LLM_AUDITION=${passed ? "PASS" : "FAIL"}`);
    if (!passed) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error("V31_LIVE_LLM_AUDITION=FAIL", redactText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
