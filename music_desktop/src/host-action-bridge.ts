import { createHash, randomUUID } from "node:crypto";
import { taskGuidance, type StyleBinding } from "./workspace-task.ts";
import type { ModelPick } from "./composer-options.ts";
import { vocalDeliverables, type HostAction, type HostActionProposal, type HostActionResult,
  type VocalBundleExportRequest, type VocalDeliverable } from "./desktop-types.ts";

type Fields = Record<string, unknown>;
function fields(value: unknown, ...keys: string[]): value is Fields {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).every(key => keys.includes(key));
}
function id(value: unknown): value is string {
  return typeof value === "string" && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,127}$/u.test(value) && !value.includes("..");
}
function ids(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 128 &&
    [...value].every(id) && new Set(value).size === value.length;
}

export function checkedVocalBundleRequest(value: unknown): VocalBundleExportRequest {
  if (!fields(value, "deliverables", "vocalTrackIds", "masterTrimDb", "tailSeconds"))
    throw Error("无效的人声交付选项。");
  const { deliverables, vocalTrackIds = [], masterTrimDb, tailSeconds } = value;
  if (!Array.isArray(deliverables) || !deliverables.length || deliverables.length > vocalDeliverables.length ||
      ![...deliverables].every((name): name is VocalDeliverable => vocalDeliverables.some(form => form === name)) ||
      new Set(deliverables).size !== deliverables.length)
    throw Error("请选择有效且不重复的交付形式。");
  if (!Array.isArray(vocalTrackIds) || ![...vocalTrackIds].every(id =>
      typeof id === "string" && id.trim() && !/[\u0000-\u001f\u007f-\u009f]/u.test(id)) ||
      new Set(vocalTrackIds).size !== vocalTrackIds.length ||
      !vocalTrackIds.length && deliverables.some(name => name !== "master"))
    throw Error("请选择有效且不重复的人声音轨。");
  if (masterTrimDb !== undefined && (typeof masterTrimDb !== "number" || !Number.isFinite(masterTrimDb) ||
      masterTrimDb < -120 || masterTrimDb > 0) ||
      tailSeconds !== undefined && (typeof tailSeconds !== "number" || !Number.isFinite(tailSeconds) ||
      tailSeconds < 0 || tailSeconds > 60))
    throw Error("无效的主输出修整值或尾音时长。");
  return { deliverables, vocalTrackIds, masterTrimDb, tailSeconds };
}

// Rebuild in a stable order. Never spread model arguments into an executor.
function canonicalAction(value: unknown): HostAction | undefined {
  if (!fields(value, "kind", "params")) return;
  const { kind, params: p } = value;
  switch (kind) {
    case "reference":
      if (fields(p, "operation") && (p.operation === "pick" || p.operation === "list"))
        return { kind, params: { operation: p.operation } };
      if (fields(p, "operation", "assetId") && (p.operation === "get" || p.operation === "save") && id(p.assetId))
        return { kind, params: { operation: p.operation, assetId: p.assetId } };
      break;
    case "style":
      if (fields(p, "operation") && (p.operation === "list" || p.operation === "arranger_list"))
        return { kind, params: { operation: p.operation } };
      if (fields(p, "operation", "id") && id(p.id) &&
          (p.operation === "get" || p.operation === "blueprint" || p.operation === "arranger_get"))
        return { kind, params: { operation: p.operation, id: p.id } };
      break;
    case "blend":
      if (fields(p, "styleIds") && ids(p.styleIds) && p.styleIds.length >= 2)
        return { kind, params: { styleIds: [...p.styleIds] } };
      break;
    case "transcribe":
      if (fields(p)) return { kind, params: {} };
      if (fields(p, "assetId") && id(p.assetId)) return { kind, params: { assetId: p.assetId } };
      break;
    case "restyle":
      if (fields(p, "styleId", "arrangerId", "formId") && id(p.styleId) &&
          (p.arrangerId === undefined || id(p.arrangerId)) && (p.formId === undefined || id(p.formId)))
        return { kind, params: { styleId: p.styleId, ...(p.arrangerId && { arrangerId: p.arrangerId }),
          ...(p.formId && { formId: p.formId }) } };
      break;
    case "optimizeMix":
      if (fields(p)) return { kind, params: {} };
      if (fields(p, "targetTrackIds") && ids(p.targetTrackIds))
        return { kind, params: { targetTrackIds: [...p.targetTrackIds] } };
      break;
    case "vocalRetune":
      if (fields(p, "trackId", "regionId") && id(p.trackId) && id(p.regionId))
        return { kind, params: { trackId: p.trackId, regionId: p.regionId } };
      break;
    case "exportVocalBundle": {
      const request = checkedVocalBundleRequest(p);
      if (request.vocalTrackIds.length && !ids(request.vocalTrackIds)) return;
      return { kind, params: structuredClone(request) };
    }
  }
}

