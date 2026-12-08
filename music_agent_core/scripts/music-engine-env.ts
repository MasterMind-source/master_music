import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { UserMusicPreferences } from "../packages/runtime-core/src/preferences.ts";

const liteBinary = resolve(import.meta.dirname, "../../music_engine/target/release/music-engine");
const ardourBinary = resolve(import.meta.dirname, "../../headless_music_engine/build/headless_engine");

function isEngineFile(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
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
  const kind = requested === "auto" ? (isEngineFile(liteBinary) ? "lite" : "ardour") : requested;
  const binary = resolve(kind === "lite" ? env.HME_BINARY ?? liteBinary : ardourBinary);
  const backend = cliBackend ?? (kind === "lite" || mode === "offline" ? "dummy" : preferences?.default_backend ?? "jack");
  return { kind, binary, backend };
}

export function assertTuiEngineBinary(config: ReturnType<typeof resolveTuiEngineConfig>): void {
  if (isEngineFile(config.binary)) return;
  throw new Error(config.kind === "lite"
    ? "Lite 引擎二进制缺失。请在 ../music_engine 运行 cargo build --release，或通过 HME_BINARY 指定构建产物，也可用 --engine ardour 切换。"
    : "Ardour 引擎二进制缺失。请按 ../headless_music_engine/README.md 构建 build/headless_engine，或用 --engine lite 切换。");
}

export function musicEngineEnv(env = process.env) {
  const kind = env.HME_ENGINE_KIND ?? "auto";
  const defaultBinary = resolve(import.meta.dirname, "../..", kind === "lite"
    ? "music_engine/target/release/music-engine" : "headless_music_engine/build/headless_engine");
  return { HME_ENGINE_KIND: kind, HME_BINARY: resolve(env.HME_BINARY ?? defaultBinary) };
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
