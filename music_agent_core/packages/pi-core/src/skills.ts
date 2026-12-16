import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";

import type { SaveUserSkillInput, SkillDetail, SkillMode, SkillSource, SkillStore, SkillSummary, TurnSkillRef } from "./skill-types.d.ts";
export type * from "./skill-types.d.ts";

type Preferences = { version: 2; migratedLegacy?: boolean; modes: Record<string, SkillMode> };
type ProjectState = { version: 2; modes: Record<string, SkillMode>; pins: string[] };

const bodyHash = (body: string) => createHash("sha256").update(body).digest("hex");
const authorizationKey = (source: SkillSource, id: string, hash: string) => [source, id, hash].join(":");
const validKey = /^(builtin|user|project):[a-z0-9][a-z0-9-]{0,63}:[a-f0-9]{64}$/u;

// Walk from the filesystem root so even a symlink above the workspace is rejected.
function checkTraversal(directory: string) {
  if (directory.split(/[\\/]/u).includes("..")) throw Error("技能路径越界");
}

function checkedDirectory(directory: string, create = false): boolean {
  checkTraversal(directory);
  const target = resolve(directory);
  const parent = dirname(target);
  if (parent !== target && !checkedDirectory(parent, create)) return false;
  try {
    if (!lstatSync(target).isDirectory() || realpathSync(target) !== target) throw Error("无效技能目录");
  } catch (error) {
    if (!missing(error)) throw error;
    if (!create) return false;
    mkdirSync(target, { mode: 0o700 });
    if (realpathSync(target) !== target) throw Error("技能路径越界");
  }
  return true;
}

function checkedFile(file: string): boolean {
  if (!checkedDirectory(dirname(file))) return false;
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || realpathSync(file) !== file) throw Error("无效技能文件");
    return true;
  } catch (error) {
    if (!missing(error)) throw error;
    return false;
  }
}

const skillId = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const fileBytes = 64 * 1024;
const turnBytes = 24 * 1024;
const disclosureBytes = 12 * 1024;
const catalogBytes = 4 * 1024;
const hostHome = homedir();
const loadBytes = 8 * 1024;
const bytes = Buffer.byteLength;
const midiReference = (skill: { source: SkillSource; id: string }) =>
  skill.source === "project" && /^midi-reference-[a-f0-9]{20}$/.test(skill.id);
const integral = (skill: SkillDetail) => skill.source === "builtin" || midiReference(skill);
export type SkillDigest = { offset: number; length: number; sha256: string };
export function verifySkillContext(context: string, digests: readonly SkillDigest[]) {
  for (const { offset, length, sha256 } of digests)
    if (bodyHash(context.slice(offset, offset + length)) !== sha256) throw Error("skill_digest_mismatch");
}
export function verifySkillMessages(messages: readonly any[], context: string, digests: readonly SkillDigest[], loads: ReadonlyMap<string, string>) {
  const text = (m: any) => typeof m.content === "string" ? m.content :
    m.content?.map?.((p: any) => p.text ?? "").join("") ?? "";
  if (digests.length) {
    const marker = messages.find(m => m.role === "user" && text(m).includes(context));
    if (!marker) throw Error("skill_digest_mismatch");
    const value = text(marker);
    verifySkillContext(value.slice(value.indexOf(context)), digests);
  }
  for (const [id, hash] of loads) {
    const entry = [...messages].reverse().find(m => m.role === "toolResult" && m.toolCallId === id && m.toolName === "music_skill");
    if (!entry || bodyHash(text(entry)) !== hash) throw Error("skill_digest_mismatch");
  }
}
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
    if (!checkedFile(file)) return;
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw Error("无效技能配置文件");
      return JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

