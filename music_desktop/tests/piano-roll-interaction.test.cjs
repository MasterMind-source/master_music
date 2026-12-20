const test = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { buildSync } = require("esbuild");
const { setImmediate: afterIPC } = require("node:timers/promises");

const { outputFiles: [bundle] } = buildSync({
  stdin: {
    contents: 'export { Arranger } from "./arranger"; export { PianoRoll } from "./piano-roll";',
    resolveDir: join(__dirname, "../src"),
  },
  bundle: true, write: false, format: "cjs", platform: "node", jsx: "automatic",
  external: ["react", "react-dom"],
});

function find(node, predicate) {
  if (!node) return;
  if (predicate(node)) return node;
  for (const child of [].concat(node.props?.children ?? []).flat()) {
    const match = find(child, predicate);
    if (match) return match;
  }
}

function renderUI(desktop) {
  let instance;
  const hooks = {
    useState(initial) {
      const slot = instance.next(() => ({ value: typeof initial === "function" ? initial() : initial }));
      return [slot.value, value => { slot.value = typeof value === "function" ? value(slot.value) : value; }];
    },
    useRef(initial) {
      return instance.next(() => ({ current: initial }));
    },
    useMemo(calculate, deps) {
      const slot = instance.next(() => ({}));
      if (changed(slot.deps, deps)) {
        slot.value = calculate();
        slot.deps = deps;
      }
      return slot.value;
    },
    useCallback(callback, deps) { return hooks.useMemo(() => callback, deps); },
    useEffect(effect, deps) {
      const slot = instance.next(() => ({}));
      if (changed(slot.deps, deps)) {
        slot.deps = deps;
        instance.effects.push(() => {
          slot.cleanup?.();
          slot.cleanup = effect();
        });
      }
    },
    useLayoutEffect() {},
    useSyncExternalStore: (_, read) => read(),
  };
  const changed = (previous, deps) => !previous || !deps ||
    deps.some((dep, index) => !Object.is(dep, previous[index]));
  class Element { closest() { return null; } }
  const target = new Element();
  const events = new Map();
  const window = {
    desktop, addEventListener: (name, cb) => events.set(name, cb),
    removeEventListener: (name, cb) => { if (events.get(name) === cb) events.delete(name); },
  };
  const document = { documentElement: { dataset: {} }, activeElement: target, querySelector: () => null };
  const module = {};
  const react = { ...require("react"), ...hooks };
  new Function("require", "module", "window", "document", "Element", "getComputedStyle", bundle.text)(
    name => name === "react" ? react : require(name), module, window, document, Element,
    () => ({ getPropertyValue: () => "" }),
  );
  function mount(Component) {
    let index = 0;
    const slots = [];
    const mounted = {
      next(create) {
        const slot = index++;
        return slots[slot] ??= create();
      },
      effects: [],
    };
    return {
      render(props) {
        instance = mounted;
        index = 0;
        const tree = Component(props);
        if (Component === module.exports.PianoRoll)
          tree.props.ref.current = { contains: node => node === target };
        return tree;
      },
      flushEffects() { for (const effect of mounted.effects.splice(0)) effect(); },
      unmount() { for (const slot of slots) slot.cleanup?.(); },
    };
  }
  return { ...module.exports, mount, selectAll() {
    events.get("keydown")({ target, key: "a", ctrlKey: true, preventDefault() {} });
  } };
}

const timeline = { bpm: 120, sample_rate: 48000, numerator: 4, denominator: 4 };

function renderRoll(notes) {
  const ui = renderUI();
  const roll = ui.mount(ui.PianoRoll);
  const updates = [];
  return {
    updates,
    render() {
      const tree = roll.render({
        clip: { clip_id: "c", notes, length: 280, source_offset: 0 },
        timeline,
        clipStartBeat: 0,
        busy: false,
        submit: changes => updates.push(changes),
        submitValues: (noteId, values) => updates.push([
          { ...notes.find(note => note.note_id === noteId), ...values, action: "update" },
        ]),
      });
      roll.flushEffects();
      return tree;
    },
    selectAll: ui.selectAll,
  };
}

const note = (note_id, start) => ({
  note_id, start, length: 0.125, pitch: 60, velocity: 80, channel: 0,
});
const labeled = label => node => node.props?.["aria-label"] === label;
const details = tree => find(tree, node => node.type === "details");
const table = labeled("音符列表");

function toggleValues(tree, open) {
  details(tree).props.onToggle({ currentTarget: { open } });
}

function editNumber(field, value) {
  const input = {
    valueAsNumber: field.props.defaultValue,
    blur() { field.props.onBlur({ currentTarget: this }); },
  };
  field.props.onFocus({ currentTarget: input });
  input.valueAsNumber = value;
  return input;
}

