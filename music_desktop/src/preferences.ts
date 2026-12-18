import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import path from "node:path";
import { writeJsonAtomic } from "./atomic-json";
import { songFields, type SongMeta, type Theme } from "./desktop-types";

export const themeBackground: Record<Theme, string> = {
  light: "#ffffff", dark: "#191b1f", eyecare: "#f6f0df", neon: "#101323",
};

export function isTheme(value: unknown): value is Theme {
  return typeof value === "string" && Object.hasOwn(themeBackground, value);
}

// Bound reads even if another process grows or replaces the file after lstat.
async function readBounded(file: string, limit: number) {
  const info = await regularFile(file);
  if (!info) return undefined;
  if (info.size > limit) throw Error("文件超出大小限制");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.ino !== info.ino || current.dev !== info.dev)
      throw Error("文件已更换");
    const data = Buffer.alloc(limit + 1);
    let size = 0;
    while (size <= limit) {
      const { bytesRead } = await handle.read(data, size, data.length - size);
      if (!bytesRead) return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, size)));
      size += bytesRead;
    }
    throw Error("文件超出大小限制");
  } finally {
    await handle.close();
  }
}

async function regularFile(file: string) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink !== 1) throw Error("拒绝链接或非普通文件");
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export async function readTheme(profile: string): Promise<Theme> {
  const theme = await readBounded(path.join(profile, "theme.json"), 128).catch(() => undefined);
  return isTheme(theme) ? theme : "light";
}

export async function saveTheme(profile: string, theme: Theme) {
  if (!isTheme(theme)) throw Error("无效主题");
  await writeJsonAtomic(path.join(profile, "theme.json"), theme);
}

const limit = 32 * 1024;
function validateMeta(value: unknown): SongMeta {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype ||
      Object.entries(value).some(([key, item]) => !Object.hasOwn(songFields, key) ||
        typeof item !== "string" || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(item)))
    throw Error("无效歌曲信息");
  if (Buffer.byteLength(JSON.stringify(value)) > limit) throw Error("歌曲信息不能超过 32 KiB");
  return value as SongMeta;
}

// Only projectFolders.directory or the private fork staging directory may supply root.
async function songFile(root: string) {
  if (!path.isAbsolute(root) || path.resolve(root) !== root ||
      !(await lstat(root)).isDirectory() || !(await lstat(path.dirname(root))).isDirectory() ||
      path.relative(root, await realpath(root)) !== "")
    throw Error("无效任务目录");
  return path.join(root, "song-meta.json");
}

export async function readSongMeta(root: string): Promise<SongMeta> {
  const value = await readBounded(await songFile(root), limit);
  return value === undefined ? {} : validateMeta(value);
}

export async function writeSongMeta(root: string, value: unknown) {
  const meta = validateMeta(value);
  const file = await songFile(root);
  await regularFile(file);
  await writeJsonAtomic(file, meta);
}
