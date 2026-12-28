import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { CapabilityResponse } from "../packages/integration-port/src/index.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { WorkbenchCommands, type WorkbenchCommandResult } from "../packages/pi-core/src/workbench-commands.ts";
import { AudioReadingStore } from "../packages/runtime-core/src/audio-reading-store.ts";

const source_skeleton = {
  key: "C",
  sections: [{ section_id: "verse", start_bar: 0, end_bar: 2, chords: ["C", "F"] }],
};
const confirmed = { source_skeleton, skeleton_confirmed: true };
const bundle = {
  manifest: { bundle_id: "audio.reference", validity: "valid", amt: { provider: "fixture", transcription_tier: "draft" } },
  confidence: 0.8,
  skeleton: {
    sections: [{}], bars: [{}], time_mapping: { bpm: 110, meter: { numerator: 4, denominator: 4 } },
    tracks: [{ role: "lead", name: "Lead", channel: 2, notes: [{ pitch: 72, start: 0, length: 1, velocity: 80 }] }],
  },
  style: { role_profiles: { lead: { sound_id: "gm", preset_id: "gm.flute" } } },
};
const preview_id = "b".repeat(64);
const response = (result: unknown, overrides: Partial<CapabilityResponse> = {}): CapabilityResponse =>
  ({ operation_id: "test", operationId: "test", status: "succeeded", summary: "opaque response", result, ...overrides });

function assertResult(result: WorkbenchCommandResult, status: WorkbenchCommandResult["status"], code: string) {
  assert.deepEqual(Object.keys(result).sort(), ["code", "data", "message", "ok", "status"]);
  assert.equal(result.ok, status === "succeeded");
  assert.equal(result.status, status);
  assert.equal(result.code, code);
  assert.equal(typeof result.message, "string");
}

test("restyle resolves Chinese and English style text and asks for a confirmed skeleton before dispatch", async () => {
  const calls: Record<string, unknown>[] = [];
  const commands = new WorkbenchCommands({ taskId: "restyle", engineKind: "lite", memory: new MusicInvariantsMemory(),
    invoke: async (tool, _id, input) => {
      assert.equal(tool, "music_arrange");
      calls.push(input);
      return response({ checkpoint_id: "ckpt-a", revision: 42 });
    },
  });

  const request = "换成温暖的爵士摇摆，用钢琴，速度 105 BPM";
  const guided = await commands.executeRestyle(request, { source_skeleton });
  assertResult(guided, "needs_input", "confirmed_skeleton_required");
  assert.equal(guided.data.styleId, "jazz_swing");
  assert.deepEqual(guided.data.hints, { text: request, bpm: 105 });
  assert.deepEqual(guided.data.missingFields, ["skeleton_confirmed"]);
  assert.equal(guided.data.nextAction, "confirm_skeleton");
  assert.equal(guided.data.written, false);
  assert.match(guided.message, /核对并确认/);

  const missing = await commands.executeRestyle("");
  assertResult(missing, "needs_input", "style_required");
  assert.deepEqual(missing.data.missingFields, ["style_id", "source_skeleton", "skeleton_confirmed"]);
  const ambiguous = await commands.executeRestyle("folk or electronic", confirmed);
  assertResult(ambiguous, "needs_input", "style_ambiguous");
  assert.deepEqual(ambiguous.data.styleCandidates, ["acoustic_folk", "electronic"]);
  assert.deepEqual(ambiguous.data.missingFields, ["style_id"]);
  assert.equal(calls.length, 0);

  const result = await commands.executeRestyle("warm acoustic folk with piano", confirmed);
  assertResult(result, "succeeded", "restyle_applied");
  assert.equal(result.data.styleId, "acoustic_folk");
  assert.equal(result.data.projectWritten, true);
  assert.equal(result.data.written, true);
  assert.equal(result.data.writeUncertain, false);
  assert.equal(result.data.checkpointId, "ckpt-a");
  assert.equal(result.data.rearrangementOnly, true);
  assert.equal(result.data.revision, 42);
  assert.equal(result.data.nextAction, "play");
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].source_skeleton, source_skeleton);
  assert.equal(calls[0].skeleton_confirmed, true);
  assert.equal(calls[0].allow_lead_swing, undefined);
  assert.equal(calls[0].allow_effects, undefined);
  assert.equal(calls[0].bpm, undefined);
});

