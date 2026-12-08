import type { CapabilityPort } from "../../integration-port/src/index.ts";
import { assertSafeRelativePath } from "./security.ts";

export const TASK_TOOL_ALLOWLIST = ["simulate.capability", "approval.submit"] as const;
export type TaskToolName = (typeof TASK_TOOL_ALLOWLIST)[number];
const CODING_TOOLS = new Set(["bash", "read", "edit", "write", "grep", "find", "ls"]);

export function assertToolAllowed(name: string): asserts name is TaskToolName {
  if (CODING_TOOLS.has(name) || !TASK_TOOL_ALLOWLIST.includes(name as TaskToolName)) {
    throw new Error(`tool blocked: ${name}`);
  }
}

export async function executeTool(name: string, input: Record<string, unknown>, port: CapabilityPort, sandbox: string): Promise<unknown> {
  assertToolAllowed(name);
  if (name === "simulate.capability") {
    const relativeArtifact = input.relativeArtifact;
    if (typeof relativeArtifact !== "string") throw new Error("simulate.capability requires relativeArtifact");
    await assertSafeRelativePath(sandbox, relativeArtifact);
    return port.invoke({ operation: "simulate", input: String(input.input ?? ""), operationId: String(input.operationId ?? "") });
  }
  if (name === "approval.submit") return Object.freeze({ accepted: input.accepted === true, approvalId: String(input.approvalId ?? "") });
  throw new Error(`tool blocked: ${name}`);
}
