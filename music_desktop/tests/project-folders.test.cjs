const test = require("node:test");
const assert = require("node:assert/strict");
const { mkdtemp, mkdir, realpath, rm, symlink } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { projectFolders } = require("../src/project-folders.ts");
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

test("failed or canceled task creation rolls back its own folder attachment", async (t) => {
  const base = await mkdtemp(path.join(tmpdir(), "music-folders-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const folder = path.join(await realpath(base), "project");
  await mkdir(folder);
  const api = projectFolders(path.join(base, "profile"));
  const project = await api.register(folder);
  const source = randomUUID();
  await api.attach(project.id, source);
  const failed = randomUUID();
  const canceled = randomUUID();
  const copyError = new Error("copy failed");

  await assert.rejects(api.withNewTask(project.id, failed, async root => {
    assert.equal(root, path.join(folder, ".master-music", "chats", failed));
    assert.equal(await api.folderOf(failed), project.id);
    throw copyError;
  }), error => error === copyError);
  assert.equal(await api.folderOf(failed), undefined);
  assert.equal(await api.withNewTask(project.id, canceled, async () => null), null);
  assert.equal(await api.folderOf(canceled), undefined);

  await assert.rejects(api.withNewTask(project.id, source, () => {
    assert.fail("a task with an existing association must not be created again");
  }), { code: "EEXIST" });
  assert.equal(await api.folderOf(source), project.id);
  assert.deepEqual(await api.withNewTask(project.id, failed, async () => ({ id: failed })), { id: failed });
  assert.equal(await api.folderOf(failed), project.id);
});
