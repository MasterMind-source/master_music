// Only JSON crosses the WASM boundary. No host object or Node global is installed in the guest.
import { parentPort, workerData } from "node:worker_threads";
import { newQuickJSAsyncWASMModuleFromVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-singlefile-cjs-release-asyncify";

async function execute(code) {
  const engine = await newQuickJSAsyncWASMModuleFromVariant(
    variant.default ?? variant,
  );
  const rt = engine.newRuntime();
  rt.setMemoryLimit(16 * 1024 * 1024);
  rt.setMaxStackSize(256 * 1024);
  let deadline = performance.now() + 1000;
  rt.setInterruptHandler(() => performance.now() > deadline);
  const vm = rt.newContext();
  try {
    const bridge = vm.newAsyncifiedFunction("dispatch", async (name, args) => {
      if (vm.typeof(name) !== "string" || vm.typeof(args) !== "string")
        throw Error("ptc_invalid_call");
      const tool = vm.getString(name),
        json = vm.getString(args);
      if (tool.length > 64 || Buffer.byteLength(json) > 65536)
        throw Error("ptc_arguments_too_large");
      const start = performance.now();
      const response = await new Promise((resolve) => {
        parentPort.once("message", resolve);
        parentPort.postMessage({ type: "call", tool, json });
      });
      deadline += performance.now() - start;
      if (response.error) throw Error(response.error);
      return vm.newString(response.json);
    });
    vm.setProp(vm.global, "__dispatch", bridge);
    bridge.dispose();
    // Compile the supplied function body exclusively inside QuickJS. Using a body parameter
    // keeps its syntax independent of the wrapper and makes return values explicit.
    const result = await vm.evalCodeAsync(
      `(() => {
      const parse = JSON.parse, stringify = JSON.stringify, dispatch = __dispatch;
      delete globalThis.__dispatch;
      const call = (name, args = {}) => parse(dispatch(name, stringify(args)));
      try {
        const value = Function("call", '"use strict";\\n' + ${JSON.stringify(code)})(call);
        if (value && typeof value.then === "function") throw Error("call is synchronous; return JSON");
        return stringify({value: value === undefined ? null : value});
      } catch (e) {
        const hint = e instanceof SyntaxError
          ? "SyntaxError: PTC calls are synchronous. Use call(name, args) without await and return JSON. "
          : "";
        return stringify({error: (hint + String(e?.message ?? e)).slice(0, 300)});
      }
    })()`,
      "music-program.js",
      { type: "global" },
    );
    if (result.error) {
      result.error.dispose();
      throw Error("ptc_execution_interrupted_or_invalid");
    }
    try {
      if (vm.typeof(result.value) !== "string")
        throw Error("ptc_invalid_output");
      const output = vm.getString(result.value);
      if (Buffer.byteLength(output) > 24576)
        throw Error("ptc_output_too_large: return a compact summary under 24KB");
      return JSON.parse(output);
    } finally {
      result.value.dispose();
    }
  } finally {
    vm.dispose();
    rt.dispose();
  }
}
try {
  parentPort.postMessage({ type: "done", ...(await execute(workerData.code)) });
} catch (e) {
  parentPort.postMessage({
    type: "done",
    error: String(e.message).slice(0, 300),
  });
}
