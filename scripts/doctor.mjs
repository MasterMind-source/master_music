import { existsSync } from "node:fs";
import path from "node:path";
import {
  engine,
  findTool,
  isExecutable,
  modules,
  npmVersion,
  root,
  version,
} from "./environment.mjs";
import { findSoundFont } from "./soundfont.mjs";

const [option, ...rest] = process.argv.slice(2);
if (rest.length || (option && !["--tui", "--help"].includes(option))) {
  console.error("用法：node scripts/doctor.mjs [--tui]");
  process.exit(2);
}
if (option === "--help") {
  console.log("用法：node scripts/doctor.mjs [--tui]");
  process.exit(0);
}
function check(label, found, required = true) {
  console.log(
    `${found ? "OK" : required ? "MISSING" : "OPTIONAL"}       ${label}`,
  );
  if (required && !found) process.exitCode = 1;
}

check("Rust (rustc)", version("rustc"));
check("Cargo", version("cargo"));
check(
  `Node.js ${process.version} (24+)`,
  Number(process.versions.node.split(".")[0]) >= 24,
);
check("npm", npmVersion());
const font = findSoundFont();
check(font || "FluidR3 GM SoundFont", font);
for (const name of ["ffmpeg", "ffprobe"]) {
  const decoder = findTool(name);
  check(decoder || name, decoder);
}
for (const module of modules)
  check(
    `${module}/node_modules`,
    existsSync(path.join(root, module, "node_modules")),
  );
check(engine, isExecutable(engine));

const tui = option === "--tui";
check(
  "隔离 Pi",
  existsSync(
    path.join(
      root,
      "music_agent_core/build/pi-v1.7.0/packages/coding-agent/dist/index.js",
    ),
  ),
  tui,
);
check(
  "终端音频播放器",
  ["pw-play", "paplay", "ffplay", "aplay"].some(findTool),
  tui,
);
check(".amt_runtime", existsSync(path.join(root, ".amt_runtime")), tui);
check(
  "hq_sound_packs",
  existsSync(path.join(root, "music_agent_core/build/hq_sound_packs")),
  tui,
);
