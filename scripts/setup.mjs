import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, statSync, writeFileSync } from "node:fs";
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
const dependencyChecks = {
  music_integration: {
    commands: ["tsc", "tsx"],
    entries: ["@modelcontextprotocol/sdk/package.json", "@modelcontextprotocol/sdk/dist/esm/server/index.js", "tsx/dist/cli.mjs"],
  },
  music_agent_core: {
    commands: ["tsc"],
    entries: ["yauzl/package.json", "yauzl/index.js"],
  },
  music_desktop: {
    commands: ["tsc", "vite", "esbuild", "electron"],
    entries: [
      "electron/package.json", "electron/index.js", "electron/cli.js", "vite/bin/vite.js",
      "esbuild/bin/esbuild", "esbuild/lib/main.js", "@electron-forge/cli/dist/electron-forge.js",
    ],
  },
};

export function preparationFlags(args, extra = []) {
  const flags = new Set(args);
  for (const flag of flags) {
    if (!commonFlags.includes(flag) && !extra.includes(flag))
      throw new Error(`未知参数 ${flag}。使用 --help 查看命令选项。`);
  }
  return flags;
}

function nonemptyFile(file) {
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() && stat.size > 0;
}

function electronReady(deps) {
  // Importing Electron can download it. Inspect the same launcher path without side effects.
  const electron = path.join(deps, "electron");
  const dist = process.env.ELECTRON_OVERRIDE_DIST_PATH || path.join(electron, "dist");
  const binary = process.platform === "darwin" ? "Electron.app/Contents/MacOS/Electron" : windows ? "electron.exe" : "electron";
  const file = path.join(dist, binary);
  const marker = path.join(electron, "path.txt");
  return isExecutable(file) && nonemptyFile(file) && nonemptyFile(marker) && readFileSync(marker, "utf8") === binary;
}

function dependenciesReady(module, deps) {
  const { commands, entries } = dependencyChecks[module];
  for (const name of commands) {
    const file = path.join(deps, ".bin", windows ? name + ".cmd" : name);
    if (!isExecutable(file) || !nonemptyFile(file)) return false;
  }
  for (const entry of ["typescript/bin/tsc", "typescript/lib/tsc.js", ...entries]) {
    if (!nonemptyFile(path.join(deps, entry))) return false;
  }
  return module !== "music_desktop" || electronReady(deps);
}

function installDependencies(selected, force) {
  for (const module of selected) {
    const dir = path.join(root, module);
    const deps = path.join(dir, "node_modules");
    const stamp = path.join(deps, ".setup-stamp");
    const fingerprint = createHash("sha256")
      .update(readFileSync(path.join(dir, "package-lock.json")))
      .update(`${process.platform}/${process.arch}/${process.versions.modules}/include-dev`)
      .digest("hex");
    if (
      !force &&
      nonemptyFile(stamp) &&
      readFileSync(stamp, "utf8") === fingerprint &&
      dependenciesReady(module, deps)
    ) {
      console.log(`复用 ${module} 的 npm 依赖。`);
      continue;
    }
    console.log(`安装 ${module} 的 npm 依赖…`);
    npm(["--prefix", module, "ci", "--include=dev"]);
    // Electron 44 installs the binary lazily, so npm ci alone may leave dist missing.
    if (module === "music_desktop" && !electronReady(deps)) {
      run(process.execPath, [path.join(deps, "electron", "install.js")]);
    }
    if (!dependenciesReady(module, deps)) throw new Error(`${module} 安装后缺少必要的构建入口或可执行文件。`);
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

function checkCxx(env) {
  const host = version("rustc", ["-vV"]).match(/^host: (\S+)/m)?.[1];
  const target = env.CARGO_BUILD_TARGET || host;
  if (windows && !target?.includes("-windows-gnu")) {
    const script = path.join(root, "scripts/setup.ps1");
    const result = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-CheckCxx"], {
      env, stdio: "inherit", windowsHide: true, timeout: 20000,
    });
    if (result.status !== 0) {
      throw new Error("需要支持 C++17 的 MSVC cl.exe。请安装 Visual Studio Build Tools 的 C++ 桌面开发工作负载和 Windows SDK。",
        { cause: result.error });
    }
    return;
  }

  const configured = ((target && (env[`CXX_${target}`] || env[`CXX_${target.replaceAll("-", "_")}`])) ||
    env[host === target ? "HOST_CXX" : "TARGET_CXX"] || env.CXX)?.trim();
  const candidates = configured ? [configured]
    : windows ? ["g++.exe", "clang++.exe"] : ["c++", "g++", "clang++"];
  let diagnostic;
  for (const candidate of candidates) {
    const [compiler, ...args] = configured && isExecutable(path.resolve(root, candidate))
      ? [path.resolve(root, candidate)] : candidate.split(/\s+/u);
    const result = spawnSync(compiler, [...args, "-std=c++17", "-fsyntax-only", "-x", "c++", "-"], {
      cwd: root, env, encoding: "utf8", windowsHide: true, timeout: 5000,
      input: '#include <type_traits>\nstatic_assert(std::is_same_v<int, int>);\n',
    });
    if (result.status === 0) {
      if (!configured) env.CXX = candidate;
      console.log(`C++17: ${candidate}`);
      return;
    }
    diagnostic ||= result.stderr?.trim() || (result.error?.code !== "ENOENT" && result.error?.message);
  }
  const help = windows ? "请为当前 Rust GNU 工具链安装 MinGW-w64 C++ 编译器。"
    : process.platform === "darwin" ? "请运行 xcode-select --install 安装 Apple clang++。"
    : "请安装 g++（Ubuntu/Debian）、gcc-c++（Fedora）或 clang++。";
  throw new Error(`找不到可用的 C++17 编译器（${candidates.join(", ")}）。${help}${diagnostic ? "\n" + diagnostic : ""}`);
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
  const cargoEnv = cargoEnvironment();
  checkCxx(cargoEnv);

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
    env: cargoEnv,
  });
  if (scope !== "desktop") npm(["--prefix", "music_integration", "run", "build"]);

  if (!desktop) return undefined;
  const env = { ...process.env, HME_FLUIDR3_GM_SF2: font, MUSIC_DECODER_DIR: decoderDirectory() || "" };
  if (buildResources) npm(["--prefix", "music_desktop", "run", "resources"], { env });
  return env;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const flags = preparationFlags(process.argv.slice(2), [...setupFlags, "--check-cxx"]);
    if (flags.has("--help")) {
      console.log(`用法：npm run setup -- [--skip-desktop | --desktop-only | --build-only] [--force] [--no-download]
  --skip-desktop  准备引擎、集成层和终端工作台依赖
  --desktop-only  准备桌面工作台所需依赖和运行资源
  --build-only    构建引擎与集成层，复用已安装的依赖
  --check-cxx     仅检查引擎所需的 C++17 编译器
  --force         重新安装所选模块的 npm 依赖
  --no-download   使用已有的 FluidR3 GM 音色`);
    } else if (flags.has("--check-cxx")) {
      checkCxx(cargoEnvironment());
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
