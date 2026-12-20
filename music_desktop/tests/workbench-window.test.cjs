const test = require("node:test");
const assert = require("node:assert/strict");
const { workbenchWindow } = require("../src/workbench-window.ts");

test("activation shares one opening promise while the theme and renderer load", async () => {
  const theme = Promise.withResolvers();
  const renderer = Promise.withResolvers();
  const first = {};
  let created = 0;
  const coordinator = workbenchWindow(async () => {
    await theme.promise;
    created++;
    return first;
  }, () => renderer.promise);

  const opening = coordinator.open();
  assert.equal(coordinator.open(), opening);
  assert.equal(coordinator.current(), null);
  theme.resolve();
  await new Promise(setImmediate);
  assert.equal(coordinator.current(), first);
  assert.equal(coordinator.open(), opening);
  renderer.resolve();
  await opening;
  await coordinator.open();
  assert.equal(created, 1);
});

test("a stale closed event cannot clear a replacement window", async () => {
  const first = {};
  const second = {};
  const windows = [first, second];
  const coordinator = workbenchWindow(async () => windows.shift(), async () => {});

  await coordinator.open();
  assert.equal(coordinator.closed(first), true);
  await coordinator.open();
  assert.equal(coordinator.closed(first), false);
  assert.equal(coordinator.current(), second);
  assert.equal(coordinator.closed(second), true);
  assert.equal(coordinator.current(), null);
});

test("a failed theme read releases the opening promise", async () => {
  const attempts = [() => { throw new Error("theme read failed"); }, () => ({})];
  const coordinator = workbenchWindow(async () => attempts.shift()(), async () => {});
  await assert.rejects(coordinator.open(), /theme read failed/);
  await coordinator.open();
  assert.ok(coordinator.current());
});
