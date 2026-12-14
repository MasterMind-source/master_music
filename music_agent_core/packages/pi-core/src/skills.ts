import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parse } from "yaml";

import type { SaveUserSkillInput, SkillDetail, SkillMode, SkillStore, SkillSummary, TurnSkillRef } from "./skill-types.d.ts";
export type * from "./skill-types.d.ts";

type Preferences = { version: 1; migratedLegacy?: boolean; modes: Record<string, SkillMode> };

const skillId = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const fileBytes = 64 * 1024;
const turnBytes = 24 * 1024;
const disclosureBytes = 12 * 1024;
const catalogBytes = 4 * 1024;
const hostHome = homedir();
const loadBytes = 8 * 1024;
const bytes = Buffer.byteLength;
const isId = (id: unknown): id is string => typeof id === "string" && skillId.test(id);
const isMode = (mode: unknown): mode is SkillMode => mode === "auto" || mode === "pinned" || mode === "off";

function checkedId(id: unknown): string {
  if (!isId(id)) throw Error("无效技能 ID");
  return id;
}

function validate(raw: unknown): Required<SaveUserSkillInput> {
  if (!raw || typeof raw !== "object") throw Error("无效技能");
  const { id, name, description, category = "custom", allow_implicit_invocation = true, body } = raw as SaveUserSkillInput;
  const line = (value: unknown, limit: number): value is string =>
    typeof value === "string" && !!value.trim() && Array.from(value).length <= limit && !/[\r\n\u0085\u2028\u2029]/u.test(value);
  if (!isId(id) || !line(name, 80) || !line(description, 240) ||
      !["genre", "craft", "custom"].includes(category) ||
      typeof allow_implicit_invocation !== "boolean" || typeof body !== "string" || bytes(body) > fileBytes)
    throw Error("技能字段无效或超过 UTF-8 字节上限");
  return { id, name, description, category, allow_implicit_invocation, body };
}

export function parseSkill(markdown: string, directory: string) {
  if (bytes(markdown) > fileBytes) throw Error("技能文件超过 UTF-8 字节上限");
  const frontmatter = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/mu.exec(markdown);
  if (!frontmatter || frontmatter.index !== 0) throw Error("缺少技能 YAML frontmatter");
  const metadata = parse(frontmatter[1], { maxAliasCount: 0 });
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) throw Error("无效技能元数据");
  return validate({ id: basename(directory), ...metadata, body: markdown.slice(frontmatter[0].length) });
}

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

function json(file: string): unknown {
  try {
    if (!lstatSync(file).isFile()) throw Error("无效技能配置文件");
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function writeAtomic(directory: string, name: string, data: string) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, "." + randomUUID());
  try {
    writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(directory, name));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readSkills(root: string) {
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
  return entries.filter(entry => entry.isDirectory()).sort((a, b) => compare(a.name, b.name)).flatMap(entry => {
    const file = join(root, entry.name, "SKILL.md");
    try {
      if (!lstatSync(file).isFile()) return [];
      const fd = openSync(file, "r");
      try {
        if (!fstatSync(fd).isFile()) return [];
        const buffer = Buffer.alloc(fileBytes + 1);
        let size = 0;
        while (size < buffer.length) {
          const count = readSync(fd, buffer, size, buffer.length - size, null);
          if (!count) break;
          size += count;
        }
        if (size > fileBytes) return [];
        return [{ directory: entry.name, skill: parseSkill(new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size)), entry.name) }];
      } finally {
        closeSync(fd);
      }
    } catch {
      return [];
    }
  });
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const summary = ({ body: _body, ...skill }: SkillDetail): SkillSummary => skill;

