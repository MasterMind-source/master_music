import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename, stat, truncate } from "node:fs/promises";

export const LINE_LIMIT = 16 * 1024;
export const SEGMENT_LIMIT = 2 * 1024 * 1024;
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function encodeRecord(record: unknown) {
  const line = JSON.stringify({ record, checksum: digest(JSON.stringify(record)) }) + "\n";
  if (Buffer.byteLength(line) > LINE_LIMIT) throw Error("record_too_large");
  return line;
}

export async function appendRecord(path: string, line: string) {
  const handle = await open(path, "a", 0o600);
  try {
    await handle.writeFile(line);
    await handle.sync();
  } finally { await handle.close(); }
}

export class CorruptSegment extends Error {
  readonly quarantine: string;
  constructor(quarantine: string, cause: unknown) {
    super("corrupt_segment", { cause });
    this.quarantine = quarantine;
  }
}

// A missing terminator is repairable only when the final JSON record itself
// is incomplete. A parseable bad checksum is corruption even at EOF.
export async function readSegment<T>(path: string, last: boolean, validate: (record: any) => T) {
  const size = (await stat(path)).size;
  const data = size <= SEGMENT_LIMIT ? await readFile(path) : Buffer.alloc(0);
  const records: T[] = [];
  let start = 0;
  try {
    if (size > SEGMENT_LIMIT || (!last && !size)) throw Error("segment_size");
    while (start < data.length) {
      const end = data.indexOf(10, start);
      const raw = data.subarray(start, end < 0 ? data.length : end);
      if (raw.length >= LINE_LIMIT) throw Error("line_size");
      let value;
      try { value = JSON.parse(raw.toString("utf8")); }
      catch (error) {
        const prefix = raw.toString("utf8");
        const incomplete = /unexpected end|unterminated|end of JSON|at position \d+/i.test(String(error)) &&
          (!/at position (\d+)/.test(String(error)) || Number(/at position (\d+)/.exec(String(error))?.[1]) === prefix.length);
        if (last && end < 0 && incomplete && ('{"record":'.startsWith(prefix) || prefix.startsWith('{"record":'))) {
          await truncate(path, start);
          return { records, size: start, repaired: true };
        }
        throw error;
      }
      if (!raw.equals(Buffer.from(encodeRecord(value.record).slice(0, -1)))) throw Error("checksum");
      records.push(validate(value.record));
      if (end < 0) {
        if (!last || size === SEGMENT_LIMIT) throw Error("missing_separator");
        await appendRecord(path, "\n");
        return { records, size: size + 1, repaired: false };
      }
      start = end + 1;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code) throw error;
    const quarantine = path + ".quarantine-" + randomUUID();
    await rename(path, quarantine);
    throw new CorruptSegment(quarantine, error);
  }
  return { records, size, repaired: false };
}

// Never unlink the lock inode. EOF or process exit releases the kernel lease.
export async function writerLease(path: string, binary?: string) {
  const helper = binary ?? (process.platform === "linux" ? undefined : process.env.HME_BINARY);
  if (!helper && process.platform !== "linux") throw Error("Lite lease helper missing");
  const handle = await open(path, "a+", 0o600);
  await handle.close();
  const child = spawn(helper ?? "flock", helper ? ["task-lease", path] :
    ["-n", "-F", path, "-c", "printf 'READY\\n'; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "ignore"] });
  child.stdin.on("error", () => {});
  let released = false;
  const exited = new Promise<void>(resolve => child.once("close", () => { released = true; resolve(); }));
  const active = () => !released && child.exitCode === null && child.signalCode === null;
  async function close() {
    if (!active()) return;
    child.stdin.end();
    const kill = setTimeout(() => child.kill("SIGKILL"), 500);
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([exited, new Promise<void>(resolve => { timeout = setTimeout(resolve, 1200); })]);
    clearTimeout(kill);
    clearTimeout(timeout);
  }
  let timeout: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(reject, 3000);
      let line = "";
      child.stdout.on("data", chunk => { line += chunk; if (line.startsWith("READY\n")) resolve(); });
      child.once("error", reject);
      child.once("close", reject);
    });
  } catch (error) {
    await close();
    throw Error("task owner lease unavailable", { cause: error });
  } finally { clearTimeout(timeout); }
  return { active, close };
}
