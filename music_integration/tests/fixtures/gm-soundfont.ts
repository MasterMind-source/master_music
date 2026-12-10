import { realpathSync, statSync } from 'node:fs';

export function gmSoundfont(): string {
  const file = [process.env.HME_TEST_SF2, '/usr/share/soundfonts/FluidR3_GM.sf2',
    '/usr/share/sounds/sf2/FluidR3_GM.sf2', '/usr/share/soundfonts/default.sf2']
    .find((candidate) => candidate && statSync(candidate, { throwIfNoEntry: false })?.isFile());
  if (!file) throw new Error('Set HME_TEST_SF2 to a GM SoundFont or install FluidR3_GM.sf2');
  return realpathSync(file);
}