function writeAtomic(directory: string, name: string, data: string) {
  checkedDirectory(directory, true);
  checkedFile(join(directory, name));
  const temporary = join(directory, "." + randomUUID());
  try {
    writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(directory, name));
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readSkills(root: string, strict = false) {
  if (!checkedDirectory(root)) return [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (!missing(error)) throw error;
    return [];
  }
  return entries.filter(entry => isId(entry.name) && (entry.isDirectory() || (strict && entry.isSymbolicLink()))).sort((a, b) => compare(a.name, b.name)).flatMap(entry => {
    const file = join(root, entry.name, "SKILL.md");
    try {
      if (!checkedFile(file)) return [];
      const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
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
        const markdown = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, size));
        return [{ directory: entry.name, skill: parseSkill(markdown, entry.name), markdown }];
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (strict) throw error;
      return [];
    }
  });
}

const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const summary = ({ body: _body, ...skill }: SkillDetail): SkillSummary => skill;

export function createSkillStore(builtin: string, projectWorkspaceRoot: string, user = process.env.MASTER_MUSIC_SKILLS_DIR || join(hostHome, ".master-music", "skills")): SkillStore {
  for (const directory of [builtin, projectWorkspaceRoot, user]) checkTraversal(directory);
  const project = join(projectWorkspaceRoot, "skills");
  function layers() {
    const entries = (directory: string, source: SkillSource) => readSkills(directory)
      .filter(({ directory, skill }) => directory === skill.id)
      .map(({ skill }) => [skill.id, { ...skill, source, bodySha256: bodyHash(skill.body) }] as const);
    const builtins = new Map(entries(builtin, "builtin"));
    const globals = new Map([...builtins, ...entries(user, "user")]);
    return { builtins, globals, all: new Map([...globals, ...entries(project, "project")]) };
  }
  const key = (skill: { source: SkillSource; id: string; bodySha256: string }) =>
    authorizationKey(skill.source, skill.id, skill.bodySha256);
  function preferences(): Preferences {
    const stored = json(join(user, "preferences.json")) as { version?: number; migratedLegacy?: boolean; modes?: Record<string, unknown> } | undefined;
    const modes: Preferences["modes"] = Object.create(null);
    for (const [id, mode] of Object.entries(stored?.version === 2 ? stored.modes ?? {} : {})) {
      if (validKey.test(id) && !id.startsWith("project:") && isMode(mode)) modes[id] = mode;
    }
    // An ID-only legacy grant cannot prove which content was approved. Preserve restrictive choices.
    if (stored?.version === 1) {
      for (const skill of layers().globals.values()) {
        if (Object.hasOwn(stored.modes ?? {}, skill.id) && stored.modes?.[skill.id] === "off") modes[key(skill)] = "off";
      }
    }
    return { version: 2, ...(stored?.migratedLegacy === true ? { migratedLegacy: true } : {}), modes };
  }
  function projectState(): ProjectState {
    return readProjectState(projectWorkspaceRoot);
  }
  function details(): SkillDetail[] {
    const { modes } = preferences();
    const state = projectState();
    const { builtins, all } = layers();
    return [...all.values()].sort((a, b) => compare(a.id, b.id)).map(skill => ({
      ...skill,
      overriddenBuiltin: skill.source !== "builtin" && builtins.has(skill.id),
      mode: (skill.source === "project" ? state.modes[key(skill)] : modes[key(skill)]) ??
        (skill.source === "project" ? "off" : "auto"),
      projectPinned: state.pins.includes(key(skill)),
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
  function save(input: unknown, source: "user" | "project") {
    const { body, ...metadata } = validate(input);
    const markdown = ["---", ...Object.entries(metadata).map(([key, value]) => key + ": " + JSON.stringify(value)), "---", body].join("\n");
    if (midiReference({ source, id: metadata.id }) && bytes(markdown) > loadBytes)
      throw Error("MIDI 参考技能含元数据不得超过 8192 字节");
    if (bytes(markdown) > fileBytes) throw Error("技能文件超过 UTF-8 字节上限");
    const directory = join(source === "project" ? project : user, metadata.id);
    checkedFile(join(directory, "SKILL.md"));
    if (source === "project") clearProjectAuthorization(metadata.id);
    else {
      const prefs = preferences();
      const removed = removeModes(prefs.modes, source, metadata.id);
      if (removed) writeAtomic(user, "preferences.json", JSON.stringify(prefs));
      clearProjectAuthorization(metadata.id, source);
    }
    writeAtomic(directory, "SKILL.md", markdown);
    return source === "project" ? get(metadata.id) : {
      ...metadata, body, bodySha256: bodyHash(body), source, mode: "auto" as const, projectPinned: false,
      overriddenBuiltin: layers().builtins.has(metadata.id),
    };
  }
  function clearProjectAuthorization(id: string, source: SkillSource = "project") {
    const state = projectState();
    const previous = state.pins.length;
    state.pins = state.pins.filter(pin => !pin.startsWith(source + ":" + id + ":"));
    if (removeModes(state.modes, source, id) || previous !== state.pins.length)
      writeAtomic(projectWorkspaceRoot, "skills.json", JSON.stringify(state));
  }
  function drop(input: unknown, source: "user" | "project") {
    const id = checkedId(input);
    const file = join(source === "project" ? project : user, id, "SKILL.md");
    if (!checkedFile(file)) return;
    clearProjectAuthorization(id, source);
    if (source === "user") {
      const prefs = preferences();
      if (removeModes(prefs.modes, source, id)) writeAtomic(user, "preferences.json", JSON.stringify(prefs));
    }
    rmSync(file);
  }
  const saveUser = (input: unknown) => save(input, "user");
  function authorize(id: unknown, expected?: unknown) {
    const skill = get(id);
    if (expected !== undefined && (!expected || typeof expected !== "object" ||
        !("source" in expected) || expected.source !== skill.source ||
        !("bodySha256" in expected) || expected.bodySha256 !== skill.bodySha256))
      throw Error("技能已变更，请重新审核");
    if (skill.source === "project" && expected === undefined) throw Error("请先审核当前项目技能");
    return skill;
  }
  function setMode(id: unknown, mode: unknown, expected?: unknown) {
    if (!isMode(mode)) throw Error("无效技能模式");
    const skill = authorize(id, expected);
    if (skill.source === "project") {
      const state = projectState();
      removeModes(state.modes, skill.source, skill.id);
      state.modes[key(skill)] = mode;
      if (mode === "off") state.pins = state.pins.filter(pin => pin !== key(skill));
      writeAtomic(projectWorkspaceRoot, "skills.json", JSON.stringify(state));
    } else {
      const prefs = preferences();
      removeModes(prefs.modes, skill.source, skill.id);
      prefs.modes[key(skill)] = mode;
      writeAtomic(user, "preferences.json", JSON.stringify(prefs));
    }
    return list();
  }
  function setProjectPinned(id: unknown, pinned: unknown, expected?: unknown) {
    if (typeof pinned !== "boolean") throw Error("无效技能固定状态");
    const skill = authorize(id, expected);
    const state = projectState();
    state.pins = state.pins.filter(pin => !pin.startsWith(skill.source + ":" + skill.id + ":"));
    if (pinned) state.pins.push(key(skill));
    writeAtomic(projectWorkspaceRoot, "skills.json", JSON.stringify(state));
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
      const migratedSkill = existing.get(id)!;
      if (!previous || prefs.modes[key(migratedSkill)] === undefined) prefs.modes[key(migratedSkill)] = item.enabled ? "pinned" : "off";
    }
    prefs.migratedLegacy = true;
    writeAtomic(user, "preferences.json", JSON.stringify(prefs));
    return { migrated, skills: list() };
  }
  return { details, list, get, saveUser, deleteUser: id => drop(id, "user"),
    saveProject: input => save(input, "project"), deleteProject: id => drop(id, "project"),
    setMode, setProjectPinned, migrateLegacy };
}

function removeModes(modes: Record<string, SkillMode>, source: SkillSource, id: string) {
  const keys = Object.keys(modes).filter(key => key.startsWith(source + ":" + id + ":"));
  for (const key of keys) delete modes[key];
  return keys.length > 0;
}

function readProjectState(root: string): ProjectState {
  const raw = json(join(root, "skills.json")) as Partial<ProjectState> | undefined;
  const modes: ProjectState["modes"] = Object.create(null);
  for (const [key, mode] of Object.entries(raw?.version === 2 ? raw.modes ?? {} : {})) {
    if (key.startsWith("project:") && validKey.test(key) && isMode(mode)) modes[key] = mode;
  }
  const pins = raw?.version === 2 && Array.isArray(raw.pins)
    ? raw.pins.filter(key => typeof key === "string" && validKey.test(key)) : [];
  return { version: 2, modes, pins };
}

/** The desktop publishes the staging workspace after this synchronous snapshot completes. */
export function copyProjectSkills(source: string, staging: string, builtin: string) {
  for (const directory of [source, staging, builtin]) checkTraversal(directory);
  const state = readProjectState(source);
  const projectSkills = readSkills(join(source, "skills"), true);
  const user = process.env.MASTER_MUSIC_SKILLS_DIR || join(hostHome, ".master-music", "skills");
  const keys = new Set<string>();
  for (const [layer, entries] of [["builtin", readSkills(builtin)], ["user", readSkills(user)], ["project", projectSkills]] as const) {
    for (const { directory, skill, markdown } of entries) {
      if (directory !== skill.id) {
        if (layer === "project") throw Error("项目技能 ID 与目录不匹配");
        continue;
      }
      keys.add(authorizationKey(layer, skill.id, bodyHash(skill.body)));
      if (layer === "project") writeAtomic(join(staging, "skills", directory), "SKILL.md", markdown);
    }
  }
  state.pins = state.pins.filter(key => keys.has(key));
  for (const key of Object.keys(state.modes)) if (!keys.has(key)) delete state.modes[key];
  if (state.pins.length || Object.keys(state.modes).length) writeAtomic(staging, "skills.json", JSON.stringify(state));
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
  const digests: SkillDigest[] = [];
  const loadDigests = new Map<string, string>();
  const warnings: string[] = [];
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
  // Reserve space for complete MIDI evidence before clipping general pinned instructions.
  const ordered = [...eligible.values()].sort((a, b) =>
    Number(midiReference(b)) - Number(midiReference(a)) || Number(mentions.has(b.id)) - Number(mentions.has(a.id)));
  for (const skill of ordered) {
    const pinned = skill.mode === "pinned" || skill.projectPinned;
    if (!pinned && !mentions.has(skill.id)) continue;
    explicit.add(skill.id);
    if (append((context ? "\n\n" : "") + "Music skill $" + skill.id + " (" + skill.name + ")\n", skill.body, !integral(skill))) {
      refs.set(skill.id, { id: skill.id, name: skill.name, via: mentions.has(skill.id) ? "mention" : "pinned" });
      if (integral(skill)) digests.push({ offset: context.length - skill.body.length, length: skill.body.length, sha256: skill.bodySha256 });
    } else if (integral(skill)) warnings.push("skill_budget_exhausted: $" + skill.id);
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
  verifySkillContext(context, digests);
  let available = turnBytes - bytes(context);
  return {
    context, digests, warnings, loadDigests,
    verify(messages: readonly any[]) { verifySkillMessages(messages, context, digests, loadDigests); },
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
      if (integral(skill)) {
        if (bytes(skill.body) > Math.min(loadBytes, available)) throw Error("skill_budget_exhausted");
        if (bodyHash(skill.body) !== skill.bodySha256) throw Error("skill_digest_mismatch");
        loadDigests.set(callId, skill.bodySha256);
      }
      const body = truncateSkillText(skill.body, Math.min(loadBytes, available));
      if (!body && skill.body) throw Error("skill_budget_exhausted");
      available -= bytes(body);
      loads.set(callId, (loads.get(callId) ?? 0) + bytes(body));
      if (!refs.has(skill.id)) refs.set(skill.id, { id: skill.id, name: skill.name, via: "loaded" });
      return body;
    },
  };
}
