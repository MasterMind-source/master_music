import { realpathSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';

export function gmSoundfont(): string {
  const file = [process.env.HME_TEST_SF2, process.env.HME_FLUIDR3_GM_SF2,
    '/usr/share/soundfonts/FluidR3_GM.sf2',
    '/usr/share/sounds/sf2/FluidR3_GM.sf2', '/usr/share/soundfonts/default.sf2']
    .find((candidate) => candidate && statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (!file) throw new Error('Set HME_TEST_SF2 to a GM SoundFont or install FluidR3_GM.sf2');
  return realpathSync(file);
}

// Lite's built-in GM bank has a separate setting from explicit sound registration.
export function useBuiltinGm(t: TestContext): void {
  if (process.env.HME_FLUIDR3_GM_SF2 !== undefined) return;
  process.env.HME_FLUIDR3_GM_SF2 = gmSoundfont();
  t.after(() => { delete process.env.HME_FLUIDR3_GM_SF2; });
}

// A system symlink can resolve outside the sandbox's allowed sound directories.
export async function stageGmSoundfont(workspace: string): Promise<string> {
  const file = 'test-gm.sf2';
  await copyFile(gmSoundfont(), path.join(workspace, file));
  return file;
}
