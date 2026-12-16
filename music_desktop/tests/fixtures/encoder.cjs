const childProcess = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");

// Use native Node children on all hosts, including Windows. Keep the real
// process options, pipes, OS termination and close events for both CJS and ESM.
module.exports = function substituteEncoder(t, executable, program) {
  const spawn = childProcess.spawn;
  const fixture = {};
  const mock = t.mock.method(childProcess, "spawn", (file, args, options) => {
    if (file !== executable) return spawn(file, args, options);
    const child = spawn(process.execPath, ["-e", program(args), "--", ...args], options);
    const invocation = { child, args, closed: false };
    child.once("close", () => { invocation.closed = true; });
    fixture.last = invocation;
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return fixture;
};
