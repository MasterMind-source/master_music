const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const path = require("node:path");
const test = require("node:test");
const { answer, fault, invokeTool, listenModel, wireText } = require("./fixtures/model-response.cjs");
const tempDirectory = require("./fixtures/temp-directory.cjs");

const runtime = path.resolve(__dirname, "../build/runtime");
const sampleRate = 48_000;
const sourceFrames = 2 * sampleRate;
const peakLimit = -0.3;
const reply = "已完成检查。";
const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const noteRange = ({ start_frame, end_frame }) => ({ start_frame, end_frame });
const bindingOf = ({ txn_id, candidate_revision }) => ({ txn_id, candidate_revision });

function vocalWav(seconds = 2) {
  const frames = seconds * sampleRate;
  const wav = Buffer.alloc(44 + 2 * frames);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(2 * sampleRate, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(2 * frames, 40);
  // Sustained notes with silence between them.
  for (let second = 0; second < seconds; second++) {
    const hz = second % 2 ? 262 : 224;
    for (let frame = 4_800; frame < 40_800; frame++) {
      const phase = 2 * Math.PI * hz * frame / sampleRate;
      const envelope = Math.min(1, (frame - 4_800) / 960, (40_800 - frame) / 960);
      const sample = envelope * (0.57 * Math.sin(phase) + 0.08 * Math.sin(2 * phase));
      wav.writeInt16LE(Math.round(sample * 32767), 44 + 2 * (second * sampleRate + frame));
    }
  }
  return wav;
}

async function openFixture(t) {
  const { openTask } = await import("../build/runtime/session.mjs");
  const { PreviewMedia } = require("../dist/media.js");
  const parent = await tempDirectory("vocal-ai-retune-");
  const root = path.join(parent, "task");
  const media = new PreviewMedia();
  let task;
  t.after(async () => {
    media.clear();
    try { await task?.close(); }
    finally { await tempDirectory.remove(parent); }
  });
  task = await openTask(root, runtime, process.execPath);
  const ref = await fs.readFile(path.join(root, "desktop-project-ref"), "utf8");
  const project = path.join(root, ref, "project.mproj.json");
  return { task, parent, project, media };
}

async function localModel(t) {
  let turn;
  const baseUrl = await listenModel(t, async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const request = JSON.parse(Buffer.concat(chunks));
      // History compaction runs outside the scripted tool sequence.
      if (!request.tools?.length) return answer(res, "已检查人声音高并试听修音候选。");
      const step = turn.steps[turn.requests.length];
      turn.requests.push(request);
      if (!step) return answer(res, reply);
      const result = (index, error) => toolResult(request, turn.steps[index].id, error);
      invokeTool(res, step.id, step.name, step.argumentsFor(result));
    } catch (error) {
      turn.failure ??= error;
      fault(res, 400, { message: "Invalid retune fixture request" });
    }
  });
  const config = {
    protocol: "openai-completions", baseUrl,
    modelId: "vocal-retune-test", ptc: false,
  };
  return async (task, text, options, steps = []) => {
    turn = { requests: [], steps: steps.map(([name, argumentsFor]) => ({ name, argumentsFor, id: randomUUID() })) };
    const turnId = randomUUID();
    try {
      assert.equal(await task.chat(text, config, () => {}, undefined, undefined,
        { ...options, turnId, signal: t.signal }), reply);
    } finally {
      if (turn.failure) throw turn.failure;
    }
    assert.equal(turn.requests.length, steps.length + 1, "one model response per planned step plus the final answer");
    const first = turn.requests[0].messages.find(message => message.role === "system");
    assert.ok(first, "the worker supplied a system prompt");
    return {
      turnId, systemPrompt: wireText(first),
      context: turn.requests[0].messages.map(wireText).findLast(text => text.includes("\n\n本轮指令（来自编辑器）")),
      prefix: turn.requests[0].messages.slice(0, -1).map(wireText),
      result: (index, error) => toolResult(turn.requests[index + 1], turn.steps[index].id, error),
    };
  };
}

