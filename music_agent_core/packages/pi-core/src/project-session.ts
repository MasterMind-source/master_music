import { randomUUID } from "node:crypto";
import type { CapabilityPort } from "../../integration-port/src/index.ts";
import { isWorkspaceRelativePath } from "../../runtime-core/src/local-player.ts";
import { V2_OP_MAP } from "./pi-session-bridge.ts";
import { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import type { CandidateVocalLocks } from "./lock-guard.ts";
import { createMusicToolExecutor } from "./tool-executor.ts";

type Executor = ReturnType<typeof createMusicToolExecutor>;
/** One handle per task, sharing that task's executor with the model and slash commands. */
export function createProjectSession(
  port: CapabilityPort,
  execute: Executor,
  signal?: AbortSignal,
) {
  const lifetime = new AbortController();
  const active = signal
    ? AbortSignal.any([signal, lifetime.signal])
    : lifetime.signal;
  async function invoke(
    tool: string,
    operationId: string,
    input: Record<string, unknown>,
    expectedRevision?: number,
    signal?: AbortSignal,
  ) {
    const requestSignal = signal ? AbortSignal.any([signal, active]) : active;
    requestSignal.throwIfAborted();
    if (!Object.hasOwn(V2_OP_MAP, tool)) throw new Error("unknown_music_tool");
    const operation = V2_OP_MAP[tool as keyof typeof V2_OP_MAP];
    const result = await execute(
      tool,
      input,
      {
        operation,
        operation_id: operationId,
        input,
        expected_revision: expectedRevision,
      },
      (request) => {
        requestSignal.throwIfAborted();
        return port.invoke(request, requestSignal);
      },
    );
    requestSignal.throwIfAborted();
    return result;
  }
  const call = (
    name: string,
    input: Record<string, unknown>,
    revision?: number,
  ) => invoke(name, randomUUID(), input, revision);
  return {
    invoke,
    beginTurn: execute.beginTurn,
    dispose: () => lifetime.abort(),
    open(projectRef: string) {
      if (!isWorkspaceRelativePath(projectRef))
        throw new Error("invalid_project_ref");
      return call("music_project", { action: "open", project_ref: projectRef });
    },
    create: (name: string) => call("music_project", { action: "create", name }),
    tracks: () =>
      call("music_inspect", { view: "summary", include_notes: false }),
    gain: (track_id: string, volume_db: number, revision: number) =>
      call("music_mix", { action: "update", track_id, volume_db }, revision),
    close: () => call("music_project", { action: "close" }),
  };
}

/** One executor and read cache per candidate. The host supplies a scoped port,
 * including for the executor's own readbacks. No persistence callbacks here. */
export function createCandidateSession(port: CapabilityPort, main: MusicInvariantsMemory, mixOnly = false) {
  const memory = MusicInvariantsMemory.fromSnapshot(main.snapshot());
  memory.clearVocalState();
  const vocalLocks: CandidateVocalLocks = { staged: new Map() };
  const execute = createMusicToolExecutor(memory, undefined, undefined, { authoritativeIds: true, candidate: true, mixOnly, vocalLocks });
  return { memory, session: createProjectSession(port, execute), vocalLocks };
}
