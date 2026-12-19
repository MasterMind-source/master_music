import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { musicEngineEnv } from "../scripts/music-engine-env.ts";
import { McpCapabilityPort, MCP_MUSIC_TOOL_NAMES, MCP_V2_TOOL_NAMES, StdioMcpClient } from "../packages/integration-port/src/mcp-client.ts";


test("R02/I03 stdio MCP client handshakes, discovers all 18 v1.0 tools (+ V2.1 compat), and closes cleanly", async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), "music-agent-r02-mcp-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const client = new StdioMcpClient({
    command: process.execPath,
    args: ["./node_modules/tsx/dist/cli.mjs", "packages/mcp-server/index.ts"],
    cwd: resolve(import.meta.dirname, "../../music_integration"),
    env: { PATH: "/usr/bin:/bin", ...musicEngineEnv(), WORKSPACE: workspace, HME_AUDIO_BACKEND: "dummy" },
    defaultDeadlineMs: 30_000,
  });
  const port = new McpCapabilityPort(client);
  try {
    const tools = await port.connect();
    for (const expected of MCP_MUSIC_TOOL_NAMES) {
      assert.ok(tools.includes(expected), `missing v1.0 tool ${expected}`);
    }
    for (const expectedV2 of MCP_V2_TOOL_NAMES) {
      assert.ok(tools.includes(expectedV2), `missing v2.1 compat tool ${expectedV2}`);
    }
    const discover = await port.invoke({ operation: "discover", operation_id: "r02:test:discover" });
    assert.equal(discover.status, "succeeded");
    assert.ok((discover.result as any).capabilities?.length >= 10);
    const project = await port.invoke({ operation: "create_project", operation_id: "r02:test:project", input: "mcp-test" });
    assert.equal(project.status, "succeeded");
    assert.equal(typeof (project.result as any).session_id, "string");
  } finally {
    await port.close();
  }
  assert.equal(client.process, undefined);
});

test("V2.3a MCP isError preserves AIP-001 recovery and rollback facts", async () => {
  const body = { status: "failed", error_code: "copy_section_write_failed", error_category: "partial_failure",
    retryable: false, recovery_hint: "inspect_destination", details: { rollback_status: "rolled_back" } };
  const service = `
    const { createInterface } = require("node:readline");
    const names = ${JSON.stringify(MCP_V2_TOOL_NAMES)};
    const error = ${JSON.stringify(body)};
    let calls = 0;
    createInterface({ input: process.stdin }).on("line", (line) => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      const result = method === "initialize" ? {} :
        method === "tools/list" ? { tools: names.map((name) => ({ name })) } :
        { isError: true, content: [{ type: "text", text: JSON.stringify(error) }],
          ...(calls++ === 0 ? { structuredContent: error } : {}) };
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
    });
  `;
  const client = new StdioMcpClient({ command: process.execPath, args: ["--input-type=commonjs", "-e", service], toolProfile: "v2" });
  const port = new McpCapabilityPort(client);
  try {
    for (const id of ["structured", "text"]) {
      const result = await port.invoke({ operation: "arrange", operation_id: id, input: { action: "copy_section" } });
      assert.equal(result.status, "partial_failure");
      assert.equal(result.error_code, body.error_code);
      assert.equal(result.error_category, body.error_category);
      assert.equal(result.retryable, false);
      assert.equal(result.recovery_hint, body.recovery_hint);
      assert.equal(result.rollback_status, "rolled_back");
      assert.deepEqual((result.result as any).details, body.details);
    }
  } finally { await port.close(); }
});

test("V2.3a a terminal batch export records the Integration revision and replay retains it", async () => {
  let actualRevision = 12;
  const artifact = { artifact: "artifacts/song.wav", sha256: "abc", non_silent: true };
  class ExportClient extends StdioMcpClient {
    override get discoveredTools() { return MCP_V2_TOOL_NAMES; }
    override async invokeMcpTool(name: string) {
      if (name === "music_batch") return { steps: [{ index: 0, response: artifact }] };
      assert.equal(name, "music_inspect");
      return { session_id: "project", revision: actualRevision, tracks: [] };
    }
  }
  const port = new McpCapabilityPort(new ExportClient({ command: process.execPath }));
  const input = { steps: [{ op: "music_audition_render", action: "export_wav" }] };
  const invoke = () => port.invoke({ operation: "batch", operation_id: "render", input });
  const rendered = await invoke();
  assert.equal(rendered.revision, 12);
  assert.deepEqual((rendered.result as any).steps[0].response, { ...artifact, revision: 12 });
  actualRevision++;
  assert.equal((await invoke()).revision, 12);
});

