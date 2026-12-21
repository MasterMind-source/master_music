import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { audioOperation, batchAudioOperation } from "../packages/integration-port/src/audio-operation.ts";
import { MusicInvariantsMemory } from "../packages/music-domain/src/music-memory.ts";
import { createSkillStore, createTurnSkills, parseSkill } from "../packages/pi-core/src/skills.ts";
import { createMusicToolExecutor, isReadOnlyMusicTool, v2ToolSchemas } from "../packages/pi-core/src/v2-tools-contract.ts";

test("MIDI reference uses staged read outside audio jobs and batches, and guards selected imports", async () => {
  const schema = v2ToolSchemas.music_style as Record<string, any>;
  const staged = { action: "learn_reference_bundle", staged_ref: "79b946df-1da5-48f4-976e-4d4654ad730e", source_sha256: "e".repeat(64) };
  assert.match(staged.staged_ref, new RegExp(schema.properties.staged_ref.pattern));
  assert.ok(schema.properties.midi_overrides.properties.trim_leading_silence);
  assert.equal(audioOperation("music_style", staged), undefined);
  assert.equal(isReadOnlyMusicTool("music_style", staged), true);
  assert.equal(batchAudioOperation([{ op: "music_batch", steps: [{ op: "music_style", ...staged }] }]), staged.action);
  const memory = new MusicInvariantsMemory();
  memory.resumeSession("s", 4);
  const lock = memory.lockScope({ target: "lead", start_bar: 0, end_bar: 2 });
  const execute = createMusicToolExecutor(memory);
  const input = { action: "import_reference_tracks", expected_revision: 4,
    bundle_id: "midi.reference_0123456789abcdef0123", reference_import: { import_id: "test", track_indexes: [0] } };
  const request = { operation: "style" as const, input };
  assert.equal((await execute("music_style", input, request, async () => assert.fail())).error_code, "locked_scope_violation");
  memory.unlockScope(lock.scope_id);
  const response = await execute("music_style", input, request, async () => ({
    operation_id: "i", operationId: "i", status: "succeeded", summary: "imported", revision: 5,
    result: { session_id: "s", revision: 5, tracks: [{ track_id: "piano" }],
      timeline: { bpm: 97, numerator: 7, denominator: 8, meter_map: [{ beat: 0 }] } },
  }));
  assert.equal(response.status, "succeeded");
  assert.equal(memory.snapshot().bpm, 97);
  assert.equal(memory.snapshot().track_roles.piano, "unknown");
});

test("serialized MIDI project skills enforce the UTF-8 budget before publication or authorization changes", t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "reference-skill-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createSkillStore(join(root, "builtin"), root, join(root, "user"));
  const id = "midi-reference-0123456789abcdef0123";
  const base = { id, category: "custom" as const, name: '曲 "一"', description: "参考", allow_implicit_invocation: false };
  const read = () => readFileSync(join(root, "skills", id, "SKILL.md"), "utf8");
  store.saveProject({ ...base, body: "" });
  const body = "x".repeat(8192 - Buffer.byteLength(read()) - 4) + "末\n";
  const skill = store.saveProject({ ...base, body });
  assert.equal(Buffer.byteLength(read()), 8192);
  assert.equal(parseSkill(read(), id).body, body);
  assert.equal(skill.mode, "off");
  store.setMode(id, "pinned", skill);
  store.setProjectPinned(id, true, skill);
  assert.throws(() => store.saveProject({ ...base, body: body + "x" }), /8192/);
  assert.equal(store.get(id).body, body);
  assert.ok(createTurnSkills(store.details(), "").context.includes(body));
  const original = read();
  // Unchanged body approval cannot bypass the serialized file cap.
  writeFileSync(join(root, "skills", id, "SKILL.md"), original.replace("category:", " \ncategory:"));
  assert.equal(store.get(id).bodySha256, skill.bodySha256);
  const oversized = createTurnSkills(store.details(), "$" + id);
  assert.equal(oversized.context, "");
  assert.deepEqual(oversized.warnings, ["skill_budget_exhausted: $" + id]);
  assert.throws(() => oversized.load({ action: "load", skill_id: id }, "large"), /skill_budget_exhausted/);
  const replaced = store.saveProject({ ...base, body: "新内容" });
  assert.equal(replaced.mode, "off");
  assert.equal(replaced.projectPinned, false);
  assert.throws(() => store.setMode(id, "pinned", skill), /已变更/);
  assert.equal(createTurnSkills(store.details(), "$" + id).context, "");
});

test("MIDI mounts and loads complete bodies within the 4, 12 and 24 KiB turn budgets", t => {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "midi-skill-budget-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createSkillStore(join(root, "builtin"), root, join(root, "user"));
  const midiIds = ["a", "b", "c"].map(prefix => "midi-reference-" + prefix.repeat(20));
  const bodies = midiIds.map(id => "音".repeat(2300) + id);
  for (const [index, id] of midiIds.entries()) {
    const skill = store.saveProject({ id, name: id, description: "MIDI", body: bodies[index] });
    store.setMode(id, "auto", skill);
  }
  const load = (id: string) => ({ action: "load", skill_id: id });
  const unrelated = createTurnSkills(store.details(), "调整混音");
  assert.equal(unrelated.context, "");
  assert.throws(() => unrelated.load(load(midiIds[0]), "unselected"), /skill_unavailable/);

  for (let index = 0; index < 25; index++) {
    const id = "user-" + String(index).padStart(2, "0");
    store.saveUser({ id, name: id, description: "编曲".repeat(38), body: "x".repeat(16384) });
  }
  store.setMode("user-00", "pinned");
  const turn = createTurnSkills(store.details(), midiIds.map(id => "$" + id).join(" "));
  const catalogStart = turn.context.indexOf("\n\nAvailable music skills");
  assert.ok(catalogStart > 0);
  assert.equal(Buffer.byteLength(turn.context.slice(0, catalogStart)), 12 * 1024);
  const catalog = turn.context.slice(catalogStart);
  assert.ok(Buffer.byteLength(catalog) > 3800 && Buffer.byteLength(catalog) <= 4 * 1024);
  assert.doesNotMatch(catalog, /midi-reference-/);
  assert.ok(turn.context.includes(bodies[0]));
  assert.doesNotMatch(turn.context, new RegExp("\\$" + midiIds[1]));
  assert.deepEqual(turn.warnings, midiIds.slice(1).map(id => "skill_budget_exhausted: $" + id));

  const loaded = turn.load(load(midiIds[1]), "midi");
  assert.equal(loaded, bodies[1]);
  assert.throws(() => turn.load(load(midiIds[2]), "too-large"), /skill_budget_exhausted/);
  const pad = turn.load(load("user-00"), "padding");
  const contextWithWarnings = [turn.context, ...turn.warnings].join("\n");
  assert.equal(Buffer.byteLength(contextWithWarnings + loaded + pad), 24 * 1024);
  assert.throws(() => turn.load(load(midiIds[0]), "exhausted"), /skill_budget_exhausted/);
});
