import { spawnSync } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
export const windows = process.platform === "win32";
export const suffix = windows ? ".exe" : "";
export const userData = windows
  ? path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
      "MasterMusic",
    )
  : path.join(
      path.isAbsolute(process.env.XDG_DATA_HOME || "")
        ? process.env.XDG_DATA_HOME
        : path.join(os.homedir(), ".local", "share"),
      "master-music",
    );
export const engine = path.join(
  root,
  "music_engine",
  "target",
  "release",
  "music-engine" + suffix,
);
export const runtime = path.join(root, "music_desktop", "build", "runtime");
export const modules = [
  "music_integration",
  "music_agent_core",
  "music_desktop",
];
export const npmCommand =
  process.env.npm_execpath ||
  (windows
    ? path.join(
        path.dirname(process.execPath),
        "node_modules",
        "npm",
        "bin",
        "npm-cli.js",
      )
    : undefined);

export function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    ...options,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${command} exited with ${result.status ?? result.signal}`);
}

export function npm(args, options) {
  run(
    npmCommand ? process.execPath : "npm",
    npmCommand ? [npmCommand, ...args] : args,
    options,
  );
}

export function version(command, args = ["--version"]) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

export function npmVersion() {
  return npmCommand
    ? version(process.execPath, [npmCommand, "--version"])
    : version("npm");
}

export function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

export function decoderDirectory() {
  return [process.env.MUSIC_DECODER_DIR, path.join(userData, "decoders")]
    .filter(Boolean)
    .map((dir) => path.resolve(dir))
    .find(
      (dir) =>
        ["ffmpeg" + suffix, "ffprobe" + suffix].every((file) =>
          isExecutable(path.join(dir, file)),
        ) &&
        statSync(path.join(dir, "LICENSE.txt"), {
          throwIfNoEntry: false,
        })?.isFile(),
    );
}

export function findTool(name) {
  const dirs = [
    decoderDirectory(),
    ...(process.env.PATH || "").split(path.delimiter),
    ...(!windows
      ? ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/bin"]
      : []),
  ];
  return dirs
    .filter(Boolean)
    .map((dir) => path.join(dir.replace(/^"|"$/g, ""), name + suffix))
    .find(isExecutable);
}
