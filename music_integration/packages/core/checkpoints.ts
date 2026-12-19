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
  version?: VersionData;
}

export type VersionKind = 'manual' | 'manual-edit' | 'chat' | 'mix' | 'listen' | 'protection' | 'restore';
interface VersionData {
  kind: VersionKind;
  turnId?: string;
  messageId?: string;
  engineRevision: number;
  digest: string;
  memory: object;
  arrangement?: SavedArrangement;
}

export interface VersionEntry extends CheckpointMeta {
  kind: VersionKind | 'partial';
  turnId?: string;
  messageId?: string;
  valid: boolean;
  reason?: string;
  native?: string;
  digest?: string;
  engineRevision?: number;
  audio: string[];
  sounds: { id: string; preset: string; digest?: string }[];
}

type Indexed = VersionEntry & { stamp: string; nativeStamp?: string };

function digest(bytes: Buffer | string) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

async function stamp(file: string) {
  const info = await fs.lstat(file, { bigint: true });
  if (!info.isFile()) throw Error('invalid_checkpoint_file');
  return [info.size, info.ctimeNs, info.mtimeNs].join('/');
}

function metadata(record: SessionCheckpoint): CheckpointMeta {
  const { checkpoint_id, session_id, label, created_at, revision, summary } = record;
  const tracks = summary.tracks ?? [];
  return { checkpoint_id, session_id, label, created_at, revision, track_count: tracks.length,
    total_notes: tracks.reduce((acc, t) => acc + (t.notes?.length ?? t.note_count ?? 0), 0) };
}