test("restyle keeps positional JSON and uses its structured result for slash notifications", async () => {
  const calls: Record<string, unknown>[] = [];
  const memory = MusicInvariantsMemory.fromSnapshot({ revision: 30 });
  const commands = new WorkbenchCommands({ taskId: "restyle-json", engineKind: "lite", memory,
    invoke: async (tool, _id, input) => {
      if (tool === "music_style") {
        if (input.action === "arranger_list") return response({ arrangers: [{
          arranger_id: "custom.arranger", builtin: false, supported_styles: ["custom.style"],
          supported_forms: ["custom_form"], supported_meters: [{ numerator: 4, denominator: 4 }],
          delegatable_stages: ["accompaniment", "glue"], glue_roles: ["strings"],
        }] });
        if (input.action === "get") return response({ profile: { style_id: input.style_id } });
        if (input.action === "form_get") return response({ form: { form_id: input.form_id } });
      }
      if (tool === "music_inspect") return response({ revision: 30, timeline: { numerator: 4, denominator: 4 } });
      assert.equal(tool, "music_arrange");
      calls.push(input);
      return response({ checkpoint_id: "ckpt-json", lead_swing_adapted: true });
    },
  });

  const malformed = await commands.executeRestyle('band_rock {"source_skeleton":');
  assertResult(malformed, "needs_input", "invalid_restyle_json");
  assert.deepEqual(malformed.data.missingFields, ["parameters"]);
  assert.match(malformed.message, /请检查.*JSON/);
  const args = "custom.style " + JSON.stringify({
    ...confirmed, form_id: "custom_form", reharmonize_mode: "color", mix_preset: "dry_lofi",
    pack_id: "custom_pack", role_sound_overrides: { bass: { sound_id: "gm", preset_id: "gm.bass" } },
    allow_lead_swing: true, allow_effects: true, allow_automation: false, calibrate_band: true,
    balance_from_bundle_id: "audio.mix",
  }, null, 2);
  const result = await commands.executeRestyle(args);
  assertResult(result, "succeeded", "restyle_applied");
  assert.equal(result.data.checkpointId, "ckpt-json");
  assert.equal(result.data.rearrangementOnly, false);
  assert.deepEqual(calls[0], {
    action: "rearrange_with_style", ...confirmed,
    style_recipe: {
      form_layer: { form_id: "custom_form" },
      harmony_layer: { style_id: "custom.style", reharmonize_mode: "color" },
      arrangement_layers: { drums_groove: "custom.arranger", bass: "custom.arranger", harmony_comping: "custom.arranger",
        strings_pad: "custom.arranger", lead_phrasing: "inherit" },
      instrument_layer: { pack_id: "custom_pack", role_sound_overrides: { bass: { sound_id: "gm", preset_id: "gm.bass" } } },
      mix_layer: { preset: "dry_lofi" },
    },
    allow_lead_swing: true, allow_effects: true, calibrate_band: true, balance_from_bundle_id: "audio.mix",
    expected_revision: memory.snapshot().revision,
  });

  const notices: Array<[string, string | undefined]> = [];
  await commands.run("restyle", args, (message, level) => notices.push([message, level]));
  await commands.run("restyle", "jazz", (message, level) => notices.push([message, level]));
  assert.deepEqual(calls, [calls[0], calls[0]]);
  assert.deepEqual(notices[0], [result.message, "info"]);
  assert.match(notices[0][0], /\/checkpoint restore ckpt-json$/u);
  assert.deepEqual(notices[1], [(await commands.executeRestyle("jazz")).message, "warning"]);

  const style_recipe = calls[0].style_recipe;
  await commands.run("fuse", JSON.stringify({ ...confirmed, style_recipe }), (message) => assert.match(message, /ckpt-json/u));
  assert.deepEqual(calls[2].style_recipe, style_recipe);
});

test("restyle uses tool results to distinguish rejected, rolled-back, and uncertain writes", async () => {
  let result = response({ details: { missing_roles: ["bass"] } }, { status: "rejected", error_code: "pack_role_missing" });
  const commands = new WorkbenchCommands({ taskId: "restyle-failure", engineKind: "lite", memory: new MusicInvariantsMemory(),
    invoke: async () => result });
  const args = "electronic " + JSON.stringify({ ...confirmed, pack_id: "fixture" });

  const missing = await commands.executeRestyle(args);
  assertResult(missing, "needs_input", "pack_role_missing");
  assert.deepEqual(missing.data.missingRoles, ["bass"]);
  assert.equal(missing.data.written, false);
  assert.equal(missing.data.writeUncertain, false);

  result = response({ details: { checkpoint_id: "ckpt-recovery", rollback_status: "rolled_back" } }, {
    status: "partial_failure", error_code: "rearrange_write_failed", recovery_hint: "inspect_project_and_checkpoint",
  });
  const rolledBack = await commands.executeRestyle(args);
  assertResult(rolledBack, "partial_failure", "rearrange_write_failed");
  assert.equal(rolledBack.data.writeUncertain, false);
  assert.equal(rolledBack.data.projectWritten, false);
  assert.equal(rolledBack.data.checkpointId, "ckpt-recovery");
  assert.equal(rolledBack.data.rollbackStatus, "rolled_back");
  assert.equal(rolledBack.data.nextAction, "inspect");

  result = response({}, { status: "uncertain", error_code: "write_response_lost" });
  const unknown = await commands.executeRestyle(args);
  assertResult(unknown, "uncertain", "write_response_lost");
  assert.equal(unknown.data.projectWritten, false);
  assert.equal(unknown.data.writeUncertain, true);
  assert.equal(unknown.data.nextAction, "inspect");
});

