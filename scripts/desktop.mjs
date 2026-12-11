import { existsSync } from "node:fs";
import path from "node:path";
import {
  engine,
  isExecutable,
  modules,
  npm,
  root,
  run,
  runtime,
} from "./environment.mjs";

if (
  !isExecutable(engine) ||
  !existsSync(path.join(runtime, "runtime-manifest.json")) ||
  modules.some((module) => !existsSync(path.join(root, module, "node_modules")))
) {
  run(process.execPath, ["scripts/setup.mjs"]);
}
npm(["--prefix", "music_desktop", "start"]);
