import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { IntegrationError } from './contracts.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const receiptSchema = z.object({
  signature: z.string().regex(hashPattern),
  tracks: z.array(z.object({ id: z.string(), digest: z.string().regex(hashPattern) }).strict()).min(1).max(16),
  timeline: z.string().regex(hashPattern).optional(),
  committedRevision: z.number().int().nonnegative().optional(),
}).strict();
export type ReferenceImportPlan = z.infer<typeof receiptSchema>;

export const referenceImportDigest = (value: string) => createHash('sha256').update(value).digest('hex');

type ImportEvent = Record<string, number>;
type ImportTrack = {
  name: string; kind: string; role?: string;
  notes?: ImportEvent[]; cc?: ImportEvent[]; pitch_bend?: ImportEvent[];
  clips?: unknown[]; audio_regions?: unknown[];
};
export function referenceImportTrackDigest(track: ImportTrack, submitted = false) {
  const normalize = (value: number) => Number(value.toFixed(8));
  const rows = (events: ImportEvent[] | undefined, keys: string[], bend = false) =>
    (events ?? []).map(event => JSON.stringify(keys.map(key => {
      const value = event[key];
      if (!Number.isFinite(value)) return null;
      return normalize(submitted && bend && key === 'beat' ? Math.round(value * 1920) / 1920 : value);
    }))).sort();
  return referenceImportDigest(JSON.stringify([
    track.name, track.kind, track.role, track.clips?.length ?? 0, track.audio_regions?.length ?? 0,
    rows(track.notes, ['start', 'length', 'pitch', 'velocity', 'channel']),
    rows(track.cc, ['beat', 'controller', 'value', 'channel']),
    rows(track.pitch_bend, ['beat', 'value', 'channel'], true),
  ]));
}

export function referenceImportTimelineDigest(timeline: {
  bpm: number; numerator: number; denominator: number;
  tempo_map?: Array<{ beat: number; bpm: number; curve?: string }>;
}) {
  return referenceImportDigest(JSON.stringify([
    timeline.bpm, timeline.numerator, timeline.denominator,
    timeline.tempo_map?.map(point => [Number(point.beat.toFixed(8)), Number(point.bpm.toFixed(8)), point.curve ?? 'step']),
  ]));
}

/** The pending receipt records exactly which objects may have committed, even after a transport restart. */
export class ReferenceImportReceipts {
  private readonly directory: string;
  private readonly file: string;
  constructor(root: string, projectPath: string, importId: string) {
    this.directory = path.join(root, 'reference-import-receipts');
    this.file = path.join(this.directory, referenceImportDigest(JSON.stringify([projectPath, importId])) + '.json');
  }
  async read(): Promise<ReferenceImportPlan | undefined> {
    try {
      if (await fs.realpath(this.directory) !== this.directory) throw new IntegrationError('precondition', 'reference_import_receipt_path_invalid');
      const file = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 8192) throw new IntegrationError('precondition', 'reference_import_receipt_invalid');
        return receiptSchema.parse(JSON.parse(await file.readFile('utf8')));
      } finally {
        await file.close();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  async write(plan: ReferenceImportPlan, replace: boolean) {
    await fs.mkdir(this.directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
    if (await fs.realpath(this.directory) !== this.directory) throw new IntegrationError('precondition', 'reference_import_receipt_path_invalid');
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      const file = await fs.open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(JSON.stringify(plan));
        await file.sync();
      } finally {
        await file.close();
      }
      if (replace) await fs.rename(temporary, this.file);
      else await fs.link(temporary, this.file).catch(error => {
        if (error.code === 'EEXIST') throw new IntegrationError('conflict', 'reference_import_id_already_used');
        throw error;
      });
    } finally {
      await fs.rm(temporary, { force: true });
    }
  }
  async discard() { await fs.rm(this.file, { force: true }); }
}
