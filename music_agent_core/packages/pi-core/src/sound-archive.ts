import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import { once } from "node:events";
import { safeRegistryPath, type OpenSoundAsset } from "@master-music/sound-registry";
import yauzl from "yauzl";
import type { Entry, ZipFile } from "yauzl";
import { makeDirectory, writeCheckedFile, type ArchiveMemberFingerprint } from "./sound-install-files.ts";

type Archive = Extract<OpenSoundAsset, { kind: "archive" }>;
type Member = { path: string; directory: boolean; size: number; read: () => Promise<Readable> };

async function* zipMembers(file: FileHandle): AsyncGenerator<Member> {
  const zip = await new Promise<ZipFile>((resolve, reject) => {
    yauzl.open("/proc/self/fd/" + file.fd, { lazyEntries: true, autoClose: false, strictFileNames: true },
      (error, value) => error ? reject(error) : resolve(value));
  });
  try {
    for (let i = 0; i < zip.entryCount; i++) {
      const entry = await new Promise<Entry>((resolve, reject) => {
        zip.once("error", reject);
        zip.once("entry", (value) => { zip.off("error", reject); resolve(value); });
        zip.readEntry();
      });
      const directory = entry.fileName.endsWith("/");
      const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
      const dos = entry.externalFileAttributes & 0xff;
      if ((mode !== 0 && mode !== (directory ? 0o040000 : 0o100000)) ||
          (dos & 0x08) || ((dos & 0x10) && !directory) || entry.isEncrypted() ||
          entry.extraFields.some(({ id }) => [0x000d, 0x756e].includes(id))) {
        throw new Error("archive_member_type");
      }
      yield { path: entry.fileName, directory, size: entry.uncompressedSize, read: () =>
        new Promise((resolve, reject) => zip.openReadStream(entry, (error, stream) => error ? reject(error) : resolve(stream))) };
    }
  } finally {
    const closed = once(zip, "close");
    zip.close();
    await closed;
  }
}

async function* tarMembers(file: FileHandle, gzip: boolean, signal: AbortSignal): AsyncGenerator<Member> {
  const input = createReadStream("/proc/self/fd/" + file.fd, { signal });
  const gzipStream = gzip ? createGunzip() : undefined;
  if (gzipStream) input.on("error", (error) => gzipStream.destroy(error));
  const body = gzipStream ? input.pipe(gzipStream) : input;
  const iterator: AsyncIterator<Buffer> = body[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  const take = async (max: number): Promise<Buffer> => {
    signal.throwIfAborted();
    if (!pending.length) {
      const next = await iterator.next();
      if (next.done) return Buffer.alloc(0);
      pending = next.value;
    }
    const bytes = pending.subarray(0, max);
    pending = pending.subarray(bytes.length);
    return bytes;
  };
  const exact = async (size: number) => {
    const data = Buffer.alloc(size);
    for (let offset = 0; offset < size;) {
      const bytes = await take(size - offset);
      if (!bytes.length) throw new Error("archive_truncated");
      offset += bytes.copy(data, offset);
    }
    return data;
  };
  const field = (header: Buffer, start: number, end: number) => {
    const bytes = header.subarray(start, end);
    const nul = bytes.indexOf(0);
    if (nul !== -1 && bytes.subarray(nul).some((byte) => byte !== 0 && byte !== 32)) throw new Error("archive_invalid_tar_header");
    return new TextDecoder("utf-8", { fatal: true }).decode(nul === -1 ? bytes : bytes.subarray(0, nul));
  };
  const octal = (value: string) => {
    if (!/^[0-7]+$/u.test(value.trim())) throw new Error("archive_invalid_tar_header");
    return Number.parseInt(value.trim(), 8);
  };
  try {
    while (true) {
      const header = await exact(512);
      if (header.every((value) => value === 0)) {
        if ((await exact(512)).some((value) => value !== 0)) throw new Error("archive_invalid_tar_end");
        for (let padding = 0;;) {
          const bytes = await take(512);
          if (!bytes.length) return;
          padding += bytes.length;
          if (padding > 10240 || bytes.some((value) => value !== 0)) throw new Error("archive_invalid_tar_end");
        }
      }
      const checksum = header.reduce((sum, value, index) => sum + (index >= 148 && index < 156 ? 32 : value), 0);
      if (checksum !== octal(field(header, 148, 156)) || field(header, 257, 263) !== "ustar") {
        throw new Error("archive_invalid_tar_header");
      }
      const type = header[156];
      if (type !== 0 && type !== 48 && type !== 53 || field(header, 157, 257)) throw new Error("archive_member_type");
      const size = octal(field(header, 124, 136));
      const prefix = field(header, 345, 500);
      const path = (prefix ? prefix + "/" : "") + field(header, 0, 100);
      yield { path, directory: type === 53, size, read: async () => Readable.from((async function* () {
        for (let remaining = size; remaining > 0;) {
          const bytes = await take(remaining);
          if (!bytes.length) throw new Error("archive_truncated");
          remaining -= bytes.length;
          yield bytes;
        }
      })()) };
      await exact((512 - size % 512) % 512);
    }
  } finally {
    body.destroy();
    input.destroy();
  }
}

export async function extractSoundArchive(file: FileHandle, asset: Archive, stage: string | undefined, signal: AbortSignal) {
  const { max_total_bytes, max_file_bytes, max_entries } = asset.extraction;
  const members = asset.filename.toLowerCase().endsWith(".zip") ? zipMembers(file)
    : tarMembers(file, /\.(gz|tgz)$/iu.test(asset.filename), signal);
  const declared = new Set<string>();
  const files = new Map<string, ArchiveMemberFingerprint>();
  let count = 0;
  let total = 0;
  for await (const member of members) {
    signal.throwIfAborted();
    const path = member.directory ? member.path.replace(/\/$/u, "") : member.path;
    if (!safeRegistryPath(path) || declared.has(path)) throw new Error("archive_unsafe_or_duplicate_path");
    declared.add(path);
    if (++count > max_entries || !Number.isSafeInteger(member.size) || member.size < 0 ||
        (total += member.size) > max_total_bytes || member.size > max_file_bytes || (member.directory && member.size !== 0)) {
      throw new Error("archive_budget_exceeded");
    }
    // Implicit parent directories are created for regular files. No empty directories are needed at runtime.
    if (!member.directory) {
      const stream = await member.read();
      if (stage) {
        const sha256 = await writeCheckedFile(join(stage, path), stream, member.size, signal);
        files.set(path, { size: member.size, sha256 });
      } else {
        const digest = createHash("sha256");
        let length = 0;
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          signal.throwIfAborted();
          length += chunk.length;
          if (length > member.size) throw new Error("archive_member_size_mismatch");
          digest.update(chunk);
        }
        if (length !== member.size) throw new Error("archive_member_size_mismatch");
        files.set(path, { size: member.size, sha256: digest.digest("hex") });
      }
    }
  }
  for (const path of declared) {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) if (files.has(parts.slice(0, i).join("/"))) {
      throw new Error("archive_unsafe_or_duplicate_path");
    }
  }
  if (!files.has(asset.entry_relpath)) throw new Error("archive_entry_missing");
  if (stage) await makeDirectory(stage);
  return files;
}
