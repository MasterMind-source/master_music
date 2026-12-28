import path from "node:path";
import { createHash } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function isProjectId(id: string) {
  return typeof id === "string" && uuid.test(id);
}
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
    if (!isProjectId(task)) throw Error("无效对话");
    try {
      return await readFile(path.join(registry, task), "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  async function directory(task: string, createParents = true) {
    const key = await folderOf(task);
    if (key === undefined) return path.join(profile, "tasks", task);
    if (!/^folder-[a-f0-9]{64}$/.test(key)) throw Error("工程目录记录损坏");
    const root = await readFile(path.join(registry, key), "utf8");
    if ((await realpath(root)) !== root) throw Error("工程目录已移动");
    let base = root;
    for (const part of [".master-music", "chats"]) {
      base = path.join(base, part);
      if (createParents) await mkdir(base, { recursive: true, mode: 0o700 });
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
  // Only native registrations can select an external location. A cached group
  // id, including a folder-* group, never authorizes opening a directory.
  async function discover() {
    const ids = new Set<string>();
    for (const base of [path.join(profile, "tasks"), registry]) {
      const entries = await readdir(base, { withFileTypes: true }).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return [];
      });
      for (const entry of entries) {
        if (isProjectId(entry.name) && (base === registry ? entry.isFile() : entry.isDirectory()))
          ids.add(entry.name);
      }
    }
    const projects = [];
    for (const id of [...ids].sort()) {
      try {
        const folderId = await folderOf(id);
        // Discovery must not create a replacement on an unmounted volume.
        const root = await directory(id, false);
        if (!(await lstat(root)).isDirectory()) throw Error("作品目录无效");
        const title = folderId ? path.basename(path.resolve(root, "../../..")) : undefined;
        projects.push({ id, root, folderId, title });
      } catch {
        projects.push({ id, unavailable: true as const });
      }
    }
    return projects;
  }
  async function forget(id: string) {
    if (!isProjectId(id)) throw Error("无效作品");
    await rm(path.join(registry, id), { force: true });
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
  return { register, attach, folderOf, directory, withNewTask, discover, forget,
    groupsFile: path.join(profile, "workspace-groups.json") };
}
