const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { mkdtemp, realpath, rm } = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
for (const [name, scenario] of [
  ["workbench opens isolated, switches panels and tasks, resizes and closes", "workbench"],
  ["Offline example opens and plays both ways, lock guidance only fills a draft, top bar rename supports undo and redo", "offline-example"],
  ["Batch 8 desktop controls, recovery, redacted export and background cancellation", "batch8"],
]) test(name, async t => {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), "music-window-"));
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  const electron = require("electron");
  const fixture = path.join(__dirname, "fixtures/window.cjs");
  try {
    const { stdout } = await promisify(execFile)(
      virtual ? "xvfb-run" : electron,
      virtual
        ? [
            "-a",
            "-s",
            "-screen 0 1600x1000x24",
            electron,
            "--ozone-platform=x11",
            fixture,
          ]
        : process.platform === "linux"
          ? ["--ozone-platform=x11", fixture]
          : [fixture],
      {
        timeout: 300000,
        env: { ...process.env, DESKTOP_TEST_SCENARIO: scenario, DESKTOP_TEST_PROFILE: profile, MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills") },
      },
    );
    const layout = stdout.split(/\r?\n/).find(line => line.startsWith("Blueprint at maximum scroll"));
    if (layout) t.diagnostic(layout);
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});

test("built window paints the persisted theme from its first frame across restarts", async () => {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), "music-themes-"));
  const electron = require("electron");
  const fixture = path.join(__dirname, "fixtures/appearance.cjs");
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  try {
    await require("node:fs/promises").writeFile(path.join(profile, "theme.json"), "{corrupt");
    for (const [expected, next] of [["light","dark"],["dark","eyecare"],["eyecare","neon"],["neon","light"]]) {
      await promisify(execFile)(virtual ? "xvfb-run" : electron, [
        ...(virtual ? ["-a", electron] : []),
        ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []), fixture,
      ], { timeout: 30000, env: { ...process.env, DESKTOP_TEST_PROFILE: profile,
        EXPECT_THEME: expected, NEXT_THEME: next } });
    }
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});