export interface CheckpointMeta {
  checkpoint_id: string;
  session_id: string;
  label: string;
  created_at: string;
  revision: number;
  track_count: number;
  total_notes: number;
  valid?: boolean;
  reason?: string;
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
    opts: { checkpoint_id?: string; label?: string; rearrangement?: RearrangementCheckpoint; native_snapshot?: string; version?: VersionData } = {},
  ): Promise<CheckpointMeta> {
    assertProjectSchema(summary.schema_version);
    const dir = this.sessionDir(sessionId);
    await fs.mkdir(dir, { recursive: true });
    const checkpointId = opts.checkpoint_id ? safeId(opts.checkpoint_id) : `ckpt-${crypto.randomUUID().slice(0, 8)}`;
    if (!opts.version && /^v-[a-f0-9]{32}$/.test(checkpointId))
      throw new IntegrationError('invalid_input', 'reserved_checkpoint_id');
    const record: SessionCheckpoint = {
      checkpoint_id: checkpointId,
      session_id: sessionId,
      label: opts.label?.trim() || checkpointId,
      created_at: new Date().toISOString(),
      revision: summary.revision,
      summary,
      ...(opts.version && { version: opts.version }),
      ...(opts.native_snapshot ? { native_snapshot: opts.native_snapshot } : {}),
      ...(opts.rearrangement ? { rearrangement: opts.rearrangement } : {}),
    };
    const fp = this.filePath(sessionId, checkpointId);
    const meta = metadata(record);
    const tmp = fp + '.tmp.' + crypto.randomUUID();
    try {
      await fs.writeFile(tmp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600, flag: 'wx', flush: true });
      await fs.rename(tmp, fp);
      return meta;
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }

  /** The desktop writer has already fenced these exact on-disk bytes against the engine head.
   * Saving through a mutating MCP command here would abort the candidate being adopted. */
  async archive(projectDir: string, bytes: Buffer, summary: SessionSummary,
      label: string, version: Omit<VersionData, 'digest'>): Promise<CheckpointMeta> {
    const native = crypto.randomUUID().replaceAll('-', '');
    const file = path.join(projectDir, '.checkpoint-' + native + '.json');
    await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600, flush: true });
    try {
      return await this.save(summary.session_id, summary, { checkpoint_id: 'v-' + native, label,
        native_snapshot: native, version: { ...version, digest: digest(bytes) } });
    } catch (error) {
      await fs.rm(file, { force: true }).catch(() => {});
      throw error;
    }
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

  private async ids(sessionId: string) {
    const files = await fs.readdir(this.sessionDir(sessionId)).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    return files.filter(f => f.endsWith('.json')).map(f => f.slice(0, -5));
  }

  async list(sessionId: string): Promise<CheckpointMeta[]> {
    const out: CheckpointMeta[] = [];
    const cached = await this.readIndex(sessionId);
    for (const id of await this.ids(sessionId)) {
      try {
        const row = cached.get(id);
        if (row && row.stamp === await stamp(this.filePath(sessionId, id)) && (row.valid || row.kind === 'partial')) {
          const { checkpoint_id, session_id, label, created_at, revision, track_count, total_notes } = row;
          out.push({ checkpoint_id, session_id, label, created_at, revision, track_count, total_notes });
        } else out.push(metadata(await this.get(sessionId, id)));
      } catch {
        out.push({ checkpoint_id: id, session_id: sessionId, label: id, created_at: '', revision: 0,
          track_count: 0, total_notes: 0, valid: false, reason: '版本记录损坏或不可读' });
      }
    }
    return out.sort((a, b) => a.created_at.localeCompare(b.created_at));
  }

  async nativeProject(projectDir: string, record: SessionCheckpoint) {
    const native = record.native_snapshot;
    if (!native || !/^[a-f0-9]{32}$/i.test(native) || record.rearrangement)
      throw Error('此记录不含完整工程快照');
    const file = path.join(projectDir, '.checkpoint-' + native + '.json');
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 16 * 1024 * 1024) throw Error('工程快照不可读');
    const bytes = await fs.readFile(file);
    const hash = digest(bytes);
    const project = JSON.parse(bytes.toString('utf8'));
    assertProjectSchema(project.schema_version);
    if (project.session_id !== record.session_id || !Number.isSafeInteger(project.revision) ||
        !project.timeline || !Array.isArray(project.tracks) ||
        record.version && (record.version.digest !== hash || record.version.engineRevision !== project.revision))
      throw Error('工程快照与版本记录不符');
    return { project, hash };
  }

  private async readIndex(sessionId: string) {
    const file = path.join(this.sessionDir(sessionId), 'version-index');
    const cached = new Map<string, Indexed>();
    const raw = await fs.readFile(file, 'utf8').catch(() => '');
    for (const line of raw.split('\n')) {
      try {
        const [row, hash] = JSON.parse(line);
        if (row.session_id === sessionId && digest(JSON.stringify(row)) === hash)
          cached.set(row.checkpoint_id, row);
      } catch { /* Repair this row only. */ }
    }
    return cached;
  }

  // Derived data only. Never trust an index row for restore or use the index as
  // the inventory. Legacy snapshots and interrupted index writes self-repair.
  async versions(sessionId: string, projectDir: string): Promise<VersionEntry[]> {
    const dir = this.sessionDir(sessionId);
    const file = path.join(dir, 'version-index');
    const cached = await this.readIndex(sessionId);
    const rows: Indexed[] = [];
    const ids = await this.ids(sessionId);
    let changed = cached.size !== ids.length;
    for (const id of ids) {
      const old = cached.get(id);
      const row: Indexed = { checkpoint_id: id, session_id: sessionId, label: id, created_at: '', revision: 0,
        track_count: 0, total_notes: 0, valid: false, kind: 'manual', audio: [], sounds: [], stamp: '' };
      try {
        if (safeId(id) !== id) throw Error('invalid_checkpoint_id');
        row.stamp = await stamp(this.filePath(sessionId, id));
        const nativeStamp = (native: string) => stamp(path.join(projectDir, '.checkpoint-' + native + '.json'));
        if (old && old.stamp === row.stamp && (!old.native || old.nativeStamp === await nativeStamp(old.native).catch(() => 'missing'))) {
          rows.push(old);
          continue;
        }
        const record = await this.get(sessionId, id);
        const v = record.version;
        Object.assign(row, metadata(record), { kind: v?.kind ?? 'manual', turnId: v?.turnId, messageId: v?.messageId });
        if (!record.native_snapshot || record.rearrangement) {
          row.kind = 'partial';
          row.reason = '局部快照不含完整工程';
        } else {
          row.native = record.native_snapshot;
          row.nativeStamp = await nativeStamp(row.native).catch(() => 'missing');
          const { project, hash } = await this.nativeProject(projectDir, record);
          row.digest = hash;
          row.engineRevision = project.revision;
          const audio = new Set<string>();
          for (const track of project.tracks) {
            for (const region of track.audio_regions ?? []) {
              if (typeof region.source_path !== 'string') throw Error('invalid_audio_path');
              audio.add(region.source_path);
            }
            const b = track.sound_binding;
            if (b) {
              if (typeof b.sound_id !== 'string' || typeof b.preset_id !== 'string') throw Error('invalid_binding');
              row.sounds.push({ id: b.sound_id, preset: b.preset_id, digest: b.resource_digest });
            }
          }
          row.audio = [...audio];
          row.valid = true;
        }
      } catch {
        row.reason = '版本记录或工程快照损坏、缺失或不可读';
      }
      changed = true;
      rows.push(row);
    }
    if (changed) {
      const tmp = file + '.tmp.' + crypto.randomUUID();
      try {
        const lines = rows.map(row => JSON.stringify([row, digest(JSON.stringify(row))]));
        await fs.writeFile(tmp, lines.join('\n'), { flag: 'wx', mode: 0o600 });
        await fs.rename(tmp, file);
      } catch { await fs.rm(tmp, { force: true }).catch(() => {}); }
    }
    return rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || b.revision - a.revision);
  }

  async get(sessionId: string, checkpointId: string): Promise<SessionCheckpoint> {
    const fp = this.filePath(sessionId, checkpointId);
    try {
      if (safeId(checkpointId) !== checkpointId || !(await fs.lstat(fp)).isFile()) throw Error('invalid_checkpoint');
      const raw = await fs.readFile(fp, 'utf8');
      const checkpoint = JSON.parse(raw) as SessionCheckpoint;
      const v = checkpoint.version;
      if (v) {
        const { hash, ...memory } = v.memory as { hash?: string };
        if (hash !== digest(JSON.stringify(memory)).slice(0, 16)) throw Error('invalid_version_memory');
      }
      if (checkpoint.session_id !== sessionId || checkpoint.checkpoint_id !== checkpointId ||
          typeof checkpoint.label !== 'string' || typeof checkpoint.created_at !== 'string' ||
          !Number.isFinite(Date.parse(checkpoint.created_at)) || !Number.isSafeInteger(checkpoint.revision) ||
          checkpoint.revision !== checkpoint.summary.revision || checkpoint.summary.session_id !== sessionId ||
          !Array.isArray(checkpoint.summary.tracks) || checkpoint.summary.tracks.some(t => typeof t?.track_id !== 'string') ||
          checkpoint.native_snapshot !== undefined && !/^[a-f0-9]{32}$/i.test(checkpoint.native_snapshot) ||
          v !== undefined && (!v || !['manual', 'manual-edit', 'chat', 'mix', 'listen', 'protection', 'restore'].includes(v.kind) ||
            !v.memory || typeof v.memory !== 'object' || v.turnId !== undefined && typeof v.turnId !== 'string' ||
            v.messageId !== undefined && typeof v.messageId !== 'string')) throw Error('invalid_checkpoint');
      assertProjectSchema(checkpoint.summary.schema_version);
      return checkpoint;
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      throw new IntegrationError('invalid_input', 'checkpoint_not_found', false, 'list_checkpoints_and_choose_a_valid_id');
    }
  }
}
