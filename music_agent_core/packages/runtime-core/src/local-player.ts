import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";

export function isWorkspaceRelativePath(value: string): boolean {
  return Boolean(value.trim()) && !value.includes("\0") && !value.includes("\\") &&
    !posix.isAbsolute(value) && !win32.isAbsolute(value) && !/^[a-z]:/iu.test(value) &&
    value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export function resolveSafeWorkspaceWav(mcpWorkspace: string, workspaceArtifact: string, activeProjectRef?: string): string {
  if (!isWorkspaceRelativePath(workspaceArtifact) || extname(workspaceArtifact).toLowerCase() !== ".wav") {
    throw new Error("试听需要工作区内的相对 WAV 路径");
  }
  if (activeProjectRef !== undefined && (!isWorkspaceRelativePath(activeProjectRef) ||
    !workspaceArtifact.startsWith(activeProjectRef + "/"))) {
    throw new Error("WAV 路径超出当前工程");
  }
  const workspace = realpathSync(mcpWorkspace);
  const parts = workspaceArtifact.split("/");
  let target = workspace;
  for (const [index, part] of parts.entries()) {
    target = join(target, part);
    const stat = lstatSync(target);
    const leaf = index === parts.length - 1;
    if (stat.isSymbolicLink() || (leaf ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) {
      throw new Error("试听路径包含链接或无效的文件类型");
    }
  }
  const realTarget = realpathSync(target);
  const rel = relative(workspace, realTarget);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("WAV 路径超出工作区");
  return realTarget;
}

const players = [
  ["pw-play", []],
  ["paplay", []],
  ["ffplay", ["-nodisp", "-autoexit", "-loglevel", "quiet"]],
  ["aplay", ["-q"]],
] as const;

function executableOnPath(command: string, path: string): boolean {
  return path.split(delimiter).filter(Boolean).some((dir) => {
    try {
      const file = join(dir, command);
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

export interface LocalPlayerDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly hasCommand?: (command: string, path: string) => boolean;
  readonly spawn?: (command: string, args: string[], options: SpawnOptions) => ChildProcess;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
}

interface Playback {
  readonly child: ChildProcess;
  readonly done: Promise<void>;
  readonly startedAt: number;
  stopping: boolean;
}

export class LocalAudioPlayer {
  private readonly env: NodeJS.ProcessEnv;
  private readonly player: (typeof players)[number] | undefined;
  private readonly spawnPlayer: NonNullable<LocalPlayerDependencies["spawn"]>;
  private readonly kill: NonNullable<LocalPlayerDependencies["kill"]>;
  private readonly listeners = new Set<() => void>();
  private queue = Promise.resolve();
  private current?: Playback;
  private closed = false;
  private error?: string;

  constructor(deps: LocalPlayerDependencies = {}) {
    const env = deps.env ?? process.env;
    this.env = { PATH: env.PATH, XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, PULSE_SERVER: env.PULSE_SERVER };
    this.player = players.find(([command]) => (deps.hasCommand ?? executableOnPath)(command, env.PATH ?? "/usr/bin:/bin"));
    this.spawnPlayer = deps.spawn ?? spawn;
    this.kill = deps.kill ?? process.kill;
  }

  get status() {
    return {
      backend: this.player?.[0],
      state: !this.player ? "unavailable" as const : this.current ? "playing" as const : "idle" as const,
      elapsedSeconds: this.current ? Math.floor((Date.now() - this.current.startedAt) / 1000) : 0,
      error: this.error ?? (!this.player ? "未找到 pw-play、paplay、ffplay 或 aplay" : undefined),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  play(file: string): Promise<void> {
    return this.enqueue(async () => {
      if (this.closed) throw new Error("播放器正在关闭");
      const player = this.player;
      if (!player) throw new Error(this.status.error);
      await this.stopCurrent();
      if (this.closed) throw new Error("播放器正在关闭");
      const [command, args] = player;
      this.error = undefined;
      const child = this.spawnPlayer(command, [...args, file], { detached: true, stdio: "ignore", env: this.env });
      const done = new Promise<void>((resolve) => child.once("close", (code, signal) => {
        if (this.current?.child === child) {
          if (!this.current.stopping && (code !== 0 || signal) && !this.error) this.error = command + " 退出 (" + (signal ?? code) + ")";
          this.current = undefined;
          this.changed();
        }
        resolve();
      }));
      this.current = { child, done, startedAt: Date.now(), stopping: false };
      await new Promise<void>((resolve, reject) => {
        child.once("error", (error: Error) => {
          this.error = command + " 启动失败";
          this.changed();
          reject(error);
        });
        child.once("spawn", resolve);
      });
      this.changed();
    });
  }

  stop(): Promise<void> {
    return this.enqueue(() => this.stopCurrent());
  }

  close(): Promise<void> {
    this.closed = true;
    return this.stop();
  }

  forceKillSync(): void {
    if (this.current?.child.pid) this.signalGroup(this.current.child.pid, "SIGKILL");
  }

  private enqueue(action: () => Promise<void>): Promise<void> {
    const next = this.queue.then(action);
    this.queue = next.catch(() => {});
    return next;
  }

  private signalGroup(pid: number, signal: NodeJS.Signals): void {
    try { this.kill(-pid, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }

  private async stopCurrent(): Promise<void> {
    const playback = this.current;
    if (!playback) return;
    playback.stopping = true;
    const pid = playback.child.pid;
    if (!pid) return playback.done;
    this.signalGroup(pid, "SIGTERM");
    const timer = setTimeout(() => this.signalGroup(pid, "SIGKILL"), 500);
    try { await playback.done; }
    finally { clearTimeout(timer); }
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
