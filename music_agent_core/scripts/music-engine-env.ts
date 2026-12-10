import { execFileSync } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { UserMusicPreferences } from "../packages/runtime-core/src/preferences.ts";

const liteBinary = resolve(import.meta.dirname, "../../music_engine/target/release/music-engine");

function isRegularFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

export function gmTestSoundfont(): string {
  const file = [process.env.HME_TEST_SF2, "/usr/share/soundfonts/FluidR3_GM.sf2",
    "/usr/share/sounds/sf2/FluidR3_GM.sf2", "/usr/share/soundfonts/default.sf2"]
    .find((candidate) => candidate && isRegularFile(candidate));
  if (!file) throw new Error("Set HME_TEST_SF2 to a GM SoundFont or install FluidR3_GM.sf2");
  return realpathSync(file);
}

export function resolveTuiEngineConfig({ cliEngine, cliBackend, mode, preferences, env = process.env }: {
  cliEngine?: string;
  cliBackend?: string;
  mode: "offline" | "mcp";
  preferences?: Pick<Partial<UserMusicPreferences>, "default_engine" | "default_backend">;
  env?: NodeJS.ProcessEnv;
}): { kind: "lite" | "ardour"; binary: string; backend: "dummy" | "jack" } {
  const requested = cliEngine ?? env.HME_ENGINE_KIND ?? preferences?.default_engine ?? "lite";
  if (requested !== "lite" && requested !== "ardour" && requested !== "auto") {
    throw new Error("--engine / HME_ENGINE_KIND 必须为 lite、ardour 或 auto");
  }
  if (cliBackend !== undefined && cliBackend !== "dummy" && cliBackend !== "jack") {
    throw new Error("--backend 必须为 dummy 或 jack");
  }
  const kind = requested === "auto" ? "lite" : requested;
  const binary = kind === "lite" ? env.HME_BINARY ?? liteBinary : env.ARDOUR_BINARY ?? env.HME_BINARY;
  if (!binary) throw new Error("请通过 HME_BINARY 或 ARDOUR_BINARY 指定 Ardour 引擎二进制。");
  const backend = cliBackend ?? (kind === "lite" || mode === "offline" ? "dummy" : preferences?.default_backend ?? "jack");
  return { kind, binary: resolve(binary), backend };
}

export function assertTuiEngineBinary(config: ReturnType<typeof resolveTuiEngineConfig>): void {
  if (isRegularFile(config.binary)) return;
  throw new Error(config.kind === "lite"
    ? "Lite 引擎二进制缺失。请运行 make build 或通过 HME_BINARY 指定构建产物。"
    : "Ardour 引擎二进制缺失。请检查 HME_BINARY 或 ARDOUR_BINARY。");
}

export function musicEngineEnv(env = process.env) {
  const kind = env.HME_ENGINE_KIND ?? "auto";
  const binary = env.HME_BINARY ?? (kind === "ardour" ? env.ARDOUR_BINARY : liteBinary);
  if (!binary) throw new Error("请通过 HME_BINARY 或 ARDOUR_BINARY 指定 Ardour 引擎二进制。");
  return { HME_ENGINE_KIND: kind, HME_BINARY: resolve(binary) };
}

export function residualMusicProcessIds(): number[] {
  return execFileSync("ps", ["-eo", "pid=,comm=,args="], { encoding: "utf8" }).split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/u.exec(line);
    if (!match) return [];
    const [, pid, command = "", args = ""] = match;
    const engine = command === "music-engine" || command === "headless_engine";
    const mcp = /^(?:\S*\/)?node(?:js)?(?:-\d+(?:\.\d+)*)?\s/u.test(args) &&
      /(?:^|[\s/])packages\/mcp-server\/index\.ts(?:\s|$)/u.test(args);
    const player = /^(?:pw-play|paplay|ffplay|aplay)$/u.test(command) && /\/mcp-workspace\//u.test(args);
    return engine || mcp || player ? [Number(pid)] : [];
  });
}
