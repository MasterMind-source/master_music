import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { RuntimeEngine } from "../packages/runtime-core/src/runtime.ts";
import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../packages/integration-port/src/index.ts";

test("A09 isolated Pi exposes the V2 10-tool surface including audio and MIDI analysis", async () => {
  assert.equal(V2_MUSIC_TOOL_NAMES.length, 10);
  assert.ok(V2_MUSIC_TOOL_NAMES.includes("music_analyze"));

  const iso = await mkdtemp(join(tmpdir(), "a09-pi-v2-tools-"));
  const runtime = new RuntimeEngine("a09-tools", "sess-a09", "main");
  const invoked: string[] = [];
  const fakePort: CapabilityPort = {
    async invoke(req: CapabilityRequest): Promise<CapabilityResponse> {
      invoked.push(req.operation === "analyze" ? String((req.input as Record<string, unknown>).mode) : req.operation);
      return { operation_id: req.operation_id ?? "op", operationId: req.operation_id ?? "op", status: "succeeded", summary: "ok", result: { status: "succeeded" } };
    },
  };
  const handle = await createRealPiSession(iso, runtime, { fauxScenario: "probe", capabilityPort: fakePort, autoSettle: false,  });
  try {
    assert.equal(handle.probe.activeTools.length, V2_MUSIC_TOOL_NAMES.length + 1);
    assert.deepEqual([...handle.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES, "music_skill"].sort());
    await handle.exercise("probe tools");
    assert.ok(!invoked.includes("inspect"));
    const analyze = handle.session.extensionRunner.getToolDefinition("music_analyze");
    for (const [mode, input] of [["audio", { artifact: "artifacts/mix.wav" }], ["midi", { track_id: "lead" }]] as const) {
      const result = await analyze.execute("a09:" + mode, { mode, ...input });
      assert.equal(result.isError, false);
      assert.equal(result.details.status, "succeeded");
    }
    assert.deepEqual(invoked.slice(-2), ["audio", "midi"]);
  } finally {
    await handle.close();
  }
});
