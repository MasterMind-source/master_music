import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import test from "node:test";
import type { CapabilityOperation } from "../packages/integration-port/src/index.ts";
import { McpCapabilityPort, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";
import { FullSongOrchestrator } from "../packages/music-domain/src/full-song-orchestrator.ts";
import { MusicInvariantsMemory, sectionNeedsLead, type SectionAnchor } from "../packages/music-domain/src/music-memory.ts";
import {
  capabilityResultBody, createMusicToolExecutor, syncMusicMemoryFromResult, V2_MUSIC_TOOL_NAMES, v2ToolDescriptions, v2ToolSchemas,
} from "../packages/pi-core/src/v2-tools-contract.ts";
import { musicEngineEnv, residualMusicProcessIds } from "../scripts/music-engine-env.ts";

const grid = { beats_per_bar: 4, steps_per_bar: 16, primary_accents: [0, 8], secondary_accents: [4, 12], phrase_breath_bars: 4 };
const legacySpec = {
  policy_id: "default_balanced", taste_profile_id: "sparse", groove_provider_id: "default_groove",
  groove_grid: grid,
  section_budgets: [
    { section_id: "anchor", max_active_layers: 2, foreground: ["lead"], effective_active_roles: ["lead", "bass"] },
    { section_id: "later", max_active_layers: 1, foreground: [], effective_active_roles: ["harmony"] },
  ],
};

test("A18 ten V2 tools advertise the optional hybrid preferences and Soundbox profiles", () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.deepEqual(Object.keys(v2ToolSchemas), [...V2_MUSIC_TOOL_NAMES]);
  const id = { type: "string", minLength: 1 };
  const realizers = { type: "object", propertyNames: { minLength: 1 }, additionalProperties: id };
  const overrides = { ...realizers, additionalProperties: realizers };
  for (const name of ["music_style", "music_arrange"] as const) {
    const { properties, required } = v2ToolSchemas[name] as { properties: Record<string, unknown>; required: string[] };
    assert.deepEqual(properties.arrangement_preset, id);
    assert.deepEqual(properties.realizer_ids, realizers);
    assert.deepEqual(properties.section_realizer_overrides, overrides);
    assert.deepEqual(required, ["action"]);
    assert.deepEqual(properties.apply_soundbox_mix, name === "music_arrange" ? { type: "boolean" } : undefined);
    assert.deepEqual(properties.soundbox_mix_profile, name === "music_arrange"
      ? { type: "string", enum: ["v31_basic", "v32_glued"] } : undefined);
  }
  assert.match(v2ToolDescriptions.music_style, /seam_list.*arrangement_presets.*taste_profiles.*groove_providers.*instrument_realizers.*balance_policies/u);
});

test("A18 V3.0-P2 fixed inv_hash survives and hybrid fields validate, freeze and round-trip", () => {
  // Captured from V3.0-P2 commit 7c90535. The earlier three fixed hashes are exercised in A17.
  const memory = MusicInvariantsMemory.fromSnapshot({ arrangement_spec: legacySpec });
  const legacy = memory.snapshot();
  assert.equal(legacy.hash, "a020d70c9271d9d4");
  assert.match(memory.toCompactAnchor(), /inv_hash=a020d70c9271d9d4$/u);
  for (const key of ["arrangement_preset", "section_realizer_overrides"]) {
    assert.equal(Object.hasOwn(legacy.arrangement_spec!, key), false);
  }

  const hybrid = {
    arrangement_preset: "pop_ballad_band",
    section_realizer_overrides: { anchor: { harmony: "guitar_fingerstyle_realizer" } },
  };
  const spec = { ...legacySpec, ...hybrid };
  const snapshot = memory.setArrangementSpec(spec).snapshot();
  assert.notEqual(snapshot.hash, legacy.hash);
  assert.deepEqual(snapshot.arrangement_spec, spec);
  hybrid.section_realizer_overrides.anchor.harmony = "other";
  const restored = MusicInvariantsMemory.fromSnapshot(JSON.parse(JSON.stringify(snapshot))).snapshot();
  assert.deepEqual(restored, snapshot);
  assert.equal(restored.arrangement_spec?.section_realizer_overrides?.anchor?.harmony, "guitar_fingerstyle_realizer");
  for (const value of [restored.arrangement_spec, restored.arrangement_spec?.section_realizer_overrides,
    restored.arrangement_spec?.section_realizer_overrides?.anchor]) assert.ok(Object.isFrozen(value));

  for (const bad of [
    { arrangement_preset: " " }, { arrangement_preset: null }, { section_realizer_overrides: [] },
    { section_realizer_overrides: { anchor: [] } }, { section_realizer_overrides: { "": {} } },
    { section_realizer_overrides: { anchor: { harmony: 4 } } },
  ]) {
    assert.throws(() => MusicInvariantsMemory.fromSnapshot({ arrangement_spec: { ...legacySpec, ...bad } }),
      /invalid arrangement_spec\.(arrangement_preset|section_realizer_overrides)/u);
  }
});

