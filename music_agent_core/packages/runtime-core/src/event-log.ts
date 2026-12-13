import { mkdir, open, readFile, rename, readdir } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { dirname, join } from "node:path";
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
  private lockHandle?: Awaited<ReturnType<typeof open>>;
  private lockProcess?: ChildProcess;
  private readonly options: EventLogOptions;
  private constructor(options: EventLogOptions) {
    this.options = options;
    this.path = join(options.directory, `${options.taskId}.events.json`);
    this.lockPath = `${this.path}.lock`;
  }
  static async open(options: EventLogOptions): Promise<TaskEventLog> {
    await mkdir(options.directory, { recursive: true });
    const log = new TaskEventLog(options);
    await log.acquire();
    try { await log.load(); } catch (error) { await log.close(); throw error; }
    return log;
  }
  private async acquire(): Promise<void> {
    // Linux flock(2) owner lease: the kernel releases it on SIGKILL. The lock
    // metadata is diagnostic only and never used for stale-PID takeover.
    // Keep the inode for the lifetime of the lease.  The child owns the
    // kernel flock; the parent only keeps a diagnostic handle on the same
    // inode.  A released .lock file is therefore expected and safe to reuse.
    this.lockHandle = await open(this.lockPath, "a+", 0o600);
    const helper=this.options.leaseBinary??(process.platform!=="linux"?process.env.HME_BINARY:undefined);
    if(process.platform!=="linux"&&!helper){await this.lockHandle.close();this.lockHandle=undefined;throw new Error("Lite lease helper missing");}
    // Replace flock with the reader. Otherwise the reader inherits the lease
    // and may still hold it after close() observes the wrapper exit.
    const child = spawn(helper??"flock",helper?["task-lease",this.lockPath]: ["-n", "-F", this.lockPath, "-c", "printf 'READY\\n'; exec cat >/dev/null"], { stdio: ["pipe", "pipe", "pipe"] });
    this.lockProcess = child;
    await new Promise<void>((resolveReady, reject) => {
      let stdout = "";
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        stdout += chunk;
        if (stdout.includes("READY\n")) resolveReady();
      });
      child.once("error", reject);
      child.once("exit", (code) => {
        if (!stdout.includes("READY\n")) reject(new Error(code === 0 ? "task owner lease unavailable" : "task owner lease unavailable"));
      });
    }).catch(async (error) => { try { await this.lockHandle?.close(); } catch {} this.lockHandle = undefined; this.lockProcess = undefined; throw new Error(`task owner lease unavailable: ${this.options.taskId}`, { cause: error }); });
    if(process.platform==="win32")return; // Windows byte-range locks also exclude diagnostic writes.
    await this.lockHandle.truncate(0);
    await this.lockHandle.writeFile(JSON.stringify({ pid: process.pid, started_at: new Date().toISOString(), task_id: this.options.taskId }));
    await this.lockHandle.sync();
  }
  private async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, "utf8")) as { schema_version: number; events: TaskEventEnvelope[]; checksum: string };
      if (raw.schema_version !== 1 || !Array.isArray(raw.events) || raw.checksum !== checksum(raw.events)) throw new Error("checksum mismatch");
      raw.events.forEach(assertValidTaskEventEnvelope);
      for (let i = 0; i < raw.events.length; i++) if (raw.events[i]!.sequence !== i + 1) throw new Error("sequence gap");
      this.events = raw.events.map((event) => Object.freeze(event));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw new Error(`corrupt TaskEventLog: ${this.path}`, { cause: error });
    }
  }
  get entries(): readonly TaskEventEnvelope[] { return Object.freeze([...this.events]); }
  async append(event: TaskEventEnvelope): Promise<TaskEventEnvelope> {
    if (!this.lockHandle) throw new Error("TaskEventLog is closed");
    assertValidTaskEventEnvelope(event);
    const expected = this.events.length + 1;
    if (event.sequence !== expected) throw new Error(`sequence must be ${expected}`);
    if (this.options.sessionId && event.session_id !== this.options.sessionId) throw new Error("session_id mismatch");
    if (this.options.branchId && event.branch_id !== this.options.branchId) throw new Error("branch_id mismatch");
    this.events.push(Object.freeze(event));
    await this.flush();
    return event;
  }
  private async flush(): Promise<void> {
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`;
    const body = JSON.stringify({ schema_version: 1, events: this.events, checksum: checksum(this.events) });
    const handle = await open(tmp, "w", 0o600);
    await handle.writeFile(body);
    await handle.sync();
    await handle.close();
    await rename(tmp, this.path);
    if(process.platform==="win32")return; // The data was flushed before replacement.
    const dir = await open(dirname(this.path), "r");
    await dir.sync();
    await dir.close();
  }
  async close(): Promise<void> {
    if (!this.lockHandle) return;
    const processToClose = this.lockProcess;
    try { processToClose?.stdin?.end(); processToClose?.kill("SIGTERM"); } catch {}
    if (processToClose && processToClose.exitCode === null) await new Promise<void>((resolve) => processToClose.once("exit", () => resolve()));
    await this.lockHandle.close(); this.lockHandle = undefined; this.lockProcess = undefined;
  }
  async [Symbol.asyncDispose](): Promise<void> { await this.close(); }
  static async scan(directory: string): Promise<{ taskId: string; status: "ok" | "locked" | "needs_recovery" | "corrupt" | "missing"; reason?: string }[]> {
    const result: { taskId: string; status: "ok" | "locked" | "needs_recovery" | "corrupt" | "missing"; reason?: string }[] = [];
    const names = await readdir(directory).catch(() => [] as string[]);
    const tasks = new Set<string>();
    for (const name of names) {
      const match = /^(.*)\.events\.json(?:\.tmp-[^/]*)?$/u.exec(name);
      if (match) tasks.add(match[1]!);
    }
    for (const taskId of tasks) {
      const orphan = names.some((name) => name.startsWith(`${taskId}.events.json.tmp-`));
      if (orphan) result.push({ taskId, status: "needs_recovery", reason: "orphan event-log temporary file" });
      if (!names.includes(`${taskId}.events.json`)) { if (!orphan) result.push({ taskId, status: "missing" }); continue; }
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
