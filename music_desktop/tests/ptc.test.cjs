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
