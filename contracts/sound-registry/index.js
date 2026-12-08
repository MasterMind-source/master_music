import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";

const identifier = /^[a-z0-9][a-z0-9_.-]{0,63}$/u;
const hostName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;
const roles = ["drums", "bass", "lead", "harmony", "strings"];
const reserved = new Set(["assets", "registry_blobs", "previews", "constructor", "prototype"]);
const MiB = 1024 ** 2;

export function safeRegistryPath(value) {
  return value.length <= 1024 && value.split("/").every((part) =>
    part.length > 0 && part.length <= 255 && part !== "." && part !== ".." && !/[\\:\x00-\x1f\x7f]/u.test(part));
}

export function authorizedDownloadUrl(value, allowedHosts) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.port || url.username || url.password || url.hash ||
      !hostName.test(url.hostname) || isIP(url.hostname) || !allowedHosts.includes(url.hostname)) {
    throw new Error("download_url_not_allowed");
  }
  return url;
}

export function createOpenSoundIndexSchema(z) {
  const id = z.string().regex(identifier);
  const text = z.string().trim().min(1).max(1024).regex(/^[^\x00-\x1f\x7f]+$/u);
  const path = z.string().refine(safeRegistryPath);
  const unique = (items) => new Set(items).size === items.length;
  const license = z.object({ spdx: text, name: text, url: z.string().url().startsWith("https://"),
    attribution: text, terms: text }).strict();
  const asset = z.object({ asset_id: id, url: z.string().url().max(2048),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u), size_bytes: z.number().int().positive().max(512 * MiB),
    filename: path.refine((value) => !value.includes("/")), license }).strict();
  const assets = z.discriminatedUnion("kind", [
    asset.extend({ kind: z.literal("single_file") }),
    asset.extend({ kind: z.literal("archive"), entry_relpath: path,
      extraction: z.object({ max_total_bytes: z.number().int().positive().max(2 * 1024 * MiB),
        max_file_bytes: z.number().int().positive().max(512 * MiB), max_entries: z.number().int().positive().max(20_000) }).strict() }),
  ]);
  const sound = z.object({ sound_id: id, format: z.enum(["sf2", "sfz", "wavkit"]), asset_id: id, path }).strict();
  const binding = z.object({ sound_id: id, preset_id: id, midi_channel: z.number().int().min(0).max(15),
    timbre_tags: z.array(text).min(1).max(32) }).strict();
  const pack = z.object({ pack_id: id.refine((value) => !reserved.has(value)), version: text, name: text,
    genres: z.array(text).min(1).max(32), confidence: z.number().min(0).max(1),
    assets: z.array(assets).min(1).max(32), sounds: z.array(sound).min(1).max(32),
    roles: z.record(z.enum(roles), binding).refine((value) => Object.keys(value).length > 0) }).strict();
  return z.object({ schema_version: z.literal(1), allowed_hosts: z.array(z.string().regex(hostName)).min(1).max(32),
    packs: z.array(pack).min(1).max(256) }).strict().superRefine((index, ctx) => {
    const issue = (message, path) => ctx.addIssue({ code: "custom", message, path });
    if (!unique(index.allowed_hosts) || index.allowed_hosts.some(isIP)) issue("invalid allowed_hosts", ["allowed_hosts"]);
    if (!unique(index.packs.map(({ pack_id }) => pack_id))) issue("duplicate pack_id", ["packs"]);
    if (!unique(index.packs.flatMap(({ sounds }) => sounds.map(({ sound_id }) => sound_id)))) issue("duplicate sound_id", ["packs"]);
    for (const [i, pack] of index.packs.entries()) {
      const base = ["packs", i];
      const byAsset = new Map(pack.assets.map((asset) => [asset.asset_id, asset]));
      const bySound = new Map(pack.sounds.map((sound) => [sound.sound_id, sound]));
      if (byAsset.size !== pack.assets.length) issue("duplicate asset_id", [...base, "assets"]);
      for (const [j, asset] of pack.assets.entries()) {
        const field = [...base, "assets", j];
        try {
          const url = authorizedDownloadUrl(asset.url, index.allowed_hosts);
          // Pinned assets have a full commit identifier or a versioned release download path.
          if (!/(?:^|\/)[a-f0-9]{40}(?:\/|$)/u.test(url.pathname) &&
              !/\/releases\/download\/v?\d+\.\d+(?:\.\d+)?(?:[-.][\w.-]+)?\//u.test(url.pathname)) {
            issue("asset URL must identify a fixed commit or release", [...field, "url"]);
          }
        } catch { issue("asset URL is not allowlisted HTTPS/443", [...field, "url"]); }
        if (asset.kind === "archive" && (!/\.(zip|tar|tar\.gz|tgz)$/iu.test(asset.filename) ||
          asset.extraction.max_file_bytes > asset.extraction.max_total_bytes)) {
          issue("invalid archive format or extraction limits", field);
        }
        if (!pack.sounds.some((sound) => sound.asset_id === asset.asset_id &&
          (asset.kind === "single_file" || sound.path === asset.entry_relpath))) {
          issue("asset has no matching sound entry", field);
        }
      }
      for (const [j, sound] of pack.sounds.entries()) {
        const asset = byAsset.get(sound.asset_id);
        const entryName = sound.path.split("/").at(-1);
        const validFormat = sound.format === "wavkit" ? entryName === "kit.json"
          : entryName.toLowerCase().endsWith("." + sound.format);
        if (!asset || !validFormat || (asset.kind === "single_file" && (sound.format !== "sf2" || sound.path !== asset.filename))) {
          issue("invalid sound asset or entry path", [...base, "sounds", j]);
        }
      }
      for (const [role, binding] of Object.entries(pack.roles)) {
        const sound = bySound.get(binding.sound_id);
        const preset = /^sf2\.b(\d{1,5})\.p(\d{1,3})$/u.exec(binding.preset_id);
        if (!sound || (sound.format === "sf2" ? !preset || Number(preset[1]) > 16383 || Number(preset[2]) > 127
          : binding.preset_id !== sound.format + ".default")) issue("invalid role sound_id or preset_id", [...base, "roles", role]);
      }
    }
  });
}

export async function readOpenSoundIndex(schema, path = new URL("./open_sound_index.json", import.meta.url)) {
  const bytes = await readFile(path);
  if (bytes.length > 1024 ** 2) throw new Error("open_sound_index_too_large");
  return { index: schema.parse(JSON.parse(bytes.toString("utf8"))), sha256: createHash("sha256").update(bytes).digest("hex") };
}
