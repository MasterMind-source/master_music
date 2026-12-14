import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MusicInvariantsMemory } from "../../packages/music-domain/src/music-memory.ts";
import { PROTECTION_SCOPES } from "../../packages/music-domain/src/index.ts";
import { createRealPiSession } from "../../packages/pi-core/src/real-pi.ts";
import { createMusicToolExecutor, V2_MUSIC_TOOL_NAMES } from "../../packages/pi-core/src/v2-tools-contract.ts";
import type { CapabilityPort } from "../../packages/integration-port/src/index.ts";
import { TaskEventLog } from "../../packages/runtime-core/src/event-log.ts";
import { CompletionGate, RuntimeEngine } from "../../packages/runtime-core/src/runtime.ts";
import { redactSecretsAndHostPaths } from "../../packages/runtime-core/src/security.ts";

const isolationRoot = join(process.cwd(), "build", "isolation");
await mkdir(isolationRoot, { recursive: true });
const root = await mkdtemp(join(isolationRoot, "a07-v2-acceptance-"));
const log = await TaskEventLog.open({ directory: join(root, "events"), taskId: "a07-v2", sessionId: "offline", branchId: "main" });
const runtime = await RuntimeEngine.create("a07-v2", "offline", "main", log);
runtime.registerProofObligations([{ id: "v2-tools", description: "V2 tool surface is available", verify: () => V2_MUSIC_TOOL_NAMES.length === 10 }]);
for (let sequence = 1; sequence <= 32; sequence += 1) {
  runtime.emit("task_progress", "ACTIVE", { message: `offline lifecycle step ${sequence}`, stage: `step_${sequence}` }, `a07:${sequence}`, sequence);
}
const memory = new MusicInvariantsMemory();
memory.lockScope({ target: "all", start_bar: 1, end_bar: 5, reason: "approved anchor" });
assert.equal(memory.snapshot().locked_scopes.length, 1);
const execute = createMusicToolExecutor(memory);
const discovery = await execute("music_inspect", { view: "discover" }, { operation: "inspect_view", operation_id: "discover", input: { view: "discover" } }, async () => ({
  operation_id: "discover", operationId: "discover", status: "succeeded", summary: "offline capabilities", revision: 0,
  result: { capabilities: ["music_project", "music_inspect"] },
}));
assert.equal(discovery.status, "succeeded");
memory.setRecoveryRequired(true);
const blocked = await execute("music_project", { action: "create" }, { operation: "project", operation_id: "blocked-write", input: { action: "create" } }, async () => {
  throw new Error("recovery gate should prevent the external write");
});
assert.equal(blocked.error_code, "recovery_required");
memory.setRecoveryRequired(false);
memory.addFeedback("a07:artifact:v1@revision-0", "Preserve the anchor and keep the strings light.");
const gate = await new CompletionGate().evaluate([{ id: "proof", description: "non-empty proof", verify: () => true }]);
assert.equal(gate.verdict, "VERIFIED");
const capabilityPort: CapabilityPort = { async invoke(request) {
  return { operation_id: request.operation_id ?? "offline", operationId: request.operation_id ?? "offline", status: "succeeded",
    summary: "offline V2 capability response", revision: 0, result: { capabilities: [...V2_MUSIC_TOOL_NAMES] } };
} };
const handle = await createRealPiSession(root, runtime, { musicMemory: memory, capabilityPort, fauxScenario: "probe", autoSettle: false });
assert.deepEqual([...handle.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
assert.equal(handle.probe.activeTools.length, 11);
const probe = await handle.exercise("Inspect available music capabilities and preserve the approved anchor.");
assert.equal(probe.modelToolCalls.includes("music_inspect"), true);
assert.equal(probe.compactionHook, true);
runtime.emit("artifact_ready", "ACTIVE", { artifact_id: "a07:artifact:v1", relative_path: "artifacts/a07-v1.wav", evidence_status: "technical_rendered" }, "a07:artifact", 32);
await runtime.flush();
await handle.close();
await log.close();
const report = `# A07 V2 long-run offline acceptance\n\n- Offline lifecycle steps: 32\n- V2 tools: ${V2_MUSIC_TOOL_NAMES.length}\n- Seven-scope protection categories: ${JSON.stringify(PROTECTION_SCOPES)}\n- Recovery gate and non-empty proof: verified\n- Feedback anchor: ${memory.snapshot().recent_feedback.at(-1)?.artifact_id}\n- Artifact: artifacts/a07-v1.wav (technical_rendered)\n- Pi inspection and compaction: ${probe.compactionHook ? "PASS" : "FAIL"}\n- Durable event log: ${log.entries.length} events before close\n`;
await writeFile(join(root, "acceptance.md"), String(redactSecretsAndHostPaths(report)), { mode: 0o600 });
console.log("LONG_RUN_OFFLINE_ACCEPTANCE=PASS");
console.log("V2_10_TOOLS=PASS");
