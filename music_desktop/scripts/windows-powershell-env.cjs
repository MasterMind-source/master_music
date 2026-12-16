// Let Windows PowerShell 5.1 build its own module path instead of inheriting pwsh's.
module.exports = function windowsPowerShellEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  return env;
};
