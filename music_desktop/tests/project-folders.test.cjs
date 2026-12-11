const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, realpath, rm, symlink } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { projectFolders } = require("../dist/project-folders.js");
test("folder projects remember their location, keep chat roots separate and never follow a redirected project directory", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "music-folders-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const folder = path.join(await realpath(base), "冬日组曲"),
    profile = path.join(base, "profile");
  await mkdir(folder);
  const api = projectFolders(profile),
    project = await api.register(folder);
  assert.equal(project.title, "冬日组曲");
  assert.deepEqual(await api.register(folder), project);
  const a = randomUUID(),
    b = randomUUID(),
    legacy = randomUUID();
  await Promise.all([api.attach(project.id, a), api.attach(project.id, b)]);
  const restored = projectFolders(profile);
  assert.equal(
    await restored.directory(a),
    path.join(folder, ".master-music", "chats", a),
  );
  assert.equal(
    await restored.directory(b),
    path.join(folder, ".master-music", "chats", b),
  );
  assert.equal(
    await restored.directory(legacy),
    path.join(profile, "tasks", legacy),
  );
  await assert.rejects(api.attach(folder, legacy));
  if (process.platform !== "win32") {
    await symlink(profile, await api.directory(a));
    await assert.rejects(restored.directory(a), /其他位置/);
  }
});
