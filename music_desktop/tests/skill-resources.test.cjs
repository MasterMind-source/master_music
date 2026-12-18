const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { createHash } = require("node:crypto");

test("all four skill releases retain all twenty reviewed hashes independently", async () => {
  const { skillReleases } = await import("../scripts/skill-resources.mjs");
  assert.equal(new Set(Object.values(skillReleases)).size, 4);
  for (const [version, hash] of Object.entries({
    "0.2.0": "dbbf08ec629a966957c2045c3796e23f982e7f560c19b1935b5ab9fd44b0cc42",
    "0.2.1": "160ae5c22db63c187a1807099a15788b70d98e4269ae54b1085551df1a03551c",
    "0.2.2": "ccb3207a955f8d4456e12232ea95c545e54d283a1523897f605038ca820b6021",
    "0.2.3": "ccb3207a955f8d4456e12232ea95c545e54d283a1523897f605038ca820b6021",
  })) {
    const pins = skillReleases[version];
    assert.ok(Object.isFrozen(pins));
    assert.equal(Object.keys(pins).length, 20);
    assert.equal(createHash("sha256").update(JSON.stringify(pins, Object.keys(pins).sort())).digest("hex"), hash);
  }
});

test("release skills match the pinned source and runtime manifest", async () => {
  const { verifiedSkills } = await import("../scripts/skill-resources.mjs");
  const runtime = join(__dirname, "../build/runtime");
  const source = await verifiedSkills(join(__dirname, "../../music_agent_core/skills"));
  assert.equal(source.size, 20);
  assert.deepEqual(await verifiedSkills(join(runtime, "skills"), "0.2.2"), source);
  await assert.rejects(verifiedSkills(join(runtime, "skills"), "0.2.1"), /SHA-256 mismatch/);
  assert.deepEqual(await verifiedSkills(join(runtime, "skills"), "0.2.3"), source);
  assert.deepEqual(await verifiedSkills(join(runtime, "skills")), source);
  await assert.rejects(verifiedSkills(join(runtime, "skills"), "0.2.0"), /SHA-256 mismatch/);
  await assert.rejects(verifiedSkills(join(runtime, "skills"), "unknown"), /Invalid skill release/);
  const { assets } = JSON.parse(await fs.readFile(join(runtime, "runtime-manifest.json")));
  assert.deepEqual(assets.filter(a => a.name.startsWith("skills/")), Array.from(source, ([id, data]) => ({
    name: `skills/${id}/SKILL.md`, bytes: data.length, sha256: createHash("sha256").update(data).digest("hex"),
  })));
});

test("packaging rejects missing, unexpected, nested and modified inputs", async t => {
  const { verifiedSkills } = await import("../scripts/skill-resources.mjs");
  const root = await fs.mkdtemp(join(tmpdir(), "skill-package-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp(join(__dirname, "../../music_agent_core/skills"), root, { recursive: true });
  const dir = join(root, "ref-piano-classical-sonata");
  await fs.writeFile(join(dir, "extra"), "x");
  await assert.rejects(verifiedSkills(root), /only SKILL/);
  await fs.unlink(join(dir, "extra"));
  await fs.appendFile(join(dir, "SKILL.md"), "x");
  for (const version of ["0.2.2", "0.2.3"])
    await assert.rejects(verifiedSkills(root, version), /SHA-256/);
  await fs.rename(dir, join(root, "unknown"));
  await assert.rejects(verifiedSkills(root), /Unexpected/);
  await fs.rm(join(root, "unknown"), { recursive: true });
  await assert.rejects(verifiedSkills(root), /Missing/);
});