test("A18 Lead records the opening motif after a successful write and guides later sections", () => {
  const anchor = { id: "anchor", name: "Anchor", role: "chorus", start_bar: 0, end_bar: 4, accompaniment_done: true };
  const later = { id: "later", name: "Later", start_bar: 4, end_bar: 8, accompaniment_done: true,
    relation_to: { source_section_id: "anchor", variation_hint: "keep the pickup" } };
  const memory = new MusicInvariantsMemory().setSections([anchor, later]).setRoleMap({ t1: "lead" });
  memory.setArrangementSpec({ ...legacySpec, arrangement_preset: "pop_ballad_band" });
  const director = new FullSongOrchestrator();
  const first = director.planNextStep(memory);
  assert.equal(first?.stage, "lead_melody");
  assert.deepEqual(first.motifs, []);
  assert.match(first.guidance, /2–4 bar core motif \(pitch contour and rhythm hook\).*recorded as the motif anchor/u);
  assert.match(first.guidance, /1–2 beat breathing rest.*each 4-bar phrase/u);
  assert.match(first.guidance, /piano or guitar briefly take the foreground at intro, bridge, and interlude openings.*Feature strings.*when the user explicitly requests/u);
  const edit = { action: "edit_midi", track_id: "t1", notes: [
    { pitch: 76, start: 4, length: 1, velocity: 78 },
    { pitch: 72, start: 0, length: 1.5, velocity: 80 },
  ] };
  syncMusicMemoryFromResult(memory, { status: "failed" }, "music_arrange", edit);
  assert.deepEqual(memory.snapshot().motifs, []);
  syncMusicMemoryFromResult(memory, { status: "succeeded" }, "music_arrange", edit);
  const snapshot = memory.snapshot();
  assert.deepEqual(snapshot.motifs, [
    { motif_id: "lead_theme", section_id: "anchor", role: "lead", summary: "Pitch@beat/length: 72@0/1.5 76@4/1" },
  ]);
  for (const [role, cue] of [
    ["verse", /sparsely in a lower register/u], ["chorus", /higher register.*hook for payoff/u],
    ["hook", /higher register.*hook for payoff/u], ["bridge", /contrasting contour.*extra breathing space/u],
    ["outro", /Call back.*taper down/u],
  ] as const) {
    const variation = director.planNextStep(MusicInvariantsMemory.fromSnapshot({
      ...snapshot, sections: [snapshot.sections[0], { ...later, role }],
    }));
    assert.equal(variation?.stage, "lead_melody");
    assert.deepEqual(variation.motifs, snapshot.motifs);
    assert.match(variation.guidance, cue);
    assert.match(variation.guidance, /anchor \(keep the pickup\)/u);
    assert.match(variation.guidance, /primary accents at steps 0, 8.*every 4 bars/u);
  }
});

test("A18 accompaniment shows the preset and the active section's hybrid override", () => {
  const memory = new MusicInvariantsMemory().setSections([{ id: "anchor", name: "Anchor", start_bar: 0, end_bar: 4 }]);
  const director = new FullSongOrchestrator();
  memory.setArrangementSpec({ ...legacySpec, arrangement_preset: "pop_ballad_band" });
  assert.match(director.planNextStep(memory)!.guidance, /Hybrid arrangement: preset pop_ballad_band/u);
  memory.setArrangementSpec({ ...legacySpec, section_realizer_overrides: { anchor: { harmony: "guitar_fingerstyle_realizer" } } });
  assert.match(director.planNextStep(memory)!.guidance, /at most 2 active layers.*Hybrid arrangement: anchor overrides harmony=guitar_fingerstyle_realizer/u);
});

