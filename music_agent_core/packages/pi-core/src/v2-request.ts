import type { CapabilityRequest } from "../../integration-port/src/index.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";
import type { V2_OP_MAP } from "./pi-session-bridge.ts";

type V2Operation = (typeof V2_OP_MAP)[keyof typeof V2_OP_MAP];

export function buildV2Request(operation: V2Operation, id: string, params: Record<string, unknown>) {
  return {
    operation,
    operation_id: id,
    operationId: id,
    expected_revision: params.expected_revision === undefined ? undefined : Number(params.expected_revision),
    input: operation === "batch" ? { steps: normalizeBatchSteps(params.steps) } : params,
    track_id: typeof params.track_id === "string" ? params.track_id : undefined,
    notes: Array.isArray(params.notes) ? params.notes : undefined,
    artifact: typeof params.artifact === "string" ? params.artifact : undefined,
    stop_on_error: typeof params.stop_on_error === "boolean" ? params.stop_on_error : undefined,
  } satisfies CapabilityRequest;
}