test("imitate guides missing and ambiguous references and resolves prose or a quoted positional path", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "workbench-commands-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace");
  const audio = join(root, "audio");
  await Promise.all([mkdir(workspace), mkdir(audio)]);
  const path = join(audio, "take provider=example.wav");
  await writeFile(path, "audio fixture");
  const readings = new AudioReadingStore(root, "imitate");
  const sha = "a".repeat(64);
  const source = "ref://audio_0/take provider=example.wav";
  const report = { report_kind: "audio_reading", sha256: sha, audio_id: sha.slice(0, 16), reading_key: sha + ":test", source_ref: source };
  await readings.saveReport(report, report, { source_locator: { kind: "reference", reference_path: source } });

  const calls: Record<string, unknown>[] = [];
  const commands = new WorkbenchCommands({ taskId: "imitate", engineKind: "lite", memory: new MusicInvariantsMemory(),
    workspace, allowedAudioDirs: [audio], audioReadings: readings,
    invoke: async (_tool, _id, input) => {
      calls.push(input);
      if (input.action === "learn_reference_bundle") return response({ preview_id, bundle });
      if (input.action === "suggest_reference_packs") return response({ suggestions: [] });
      assert.equal(input.action, "save_reference_bundle");
      return response({ bundle });
    },
  });

  const missing = await commands.executeImitate("温暖的爵士，钢琴，95 BPM");
  assertResult(missing, "needs_reference", "reference_required");
  assert.deepEqual(missing.data.missingFields, ["reference"]);
  assert.equal(missing.data.hints?.bpm, 95);
  assert.equal(missing.data.nextAction, "choose_reference");
  const ambiguous = await commands.executeImitate('Use the last audio or "another take.wav"');
  assertResult(ambiguous, "needs_reference", "reference_ambiguous");
  assert.equal(ambiguous.data.written, false);
  const noPreview = await commands.executeImitate("save");
  assertResult(noPreview, "needs_reference", "reference_preview_required");
  assert.equal(calls.length, 0);

  const preview = await commands.executeImitate("参考上次读取的音频，偏轻柔，provider=deterministic_draft");
  assertResult(preview, "succeeded", "reference_previewed");
  assert.equal(preview.data.previewId, preview_id);
  assert.equal(preview.data.written, false);
  assert.equal(preview.data.nextAction, "save_reference");
  assert.deepEqual(preview.data.matches, []);
  assert.equal(calls[0].reference_path, source);
  assert.equal(calls[0].expected_sha256, sha);
  assert.equal(calls[0].provider, "deterministic_draft");

  const notices: string[] = [];
  await commands.run("imitate", '"' + path + '" provider=auto', (message) => notices.push(message));
  assert.equal(calls[2].reference_path, source);
  assert.equal(calls[2].provider, "auto");
  assert.match(notices.join("\n"), /参考 DNA 预览.*audio\.reference/u);
  const saved = await commands.executeImitate("save allow-low-confidence");
  assertResult(saved, "succeeded", "reference_saved");
  assert.equal(saved.data.written, true);
  assert.equal(saved.data.projectWritten, false);
  assert.equal(saved.data.bundleId, bundle.manifest.bundle_id);
  assert.equal(saved.data.nextAction, "matches");
  assert.equal(calls[4].preview_id, preview_id);
  assert.equal(calls[4].allow_low_confidence_save, true);

  const { signal } = new AbortController();
  const transcription = new WorkbenchCommands({ taskId: "imitate", engineKind: "lite", memory: new MusicInvariantsMemory(),
    workspace, allowedAudioDirs: [audio], audioReadings: readings,
    invoke: async (tool, _id, input, received) => {
      assert.equal(received, signal);
      assert.equal(tool, "music_analyze");
      calls.push(input);
      return response({ transcription_tier: "draft", provider: input.provider });
    },
  });
  await transcription.run("transcribe", "providers", () => {}, signal);
  await transcription.run("transcribe", "last provider=deterministic_draft out=take.mid", () => {}, signal);
  assert.deepEqual(calls.slice(5), [
    { mode: "audio_transcribe", list_providers_only: true },
    { mode: "audio_transcribe", reference_path: source, expected_sha256: sha, provider: "deterministic_draft", output_artifact: "take.mid" },
  ]);
});

