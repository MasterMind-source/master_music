import { createOpenSoundIndexSchema, readOpenSoundIndex } from '@master-music/sound-registry';
import { z } from 'zod/v3';

export const openSoundIndexSchema = createOpenSoundIndexSchema(z);
export const loadOpenSoundIndex = (path?: string | URL) => readOpenSoundIndex(openSoundIndexSchema, path);
