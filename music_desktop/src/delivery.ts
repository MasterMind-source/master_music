import { execFile } from "node:child_process";
import { join, dirname, basename } from "node:path";
import { lstat, readFile, readdir, realpath, rename, statfs, writeFile } from "node:fs/promises";
import { songFields, type MasterReading, type SongMeta, type Summary } from "./desktop-types";
import { ExportAudioError } from "./native-audio";

export async function checkExportSpace(directory: string, bytes: number) {
  const disk = await statfs(directory);
  if (disk.bavail * disk.bsize < bytes + 1024 * 1024) throw new ExportAudioError("export_disk_full");
}

// Escape each value before putting it into any block or table. Never allow a
// user-provided newline to start a new block, or an HTML entity to undo escaping.
function markdown(text: string) {
  return text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim()
    .replace(/[&<>]/g, c => c === "&" ? "&amp;" : c === "<" ? "&lt;" : "&gt;")
    .replace(/[\\`*_{}[\]()#+.!|~=-]/g, "\\$&");
}

export type FullMaster = {
  revision: number;
  catalog_revision?: number;
  session_id: string;
  reading: MasterReading;
};

export function songMarkdown(state: Summary & { session_id: string }, meta: SongMeta, master?: FullMaster) {
  const lines = ["# " + markdown(state.name || "未命名曲目"), "",
    `修订 ${state.revision} · ${state.timeline.bpm} BPM · ${state.timeline.numerator}/${state.timeline.denominator} · ${state.timeline.sample_rate} Hz`, ""];
  for (const key of Object.keys(songFields) as (keyof SongMeta)[]) {
    if (meta[key]) lines.push(`- ${songFields[key]}　${markdown(meta[key])}`);
  }
  lines.push("", "## 音轨", "", "| 序号 | 轨名 | 类型 |", "| --- | --- | --- |");
  state.tracks.forEach((track, index) => lines.push(
    `| ${index + 1} | ${markdown(track.name)} | ${track.kind === "midi" ? "MIDI" : "音频"} |`));
  const meter = master && master.session_id === state.session_id && master.revision === state.revision &&
    master.catalog_revision === state.catalog_revision ? master.reading : undefined;
  lines.push("", "## 全曲主混音 · EBU R128", "",
    meter && Number.isFinite(meter.integrated_lufs) && Number.isFinite(meter.true_peak_dbtp)
      ? `集成响度 ${meter.integrated_lufs} LUFS · 真峰值 ${meter.true_peak_dbtp} dBTP`
      : "暂无当前版本全曲主混音计量", "");
  return lines.join("\n");
}

export async function stagePortableProject(engine: string, root: string, temporary: string,
  staging: string, output: string, signal: AbortSignal, legacyDigests: ReadonlyMap<string, string>) {
  const snapshot = join(temporary, "snapshot");
  const project = dirname(dirname(temporary));
  const filename = "project.mproj.json";
  const source = JSON.parse(await readFile(join(snapshot, filename), "utf8"));
  const media = new Set<string>();
  const dependencies = new Map<string, object>();
  let size = 0;
  for (const track of source.tracks) {
    if (track.sound_binding) {
      const { sound_id, preset_id } = track.sound_binding;
      const resource_digest = track.sound_binding.resource_digest ?? legacyDigests.get(sound_id);
      if (!resource_digest) throw Error("缺少音源摘要，请检查音源依赖。");
      dependencies.set(JSON.stringify([sound_id, preset_id, resource_digest]), { sound_id, preset_id, resource_digest });
    }
    for (const region of track.audio_regions) {
      const file = region.source_path;
      if (media.has(file)) continue;
      // Imported projects store media-N in the project, desktop imports use task/media.
      // Authorize neither arbitrary workspace files nor symlinks into other directories.
      if (!(dirname(file) === join(root, "media") && /^[a-f0-9-]{36}\.(wav|flac)$/.test(basename(file)) ||
            dirname(file) === project && /^media-\d+\.(wav|flac)$/.test(basename(file))) ||
          await realpath(file) !== file) throw Error("external_media_authorization_required");
      const info = await lstat(file);
      if (!info.isFile() || info.nlink !== 1) throw Error("invalid_audio_path");
      size += info.size;
      media.add(file);
    }
  }
  await checkExportSpace(staging, size + Buffer.byteLength(JSON.stringify(source)));
  signal.throwIfAborted();
  // The engine leases both directories. Keep lock files and failed copy stages
  // outside the published tree. Wait for close even on cancellation or timeout.
  const target = join(staging, "portable");
  await new Promise<void>((resolve, reject) => {
    const child = execFile(engine, ["copy-project", snapshot, target, root, "--relative-media"],
      { windowsHide: true, timeout: 120000 });
    const stop = () => { child.kill("SIGKILL"); };
    signal.addEventListener("abort", stop, { once: true });
    let failure: Error | undefined;
    child.once("error", error => { failure = error; });
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      if (failure) reject(failure);
      else if (code === 0) resolve();
      else reject(Error("工程复制失败，请检查素材授权、摘要和容量。"));
    });
  });
  signal.throwIfAborted();
  const portable = JSON.parse(await readFile(join(target, filename), "utf8"));
  const allowed = new Set([filename]);
  for (const track of portable.tracks) {
    for (const region of track.audio_regions) {
      if (!/^media-\d+\.(wav|flac)$/.test(region.source_path) || region.source !== region.source_path)
        throw Error("invalid_audio_path");
      allowed.add(region.source_path);
    }
  }
  const entries = await readdir(target, { withFileTypes: true });
  if (entries.length !== allowed.size || entries.some(e => !e.isFile() || !allowed.has(e.name)))
    throw Error("invalid_export_artifact");
  await rename(target, join(output, "工程"));
  await writeFile(join(output, "音源依赖.json"), JSON.stringify([...dependencies.values()], null, 2) + "\n", { flag: "wx" });
  return entries.length + 1;
}

// A routed project's selected MIDI view can leave dangling send/sidechain IDs
// during engine validation. Slice the private format-1 result by project order,
// retaining its conductor and exact event bytes, including port assignments.
export async function selectHandoffMidi(file: string, tracks: Summary["tracks"], ids: string[]) {
  const midi = tracks.filter(t => t.kind === "midi" && !(t.mix.mute && t.missing_dependency));
  const data = await readFile(file);
  if (data.toString("ascii", 0, 4) !== "MThd" || data.readUInt32BE(4) !== 6 ||
      data.readUInt16BE(8) !== 1 || data.readUInt16BE(10) !== midi.length + 1)
    throw Error("invalid_export_midi");
  const chunks = [data.subarray(0, 14)];
  let offset = 14;
  for (let i = 0; i <= midi.length; i++) {
    if (data.toString("ascii", offset, offset + 4) !== "MTrk") throw Error("invalid_export_midi");
    const end = offset + 8 + data.readUInt32BE(offset + 4);
    if (!i || ids.includes(midi[i - 1].track_id)) chunks.push(data.subarray(offset, end));
    offset = end;
  }
  if (offset !== data.length) throw Error("invalid_export_midi");
  if (chunks.length === 2) throw Error("export_no_midi_tracks");
  data.writeUInt16BE(chunks.length - 1, 10);
  await writeFile(file, Buffer.concat(chunks));
}