// User constraints can only narrow dispatch. They never select an action,
// supply its arguments or authorize a tool. Ignore model text and history.
export function confirmationLimits(request: string) {
  const text = request.normalize("NFKC").toLowerCase().replace(/[\s,。;]+/gu, "")
    .replace(/(?:不需要|无需|不用|不要|不做)(?:生成|出|做)?(?:隔离|混音|等响)?(?:候选|确认卡|a\/b)/gu, "");
  const consent = /先确认(?:再|后|$)|(?:先|等|经|待)(?:让|给|请|由)?我确认|我确认后|确认后再|确认卡|confirmfirst|myapproval|askmefirst/u.test(text);
  const preview = /候选|a\/b|candidate/u.test(text);
  const consultation = !consent && !preview && /(?:怎么|如何)修音|只(?:想听|说说|给)修音建议/u.test(text);
  const isolated = preview && /隔离|等响|混音|去齿音|de-?ess|mix|loudness/u.test(text);
  return { beforeLive: consent || consultation || isolated, beforeDraft: consent || consultation, consultation };
}

// Accept a single unquoted JSON block on its own lines. Never search for a
// valid sub-object inside a malformed, wrapped or multi-proposal response.
function proposalBlock(text: string) {
  const start = text.indexOf("{"), end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return;
  const before = text.slice(0, start), after = text.slice(end + 1);
  if (before && !before.endsWith("\n") || after.trim() && !/^[ \t]*\r?\n/u.test(after)) return;
  const prose = before + after;
  if (prose.length > 2048 || /[{}\[\]]|`{3}|~{3}|^\s*>|^ {4}|^\t|hostAction/mu.test(prose)) return;
  return text.slice(start, end + 1);
}

type Message = { role: string; turnId?: string; source?: unknown; stopReason?: unknown; content: string | { type: string; text?: string }[] };
export function finalHostAction(terminal: { type: string; current?: Message[]; failure?: unknown }, readOnly: boolean) {
  // current is the worker's fresh agent run. Neither aggregate delta text nor
  // settled history is a source, even if the visible transcript looks identical.
  if (readOnly || terminal.type !== "done" || terminal.failure || terminal.current?.[0]?.role !== "user") return;
  // Persisted turns carry a host-stamped ID. A live worker has no such stamp.
  if (terminal.current.some(message => message.turnId !== undefined)) return;
  const last = terminal.current.at(-1);
  if (last?.role !== "assistant" || last.stopReason !== "stop" || last.source !== undefined) return;
  if (typeof last.content !== "string" && !Array.isArray(last.content)) return;
  const parts = typeof last.content === "string" ? [{ type: "text", text: last.content }]
    : last.content.filter(part => part?.type !== "thinking");
  const text = parts[0]?.text;
  if (parts.length !== 1 || parts[0]?.type !== "text" || typeof text !== "string" || text.length > 4096) return;
  const block = proposalBlock(text);
  if (!block) return;
  try {
    const reply: unknown = JSON.parse(block);
    // JSON.parse collapses duplicate properties. Allowlisted actions contain
    // no colons in their string values, so a lost key is always detectable.
    if (block.split(":").length !== JSON.stringify(reply).split(":").length) return;
    if (fields(reply, "hostAction")) return canonicalAction(reply.hostAction);
  } catch { /* Invalid proposals remain plain text. */ }
}

export type CompletedProposal = { action: HostAction; generation: string; revision: number };
export type HostActionBinding = StyleBinding & { threadId: string; turnId: string };
export type HostActionExecutor = (action: HostAction, binding: HostActionBinding, check: () => void,
  signal: AbortSignal) => Promise<HostActionResult>;
// Main-only context for a second model call. Never retain credentials in a proposal.
type ModelRequest = { note: string; model?: ModelPick; configGeneration: number; ptc: boolean };
const digest = (action: HostAction) => createHash("sha256").update(JSON.stringify(action)).digest("hex");
const expired = () => Error("提议已过期，请重新发起。");

export function createHostActionBridge() {
  const guidance = taskGuidance<{ action: HostAction; canonicalParamsDigest: string; request?: ModelRequest }>();
  let active: { token: string; binding: HostActionBinding; expiresAt: number } | undefined;
  let execution: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function clearPending() {
    clearTimeout(timer);
    active = undefined;
    guidance.clear();
  }
  function clear() {
    clearPending();
    execution?.abort(expired());
  }
  function pending(token: string) {
    if (!active || active.token !== token) throw expired();
    if (Date.now() >= active.expiresAt) { clear(); throw expired(); }
    return active;
  }
  return {
    clear,
    observeRevision(projectId: string, revision: number) {
      if (active?.binding.taskId === projectId && active.binding.revision !== revision) clear();
    },
    project(token: string) { return pending(token).binding.taskId; },
    dismiss(token: string) { pending(token); clear(); },
    issue(binding: HostActionBinding, proposal: CompletedProposal, request?: ModelRequest): HostActionProposal {
      clear();
      const action = canonicalAction(proposal.action);
      if (!action || !binding.taskId || !binding.threadId || !binding.turnId || !binding.generation ||
          !Number.isSafeInteger(binding.revision) || binding.revision < 0 ||
          proposal.generation !== binding.generation || proposal.revision !== binding.revision) throw expired();
      const token = randomUUID();
      const ttl = 5 * 60_000;
      const expiresAt = Date.now() + ttl;
      active = { token, binding: { ...binding }, expiresAt };
      guidance.set(active.binding, token, { action, canonicalParamsDigest: digest(action),
        ...((action.kind === "optimizeMix" || action.kind === "vocalRetune") && { request: structuredClone(request) }) });
      timer = setTimeout(clear, ttl);
      timer.unref();
      const { taskId: projectId, threadId, turnId, revision } = binding;
      return { projectId, threadId, turnId, revision, token, expiresAt, action: structuredClone(action) };
    },
    async confirm(token: string, current: () => HostActionBinding | undefined,
      execute: (...args: [...Parameters<HostActionExecutor>, request?: ModelRequest]) => ReturnType<HostActionExecutor>) {
      const { binding, expiresAt } = pending(token);
      // Burn before dispatch, even on a stale binding or a rejected executor.
      const saved = guidance.take(binding, token);
      clearPending();
      const run = new AbortController();
      execution = run;
      const deadline = setTimeout(() => run.abort(expired()), Math.max(0, expiresAt - Date.now()));
      deadline.unref();
      function check() {
        run.signal.throwIfAborted();
        const live = current();
        if (Date.now() >= expiresAt || !live || live.taskId !== binding.taskId || live.root !== binding.root || live.threadId !== binding.threadId ||
            live.turnId !== binding.turnId || live.generation !== binding.generation || live.revision !== binding.revision ||
            digest(saved.action) !== saved.canonicalParamsDigest) throw expired();
      }
      try {
        check();
        return await execute(saved.action, { ...binding }, check, run.signal, saved.request);
      } finally {
        clearTimeout(deadline);
        if (execution === run) execution = undefined;
      }
    },
  };
}

// Workbench commands can do I/O without an MCP call (playback, calibration,
// pack installation). Check before routing strings or structured style starts.
export function checkSlash(text: string, readOnly: boolean) {
  const [command, action, ...rest] = text.trim().split(/\s+/u);
  if (!command.startsWith("/")) throw Error("invalid_command");
  const safe = ["/help", "/tracks", "/tasks"].includes(command) ||
    !rest.length && (command === "/pack" && (!action || action === "list") ||
      command === "/read" && action === "list" || command === "/transcribe" && action === "providers");
  if (safe) return;
  if (readOnly) throw Error("本轮仅提供建议，不能执行此命令");
  if (["/export", "/fuse", "/learn-audio"].includes(command) ||
      command === "/transcribe" && action ||
      command === "/imitate" && action && (action !== "matches" || rest.length) ||
      command === "/pack" && action === "install")
    throw Error("desktop_host_confirmation_required");
}