function toolResult(request, id, error) {
  const message = request.messages.find(row => row.role === "tool" && row.tool_call_id === id);
  assert.ok(message, `missing response for ${id}`);
  const body = JSON.parse(wireText(message));
  if (error) {
    assert.equal(body.error_code, error, wireText(message));
    return body;
  }
  assert.equal(body.status, "succeeded", wireText(message));
  assert.equal(body.error_code, undefined);
  return body;
}

function assertVocalPreview(result, binding, window, bypass) {
  assert.equal(result.state, "ACTIVE");
  assert.equal(result.preview_kind, "vocal");
  assert.equal(result.candidate_revision, binding.candidate_revision);
  assert.equal(result.sample_rate, sampleRate);
  assert.equal(result.start_samples, window.start_samples);
  assert.equal(result.end_samples, window.end_samples);
  assert.equal(result.content_samples, window.end_samples - window.start_samples);
  assert.equal(result.tail_samples, 0);
  assert.equal(result.bypass_vocal_edit, bypass);
  assert.match(result.audio_digest, /^[0-9a-f]{64}$/);
}

function assertHighlights(props, notes) {
  // Supply the loaded note window to the real canvas component, as in the
  // pointer tests. The note bubbles and highlight ranges both came from the task.
  const { outputFiles: [bundle] } = require("esbuild").buildSync({
    entryPoints: [path.join(__dirname, "../src/vocal-editor.tsx")],
    bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic", external: ["react"],
  });
  const react = {
    useState(initial) {
      let value = typeof initial === "function" ? initial() : initial;
      if (value?.pitch_frames) value = { notes, pitch_frames: [] };
      if (value?.dpr) value = { width: 800, height: 400, dpr: 1 };
      return [value, () => {}];
    },
    useRef: current => ({ current }), useMemo: compute => compute(),
    useSyncExternalStore() {}, useEffect() {}, useLayoutEffect() {},
  };
  const ui = { exports: {} };
  new Function("module", "require", "document", "getComputedStyle", bundle.text)(
    ui, name => name === "react" ? react : require(name), {},
    () => ({ getPropertyValue: () => "" }),
  );
  function findCanvas(node) {
    if (node?.props?.["data-testid"] === "vocal-editor-canvas") return node;
    for (const child of [node?.props?.children].flat(Infinity)) {
      const canvas = child && findCanvas(child);
      if (canvas) return canvas;
    }
  }
  function count(overrides) {
    const editor = ui.exports.VocalEditor({ ...props, ...overrides });
    const canvas = findCanvas(editor.type(editor.props));
    assert.ok(canvas, "VocalEditor exposes the canvas hook");
    return Number(canvas.props["data-ai-highlighted-count"]);
  }
  const edited = notes.filter(note => props.highlightedNoteRanges.some(range =>
    range.start_frame < note.end_frame && note.start_frame < range.end_frame));
  assert.equal(edited.length, 1, "the fixture edits one of its two note bubbles");
  assert.ok(notes.length > edited.length, "the second bubble must stay unhighlighted");
  assert.equal(count({}), edited.length);
  assert.equal(count({ highlightedNoteRanges: [] }), 0);
  assert.equal(count({ highlightedSourceSha256: "0".repeat(64) }), 0);
}

test("vocal guidance preserves all 20 official skill hashes and the 2055-byte catalog", async t => {
  const { skillReleases, verifiedSkills } = await import("../scripts/skill-resources.mjs");
  const { createSkillStore, createTurnSkills } = await import("../../music_agent_core/packages/pi-core/src/skills.ts");
  const root = await tempDirectory("vocal-retune-skills-");
  t.after(() => tempDirectory.remove(root));
  const directory = path.resolve(__dirname, "../../music_agent_core/skills");
  const pins = skillReleases["0.2.5"];
  assert.equal(sha256(JSON.stringify(pins, Object.keys(pins).sort())),
    "8d30528ae2f818f31ffe4a075ce43b43cda88c357c7e4d46c74b264135136bac");
  const source = await verifiedSkills(directory, "0.2.5");
  assert.equal(source.size, 20);
  assert.deepEqual(await verifiedSkills(path.join(runtime, "skills"), "0.2.5"), source);
  const skills = createSkillStore(directory, root, path.join(root, "user")).details();
  const catalog = createTurnSkills(skills, "续写这首钢琴曲");
  assert.deepEqual(catalog.refs(), []);
  assert.equal(Buffer.byteLength(catalog.context, "utf8"), 2055);
  assert.equal(sha256(catalog.context), "33b67731b03d796844699c4ad54b1a21c652a38ea552d4e6eadd1942be3d473b");
});

