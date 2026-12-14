export type SkillMode = "auto" | "pinned" | "off";
export type SkillCategory = "genre" | "craft" | "custom";
export type TurnSkillRef = { id: string; name: string; via: "pinned" | "mention" | "loaded" };
export type SaveUserSkillInput = {
  id: string;
  name: string;
  description: string;
  category?: SkillCategory;
  allow_implicit_invocation?: boolean;
  body: string;
};
export type LegacySkill = { id: string; name: string; body: string; enabled: boolean };
export type SkillSummary = Required<Omit<SaveUserSkillInput, "body">> & {
  source: "builtin" | "user";
  overriddenBuiltin: boolean;
  mode: SkillMode;
  projectPinned: boolean;
};
export type SkillDetail = SkillSummary & { body: string };
export type SkillStore = {
  details(): SkillDetail[];
  list(): SkillSummary[];
  get(id: unknown): SkillDetail;
  saveUser(input: unknown): SkillDetail;
  deleteUser(id: unknown): void;
  setMode(id: unknown, mode: unknown): SkillSummary[];
  setProjectPinned(id: unknown, pinned: unknown): SkillSummary[];
  migrateLegacy(items: unknown): { migrated: number; skills: SkillSummary[] };
};
