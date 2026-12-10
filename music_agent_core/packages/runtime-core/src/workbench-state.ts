import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "./security.ts";

export interface WorkbenchState {
  readonly schema_version: 1;
  readonly task_id: string;
  readonly engine_kind: "lite" | "ardour";
  readonly active_project_ref?: string;
  readonly active_project_name?: string;
  readonly active_pack_id?: string;
  readonly reference_bundle_id?: string;
  readonly reference_preview_id?: string;
  readonly reference_pack_id?: string;
  readonly last_exported_artifact?: string;
  readonly last_exported_workspace_artifact?: string;
  readonly last_exported_revision?: number;
  readonly last_mix_wav_artifact?: string;
  readonly last_mix_wav_workspace_artifact?: string;
  readonly last_mix_wav_revision?: number;
  readonly last_mix_wav_sha256?: string;
  readonly updated_at: string;
}

export type WorkbenchStatePatch = Partial<Omit<WorkbenchState, "schema_version" | "task_id" | "updated_at">>;

function sanitizeState(value: unknown): WorkbenchState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<WorkbenchState>;
  if (raw.schema_version !== 1 || typeof raw.task_id !== "string" || !raw.task_id ||
    (raw.engine_kind !== "lite" && raw.engine_kind !== "ardour") || typeof raw.updated_at !== "string") return undefined;
  const state = { schema_version: 1, task_id: raw.task_id, engine_kind: raw.engine_kind, updated_at: raw.updated_at };
  const fields = ["active_project_ref", "active_project_name", "active_pack_id", "last_exported_artifact", "last_exported_workspace_artifact",
    "last_mix_wav_artifact", "last_mix_wav_workspace_artifact", "reference_bundle_id", "reference_preview_id", "reference_pack_id"] as const;
  for (const field of fields) {
    if (field === "reference_preview_id" && !/^[a-f0-9]{64}$/u.test(String(raw[field]))) continue;
    if (field === "reference_bundle_id" && !/^[a-z0-9][a-z0-9_.-]{0,63}$/u.test(String(raw[field]))) continue;
    if (field === "reference_pack_id" && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(String(raw[field]))) continue;
    if (typeof raw[field] === "string" && raw[field]) Object.assign(state, { [field]: raw[field] });
  }
  for (const field of ["last_exported_revision", "last_mix_wav_revision"] as const) {
    const revision = raw[field];
    if (typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0) Object.assign(state, { [field]: revision });
  }
  if (typeof raw.last_mix_wav_sha256 === "string" && /^[a-f0-9]{64}$/iu.test(raw.last_mix_wav_sha256)) {
    Object.assign(state, { last_mix_wav_sha256: raw.last_mix_wav_sha256 });
  }
  return Object.freeze(redactSecretsAndHostPaths(state) as WorkbenchState);
}

async function readState(file: string): Promise<WorkbenchState | undefined> {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.nlink !== 1) return undefined;
    return sanitizeState(JSON.parse(await readFile(file, "utf8")));
  } catch {
    return undefined;
  }
}

/** Preserve identifiable legacy tasks while keeping new names that share a slug apart. */
export async function defaultWorkbenchRoot(parent: string, taskId: string): Promise<string> {
  const slug = taskId.replace(/[^a-zA-Z0-9._-]+/gu, "_").replace(/^_+|_+$/gu, "");
  const legacyName = !slug || slug === "." || slug === ".." ? "music-tui" : slug;
  const legacy = join(parent, legacyName);
  // @ never occurs in a legacy slug, so a literal task name cannot alias this directory.
  const unique = join(parent, "@task-" + createHash("sha256").update(taskId).digest("hex"));
  assertIsolatedPath(parent, unique);
  try {
    if ((await lstat(unique)).isDirectory()) return unique;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const stateFile = join(legacy, "workbench_state.json");
  assertIsolatedPath(parent, stateFile);
  const state = await readState(stateFile);
  if (state) return state.task_id === taskId ? legacy : unique;
  return taskId === legacyName ? legacy : unique;
}

export class WorkbenchStateStore {
  readonly filePath: string;
  private readonly root: string;
  private readonly taskId: string;
  private readonly engineKind: WorkbenchState["engine_kind"];
  private writes = Promise.resolve();

  constructor(isolationRoot: string, taskId: string, engineKind: WorkbenchState["engine_kind"]) {
    if (!isAbsolute(isolationRoot)) throw new Error("workbench isolationRoot must be absolute");
    this.root = resolve(isolationRoot);
    this.filePath = join(this.root, "workbench_state.json");
    this.taskId = taskId;
    this.engineKind = engineKind;
    assertIsolatedPath(this.root, this.filePath);
  }

  async load(): Promise<WorkbenchState> {
    assertIsolatedPath(this.root, this.filePath);
    return await readState(this.filePath) ?? sanitizeState({
      schema_version: 1, task_id: this.taskId, engine_kind: this.engineKind, updated_at: "1970-01-01T00:00:00.000Z",
    })!;
  }

  update(patch: WorkbenchStatePatch): Promise<WorkbenchState> {
    const next = this.writes.then(async () => {
      const current = await this.load();
      const state = sanitizeState({ ...current, ...patch, task_id: this.taskId, updated_at: new Date().toISOString() })!;
      await mkdir(this.root, { recursive: true });
      const tmp = join(this.root, ".workbench_state." + randomUUID() + ".tmp");
      try {
        await writeFile(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
        await rename(tmp, this.filePath);
      } finally {
        await rm(tmp, { force: true });
      }
      return state;
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }
}

export async function listWorkbenchTasks(root: string): Promise<string[]> {
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const tasks = await Promise.all(dirs.filter((dir) => dir.isDirectory()).map(async ({ name }) => {
    const state = await readState(join(root, name, "workbench_state.json"));
    const legacy = state ? undefined : await lstat(join(root, name, "music_invariants.json")).catch(() => undefined);
    if (!state && !legacy?.isFile()) return undefined;
    const task = state?.task_id ?? name;
    const date = state?.updated_at ?? legacy!.mtime.toISOString();
    const resumeArg = "'" + task.replaceAll("'", "'\\''") + "'";
    return { date, line: String(redactSecretsAndHostPaths(
      task + " | " + (state?.engine_kind ?? "-") + " | " + (state?.active_project_name ?? state?.active_project_ref ?? "-") +
      " | " + date + " | ./scripts/music_tui.sh --task " + resumeArg,
    )) };
  }));
  return tasks.flatMap((task) => task ? [task] : [])
    .sort((a, b) => b.date.localeCompare(a.date) || a.line.localeCompare(b.line)).map(({ line }) => line);
}
