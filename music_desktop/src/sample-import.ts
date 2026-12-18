import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { killFFmpeg, nativeAudioFFmpeg } from "./native-audio.ts";

const sourceLimit = 256 * 1024 * 1024;
const maxFrames = 1 << 24;
const formats: Record<string, string> = {
  ".mp3": "mp3", ".ogg": "ogg", ".m4a": "mov", ".aif": "aiff", ".aiff": "aiff",
};

// Bitexact PCM to a pipe contains just fmt and data. Inspect the actual output
// layout before writing any payload. No duration estimate or channel remapping.
async function streamFile(binary: string, args: string[], file: string, signal: AbortSignal, pcm: boolean) {
  signal.throwIfAborted();
  const grouped = process.platform !== "win32";
  const child = spawn(binary, args, { windowsHide: true, detached: grouped, stdio: ["ignore", "pipe", "ignore"] });
  let spawnFailed = false, bytes = 0, headerSize = 0, stride = 0;
  const closed = new Promise<number | null>(resolve => {
    child.once("error", () => { spawnFailed = true; });
    child.once("close", resolve);
  });
  const stop = () => killFFmpeg(child, grouped);
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, 120_000);
  const invalid = pcm ? "音频解码失败，请检查文件格式" : "无法读取采样，请选择 256 MiB 以内的普通本地文件，不能使用链接";
  try {
    await pipeline(child.stdout, async function* (chunks) {
      let prefix = Buffer.alloc(0);
      for await (const chunk of chunks) {
        bytes += chunk.length;
        if (bytes > (pcm ? 68 + maxFrames * 8 : sourceLimit)) throw Error("采样字节数超过上限");
        if (pcm && !stride) {
          prefix = Buffer.concat([prefix, chunk]);
          if (prefix.length < 36) continue;
          const fmt = prefix.readUInt32LE(16);
          const channels = prefix.readUInt16LE(22), rate = prefix.readUInt32LE(24);
          if (channels < 1 || channels > 2) throw Error("仅支持单声道或双声道采样");
          if (rate < 8000 || rate > 192000) throw Error("采样率须在 8000–192000 Hz 之间");
          if (fmt !== 16 && fmt !== 40) throw Error(invalid);
          headerSize = fmt + 28;
          if (prefix.length < headerSize) continue;
          if (prefix.toString("ascii", 8, 16) !== "WAVEfmt " ||
              prefix.toString("ascii", headerSize - 8, headerSize - 4) !== "data" ||
              prefix.readUInt16LE(34) !== 32 || prefix.readUInt16LE(32) !== channels * 4) throw Error(invalid);
          stride = channels * 4;
          yield prefix;
          continue;
        }
        if (pcm && bytes - headerSize > stride * maxFrames) throw Error("采样超过 16,777,216 帧上限");
        yield chunk;
      }
    }, createWriteStream(file, { flags: "wx", mode: 0o600 }));
    const code = await closed;
    signal.throwIfAborted();
    if (spawnFailed && pcm) throw Error("FFmpeg 不可用。请安装 FFmpeg，或直接导入 WAV / FLAC。");
    if (code !== 0 || bytes <= headerSize || (pcm && (!stride || (bytes - headerSize) % stride))) throw Error(invalid);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
    if (child.exitCode === null && child.signalCode === null) stop();
    await closed;
  }
  if (pcm) {
    // Replace the two unknown lengths emitted for non-seekable stdout.
    const handle = await open(file, "r+");
    try {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(bytes - 8);
      await handle.write(size, 0, 4, 4);
      size.writeUInt32LE(bytes - headerSize);
      await handle.write(size, 0, 4, headerSize - 4);
    } finally { await handle.close(); }
  }
}

export async function stageSample(root: string, resources: string, engine: string, source: string, signal: AbortSignal) {
  const ext = extname(source).toLowerCase();
  const format = formats[ext];
  if (!isAbsolute(source) || (!format && ext !== ".wav" && ext !== ".flac"))
    throw Error("请选择本地 WAV、FLAC、MP3、OGG、M4A 或 AIFF 文件");
  const media = join(root, "media");
  await mkdir(media, { recursive: true, mode: 0o700 });
  if (!(await lstat(media)).isDirectory()) throw Error("工程素材目录不安全");
  const id = randomUUID(), snapshot = join(media, id + ".snapshot"), wav = join(media, id + ".part");
  const ref = "media/" + id + (format ? ".wav" : ext);
  try {
    await streamFile(engine, ["audio-snapshot", source, String(sourceLimit), "--sample"], snapshot, signal, false);
    if (format) {
      await streamFile(nativeAudioFFmpeg(resources), [
        "-nostdin", "-hide_banner", "-threads", "1", "-filter_threads", "1", "-v", "error", "-xerror",
        "-max_alloc", "67108864", "-protocol_whitelist", "file", "-f", format, "-vn", "-sn", "-dn", "-i", snapshot,
        "-map", "0:a:0", "-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact",
        "-threads", "1", "-c:a", "pcm_s32le", "-f", "wav", "pipe:1",
      ], wav, signal, true);
    }
    signal.throwIfAborted();
    await rename(format ? wav : snapshot, join(root, ref));
    return ref;
  } finally {
    await rm(snapshot, { force: true });
    await rm(wav, { force: true });
  }
}
