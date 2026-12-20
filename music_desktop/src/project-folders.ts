import path from "node:path";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
// The renderer only receives an opaque folder ID. Paths originate in the native picker.
export function projectFolders(profile: string) {
  const registry = path.join(profile, "project-folders");
  async function register(folder: string) {
    const root = await realpath(folder);
    const id = "folder-" + createHash("sha256").update(root).digest("hex");
    await mkdir(registry, { recursive: true });
    await writeFile(path.join(registry, id), root, { mode: 0o600 });
    return { id, title: path.basename(root) || root };
  }
  async function attach(folder: string, task: string) {
    if (!/^folder-[a-f0-9]{64}$/.test(folder) || !uuid.test(task))
      throw Error("项目或对话无效");
    await readFile(path.join(registry, folder), "utf8");
    await writeFile(path.join(registry, task), folder, {
      flag: "wx",
      mode: 0o600,
    });
  }
  async function folderOf(task: string) {
    if (!uuid.test(task)) throw Error("无效对话");
    try {
      return await readFile(path.join(registry, task), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  async function directory(task: string) {
    const key = await folderOf(task);
    if (!key) return path.join(profile, "tasks", task);
    if (!/^folder-[a-f0-9]{64}$/.test(key)) throw Error("工程目录记录损坏");
    const root = await readFile(path.join(registry, key), "utf8");
    if ((await realpath(root)) !== root) throw Error("工程目录已移动");
    let base = root;
    for (const part of [".master-music", "chats"]) {
      base = path.join(base, part);
      await mkdir(base, { recursive: true, mode: 0o700 });
      if ((await realpath(base)) !== base)
        throw Error("工程目录指向了其他位置");
    }
    const dest = path.join(base, task);
    try {
      if ((await realpath(dest)) !== dest)
        throw Error("对话目录指向了其他位置");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    return dest;
  }
  async function withNewTask<T>(
    folder: string | undefined,
    task: string,
    create: (root: string) => Promise<T>,
  ): Promise<T> {
    if (folder !== undefined) await attach(folder, task);
    let published = false;
    try {
      const result = await create(await directory(task));
      published = result !== null;
      return result;
    } finally {
      if (folder !== undefined && !published)
        await rm(path.join(registry, task), { force: true });
    }
  }
  return { register, attach, folderOf, directory, withNewTask };
}
