import { lstat, realpath } from "node:fs/promises";
import { lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const HOST_PI_CHECKOUT = join(homedir(), "data", "apps", "ai", "agent", "pi");
const SENSITIVE_KEY = /^(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|credential|private[_-]?key)$/iu;
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/authorization\s*[:=]\s*bearer\s+[^\s,;"'\\]+/giu, "Authorization: Bearer [REDACTED]"],
  [/((?:["']?)(?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)(?:["']?)\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/giu, "$1[REDACTED]"],
  [/([?&](?:api[_-]?key|token|secret|access_token)=)[^&#\s]+/giu, "$1[REDACTED]"],
  [/(https?:\/\/)([^\s/@:]+):([^\s/@]+)@/giu, "$1[REDACTED]:[REDACTED]@"],
  [/(?:sk-[A-Za-z0-9_-]{12,})/gu, "[REDACTED]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]"],
];
const HOST_PATH = /\/(?:home\/[^\s"']+|usr\/[^\s"']+|etc\/[^\s"']+)/gu;

export function assertIsolatedEnvironment(root: string, env: NodeJS.ProcessEnv = process.env): void {
  const required = ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"];
  for (const fieldName of required) {
    const value = env[fieldName]; if (!value) throw new Error(`isolation: missing ${fieldName}`);
    assertIsolatedPath(root, value, fieldName);
  }
  if (env.PI_PACKAGE_DIR) assertIsolatedPath(root, env.PI_PACKAGE_DIR, "PI_PACKAGE_DIR");
  if (env.PATH?.split(delimiter).some((entry) => {
    const path = resolve(entry);
    return forbiddenPath(path) || forbiddenPath(resolvedWithMissingTail(path));
  })) throw new Error("isolation: host pi bin directory present in PATH");
}

function resolvedWithMissingTail(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // A dangling symlink is unsafe even when its destination does not exist yet.
    try {
      lstatSync(path);
      throw new Error("isolation: cannot resolve path");
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code !== "ENOENT") throw statError;
    }
    return join(resolvedWithMissingTail(dirname(path)), basename(path));
  }
}

function forbiddenPath(path: string): boolean {
  const segments = path.split(sep);
  return segments.includes(".pi") ||
    segments.some((segment, index) => segment === ".local" && segments[index + 1] === "bin") ||
    path === HOST_PI_CHECKOUT || path.startsWith(`${HOST_PI_CHECKOUT}${sep}`);
}

export function assertIsolatedPath(root: string, candidate: string, label = "path"): void {
  const rootResolved = resolve(root);
  const resolved = resolve(candidate);
  if (forbiddenPath(rootResolved) || forbiddenPath(resolved)) {
    throw new Error(`isolation: ${label} points at forbidden host Pi path`);
  }
  if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${sep}`)) {
    throw new Error(`isolation: ${label} escapes ${rootResolved}`);
  }
  const rootReal = resolvedWithMissingTail(rootResolved);
  const targetReal = resolvedWithMissingTail(resolved);
  if (forbiddenPath(rootReal) || forbiddenPath(targetReal)) throw new Error(`isolation: ${label} points at forbidden host Pi path`);
  if (targetReal !== rootReal && !targetReal.startsWith(`${rootReal}${sep}`)) {
    throw new Error(`isolation: ${label} escapes ${rootResolved} through a symlink`);
  }
}
export async function assertSafeRelativePath(sandbox: string, candidate: string): Promise<string> {
  if (!candidate || isAbsolute(candidate)) throw new Error("path rejected: expected relative path");
  const pieces = candidate.split(/[\\/]/u); if (pieces.some((piece) => piece === ".." || piece === "" || piece === ".")) throw new Error("path rejected: traversal or empty segment");
  const sandboxReal = await realpath(sandbox); const target = resolve(sandboxReal, candidate); const rel = relative(sandboxReal, target);
  if (rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) throw new Error("path rejected: outside sandbox");
  let current = sandboxReal;
  for (const piece of pieces) { current = resolve(current, piece); try { const info = await lstat(current); if (info.isSymbolicLink()) throw new Error("path rejected: symlink component"); if (info.isFile() && info.nlink > 1) throw new Error("path rejected: hard-link component"); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") break; throw error; } }
  return target;
}
function redactString(value: string): string {
  let text = value;
  for (const [pattern, replacement] of SECRET_PATTERNS) text = text.replace(pattern, replacement);
  return text.replace(HOST_PATH, "[HOST_PATH]");
}
function redact(value: unknown, depth = 0): unknown {
  if (depth > 16) return "[TRUNCATED]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map((child) => redact(child, depth + 1));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(child, depth + 1)]));
  return value;
}
function finalScan(value: unknown): unknown { return typeof value === "string" ? redactString(value) : value; }
export function redactSecretsAndHostPaths(value: unknown): unknown {
  const redacted = redact(value);
  // A second pass over serialized content catches escaped JSON/header material nested in text.
  if (typeof redacted === "string") return finalScan(redacted);
  if (redacted && typeof redacted === "object") return redacted;
  return redacted;
}
export function redactJsonLine(value: unknown): string {
  const serialized = JSON.stringify(redactSecretsAndHostPaths(value));
  return redactString(serialized);
}