test("the unified vocal retune entry keeps VOCAL_GUIDANCE in the active user tail",
  { timeout: 60_000 }, async t => {
  const { vocalRetuneOption } = await import("../src/composer-options.ts");
  const { vocalRetuneDraft } = await import("../src/workspace-task.ts");
  const { VOCAL_GUIDANCE, VOCAL_MIX_GUIDANCE } = await import("../../music_agent_core/packages/music-domain/src/composition-guidance.ts");
  assert.equal(vocalRetuneOption.id, "vocal-retune");
  assert.equal(vocalRetuneOption.label, "人声录制与精修");
  assert.deepEqual(vocalRetuneDraft(""), {
    draft: vocalRetuneOption.prompt, vocalTask: "vocal-retune", chatMode: "edit",
  });
  assert.ok(VOCAL_GUIDANCE.includes("music_analyze(mode=vocal_notes"));
  const chat = await localModel(t);
  const { task } = await openFixture(t);
  const text = "请检查当前片段。";
  const neutral = await chat(task, text, {});
  assert.ok(!neutral.systemPrompt.includes(VOCAL_GUIDANCE));
  assert.ok(!neutral.context.includes(VOCAL_GUIDANCE));
  const draft = vocalRetuneDraft(text);
  assert.equal(draft.draft, text);
  const selected = await chat(task, draft.draft, { vocalTask: draft.vocalTask });
  assert.equal(selected.systemPrompt, neutral.systemPrompt);
  assert.ok(selected.context.includes(VOCAL_GUIDANCE));
  assert.ok(selected.context.startsWith(text + "\n\n本轮指令"));
  const inferred = await chat(task, "请修正人声音准。", {});
  assert.equal(inferred.systemPrompt, neutral.systemPrompt);
  assert.ok(inferred.context.includes(VOCAL_GUIDANCE));
  assert.ok(inferred.prefix.every(message => !message.includes(VOCAL_GUIDANCE)));
  assert.ok(!inferred.context.includes(VOCAL_MIX_GUIDANCE));
});

test("a pure MIDI pitch request leaves normal MIDI writes enabled", { timeout: 60_000 }, async t => {
  const { VOCAL_GUIDANCE } = await import("../../music_agent_core/packages/music-domain/src/composition-guidance.ts");
  const chat = await localModel(t);
  const { task } = await openFixture(t);
  const { addedTrack: track_id } = await task.add("Piano", "gm.piano");
  const turn = await chat(task, "纯 MIDI，只调整音高，不做人声修音。", {}, [
    ["music_arrange", () => ({ action: "edit_midi", track_id,
      notes: [{ start: 0, pitch: 64, length: 1, velocity: 80 }] })],
  ]);
  assert.ok(!turn.systemPrompt.includes(VOCAL_GUIDANCE));
  assert.ok(!turn.context.includes(VOCAL_GUIDANCE));
  assert.equal(turn.result(0).status, "succeeded");
  assert.equal((await task.summary()).tracks.find(track => track.track_id === track_id).note_count, 1);
});

