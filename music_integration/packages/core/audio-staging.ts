import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { IntegrationError } from './contracts.js';

// Two allocations of each kind. Decoder snapshots are at most 100 MiB each.
// Worker WAVs plus one Basic Pitch scratch chunk are under 56 MiB each.
const SLOT_COUNT = 2;
const retainedLeases = new Set<FileHandle>();
const localSlots = { decode: new Set<number>(), worker: new Set<number>() };

export async function audioStaging(kind: keyof typeof localSlots, signal: AbortSignal) {
  const uid = process.getuid?.();
  const linux = process.platform === 'linux' && uid !== undefined;
  const root = linux ? path.join('/tmp', `hme-amt-${uid}`) : os.tmpdir();
  if (linux) {
    await mkdir(root, { mode: 0o700 }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = await lstat(root);
    if (!info.isDirectory() || info.uid !== uid || (info.mode & 0o077)) {
      throw new IntegrationError('execution_failed', 'amt_staging_directory_unsafe');
    }
  }
  for (let slot = 0; slot < SLOT_COUNT; slot++) {
    if (signal.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
    const name = `${kind}-slot-${slot}`;
    if (!linux && localSlots[kind].has(slot)) continue;
    const lease = linux ? await open(path.join(root, name + '.lock'),
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600) : undefined;
    let retained = false;
    try {
      if (lease) {
        const info = await lease.stat();
        if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077)) {
          throw new IntegrationError('execution_failed', 'amt_staging_directory_unsafe');
        }
        // flock on an inherited descriptor locks the same open file description as the
        // parent. The lease survives helper exit and is released by the kernel on crash.
        const status = await new Promise<number | null>((resolve, reject) => {
          const helper = spawn('/usr/bin/flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', lease.fd] });
          helper.once('error', () => reject(new IntegrationError('execution_failed', 'amt_staging_lock_unavailable')));
          helper.once('close', resolve);
        });
        if (status === 1) continue;
        if (status !== 0) throw new IntegrationError('execution_failed', 'amt_staging_lock_unavailable');
      } else {
        localSlots[kind].add(slot);
      }
      const directory = linux ? path.join(root, name) : await mkdtemp(path.join(root, 'hme-' + kind + '-'));
      if (linux) {
        await rm(directory, { recursive: true, force: true });
        await mkdir(directory, { mode: 0o700 });
      }
      retained = true;
      return {
        directory, leaseFd: lease?.fd,
        async release(remove: boolean) {
          // Keep the allocation reserved if termination is unconfirmed. A surviving
          // child inherits the lease and a later owner can reclaim its stale staging.
          if (!remove) {
            if (lease) retainedLeases.add(lease);
            return;
          }
          try { await rm(directory, { recursive: true, force: true }); }
          finally {
            localSlots[kind].delete(slot);
            await lease?.close();
          }
        },
      };
    } finally {
      if (!retained) {
        if (!linux) localSlots[kind].delete(slot);
        await lease?.close();
      }
    }
  }
  throw new IntegrationError('execution_failed', 'amt_audio_staging_quota_exceeded');
}
