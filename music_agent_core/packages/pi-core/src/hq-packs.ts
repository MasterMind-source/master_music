import { readdir, readFile } from "node:fs/promises";
import { lstatSync } from "node:fs";
import { delimiter, resolve } from "node:path";

export interface PackRoleBinding {
  readonly sound_id: string;
  readonly preset_id?: string;
  readonly midi_channel?: number;
  readonly program?: number;
  readonly format?: string;
}

export interface HqSoundPack {
  readonly pack_id: string;
  readonly name: string;
  readonly manifestPath: string;
  readonly roles: Readonly<Record<string, PackRoleBinding>>;
  readonly formats: readonly string[];
}

export function buildAllowedSoundDirs(hqPacksRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = resolve(hqPacksRoot);
  return [...new Set([
    "/usr/share/soundfonts", "/usr/local/share/soundfonts",
    ...(env.HME_ALLOWED_SOUND_DIRS ?? "").split(delimiter).filter(Boolean),
    ...(lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ? [root] : []),
  ])].join(delimiter);
}

export async function discoverHqPacks(root: string): Promise<HqSoundPack[]> {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return [];
  const dirs = await readdir(root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const packs = await Promise.all(dirs.filter((dir) => dir.isDirectory()).map(async ({ name }) => {
    const manifestPath = resolve(root, name, "sound_pack.json");
    try {
      const stat = lstatSync(manifestPath);
      if (!stat.isFile() || stat.nlink !== 1) return undefined;
      const raw = JSON.parse(await readFile(manifestPath, "utf8"));
      if (typeof raw?.pack_id !== "string" || !raw.pack_id) return undefined;
      const roles = Object.fromEntries(Object.entries(raw.roles ?? {}).flatMap(([role, value]) => {
        const binding = value as Partial<PackRoleBinding> | null;
        return typeof binding?.sound_id === "string" ? [[role, {
          sound_id: binding.sound_id,
          ...(typeof binding.preset_id === "string" ? { preset_id: binding.preset_id } : {}),
          ...(Number.isInteger(binding.midi_channel) ? { midi_channel: binding.midi_channel } : {}),
          ...(Number.isInteger(binding.program) && binding.program! >= 0 && binding.program! <= 127 ? { program: binding.program } : {}),
          ...(Array.isArray(raw.sounds) && raw.sounds.find((sound: any) => sound.sound_id === binding.sound_id)?.format
            ? { format: raw.sounds.find((sound: any) => sound.sound_id === binding.sound_id).format } : {}),
        }]] : [];
      }));
      const formats = new Set<string>();
      if (Array.isArray(raw.sounds)) {
        for (const sound of raw.sounds) if (typeof sound?.format === "string") formats.add(sound.format);
      }
      return { pack_id: raw.pack_id, name: typeof raw.name === "string" ? raw.name : raw.pack_id, manifestPath, roles, formats: [...formats].sort() };
    } catch {
      return undefined;
    }
  }));
  return packs.flatMap((pack) => pack ? [pack] : [])
    .sort((a, b) => a.pack_id.localeCompare(b.pack_id) || a.manifestPath.localeCompare(b.manifestPath));
}

export interface WorkbenchTrack {
  readonly track_id: string;
  readonly name?: string;
  readonly role?: string;
  readonly kind?: string;
  readonly note_count?: number;
  readonly sound_binding?: { sound_id?: string; preset_id?: string } | null;
  readonly mix?: { volume_db?: number; gain_db?: number; pan?: number; mute?: boolean; solo?: boolean };
}

const roleAliases: Readonly<Record<string, RegExp>> = {
  drums: /\b(?:drums?|percussion|drumkit|kit)\b|鼓组/u,
  bass: /\b(?:bass|contrabass|doublebass)\b|贝斯|低音/u,
  harmony: /\b(?:harmony|chords?|comping|accompaniment)\b|和声|伴奏/u,
  lead: /\b(?:lead|melody|solo)\b|主旋律/u,
  strings: /\b(?:strings?|violin|viola|cello)\b|弦乐/u,
};

export function buildTrackRoleMap(tracks: readonly WorkbenchTrack[], packRoles: Readonly<Record<string, unknown>>) {
  const roles = Object.keys(packRoles);
  const assignments: Array<[string, string]> = [];
  const unmatchedTracks: WorkbenchTrack[] = [];
  for (const track of tracks) {
    const name = (track.name ?? "").toLowerCase().replaceAll("_", " ");
    const explicit = track.role?.trim().toLowerCase();
    const matches = explicit ? roles.filter((role) => role.toLowerCase() === explicit) :
      roles.filter((role) => role.toLowerCase() === name || (Object.hasOwn(roleAliases, role) && roleAliases[role].test(name)));
    if (track.track_id && (!track.kind || track.kind === "midi") && matches.length === 1) {
      assignments.push([track.track_id, matches[0]]);
    } else {
      unmatchedTracks.push(track);
    }
  }
  const matchedRoles = new Set(assignments.map(([, role]) => role));
  return { trackRoleMap: Object.fromEntries(assignments), unmatchedRoles: roles.filter((role) => !matchedRoles.has(role)), unmatchedTracks };
}

/** Public pack candidate metadata; manifest paths never cross the suggestion boundary. */
export function referencePackCandidates(packs: readonly HqSoundPack[]) {
  return packs.map((pack) => ({ pack_id: pack.pack_id, name: pack.name, formats: [...pack.formats],
    roles: Object.fromEntries(Object.entries(pack.roles).map(([role, binding]) => [role, {
      sound_id: binding.sound_id, ...(binding.preset_id ? { preset_id: binding.preset_id } : {}),
      ...(binding.program !== undefined ? { program: binding.program } : {}), ...(binding.format ? { format: binding.format } : {}),
    }])) }));
}
