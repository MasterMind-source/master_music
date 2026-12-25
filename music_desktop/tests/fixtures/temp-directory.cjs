const { mkdtemp, realpath, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

// macOS TMPDIR can start with /var -> /private/var. Resolve only the test
// parent so strict source checks and fault injection see the same paths as openTask.
module.exports = async function tempDirectory(prefix) {
  return mkdtemp(join(await realpath(tmpdir()), prefix));
};

module.exports.remove = directory =>
  rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
