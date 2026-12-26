import { prepareMixArguments } from "../../../../music_integration/mix-wire.ts";
import { audioOperation, projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import type { CapabilityPort } from "../../integration-port/src/index.ts";
import { redactAudioReading, toAuthorizedAudioRef } from "../../runtime-core/src/audio-reference.ts";
import { withExponentialBackoff } from "../../runtime-core/src/resilience.ts";
import type { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import type { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import { compactPiToolReceipt, V2_OP_MAP } from "./pi-session-bridge.ts";
import { V2_MUSIC_TOOL_NAMES, v2ToolDescriptions, v2ToolSchemas, isReadOnlyMusicTool, type createMusicToolExecutor } from "./v2-tools-contract.ts";
import type { WorkbenchCommands } from "./workbench-commands.ts";

function isRetryableMusicToolOp(operation: string, params: Record<string, unknown>): boolean {
  if (operation === "analyze") return isReadOnlyMusicTool("music_analyze", params);
  if (operation === "inspect_view") return true;
  const action = typeof params.action === "string" ? params.action : "";
  if (operation === "sound" && action !== "calibrate") return isReadOnlyMusicTool("music_sound", params);
  if (operation === "style" && ["list", "get", "blueprint", "arranger_list", "arranger_get"].includes(action)) return true;
  if (operation === "project" && action === "checkpoint_list") return true;
  return false;
}

interface ToolRegistrationOptions {
  readonly capabilityPort?: CapabilityPort;
  readonly runtime: RuntimeEngine;
  readonly musicMemory: MusicInvariantsMemory;
  readonly mcpWorkspace?: string;
  readonly allowedAudioDirs?: readonly string[];
  readonly tracer?: ExecutionTracer;
}

export function registerWorkbenchTools(
  pi: any,
  options: ToolRegistrationOptions,
  workbench: WorkbenchCommands,
  executeMusicTool: ReturnType<typeof createMusicToolExecutor>,
  setActiveUi: (ui: any) => void,
  refreshStatusUi: (ui?: any) => void,
  budget?: import("../../runtime-core/src/budget.ts").ExecutionBudgetTracker,
): void {
  for (const name of V2_MUSIC_TOOL_NAMES) {
    const operation = V2_OP_MAP[name];
    pi.registerTool({
      name,
      label: name,
      description: v2ToolDescriptions[name],
      parameters: v2ToolSchemas[name],
      prepareArguments: name === "music_mix" ? prepareMixArguments : undefined,
      defaultActive: true,
      executionMode: "sequential",
      execute: async (id: string, params: Record<string, unknown>, signal?: AbortSignal, _onUpdate?: unknown, ctx?: any) => {
        if (ctx?.ui) setActiveUi(ctx.ui);
        if (signal?.aborted) return { content: [{ type: "text", text: "turn_cancelled" }],
          details: { status: "failed", error_code: "turn_cancelled" }, isError: true };
        if (budget) {
          signal = signal ? AbortSignal.any([signal, budget.signal]) : budget.signal;
          budget.reserve(name, operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } : params);
        }
        if (!options.capabilityPort) {
          return {
            content: [{ type: "text", text: "music capability unavailable (offline mode)" }],
            details: { status: "failed", error_code: "capability_unavailable" },
            isError: true,
          };
        }
        const audioRequest = !!projectIndependentOperation(name, params);
        const t0 = Date.now();
        const expected = params.expected_revision === undefined ? undefined : Number(params.expected_revision);
        const input = operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } : params;
        if (!audioRequest) options.runtime.emit("task_progress", "ACTIVE", { message: `tool ${name} intent`, stage: name, evidence_status: "intent" }, id, expected ?? 0);
        let retries = 0;
        try {
          const safeInput = !!audioOperation(name, params) && typeof params.reference_path === "string" && options.mcpWorkspace
            ? { ...params, reference_path: toAuthorizedAudioRef(params.reference_path, options.allowedAudioDirs ?? [], options.mcpWorkspace) }
            : input;
          const result = await executeMusicTool(name, params, {
            operation,
            operation_id: id,
            operationId: id,
            expected_revision: expected,
            input: safeInput,
            track_id: typeof params.track_id === "string" ? params.track_id : undefined,
            notes: Array.isArray(params.notes) ? params.notes : undefined,
            artifact: typeof params.artifact === "string" ? params.artifact : undefined,
            stop_on_error: typeof params.stop_on_error === "boolean" ? params.stop_on_error : undefined,
          }, async (request) => {
            const invokeOnce = () => options.capabilityPort!.invoke(request, signal);
            if (audioRequest || !isReadOnlyMusicTool(name, params) || !isRetryableMusicToolOp(operation, params)) return invokeOnce();
            const r = await withExponentialBackoff(invokeOnce, {
              maxRetries: 2,
              baseDelayMs: 120,
              maxDelayMs: 600,
              signal,
            });
            retries = r.retries;
            return r.value;
          });
          await workbench.observe(name, params, result);
          options.tracer?.recordTool({
            tool: name,
            action: typeof params.action === "string" ? params.action : undefined,
            status: result.status === "succeeded" ? "succeeded" : "failed",
            duration_ms: Date.now() - t0,
            batched: name === "music_batch",
            retries,
          });
          if (!audioRequest) options.runtime.emit("task_progress", result.status === "succeeded" ? "ACTIVE" : "BLOCKED", { message: `tool ${name} ${result.status}`, stage: name, evidence_status: "terminal", engine_revision: result.revision ?? expected ?? 0 }, id, result.revision ?? expected ?? 0);
          void options.runtime.flush();
          refreshStatusUi(ctx?.ui);
          const safe = compactPiToolReceipt(name, result, { operation }, audioRequest, { memory: options.musicMemory, args: params });
          if (result.error_code === "locked_scope_violation") ctx?.ui?.notify?.("已拦截对锁定区间的写入", "warning");
          return { content: [{ type: "text", text: JSON.stringify(safe) }], details: safe, isError: result.status !== "succeeded" };
        } catch (error) {
          options.tracer?.recordTool({
            tool: name,
            action: typeof params.action === "string" ? params.action : undefined,
            status: "failed",
            duration_ms: Date.now() - t0,
            batched: name === "music_batch",
            retries,
          });
          const msg = String(audioRequest ? redactAudioReading(String(error)) : redactSecretsAndHostPaths(String(error)));
          if (/edit_while_playing/iu.test(msg)) {
            ctx?.ui?.notify?.("播放中禁止修改工程：请先执行 /audition pause 或 /audition stop", "warning");
          }
          refreshStatusUi(ctx?.ui);
          return { content: [{ type: "text", text: `music tool ${name} failed: ${msg}` }], details: { status: "failed", error: msg }, isError: true };
        }
      },
    });
  }
}
