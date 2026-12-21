import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parse } from "yaml";

import type { SaveUserSkillInput, SkillDetail, SkillMode, SkillSource, SkillStore, SkillSummary, TurnSkillRef } from "./skill-types.d.ts";
export type * from "./skill-types.d.ts";

type Preferences = { version: 2; migratedLegacy?: boolean; modes: Record<string, SkillMode> };
type ProjectState = { version: 2; modes: Record<string, SkillMode>; pins: string[] };

const bodyHash = (body: string | Buffer) => createHash("sha256").update(body).digest("hex");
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
const audioReference = (skill: { source: SkillSource; id: string }) =>
  skill.source === "project" && /^audio-reference-[a-f0-9]{20}$/.test(skill.id);
const projectReference = (skill: { source: SkillSource; id: string }) => midiReference(skill) || audioReference(skill);

export type GeneratedReferenceSkillDraft = SaveUserSkillInput & { readonly bodySha256: string };
/** Keep this receipt in the host for the reference action that created it. */
export type ReferenceSkillGrant = Readonly<{ id: string; actionId: string; bodySha256: string }>;
export type TurnReferenceSkills = Readonly<{
  /** Skill IDs explicitly requested by the user or selected for this turn's task intent. */
  selectedIds?: readonly string[];
  /** The host supplies a fresh action ID for each reference generation. */
  generation?: Readonly<{ actionId: string; grants: readonly ReferenceSkillGrant[] }>;
}>;
type ReferenceFile = { file: string; version: string; size: number };
const referenceFiles = new WeakMap<SkillDetail, ReferenceFile & { disabled: boolean }>();
const issuedGrants = new WeakMap<ReferenceSkillGrant, ReferenceFile>();

function fileVersion(info: { dev: bigint; ino: bigint; ctimeNs: bigint }) {
  return [info.dev, info.ino, info.ctimeNs].join(":");
}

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

