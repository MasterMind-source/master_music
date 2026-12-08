import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertIsolatedPath, redactSecretsAndHostPaths } from "./security.ts";

export interface UserMusicPreferences {
  readonly schema_version: 1;
  readonly default_backend: "jack" | "dummy";
  readonly default_engine?: "lite" | "ardour";
  readonly tool_profile: "v2" | "compat";
  readonly planner_model?: string;
  readonly reviser_model?: string;
  readonly default_style_id?: string;
  readonly auto_self_check: boolean;
  readonly keep_recent_tool_turns: number;
  readonly updated_at: string;
}

export type PreferencePatch = Partial<Omit<UserMusicPreferences, "schema_version" | "updated_at">>;

const DEFAULT_PREFERENCES: UserMusicPreferences = Object.freeze({
  schema_version: 1,
  default_backend: "jack",
  tool_profile: "v2",
  auto_self_check: true,
  keep_recent_tool_turns: 2,
  updated_at: "1970-01-01T00:00:00.000Z",
});

/**
 * Isolated cross-session preference store. Strictly bounded inside `isolationRoot`;
 * refuses any write touching host home or ~/.pi (HOST_PI_SNAPSHOT_DIFF=0).
 */
export class IsolatedPreferenceStore {
  readonly isolationRoot: string;
  readonly filePath: string;

  constructor(isolationRoot: string) {
    if (!isolationRoot || !isAbsolute(isolationRoot)) {
      throw new Error("IsolatedPreferenceStore: isolationRoot must be an absolute path");
    }
    const root = resolve(isolationRoot);
    assertIsolatedPath(root, root, "preference store isolationRoot");
    const target = resolve(root, "preferences.json");
    const rel = relative(root, target);
    if (rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error("IsolatedPreferenceStore: target escaped isolationRoot");
    }
    assertIsolatedPath(root, target, "preferences.json");
    this.isolationRoot = root;
    this.filePath = target;
  }

  async load(): Promise<UserMusicPreferences> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<UserMusicPreferences>;
      return Object.freeze({
        ...DEFAULT_PREFERENCES,
        ...(parsed.default_backend === "dummy" || parsed.default_backend === "jack" ? { default_backend: parsed.default_backend } : {}),
        ...(parsed.default_engine === "lite" || parsed.default_engine === "ardour" ? { default_engine: parsed.default_engine } : {}),
        ...(parsed.tool_profile === "v2" || parsed.tool_profile === "compat" ? { tool_profile: "v2" as const } : {}),
        ...(typeof parsed.planner_model === "string" && parsed.planner_model ? { planner_model: parsed.planner_model } : {}),
        ...(typeof parsed.reviser_model === "string" && parsed.reviser_model ? { reviser_model: parsed.reviser_model } : {}),
        ...(typeof parsed.default_style_id === "string" && parsed.default_style_id ? { default_style_id: parsed.default_style_id } : {}),
        ...(typeof parsed.auto_self_check === "boolean" ? { auto_self_check: parsed.auto_self_check } : {}),
        ...(typeof parsed.keep_recent_tool_turns === "number" && parsed.keep_recent_tool_turns >= 0
          ? { keep_recent_tool_turns: Math.min(10, Math.round(parsed.keep_recent_tool_turns)) }
          : {}),
        updated_at: typeof parsed.updated_at === "string" ? parsed.updated_at : DEFAULT_PREFERENCES.updated_at,
      });
    } catch {
      return DEFAULT_PREFERENCES;
    }
  }

  async update(patch: PreferencePatch): Promise<UserMusicPreferences> {
    assertIsolatedPath(this.isolationRoot, this.filePath, "preferences.json write");
    const current = await this.load();
    const next: UserMusicPreferences = Object.freeze({
      ...current,
      ...patch,
      tool_profile: patch.tool_profile === "compat" ? "v2" : patch.tool_profile ?? current.tool_profile,
      schema_version: 1,
      updated_at: new Date().toISOString(),
    });
    await mkdir(this.isolationRoot, { recursive: true });
    const tmp = join(this.isolationRoot, `.preferences.json.tmp.${process.pid}.${Date.now()}`);
    await writeFile(tmp, JSON.stringify(redactSecretsAndHostPaths(next), null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    await rename(tmp, this.filePath);
    return next;
  }
}
