import type { TaskEventEnvelope } from "./envelope.ts";
import type { VerticalSlice } from "./slice.ts";

export async function runRpcHeadless(slice: VerticalSlice): Promise<{ events: readonly TaskEventEnvelope[]; waitingApprovalId?: string }> {
  const events = await slice.run();
  const waiting = events.find((event) => event.event_type === "task_waiting_user");
  return { events, waitingApprovalId: waiting ? String(waiting.payload.approval_request && (waiting.payload.approval_request as { approval_id: string }).approval_id) : undefined };
}

export async function runCliBatch(slice: VerticalSlice): Promise<{ exitCode: number; events: readonly TaskEventEnvelope[]; waitingApprovalId?: string }> {
  const result = await runRpcHeadless(slice);
  return { exitCode: result.waitingApprovalId ? 75 : 0, ...result };
}