function writeAtomic(directory: string, name: string, data: string, captureVersion = false) {
  checkedDirectory(directory, true);
  checkedFile(join(directory, name));
  const temporary = join(directory, "." + randomUUID());
  try {
    const fd = openSync(temporary, "wx", 0o600);
    try {
      writeFileSync(fd, data);
      renameSync(temporary, join(directory, name));
      if (captureVersion) return fileVersion(fstatSync(fd, { bigint: true })) + ":" + bodyHash(data);
    } finally {
      closeSync(fd);
    }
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
        const info = fstatSync(fd, { bigint: true });
        if (!info.isFile() || info.nlink !== 1n) throw Error("无效技能文件");
        const buffer = Buffer.alloc(fileBytes + 1);
        let size = 0;
        while (size < buffer.length) {
          const count = readSync(fd, buffer, size, buffer.length - size, null);
          if (!count) break;
          size += count;
        }
        if (size > fileBytes) return [];
        const content = buffer.subarray(0, size);
        const markdown = new TextDecoder("utf-8", { fatal: true }).decode(content);
        const skill = parseSkill(markdown, entry.name);
        let referenceFile: ReferenceFile | undefined;
        if (projectReference({ source: "project", id: skill.id })) {
          const version = fileVersion(info);
          if (version !== fileVersion(fstatSync(fd, { bigint: true }))) throw Error("技能已变更，请重新审核");
          referenceFile = { file: resolve(file), version: version + ":" + bodyHash(content), size };
        }
        return [{ directory: entry.name, skill, markdown, referenceFile }];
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

export function createSkillStore(builtin: string, projectWorkspaceRoot: string, user = process.env.MASTER_MUSIC_SKILLS_DIR || join(hostHome, ".master-music", "skills")):
  SkillStore & { saveGeneratedReference(draft: GeneratedReferenceSkillDraft, actionId: string): ReferenceSkillGrant } {
  for (const directory of [builtin, projectWorkspaceRoot, user]) checkTraversal(directory);
  const project = join(projectWorkspaceRoot, "skills");
  function layers() {
    const entries = (directory: string, source: SkillSource) => readSkills(directory)
      .filter(({ directory, skill }) => directory === skill.id)
      .map(({ skill, referenceFile }) => [skill.id, { ...skill, source, bodySha256: bodyHash(skill.body), referenceFile }] as const);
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
    return [...all.values()].sort((a, b) => compare(a.id, b.id)).map(({ referenceFile, ...skill }) => {
      const mode = skill.source === "project" ? state.modes[key(skill)] : modes[key(skill)];
      const detail: SkillDetail = {
        ...skill,
        overriddenBuiltin: skill.source !== "builtin" && builtins.has(skill.id),
        mode: mode ?? (skill.source === "project" ? "off" : "auto"),
        projectPinned: state.pins.includes(key(skill)),
      };
      if (skill.source === "project" && referenceFile) referenceFiles.set(detail, { ...referenceFile, disabled: mode === "off" });
      return detail;
    });
  }
  function list() {
    return details().map(summary);
  }
  function get(id: unknown) {
    const skill = details().find(item => item.id === checkedId(id));
    if (!skill) throw Error("技能不存在");
    return skill;
  }
  function save(input: unknown, source: "user" | "project", captureVersion = false) {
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
    const version = writeAtomic(directory, "SKILL.md", markdown, captureVersion);
    const detail = source === "project" ? get(metadata.id) : {
      ...metadata, body, bodySha256: bodyHash(body), source, mode: "auto" as const, projectPinned: false,
      overriddenBuiltin: layers().builtins.has(metadata.id),
    };
    return { detail, version };
  }
  /** Pass the original generator output and the action ID captured when generation started. */
  function saveGeneratedReference(draft: GeneratedReferenceSkillDraft, actionId: string): ReferenceSkillGrant {
    const input = validate(draft);
    const expected = draft.bodySha256;
    if (typeof actionId !== "string" || !actionId.trim() || !projectReference({ source: "project", id: input.id }))
      throw Error("invalid_reference_skill_generation");
    if (bodyHash(input.body) !== expected) throw Error("skill_digest_mismatch");
    const { detail, version } = save(input, "project", true);
    const published = referenceFiles.get(detail);
    if (!published || published.version !== version || detail.bodySha256 !== expected) throw Error("skill_digest_mismatch");
    const grant = Object.freeze({ id: detail.id, actionId, bodySha256: expected });
    issuedGrants.set(grant, published);
    return grant;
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
  const saveUser = (input: unknown) => save(input, "user").detail;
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
    saveProject: input => save(input, "project").detail, saveGeneratedReference, deleteProject: id => drop(id, "project"),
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

export function createTurnSkills(details: readonly SkillDetail[], text: string,
  legacy: readonly { name: string; body: string }[] = [], reference?: TurnReferenceSkills) {
  const skills = [...details].sort((a, b) => compare(a.id, b.id));
  const mentions = new Set([...text.matchAll(/(?<![a-zA-Z0-9_$-])\$([a-z0-9][a-z0-9-]{0,63})(?![a-zA-Z0-9_-])/gu)].map(match => match[1]));
  const selectedIds = new Set(reference?.selectedIds);
  const requested = (skill: SkillDetail) => mentions.has(skill.id) || (projectReference(skill) && selectedIds.has(skill.id));
  const granted = new Set<string>();
  const generation = reference?.generation;
  const grants = new Map((generation?.grants ?? []).filter(grant => grant.actionId === generation?.actionId)
    .map(grant => [grant.id, grant]));
  const eligible = new Map<string, SkillDetail>();
  for (const skill of skills) {
    if (skill.mode === "off" && projectReference(skill) && requested(skill)) {
      const grant = grants.get(skill.id);
      const issued = grant && issuedGrants.get(grant);
      const current = referenceFiles.get(skill);
      if (issued && current && !current.disabled && current.file === issued.file && current.version === issued.version &&
          grant.bodySha256 === skill.bodySha256) granted.add(skill.id);
    }
    if (skill.mode !== "off" || granted.has(skill.id)) eligible.set(skill.id, skill);
  }
  const integral = (skill: SkillDetail) => skill.source === "builtin" || midiReference(skill) || granted.has(skill.id);
  const fitsMidiLimit = (skill: SkillDetail) =>
    !midiReference(skill) || (referenceFiles.get(skill)?.size ?? bytes(skill.body)) <= loadBytes;
  const refs = new Map<string, TurnSkillRef>();
  const explicit = new Set<string>();
  const digests: SkillDigest[] = [];
  const loadDigests = new Map<string, string>();
  const warnings: string[] = [];
  let warningBytes = 0;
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
    Number(midiReference(b)) - Number(midiReference(a)) || Number(requested(b)) - Number(requested(a)));
  for (const skill of ordered) {
    const pinned = skill.mode === "pinned" || skill.projectPinned;
    const selected = requested(skill);
    if (!selected && (!pinned || audioReference(skill))) continue;
    explicit.add(skill.id);
    if (fitsMidiLimit(skill) && append((context ? "\n\n" : "") + "Music skill $" + skill.id + " (" + skill.name + ")\n", skill.body, !integral(skill))) {
      refs.set(skill.id, { id: skill.id, name: skill.name, via: selected ? "mention" : "pinned" });
      if (integral(skill)) digests.push({ offset: context.length - skill.body.length, length: skill.body.length, sha256: skill.bodySha256 });
    } else if (integral(skill)) {
      const warning = "skill_budget_exhausted: $" + skill.id;
      const size = bytes(warning) + 1;
      if (warningBytes + size <= turnBytes - disclosureBytes - catalogBytes) {
        warnings.push(warning);
        warningBytes += size;
      }
    }
  }
  for (const skill of legacy.filter(item => !skills.some(skill => skill.name === item.name && skill.body === item.body)))
    append((context ? "\n\n" : "") + "Music skill (" + skill.name + ")\n", skill.body);
  remaining = catalogBytes;
  let catalog = false;
  for (const skill of eligible.values()) {
    if (projectReference(skill) || !skill.allow_implicit_invocation) continue;
    const prefix = catalog ? "\n" : (context ? "\n\n" : "") + "Available music skills (load with music_skill):\n";
    if (!append(prefix, "$" + skill.id + " | " + skill.name + " | " + skill.description, false)) break;
    catalog = true;
  }
  const loads = new Map<string, number>();
  verifySkillContext(context, digests);
  // The TUI appends these warnings to the context it sends to Pi.
  let available = turnBytes - bytes(context) - warningBytes;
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
      if (!skill || ((projectReference(skill) || !skill.allow_implicit_invocation) && !explicit.has(skill.id)))
        throw Error("skill_unavailable");
      if (integral(skill)) {
        if (!fitsMidiLimit(skill) || bytes(skill.body) > Math.min(loadBytes, available)) throw Error("skill_budget_exhausted");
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
