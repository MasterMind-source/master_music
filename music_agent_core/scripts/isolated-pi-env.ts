import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertIsolatedEnvironment } from "../packages/runtime-core/src/security.ts";

/** Configure the current process before importing the isolated Pi build. */
export async function configureIsolatedPiEnvironment(isolationRoot: string): Promise<void> {
  const root = resolve(isolationRoot);
  const directories = {
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg-config"),
    XDG_DATA_HOME: join(root, "xdg-data"),
    XDG_STATE_HOME: join(root, "xdg-state"),
    XDG_CACHE_HOME: join(root, "xdg-cache"),
    PI_CODING_AGENT_DIR: join(root, "pi-agent"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "pi-sessions"),
  };
  const env = { ...process.env, ...directories, PATH: "/usr/bin:/bin" };
  assertIsolatedEnvironment(root, env);
  await Promise.all(Object.values(directories).map((directory) => mkdir(directory, { recursive: true })));
  Object.assign(process.env, env);
}
