// Simulate a desktop host which disappears without closing its MCP connection.
const path = require("node:path");
const resources = path.resolve(__dirname, "../../build/runtime");
(async () => {
  const { openTask } = await import("../../build/runtime/session.mjs");
  const task = await openTask(process.argv[2], resources, process.execPath);
  const created = await task.add("断点旋律", "gm.piano");
  await task.appendNote(created.addedTrack, 63, 8, 1, 90, created.revision);
  const { clips } = await task.clips(created.addedTrack);
  process.send({ track: created.addedTrack, clips });
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
