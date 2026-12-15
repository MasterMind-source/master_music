import { constants, realpathSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export function amtCacheDirectory(key: string, configured = process.env.HME_AMT_CACHE_DIR): string {
  const root = configured || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'hme-amt', 'stems')
    : path.join(realpathSync.native('/tmp'), `hme-amt-${process.getuid!()}`, 'stems'));
  if (!path.isAbsolute(root) || !/^[a-f0-9]{64}$/.test(key)) throw Error('amt_cache_invalid');
  const directory = path.join(root, key);
  if (realpathSync.native(directory) !== directory) throw Error('amt_cache_invalid');
  return directory;
}

export async function openCachedStem(file: string) {
  if (process.platform !== 'win32') return open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  // Windows does not expose O_NOFOLLOW here. Check the path and the opened file.
  const entry = await lstat(file, { bigint: true });
  if (!entry.isFile() || entry.nlink !== 1n) throw Error('amt_cache_invalid');
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    if (entry.dev !== info.dev || entry.ino !== info.ino) throw Error('amt_cache_invalid');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
