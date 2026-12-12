import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  decoderDirectory,
  isExecutable,
  modules,
  npm,
  npmVersion,
  root,
  run,
  userData,
  version,
  windows,
} from "./environment.mjs";
import { ensureSoundFont, findSoundFont, soundFontHint } from "./soundfont.mjs";

const commonFlags = ["--force", "--no-download", "--help"];
const setupFlags = ["--skip-desktop", "--desktop-only", "--build-only"];
const dependencyMarkers = {
  music_integration: "@modelcontextprotocol/sdk/package.json",
  music_agent_core: "yauzl/package.json",
  music_desktop: "electron/package.json",
};

export function preparationFlags(args, extra = []) {
  const flags = new Set(args);
  for (const flag of flags) {
    if (!commonFlags.includes(flag) && !extra.includes(flag))
      throw new Error(`未知参数 ${flag}。使用 --help 查看命令选项。`);
  }
  return flags;
}

function installDependencies(selected, force) {
  for (const module of selected) {
    const dir = path.join(root, module);
    const stamp = path.join(dir, "node_modules", ".setup-stamp");
    const fingerprint = createHash("sha256")
      .update(readFileSync(path.join(dir, "package-lock.json")))
      .update(`${process.platform}/${process.arch}/${process.versions.modules}/include-dev`)
      .digest("hex");
    if (
      !force &&
      existsSync(path.join(dir, "node_modules", dependencyMarkers[module])) &&
      existsSync(stamp) &&
      readFileSync(stamp, "utf8") === fingerprint
    ) {
      console.log(`复用 ${module} 的 npm 依赖。`);
      continue;
    }
    console.log(`安装 ${module} 的 npm 依赖…`);
    npm(["--prefix", module, "ci", "--include=dev"]);
    writeFileSync(stamp, fingerprint);
  }
}

function cargoEnvironment() {
  const env = { ...process.env };
  if (!windows) return env;
  const targetLib = version("rustc", ["--print", "target-libdir"]);
  const tools = path.join(path.dirname(targetLib), "bin", "self-contained");
  if (!targetLib || !isExecutable(path.join(tools, "dlltool.exe"))) return env;
  const toolDir = [path.join(userData, "toolchains", "gnu"), tools].find((dir) =>
    ["dlltool.exe", "as.exe"].every((name) => isExecutable(path.join(dir, name))),
  );
  if (toolDir) {
    const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "Path";
    env[pathKey] = [toolDir, env[pathKey]].filter(Boolean).join(path.delimiter);
  } else if (!version("dlltool")) {
    throw new Error("GNU 工具链缺少 dlltool 和汇编器。请运行 scripts/setup.ps1 安装依赖。");
  }
  return env;
}

export async function prepare(flags, { scope = "all", buildResources = true } = {}) {
  for (const [tool, installed] of [
    ["Node.js 24+", Number(process.versions.node.split(".")[0]) >= 24],
    ["npm", npmVersion()],
    ["Rust (rustc)", version("rustc")],
    ["Cargo", version("cargo")],
  ]) {
    if (!installed) {
      const help = windows
        ? "可运行 scripts/setup.ps1 安装工具链。"
        : "请安装 Node.js 24+（含 npm）和 Rust stable，并确认命令在 PATH 中。";
      throw new Error(`缺少 ${tool}。${help}`);
    }
  }

  const desktop = scope === "all" || scope === "desktop";
  let font;
  if (desktop) {
    font = findSoundFont();
    if (!font && flags.has("--no-download")) throw new Error(soundFontHint);
    if (!font) {
      console.log("下载并校验 FluidR3 GM SoundFont…");
      font = await ensureSoundFont();
    }
    console.log(`SoundFont: ${font}`);
  }

  if (scope !== "build") installDependencies(desktop ? modules : modules.slice(0, 2), flags.has("--force"));
  run("cargo", ["build", "--release", "--locked", "--manifest-path", "music_engine/Cargo.toml"], {
    env: cargoEnvironment(),
  });
  if (scope !== "desktop") npm(["--prefix", "music_integration", "run", "build"]);

  if (!desktop) return undefined;
  const env = { ...process.env, HME_FLUIDR3_GM_SF2: font, MUSIC_DECODER_DIR: decoderDirectory() || "" };
  if (buildResources) npm(["--prefix", "music_desktop", "run", "resources"], { env });
  return env;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const flags = preparationFlags(process.argv.slice(2), setupFlags);
    if (flags.has("--help")) {
      console.log(`用法：npm run setup -- [--skip-desktop | --desktop-only | --build-only] [--force] [--no-download]
  --skip-desktop  准备引擎、集成层和终端工作台依赖
  --desktop-only  准备桌面工作台所需依赖和运行资源
  --build-only    构建引擎与集成层，复用已安装的依赖
  --force         重新安装所选模块的 npm 依赖
  --no-download   使用已有的 FluidR3 GM 音色`);
    } else {
      const selected = setupFlags.filter((flag) => flags.has(flag));
      if (selected.length > 1) throw new Error("请只选择一种准备范围。");
      const scope = { "--skip-desktop": "terminal", "--desktop-only": "desktop", "--build-only": "build" };
      const env = await prepare(flags, { scope: scope[selected[0]] ?? "all" });
      if (env) console.log("桌面准备完成。运行 npm start 启动。");
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