test("imitate preserves confirmed generation progress when a later write loses its response", async () => {
  const calls: Record<string, unknown>[] = [];
  const commands = new WorkbenchCommands({ taskId: "generate", engineKind: "lite", memory: new MusicInvariantsMemory(),
    initialState: { schema_version: 1, task_id: "generate", engine_kind: "lite", updated_at: "", reference_bundle_id: bundle.manifest.bundle_id },
    invoke: async (_tool, _id, input) => {
      calls.push(input);
      switch (input.action) {
        case "get_reference_bundle": return response({ bundle });
        case "create": return response({ project_ref: "projects/generated", session_id: "s" });
        case "create_track": return response({ track_id: "lead" });
        case "edit_midi": throw new Error("transport lost");
        default: return response({});
      }
    },
  });
  const result = await commands.executeImitate("generate");
  assertResult(result, "uncertain", "imitate_failed");
  assert.equal(result.data.projectWritten, true);
  assert.equal(result.data.writeUncertain, true);
  assert.equal(result.data.notesWritten, 0);
  assert.equal(result.data.nextAction, "inspect");
  assert.deepEqual(calls.at(-1)?.notes, [{ ...bundle.skeleton.tracks[0].notes[0], channel: 2 }]);
});

test("imitate stops at cancellation and keeps only previously confirmed generation progress", async () => {
  const steps = ["get_reference_bundle", "inspect", "set_timeline", "create_track", "bind", "edit_midi"];
  for (const stop of steps) {
    const controller = new AbortController();
    const calls: string[] = [];
    const commands = new WorkbenchCommands({ taskId: "cancel", engineKind: "lite", memory: new MusicInvariantsMemory(),
      initialState: { schema_version: 1, task_id: "cancel", engine_kind: "lite", updated_at: "",
        reference_bundle_id: bundle.manifest.bundle_id, active_project_ref: "projects/current" },
      resumedSummary: { tracks: [] },
      invoke: async (tool, _id, input, signal) => {
        assert.equal(signal, controller.signal);
        const step = tool === "music_inspect" ? "inspect" : String(input.action);
        calls.push(step);
        if (step === stop) controller.abort();
        return response(step === "get_reference_bundle" ? { bundle } : step === "create_track" ? { track_id: "lead" } : {});
      },
    });
    const result = await commands.executeImitate("generate", controller.signal);
    const written = steps.indexOf(stop) >= 2;
    assert.deepEqual(calls, steps.slice(0, steps.indexOf(stop) + 1));
    assertResult(result, written ? "partial_failure" : "failed", "imitate_failed");
    assert.equal(result.data.projectWritten, written);
    assert.equal(result.data.written, written);
    assert.equal(result.data.writeUncertain, false);
    assert.equal(result.data.nextAction, written ? "inspect" : undefined);
    if (stop === "edit_midi") assert.equal(result.data.notesWritten, 1);
  }
});

test("unconfirmed revisions require inspection before any dependent write or audition", async () => {
  const calls: string[] = [];
  const controller = new AbortController();
  const commands = new WorkbenchCommands({ taskId: "unconfirmed", engineKind: "lite", memory: new MusicInvariantsMemory(),
    initialState: { schema_version: 1, task_id: "unconfirmed", engine_kind: "lite", updated_at: "",
      reference_bundle_id: bundle.manifest.bundle_id },
    invoke: async (_tool, _id, input, signal) => {
      assert.equal(signal, controller.signal);
      calls.push(String(input.action));
      if (input.action === "get_reference_bundle") return response({ bundle });
      return response({ project_ref: "projects/unconfirmed", checkpoint_id: "ckpt" }, { revision: 41, revision_confirmed: false });
    },
  });
  for (const result of [await commands.executeRestyle("jazz", confirmed, controller.signal),
    await commands.executeImitate("generate", controller.signal)]) {
    assert.equal(result.ok, false);
    assert.equal(result.status, "uncertain");
    assert.equal(result.data.writeUncertain, true);
    assert.equal(result.data.written, false);
    assert.equal(result.data.projectWritten, false);
    assert.equal(result.data.revision, undefined);
    assert.equal(result.data.nextAction, "inspect");
  }
  assert.deepEqual(calls, ["rearrange_with_style", "get_reference_bundle", "create"]);
  controller.abort();
  const cancelled = await commands.executeRestyle("jazz", confirmed, controller.signal);
  assert.equal(cancelled.status, "failed");
  assert.equal(cancelled.data.writeUncertain, false);
  assert.equal(calls.length, 3);
});
