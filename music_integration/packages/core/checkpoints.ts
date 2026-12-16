import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assertProjectSchema, IntegrationError, SessionSummary } from './contracts.js';
import type { ArrangementSpec } from './arrangement-spec.js';
import type { StyleBlueprint } from './style-engine.js';

export interface SavedArrangement {
  blueprint: StyleBlueprint;
  arrangement_spec: ArrangementSpec;
}

export interface RearrangementCheckpoint {
  tracks: Array<{ track_id: string } & Record<string, unknown>>;
  master: Record<string, unknown>;
  timeline: Record<string, unknown>;
  lead_changed: boolean;
  previous_arrangement?: SavedArrangement;
}

export interface SessionCheckpoint {
  checkpoint_id: string;
  session_id: string;
  label: string;
  created_at: string;
  revision: number;
  summary: SessionSummary;
  rearrangement?: RearrangementCheckpoint;
  native_snapshot?: string;
}

export interface CheckpointMeta {
  checkpoint_id: string;
  session_id: string;
  label: string;
  created_at: string;
  revision: number;
  track_count: number;
  total_notes: number;
}

function safeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').slice(0, 64);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new IntegrationError('invalid_input', 'invalid_checkpoint_id');
  }
  return cleaned;
}

export class CheckpointStore {
  private readonly baseDir: string;

  constructor(workspaceRoot: string) {
    this.baseDir = path.join(path.resolve(workspaceRoot), 'checkpoints');
  }

  private sessionDir(sessionId: string): string {
    return path.join(this.baseDir, safeId(sessionId));
  }

  private filePath(sessionId: string, checkpointId: string): string {
    return path.join(this.sessionDir(sessionId), `${safeId(checkpointId)}.json`);
  }

  async save(
    sessionId: string,
    summary: SessionSummary,
    opts: { checkpoint_id?: string; label?: string; rearrangement?: RearrangementCheckpoint; native_snapshot?: string } = {},
  ): Promise<CheckpointMeta> {
    assertProjectSchema(summary.schema_version);
    const dir = this.sessionDir(sessionId);
    await fs.mkdir(dir, { recursive: true });
    const checkpointId = opts.checkpoint_id ? safeId(opts.checkpoint_id) : `ckpt-${crypto.randomUUID().slice(0, 8)}`;
    const record: SessionCheckpoint = {
      checkpoint_id: checkpointId,
      session_id: sessionId,
      label: opts.label?.trim() || checkpointId,
      created_at: new Date().toISOString(),
      revision: summary.revision,
      summary,
      ...(opts.native_snapshot ? { native_snapshot: opts.native_snapshot } : {}),
      ...(opts.rearrangement ? { rearrangement: opts.rearrangement } : {}),
    };
    const fp = this.filePath(sessionId, checkpointId);
    const tmp = `${fp}.tmp.${process.pid}`;
    await fs.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, fp);
    const totalNotes = (summary.tracks ?? []).reduce((acc, t) => acc + (t.notes?.length ?? t.note_count ?? 0), 0);
    return {
      checkpoint_id: checkpointId,
      session_id: sessionId,
      label: record.label,
      created_at: record.created_at,
      revision: record.revision,
      track_count: summary.tracks?.length ?? 0,
      total_notes: totalNotes,
    };
  }

  async arrangement(sessionId: string): Promise<SavedArrangement | undefined> {
    try {
      return JSON.parse(await fs.readFile(path.join(this.sessionDir(sessionId), 'arrangement'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async setArrangement(sessionId: string, arrangement?: SavedArrangement): Promise<void> {
    const dir = this.sessionDir(sessionId);
    const file = path.join(dir, 'arrangement');
    if (!arrangement) {
      await fs.rm(file, { force: true });
      return;
    }
    await fs.mkdir(dir, { recursive: true });
    const tmp = file + '.tmp.' + crypto.randomUUID();
    try {
      await fs.writeFile(tmp, JSON.stringify(arrangement), { flag: 'wx' });
      await fs.rename(tmp, file);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async list(sessionId: string): Promise<CheckpointMeta[]> {
    const dir = this.sessionDir(sessionId);
    try {
      const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
      const out: CheckpointMeta[] = [];
      for (const f of files) {
        const raw = await fs.readFile(path.join(dir, f), 'utf8');
        const parsed = JSON.parse(raw) as SessionCheckpoint;
        assertProjectSchema(parsed.summary.schema_version);
        const totalNotes = (parsed.summary.tracks ?? []).reduce((acc, t) => acc + (t.notes?.length ?? t.note_count ?? 0), 0);
        out.push({
          checkpoint_id: parsed.checkpoint_id,
          session_id: parsed.session_id,
          label: parsed.label,
          created_at: parsed.created_at,
          revision: parsed.revision,
          track_count: parsed.summary.tracks?.length ?? 0,
          total_notes: totalNotes,
        });
      }
      return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      return [];
    }
  }

  async get(sessionId: string, checkpointId: string): Promise<SessionCheckpoint> {
    const fp = this.filePath(sessionId, checkpointId);
    try {
      const raw = await fs.readFile(fp, 'utf8');
      const checkpoint = JSON.parse(raw) as SessionCheckpoint;
      assertProjectSchema(checkpoint.summary.schema_version);
      return checkpoint;
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      throw new IntegrationError('invalid_input', 'checkpoint_not_found', false, 'list_checkpoints_and_choose_a_valid_id');
    }
  }
}