test("A18 accompaniment and glue keep slow strings and pads restrained by default", () => {
  const director = new FullSongOrchestrator();
  const section = { id: "anchor", name: "Anchor", role: "chorus", start_bar: 0, end_bar: 4,
    active_roles: ["harmony", "lead", "strings"] };
  const memory = MusicInvariantsMemory.fromSnapshot({ arrangement_spec: legacySpec }).setSections([section]);
  const checkGuidance = (stage: "accompaniment" | "glue") => {
    const before = memory.toCompactAnchor();
    const step = director.planNextStep(memory);
    assert.equal(step?.stage, stage);
    assert.match(step.guidance, /explicitly requests an orchestral, cinematic, or strings-forward texture/u);
    assert.match(step.guidance, /slow strings and pads soft and sparse.*Chorus or other climax lift.*light or tacet in quiet Intro, Verse, and Outro/u);
    assert.equal(memory.toCompactAnchor(), before);
    return step.action;
  };
  assert.equal(checkGuidance("accompaniment"), "compose_anchor");
  memory.bindSession("project", 1);
  memory.setRoleMap({ harmony: "harmony", lead: "lead", strings: "strings" });
  memory.setActiveArranger({ arranger_id: "generic_seam", mode: "delegate_stage",
    delegated_stages: ["accompaniment", "glue"] });
  assert.equal(checkGuidance("accompaniment"), "apply_arranger_stage");
  memory.setSections([{ ...section, accompaniment_done: true, lead_done: true }]);
  assert.equal(checkGuidance("glue"), "apply_arranger_stage");
});

type PlayedSection = SectionAnchor & { harmony_progression: string[] };
const pitchClasses: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 };

