import { mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { METERING_STATES, type MeteringState } from "./budget.ts";
import { appendRecord, CorruptSegment, digest, encodeRecord, readSegment, SEGMENT_LIMIT, writerLease } from "./segments.ts";

const fields = ["task_id", "run_id", "turn_id", "step_id", "call_id", "operation_id"] as const;
const counts = ["duration_ms", "input_tokens", "output_tokens", "tool_calls", "cache_hits", "elapsed_ms",
  "uncached_input_tokens", "cache_read_tokens", "cache_write_tokens", "reasoning_tokens",
  "project_revision_before", "project_revision_after", "engine_revision_before", "engine_revision_after",
  "request_seq", "attempt", "text_bytes", "tool_argument_bytes", "ptc_source_bytes", "output_bytes", "effectiveMaxTokens",
  "raw_input_tokens", "miss_input_tokens", "settled_miss_input_tokens", "predicted_raw_input_tokens", "predicted_miss_input_tokens"] as const;
const hashes = ["artifact_sha256", "checkpoint_ref", "diagnostic_id"] as const;
const caps = ["raw_cap", "miss_cap"] as const;
const flags = ["estimated", "cache_breakdown_reliable", "usage_terminal", "wrap_up"] as const;
const stages = ["turn", "request_sent", "headers", "first_event", "streaming", "settled", "usage", "request_output", "tool", "integration", "reopen",
  "render", "audit", "sample", "listen", "diagnose", "refine", "commit", "abort", "cancel"];
const statuses = ["started", "succeeded", "failed", "rejected", "partial_failure", "uncertain", "aborted", "completed", "cached"];
const stopReasons = ["stop", "length", "toolUse", "error", "aborted", "deferred"] as const;
const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const integer = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
export type Correlation = Record<typeof fields[number], string>;
export type LedgerEvent = Correlation & { stage: string; status: string }
  & Partial<Record<typeof counts[number], number> & Record<typeof hashes[number], string> &
    Record<typeof caps[number], number | "unlimited"> & Record<typeof flags[number], boolean> &
    { stopReason: typeof stopReasons[number]; metering_state: MeteringState }>;
type RecordLine = LedgerEvent & { sequence: number; timestamp: number };
type Gap = "ENOSPC" | "io_failure" | "queue_full" | "corrupt_segment" | "partial_tail" | "invalid_event" | "lease_unavailable";
export type LedgerState = { dropped: number; gap?: Gap; degraded: boolean; summaryId?: string };
const taskLimit = 16 * 1024 * 1024, globalLimit = 128 * 1024 * 1024;
const retention = 30 * 86400000;
type Options = {
  binary?: string; onGap?: () => void; append?: typeof appendRecord; now?: () => number;
  segmentBytes?: number; taskBytes?: number; globalBytes?: number; queueSize?: number;
};
type Part = { path: string; task: string; part: number; size: number; modified: number; quarantined: boolean };

export function safeEvent(raw: LedgerEvent, stored = false): LedgerEvent {
  if (!stages.includes(raw.stage) || !statuses.includes(raw.status)) throw Error("invalid_event");
  const ids = {} as Correlation;
  for (const key of fields) {
    const value = raw[key];
    if (typeof value !== "string" || !value.trim() || value.length > 512 || (stored && !hex(value))) throw Error("invalid_id");
    ids[key] = stored ? value : digest(value);
  }
  const event: LedgerEvent = { ...ids, stage: raw.stage, status: raw.status };
  for (const key of counts) if (integer(raw[key])) event[key] = raw[key];
  for (const key of hashes) if (hex(raw[key])) event[key] = raw[key];
  if (raw.stopReason !== undefined && stopReasons.includes(raw.stopReason)) event.stopReason = raw.stopReason;
  for (const key of caps) if (integer(raw[key]) || raw[key] === "unlimited") event[key] = raw[key];
  for (const key of flags) if (typeof raw[key] === "boolean") event[key] = raw[key];
  if (raw.metering_state !== undefined && METERING_STATES.includes(raw.metering_state)) event.metering_state = raw.metering_state;
  return event;
}

function identity(event: LedgerEvent) {
  return digest(JSON.stringify([...fields.map(key => event[key]), event.stage, event.status]));
}

// One instance per Desktop data directory. No business-state reader consumes this stream.
export class RunLedger {
  readonly directory: string;
  private readonly options: Options;
  private lease?: Awaited<ReturnType<typeof writerLease>>;
  private parts: Part[] = [];
  private sequence = 0;
  private seen = new Set<string>();
  private summaries = new Map<string, string>();
  private alarms = new Set<string>();
  private tail = Promise.resolve();
  private pending = 0;
  private dirty = true;
  private closed = false;
  private state: LedgerState = { dropped: 0, degraded: false };

  constructor(directory: string, options: Options = {}) {
    this.directory = directory;
    this.options = options;
    this.enqueue(() => this.ensureOpen());
  }
  snapshot(taskId?: string) {
    if (!taskId) return { ...this.state };
    return { ...this.state, summaryId: this.summaries.get(digest(taskId)) };
  }
  private now() { return this.options.now?.() ?? Date.now(); }
  private gap(gap: Gap) {
    this.state = { ...this.state, dropped: this.state.dropped + 1, degraded: true, gap };
    try { this.options.onGap?.(); } catch { /* UI is optional */ }
  }
  private enqueue(job: () => Promise<void>) {
    if (this.closed || this.pending >= Math.min(this.options.queueSize ?? 256, 256)) {
      this.gap("queue_full");
      return;
    }
    this.pending++;
    this.tail = this.tail.then(job).catch(error => {
      this.dirty = true;
      this.gap(error?.code === "ENOSPC" ? "ENOSPC" : /lease unavailable/.test(error?.message) ? "lease_unavailable" : "io_failure");
    }).finally(() => { this.pending--; });
  }
  record(raw: LedgerEvent) {
    try {
      const event = safeEvent(raw);
      this.enqueue(() => this.write(event));
    } catch { this.gap("invalid_event"); }
  }
  async flush() { await this.tail; }
  async close() {
    this.closed = true;
    await this.flush();
    await this.lease?.close();
  }
  private async ensureOpen() {
    if (!this.lease?.active()) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      this.lease = await writerLease(join(this.directory, "writer.events.json.lock"), this.options.binary);
      this.dirty = true;
    }
    if (this.dirty) await this.scan();
  }
  // Explicit reads revalidate the files, including changes since startup.
  async read(taskId: string) {
    let rows: RecordLine[] = [];
    this.enqueue(async () => {
      await this.ensureOpen();
      rows = await this.scan(digest(taskId));
    });
    await this.flush();
    return rows;
  }
  private async scan(select?: string): Promise<RecordLine[]> {
    this.parts = [];
    this.seen.clear();
    this.summaries.clear();
    for (const name of await readdir(this.directory)) {
      const match = /^([a-f0-9]{64})\.(\d+)\.ndjson(\.quarantine-[\da-f-]+)?$/.exec(name);
      if (!match) continue;
      const path = join(this.directory, name);
      const { size, mtimeMs } = await stat(path);
      this.parts.push({ task: match[1]!, part: Number(match[2]), path, size, modified: mtimeMs, quarantined: !!match[3] });
    }
    const selected = new Map<Part, RecordLine[]>();
    const sequences = new Set<number>();
    const last = new Map<string, number>();
    const previous = new Map<string, number>();
    this.parts.sort((a, b) => a.part - b.part);
    for (const p of this.parts) last.set(p.task, p.part);
    for (const p of this.parts) {
      if (p.quarantined) {
        if (!this.alarms.has(p.path)) {
          this.alarms.add(p.path);
          this.gap("corrupt_segment");
        }
        continue;
      }
      let seq = previous.get(p.task) ?? 0;
      try {
        const part = await readSegment(p.path, p.part === last.get(p.task), raw => {
          const row = { ...safeEvent(raw, true), sequence: raw.sequence, timestamp: raw.timestamp };
          if (row.task_id !== p.task || !integer(row.timestamp) || !integer(row.sequence) ||
              row.sequence <= seq || sequences.has(row.sequence) || JSON.stringify(raw) !== JSON.stringify(row)) throw Error("invalid_record");
          seq = row.sequence;
          return row as RecordLine;
        });
        p.size = part.size;
        if (part.repaired) this.gap("partial_tail");
        this.sequence = Math.max(this.sequence, seq);
        previous.set(p.task, seq);
        // Roll out an entire segment when its oldest event expires, even
        // when repair or a later append has changed the filesystem mtime.
        if (part.records.length) {
          p.modified = Math.min(p.modified, part.records[0]!.timestamp);
          if (this.now() - p.modified >= retention) continue;
          for (const row of part.records) {
            this.seen.add(identity(row));
            sequences.add(row.sequence);
          }
          this.summaries.set(p.task, identity(part.records.at(-1)!));
          if (p.task === select) selected.set(p, part.records);
        }
      } catch (error) {
        if (!(error instanceof CorruptSegment)) throw error;
        p.path = error.quarantine;
        p.quarantined = true;
        this.alarms.add(p.path);
        this.gap("corrupt_segment");
      }
    }
    await this.prune();
    this.dirty = false;
    const retained = new Set(this.parts);
    return [...selected].flatMap(([part, records]) => retained.has(part) ? records : []);
  }
  private async prune(task?: string, incoming = 0) {
    const now = this.now();
    const taskMax = Math.min(taskLimit, this.options.taskBytes ?? taskLimit);
    const totalMax = Math.min(globalLimit, this.options.globalBytes ?? globalLimit);
    const totals = new Map<string, number>();
    if (task) totals.set(task, incoming);
    let total = incoming;
    for (const p of this.parts) {
      total += p.size;
      totals.set(p.task, (totals.get(p.task) ?? 0) + p.size);
    }
    // Sealed segments are the rolling archive. Evict whole oldest segments only.
    this.parts.sort((a,b) => a.modified - b.modified || a.part - b.part);
    for (const p of [...this.parts]) {
      if (now - p.modified < retention && totals.get(p.task)! <= taskMax && total <= totalMax) continue;
      await unlink(p.path);
      this.alarms.delete(p.path);
      totals.set(p.task, totals.get(p.task)! - p.size);
      total -= p.size;
      this.parts.splice(this.parts.indexOf(p), 1);
    }
  }
  private async write(event: LedgerEvent) {
    await this.ensureOpen();
    const id = identity(event);
    if (this.seen.has(id)) return;
    const timestamp = this.now();
    const line = encodeRecord({ ...event, sequence: this.sequence + 1, timestamp });
    const size = Buffer.byteLength(line);
    const max = Math.min(SEGMENT_LIMIT, this.options.segmentBytes ?? SEGMENT_LIMIT,
      this.options.taskBytes ?? taskLimit, this.options.globalBytes ?? globalLimit);
    if (size > max) { this.gap("invalid_event"); return; }
    const task = event.task_id;
    await this.prune(task, size);
    let current = this.parts.filter(p => p.task === task).sort((a,b) => b.part - a.part)[0];
    if (!current || current.quarantined || current.size + size > max ||
        Math.floor(timestamp / 86400000) !== Math.floor(current.modified / 86400000)) {
      const part = Math.max(this.sequence + 1, (current?.part ?? 0) + 1);
      current = { task, part, modified: timestamp, size: 0, quarantined: false, path: join(this.directory, task + "." + part + ".ndjson") };
      this.parts.push(current);
    }
    if (!this.lease?.active()) throw Error("lease unavailable");
    await (this.options.append ?? appendRecord)(current.path, line);
    current.size += size;
    this.summaries.set(task, id);
    this.sequence++;
    this.seen.add(id);
    if (this.seen.size > 250_000) this.seen.delete(this.seen.values().next().value!);
    const recovered = this.state.degraded;
    this.state = { ...this.state, degraded: false, summaryId: id };
    if (recovered) {
      try { this.options.onGap?.(); } catch { /* UI is optional */ }
    }
  }
}