test("an unpublished vocal drop clears the draft but keeps ordinary writes isolated for the rest of the turn",
  { timeout: 30_000 }, async t => {
  const { createDesktopChat } = await import("../src/chat-service.ts");
  const chat = await localModel(t);
  const root = await tempDirectory("vocal-drop-");
  let desktop;
  t.after(async () => {
    try { await desktop?.close(); }
    finally { await tempDirectory.remove(root); }
  });
  const revision = 4, source_sha256 = "a".repeat(64);
  const target = { track_id: "voice", region_id: "take" };
  const patch = () => ({ action: "vocal_patch", ...target, expected_revision: revision, operation_id: randomUUID(),
    expected_source_sha256: source_sha256, patch: { op: "set", note_overrides: [
      { start_frame: 100, end_frame: 400, pitch_shift_cents: 25 },
    ] } });
  let current, candidateRevision, dropBeforePublish = false, liveCalls = 0;
  const begun = [], staged = [], aborted = [];
  function drop(id) {
    assert.equal(id, current);
    current = undefined;
    desktop.vocalCandidateDropped(id);
  }
  desktop = await createDesktopChat(root, runtime, process.execPath, async () => {
    liveCalls++;
    return { status: "succeeded", revision: revision + 1 };
  }, async () => ({ revision }), async () => ({ invariants: "", lockedScopes: [] }),
  undefined, undefined, undefined, undefined, undefined, undefined, {
    beginTurn() {}, event() {},
    bind: () => ({ session_generation: "generation", project_revision: revision }),
    finishVersion: async () => { if (dropBeforePublish) drop(current); },
    vocalCandidate: {
      begin: async () => {
        assert.equal(current, undefined);
        current = randomUUID();
        begun.push(current);
        candidateRevision = 0;
        return { txn_id: current };
      },
      active: (id, rev) => current === id && candidateRevision === rev,
      abort: async id => { aborted.push(id); drop(id); },
      call: async (id, name, args) => {
        assert.equal(id, current);
        if (name === "music_analyze") {
          drop(id);
          throw Error("invalid_txn_id");
        }
        if (name === "music_inspect") return { candidate_revision: candidateRevision, regions: [
          { ...target, source_sha256, position_samples: 0, length_samples: 800 },
        ] };
        assert.equal(name, "music_revise");
        staged.push(id);
        candidateRevision = id === begun[0] ? 2 : 1;
        return { status: "succeeded", staged: true, candidate_revision: candidateRevision, vocal_receipt: {
          ...target, source_sha256, patch_op: "set", candidate_revision: candidateRevision,
          changed_note_ranges: args.patch.note_overrides.map(noteRange),
        } };
      },
    },
  });
  const task = { chat: desktop.prompt };
  const turn = await chat(task, "请检查当前片段。", {}, [
    ["music_revise", patch],
    ["music_analyze", () => ({ mode: "vocal_notes", ...target })],
    ["music_mix", result => {
      result(1, "invalid_txn_id");
      return { action: "update", track_id: target.track_id, volume_db: -6 };
    }],
    ["music_revise", result => {
      result(2, "vocal_candidate_tool_forbidden");
      return patch();
    }],
  ]);
  assert.equal(liveCalls, 0);
  assert.equal(begun.length, 2);
  assert.deepEqual(staged, begun);
  const card = desktop.syncState().vocalCandidate;
  assert.equal(card.txn_id, begun[1]);
  assert.equal(turn.result(3).staged, true);
  assert.deepEqual(card.receipts, [{
    txn_id: begun[1], candidate_revision: 1, ...target, source_sha256, patch_op: "set",
    changed_note_ranges: [{ start_frame: 100, end_frame: 400 }],
  }]);
  desktop.vocalCandidateDropped(begun[0]);
  assert.equal(desktop.syncState().vocalCandidate.state, "pending");
  await desktop.discardVocalCandidate(bindingOf(card));
  assert.deepEqual(aborted, [begun[1]]);

  dropBeforePublish = true;
  await chat(task, "请再次检查当前片段。", {}, [["music_revise", patch]]);
  assert.equal(desktop.syncState().vocalCandidate.txn_id, begun[1]);
  assert.equal(desktop.syncState().vocalCandidate.state, "discarded");
  assert.deepEqual(aborted, [begun[1]]);
});