test("dragging after Select All updates each note in original order with the existing payload", () => {
  const notes = Array.from({ length: 2048 }, (_, index) => note(2048 - index, index / 8));
  const roll = renderRoll(notes);
  roll.render();
  roll.selectAll();
  const target = {
    style: {},
    getBoundingClientRect: () => ({ left: 0, top: 0 }),
    focus() {},
    setPointerCapture() {},
    hasPointerCapture: () => false,
  };
  const pointer = {
    currentTarget: target, button: 0, pointerId: 1, clientX: 2, clientY: (96 - 60) * 16 + 1,
  };
  find(roll.render(), labeled("音符网格")).props.onPointerDown(pointer);
  find(roll.render(), labeled("音符网格")).props.onPointerMove({ ...pointer, clientX: 22 });
  find(roll.render(), labeled("音符网格")).props.onPointerUp({ ...pointer, clientX: 22 });
  assert.deepEqual(roll.updates, [
    notes.map(n => ({ ...n, start: n.start + 0.25, action: "update" })),
  ]);
});

test("numeric rows mount on toggle and collapse commits the focused edit exactly once", () => {
  const first = note(7, 0);
  const roll = renderRoll([first, note(2, 1)]);
  let tree = roll.render();
  assert.equal(find(tree, table), undefined);
  toggleValues(tree, true);
  tree = roll.render();
  const rows = find(tree, table);
  assert.equal(rows.props.children.length, 2);
  const pitch = find(rows, node => node.type === "input" && node.props.type === "number");
  const input = editNumber(pitch, 67);
  input.blur = () => {};
  toggleValues(tree, false);
  pitch.props.onBlur({ currentTarget: input });
  assert.deepEqual(roll.updates, [[{ ...first, pitch: 67, action: "update" }]]);
  assert.equal(find(roll.render(), table), undefined);
});

for (const initialId of ["@legacy", "clip-1"]) {
  const legacy = initialId === "@legacy";
  test(legacy
    ? "pending numeric edits survive legacy clip materialization and roll remount"
    : "pending numeric edits survive closing the roll during submission", async () => {
    const first = note(7, 0), second = note(2, 1);
    const track = { track_id: "t", name: "Piano", kind: "midi", midi_region_count: 1, mix: {} };
    let clip = { clip_id: initialId, start: 0, length: 4, source_offset: 0, notes: [first, second] };
    let revision = 1;
    const writes = [];
    const firstWrite = Promise.withResolvers();
    const refreshedSecond = { ...second, length: 0.25 };
    const ui = renderUI({
      summary: async () => ({ revision, timeline, tracks: [track] }),
      clips: async () => ({ clips: [clip] }),
      onSoundsChanged() {},
      onSampleProgress() {},
      async edit(taskId, trackId, action, steps, expectedRevision) {
        writes.push({ taskId, trackId, action, steps, expectedRevision });
        const firstEdit = writes.length === 1;
        if (firstEdit) await firstWrite.promise;
        const updated = new Map(steps[0].notes.map(({ action, ...note }) => [note.note_id, note]));
        clip = {
          ...clip, clip_id: "clip-1",
          notes: clip.notes.map(note => updated.get(note.note_id) ??
            (firstEdit && note.note_id === second.note_id ? refreshedSecond : note)),
        };
        revision++;
        return { steps: [firstEdit && legacy ? { clip_id: clip.clip_id } : {}] };
      },
    });
    const arranger = ui.mount(ui.Arranger);
    const props = { id: "task", generation: 0, optimization: { trigger() {} } };
    let roll, rollKey;
    const render = () => {
      const scene = arranger.render(props);
      const piano = find(scene, node => node.type === ui.PianoRoll);
      if (piano?.key !== rollKey) {
        roll?.unmount();
        roll = piano && ui.mount(ui.PianoRoll);
        rollKey = piano?.key;
      }
      const rollTree = roll?.render(piano.props);
      roll?.flushEffects();
      arranger.flushEffects();
      return { scene, roll: rollTree };
    };
    const field = (tree, row, index) => find(tree, table).props.children[row].props.children[1][index]
      .props.children[1];

    render();
    await afterIPC();
    find(render().scene, labeled("编曲网格")).props.onDoubleClick({
      currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
      clientX: 12, clientY: 32,
    });
    toggleValues(render().roll, true);
    const beforeBusy = render().roll;
    const initialRollKey = rollKey;
    editNumber(field(beforeBusy, 0, 0), 67).blur();
    editNumber(field(beforeBusy, 1, 3), 93);
    toggleValues(beforeBusy, false);
    assert.equal(writes.length, 1);
    assert.equal(find(render().roll, table), undefined);
    toggleValues(render().roll, true);
    assert.equal(field(render().roll, 1, 3).props.disabled, true);
    if (!legacy) {
      find(render().roll, labeled("关闭钢琴卷帘")).props.onClick();
      assert.equal(render().roll, undefined);
    }
    firstWrite.resolve();
    await afterIPC();
    const refreshed = render().roll;
    if (legacy) {
      assert.notEqual(rollKey, initialRollKey);
      assert.equal(rollKey, "t:clip-1");
      assert.equal(find(refreshed, table), undefined);
    } else assert.equal(refreshed, undefined);
    await afterIPC();
    render();
    const write = (clip_id, note, expectedRevision) => ({
      taskId: "task", trackId: "t", action: "apply", expectedRevision,
      steps: [{ op: "clip_notes", clip_id, notes: [{ ...note, action: "update" }] }],
    });
    assert.deepEqual(writes, [
      write(initialId, { ...first, pitch: 67 }, 1),
      write("clip-1", { ...refreshedSecond, velocity: 93 }, 2),
    ]);
  });
}
