import type { CapabilityPort, CapabilityRequest, CapabilityResponse, DeterministicProvider, ProviderStep } from "./index.ts";
export class OfflineMockCapability implements CapabilityPort {
  readonly calls: CapabilityRequest[] = [];
  async invoke(request: CapabilityRequest, signal?: AbortSignal): Promise<CapabilityResponse> {
    if (signal?.aborted || request.signal?.aborted) throw new Error("capability aborted");
    const operationId = request.operation_id ?? request.operationId ?? `mock:${this.calls.length + 1}`;
    this.calls.push(Object.freeze({ ...request, operation_id: operationId, operationId }));
    return Object.freeze({ operation_id: operationId, operationId, status: "succeeded", relativeArtifact: "artifacts/task-a01.json", summary: "mock capability complete", revision: request.expected_revision ?? 0 });
  }
}
export class ScriptedMockProvider implements DeterministicProvider {
  private index = 0;
  private readonly script: readonly ProviderStep[];
  constructor(script: readonly ProviderStep[] = [{ kind: "tool_call", name: "simulate.capability" }, { kind: "text", text: "mock provider settled" }, { kind: "stop" }]) { this.script = script; }
  next(): ProviderStep { const step = this.script[this.index++]; if (!step) throw new Error("mock provider exhausted"); return Object.freeze({ ...step }); }
  reset(): void { this.index = 0; }
}
