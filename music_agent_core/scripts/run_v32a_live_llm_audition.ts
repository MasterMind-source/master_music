import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import type { CapabilityOperation, CapabilityPort } from "../packages/integration-port/src/index.ts";
import { MCP_V2_TOOL_NAMES, McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { MusicInvariantsMemory, sectionNeedsLead } from "../packages/music-domain/src/music-memory.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { TaskEventLog } from "../packages/runtime-core/src/event-log.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import { assertIsolatedPath } from "../packages/runtime-core/src/security.ts";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { countWritableReferenceFiles, loadWwProfile, measureLoudness, redactText, snapshotHostPi } from "./live-llm-audition-support.ts";
import { musicEngineEnv, residualMusicProcessIds } from "./music-engine-env.ts";

const ROOT = resolve(import.meta.dirname, "..");
const OUTPUT = join(ROOT, "build/v32a_live_llm_audition");
const INTEGRATION = resolve(ROOT, "../music_integration");
const ENGINE = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: process.env.HME_ENGINE_KIND ?? "lite" });
const RANGE = { start_bar: 0, end_bar: 32 };
const TURN_MS = 240_000;
const PACK_ID = "v32a-audition";
const POLICY = "band_glued";
const PROFILE = "v32_glued";
const MASTER_LIMITS = { target_peak_dbfs: -1, max_master_gain_db: 6 };
const STRINGS_TARGET_RELATIVE_RMS_DB = -13.5;
const STRINGS_EQ = { enable: 1, low_gain: -4, band1_gain: -3.5 };

const FONTS = {
  generaluser: ["jazz_hiphop_demo", "generaluser_gs.sf2"],
  salamander: ["jazz_hiphop_demo", "salamander_grand_piano.sf2"],
  rhodes: ["jazz_hiphop_demo", "jrhodes3_1977_mark1.sf2"],
  symphony: ["live_imitation_demo", "symphony_hall_bank.sf2"],
} as const;
type Font = keyof typeof FONTS;
type Instrument = readonly [Font, bank: number, program: number, name: string];
const PIANO = ["salamander", 0, 0, "Salamander Grand Piano"] as const;
const STRINGS = ["symphony", 0, 49, "Symphony Hall PC88 Slow Strings"] as const;
const SONGS = [
  {
    id: "song1_pop_ballad_v32a", style: "pop_ballad", preset: "pop_ballad_band", bpm: 76, key: "C",
    brief: "Warm East Asian pop ballad with lyrical Salamander piano, fingerpicked nylon guitar, and an expanding chorus. Use singing pentatonic contours, pickups, and a gentle outro answer.",
    instruments: {
      drums: ["generaluser", 128, 0, "Standard Kit"], bass: ["generaluser", 0, 33, "Finger Bass"],
      harmony: ["generaluser", 0, 24, "Nylon Guitar"], lead: PIANO, strings: STRINGS,
    },
  },
  {
    id: "song2_lofi_jazz_v32a", style: "lofi_jazz", preset: "jazz_combo_modular", bpm: 86, key: "F",
    brief: "Late-night lo-fi jazz with a warm Salamander acoustic piano lead against mellow Rhodes comping. Use conversational syncopation, accented chord tones, and resolving chromatic approaches. Keep the bridge spacious.",
    instruments: {
      drums: ["generaluser", 128, 8, "Room Kit"], bass: ["generaluser", 0, 32, "Acoustic Bass"],
      harmony: ["rhodes", 0, 0, "jRhodes3 1977 Mark I"], lead: PIANO, strings: STRINGS,
    },
  },
] as const satisfies readonly {
  id: string; style: string; preset: string; bpm: number; key: string; brief: string;
  instruments: Record<"drums" | "bass" | "harmony" | "lead" | "strings", Instrument>;
}[];
type Song = typeof SONGS[number];
type Fields = Record<string, unknown>;
// The capability port returns tool-specific MCP JSON bodies.
type Body = Record<string, any>;
type Note = { start: number; length: number };

