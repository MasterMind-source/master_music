const test = require("node:test");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { mkdtemp, rm } = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
test("workbench opens isolated, switches panels and tasks, resizes and closes", async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "music-window-"));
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
        timeout: process.env.MUSIC_DESKTOP_TEST_DOWNLOAD === "1" ? 125000 : 120000,
        env: { ...process.env, DESKTOP_TEST_PROFILE: profile },
      },
    );
  } finally {
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
});
