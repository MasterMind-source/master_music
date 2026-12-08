import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

export function resolveWwEnvPath(envName = "WW_ENV_FILE"): string {
  const { values } = parseArgs({ options: { "ww-env": { type: "string" } }, strict: false, allowPositionals: true });
  const file = values["ww-env"] ?? process.env[envName] ?? process.env.WW_ENV_FILE;
  if (typeof file !== "string" || !file) throw new Error(`Pass --ww-env or set ${envName} to the ww.env path`);
  return resolve(file);
}

const hostHome = homedir();
const hostPiPaths = [
  join(hostHome, ".local", "bin", "pi"),
  join(hostHome, ".pi"),
  ...(process.env.PI_PACKAGE_DIR ? [resolve(process.env.PI_PACKAGE_DIR)] : []),
];

// Match the J7/J8 in-memory parser. Never source the file or pass its values in the MCP environment.
const secrets: string[] = [];
export async function loadWwProfile() {
  const text = await readFile(resolveWwEnvPath(), "utf8");
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/u)) {
    const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/u.exec(line);
    if (match) values[match[1]!] = match[2]!.replace(/^['"]|['"]$/gu, "");
  }
  for (const [key, value] of Object.entries(values)) {
    if (/(?:KEY|TOKEN|SECRET|PASSWORD|AUTHORIZATION)/u.test(key) && value) secrets.push(value);
  }
  if (!values.API_KEY || !values.API_BASE_URL || !values.API_MODEL) throw new Error("ww.env missing API fields");
  return {
    providerId: values.API_PROVIDER ?? "ww",
    modelId: values.API_MODEL,
    baseUrl: new URL(values.API_BASE_URL).toString().replace(/\/$/u, ""),
    apiKey: values.API_KEY,
    api: (values.API_PROTOCOL ?? "openai-completions").toLowerCase().includes("responses")
      ? "openai-responses" : "openai-completions",
  };
}

export function redactText(text: string): string {
  for (const secret of secrets) text = text.replaceAll(secret, "[REDACTED]");
  return String(redactSecretsAndHostPaths(text));
}

export async function snapshotHostPi(): Promise<string> {
  const lines: string[] = [];
  async function walk(path: string): Promise<void> {
    let info;
    try {
      info = statSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      lines.push(`M:${path}`);
      return;
    }
    lines.push(`${info.isDirectory() ? "D" : "F"}:${path}:${info.size}:${info.mtimeMs}`);
    if (info.isDirectory()) for (const entry of (await readdir(path)).sort()) await walk(join(path, entry));
  }
  for (const path of hostPiPaths) await walk(path);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function measureLoudness(path: string): { integrated_lufs: number; true_peak_dbtp: number } {
  const result = spawnSync("ffmpeg", [
    "-nostdin", "-hide_banner", "-i", path, "-af", "ebur128=peak=true:framelog=verbose", "-f", "null", "-",
  ], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "ignore", "pipe"] });
  assert.equal(result.status, 0, "FFmpeg EBU R128 measurement failed");
  const integrated = /^\s*I:\s+(-?\d+\.\d+) LUFS$/mu.exec(result.stderr);
  const truePeak = /^\s*Peak:\s+(-?\d+\.\d+) dBFS$/mu.exec(result.stderr);
  assert.ok(integrated && truePeak, "FFmpeg EBU R128 summary missing");
  return { integrated_lufs: Number(integrated[1]), true_peak_dbtp: Number(truePeak[1]) };
}

export async function countWritableReferenceFiles(root: string): Promise<number> {
  const paths = execFileSync("find", [join(root, "reference/pi"), "-type", "f", "-writable", "-print0"]);
  return paths.toString().split("\0").filter(Boolean).length;
}
