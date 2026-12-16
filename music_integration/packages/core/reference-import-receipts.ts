import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { IntegrationError, type Timeline } from './contracts.js';

const hashPattern = /^[a-f0-9]{64}$/u;
const receiptSchema = z.object({
  digestVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  signature: z.string().regex(hashPattern),
  tracks: z.array(z.object({ id: z.string(), digest: z.string().regex(hashPattern) }).strict()).min(1).max(64),
  timeline: z.string().regex(hashPattern).optional(),
  committedRevision: z.number().int().nonnegative().optional(),
}).strict();
export type ReferenceImportPlan = z.infer<typeof receiptSchema>;

export const referenceImportDigest = (value: string) => createHash('sha256').update(value).digest('hex');

type ImportEvent = Record<string, number | undefined>;
type ImportTrack = {
  name: string; kind: string; role?: string;
  notes?: ImportEvent[]; cc?: ImportEvent[]; pitch_bend?: ImportEvent[];
  sound_binding?: { sound_id: string; preset_id?: string; midi_channel?: number } | null;
  mix?: { gain_db?: number; volume_db?: number; pan?: number; mute?: boolean; solo?: boolean };
  clips?: unknown[]; audio_regions?: unknown[];
};
export function referenceImportTrackDigest(track: ImportTrack, submitted = false, version: 1 | 2 = 2) {
  const normalize = (value: number) => Number(value.toFixed(8));
  const rows = (events: ImportEvent[] | undefined, keys: string[], bend = false) =>
    (events ?? []).map(event => JSON.stringify(keys.map(key => {
      const value = event[key];
      if (value === undefined || !Number.isFinite(value)) return null;
      return normalize(submitted && bend && key === 'beat' ? Math.round(value * 1920) / 1920 : value);
    })));
  const binding = track.sound_binding;
  const mix = track.mix;
  const cc = rows(track.cc, ['beat', 'controller', 'value', 'channel']);
  return referenceImportDigest(JSON.stringify([
    track.name, track.kind, track.role, track.clips?.length ?? 0, track.audio_regions?.length ?? 0,
    rows(track.notes, ['start', 'length', 'pitch', 'velocity', 'channel']).sort(),
    version === 1 ? cc.sort() : cc,
    rows(track.pitch_bend, ['beat', 'value', 'channel'], true).sort(),
    ...(version === 1 ? [] : [
      binding ? [binding.sound_id, binding.preset_id, binding.midi_channel ?? 0] : null,
      [mix?.gain_db ?? mix?.volume_db ?? 0, mix?.pan ?? 0, mix?.mute ?? false, mix?.solo ?? false],
    ]),
  ]));
}

export function referenceImportTimelineDigest(timeline: Omit<Timeline, 'sample_rate'>, version: 1 | 2 = 2) {
  return referenceImportDigest(JSON.stringify([
    version === 1 ? timeline.bpm : Number(timeline.bpm.toFixed(8)), timeline.numerator, timeline.denominator,
    timeline.tempo_map?.map(point => [Number(point.beat.toFixed(8)), Number(point.bpm.toFixed(8)), point.curve ?? 'step']),
    ...(version === 1 ? [] : [(timeline.meter_map ?? []).map(point =>
      [Number(point.beat.toFixed(8)), point.numerator, point.denominator])]),
  ]));
}

export function matchImportReceipt(plan: ReferenceImportPlan, project: {
  tracks: Array<ImportTrack & { track_id: string }>; timeline: Omit<Timeline, 'sample_rate'>;
}) {
  // Unversioned receipts used sorted CC rows and no binding, mix or meter digest.
  const version = plan.digestVersion ?? 1;
  const tracks = new Map(project.tracks.map(track => [track.track_id, track]));
  const track_ids = plan.tracks.filter(({ id, digest }) => {
    const found = tracks.get(id);
    return found && referenceImportTrackDigest(found, false, version) === digest;
  }).map(({ id }) => id);
  // Another import may have since applied the very same timeline.
  const present = plan.tracks.some(({ id }) => tracks.has(id));
  const tempo_map_applied = present && !!plan.timeline && referenceImportTimelineDigest(project.timeline, version) === plan.timeline;
  const status = track_ids.length === plan.tracks.length && (!plan.timeline || tempo_map_applied)
    ? 'succeeded' : present ? 'partial' : 'failed';
  return { status, track_ids, tempo_map_applied } as const;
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
      if (path.relative(this.directory, await fs.realpath(this.directory))) throw new IntegrationError('precondition', 'reference_import_receipt_path_invalid');
      const file = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > 16384) throw new IntegrationError('precondition', 'reference_import_receipt_invalid');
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
    if (path.relative(this.directory, await fs.realpath(this.directory))) throw new IntegrationError('precondition', 'reference_import_receipt_path_invalid');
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
