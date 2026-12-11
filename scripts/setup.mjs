import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  decoderDirectory,
  modules,
  userData,
  npm,
  npmVersion,
  root,
  run,
  version,
  windows,
  isExecutable,
} from "./environment.mjs";
import { ensureSoundFont, findSoundFont, soundFontHint } from "./soundfont.mjs";

const args = new Set(process.argv.slice(2));
const options = [
  "--skip-desktop",
  "--force",
  "--build-only",
  "--no-download",
  "--help",
];
const unknown = [...args].filter((arg) => !options.includes(arg));
if (unknown.length) throw new Error(`未知参数：${unknown.join(", ")}`);
if (args.has("--help")) {
  console.log(`用法：node scripts/setup.mjs [${options.join("] [")}]
  --skip-desktop  准备引擎、集成层和终端工作台
  --force         重新安装所选模块的 npm 依赖
  --build-only    仅构建引擎和集成层，使用已安装的 npm 依赖
  --no-download   跳过 SoundFont 下载`);
  process.exit(0);
}

for (const [tool, installed] of [
  ["Rust (rustc)", version("rustc")],
  ["Cargo", version("cargo")],
  ["Node.js 24+", Number(process.versions.node.split(".")[0]) >= 24],
  ["npm", npmVersion()],
]) {
  if (!installed)
    throw new Error(
      `缺少 ${tool}。Windows 可运行 scripts/setup.ps1 安装工具链。`,
    );
}

const buildOnly = args.has("--build-only");
const desktop = !buildOnly && !args.has("--skip-desktop");
let font;
if (desktop) {
  font = findSoundFont();
  if (!font && !args.has("--no-download")) {
    console.log("下载并校验 FluidR3 GM SoundFont…");
    font = await ensureSoundFont();
  }
  if (font) console.log(`SoundFont: ${font}`);
  else console.error(soundFontHint);
}

if (!buildOnly) {
  for (const module of desktop ? modules : modules.slice(0, 2)) {
    const dir = path.join(root, module);
    const stamp = path.join(dir, "node_modules", ".setup-stamp");
    const fingerprint = createHash("sha256")
      .update(readFileSync(path.join(dir, "package-lock.json")))
      .update(`${process.platform}/${process.arch}/${process.versions.modules}`)
      .digest("hex");
    if (
      !args.has("--force") &&
      existsSync(stamp) &&
      readFileSync(stamp, "utf8") === fingerprint
    ) {
      console.log(`复用 ${module} 的 npm 依赖。`);
    } else {
      npm(["--prefix", module, "ci"]);
      writeFileSync(stamp, fingerprint);
    }
  }
}
const cargoEnv = { ...process.env };
if (windows) {
  const targetLib = version("rustc", ["--print", "target-libdir"]);
  const tools = path.join(path.dirname(targetLib), "bin", "self-contained");
  if (targetLib && isExecutable(path.join(tools, "dlltool.exe"))) {
    const toolDir = [path.join(userData, "toolchains", "gnu"), tools].find(
      (dir) =>
        ["dlltool.exe", "as.exe"].every((name) =>
          isExecutable(path.join(dir, name)),
        ),
    );
    if (toolDir) {
      const pathKey =
        Object.keys(cargoEnv).find((key) => key.toUpperCase() === "PATH") ||
        "Path";
      cargoEnv[pathKey] = [toolDir, cargoEnv[pathKey]]
        .filter(Boolean)
        .join(path.delimiter);
    } else if (!version("dlltool")) {
      throw new Error(
        "GNU 工具链缺少 dlltool 和汇编器。请运行 scripts/setup.ps1 安装依赖。",
      );
    }
  }
}
run(
  "cargo",
  [
    "build",
    "--release",
    "--locked",
    "--manifest-path",
    "music_engine/Cargo.toml",
  ],
  { env: cargoEnv },
);
npm(["--prefix", "music_integration", "run", "build"]);
if (font) {
  const decoder = decoderDirectory();
  npm(["--prefix", "music_desktop", "run", "resources"], {
    env: {
      ...process.env,
      HME_FLUIDR3_GM_SF2: font,
      MUSIC_DECODER_DIR: decoder || "",
    },
  });
}