function leadPhrase(section: PlayedSection) {
  const high = section.role === "chorus";
  return section.harmony_progression.flatMap((chord, index) => {
    const bar = section.start_bar + index;
    if (bar >= section.end_bar || (!high && index % 2 === 1)) return [];
    const root = /^(?<note>[A-G])(?<accidental>[#b]?)/u.exec(chord)?.groups;
    assert.ok(root?.note, chord);
    const pc = (pitchClasses[root.note]! + (root.accidental === "#" ? 1 : root.accidental === "b" ? -1 : 0) + 12) % 12;
    return [
      { pitch: (high ? 72 : 60) + pc, start: bar * 4, length: 1.15, velocity: high ? 83 : 74 },
      { pitch: (high ? 72 : 60) + (pc + 7) % 12, start: bar * 4 + 1.5, length: high ? 1.25 : 0.75, velocity: high ? 79 : 68 },
    ];
  });
}

async function workspaceMusicProcesses(workspace: string): Promise<number[]> {
  const pids = residualMusicProcessIds();
  const matches = await Promise.all(pids.map(async (pid) => {
    const env = await readFile(`/proc/${pid}/environ`, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (["ENOENT", "ESRCH", "EACCES"].includes(error.code ?? "")) return "";
      throw error;
    });
    return env.split("\0").includes(`WORKSPACE=${workspace}`);
  }));
  return pids.filter((_, index) => matches[index]);
}

test("A18 real Agent Core → Integration MCP → Lite Engine renders two 32-bar hybrid arrangements", {
  timeout: 180_000,
  skip: process.env.HME_ENGINE_KIND === "ardour" ? "requires the Lite engine" : false,
}, async (t) => {
  const integration = resolve(import.meta.dirname, "../../music_integration");
  const engine = musicEngineEnv({ ...process.env, HME_ENGINE_KIND: "lite" });
  const soundfont = process.env.HME_FLUIDR3_GM_SF2 ?? "/usr/share/soundfonts/FluidR3_GM.sf2";
  assert.ok(existsSync(engine.HME_BINARY), `Lite Engine binary required: ${engine.HME_BINARY}`);
  assert.ok(existsSync(soundfont), `Local SF2 required: ${soundfont}`);

  const outputRoot = resolve(import.meta.dirname, "../build/a18-v31");
  await mkdir(outputRoot, { recursive: true });
  const output = await mkdtemp(join(outputRoot, "run-"));
  const workspace = join(output, "workspace");
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath,
    args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: integration,
    env: {
      PATH: "/usr/bin:/bin", ...engine, WORKSPACE: workspace, HOME: workspace, TMPDIR: workspace,
      HME_AUDIO_BACKEND: "dummy", HME_FLUIDR3_GM_SF2: soundfont,
    },
    toolProfile: "v2",
    defaultDeadlineMs: 60_000,
  }));
  const memory = new MusicInvariantsMemory();
  const director = new FullSongOrchestrator();
  const execute = createMusicToolExecutor(memory);
  let sequence = 0;
  const call = async (tool: string, operation: CapabilityOperation, input: Record<string, unknown>) => {
    const operation_id = `a18:${++sequence}`;
    const response = await execute(tool, input, { operation, operation_id, input }, (request) => port.invoke(request));
    const result = capabilityResultBody(response) as Record<string, any>;
    assert.equal(response.status, "succeeded", `${tool} ${input.action ?? input.mode ?? ""}: ${JSON.stringify(result)}`);
    return result;
  };
  const report: Record<string, unknown>[] = [];
  t.after(async () => {
    try {
      await port.close();
      assert.deepEqual(await workspaceMusicProcesses(workspace), [], "residual MCP or music-engine processes for A18");
      await writeFile(join(output, "report.json"), JSON.stringify({ residual_processes: 0, arrangements: report }, null, 2) + "\n");
      t.diagnostic(`WAVs and symbolic/acoustic report: ${relative(process.cwd(), output)}`);
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
  const tools = await port.connect();
  assert.deepEqual([...tools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
  const live = await workspaceMusicProcesses(workspace);
  assert.ok(live.includes(port.client.process?.pid ?? -1) && live.length >= 2, "MCP server and Lite Engine must both be live");
  const seams = await call("music_style", "style", { action: "seam_list" });
  assert.deepEqual(seams.arrangement_presets.map(({ preset_id }: { preset_id: string }) => preset_id).sort(), [
    "acoustic_folk_idiom", "band_rock_anthem", "cinematic_orchestral", "electronic_synthwave", "guofeng_ensemble",
    "jazz_combo_modular", "mandopop_ballad_ensemble", "modern_groove_rnb", "orchestral_symphonic", "pop_ballad_band",
  ]);

  for (const [arrangement_preset, style_id, sectionId, realizer] of [
    ["pop_ballad_band", "pop_ballad", "verse", "guitar_fingerstyle_realizer"],
    ["acoustic_folk_idiom", "acoustic_folk", "chorus", "pop_piano_comp_realizer"],
  ] as const) {
    await t.test(arrangement_preset, async () => {
      const range = { start_bar: 0, end_bar: 32 };
      const section_realizer_overrides = { [sectionId]: { harmony: realizer } };
      const preferences = { style_id, arrangement_preset, total_bars: 32, key: "C",
        roles: ["drums", "bass", "harmony", "lead", "strings"],
        realizer_ids: { strings: "orchestral_strings_realizer" }, section_realizer_overrides,
        // Give strings an exposed entry under the preset's intimate layer budget.
        ...(style_id === "acoustic_folk" ? { section_overrides: { intro: { active_roles: ["strings"] } } } : {}),
      };
      await call("music_project", "project", { action: "create", name: arrangement_preset });
      try {
        const preview = await call("music_style", "style", { action: "blueprint", ...preferences });
        const setup = await call("music_arrange", "arrange", { action: "setup_from_blueprint", ...preferences, apply_soundbox_mix: true });
        assert.equal(setup.blueprint.total_bars, 32);
        assert.deepEqual(setup.arrangement_spec, preview.arrangement_spec);
        assert.equal(setup.arrangement_spec.realizer_ids.strings, preferences.realizer_ids.strings);
        assert.equal(setup.arrangement_spec.section_realizer_overrides[sectionId].harmony, realizer);
        assert.equal(memory.snapshot().arrangement_spec?.arrangement_preset, arrangement_preset);
        assert.equal(memory.snapshot().arrangement_spec?.section_realizer_overrides?.[sectionId]?.harmony, realizer);
        assert.ok(setup.soundbox_mix_applied.reverbs_attached > 0, "Lite Soundbox reverb was not applied");

        const accompaniment = director.planNextStep(memory);
        assert.equal(accompaniment?.action, "apply_arranger_stage", JSON.stringify({
          active: memory.snapshot().active_arranger, revision: memory.snapshot().revision, role_map: memory.snapshot().role_map,
        }));
        assert.match(accompaniment.guidance, new RegExp(`preset ${arrangement_preset}`, "u"));
        const applyStage = (stage: string, operation_id: string, section_id?: string) => call("music_arrange", "arrange", {
          action: "apply_arranger_stage", arranger_id: "generic_seam", stage, ...(section_id ? { section_id } : range),
          expected_revision: memory.snapshot().revision, operation_id,
        });
        const skeleton = await applyStage("accompaniment", `${arrangement_preset}:skeleton`);
        assert.ok(skeleton.tracks_updated.length >= 3);
        assert.ok(skeleton.tracks_updated.every((track: { notes_written: number }) => track.notes_written > 0));
        const firstLead = director.planNextStep(memory);
        assert.equal(firstLead?.stage, "lead_melody");
        assert.match(firstLead.guidance, /2–4 bar core motif/u);
        const lead = setup.tracks.find(({ role }: { role: string }) => role === "lead");
        assert.ok(lead);
        const sections = setup.blueprint.sections as PlayedSection[];
        const theme = sections.find(({ id }) => id === firstLead.section.id)!;
        for (const section of [theme, ...sections.filter((section) => section !== theme && sectionNeedsLead(section))]) {
          const notes = leadPhrase(section);
          assert.ok(notes.length > 0, section.name);
          await call("music_arrange", "arrange", { action: "edit_midi", track_id: lead.track_id, notes });
        }
        assert.equal(memory.snapshot().motifs[0]?.section_id, theme.id);
        let glueNotes = 0;
        for (const section of sections.filter((section) => section.active_roles?.includes("strings"))) {
          const glue = await applyStage("glue", `${arrangement_preset}:glue:${section.id}`, section.id);
          for (const track of glue.tracks_updated ?? []) glueNotes += track.notes_written;
        }
        assert.ok(glueNotes > 0);

        const midi = await call("music_analyze", "analyze", { mode: "midi", ...range, sections });
        const actualViolations = midi.lil_warnings.filter(({ code }: { code: string }) => code === "lil_actual_warning");
        assert.deepEqual(actualViolations, []);
        assert.ok(Number.isFinite(midi.ctnctr) && Number.isFinite(midi.pcs));
        const artifact = `artifacts/${arrangement_preset}.wav`;
        // The legacy export operation is supported inside the advertised V2 batch tool.
        const batch = await call("music_batch", "batch", { steps: [{ op: "music_export_artifact", format: "wav", ...range, artifact }] });
        const wav = batch.steps[0].response;
        assert.equal(wav.artifact, artifact);
        assert.ok(wav.frames > 0 && wav.non_silent);
        const audio = await call("music_analyze", "analyze", { mode: "audio", artifact });
        assert.equal(audio.non_silent, true);
        assert.equal(audio.clipped_samples, 0);
        const stems = await call("music_analyze", "analyze", { mode: "stem_audit", ...range });
        assert.equal(stems.stems.length, preferences.roles.length);
        assert.ok(stems.stems.every(({ status }: { status: string }) => ["audible", "under_target"].includes(status)));
        const form = await call("music_analyze", "analyze", { mode: "form_audit", sections, artifact });
        assert.equal(form.wav_analyzed, true);
        assert.ok(Number.isFinite(form.macro_metrics.chorus_vs_verse_delta_db));
        const projectFiles = await readdir(join(workspace, "projects"), { recursive: true });
        const wavFile = projectFiles.find((file) => file.endsWith(`/${artifact}`));
        assert.ok(wavFile, artifact);
        const savedWav = `${arrangement_preset}.wav`;
        await rename(join(workspace, "projects", wavFile), join(output, savedWav));
        report.push({
          arrangement_preset, section_realizer_overrides, bars: 32, wav: savedWav, sha256: wav.sha256,
          symbolic: { actual_lil_violations: actualViolations.length, ctnctr: midi.ctnctr, pcs: midi.pcs },
          acoustic: {
            duration_seconds: wav.duration_seconds, non_silent: audio.non_silent, clipped_samples: audio.clipped_samples,
            approx_lufs: audio.approx_lufs, peak_dbfs: audio.peak_dbfs, stem_audit_passed: stems.passed,
            stem_blocking_flags: stems.blocking_flags, stems: stems.stems.map(({ role, status, peak_dbfs, rms_dbfs }: Record<string, unknown>) =>
              ({ role, status, peak_dbfs, rms_dbfs })),
            chorus_vs_verse_delta_db: form.macro_metrics.chorus_vs_verse_delta_db, form_flags: form.flag_codes,
          },
        });
      } finally {
        await call("music_project", "project", { action: "close" });
      }
    });
  }
});
