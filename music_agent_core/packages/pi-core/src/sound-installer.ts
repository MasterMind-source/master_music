import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { lstat, mkdtemp, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { createOpenSoundIndexSchema, readOpenSoundIndex, type OpenSoundAsset, type OpenSoundPack } from "@master-music/sound-registry";
import { z } from "zod/v3";
import { downloadSound, type SoundDownloadTransport } from "./sound-download.ts";
import { extractSoundArchive } from "./sound-archive.ts";
import { checkedDirectory, checkedFile, checkExtractedTree, fingerprint, makeDirectory, publishDirectory, writeCheckedBytes, writeCheckedFile } from "./sound-install-files.ts";

export const openSoundIndexSchema = createOpenSoundIndexSchema(z);
export const loadOpenSoundIndex = (path?: string | URL) => readOpenSoundIndex(openSoundIndexSchema, path);

type RegistrationCall = (input: Record<string, unknown>) => Promise<{
  status: string; error_code?: string; result?: unknown;
}>;
type InstallState = "local_ready" | "registered" | "recovery_needed";
interface InstallResult {
  status: InstallState;
  pack_id: string;
  reason?: string;
}
interface InstallerOptions {
  root: string;
  registration?: { mode: "mcp"; engine: "lite"; call: RegistrationCall };
  signal?: AbortSignal;
  // These overrides are accepted only in Node's test runner.
  test?: { indexPath?: string | URL; now?: () => number; transport?: SoundDownloadTransport };
}

const tokenLifetimeMs = 120_000;
const downloadDeadlineMs = 120_000;
const manifestFilename = "sound_pack.json";
const emptySignal = new AbortController().signal;

export async function prepareHqPacksRoot(root: string): Promise<string> {
  const target = resolve(root);
  // Validate an existing ancestor before creating any missing components.
  let parent = target;
  while (!await exists(parent)) parent = dirname(parent);
  if (parent === target) await checkedDirectory(target);
  else {
    if (!(await lstat(parent)).isDirectory() || await realpath(parent) !== parent) throw new Error("unsafe_pack_directory");
    await makeDirectory(target);
  }
  return target;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
async function exists(path: string) {
  try { await lstat(path); return true; }
  catch (error) {
    if (missing(error)) return false;
    throw error;
  }
}

function payloadName(asset: OpenSoundAsset) {
  return asset.kind === "single_file" ? "payload.sf2" : "archive";
}

function manifestFor(root: string, pack: OpenSoundPack) {
  const assets = new Map(pack.assets.map((asset) => [asset.asset_id, asset]));
  const tags = [...pack.genres];
  const roles = Object.fromEntries(Object.entries(pack.roles).map(([role, binding]) =>
    [role, { sound_id: binding.sound_id, preset_id: binding.preset_id, midi_channel: binding.midi_channel }]));
  const sounds = pack.sounds.map(({ asset_id, path, ...sound }) => {
    const asset = assets.get(asset_id)!;
    const blob = join(root, "registry_blobs", asset.sha256);
    const source = asset.kind === "single_file" ? join(blob, payloadName(asset)) : join(blob, "files", path);
    const identity = createHash("sha256").update(JSON.stringify([source, asset.sha256, pack.version])).digest("hex");
    return { ...sound, path: source, license: asset.license.name, tags: ["open-sound-index", identity] };
  });
  return { pack_id: pack.pack_id, version: pack.version, name: pack.name, tags, roles, sounds, open_sound_index: true };
}

async function verifyPayload(directory: string, asset: OpenSoundAsset, signal: AbortSignal, output?: string) {
  await checkedDirectory(directory);
  const file = await checkedFile(join(directory, payloadName(asset)));
  try {
    const before = await file.stat();
    if (await fingerprint(file, signal, asset.size_bytes) !== asset.sha256) throw new Error("asset_sha256_mismatch");
    if (asset.kind === "archive") {
      const tree = await extractSoundArchive(file, asset, output, signal);
      if (!output) await checkExtractedTree(join(directory, "files"), tree, signal);
      const after = await file.stat();
      if (before.size !== after.size || before.ctimeMs !== after.ctimeMs || after.nlink !== 1) throw new Error("pack_file_changed");
    }
  } finally { await file.close(); }
}

export class SoundInstaller {
  readonly root: string;
  private readonly tokens = new Map<string, { binding: string; expiresAt: number }>();

  private readonly options: InstallerOptions;
  constructor(options: InstallerOptions) {
    this.options = options;
    if (options.test && !process.env.NODE_TEST_CONTEXT) throw new Error("installer_test_options_outside_tests");
    this.root = resolve(options.root);
  }

  private async selection(id: string) {
    const { index, sha256 } = await loadOpenSoundIndex(this.options.test?.indexPath);
    const pack = index.packs.find(({ pack_id }) => pack_id === id);
    if (!pack) throw new Error("unknown_open_sound_pack");
    return { pack, sha256, hosts: index.allowed_hosts };
  }

  private now() {
    return this.options.test?.now?.() ?? Date.now();
  }

  private binding(sessionId: string, pack: OpenSoundPack, sha256: string) {
    if (!sessionId) throw new Error("interactive_session_required");
    return JSON.stringify([sessionId, pack.pack_id, pack.version, sha256, this.root]);
  }

  async preview(sessionId: string, id: string) {
    const { pack, sha256, hosts } = await this.selection(id);
    const binding = this.binding(sessionId, pack, sha256);
    const now = this.now();
    for (const [token, value] of this.tokens) if (value.expiresAt <= now || value.binding === binding) this.tokens.delete(token);
    if (this.tokens.size >= 128) this.tokens.delete(this.tokens.keys().next().value!);
    const token = randomBytes(24).toString("base64url");
    const expiresAt = now + tokenLifetimeMs;
    this.tokens.set(token, { binding, expiresAt });
    return { pack, token, expiresAt, hosts, target: join(this.root, id, manifestFilename),
      totalSize: pack.assets.reduce((sum, asset) => sum + asset.size_bytes, 0) };
  }

  async stylePacks(styleId: string) {
    const normalize = (value: string) => " " + value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim() + " ";
    const style = normalize(styleId);
    const affinity = (pack: OpenSoundPack) => pack.genres.filter((genre) => style.includes(normalize(genre))).length;
    return this.catalog("", (packs) => packs.filter((pack) => affinity(pack) > 0)
      .sort((a, b) => affinity(b) - affinity(a) || b.confidence - a.confidence).slice(0, 2));
  }

  async catalog(query: string, select: (packs: OpenSoundPack[]) => OpenSoundPack[] = (packs) => packs) {
    const { index } = await loadOpenSoundIndex(this.options.test?.indexPath);
    const words = query.toLowerCase().split(/\s+/u).filter(Boolean);
    const packs = index.packs.filter((pack) => {
      const searchable = [pack.pack_id, pack.name, ...pack.genres, ...Object.values(pack.roles).flatMap((role) => role.timbre_tags)].join(" ").toLowerCase();
      return words.every((word) => searchable.includes(word));
    });
    const out = [];
    for (const pack of select(packs)) {
      const manifest = manifestFor(this.root, pack);
      const path = join(this.root, pack.pack_id, manifestFilename);
      let status: InstallState | "uninstalled" = "uninstalled";
      try {
        await lstat(join(this.root, pack.pack_id));
        status = "recovery_needed";
        await this.verifyManifest(path, manifest, this.options.signal ?? emptySignal);
        for (const asset of pack.assets) await verifyPayload(join(this.root, "registry_blobs", asset.sha256), asset, this.options.signal ?? emptySignal);
        status = "local_ready";
        if (this.options.registration) status = (await this.reconcile(manifest)).status;
      } catch (error) {
        if (!missing(error)) status = "recovery_needed";
      }
      out.push({ pack, status, totalSize: pack.assets.reduce((sum, asset) => sum + asset.size_bytes, 0) });
    }
    return out;
  }

  private async verifyManifest(path: string, manifest: ReturnType<typeof manifestFor>, signal: AbortSignal) {
    const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + "\n");
    const file = await checkedFile(path);
    try {
      if (await fingerprint(file, signal, bytes.length) !== createHash("sha256").update(bytes).digest("hex")) {
        throw new Error("local_pack_manifest_conflict");
      }
    } finally { await file.close(); }
  }

  // The caller is the TUI editor submission boundary. No tool or replay handler receives this callback.
  async confirm(sessionId: string, id: string, token: string, cancel?: AbortSignal): Promise<InstallResult> {
    const authorization = this.tokens.get(token);
    this.tokens.delete(token);
    if (!authorization || authorization.expiresAt <= this.now()) throw new Error("invalid_or_expired_pack_confirmation");
    const { pack, sha256, hosts } = await this.selection(id);
    if (authorization.binding !== this.binding(sessionId, pack, sha256) || authorization.expiresAt <= this.now()) {
      throw new Error("pack_confirmation_binding_mismatch");
    }
    const signal = AbortSignal.any([this.options.signal ?? emptySignal, cancel ?? emptySignal]);
    signal.throwIfAborted();
    await prepareHqPacksRoot(this.root);
    // The inherited descriptor keeps the advisory lock held after flock exits.
    const lock = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn("flock", ["-x", "3"], { stdio: ["ignore", "ignore", "ignore", lock.fd], signal });
        child.once("error", reject);
        child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("pack_install_lock_failed")));
      });
      signal.throwIfAborted();
      return await this.install(pack, hosts, signal);
    } finally { await lock.close(); }
  }

  private async install(pack: OpenSoundPack, hosts: string[], signal: AbortSignal): Promise<InstallResult> {
    const id = pack.pack_id;
    const destination = join(this.root, id);
    const manifestPath = join(destination, manifestFilename);
    const manifest = manifestFor(this.root, pack);
    const staging = await mkdtemp(join(this.root, ".install-"));
    let keepBackup = false;
    try {
      const backup = join(staging, "previous-manifest");
      const existingDirectory = await exists(destination);
      let replacesManifest = false;
      let writeManifest = true;
      if (existingDirectory) {
        await checkedDirectory(destination);
        if (await exists(manifestPath)) {
          try {
            await this.verifyManifest(manifestPath, manifest, signal);
            writeManifest = false;
          } catch (error) {
            if (!["local_pack_manifest_conflict", "asset_size_mismatch"].includes((error as Error).message)) throw error;
            const previous = await checkedFile(manifestPath);
            try {
              if ((await previous.stat()).size > 16 * 1024 * 1024) throw new Error("local_pack_manifest_conflict");
              await writeCheckedBytes(backup, await previous.readFile(), signal);
              replacesManifest = true;
            } finally { await previous.close(); }
          }
        }
      }
      const blobsRoot = join(this.root, "registry_blobs");
      if (await exists(blobsRoot)) await checkedDirectory(blobsRoot);
      const pending = [];
      for (const asset of pack.assets) {
        const blob = join(blobsRoot, asset.sha256);
        if (await exists(blob)) {
          try {
            await verifyPayload(blob, asset, signal);
            continue;
          } catch (error) {
            signal.throwIfAborted();
            if (!missing(error) &&
                !["asset_sha256_mismatch", "asset_size_mismatch", "archive_cache_mismatch"].includes((error as Error).message)) throw error;
            await rename(blob, join(staging, "corrupt-" + asset.sha256));
          }
        }
        const stage = join(staging, "asset-" + asset.asset_id);
        await makeDirectory(stage);
        const downloadSignal = AbortSignal.any([signal, AbortSignal.timeout(downloadDeadlineMs)]);
        const body = await downloadSound(asset.url, hosts, downloadSignal, this.options.test?.transport);
        const digest = await writeCheckedFile(join(stage, payloadName(asset)), body, asset.size_bytes, downloadSignal);
        if (digest !== asset.sha256) throw new Error("asset_sha256_mismatch");
        await verifyPayload(stage, asset, signal, asset.kind === "archive" ? join(stage, "files") : undefined);
        for (const sound of pack.sounds.filter(({ asset_id }) => asset_id === asset.asset_id)) {
          const entry = await checkedFile(join(stage, asset.kind === "archive" ? join("files", sound.path) : payloadName(asset)));
          await entry.close();
        }
        pending.push({ asset, stage, blob });
      }
      const packStage = join(staging, "manifest");
      await writeCheckedBytes(join(packStage, manifestFilename), Buffer.from(JSON.stringify(manifest, null, 2) + "\n"), signal);
      signal.throwIfAborted();
      if (pending.length) await makeDirectory(blobsRoot);
      for (const { asset, stage, blob } of pending) {
        await publishDirectory(stage, blob);
        // Verify the winner when multiple processes raced to populate the same digest.
        if (await exists(stage)) await verifyPayload(blob, asset, signal);
      }
      for (const sound of manifest.sounds) {
        const entry = await checkedFile(sound.path);
        await entry.close();
      }
      signal.throwIfAborted();
      if (writeManifest) {
        if (existingDirectory) await rename(join(packStage, manifestFilename), manifestPath);
        else await publishDirectory(packStage, destination);
      }
      const result = await this.register(manifestPath, manifest, signal);
      if (result.status === "recovery_needed" && replacesManifest) {
        try { await rename(backup, manifestPath); }
        catch {
          keepBackup = true;
          return { ...result, reason: "manifest_rollback_failed; previous manifest retained" };
        }
      }
      return result;
    } finally {
      if (!keepBackup) await rm(staging, { recursive: true, force: true });
    }
  }

  private async register(manifestPath: string, manifest: ReturnType<typeof manifestFor>, signal: AbortSignal): Promise<InstallResult> {
    const id = manifest.pack_id;
    if (!this.options.registration || signal.aborted) return { status: "local_ready", pack_id: id };
    try {
      const result = await this.options.registration.call({ action: "pack_import", path: manifestPath, allow_external_paths: true });
      if (result.status === "succeeded") return { status: "registered", pack_id: id };
      if (!["pack_exists", "partial_import_commit_uncertain"].includes(result.error_code ?? "") &&
          result.status !== "uncertain" && !/timeout|deadline/iu.test(result.error_code ?? "")) {
        return { status: "recovery_needed", pack_id: id, reason: result.error_code ?? result.status };
      }
    } catch {
      // A dropped response may follow a successful commit. Read back both registries.
    }
    const result = await this.reconcile(manifest);
    return result.status === "local_ready" ? { ...result, status: "recovery_needed", reason: "registration_not_visible" } : result;
  }

  private async reconcile(manifest: ReturnType<typeof manifestFor>): Promise<InstallResult> {
    const pack_id = manifest.pack_id;
    const recovery = { pack_id, status: "recovery_needed", reason: "registration_readback_mismatch" } as const;
    try {
      const call = this.options.registration!.call;
      const [packResult, catalogResult] = await Promise.all([
        call({ action: "pack_get", pack_id }), call({ action: "catalog" }),
      ]);
      if (packResult.error_code === "pack_missing" && catalogResult.status === "succeeded") return { status: "local_ready", pack_id };
      if (packResult.status !== "succeeded" || catalogResult.status !== "succeeded") return recovery;
      const pack = (packResult.result as { pack?: typeof manifest }).pack;
      const resources = (catalogResult.result as { resources?: Array<{
        sound_id: string; format: string; availability: string; tags?: string[]; presets?: Array<{ preset_id: string }>;
      }> }).resources;
      if (pack?.pack_id !== pack_id || pack.version !== manifest.version || !resources ||
          Object.keys(pack.roles ?? {}).length !== Object.keys(manifest.roles).length) return recovery;
      for (const sound of manifest.sounds) {
        const resource = resources.find(({ sound_id }) => sound_id === sound.sound_id);
        if (!resource || resource.availability !== "available" || sound.format !== resource.format ||
            !sound.tags.every((tag) => resource.tags?.includes(tag))) return recovery;
        for (const [role, binding] of Object.entries(manifest.roles)) {
          if (sound.sound_id !== binding.sound_id) continue;
          const actual = pack.roles[role];
          if (actual?.sound_id !== binding.sound_id || actual.preset_id !== binding.preset_id ||
              actual.midi_channel !== binding.midi_channel || !resource.presets?.some(({ preset_id }) => preset_id === binding.preset_id)) return recovery;
        }
      }
      return { status: "registered", pack_id };
    } catch { return recovery; }
  }
}