test("Sound Pack revision tracking prefers Integration and skips replay in direct and batched writes", async () => {
  let response: Record<string, unknown> = {};
  class PackClient extends StdioMcpClient {
    override async invokeMcpTool() { return response; }
  }
  const port = new McpCapabilityPort(new PackClient({ command: process.execPath }));
  const pack = { action: "pack_apply", pack_id: "folk" };
  const apply = () => port.invoke({ operation: "sound", input: pack });
  const batch = () => port.invoke({ operation: "batch", input: { steps: [
    { op: "music_sound", ...pack }, { op: "music_sound", ...pack }, { op: "music_sound", ...pack },
    { op: "music_sound", action: "pack_list" }, { op: "music_sound", ...pack },
  ] } });

  assert.equal((await apply()).revision, 1);
  response = { idempotent_replay: true };
  assert.equal((await apply()).revision, 1);
  response = { revision: 20, idempotent_replay: false };
  assert.equal((await apply()).revision, 20);
  const steps = [
    { index: 0, response: { idempotent_replay: true } },
    { index: 1, response: { idempotent_hit: true } },
    { index: 2, response: { idempotent_replay: false } },
    { index: 3, response: { packs: [] } },
    { index: 4, response: { error_code: "pack_missing" } },
  ];
  response = { steps };
  assert.equal((await batch()).revision, 21);
  response = { steps, revision: 40 };
  assert.equal((await batch()).revision, 40);
  response = { steps, revision: 39, idempotent_replay: true };
  assert.equal((await batch()).revision, 39);
  response = {};
  assert.equal((await port.invoke({ operation: "sound", input: { action: "pack_list" } })).revision, 40);
});

test("a partial handshake blocks direct and batched extensions without legacy retries", async () => {
  const seen: string[] = [];
  const client = {
    discoveredTools: ["music_inspect", "music_mix", "music_batch"],
    async invokeMcpTool(name: string) {
      seen.push(name);
      return { desktop_edit: { version: 1, mix_v025_bus_auto_v1: true }, capabilities: [] };
    },
  } as unknown as StdioMcpClient;
  const port = new McpCapabilityPort(client);
  const input = { track_id: "dry", output_bus: null };
  const direct = await port.invoke({ operation: "mix", input });
  const batch = await port.invoke({ operation: "batch", input: [{ op: "music_mix", args: input }] });
  assert.equal(direct.error_code, "mix_v025_bus_auto_v1_required");
  assert.equal(batch.error_code, direct.error_code);
  assert.deepEqual(seen, ["music_inspect"]);
});

test("real v2 port negotiates grouped mix with exactly ten tools and raw host-bound arguments", async t => {
  const workspace = await mkdtemp(join(tmpdir(), "music-agent-v2-"));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const port = new McpCapabilityPort(new StdioMcpClient({
    command: process.execPath, toolProfile: "v2",
    args: ["--import", "tsx", "packages/mcp-server/index.ts"],
    cwd: resolve(import.meta.dirname, "../../music_integration"),
    env: { PATH: "/usr/bin:/bin", ...musicEngineEnv(), WORKSPACE: workspace, HME_AUDIO_BACKEND: "dummy" },
  }));
  try {
    const tools = await port.connect();
    assert.equal(tools.length, 10);
    assert.deepEqual(new Set(tools), new Set(MCP_V2_TOOL_NAMES));
    const created = await port.invoke({ operation: "project", input: { action: "create", name: "Host" } });
    assert.equal(created.status, "succeeded");
    const mix = await port.invoke({ operation: "mix", input: { action: "mix_composite", session_id: "stale",
      groups: [{ bus_id: "pads", volume_db: -4, session_id: 9, effects: [] }] } });
    assert.equal(mix.status, "succeeded", mix.summary);
    const state = await port.invoke({ operation: "inspect_view", input: { view: "summary" } });
    assert.equal((state.result as any).mix_buses.groups[0].gain_db, -4);
  } finally {
    await port.close();
  }
});
