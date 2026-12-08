import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildLongFormPlan,
  evaluateArrangementHeuristics,
  evaluateTechnicalSelfCheck,
} from "../packages/music-domain/src/index.ts";
import { createRealPiSession, MUSIC_TOOL_NAMES } from "../packages/pi-core/src/real-pi.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";

test("A09 buildLongFormPlan generates seamless 16, 32, and 64 bar plans with dynamic energy curves", () => {
  for (const totalBars of [16, 32, 64]) {
    const plan = buildLongFormPlan({
      totalBars,
      style: totalBars === 32 ? "pop_ballad" : totalBars === 64 ? "cinematic" : "lofi_jazz",
      key: "C",
      bpm: 108,
      roles: ["drums", "bass", "harmony", "lead"],
    });
    assert.equal(plan.total_bars, totalBars);
    assert.equal(plan.evidence_layer, "heuristic");
    assert.equal(plan.sections.length, 6);
    assert.equal(plan.sections[0]!.start_bar, 0);
    assert.equal(plan.sections[plan.sections.length - 1]!.end_bar, totalBars);
    for (let i = 1; i < plan.sections.length; i += 1) {
      assert.equal(plan.sections[i]!.start_bar, plan.sections[i - 1]!.end_bar, "sections must be contiguous");
      assert.ok(plan.sections[i]!.end_bar > plan.sections[i]!.start_bar);
    }
    const chorus = plan.sections.find((s) => s.name === "Chorus")!;
    const intro = plan.sections.find((s) => s.name === "Intro")!;
    assert.ok(chorus.energy > intro.energy, "Chorus energy should exceed Intro energy");
  }
  assert.throws(() => buildLongFormPlan({ totalBars: 8, style: "pop_ballad", key: "C", bpm: 100 }));
  assert.throws(() => buildLongFormPlan({ totalBars: 128, style: "pop_ballad", key: "C", bpm: 100 }));
});

test("A09 evaluateArrangementHeuristics provides heuristic voice ranges, GM presets, and mix suggestions", () => {
  const h = evaluateArrangementHeuristics();
  assert.equal(h.evidence_layer, "heuristic");
  assert.equal(h.gm_presets.drums.preset_id, "gm.drums_standard");
  assert.equal(h.gm_presets.drums.midi_channel, 9);
  assert.equal(h.gm_presets.bass.preset_id, "gm.electric_bass_finger");
  assert.ok(h.voice_ranges.harmony.midi_min >= 55);
  assert.ok(h.mix_suggestions.bass.volume_db < 0);
});

test("A09 evaluateTechnicalSelfCheck enforces three-track separation and single-pass auto-remediation cap", () => {
  // 1. Clipping + low-end crowding -> AUTO_REMEDIATE_ONCE on attempt 0
  const fixOnce = evaluateTechnicalSelfCheck({
    audio: { evidence_layer: "fact", has_clipping: true, clipped_samples: 14, non_silent: true, technical_flags: ["clipping_detected"] },
    midi: {
      evidence_layer: "fact",
      low_end_crowding: [{ track_a: "trk-bass", track_b: "trk-keys", overlapping_beats: 4, max_pitch: 50 }],
      register_overlaps: [{ track_a: "trk-bass", track_b: "trk-keys", overlapping_beats: 4, pitch_range: [45, 50] }],
      technical_flags: ["low_end_crowding", "register_overlap_detected"],
    },
    attempt: 0,
    maxAutoFixes: 1,
  });
  assert.equal(fixOnce.decision, "AUTO_REMEDIATE_ONCE");
  assert.equal(fixOnce.human_audition_required, true);
  assert.ok(fixOnce.facts.includes("clipping_detected"));
  assert.ok(fixOnce.facts.includes("low_end_crowding"));
  assert.ok(fixOnce.remediation_actions.some((a) => a.kind === "mix_update"));
  assert.ok(fixOnce.remediation_actions.some((a) => a.kind === "midi_range_replace"));

  // 2. Attempt 1 with unresolved issues -> PARTIAL_ESCALATE_HUMAN (no infinite loop)
  const escalate = evaluateTechnicalSelfCheck({
    audio: { has_clipping: true, non_silent: true },
    attempt: 1,
    maxAutoFixes: 1,
  });
  assert.equal(escalate.decision, "PARTIAL_ESCALATE_HUMAN");
  assert.equal(escalate.human_audition_required, true);

  // 3. Clean facts -> PASS_TECHNICAL_AWAIT_HUMAN_AUDITION (still requires human audition!)
  const clean = evaluateTechnicalSelfCheck({
    audio: { evidence_layer: "fact", has_clipping: false, non_silent: true, silent_segments: [], technical_flags: [] },
    midi: { evidence_layer: "fact", register_overlaps: [], low_end_crowding: [], technical_flags: [] },
    attempt: 0,
  });
  assert.equal(clean.decision, "PASS_TECHNICAL_AWAIT_HUMAN_AUDITION");
  assert.equal(clean.human_audition_required, true);
  assert.equal(clean.remediation_actions.length, 0);
});

test("A09 isolated Pi exposes all 18 music tools including music_analyze_audio and music_analyze_midi", async () => {
  assert.equal(MUSIC_TOOL_NAMES.length, 18);
  assert.ok(MUSIC_TOOL_NAMES.includes("music_analyze_audio"));
  assert.ok(MUSIC_TOOL_NAMES.includes("music_analyze_midi"));

  const iso = await mkdtemp(join(tmpdir(), "a09-pi-18tools-"));
  const runtime = new RuntimeEngine("a09-tools", "sess-a09", "main");
  const invoked: string[] = [];
  const fakePort: CapabilityPort = {
    async invoke(req: CapabilityRequest): Promise<CapabilityResponse> {
      invoked.push(req.operation);
      return { operation_id: req.operation_id ?? "op", operationId: req.operation_id ?? "op", status: "succeeded", summary: "ok", result: { status: "succeeded" } };
    },
  };
  const handle = await createRealPiSession(iso, runtime, { fauxScenario: "probe", capabilityPort: fakePort, autoSettle: false });
  try {
    assert.equal(handle.probe.activeTools.length, 18);
    assert.ok(handle.probe.activeTools.includes("music_analyze_audio"));
    assert.ok(handle.probe.activeTools.includes("music_analyze_midi"));
    await handle.exercise("probe tools");
    assert.ok(!invoked.includes("inspect"));
  } finally {
    await handle.close();
  }
});