test("lead bar lock permits only proven disjoint vocal edits through staging and acceptance",
  { timeout: 120_000 }, async t => {
  const { task, parent } = await openFixture(t);
  const source = path.join(parent, "lead.wav");
  const wav = vocalWav(5);
  await fs.writeFile(source, wav);
  const timeline = await task.setTimeline(120, 4, 4, (await task.summary()).revision);
  const { track_id, region_id, revision } = await task.importSample(null, source, 0, timeline.revision);
  // Start with active tuning so a local override cannot enable tuning across the whole source.
  const active = await task.edit(track_id, "vocal_patch", { region_id, patch: { op: "set", strength: 0.5 } }, revision);
  await task.lockScope({ target: track_id, start_bar: 1, end_bar: 2 });
  const local = start_frame => ({ op: "set", note_overrides: [
    { start_frame, end_frame: start_frame + 4_000, pitch_shift_cents: -25 },
  ] });
  async function stage(patch, expected_revision = active.revision) {
    const { txn_id } = await task.beginCandidate({ expectedRevision: expected_revision });
    const result = await task.candidateCall(txn_id, "music_revise", {
      action: "vocal_patch", track_id, region_id, operation_id: randomUUID(),
      expected_revision, expected_source_sha256: sha256(wav), patch,
    });
    assert.equal(result.staged, true);
    return { txn_id, candidate_revision: result.candidate_revision };
  }
  // At 120 BPM the locked window is [96_000, 192_000) in native frames.
  await assert.rejects(stage(local(120_000)), /locked_scope_violation/);
  await assert.rejects(stage({ ...local(200_000), strength: 0.4 }), /locked_scope_violation/);
  const accept = candidate => task.commitCandidate(candidate.txn_id, t.signal, {
    candidate_revision: candidate.candidate_revision, acceptVocalRetune: true, verify_true_peak_before_commit: true,
  });
  await accept(await stage(local(200_000)));
  const committed = await task.summary();
  const lead = committed.tracks.find(track => track.track_id === track_id);
  const edit = lead.audio_regions.find(region => region.region_id === region_id).vocal_edit;
  assert.equal(edit.strength, 0.5);
  assert.deepEqual(edit.note_overrides.map(noteRange), [{ start_frame: 200_000, end_frame: 204_000 }]);
  const pending = await stage(local(210_000), committed.revision);
  await task.lockScope({ target: track_id, start_bar: 0, end_bar: 512 });
  await assert.rejects(accept(pending), /locked_scope$/);
  assert.equal((await task.summary()).revision, committed.revision);
  await assert.rejects(stage(local(210_000), committed.revision), /locked_scope_violation/);
});

