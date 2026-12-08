/** Optional real provider smoke evaluation. Configure credentials only through environment variables. */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { configureIsolatedPiEnvironment } from "./isolated-pi-env.ts";
import { createRealPiSession } from "../packages/pi-core/src/real-pi.ts";
import { V2_MUSIC_TOOL_NAMES } from "../packages/pi-core/src/v2-tools-contract.ts";
import { redactSecretsAndHostPaths } from "../packages/runtime-core/src/security.ts";

const root = resolve(process.env.A07_ISOLATION_ROOT ?? join(process.cwd(), "build", "isolation", "a07-real-eval"));
await mkdir(root, { recursive: true });
await configureIsolatedPiEnvironment(root);
const configured = Boolean(process.env.A07_REAL_MODEL_PROVIDER && process.env.A07_REAL_MODEL_ID && process.env.A07_REAL_MODEL_BASE_URL && process.env.A07_REAL_MODEL_API_KEY);
const handle = await createRealPiSession(root, undefined, configured ? {
  providerId: process.env.A07_REAL_MODEL_PROVIDER,
  modelId: process.env.A07_REAL_MODEL_ID,
  baseUrl: process.env.A07_REAL_MODEL_BASE_URL,
  apiKey: process.env.A07_REAL_MODEL_API_KEY,
} : { fauxScenario: "probe" });
assert.equal(handle.probe.activeTools.length, 10);
assert.deepEqual([...handle.probe.activeTools].sort(), [...V2_MUSIC_TOOL_NAMES].sort());
let probe = handle.probe;
if (configured && process.env.A07_REAL_MODEL_RUN === "1") probe = await handle.exercise();
await handle.close();
const report = `# Real model V2 smoke evaluation\n\n- Provider configured: ${configured}\n- V2 tools: ${V2_MUSIC_TOOL_NAMES.length}\n- Model calls: ${probe.modelToolCalls.length}\n- Input tokens: ${probe.input_tokens}\n- Output tokens: ${probe.output_tokens}\n- Human evaluation: pending\n`;
const output = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1]! : join(root, "A07_multi_model_eval.md");
await mkdir(resolve(output, ".."), { recursive: true });
await writeFile(output, String(redactSecretsAndHostPaths(report)), { mode: 0o600 });
console.log(`V2_TOOLS=${V2_MUSIC_TOOL_NAMES.length}`);
console.log(`REAL_MODEL_CALLS=${probe.modelToolCalls.length}`);
