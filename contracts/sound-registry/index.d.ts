export interface AssetLicense {
  spdx: string;
  name: string;
  url: string;
  attribution: string;
  terms: string;
}
interface DownloadAsset {
  asset_id: string;
  url: string;
  sha256: string;
  size_bytes: number;
  filename: string;
  license: AssetLicense;
}
export type OpenSoundAsset = DownloadAsset & ({ kind: "single_file" } | {
  kind: "archive";
  entry_relpath: string;
  extraction: { max_total_bytes: number; max_file_bytes: number; max_entries: number };
});
export interface OpenSoundPack {
  pack_id: string;
  version: string;
  name: string;
  genres: string[];
  confidence: number;
  assets: OpenSoundAsset[];
  sounds: Array<{ sound_id: string; format: "sf2" | "sfz" | "wavkit"; asset_id: string; path: string }>;
  roles: Record<string, { sound_id: string; preset_id: string; midi_channel: number; timbre_tags: string[] }>;
}
export interface OpenSoundIndex {
  schema_version: 1;
  allowed_hosts: string[];
  packs: OpenSoundPack[];
}
interface Schema {
  parse(value: unknown): OpenSoundIndex;
  safeParse(value: unknown): { success: true; data: OpenSoundIndex } | { success: false; error: Error };
}
export function createOpenSoundIndexSchema(z: unknown): Schema;
export function readOpenSoundIndex(schema: Schema, path?: string | URL): Promise<{ index: OpenSoundIndex; sha256: string }>;
export function safeRegistryPath(value: string): boolean;
export function authorizedDownloadUrl(value: string, allowedHosts: readonly string[]): URL;
