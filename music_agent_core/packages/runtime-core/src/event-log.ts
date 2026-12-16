import { mkdir, readFile, readdir } from "node:fs/promises";
import { writerLease, appendRecord, encodeRecord, readSegment, SEGMENT_LIMIT } from "./segments.ts";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { assertValidTaskEventEnvelope, type TaskEventEnvelope } from "./envelope.ts";
import { redactSecretsAndHostPaths } from "./security.ts";

export interface EventLogOptions { readonly leaseBinary?:string; readonly directory: string; readonly taskId: string; readonly sessionId?: string; readonly branchId?: string; }
export interface WorkingMemory {
  readonly schema_version: 1;
  readonly task_id: string;
  readonly session_id: string;
  readonly branch_id: string;
  readonly sequence: number;
  readonly plan_version: number;
  readonly expected_revision: number;
  readonly status: TaskEventEnvelope["task_status"];
  readonly facts: readonly string[];
  readonly pending_approval_id?: string;
  readonly recovery?: "RECOVERY_REQUIRED";
  readonly hash: string;
}
export interface ConsistencyReport { readonly consistent: boolean; readonly reasons: readonly string[]; }

function checksum(events: readonly TaskEventEnvelope[]): string { return createHash("sha256").update(JSON.stringify(events)).digest("hex"); }

/** Durable, append-only task facts. A lock file is an OS-visible owner lease. */
export class TaskEventLog {
  readonly path: string;
  readonly lockPath: string;
  private events: TaskEventEnvelope[] = [];
  private lease?: Awaited<ReturnType<typeof writerLease>>;
  private part = 1;
  private size = 0;
  private rescan = false;
  private tail = Promise.resolve();
  private readonly options: EventLogOptions;
  private constructor(options: EventLogOptions) {
    this.options = options;
    this.path = join(options.directory, `${options.taskId}.events.json`);
    this.lockPath = `${this.path}.lock`;
  }
  static async open(options: EventLogOptions): Promise<TaskEventLog> {
    await mkdir(options.directory, { recursive: true });
    const log = new TaskEventLog(options);
    log.lease = await writerLease(log.lockPath, options.leaseBinary);
    try { await log.load(); } catch (error) { await log.close(); throw error; }
    return log;
  }
  private segment() { return this.path + "." + String(this.part).padStart(8, "0") + ".ndjson"; }
  private async load(): Promise<void> {
    // Preserve the legacy V1 file as an immutable prefix.
    const names = (await readdir(this.options.directory)).filter(name =>
      name.startsWith(this.options.taskId + ".events.json.")).sort();
    if (names.some(name => name.includes(".quarantine-"))) throw Error("corrupt TaskEventLog");
    const legacy = await readFile(this.path, "utf8").catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    try {
      if (legacy !== undefined) {
        const raw = JSON.parse(legacy);
        if (raw.schema_version !== 1 || !Array.isArray(raw.events) || raw.checksum !== checksum(raw.events)) throw Error("checksum mismatch");
        for (const event of raw.events) {
          assertValidTaskEventEnvelope(event);
          if (event.sequence !== this.events.length + 1 || event.task_id !== this.options.taskId) throw Error("sequence gap");
          this.events.push(Object.freeze(event));
        }
      }
      const files = names.filter(name => name.endsWith(".ndjson"));
      for (const [i, name] of files.entries()) {
        this.part = i + 1;
        if (join(this.options.directory, name) !== this.segment()) throw Error("missing segment");
        let sequence = this.events.length;
        const segment = await readSegment(this.segment(), i === files.length - 1, event => {
          assertValidTaskEventEnvelope(event);
          if (event.sequence !== ++sequence || event.task_id !== this.options.taskId) throw Error("sequence gap");
          return Object.freeze(event);
        });
        this.events.push(...segment.records);
        this.size = segment.size;
      }
    } catch (error) { throw new Error("corrupt TaskEventLog", { cause: error }); }
  }
  get entries(): readonly TaskEventEnvelope[] { return Object.freeze([...this.events]); }
  async append(event: TaskEventEnvelope): Promise<TaskEventEnvelope> {
    const write = this.tail.then(() => this.write(event));
    this.tail = write.then(() => {}, () => {});
    return write;
  }
  private async write(event: TaskEventEnvelope) {
    if (!this.lease?.active()) throw Error("TaskEventLog is closed");
    if (event.task_id !== this.options.taskId) throw Error("task_id mismatch");
    assertValidTaskEventEnvelope(event);
    if (this.rescan) {
      this.part = 1;
      this.size = 0;
      this.events = [];
      await this.load();
      this.rescan = false;
      // A sync error may have followed a complete append.
      if (event.sequence === this.events.length && JSON.stringify(event) === JSON.stringify(this.events.at(-1))) return event;
    }
    const expected = this.events.length + 1;
    if (event.sequence !== expected) throw new Error(`sequence must be ${expected}`);
    if (this.options.sessionId && event.session_id !== this.options.sessionId) throw new Error("session_id mismatch");
    if (this.options.branchId && event.branch_id !== this.options.branchId) throw new Error("branch_id mismatch");
    const line = encodeRecord(event);
    if (this.size + Buffer.byteLength(line) > SEGMENT_LIMIT) { this.part++; this.size = 0; }
    try { await appendRecord(this.segment(), line); }
    catch (error) { this.rescan = true; throw error; }
    this.size += Buffer.byteLength(line);
    this.events.push(Object.freeze(event));
    return event;
  }
  async close(): Promise<void> {
    await this.tail;
    await this.lease?.close();
    this.lease = undefined;
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }
  static async scan(directory: string): Promise<{ taskId: string; status: "ok" | "locked" | "needs_recovery" | "corrupt" | "missing"; reason?: string }[]> {
    const result: { taskId: string; status: "ok" | "locked" | "needs_recovery" | "corrupt" | "missing"; reason?: string }[] = [];
    const names = await readdir(directory).catch(() => [] as string[]);
    const tasks = new Set<string>();
    for (const name of names) {
      const match = /^(.*)\.events\.json(?:\.tmp-[^/]*|\.\d+\.ndjson(?:\.quarantine-.*)?)?$/u.exec(name);
      if (match) tasks.add(match[1]!);
    }
    for (const taskId of tasks) {
      const orphan = names.some((name) => name.startsWith(`${taskId}.events.json.tmp-`));
      if (orphan) result.push({ taskId, status: "needs_recovery", reason: "orphan event-log temporary file" });
      if (!names.some(name => name.startsWith(taskId + ".events.json") && (name.endsWith(".json") || name.includes(".ndjson")))) { if (!orphan) result.push({ taskId, status: "missing" }); continue; }
      try { const log = await TaskEventLog.open({ directory, taskId }); await log.close(); if (!orphan) result.push({ taskId, status: "ok" }); }
      catch (error) { const message = String(error); result.push({ taskId, status: /owner lease unavailable/u.test(message) ? "locked" : "corrupt", reason: message }); }
    }
    return result;
  }
}