test("AI retune stages a vocal-only candidate, auditions it, and leaves publication to Accept or Discard",
  { timeout: 180_000 }, async t => {
  const processes = require("node:diagnostics_channel").channel("child_process");
  const children = [];
  const capture = ({ process }) => children.push(process);
  processes.subscribe(capture);
  t.signal.addEventListener("abort", () => processes.unsubscribe(capture), { once: true });
  const chat = await localModel(t);
  const { task, parent, project, media } = await openFixture(t);
  // Run after both fixture cleanups. An unref alone must not hide a leaked worker.
  t.after(() => {
    const snapshot = process.platform === "win32" ? "music-engine.exe" : "music-engine";
    for (const script of ["pi-worker.mjs", "mcp.mjs", snapshot]) {
      const workers = children.filter(child => child.spawnargs.includes(path.join(runtime, script)));
      assert.ok(workers.length, script);
      for (const child of workers) {
        assert.ok(child.exitCode !== null || child.signalCode !== null, `${script} still running`);
        assert.ok(!child.connected, `${script} IPC still open`);
        assert.ok(child.stdio.every(pipe => !pipe || pipe.destroyed), `${script} pipe still open`);
      }
      t.diagnostic(`${script} exited with pipes released: ${workers.length}`);
    }
  });
  const { describeError } = await import("../src/error-codes.ts");
  const { vocalRetuneDraft } = await import("../src/workspace-task.ts");
  const source = path.join(parent, "synthesized-vocal.wav");
  const wav = vocalWav();
  const sourceSha256 = sha256(wav);
  await fs.writeFile(source, wav);
  const { track_id, region_id } = await task.importSample(null, source, 0, (await task.summary()).revision);
  const targetIds = { track_id, region_id };
  const regionOf = ({ tracks }) => tracks.find(track => track.track_id === track_id)
    .audio_regions.find(region => region.region_id === region_id);

  async function snapshot() {
    return { summary: await task.summary(), history: await task.listVersions(), disk: await fs.readFile(project) };
  }
  const mediaTaskId = path.basename(parent);
  function publish(audio) {
    const url = media.issue(audio, mediaTaskId, undefined, false, true);
    return { url, revoke: () => media.revoke(url, mediaTaskId) };
  }
  const window = { start_samples: 0, end_samples: sampleRate, track_ids: [track_id] };
  const preview = (binding, bypass_vocal_edit) =>
    task.previewVocal({ ...binding, ...window, bypass_vocal_edit }, publish, t.signal);

  async function propose(before, text, gain_db) {
    const draft = vocalRetuneDraft(text);
    let editedRange;
    const pitch_shift_cents = -35;
    const previewArgs = bypass_vocal_edit => ({
      action: "preview_vocal", operation_id: randomUUID(), ...window, bypass_vocal_edit,
    });
    const turn = await chat(task, draft.draft, { vocalTask: draft.vocalTask }, [
      ["music_inspect", () => ({ view: "vocal_edits" })],
      ["music_analyze", result => {
        const inspected = result(0);
        assert.equal(inspected.view, "vocal_edits");
        assert.ok(inspected.tool_schemas.music_revise.properties.patch.oneOf.some(
          branch => branch.properties.note_overrides));
        assert.equal(inspected.regions.length, 1);
        const [region] = inspected.regions;
        assert.equal(region.track_id, track_id);
        assert.equal(region.region_id, region_id);
        assert.equal(region.vocal_edit, null);
        return { mode: "vocal_notes", track_id: region.track_id, region_id: region.region_id, max_notes: 64 };
      }],
      ["music_revise", result => {
        const analysis = result(1);
        assert.equal(analysis.mode, "vocal_notes");
        assert.equal(analysis.revision, before.summary.revision);
        assert.equal(analysis.source_sha256, sourceSha256);
        assert.equal(analysis.sample_rate, sampleRate);
        const firstNote = analysis.notes.find(note => note.start_frame < sampleRate / 2 && note.end_frame > sampleRate / 2);
        assert.ok(firstNote, "the first sustained note was detected");
        editedRange = noteRange(firstNote);
        return {
          action: "vocal_patch", ...targetIds, operation_id: randomUUID(), expected_revision: analysis.revision,
          expected_source_sha256: analysis.source_sha256,
          patch: { op: "set", note_overrides: [{ ...editedRange, pitch_shift_cents, gain_db }] },
        };
      }],
      ["music_audition_render", result => {
        assert.equal(result(2).staged, true);
        return previewArgs(true);
      }],
      ["music_audition_render", () => previewArgs(false)],
    ]);
    assert.deepEqual(await snapshot(), before, "an AI turn must leave live audio edits, revision and history untouched");
    const { vocalCandidate: card, activeTurnId } = task.getSyncState();
    assert.equal(activeTurnId, undefined);
    assert.equal(card?.state, "pending");
    assert.equal(card.turnId, turn.turnId);
    assert.equal(card.baseRevision, before.summary.revision);
    const binding = bindingOf(card);
    assert.ok(binding.txn_id);
    assert.equal(binding.candidate_revision, 1, "the model staged one vocal patch in a non-mix candidate");
    assert.deepEqual(card.receipts, [{
      ...binding, ...targetIds, source_sha256: sourceSha256, patch_op: "set", changed_note_ranges: [editedRange],
    }]);
    const [dry, wet] = [turn.result(3), turn.result(4)];
    assertVocalPreview(dry, binding, window, true);
    assertVocalPreview(wet, binding, window, false);
    assert.notEqual(dry.audio_digest, wet.audio_digest, "the model's A/B calls rendered different audio");
    return { card, binding, editedRange, pitch_shift_cents };
  }

  const baseline = await snapshot();
  assert.equal(regionOf(baseline.summary).vocal_edit ?? null, null);
  const hot = await propose(baseline, "请生成一份用于检查高电平的修音候选。", 12);
  await assert.rejects(task.applyVocalCandidate(hot.binding), error => {
    assert.equal(error.code, "true_peak_rejected");
    assert.equal(error.details.reason, "true_peak_exceeded");
    assert.equal(error.details.candidate_state, "ABORTED");
    assert.equal(error.details.limit_dbtp, peakLimit);
    assert.ok(Number.isFinite(error.details.true_peak_dbtp) && error.details.true_peak_dbtp >= peakLimit);
    assert.equal(describeError(error).code, "MM-MIX-TRUE-PEAK");
    return true;
  });
  assert.equal(task.getSyncState().vocalCandidate?.state, "rejected");
  assert.deepEqual(await snapshot(), baseline, "failed Accept must preserve the live project and both histories");

  const safe = await propose(baseline, "请做小幅音准修正并生成试听候选。", 0);
  assert.notEqual(safe.binding.txn_id, hot.binding.txn_id);
  const dry = await preview(safe.binding, true);
  const wet = await preview(safe.binding, false);
  assert.notEqual(dry.url, wet.url);
  assert.notEqual(dry.audio_digest, wet.audio_digest);
  for (const [result, bypass] of [[dry, true], [wet, false]]) {
    assertVocalPreview(result, safe.binding, window, bypass);
    assert.equal(result.txn_id, safe.binding.txn_id);
    assert.match(result.url, /^master-media:\/\/preview\/[0-9a-f-]{36}$/u);
    const response = await media.fetch(new Request(result.url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "audio/wav");
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.readUInt32LE(40), 8 * sampleRate, "each stereo float WAV covers exactly one second");
    assert.equal(sha256(bytes), result.audio_digest);
  }
  assert.deepEqual(await snapshot(), baseline);

  const [editorTarget] = safe.card.targets;
  const [receipt] = safe.card.receipts;
  assert.equal(editorTarget.track_id, receipt.track_id);
  assert.equal(editorTarget.region_id, receipt.region_id);
  assert.equal(editorTarget.source_sha256, receipt.source_sha256);
  assert.deepEqual(editorTarget.changed_note_ranges, receipt.changed_note_ranges);
  const { regions } = await task.regions(track_id);
  const editorRegion = regions.find(region => region.region_id === region_id);
  assert.equal(editorRegion.content_sha256, receipt.source_sha256);
  const { notes } = await task.vocalQuery({ ...targetIds, ...safe.binding, start_frame: 0, end_frame: sourceFrames }, t.signal);
  assertHighlights({
    taskId: mediaTaskId, trackId: track_id, timeline: baseline.summary.timeline, revision: baseline.summary.revision,
    region: editorRegion, candidateKey: safe.binding.txn_id, candidateEdit: editorTarget.vocal_edit,
    highlightedSourceSha256: editorTarget.source_sha256, highlightedNoteRanges: editorTarget.changed_note_ranges,
  }, notes);

  const accepted = await task.applyVocalCandidate(safe.binding);
  const committed = await task.summary();
  assert.equal(task.getSyncState().vocalCandidate?.state, "accepted");
  assert.equal(accepted.revision, baseline.summary.revision + 1);
  assert.equal(committed.revision, accepted.revision);
  const { peak_gate: gate, group_id } = committed.commit_identity;
  assert.equal(group_id, safe.binding.txn_id);
  assert.equal(committed.edit_history.undo_group_id, group_id);
  assert.equal(gate.reason, "passed");
  assert.equal(gate.limit_dbtp, peakLimit);
  assert.ok(Number.isFinite(gate.true_peak_dbtp) && gate.true_peak_dbtp < peakLimit);
  assert.deepEqual(JSON.parse(await fs.readFile(project, "utf8")).commit_identity.peak_gate, gate);
  const { note_overrides } = regionOf(committed).vocal_edit;
  assert.equal(note_overrides.length, 1);
  assert.deepEqual(noteRange(note_overrides[0]), safe.editedRange);
  assert.equal(note_overrides[0].pitch_shift_cents, safe.pitch_shift_cents);

  const undone = await task.edit("", "undo", [], committed.revision, group_id);
  const restored = await snapshot();
  assert.equal(restored.summary.revision, undone.revision);
  assert.deepEqual(restored.summary.tracks, baseline.summary.tracks);
  assert.deepEqual(restored.summary.edit_history.undo_group_ids, baseline.summary.edit_history.undo_group_ids);
  assert.equal(restored.summary.edit_history.redo_group_id, group_id);

  const discarded = await propose(restored, "请再生成一份待确认的修音候选。", 0);
  await task.discardVocalCandidate(discarded.binding);
  assert.equal(task.getSyncState().vocalCandidate?.state, "discarded");
  await assert.rejects(preview(discarded.binding, false), /invalid_txn_id/u);
  assert.deepEqual(await snapshot(), restored, "Discard must preserve live audio, revision and undo/redo history");
});
