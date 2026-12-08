import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { CapabilityPort, DeterministicProvider } from "../../integration-port/src/index.ts";
import { assertIsolatedEnvironment } from "../../runtime-core/src/security.ts";
import { VerticalSlice } from "../../runtime-core/src/slice.ts";
export * from "./real-pi.ts";
export { V2_MUSIC_TOOL_NAMES } from "./music-tui-runtime.ts";

export function assertPiEnvironment(isolationRoot: string, env: NodeJS.ProcessEnv = process.env): void { assertIsolatedEnvironment(isolationRoot, env); }
export async function createIsolatedSlice(isolationRoot: string, capability: CapabilityPort, provider: DeterministicProvider): Promise<VerticalSlice> {
  await mkdir(join(isolationRoot, "artifacts"), { recursive: true });
  assertPiEnvironment(isolationRoot);
  return new VerticalSlice({ sandbox: isolationRoot, capability, provider });
}
