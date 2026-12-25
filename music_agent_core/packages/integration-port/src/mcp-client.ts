import { hostArguments, supportsMixV025, usesMixV025 } from "../../../../music_integration/mix-wire.ts";
import { audioOperation, projectIndependentOperation, batchAudioOperation } from "./audio-operation.ts";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { redactAudioReading } from "../../runtime-core/src/audio-reference.ts";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse, CapabilityOperation } from "./index.ts";

export const MCP_MUSIC_TOOL_NAMES = [
  "music_discover", "music_sound_catalog", "music_session_summary", "music_create_project",
  "music_open_project", "music_save_verify", "music_close_project", "music_set_timeline",
  "music_create_track", "music_bind_sound", "music_midi_edit", "music_midi_range_replace",
  "music_mix_update", "music_export_artifact", "music_audition", "music_analyze_audio", "music_analyze_midi", "music_batch",
] as const;

export const MCP_V2_TOOL_NAMES = [
  "music_project", "music_inspect", "music_sound", "music_style",
  "music_arrange", "music_revise", "music_mix", "music_audition_render",
  "music_analyze", "music_batch",
] as const;

export const MCP_ALL_TOOL_NAMES = [
  ...MCP_MUSIC_TOOL_NAMES,
  "music_project", "music_inspect", "music_sound", "music_style",
  "music_arrange", "music_revise", "music_mix", "music_audition_render", "music_analyze",
] as const;

export function audioRpcDeadlineMs(
  name: string,
  args: Record<string, unknown>,
  defaultDeadlineMs = 30_000,
  requestedDeadlineMs?: number,
  configuredAmtTimeoutMs?: string,
): number {
  let minimum = 0;
  const configured = Number(configuredAmtTimeoutMs);
  const demucsBudget = Number.isInteger(configured) && configured >= 10_000 && configured <= 1_800_000
    ? configured : 900_000;
  const providerBudget = (provider: unknown, sourceMode: unknown) => provider === "deterministic_draft" ? 30_000 :
    provider === "basic_pitch_onnx" || (provider === "auto" && sourceMode && sourceMode !== "full_mix")
      ? 335_000 : demucsBudget + 35_000;
  if (name === "music_analyze" && args.mode === "audio_transcribe" && args.list_providers_only !== true) {
    minimum = providerBudget(args.provider ?? "auto", args.source_mode);
  } else if (name === "music_style" && args.action === "learn_reference_bundle" && !args.staged_ref && !args.midi_overrides) {
    minimum = providerBudget(args.provider ?? "auto", args.source_mode);
  } else if (name === "music_style" && args.action === "learn_audio" &&
    args.transcription_assist !== undefined && args.transcription_assist !== "none") {
    minimum = providerBudget(args.transcription_assist, args.source_mode);
  }
  return Math.max(requestedDeadlineMs ?? defaultDeadlineMs, minimum);
}

export type McpMusicToolName = (typeof MCP_ALL_TOOL_NAMES)[number];

export interface McpClientOptions {
  readonly command: string;
  readonly args?: readonly string[];
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly defaultDeadlineMs?: number;
  readonly toolProfile?: "compat" | "v2";
  readonly hqPacksRoot?: string;
  readonly desktop?: {
    bind(name: string, args: Record<string, unknown>, midiReceiptOnly?: boolean): Record<string, unknown>;
    observe(binding: Record<string, unknown>, event: Record<string, unknown>): void;
  };
}
export interface McpCapabilityPortOptions { readonly defaultLocalRevisionRange?: { readonly start_bar: number; readonly end_bar: number } }