function verifyStringsStem(audit: Body, scope: string) {
  assert.equal(audit.passed, true, scope + " stem audit has blocking flags");
  const strings = audit.stems.find(({ role }: Body) => role === "strings");
  // under_target still has audible signal. This layer is intentionally supportive.
  assert.ok(strings && ["audible", "under_target"].includes(strings.status), scope + " strings must be audible");
  assert.ok(Number.isFinite(strings.active_rms_dbfs) && strings.active_rms_dbfs > -60, scope + " strings RMS");
  for (const role of ["lead", "harmony"]) {
    const foreground = audit.stems.find((stem: Body) => stem.role === role);
    assert.ok(Number.isFinite(foreground?.active_rms_dbfs) && strings.active_rms_dbfs < foreground.active_rms_dbfs,
      scope + " active strings RMS must be below " + role);
  }
}

async function stageSoundPack(workspace: string, song: Song) {
  const dir = join(workspace, "sounds");
  await mkdir(dir, { recursive: true });
  const fonts = new Set<Font>(Object.values(song.instruments).map(([font]) => font));
  const sounds = [];
  for (const font of fonts) {
    const [demo, file] = FONTS[font];
    await copyFile(join(ROOT, "build", demo, "isolation/mcp-workspace/sounds", file),
      join(dir, file), constants.COPYFILE_FICLONE);
    sounds.push({ sound_id: "sf2.v32a." + font, path: file });
  }
  const palette = Object.entries(song.instruments).map(([role, [font, bank, program, name]]) => ({
    role, name, sound_id: "sf2.v32a." + font, preset_id: "sf2.b" + bank + ".p" + program,
    midi_channel: role === "drums" ? 9 : 0,
  }));
  const roles = Object.fromEntries(palette.map(({ role, sound_id, preset_id, midi_channel }) =>
    [role, { sound_id, preset_id, midi_channel }]));
  await writeFile(join(dir, "sound_pack.json"), JSON.stringify({ pack_id: PACK_ID, name: song.id, sounds, roles }));
  return { palette, soundIds: sounds.map(({ sound_id }) => sound_id) };
}

function maxLeadRest(notes: readonly Note[], start: number, end: number) {
  let cursor = start;
  let longest = 0;
  for (const note of notes) {
    if (note.start + note.length <= start) continue;
    if (note.start >= end) break;
    longest = Math.max(longest, note.start - cursor);
    cursor = Math.max(cursor, Math.min(end, note.start + note.length));
  }
  return Math.max(longest, end - cursor);
}

function leadPhrasing(notes: Note[], sections: Body[]) {
  const ordered = [...notes].sort((a, b) => a.start - b.start);
  const rests = [];
  const handoffs = [];
  for (const { id, role, start_bar, end_bar } of sections) {
    for (let bar = start_bar; bar < end_bar; bar += 4) {
      const lastBar = Math.min(bar + 4, end_bar);
      rests.push({ section_id: id, start_bar: bar, end_bar: lastBar,
        longest_rest_beats: maxLeadRest(ordered, bar * 4, lastBar * 4) });
    }
    if (["intro", "bridge", "interlude"].includes(role)) {
      const opening = start_bar * 4;
      const first = ordered.find(({ start, length }) => start + length > opening)?.start ?? end_bar * 4;
      handoffs.push({ section_id: id, opening_rest_beats: Math.min(first, end_bar * 4) - opening });
    }
  }
  return { rests, handoffs };
}

function validatePhrasing(phrasing: ReturnType<typeof leadPhrasing>) {
  return [
    ...phrasing.rests.filter((phrase) => phrase.longest_rest_beats < 1),
    ...phrasing.handoffs.filter((section) => section.opening_rest_beats < 2),
  ];
}

