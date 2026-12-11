import {execFile,type ChildProcess} from 'node:child_process';
import path from 'node:path';
import {promisify} from 'node:util';
import { IntegrationError } from './contracts.js';

export interface SubprocessGroup {
  child: ChildProcess;
  closed: Promise<number | null>;
  stopping?: Promise<void>;
}
function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try { process.kill(-pid, signal); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

export class SubprocessGroupRegistry {
  private readonly groups = new Set<SubprocessGroup>();
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly shutdown = new AbortController();

  run<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.shutdown.signal.aborted) return Promise.reject(new IntegrationError('execution_failed', 'audio_decode_cancelled'));
    const result = task(this.shutdown.signal);
    this.tasks.add(result);
    return result.finally(() => this.tasks.delete(result));
  }

  register(child: ChildProcess): SubprocessGroup {
    const closed = new Promise<number | null>((resolve) => child.once('close', resolve));
    const group = { child, closed };
    this.groups.add(group);
    return group;
  }

  terminate(group: SubprocessGroup): Promise<void> {
    if (!group.stopping) group.stopping = this.stopGroup(group);
    return group.stopping;
  }

  private async stopGroup({ child, closed }: SubprocessGroup): Promise<void> {
    const pid = child.pid;
    if(process.platform==='win32'){
      if(pid&&child.exitCode===null&&child.signalCode===null){
        const system=process.env.SystemRoot;if(!system)throw new IntegrationError('execution_failed','windows_system_root_missing');
        await promisify(execFile)(path.join(system,'System32','taskkill.exe'),['/PID',String(pid),'/T','/F'],{windowsHide:true,timeout:5000})
          .catch(error=>{if(child.exitCode===null&&child.signalCode===null)throw error;});
      }
      await closed;return;
    }
    if (!pid || !signalGroup(pid, 'SIGTERM')) { await closed; return; }
    const grace = AbortSignal.timeout(500);
    // A detached group's leader may exit ahead of its children.
    while (!grace.aborted && signalGroup(pid, 0)) await new Promise((resolve) => setTimeout(resolve, 20));
    if (grace.aborted) {
      signalGroup(pid, 'SIGKILL');
      await closed;
      const deadline = performance.now() + 2_000;
      while (signalGroup(pid, 0)) {
        if (performance.now() >= deadline) throw new IntegrationError('execution_failed', 'subprocess_group_exit_unconfirmed');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    await closed;
  }

  async release(group: SubprocessGroup): Promise<void> {
    if (group.stopping || (process.platform==='win32'?group.child.exitCode===null&&group.child.signalCode===null:group.child.pid && signalGroup(group.child.pid, 0))) await this.terminate(group);
    this.groups.delete(group);
  }

  async closeAll(): Promise<void> {
    this.shutdown.abort();
    await Promise.allSettled([
      ...[...this.groups].map((group) => this.terminate(group)),
      ...this.tasks,
    ]);
  }
}