export function createSkillStore(builtin: string, projectWorkspaceRoot: string, user = process.env.MASTER_MUSIC_SKILLS_DIR || join(hostHome, ".master-music", "skills")): SkillStore {
  function preferences(): Preferences {
    const stored = json(join(user, "preferences.json")) as Partial<Preferences> | undefined;
    const modes: Preferences["modes"] = Object.create(null);
    for (const [id, mode] of Object.entries(stored?.version === 1 ? stored.modes ?? {} : {})) {
      if (isId(id) && isMode(mode)) modes[id] = mode;
    }
    return { version: 1, ...(stored?.version === 1 && stored.migratedLegacy === true ? { migratedLegacy: true } : {}), modes };
  }
  function pins(): Set<string> {
    const stored = json(join(projectWorkspaceRoot, "skills.json")) as { version?: number; pinnedIds?: unknown } | undefined;
    return new Set(stored?.version === 1 && Array.isArray(stored.pinnedIds) ? stored.pinnedIds.filter(isId) : []);
  }
  function details(): SkillDetail[] {
    const { modes } = preferences();
    const pinned = pins();
    const builtins = new Map(readSkills(builtin).map(({ skill }) => [skill.id, skill]));
    const users = new Map(readSkills(user).filter(({ directory, skill }) => directory === skill.id).map(({ skill }) => [skill.id, skill]));
    return [...new Map([...builtins, ...users]).values()].sort((a, b) => compare(a.id, b.id)).map(skill => ({
      ...skill, source: users.has(skill.id) ? "user" : "builtin",
      overriddenBuiltin: users.has(skill.id) && builtins.has(skill.id),
      mode: modes[skill.id] ?? "auto", projectPinned: pinned.has(skill.id),
    }));
  }
  function list() {
    return details().map(summary);
  }
  function get(id: unknown) {
    const skill = details().find(item => item.id === checkedId(id));
    if (!skill) throw Error("技能不存在");
    return skill;
  }
  function saveUser(input: unknown) {
    const { body, ...metadata } = validate(input);
    const markdown = ["---", ...Object.entries(metadata).map(([key, value]) => key + ": " + JSON.stringify(value)), "---", body].join("\n");
    if (bytes(markdown) > fileBytes) throw Error("技能文件超过 UTF-8 字节上限");
    const directory = join(user, metadata.id);
    try {
      if (!lstatSync(directory).isDirectory()) throw Error("无效用户技能目录");
    } catch (error) {
      if (!missing(error)) throw error;
    }
    writeAtomic(directory, "SKILL.md", markdown);
    return get(metadata.id);
  }
  function deleteUser(id: unknown) {
    const directory = join(user, checkedId(id));
    try {
      if (lstatSync(directory).isDirectory()) rmSync(join(directory, "SKILL.md"), { force: true });
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  function setMode(id: unknown, mode: unknown) {
    if (!isMode(mode)) throw Error("无效技能模式");
    const skill = get(id);
    const prefs = preferences();
    prefs.modes[skill.id] = mode;
    writeAtomic(user, "preferences.json", JSON.stringify(prefs));
    return list();
  }
  function setProjectPinned(id: unknown, pinned: unknown) {
    if (typeof pinned !== "boolean") throw Error("无效技能固定状态");
    const skill = get(id);
    const ids = pins();
    if (pinned) ids.add(skill.id);
    else ids.delete(skill.id);
    writeAtomic(projectWorkspaceRoot, "skills.json", JSON.stringify({ version: 1, pinnedIds: [...ids].sort(compare) }));
    return list();
  }
  function migrateLegacy(items: unknown) {
    const prefs = preferences();
    if (prefs.migratedLegacy) return { migrated: 0, skills: list() };
    if (!Array.isArray(items)) throw Error("无效旧技能数据");
    const existing = new Map(details().map(skill => [skill.id, skill]));
    let migrated = 0;
    for (const item of items) {
      if (typeof item?.id !== "string" || typeof item?.name !== "string" ||
          typeof item?.body !== "string" || typeof item?.enabled !== "boolean") continue;
      const name = item.name.replace(/[\s\u0085]+/gu, " ").trim();
      if (!name || Array.from(name).length > 80 || !item.body.trim() || bytes(item.body) > fileBytes - 1024) continue;
      const description = Array.from(item.body.replace(/[\s\u0085]+/gu, " ").trim()).slice(0, 240).join("");
      const originalId = isId(item.id) ? item.id : undefined;
      const original = originalId && existing.get(originalId);
      const id = originalId && (!original || original.source === "user" && original.name === name && original.body === item.body)
        ? originalId : "legacy-" + createHash("sha256").update(item.id).digest("hex").slice(0, 32);
      const previous = existing.get(id);
      if (previous && (previous.source !== "user" || previous.name !== name || previous.body !== item.body)) continue;
      if (!previous) {
        existing.set(id, saveUser({ id, name, description, body: item.body }));
        migrated++;
      }
      if (!previous || prefs.modes[id] === undefined) prefs.modes[id] = item.enabled ? "pinned" : "off";
    }
    prefs.migratedLegacy = true;
    writeAtomic(user, "preferences.json", JSON.stringify(prefs));
    return { migrated, skills: list() };
  }
  return { details, list, get, saveUser, deleteUser, setMode, setProjectPinned, migrateLegacy };
}

export const musicSkillTool = {
  name: "music_skill",
  description: "Load the instructions for an available music skill. Reads Markdown only.",
  parameters: {
    type: "object",
    properties: { action: { const: "load", type: "string" }, skill_id: { type: "string", pattern: skillId.source } },
    required: ["action", "skill_id"],
    additionalProperties: false,
  },
} as const;

export function truncateSkillText(text: string, limit: number) {
  if (bytes(text) <= limit) return text;
  const buffer = Buffer.from(text);
  let end = limit;
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;
  return buffer.toString("utf8", 0, end);
}

export function createTurnSkills(details: readonly SkillDetail[], text: string, legacy: readonly { name: string; body: string }[] = []) {
  const skills = [...details].sort((a, b) => compare(a.id, b.id));
  const eligible = new Map(skills.filter(skill => skill.mode !== "off").map(skill => [skill.id, skill]));
  const mentions = new Set([...text.matchAll(/(?<![a-zA-Z0-9_$-])\$([a-z0-9][a-z0-9-]{0,63})(?![a-zA-Z0-9_-])/gu)].map(match => match[1]));
  const refs = new Map<string, TurnSkillRef>();
  const explicit = new Set<string>();
  let remaining = disclosureBytes;
  let context = "";
  function append(prefix: string, body: string, partial = true) {
    const room = remaining - bytes(prefix);
    if (room <= 0 || (!partial && bytes(body) > room)) return false;
    const clipped = truncateSkillText(body, room);
    if (!clipped) return false;
    context += prefix + clipped;
    remaining -= bytes(prefix) + bytes(clipped);
    return true;
  }
  for (const skill of eligible.values()) {
    const pinned = skill.mode === "pinned" || skill.projectPinned;
    if (!pinned && !mentions.has(skill.id)) continue;
    explicit.add(skill.id);
    if (append((context ? "\n\n" : "") + "Music skill $" + skill.id + " (" + skill.name + ")\n", skill.body))
      refs.set(skill.id, { id: skill.id, name: skill.name, via: mentions.has(skill.id) ? "mention" : "pinned" });
  }
  for (const skill of legacy.filter(item => !skills.some(skill => skill.name === item.name && skill.body === item.body)))
    append((context ? "\n\n" : "") + "Music skill (" + skill.name + ")\n", skill.body);
  remaining = catalogBytes;
  let catalog = false;
  for (const skill of eligible.values()) {
    if (!skill.allow_implicit_invocation) continue;
    const prefix = catalog ? "\n" : (context ? "\n\n" : "") + "Available music skills (load with music_skill):\n";
    if (!append(prefix, "$" + skill.id + " | " + skill.name + " | " + skill.description, false)) break;
    catalog = true;
  }
  const loads = new Map<string, number>();
  let available = turnBytes - bytes(context);
  return {
    context,
    retainLoads(retained: ReadonlyMap<string, number>) {
      for (const [id, oldSize] of loads) {
        const size = Math.min(oldSize, retained.get(id) ?? 0);
        available += oldSize - size;
        if (size) loads.set(id, size);
        else loads.delete(id);
      }
    },
    refs: () => [...refs.values()],
    load(input: unknown, callId: string) {
      if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("invalid_skill_request");
      const { action, skill_id } = input as Record<string, unknown>;
      if (action !== "load" || !isId(skill_id) || Object.keys(input).length !== 2) throw Error("invalid_skill_request");
      const skill = eligible.get(skill_id);
      if (!skill || (!skill.allow_implicit_invocation && !explicit.has(skill.id))) throw Error("skill_unavailable");
      const body = truncateSkillText(skill.body, Math.min(loadBytes, available));
      if (!body && skill.body) throw Error("skill_budget_exhausted");
      available -= bytes(body);
      loads.set(callId, (loads.get(callId) ?? 0) + bytes(body));
      if (!refs.has(skill.id)) refs.set(skill.id, { id: skill.id, name: skill.name, via: "loaded" });
      return body;
    },
  };
}
