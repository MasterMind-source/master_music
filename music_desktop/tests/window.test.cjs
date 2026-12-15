const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { mkdtemp, realpath, rm } = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
test("workbench opens isolated, switches panels and tasks, resizes and closes", async () => {
  const profile = await mkdtemp(path.join(await realpath(os.tmpdir()), "music-window-"));
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  const electron = require("electron");
  const fixture = path.join(__dirname, "fixtures/window.cjs");
  try {
    await promisify(execFile)(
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
        env: { ...process.env, DESKTOP_TEST_PROFILE: profile, MASTER_MUSIC_SKILLS_DIR: path.join(profile, "skills") },
      },
    );
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});
