import { lstatSync, realpathSync } from "node:fs";
import { delimiter, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isWorkspaceRelativePath } from "./local-player.ts";
import { redactSecretsAndHostPaths } from "./security.ts";

function within(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

function realDirectory(directory: string): string {
  const real = realpathSync(directory);
  if (!lstatSync(real).isDirectory() || real.includes(delimiter) || real !== real.trim()) {
    throw new Error("无效的音频授权目录");
  }
  return real;
}

/** Keep the canonical order shared by the workbench and the MCP sandbox. */
export function resolveAllowedAudioDirs(args: readonly string[], envValue = ""): string[] {
  const directories = envValue.split(delimiter).map((entry) => entry.trim()).filter(Boolean);
  for (const [index, arg] of args.entries()) {
    if (arg !== "--audio-dir") continue;
    const directory = args[index + 1];
    if (!directory || directory.startsWith("--")) throw new Error("--audio-dir 缺少参数");
    directories.push(directory);
  }
  try {
    return [...new Set(directories.map(realDirectory))];
  } catch {
    throw new Error("音频授权目录必须是可访问的目录，且路径不能包含列表分隔符");
  }
}

export function filterAllowedAudioDirs(allowedAudioDirs: readonly string[], workspace: string): string[] {
  if (!allowedAudioDirs.length) return [];
  const projects = join(workspace, "projects");
  const realProjects = lstatSync(projects, { throwIfNoEntry: false }) ? realpathSync(projects) : projects;
  const references = join(workspace, "references");
  return [...new Set(allowedAudioDirs)].filter((root) => {
    try {
      if (realDirectory(root) !== root) return false;
    } catch { return false; }
    return root !== references && !within(root, workspace) &&
      ![projects, realProjects].some((directory) => within(root, directory) || within(directory, root));
  });
}

export function toAuthorizedAudioRef(inputPath: string, allowedAudioDirs: readonly string[], mcpWorkspace: string): string {
  if (!inputPath || inputPath.split("/").includes("..") || /[\\\p{Cc}\p{Cf}]/u.test(inputPath)) throw new Error("音频路径无效");
  try {
    const workspace = realpathSync(mcpWorkspace);
    const refs = join(workspace, "references");
    const roots = new Map(filterAllowedAudioDirs(allowedAudioDirs, workspace).map((root, index) => ["audio_" + index, root]));
    if (mcpWorkspace === workspace && lstatSync(refs, { throwIfNoEntry: false })?.isDirectory()) {
      roots.set("workspace_refs", refs);
    }
    const alias = /^ref:\/\/([^/]+)\/(.+)$/u.exec(inputPath);
    const target = alias && roots.has(alias[1]) && isWorkspaceRelativePath(alias[2])
      ? join(roots.get(alias[1])!, alias[2]) : alias ? undefined : resolve(inputPath);
    if (!target || realpathSync(target) !== target) throw new Error();
    const stat = lstatSync(target);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error();
    for (const [name, root] of roots) {
      if (alias && name !== alias[1] || !within(root, target) || target === root) continue;
      const ref = "ref://" + name + "/" + relative(root, target);
      if (redactSecretsAndHostPaths(ref) === ref) return ref;
    }
  } catch { /* Report failures without including local paths. */ }
  throw new Error("音频文件不在授权目录内，或路径无法安全读取");
}

export function redactAudioReading(value: unknown): unknown {
  function scrub(input: unknown): unknown {
    if (typeof input === "string") {
      return input.replace(/(^|[\s"'=(])(?:\/[\p{L}\p{N}_.-][^\s"'<>]*|[A-Za-z]:[\\/][^\s"'<>]*)/gu, "$1[HOST_PATH]");
    }
    if (Array.isArray(input)) return input.map(scrub);
    if (input && typeof input === "object") return Object.fromEntries(Object.entries(input).map(([key, child]) => [key, scrub(child)]));
    return input;
  }
  return scrub(redactSecretsAndHostPaths(value));
}

/** Replace local audio paths before a natural-language prompt is recorded or sent to Pi. */
export function normalizeAudioPathsInPrompt(text: string, allowedAudioDirs: readonly string[], workspace: string): string {
  const audioPaths = /"([^"\r\n]+\.(?:wav|mp3|flac|m4a|ogg))"|'([^'\r\n]+\.(?:wav|mp3|flac|m4a|ogg))'|(?<![\w:/])((?:\/|\.\/)[^\s"'<>]+\.(?:wav|mp3|flac|m4a|ogg))(?=$|[\s"'<>.,，。!?！？)])/giu;
  return text.replace(audioPaths, (match, doubleQuoted, singleQuoted, bare) => {
    const path = (doubleQuoted ?? singleQuoted ?? bare) as string;
    if (!isAbsolute(path) && !path.startsWith("./")) return match;
    try {
      const ref = toAuthorizedAudioRef(path, allowedAudioDirs, workspace);
      return /\s/u.test(ref) ? JSON.stringify(ref) : ref;
    } catch {
      return "[未授权音频路径]";
    }
  });
}