async function runSong(song: Song, runRoot: string, profile: Awaited<ReturnType<typeof loadWwProfile>>) {
  const started = Date.now();
  const isolation = join(runRoot, song.id);
  await configureIsolatedPiEnvironment(isolation);
  const workspace = join(isolation, "mcp-workspace");
  const pack = await stageSoundPack(workspace, song);
  process.env.TMPDIR = workspace;
  const localEnv = {
    PATH: "/usr/bin:/bin", HOME: process.env.HOME, TMPDIR: workspace,
    XDG_CACHE_HOME: process.env.XDG_CACHE_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_STATE_HOME: process.env.XDG_STATE_HOME,
  };
  const client = new StdioMcpClient({
    command: process.execPath, args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: INTEGRATION, toolProfile: "v2", defaultDeadlineMs: TURN_MS,
    env: { ...localEnv, ...ENGINE, WORKSPACE: workspace, MUSIC_MCP_TOOL_PROFILE: "v2",
      HME_AUDIO_BACKEND: "dummy", HME_FLUIDR3_GM_SF2: "/usr/share/soundfonts/FluidR3_GM.sf2" },
  });
  // Run Wave A1's pure helpers from the audition harness using the integration checkout's TS loader.
  // The model credential and the Agent Core runtime never enter the helper process.
  function mixPlan<T>(input: Fields): T {
    const result = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", [
      'import { readFileSync } from "node:fs";',
      'import { resolveSoundboxBalancePolicy } from "./packages/core/arrangement-seam-core.ts";',
      'import { computeSafeCalibratedGains, computeSafeMasterTrimDb } from "./packages/core/soundbox-mix.ts";',
      'const { probes, policy, peak, currentGain, limits } = JSON.parse(readFileSync(0, "utf8"));',
      'const plan = probes ? computeSafeCalibratedGains(probes, resolveSoundboxBalancePolicy(policy))',
      '  : computeSafeMasterTrimDb(peak, currentGain, limits);',
      'process.stdout.write(JSON.stringify(plan));',
    ].join("\n")], {
      cwd: INTEGRATION, env: localEnv, input: JSON.stringify(input), timeout: 15_000,
      encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
    });
    return JSON.parse(result) as T;
  }

  const port = new McpCapabilityPort(client);
  const memory = new MusicInvariantsMemory();
  const evidence: Fields[] = [];
  const turns: Fields[] = [];
  let sequence = 0;
  const tracedPort: CapabilityPort = {
    async invoke(request, signal) {
      const response = await port.invoke(request, signal);
      const input = request.input as Fields;
      evidence.push({ source: "llm", operation: request.operation,
        action: input.action ?? input.mode, stage: input.stage, status: response.status,
        error_code: response.error_code, revision: response.revision });
      return response;
    },
  };
  const call = async (operation: CapabilityOperation, tool: string, input: Fields): Promise<Body> => {
    const response = await port.invoke({ operation, operation_id: "harness:" + ++sequence, input });
    evidence.push({ source: "harness", tool, action: input.action ?? input.mode, status: response.status,
      error_code: response.error_code, revision: response.revision });
    assert.ok(response.status === "succeeded" && !response.error_code,
      [tool, input.action ?? input.mode, response.error_code ?? response.status].join(" "));
    const result = response.result as Body;
    syncMusicMemoryFromResult(memory, result, tool, input, response.revision);
    return { ...result, revision: response.revision ?? result.revision };
  };
  const eventLog = await TaskEventLog.open({ directory: join(isolation, "events"), taskId: song.id, sessionId: "live", branchId: "main" });
  let runtime: RuntimeEngine | undefined;
  let pi: Awaited<ReturnType<typeof createRealPiSession>> | undefined;
  try {
    assert.deepEqual([...await client.connect()].sort(), [...MCP_V2_TOOL_NAMES].sort());
    assert.equal(client.discoveredTools.length, 10);
    const live = residualMusicProcessIds();
    assert.ok(live.includes(client.process?.pid ?? -1) && live.length >= 2, "MCP and Lite engine must both be live");

    const imported = await call("sound", "music_sound", { action: "pack_import", path: "sounds" });
    assert.deepEqual([...imported.created_sound_ids].sort(), [...pack.soundIds].sort());
    await call("project", "music_project", { action: "create", name: song.id });
    const setup = await call("arrange", "music_arrange", {
      action: "setup_from_blueprint", style_id: song.style, form_id: "compact_6part", total_bars: RANGE.end_bar,
      arrangement_preset: song.preset, arranger_id: "generic_seam", arranger_mode: "delegate_stage",
      balance_policy: POLICY, apply_soundbox_mix: true, soundbox_mix_profile: PROFILE,
      roles: Object.keys(song.instruments), realizer_ids: { strings: "orchestral_strings_realizer" },
      // a4d1002 omits strings from the effective roles of quiet non-orchestral sections with more than two layers.
      // For these briefs, also keep the two-layer Intro and higher-energy Bridge tacet on strings.
      section_overrides: { intro: { active_roles: ["harmony"] }, bridge: { active_roles: ["bass", "harmony", "lead"] } },
      bpm: song.bpm, key: song.key,
    });
    assert.equal(setup.arrangement_spec.policy_id, POLICY);
    assert.equal(setup.arrangement_spec.soundbox_budget.strings.target_relative_rms_db, STRINGS_TARGET_RELATIVE_RMS_DB);
    assert.equal(setup.blueprint.total_bars, RANGE.end_bar);
    assert.deepEqual(setup.soundbox_mix_applied, { tracks_updated: 5, reverbs_attached: 3 });
    const trackRoleMap = Object.fromEntries(setup.tracks.map(({ track_id, role }: Body) => [track_id, role]));
    const bindings = pack.palette.map((paletteEntry) => {
      const trackId = setup.tracks.find(({ role }: Body) => role === paletteEntry.role)?.track_id;
      assert.ok(trackId, "missing blueprint role " + paletteEntry.role);
      return { ...paletteEntry, track_id: trackId };
    });
    const leadId = bindings.find(({ role }) => role === "lead")!.track_id;
    const readTracks = (include_notes: boolean) => call("inspect_view", "music_inspect", { view: "summary", include_notes });
    const beforeBinding = await readTracks(false);
    await call("sound", "music_sound", { action: "pack_apply", pack_id: PACK_ID, track_role_map: trackRoleMap,
      apply_default_mix: false, expected_revision: beforeBinding.revision, operation_id: "bind-hq-pack" });
    function verifyBindings(state: Body) {
      assert.equal(state.tracks.length, bindings.length);
      for (const expected of bindings) {
        const track = state.tracks.find(({ track_id }: Body) => track_id === expected.track_id);
        for (const key of ["sound_id", "preset_id", "midi_channel"] as const) {
          assert.equal(track?.sound_binding?.[key], expected[key], expected.role + " bound " + key);
        }
      }
    }
    const bound = await readTracks(false);
    verifyBindings(bound);
    const calibration = await call("sound", "music_sound", { action: "calibrate", policy_id: POLICY });
    const calibrated = mixPlan<{ gains_by_track: Record<string, number>; skipped: Body[] }>({ probes: calibration.probes, policy: POLICY });
    for (const [track_id, volume_db] of Object.entries(calibrated.gains_by_track)) {
      assert.ok(Object.hasOwn(trackRoleMap, track_id) && volume_db >= -24 && volume_db <= 6);
      const updated = await call("mix", "music_mix", { action: "update", track_id, volume_db });
      assert.equal(updated.mix.gain_db, volume_db, "absolute fader readback");
    }
    const ready = await readTracks(false);
    console.log(song.id, "post-binding calibration complete", Object.keys(calibrated.gains_by_track).length, "faders");

    // Setup and numerical safety are deterministic. The model composes on the resulting instrument palette.
    runtime = await RuntimeEngine.create(song.id, "live", "main", eventLog);
    pi = await createRealPiSession(isolation, runtime, {
      ...profile, capabilityPort: tracedPort, toolProfile: "v2", musicMemory: memory, autoSettle: false,
    });
    assert.ok(pi.probe.available && pi.probe.providerRegistered, "isolated Pi model session unavailable");
    assert.deepEqual([...pi.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
    assert.equal(pi.probe.activeTools.length, 10);
    const model = pi;
    async function exercise(phase: string, prompt: string) {
      const begin = Date.now();
      let timer: NodeJS.Timeout | undefined;
      const work = model.exercise(prompt);
      try {
        const probe = await Promise.race([work, new Promise<undefined>((done) => {
          timer = setTimeout(() => done(undefined), TURN_MS);
        })]);
        if (!probe) {
          await model.session.abort();
          await work;
        }
        const status = !probe ? "deadline" : probe.lastStopReason === "error" ? "model_error" : "completed";
        turns.push({ phase, status, elapsed_ms: Date.now() - begin });
        console.log(song.id, phase, status, "(" + model.probe.modelToolCalls.length + " model calls)");
      } finally {
        clearTimeout(timer);
      }
    }

    const sections: Body[] = setup.blueprint.sections;
    const leadSections = memory.snapshot().sections.filter(sectionNeedsLead);
    const anchor = leadSections.find(({ id }) => id === setup.blueprint.anchor_section_id) ?? leadSections[0];
    assert.ok(anchor, "blueprint needs a Lead anchor");
    const sectionPlan = sections.map(({ id, role, start_bar, end_bar, harmony_progression }) => {
      const plan = setup.arrangement_spec.section_plans.find(({ section_id }: Body) => section_id === id);
      assert.ok(plan, "missing section plan for " + id);
      return { id, role, start_bar, end_bar, harmony_progression, effective_active_roles: plan.effective_active_roles as string[] };
    });
    const stringsSections = sectionPlan.filter(({ effective_active_roles }) => effective_active_roles.includes("strings"));
    assert.deepEqual(stringsSections.map(({ role }) => role), ["pre_chorus", "chorus"],
      "effective active roles must reserve strings for Pre-Chorus and Chorus");
    const glueIds = stringsSections.map(({ id }) => id);
    const stringsId = bindings.find(({ role }) => role === "strings")!.track_id;
    const glueInstructions = 'Call music_arrange(action="apply_arranger_stage", arranger_id="generic_seam", stage="glue", section_id=ID) separately for each listed section. Supply the latest expected_revision and a new operation_id each time. Read music_inspect(view="summary") for the initial revision and use each glue result revision for the next call.';
    const guard = "Keep the loaded project, timeline, faders, instruments and effects. The harness handles exports and audits.";
    const restraint = "Use slow strings as a soft, sparse supporting layer. Let them enter gently in Pre-Chorus and lift in Chorus, below Lead and Harmony. Keep Intro, Verse, Bridge and Outro tacet on strings.";
    const phrasing = "Leave a contiguous rest of at least 2 beats in every 4-bar phrase. Leave the first 2 beats of intro, bridge and interlude to accompaniment. Leave Lead out of sections without an active Lead role.";
    await exercise("accompaniment_and_motif", [
      song.brief, guard, restraint,
      "The 32-bar blueprint and calibrated HQ Sound Pack are already active. Track IDs by role: " + JSON.stringify(bindings),
      "Sections and harmony, with bars zero-based and end-exclusive: " + JSON.stringify(sectionPlan),
      'First call music_arrange(action="apply_arranger_stage", arranger_id="generic_seam", stage="accompaniment", start_bar=0, end_bar=32) at expected_revision='
        + ready.revision + ' and operation_id="model-accompaniment".',
      'Then write only the core 2–4 bar motif with a separate music_arrange(action="edit_midi") on Lead track '
        + leadId + " inside " + anchor.id + " (bars " + anchor.start_bar + "–" + anchor.end_bar + ").",
      "Use absolute beat starts, 4 beats per bar, and {pitch,start,length,velocity} notes. Keep pitches 64–84 and velocity mostly 52–76. " + phrasing,
      "Stop after the motif so the next phase can develop it.",
    ].join("\n"));
    const motif = memory.snapshot().motifs[0];
    assert.ok(motif && motif.section_id === anchor.id, "model did not write the Lead anchor motif");
    assert.ok(memory.snapshot().sections.some(({ accompaniment_done }) => accompaniment_done), "model did not apply accompaniment");
    await exercise("lead_glue_and_transition", [
      song.brief, guard, phrasing, restraint,
      "Develop the saved Lead motif across the other active Lead sections and finish the anchor phrase if needed. Keep the anchor notes. Vary rhythm, contour, velocity and register across sections, with chord tones at accented landings. Use absolute beats and pitches 64–84.",
      "Lead track: " + leadId + ". Active Lead sections: " + JSON.stringify(leadSections.map(({ id }) => id)),
      "Then render strings glue in these section IDs " + JSON.stringify(glueIds) + ". " + glueInstructions,
      'Use music_arrange(action="apply_transition", kind="drum_fill") at a real section boundary. Stop after the transition.',
    ].join("\n"));

    let summary = await readTracks(true);
    const checkLead = (state: Body) => leadPhrasing(state.tracks.find(({ track_id }: Body) => track_id === leadId).notes, sections);
    let lead = checkLead(summary);
    const missingLead = (state: Body) => leadSections.filter(({ start_bar, end_bar }) =>
      !state.tracks.find(({ track_id }: Body) => track_id === leadId).notes.some(({ start }: Note) =>
        start >= start_bar * 4 && start < end_bar * 4)).map(({ id }) => id);
    const missingGlue = (state: Body) => sections.filter(({ id, start_bar, end_bar }) =>
      glueIds.includes(id) && !state.tracks.find(({ track_id }: Body) => track_id === stringsId).notes.some(({ start }: Note) =>
        start >= start_bar * 4 && start < end_bar * 4)).map(({ id }) => id);
    const missing = missingLead(summary);
    const missingStrings = missingGlue(summary);
    const phrasingIssues = validatePhrasing(lead);
    if (missing.length || phrasingIssues.length || missingStrings.length || !memory.snapshot().transition_boundaries?.length) {
      await exercise("finish_arrangement", [
        guard, phrasing, restraint, "Complete only missing work and correct the Lead phrasing if needed. Lead track " + leadId + ".",
        "Missing Lead sections: " + JSON.stringify(missing) + ". Insufficient gaps: " + JSON.stringify(phrasingIssues),
        "Use music_revise(action=\"range_replace\") for narrowly scoped gap repairs. Retain the motif and other sections.",
        missingStrings.length ? "Missing strings glue in " + JSON.stringify(missingStrings) + ". " + glueInstructions : "",
        !memory.snapshot().transition_boundaries?.length ? "Add a drum_fill transition at a section boundary." : "",
      ].join("\n"));
      summary = await readTracks(true);
      lead = checkLead(summary);
    }
    assert.deepEqual(missingLead(summary), [], "model left a required Lead section empty");
    assert.deepEqual(missingGlue(summary), [], "model left planned strings glue empty");
    const stringsNotes: (Note & { velocity: number })[] = summary.tracks.find(({ track_id }: Body) => track_id === stringsId).notes;
    for (const note of stringsNotes) {
      assert.ok(stringsSections.some(({ start_bar, end_bar }) => note.start >= start_bar * 4 &&
        note.start + note.length <= end_bar * 4), "unexpected strings MIDI outside planned sections");
    }
    const stringsPerformance = stringsSections.map(({ id, role, start_bar, end_bar }) => {
      const notes = stringsNotes.filter(({ start }) => start >= start_bar * 4 && start < end_bar * 4);
      return { id, role, start_bar, end_bar, notes: notes.length,
        max_velocity: Math.max(...notes.map(({ velocity }) => velocity)) };
    });
    assert.ok(stringsPerformance[0]!.max_velocity < stringsPerformance[1]!.max_velocity,
      "Pre-Chorus strings must enter more gently than Chorus strings");
    assert.deepEqual(validatePhrasing(lead), [], "Lead breathing rests or opening handoff missing");
    assert.ok(memory.snapshot().transition_boundaries?.length, "model did not apply a transition");
    assert.deepEqual(model.probe.blockedToolCalls, []);
    assert.ok(model.probe.modelToolCalls.length > 0);
    await pi.close();
    pi = undefined;
    verifyBindings(summary);
    assert.equal(summary.timeline.bpm, song.bpm);
    for (const track of summary.tracks) {
      assert.ok(track.note_count > 0, "empty track " + track.track_id);
      const target = calibrated.gains_by_track[track.track_id];
      if (target !== undefined) assert.equal(track.mix.gain_db, target, "calibrated fader changed");
    }

    const projects = join(workspace, "projects");
    const projectDir = await findProject(projects);
    const exportFile = async (artifact: string, format: "wav" | "midi") => {
      const exported = await call("audition_render", "music_audition_render", {
        action: format === "wav" ? "export_wav" : "export_midi", artifact, ...(format === "wav" ? RANGE : {}),
      });
      const path = join(projectDir, artifact);
      assertIsolatedPath(workspace, path, "audition export");
      const bytes = await readFile(path);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      assert.equal(sha256, exported.sha256, "artifact export checksum mismatch");
      return { path, bytes, sha256 };
    };
    const audioAudit = (artifact: string) => call("analyze", "music_analyze", { mode: "audio", artifact });
    const setMaster = async (volume_db: number): Promise<number> => {
      const result = await call("mix", "music_mix", { action: "update", track_id: "master", volume_db });
      assert.equal(result.mix.gain_db, volume_db, "Master trim readback");
      return result.mix.gain_db;
    };
    // The V2 summary exposes track faders. Establish and read back unity on the post-FX Master.
    const currentGain = await setMaster(0);
    const pass1Artifact = "artifacts/pass-1.wav";
    const pass1File = await exportFile(pass1Artifact, "wav");
    const pass1 = await audioAudit(pass1Artifact);
    assert.equal(pass1.sha256, pass1File.sha256);
    assert.ok(pass1.non_silent && Number.isFinite(pass1.peak_dbfs));
    // The audio audit rounds peak to hundredths of a dB. Use the upper bound of that reading.
    const trim = mixPlan<number>({ peak: pass1.peak_dbfs + 0.005, currentGain, limits: MASTER_LIMITS });
    const finalGain = trim !== currentGain ? await setMaster(trim) : currentGain;

    await call("project", "music_project", { action: "save" });
    // Lite's documented project format exposes the persisted effects for audition verification.
    const saved: Body = JSON.parse(await readFile(join(projectDir, "project.mproj.json"), "utf8"));
    const stringsEq = saved.tracks.find(({ track_id }: Body) => track_id === stringsId)
      ?.effects.find(({ effect_id }: Body) => effect_id === "eq");
    assert.equal(stringsEq?.bypassed, false, "strings EQ must be active");
    const appliedEq = stringsEq.parameters;
    for (const [parameter, value] of Object.entries(STRINGS_EQ)) assert.equal(appliedEq[parameter], value, parameter);
    assert.equal(appliedEq.band3_gain, 0);
    assert.equal(appliedEq.band4_gain, 0);
    const wavName = song.id + ".wav";
    const midiName = song.id + ".mid";
    const wav = "artifacts/" + wavName;
    const audioFile = await exportFile(wav, "wav");
    const midiFile = await exportFile("artifacts/" + midiName, "midi");
    assert.equal(audioFile.bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(audioFile.bytes.toString("ascii", 8, 12), "WAVE");
    assert.equal(midiFile.bytes.toString("ascii", 0, 4), "MThd");
    assert.equal(midiFile.bytes.readUInt16BE(8), 1, "SMF type 1 required");
    assert.equal(midiFile.bytes.readUInt16BE(10), bindings.length + 1);
    const audio = await audioAudit(wav);
    const loudness = measureLoudness(audioFile.path);
    assert.equal(audio.sha256, audioFile.sha256);
    assert.equal(audio.non_silent, true);
    assert.equal(audio.clipped_samples, 0);
    assert.ok(audio.peak_dbfs <= MASTER_LIMITS.target_peak_dbfs && loudness.true_peak_dbtp < 0, "final Master peak exceeds headroom");
    assert.equal(audio.sample_rate, 48_000);
    assert.equal(audio.channels, 2);
    assert.ok(Math.abs(audio.duration_seconds - 32 * 4 * 60 / song.bpm) < 0.01, "WAV must span 32 bars");

    const symbolic = await call("analyze", "music_analyze", { mode: "midi", ...RANGE, sections });
    const stems = await call("analyze", "music_analyze", { mode: "stem_audit", ...RANGE });
    const chorusStems = await call("analyze", "music_analyze", { mode: "stem_audit", section_id: stringsSections[1]!.id });
    const form = await call("analyze", "music_analyze", { mode: "form_audit", sections, artifact: wav });
    assert.ok(form.wav_analyzed && Number.isFinite(form.macro_metrics.chorus_vs_verse_delta_db));
    assert.ok(Number.isFinite(symbolic.ctnctr) && Number.isFinite(symbolic.pcs));
    const lil = symbolic.lil_warnings.filter(({ code }: Body) => code === "lil_actual_warning");
    assert.equal(lil.length, 0, "actual low-interval-limit warnings");
    const rms = stems.stems.map(({ rms_dbfs }: Body) => rms_dbfs);
    assert.equal(stems.policy_id, POLICY);
    assert.equal(rms.length, bindings.length);
    assert.ok(rms.every(Number.isFinite));

    verifyStringsStem(stems, "Full song");
    verifyStringsStem(chorusStems, "Chorus");
    assert.ok(stems.stems.every(({ role, status }: Body) => role === "strings" || status === "audible"),
      "all four other stems must be audible");
    for (const [name, file] of [[wavName, audioFile], [midiName, midiFile]] as const) {
      const staged = join(isolation, name);
      const destination = join(OUTPUT, name);
      assertIsolatedPath(ROOT, destination, "published artifact");
      await copyFile(file.path, staged);
      await rename(staged, destination);
    }
    return {
      id: song.id, passed: true, style: song.style, bpm: summary.timeline.bpm, key: setup.blueprint.key,
      form_id: setup.blueprint.form_id, bars: RANGE.end_bar, balance_policy: POLICY, soundbox_mix_profile: PROFILE,
      soundbox: setup.soundbox_mix_applied, sound_bindings: bindings, calibration: { ...calibration, ...calibrated },
      elapsed_ms: Date.now() - started, llm_turns: turns, llm_tool_calls: [...model.probe.modelToolCalls],
      tool_evidence: evidence, motif, lead_phrasing: lead, transition_boundaries: memory.snapshot().transition_boundaries,
      master_trim: { pass_1_peak_dbfs: pass1.peak_dbfs, pass_1_clipped_samples: pass1.clipped_samples,
        initial_gain_db: currentGain, final_gain_db: finalGain, ...MASTER_LIMITS },
      wav: { file: wavName, bytes: audioFile.bytes.length, ...audio, ...loudness },
      midi: { file: midiName, bytes: midiFile.bytes.length, sha256: midiFile.sha256, format: 1, tracks: midiFile.bytes.readUInt16BE(10) },
      actual_lil_warning_count: lil.length, lil_actual_warnings: lil, ctnctr: symbolic.ctnctr, pcs: symbolic.pcs,
      chorus_vs_verse_delta_db: form.macro_metrics.chorus_vs_verse_delta_db,
      stem_rms_spread_db: Math.max(...rms) - Math.min(...rms), stem_audit: stems, form_audit: form,
      strings_restraint: { section_plan: sectionPlan, performance: stringsPerformance,
        target_relative_rms_db: STRINGS_TARGET_RELATIVE_RMS_DB, eq: appliedEq, chorus_stem_audit: chorusStems },
    };
  } catch (error) {
    await writeReport(join(isolation, "incomplete.json"), { evidence, turns });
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

async function findProject(projects: string) {
  const dirs = (await readdir(projects, { withFileTypes: true })).filter((entry) => entry.isDirectory());
  assert.equal(dirs.length, 1, "expected one project in the isolated MCP workspace");
  return join(projects, dirs[0]!.name);
}

async function writeReport(path: string, report: Fields) {
  assertIsolatedPath(ROOT, path, "audition report");
  const json = JSON.stringify(report, (_key, value: unknown) => typeof value === "string" ? redactText(value) : value, 2);
  await writeFile(path, json + "\n");
}

async function main() {
  const started = Date.now();
  const hostBefore = await snapshotHostPi();
  assert.equal(await countWritableReferenceFiles(ROOT), 0, "reference Pi contains writable files");
  assert.deepEqual(residualMusicProcessIds(), [], "existing engine/MCP processes");
  assert.equal(ENGINE.HME_ENGINE_KIND, "lite", "this audition requires Lite");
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
        const result = await runSong(song, runRoot, profile);
        songs.push(result);
        console.log(song.id, result.passed ? "PASS" : "AUDIT_FAIL", "LUFS", result.wav.integrated_lufs);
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
    const passed = songs.length === SONGS.length && songs.every((song) => song.passed)
      && host_pi_snapshot_diff === 0 && reference_pi_writable_files === 0 && residual_process_count === 0;
    const path = join(runRoot, "report.json");
    const destination = join(OUTPUT, "report.json");
    assertIsolatedPath(ROOT, destination, "published audition report");
    await writeReport(path, {
      status: passed ? "PASS" : "FAIL", elapsed_ms: Date.now() - started, date_utc: new Date().toISOString(),
      profile: { model_id: profile.modelId, tool_profile: "v2", tool_count: 10, engine: "lite" },
      songs, failures, host_pi_snapshot_diff, reference_pi_writable_files, residual_process_count,
    });
    await rename(path, destination);
    console.log("HOST_PI_SNAPSHOT_DIFF=" + host_pi_snapshot_diff);
    console.log("REFERENCE_PI_WRITABLE_FILES=" + reference_pi_writable_files);
    console.log("RESIDUAL_PROCESSES=" + residual_process_count);
    console.log("V32A_LIVE_LLM_AUDITION=" + (passed ? "PASS" : "FAIL"));
    if (!passed) process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error("V32A_LIVE_LLM_AUDITION=FAIL", redactText(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
