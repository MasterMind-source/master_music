const test = require("node:test");
const assert = require("node:assert/strict");
const { createSoundBrowserRequests } = require("../src/sound-browser-requests.ts");

test("stopping preview during confirmation preserves the result and unlocks the browser", async () => {
  const requests = createSoundBrowserRequests();
  const preview = requests.previewToken();
  const commit = Promise.withResolvers();
  const locks = [];
  let result;
  const pending = requests.confirm(busy => locks.push(busy), async isCurrent => {
    const value = await commit.promise;
    if (isCurrent()) result = value;
  });

  requests.stopPreview(); // Collapsing the panel.
  requests.stopPreview(); // Refreshing the list of sounds.
  assert.equal(requests.isCurrentPreview(preview), false);
  assert.deepEqual(locks, [true]);

  commit.resolve("binding failed after adding a track");
  await pending;
  assert.equal(result, "binding failed after adding a track");
  assert.deepEqual(locks, [true, false]);
});

test("a rejected confirmation unlocks after preview stops", async () => {
  const requests = createSoundBrowserRequests();
  const locks = [];
  const commit = Promise.withResolvers();
  const pending = requests.confirm(busy => locks.push(busy), () => commit.promise);
  requests.stopPreview();
  commit.reject(new Error("binding failed"));
  await assert.rejects(pending, /binding failed/);
  assert.deepEqual(locks, [true, false]);
});
