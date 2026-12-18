const { promisify } = require("node:util");
const { execFile } = require("node:child_process");
const fs = require("node:fs/promises");
const path = require("node:path");
const temp = require("./temp-directory.cjs");

async function runScore(base, html, signal) {
  const virtual = process.platform === "linux" && !process.env.DISPLAY;
  const electron = require("electron");
  const args = [
    ...(virtual ? ["-a", electron] : []),
    ...(process.platform === "linux" ? ["--ozone-platform=x11"] : []),
    path.join(__dirname, "score-print.cjs"),
  ];
  const { stdout } = await promisify(execFile)(virtual ? "xvfb-run" : electron, args, {
    timeout: 180000, signal,
    env: { ...process.env, DESKTOP_TEST_PROFILE: base, SCORE_HTML: html ? "1" : "" },
  });
  return stdout;
}

// Node-only delivery tests use the same compiled main-process printer.
async function printInElectron(html, signal) {
  const base = await temp("score-host-");
  try {
    await fs.writeFile(path.join(base,"print.html"),html);
    await runScore(base,true,signal);
    return await fs.readFile(path.join(base,"out.pdf"));
  } finally {
    await fs.rm(base, { recursive:true, force:true, maxRetries:5 });
  }
}
module.exports = { runScore, printInElectron };
