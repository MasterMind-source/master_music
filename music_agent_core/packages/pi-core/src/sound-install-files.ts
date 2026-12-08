import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";

export async function checkedDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o022) || await realpath(path) !== path) {
    throw new Error("unsafe_pack_directory");
  }
  return stat;
}

export async function makeDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  return checkedDirectory(path);
}

export async function checkedFile(path: string, create = false) {
  const file = await open(path, constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (create ? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL : constants.O_RDONLY), 0o600);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() ||
        (stat.mode & 0o022) || await realpath("/proc/self/fd/" + file.fd) !== path) {
      throw new Error("unsafe_pack_file");
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
}

export async function writeCheckedFile(path: string, source: Readable, size: number, signal: AbortSignal) {
  const hash = createHash("sha256");
  let written = 0;
  try {
    await makeDirectory(dirname(path));
    const file = await checkedFile(path, true);
    try {
      const abort = () => source.destroy(new Error("install_cancelled"));
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        for await (const chunk of source as AsyncIterable<Buffer>) {
          signal.throwIfAborted();
          written += chunk.length;
          if (written > size) throw new Error("asset_size_mismatch");
          hash.update(chunk);
          for (let offset = 0; offset < chunk.length;) {
            const { bytesWritten } = await file.write(chunk, offset, chunk.length - offset);
            if (!bytesWritten) throw new Error("pack_file_write_failed");
            offset += bytesWritten;
          }
        }
        if (written !== size) throw new Error("asset_size_mismatch");
        await file.sync();
        return hash.digest("hex");
      } finally { signal.removeEventListener("abort", abort); }
    } finally { await file.close(); }
  } finally { source.destroy(); }
}

export function writeCheckedBytes(path: string, bytes: Buffer, signal: AbortSignal) {
  return writeCheckedFile(path, Readable.from([bytes]), bytes.length, signal);
}

export async function fingerprint(file: Awaited<ReturnType<typeof checkedFile>>, signal: AbortSignal, expectedSize?: number) {
  const initial = await file.stat();
  if (expectedSize !== undefined && initial.size !== expectedSize) throw new Error("asset_size_mismatch");
  const hash = createHash("sha256");
  let length = 0;
  const stream = initial.size ? createReadStream("/proc/self/fd/" + file.fd, { start: 0, end: initial.size - 1, signal }) : Readable.from([]);
  for await (const bytes of stream as AsyncIterable<Buffer>) {
    signal.throwIfAborted();
    length += bytes.length;
    hash.update(bytes);
  }
  const final = await file.stat();
  if (length !== initial.size || final.size !== length || final.nlink !== 1 || final.ctimeMs !== initial.ctimeMs ||
      final.mtimeMs !== initial.mtimeMs) throw new Error("pack_file_changed");
  return hash.digest("hex");
}

export async function publishDirectory(source: string, destination: string): Promise<void> {
  await checkedDirectory(dirname(destination));
  // Each published directory is nonempty. POSIX rename never overwrites such a directory.
  try { await lstat(destination); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    try { await rename(source, destination); }
    catch (renameError) {
      if (!["EEXIST", "ENOTEMPTY"].includes((renameError as NodeJS.ErrnoException).code ?? "")) throw renameError;
    }
  }
  await checkedDirectory(destination);
}

export interface ArchiveMemberFingerprint {
  size: number;
  sha256: string;
}

export async function checkExtractedTree(root: string, expected: ReadonlyMap<string, ArchiveMemberFingerprint>, signal: AbortSignal) {
  const seen = new Set<string>();
  const directories = new Set<string>();
  for (const path of expected.keys()) for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) directories.add(dir);
  const walk = async (relative = "") => {
    const directory = relative ? root + "/" + relative : root;
    await checkedDirectory(directory);
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal.throwIfAborted();
      const path = relative ? relative + "/" + entry.name : entry.name;
      if (entry.isDirectory() && directories.has(path)) await walk(path);
      else {
        const member = expected.get(path);
        if (!member) throw new Error("archive_cache_mismatch");
        const file = await checkedFile(root + "/" + path);
        try {
          if (await fingerprint(file, signal, member.size) !== member.sha256) throw new Error("archive_cache_mismatch");
        } finally { await file.close(); }
        seen.add(path);
      }
    }
  };
  await walk();
  if (seen.size !== expected.size) throw new Error("archive_cache_mismatch");
}
