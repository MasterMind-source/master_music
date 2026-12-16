import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fstatSync, lstatSync, mkdirSync, promises as fs, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { IntegrationError } from './contracts.js';

export const MIDI_STAGING_DIRECTORY = '.midi-staging';
export const MAX_STAGED_MIDI_BYTES = 16 * 1024 * 1024;
export const stagedMidiRef = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
export interface StagedMidi { staged_ref: string; source_sha256: string }

const unsafe = () => new IntegrationError('invalid_input', 'midi_source_unsafe');
const changed = () => new IntegrationError('conflict', 'midi_source_changed');
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function identity(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) throw new IntegrationError('invalid_input', 'midi_source_not_found');
  if (!stat.isFile() || stat.nlink !== 1n) throw unsafe();
  if (!stat.size || stat.size > MAX_STAGED_MIDI_BYTES)
    throw new IntegrationError('invalid_input', 'midi_size_limit_exceeded');
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

// The existing Engine helper reads arbitrary bytes with pinned parent handles
// (openat on Unix, reparse-point rejection on Windows), including on Linux.
async function snapshot(binary: string, file: string) {
  try {
    const before = identity(file);
    const { stdout } = await promisify(execFile)(binary, ['audio-snapshot', file, String(MAX_STAGED_MIDI_BYTES)],
      { encoding: 'buffer', maxBuffer: MAX_STAGED_MIDI_BYTES, windowsHide: true });
    if (before !== identity(file)) throw changed();
    return { bytes: stdout, identity: before };
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    const detail = (error as { stderr?: Buffer }).stderr?.toString().trim();
    if (detail === 'audio_read_source_changed' || detail === 'audio_read_source_not_found') throw changed();
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new IntegrationError('unavailable', 'midi_snapshot_unavailable');
    throw unsafe();
  }
}

/** One task workspace per store. Only the trusted host can stage a selected path. */
export class MidiStagingStore {
  private readonly directory: string;
  private readonly binary: string;
  constructor(root: string, binary: string) {
    this.directory = path.resolve(root, MIDI_STAGING_DIRECTORY);
    this.binary = path.resolve(binary);
  }

  private target(ref: string, create = false) {
    if (!stagedMidiRef.test(ref)) throw new IntegrationError('invalid_input', 'invalid_staged_midi_ref');
    const root = path.dirname(this.directory);
    if (path.relative(root, realpathSync.native(root)) || !lstatSync(root).isDirectory()) throw unsafe();
    if (create) {
      try { mkdirSync(this.directory, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    const dir = lstatSync(this.directory, { throwIfNoEntry: false });
    if (!dir) throw new IntegrationError('invalid_input', 'midi_source_not_found');
    if (!dir.isDirectory() || path.relative(this.directory, realpathSync.native(this.directory)) ||
        (process.platform !== 'win32' && (dir.uid !== process.geteuid?.() || (dir.mode & 0o077) !== 0))) throw unsafe();
    return path.join(this.directory, ref + '.mid');
  }

  async stageFile(selectedPath: string): Promise<StagedMidi> {
    if (!path.isAbsolute(selectedPath) || selectedPath.split(path.sep).includes('..') ||
        !/\.midi?$/i.test(selectedPath)) throw unsafe();
    const { bytes } = await snapshot(this.binary, selectedPath);
    if (bytes.toString('latin1', 0, 4) !== 'MThd') throw new IntegrationError('invalid_input', 'midi_header_invalid');
    const staged = { staged_ref: randomUUID(), source_sha256: sha(bytes) };
    const file = this.target(staged.staged_ref, true);
    const handle = await fs.open(file, 'wx', 0o600);
    // Revalidate the private parent and the actual exclusive handle before writing any source bytes.
    const stillOwned = () => {
      const opened = fstatSync(handle.fd, { bigint: true });
      const entry = lstatSync(this.target(staged.staged_ref), { bigint: true });
      return entry.isFile() && entry.nlink === 1n && entry.dev === opened.dev && entry.ino === opened.ino;
    };
    try {
      if (!stillOwned()) throw changed();
      await handle.writeFile(bytes);
      if (!stillOwned()) throw changed();
    } catch (error) {
      try { if (stillOwned()) unlinkSync(file); } catch { /* Never remove a replacement. */ }
      throw error;
    } finally {
      await handle.close();
    }
    return staged;
  }

  private async verified(source: StagedMidi) {
    const file = this.target(source.staged_ref);
    const data = await snapshot(this.binary, file);
    this.target(source.staged_ref); // Recheck the private directory after the child exits.
    if (sha(data.bytes) !== source.source_sha256)
      throw new IntegrationError('conflict', 'expected_midi_sha256_mismatch');
    return data;
  }

  async read(source: StagedMidi) {
    return (await this.verified(source)).bytes;
  }

  /** Idempotent, scoped removal after reconciliation or explicit host cancellation. */
  async discard(source: StagedMidi) {
    try {
      const data = await this.verified(source);
      const file = this.target(source.staged_ref);
      if (identity(file) !== data.identity) throw changed();
      unlinkSync(file);
    } catch (error) {
      if (!(error instanceof IntegrationError && error.code === 'midi_source_not_found')) throw error;
    }
  }
}
