const test = require("node:test"),
  assert = require("node:assert/strict"),
  path = require("node:path");
const resources = path.resolve(__dirname, "../build/runtime");
const run = async (
  code,
  invoke = async () => ({}),
  signal = new AbortController().signal,
) =>
  (await import("../src/ptc.ts")).runProgram(resources, code, signal, invoke);
test("isolated PTC supports chained calls and has no host environment or filesystem API", async () => {
  const names = [];
  const output = await run(
    "const s=call('list',{});const rows=[];for(const id of s.ids) if(id%2)rows.push(call('get',{id}).v);return [rows,typeof require,typeof process,typeof fetch]",
    async (name, args) => {
      names.push(name);
      return name === "list" ? { ids: [1, 2, 3] } : { v: args.id * 2 };
    },
  );
  assert.deepEqual(output, [[2, 6], "undefined", "undefined", "undefined"]);
  assert.deepEqual(names, ["list", "get", "get"]);
});
test("PTC advertises a runnable synchronous example and explains await syntax errors", async () => {
  const { programTool } = await import("../src/ptc.ts");
  const example = programTool.description.match(/^Example: (.+)$/m)?.[1];
  assert.ok(example);
  const calls = [];
  const invoke = async (name, args) => {
    calls.push([name, args]);
    return { revision: 7 };
  };
  assert.equal(await run(example, invoke), 7);
  assert.deepEqual(calls, [["music_inspect", { view: "summary" }]]);
  calls.length = 0;
  await assert.rejects(run(`${example}\nawait call("music_inspect", { view: "summary" });`, invoke),
    /SyntaxError: PTC calls are synchronous\. Use call\(name, args\) without await/);
  assert.deepEqual(calls, []);
});
test("PTC bounds computation, tool count, input and output", async () => {
  await assert.rejects(run("for(;;){}"), /interrupt/);
  let calls = 0;
  await assert.rejects(
    run("for(let i=0;i<65;i++)call('read',{})", async () => {
      calls++;
      return {};
    }),
    /call_limit/,
  );
  assert.equal(calls, 64);
  await assert.rejects(run(" ".repeat(34000)), /invalid_source/);
});
test("PTC accepts 24 KiB of serialized UTF-8 output and rejects one byte more", async () => {
  const value = await run("return '音'.repeat(8188)");
  assert.equal(Buffer.byteLength(JSON.stringify({ value })), 24576);
  await assert.rejects(run("return '音'.repeat(8188) + 'a'"), {
    message: "ptc_output_too_large: return a compact summary under 24KB",
  });
});

test("completed PTC stubs UTF-8 source at 1,500 bytes and leaves the original fingerprint intact", async () => {
  const { emptyHistory, emptyUsage } = await import("../src/context-manager.ts");
  const { archivePrefix, projectOldTurns } = await import("../src/context-optimizer.ts");
  const { PROGRAM, programSourceBytes, writeFingerprint } = await import("../src/ptc.ts");
  for (const suffix of ["", "a"]) {
    const args = { code: "/*" + "谱".repeat(498) + "*/ " + suffix };
    const size = programSourceBytes(PROGRAM, args);
    assert.equal(size, suffix ? 1500 : 1499);
    const usage = { ...emptyUsage(), input: 100, totalTokens: 100 };
    const originalCall = { type: "toolCall", id: "program", name: PROGRAM, arguments: args };
    const messages = [
      { role: "user", content: "检查", turnId: "old" },
      { role: "assistant", stopReason: "toolUse", usage, content: [
        { type: "thinking", thinking: "复核", thinkingSignature: "reasoning_content" }, originalCall,
      ], api: "openai-completions" },
      { role: "toolResult", toolCallId: "program", toolName: PROGRAM, content: JSON.stringify({
        status: "succeeded", revision: 2, steps: [{ step: 1, tool: "music_inspect", status: "succeeded" }],
      }) },
      { role: "assistant", content: "完成", stopReason: "stop" },
    ];
    const original = structuredClone(messages);
    const fingerprint = writeFingerprint(PROGRAM, args);
    const history = { ...emptyHistory(), messages };
    const projected = projectOldTurns(history).messages;
    const actual = projected[1].content[1].arguments;
    if (suffix) {
      assert.deepEqual(actual, { historical_summary: true, op: PROGRAM, status: "succeeded", revision: 2,
        source_bytes: 1500, step_count: 1, steps: [{ step: 1, tool: "music_inspect", status: "succeeded" }] });
      assert.deepEqual(projected[1].usage, emptyUsage());
      assert.notEqual(writeFingerprint(PROGRAM, actual), fingerprint);
    } else assert.deepEqual(projected, original);
    assert.equal(projected[1].content[1].id, originalCall.id);
    assert.equal(projected[2], messages[2]);
    assert.deepEqual(archivePrefix(history, projected), {});
    assert.deepEqual(messages, original);
    assert.equal(writeFingerprint(PROGRAM, args), fingerprint);
  }
});

test("completed PTC stubs the 2,048 byte cumulative boundary only when the replacement saves bytes", async () => {
  const { projectOldTurns } = await import("../src/context-optimizer.ts");
  const { isReadOnlyMusicTool, needsRecovery, projectCompletedToolTurns } = await import("../../music_agent_core/index.ts");
  const args = bytes => ({ code: "x".repeat(bytes - Buffer.byteLength('{"code":""}')) });
  const program = (id, bytes, diagnostic) => [
    { role: "assistant", stopReason: "toolUse", content: [
      { type: "toolCall", id, name: "music_program", arguments: args(bytes) },
    ] },
    { role: "toolResult", toolCallId: id, toolName: "music_program", content: JSON.stringify({
      status: "succeeded", revision: 5, steps: [
        { step: 1, tool: "music_arrange", status: "succeeded", note_diagnostics: diagnostic },
      ],
    }) },
  ];
  for (const bytes of [1023, 1024]) {
    const messages = [{ role: "user", content: "继续编配" },
      ...program("a", bytes), ...program("b", 1024, ["x".repeat(1300)]),
      { role: "assistant", content: "保留主旋律", stopReason: "stop" }];
    const original = structuredClone(messages);
    const result = projectOldTurns({ messages });
    const core = projectCompletedToolTurns(messages, {
      activeTurn: false, defaultApi: "openai-completions", isReadOnly: isReadOnlyMusicTool, needsRecovery,
    });
    assert.deepEqual(result.messages, core.messages);
    assert.equal(result.minKeep, 0);
    assert.equal(result.messages[1].content[0].arguments.historical_summary, bytes === 1024 ? true : undefined);
    assert.strictEqual(result.messages[3], messages[3]);
    assert.strictEqual(result.messages[4], messages[4]);
    assert.strictEqual(result.messages.at(-1), messages.at(-1));
    assert.deepEqual(messages, original);
  }
});