type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
type McpConnection = {
  child: ChildProcessWithoutNullStreams;
  lines: Interface;
  connected: boolean;
  connecting?: Promise<readonly string[]>;
  closing?: Promise<void>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Minimal newline-delimited JSON-RPC MCP client. */
export class StdioMcpClient {
  private readonly options: McpClientOptions;
  private connection?: McpConnection;
  private desktopDisconnect?: Error;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private readonly tools = new Set<string>();
  private stderrTail = "";

  constructor(options: McpClientOptions) { this.options = options; }

  get process(): ChildProcessWithoutNullStreams | undefined { return this.connection?.child; }
  get discoveredTools(): readonly string[] { return Object.freeze([...this.tools]); }
  get lastStderr(): string { return String(redactAudioReading(this.stderrTail)); }

  connect(signal?: AbortSignal): Promise<readonly string[]> {
    const connection = this.connection;
    if (connection?.closing) return connection.closing.then(() => this.connect(signal));
    if (this.desktopDisconnect) return Promise.reject(this.desktopDisconnect);
    if (connection?.connected) return Promise.resolve(this.discoveredTools);
    if (connection?.connecting) return connection.connecting;
    if (signal?.aborted) return Promise.reject(signal.reason);
    try { return this.startConnection(signal); }
    catch (error) { return Promise.reject(error); }
  }

  private startConnection(signal?: AbortSignal): Promise<readonly string[]> {
    this.stderrTail = "";
    const env = { ...this.options.env };
    if (this.options.toolProfile && !env.MUSIC_MCP_TOOL_PROFILE) {
      env.MUSIC_MCP_TOOL_PROFILE = this.options.toolProfile;
    }
    delete env.API_KEY;
    delete env.AUTHORIZATION;
    delete env.OPENAI_API_KEY;
    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      detached: process.platform !== "win32",
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const lines = createInterface({ input: child.stdout });
    const connection: McpConnection = { child, lines, connected: false };
    this.connection = connection;
    child.stdin.on("error", () => {});
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.connection === connection) this.stderrTail = (this.stderrTail + String(chunk)).slice(-4096);
    });
    child.on("error", (error) => {
      void this.disconnect(connection, new Error(`MCP process error: ${String(redactAudioReading(error.message))}`));
    });
    child.once("exit", (code, sig) => {
      const tail = this.lastStderr.trim();
      const detail = tail ? ` (${tail.slice(-300)})` : "";
      void this.disconnect(connection, new Error(`MCP process exited (${code ?? "signal"}:${sig ?? ""})${detail}`));
    });
    lines.on("line", (line) => {
      if (this.connection === connection && !connection.closing) this.handleLine(line);
    });
    const profile = this.options.toolProfile ?? (env.MUSIC_MCP_TOOL_PROFILE === "v2" ? "v2" : "compat");
    connection.connecting = this.initialize(connection, profile, signal);
    return connection.connecting;
  }

  private async initialize(connection: McpConnection, profile: "compat" | "v2", signal?: AbortSignal): Promise<readonly string[]> {
    const closed = new Error("MCP client closed");
    const onAbort = () => { void this.disconnect(connection, closed); };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await this.request("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "music-agent-core-r02", version: "0.1.0" },
      }, signal);
      if (connection.closing) throw closed;
      this.notify("notifications/initialized", {});
      const listed = await this.request("tools/list", {}, signal);
      if (connection.closing) throw closed;
      const tools = Array.isArray(listed?.tools) ? listed.tools : [];
      for (const tool of tools) if (typeof tool?.name === "string") this.tools.add(tool.name);
      const expectedTools: readonly string[] = profile === "v2" ? MCP_V2_TOOL_NAMES : MCP_MUSIC_TOOL_NAMES;
      const missing = expectedTools.filter((name) => !this.tools.has(name));
      if (missing.length) throw new Error(`MCP tools/list missing expected music tools: ${missing.join(",")}`);
      connection.connected = true;
      return this.discoveredTools;
    } catch (error) {
      await this.disconnect(connection, closed);
      throw error;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async invokeMcpTool(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal, deadlineMs?: number, midiReceiptOnly = false, lockedTracks?: readonly string[]): Promise<any> {
    const batchAudio = name === "music_batch" && batchAudioOperation(args.steps);
    if (batchAudio) return { status: "rejected", error_code: batchAudio + "_not_supported_in_batch", error_category: "invalid_input" };
    if (!this.connection?.connected) await this.connect(signal);
    if (!this.tools.has(name)) throw new Error(`MCP tool is not declared: ${name}`);
    const safeArgs = redactSecretsAndHostPaths(args) as Record<string, unknown>;
    // The registered HQ pack root authorizes this one absolute manifest on the wire.
    // All other request fields and every response retain normal redaction.
    if (name === "music_sound" && args.action === "pack_import" && args.allow_external_paths === true &&
      typeof args.path === "string" && isAbsolute(args.path) && this.options.hqPacksRoot) {
      const parts = relative(this.options.hqPacksRoot, args.path).split(sep);
      const folder = dirname(args.path);
      if (parts.length !== 2 || parts[0] === ".." || basename(args.path) !== "sound_pack.json" ||
        args.path !== join(this.options.hqPacksRoot, ...parts) ||
        !lstatSync(this.options.hqPacksRoot).isDirectory() || !lstatSync(folder).isDirectory()) {
        throw new Error("HQ Sound Pack manifest 超出允许范围");
      }
      const root = realpathSync(this.options.hqPacksRoot);
      const stat = lstatSync(args.path);
      if (!stat.isFile() || stat.nlink !== 1 ||
        realpathSync(args.path) !== join(root, ...parts)) throw new Error("HQ Sound Pack manifest 超出允许范围");
      safeArgs.path = args.path;
    }
    // An AMT request must allow the provider deadline plus process cleanup; AbortSignal cancels early.
    const deadline = audioRpcDeadlineMs(name, args, this.options.defaultDeadlineMs ?? 30_000,
      deadlineMs, (this.options.env ?? process.env).HME_AMT_TIMEOUT_MS);
    const rearrangement = (name === "music_arrange" && args.action === "rearrange_with_style") ||
      (name === "music_project" && args.action === "checkpoint_restore" && args.rearrangement_only === true);
    const binding = this.options.desktop?.bind(name, safeArgs, midiReceiptOnly);
    const result = await this.request("tools/call", { name, arguments: safeArgs,
      ...(binding ? { _meta: { desktop: binding, ...(midiReceiptOnly && { midi_receipt_only: true }) } }
        : lockedTracks?.length ? { _meta: { locked_tracks: lockedTracks } } : {}) }, signal,
      rearrangement ? Math.max(deadline, 120_000) : deadline,
      !!binding || name === "music_batch" || !!(audioOperation(name, args) ?? projectIndependentOperation(name, args)));
    if (!isRecord(result)) throw new Error("MCP tools/call returned an invalid result");
    const metadata = result._meta;
    if (binding && isRecord(metadata) && isRecord(metadata.integration)) this.options.desktop?.observe(binding, metadata.integration);
    let payload = result.structuredContent;
    const text = Array.isArray(result.content) ? result.content.find((item) => item?.type === "text")?.text : undefined;
    if (payload === undefined && typeof text === "string") {
      try { payload = JSON.parse(text); } catch { payload = text; }
    }
    if (result.isError === true) {
      const error: Record<string, unknown> = isRecord(payload) ? payload : { error: text };
      payload = { ...error, status: error.status && error.status !== "succeeded" ? error.status : "failed",
        error_code: error.error_code ?? "mcp_tool_error",
        rollback_status: error.rollback_status ?? (isRecord(error.details) ? error.details.rollback_status : undefined) };
    }
    if (payload == null) throw new Error("MCP tools/call returned no payload");
    return (audioOperation(name, args) ?? projectIndependentOperation(name, args)) ? redactAudioReading(payload) : redactSecretsAndHostPaths(payload);
  }

  close(): Promise<void> {
    const connection = this.connection;
    return connection ? this.disconnect(connection, new Error("MCP client closed")) : Promise.resolve();
  }

  private disconnect(connection: McpConnection, error: Error): Promise<void> {
    if (connection.closing) return connection.closing;
    if (this.connection !== connection) return Promise.resolve();
    // A desktop generation belongs to one MCP process. The host must reopen
    // the saved project with a new client before it can replay a read.
    if (this.options.desktop && connection.connected) this.desktopDisconnect = error;
    connection.connected = false;
    this.tools.clear();
    this.rejectPending(error);
    connection.lines.close();
    connection.closing = this.stopProcess(connection.child).finally(() => {
      if (this.connection === connection) this.connection = undefined;
    });
    return connection.closing;
  }

  private async stopProcess(child: ChildProcessWithoutNullStreams): Promise<void> {
    const alive = () => child.pid !== undefined && child.exitCode === null && child.signalCode === null;
    const wait = (ms: number) => new Promise<void>(resolve => {
      if (!alive()) return resolve();
      const done = () => { clearTimeout(timer); child.off("exit", done); resolve(); };
      const timer = setTimeout(done, ms);
      child.once("exit", done);
    });
    if (alive()) {
      child.stdin.end();
      if (process.platform !== "win32") child.kill("SIGTERM");
      await wait(5000);
    }
    if (child.pid && process.platform !== "win32") {
      // A dead group leader may still have an Engine or decoder descendant.
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* group already gone */ }
    } else if (child.pid && alive()) {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 1000 });
      killer.on("error", () => { if (alive()) child.kill("SIGKILL"); });
      killer.unref();
    }
    await wait(1200);
    if (alive()) child.kill("SIGKILL");
    // exit is independent of EOF on the three pipes. No pending RPC can
    // consume more data after disconnect, even if a descendant holds a pipe.
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.unref();
  }

  private notify(method: string, params: Record<string, unknown>): void {
    const connection = this.connection;
    if (connection?.closing || !connection?.child.stdin.writable) throw new Error("MCP process stdin is closed");
    connection.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal, deadlineMs?: number, cancelRemote = false): Promise<any> {
    const id = this.nextId++;
    const connection = this.connection;
    if (connection?.closing || !connection?.child.stdin.writable) return Promise.reject(new Error("MCP process stdin is closed"));
    const deadline = deadlineMs ?? this.options.defaultDeadlineMs ?? 30_000;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(signal.reason); return; }
      const finish = (error: unknown) => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (cancelRemote) {
          try { this.notify("notifications/cancelled", { requestId: id }); } catch {}
        }
        reject(error);
      };
      const abort = () => finish(signal?.reason ?? new Error("MCP request aborted"));
      const timer = setTimeout(() => finish(new Error(`MCP request deadline exceeded: ${method}`)), deadline);
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { resolve: (value) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); resolve(value); }, reject: (error) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); }, timer });
      try { connection.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`); }
      catch (error) { this.pending.delete(id); clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(error); }
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; }
    if (!isRecord(message) || typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    const hasResult = Object.hasOwn(message, "result");
    const hasError = Object.hasOwn(message, "error");
    const error = message.error;
    if (message.jsonrpc !== "2.0" || Object.hasOwn(message, "method") || hasResult === hasError) {
      pending.reject(new Error("Invalid MCP JSON-RPC response envelope"));
    } else if (hasResult) {
      pending.resolve(message.result);
    } else if (isRecord(error) && Number.isInteger(error.code) && typeof error.message === "string") {
      pending.reject(new Error(`MCP ${error.code}: ${error.message}`));
    } else {
      pending.reject(new Error("Invalid MCP JSON-RPC error response"));
    }
  }

  private rejectPending(error: Error): void {
    for (const [id, pending] of this.pending) { this.pending.delete(id); clearTimeout(pending.timer); pending.reject(error); }
  }
}

const operationTool: Partial<Record<CapabilityOperation, McpMusicToolName>> = {
  discover: "music_discover", sound_catalog: "music_sound_catalog", session_summary: "music_session_summary", inspect: "music_session_summary",
  create_project: "music_create_project", open: "music_open_project", save_verify: "music_save_verify",
  close: "music_close_project", set_timeline: "music_set_timeline", create_track: "music_create_track",
  bind_sound: "music_bind_sound", midi_edit: "music_midi_edit", midi_range_replace: "music_midi_range_replace",
  mix_update: "music_mix_update", analyze_audio: "music_analyze_audio", analyze_midi: "music_analyze_midi", export_artifact: "music_export_artifact", audition: "music_audition", batch: "music_batch",
  project: "music_project", inspect_view: "music_inspect", sound: "music_sound", style: "music_style",
  arrange: "music_arrange", revise: "music_revise", mix: "music_mix", audition_render: "music_audition_render", analyze: "music_analyze",
};

function requiresMixExtension(name: string, args: Record<string, unknown>): boolean {
  if (name === "music_batch" && Array.isArray(args.steps)) {
    return args.steps.some(step => {
      if (!step || typeof step !== "object") return false;
      const nested = step.arguments ?? step.args ?? step.params ?? step.input;
      return requiresMixExtension(step.op ?? step.tool ?? step.tool_name ?? step.name, { ...nested, ...step });
    });
  }
  return ["music_mix", "music_mix_update", "music_audition_render", "music_export_artifact"].includes(name) &&
    usesMixV025(args);
}

/** Maps the AIP-001 capability port to the real MCP tool contracts. */
export class McpCapabilityPort implements CapabilityPort {
  private sessionId?: string;
  private mixV025?: boolean;
  private revision = 0;
  private readonly exportRevisions = new Map<string, number | undefined>();
  private readonly history: Array<{ operation: CapabilityOperation; tool: McpMusicToolName; result: unknown }> = [];
  readonly client: StdioMcpClient;
  constructor(client: StdioMcpClient, _options?: McpCapabilityPortOptions) { this.client = client; }
  get callHistory(): readonly { operation: CapabilityOperation; tool: McpMusicToolName; result: unknown }[] { return Object.freeze([...this.history]); }
  async connect(signal?: AbortSignal): Promise<readonly string[]> { return this.client.connect(signal); }
  async invoke(request: CapabilityRequest, signal?: AbortSignal): Promise<CapabilityResponse> {
    const operationId = request.operation_id ?? request.operationId ?? `mcp:${Date.now()}`;
    const tool = operationTool[request.operation];
    if (!tool) throw new Error(`MCP mapping unavailable for operation ${request.operation}`);
    const args = this.argumentsFor(request, tool, operationId);
    const audioRequest = !!projectIndependentOperation(tool, args);
    const batchAudio = tool === "music_batch" && batchAudioOperation(args.steps);
    if (batchAudio) return { operation_id: operationId, operationId, status: "rejected",
      summary: batchAudio + "_not_supported_in_batch", error_code: batchAudio + "_not_supported_in_batch", error_category: "invalid_input" };
    const deadlineMs = request.deadline === undefined ? undefined : Math.max(1, request.deadline - Date.now());
    if (requiresMixExtension(tool, args)) {
      if (this.mixV025 === undefined) {
        const tools = this.client.discoveredTools.length ? this.client.discoveredTools : await this.client.connect(signal);
        const inspect = tools.includes("music_inspect") ? "music_inspect" : "music_discover";
        const discovery = await this.client.invokeMcpTool(inspect, { view: "discover", operation_id: operationId + ":discover" }, signal, deadlineMs);
        this.mixV025 = supportsMixV025(discovery);
      }
      if (!this.mixV025) return { operation_id: operationId, operationId, status: "rejected",
        summary: "mix_v025_bus_auto_v1_required", error_code: "mix_v025_bus_auto_v1_required", error_category: "unsupported" };
    }
    const payload = await this.client.invokeMcpTool(tool, args, signal, deadlineMs, false, request.locked_tracks);
    if (!isRecord(payload)) throw new Error(`MCP tool ${tool} returned an invalid payload`);
    let rawResult: Record<string, any> = payload;
    if (tool === "music_discover" || tool === "music_inspect" && args.view === "discover")
      this.mixV025 = supportsMixV025(rawResult);
    const status = rawResult?.status === "uncertain" || rawResult?.error_category === "uncertain" ? "uncertain" :
      rawResult?.partial_failure === true || rawResult?.status === "partial_failure" || rawResult?.error_category === "partial_failure" ? "partial_failure" :
      rawResult?.status === "failed" || rawResult?.status === "rejected" ? rawResult.status : "succeeded";
    const render = tool === "music_export_artifact" || (tool === "music_audition_render" && args.action === "export_wav");
    const lastStep = Array.isArray(rawResult?.steps) ? rawResult.steps.at(-1) : undefined;
    const sentStep = Array.isArray(args.steps) ? args.steps[lastStep?.index] : undefined;
    const batchRender = tool === "music_batch" && lastStep?.response?.artifact &&
      (sentStep?.op === "music_export_artifact" || (sentStep?.op === "music_audition_render" && sentStep.action === "export_wav"));
    if ((render || batchRender) && status === "succeeded" && typeof rawResult?.revision !== "number") {
      const key = JSON.stringify([args.session_id, operationId]);
      if (!this.exportRevisions.has(key)) {
        const summaryTool = this.client.discoveredTools.includes("music_inspect") ? "music_inspect" : "music_session_summary";
        const summary = await this.client.invokeMcpTool(summaryTool, {
          ...(summaryTool === "music_inspect" ? { view: "summary" } : {}),
          ...(args.session_id !== undefined ? { session_id: args.session_id } : {}),
          include_notes: false,
        }, signal, request.deadline === undefined ? undefined : Math.max(1, request.deadline - Date.now())).catch(() => undefined);
        const revision = !summary?.error_code && Number.isSafeInteger(summary?.revision) &&
          typeof summary?.session_id === "string" && (args.session_id === undefined || summary.session_id === args.session_id) ? summary.revision : undefined;
        this.exportRevisions.set(key, revision);
        if (this.exportRevisions.size > 256) this.exportRevisions.delete(this.exportRevisions.keys().next().value!);
      }
      const revision = this.exportRevisions.get(key);
      if (revision !== undefined) {
        rawResult = { ...rawResult, revision, ...(batchRender ? { steps: [...rawResult.steps.slice(0, -1), {
          ...lastStep, response: { ...lastStep.response, revision },
        }] } : {}) };
      }
    }
    if (!audioRequest && typeof rawResult?.revision === "number") this.revision = Math.max(this.revision, rawResult.revision);
    else if (!audioRequest && status === "succeeded") this.revision += this.mutationRevisionDelta(request, rawResult);
    const summary = request.operation === "session_summary" || request.operation === "inspect_view" || request.operation === "inspect";
    const result = rawResult && typeof rawResult === "object" && !audioRequest && !summary && !render && rawResult.revision === undefined && this.revision > 0 ?
      { ...rawResult, revision: this.revision } : rawResult;
    const inferredRevision = rawResult?.revision === undefined && typeof result?.revision === "number";
    this.history.push({ operation: request.operation, tool, result: redactSecretsAndHostPaths(result) });
    if (!audioRequest && status === "succeeded" && typeof result?.session_id === "string" &&
      (!summary || !this.sessionId || this.sessionId === result.session_id)) this.sessionId = result.session_id;
    if (status === "succeeded" && (tool === "music_close_project" || (tool === "music_project" && args.action === "close"))) {
      this.sessionId = undefined;
    }
    return {
      operation_id: operationId, operationId, status, summary: result?.error_code ?? `${tool} completed`,
      revision: !audioRequest && typeof result?.revision === "number" ? result.revision : undefined,
      ...(inferredRevision ? { revision_confirmed: false } : {}),
      relativeArtifact: typeof result?.artifact === "string" ? result.artifact : undefined,
      result, error_code: result?.error_code, error_category: result?.error_category,
      retryable: result?.retryable, recovery_hint: result?.recovery_hint, rollback_status: result?.rollback_status,
    };
  }
  async close(): Promise<void> { this.mixV025 = undefined; await this.client.close(); }

  private mutationRevisionDelta(request: CapabilityRequest, result: any): number {
    if (request.operation === "mix" && (request.input as { action?: string })?.action === "effect_query") return 0;
    if (request.operation === "arrange" && (request.input as { action?: string })?.action === "preview_midi") return 0;
    if (result?.idempotent_hit === true || result?.idempotent_replay === true) return 0;
    if (request.operation === "create_project" || request.operation === "open" || request.operation === "set_timeline" || request.operation === "create_track" || request.operation === "bind_sound" || request.operation === "midi_edit" || request.operation === "midi_range_replace" || request.operation === "mix_update" || request.operation === "save_verify" || request.operation === "arrange" || request.operation === "revise" || request.operation === "mix") return 1;
    if (request.operation === "project") {
      const action = String((request.input as any)?.action ?? "");
      if (["create", "open", "save", "set_timeline", "checkpoint_restore", "cherry_pick"].includes(action)) return 1;
    }
    if (request.operation === "sound" && ["bind", "pack_apply"].includes((request.input as any)?.action)) return 1;
    if (request.operation === "batch") {
      const steps = Array.isArray(result?.steps) ? result.steps : [];
      const requested = Array.isArray(request.input)
        ? (request.input as Array<Record<string, unknown>>)
        : Array.isArray((request.input as any)?.steps)
          ? ((request.input as any).steps as Array<Record<string, unknown>>)
          : [];
      const mutating = new Set([
        "music_create_project",
        "music_open_project",
        "music_set_timeline",
        "music_create_track",
        "music_bind_sound",
        "music_midi_edit",
        "music_midi_range_replace",
        "music_mix_update",
        "music_save_verify",
        "music_arrange",
        "music_revise",
        "music_mix",
      ]);
      const isStepMutating = (reqStep: Record<string, unknown> | undefined): boolean => {
        if (!reqStep) return false;
        const opName = String(reqStep.op ?? reqStep.tool ?? reqStep.name ?? "");
        if (mutating.has(opName)) return true;
        const argsObj = (reqStep.args && typeof reqStep.args === "object" ? reqStep.args : reqStep) as Record<string, unknown>;
        const act = String(argsObj.action ?? "");
        if (opName === "music_project" && ["create", "open", "save", "set_timeline", "checkpoint_restore", "cherry_pick"].includes(act)) return true;
        if (opName === "music_sound" && ["bind", "pack_apply"].includes(act)) return true;
        return false;
      };
      return steps.filter((step: any) => !step?.response?.error_code &&
        step?.response?.idempotent_hit !== true && step?.response?.idempotent_replay !== true &&
        !["failed", "rejected", "uncertain", "partial_failure"].includes(step?.response?.status) &&
        isStepMutating(requested[Number(step.index)])).length;
    }
    return 0;
  }

  private argumentsFor(request: CapabilityRequest, tool: McpMusicToolName, operationId: string): Record<string, unknown> {
    const source = Array.isArray(request.input)
      ? { steps: request.input }
      : request.input && typeof request.input === "object"
        ? { ...(request.input as Record<string, unknown>) }
        : {};
    const args: Record<string, unknown> = ["music_mix", "music_mix_update", "music_batch"].includes(tool)
      ? hostArguments(source, this.sessionId) : { ...source };
    const refOpen = typeof args.project_ref === "string" && (tool === "music_open_project" ||
      (tool === "music_project" && (args.action === "open" || args.action === "reopen")));
    const operation = projectIndependentOperation(tool, args);
    const providerQuery = operation === "audio_transcription_providers";
    const independentLibrary = (operation === "learn_reference_bundle" && !audioOperation(tool, args)) || operation === "learn_arranger" || (tool === "music_style" && !!operation &&
      !["learn_audio", "learn_form_audio", "learn_reference_bundle"].includes(operation));
    if (providerQuery) delete args.expected_revision;
    const externalAudioRequest = !!audioOperation(tool, args) && args.reference_path !== undefined;
    if (this.sessionId && !args.session_id && !refOpen && !externalAudioRequest && !providerQuery && !independentLibrary) args.session_id = this.sessionId;
    if (request.expected_revision !== undefined && !providerQuery && !independentLibrary) args.expected_revision = request.expected_revision;
    args.operation_id = operationId;
    if (tool === "music_create_project" && typeof request.input === "string") args.name = request.input;
    if (tool === "music_create_track" && typeof request.input === "string") args.name = request.input;
    if (request.track_id) args.track_id = request.track_id;
    if (request.notes) args.notes = request.notes;
    if (request.artifact) args.artifact = request.artifact;
    if (request.stop_on_error !== undefined) args.stop_on_error = request.stop_on_error;
    if (request.operation === "bind_sound" && typeof request.input === "string") args.sound_id = request.input;
    if (request.operation === "mix_update" && request.input && typeof request.input === "object") {
      const mix = request.input as Record<string, unknown>;
      if (mix.volume !== undefined && mix.volume_db === undefined) { args.volume_db = mix.volume; delete args.volume; }
    }
    if (request.operation === "set_timeline" && request.input && typeof request.input === "object") {
      const timeline = request.input as Record<string, any>;
      if (timeline.time_signature) { args.numerator = timeline.time_signature.numerator; args.denominator = timeline.time_signature.denominator; delete args.time_signature; }
      if (timeline.bpm !== undefined) args.bpm = timeline.bpm;
    }
    if (tool === "music_session_summary" && request.operation === "inspect") args.include_notes = true;
    return args;
  }
}