export function deriveWorkingMemory(events: readonly TaskEventEnvelope[], piBranchId?: string): WorkingMemory {
  if (events.length === 0) throw new Error("cannot derive WorkingMemory from empty log");
  const last = events.at(-1)!;
  const branch = piBranchId ?? last.branch_id;
  if (branch !== last.branch_id) throw new Error("branch split brain: Pi branch differs from TaskEventLog");
  const facts = new Set<string>();
  for (let index = events.length - 1; index >= 0 && facts.size < 16; index--) {
    const event = events[index]!;
    const fact = event.event_type === "task_progress" ? event.payload.message :
      event.event_type === "artifact_ready" ? `artifact:${String(event.payload.artifact_id ?? "")}` :
      event.event_type === "task_blocked" ? `blocked:${String(event.payload.reason ?? "")}` : undefined;
    if (fact) facts.add(String(redactSecretsAndHostPaths(String(fact))).slice(0, 160));
  }
  let approval: { approval_id?: string } | undefined;
  for (let index = events.length - 1; index >= 0; index--) { const event = events[index]!; if (event.event_type === "task_waiting_user") { approval = event.payload.approval_request as { approval_id?: string }; break; } }
  let recovery: "RECOVERY_REQUIRED" | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const condition = events[index]!.payload.recovery_condition;
    if (condition === "RECOVERY_REQUIRED") { recovery = condition; break; }
    if (condition === "RECOVERY_CLEARED") break;
  }
  const base = { schema_version: 1 as const, task_id: last.task_id, session_id: last.session_id, branch_id: branch, sequence: last.sequence, plan_version: last.plan_version, expected_revision: last.expected_revision, status: last.task_status, facts: Object.freeze([...facts].reverse()), ...(approval?.approval_id ? { pending_approval_id: approval.approval_id } : {}), ...(recovery ? { recovery: "RECOVERY_REQUIRED" as const } : {}) };
  return Object.freeze({ ...base, hash: createHash("sha256").update(JSON.stringify(base)).digest("hex") });
}

export function checkConsistency(events: readonly TaskEventEnvelope[], pi: { sessionId: string; branchId: string; leafSequence: number }, engine: { revision: number }): ConsistencyReport {
  const reasons: string[] = [];
  const last = events.at(-1);
  if (!last) reasons.push("empty_task_event_log");
  else {
    if (last.session_id !== pi.sessionId) reasons.push("session_id_mismatch");
    if (last.branch_id !== pi.branchId) reasons.push("branch_id_mismatch");
    if (last.sequence !== pi.leafSequence) reasons.push("pi_leaf_sequence_mismatch");
    if (last.expected_revision > engine.revision) reasons.push("engine_revision_behind");
  }
  return Object.freeze({ consistent: reasons.length === 0, reasons: Object.freeze(reasons) });
}
