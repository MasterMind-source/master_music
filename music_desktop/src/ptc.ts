import { Worker } from "node:worker_threads";
import { createHash } from "node:crypto";
import path from "node:path";

export const PROGRAM = "music_program";
export function programSourceBytes(name: string, args?: Record<string, unknown>) {
  const code = name === PROGRAM ? args?.code : undefined;
  return typeof code === "string" ? Buffer.byteLength(code) : 0;
}

export const programTool = {
  name: PROGRAM,
  description:
    "Run synchronous JavaScript in isolation. Use call(name, args) and rely on its actual JSON receipt. No await, files, network or nested music_batch. Return a small JSON summary. Writes take effect immediately. On partial failure inspect receipts and resume only unfinished work. Max 64 calls.\n" +
    'Example: const summary = call("music_inspect", { view: "summary" }); return summary.revision;',
  parameters: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description: "JavaScript function body using call and return.",
      },
    },
    required: ["code"],
    additionalProperties: false,
  },
};

export async function runProgram(
  resources: string,
  code: string,
  signal: AbortSignal,
  invoke: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>,
) {
  if (
    typeof code !== "string" ||
    !code.trim() ||
    Buffer.byteLength(code) > 32768
  )
    throw Error("ptc_invalid_source");
  signal.throwIfAborted();
  const worker = new Worker(path.join(resources, "ptc-worker.mjs"), {
    workerData: { code },
    env: {},
    execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 64 },
  });
  let pending: Promise<void> | undefined;
  let closed = false,
    steps = 0;
  let stop!: (error: Error) => void;
  const abort = () => stop(Error("ptc_cancelled"));
  const timeout = setTimeout(() => stop(Error("ptc_deadline")), 120000);
  try {
    return await new Promise<unknown>((resolve, reject) => {
      stop = (e) => {
        closed = true;
        reject(e);
      };
      signal.addEventListener("abort", abort, { once: true });
      worker.on("error", stop);
      worker.once("exit", () => stop(Error("ptc_worker_exited")));
      worker.on("message", (m) => {
        if (closed) return;
        if (m.type === "done" && !pending) {
          closed = true;
          if (typeof m.error === "string")
            reject(Error(m.error || "ptc_program_failed"));
          else resolve(m.value);
          return;
        }
        if (m.type !== "call" || pending || ++steps > 64) {
          stop(Error("ptc_call_limit"));
          return;
        }
        pending = (async () => {
          const args = JSON.parse(m.json);
          if (!args || typeof args !== "object" || Array.isArray(args))
            throw Error("ptc_invalid_arguments");
          const result = await invoke(m.tool, args);
          const json = JSON.stringify(result);
          if (Buffer.byteLength(json) > 1024 * 1024)
            throw Error("ptc_result_too_large: narrow the query");
          if (!closed) worker.postMessage({ json });
        })()
          .catch((e) => stop(e))
          .finally(() => {
            pending = undefined;
          });
      });
    });
  } finally {
    closed = true;
    clearTimeout(timeout);
    signal.removeEventListener("abort", abort);
    await worker.terminate();
    // Cancellation stops new calls. A dispatched write must finish and leave its receipt.
    await pending;
  }
}

function mixUpdate(name: string, args: Record<string, unknown>) {
  return name === "music_mix" && (args.action === undefined || args.action === "update");
}

function hashOperation(name: string, operation: Record<string, unknown>) {
  const encoded = JSON.stringify([name, operation], (_key, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        )
      : v,
  );
  return createHash("sha256").update(encoded).digest("hex");
}

export function isWavExport(name: string, args: Record<string, unknown>) {
  return name === "music_audition_render" && args.action === "export_wav";
}

export function wavExportFingerprint(args: Record<string, unknown>, confirmedRevision?: number) {
  const artifact = typeof args.artifact === "string" ? args.artifact : "artifacts/export.wav";
  return hashOperation("music_audition_render", { export_artifact: path.normalize(artifact), confirmedRevision });
}

// A reopened task can have a new session, revision and request ID for the same mix change.
export function writeFingerprint(name: string, args: Record<string, unknown>) {
  // History commands with an explicit fence address a specific head, not the whole track.
  // Unfenced retries remain deduplicated, including after an uncertain result.
  if (name === "music_arrange" && args.action === "desktop_edit" &&
      (args.edit_action === "undo" || args.edit_action === "redo") && Number.isSafeInteger(args.expected_revision))
    return hashOperation(name, args);
  const { expected_revision: _, ...operation } = args;
  if (mixUpdate(name, args)) {
    delete operation.session_id;
    delete operation.operation_id;
  }
  return hashOperation(name, operation);
}

export function hasWriteFingerprint(writes: ReadonlySet<string>, key: string, name: string, args: Record<string, unknown>) {
  if (writes.has(key)) return true;
  if (isWavExport(name, args)) {
    // Older recovery records keyed exports by their full arguments, without a revision.
    const { session_id: _session, operation_id: _operation, ...params } = args;
    return writes.has(writeFingerprint(name, params));
  }
  if (!mixUpdate(name, args)) return false;
  const { action, expected_revision: _, ...params } = args;
  const explicit = { ...params, action: "update" };
  return writes.has(writeFingerprint(name, action === undefined ? explicit : params)) ||
    // Older recovery records included the transport fields in their hashes.
    ((params.session_id !== undefined || params.operation_id !== undefined) &&
      (writes.has(hashOperation(name, params)) || writes.has(hashOperation(name, explicit))));
}
