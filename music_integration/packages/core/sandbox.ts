import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync,
  promises as fs, realpathSync, renameSync, statSync,
} from 'node:fs';
import path from 'node:path';
import { IntegrationError } from './contracts.js';
import { MIDI_STAGING_DIRECTORY, MidiStagingStore } from './midi-staging.js';
import { MAX_TRANSCRIPTION_MIDI_BYTES } from './audio-transcriber.js';

export interface WavMeta {
  sample_rate: number;
  channels: number;
  frames: number;
  duration_seconds: number;
  sha256: string;
  non_silent: boolean;
  peak: number;
  rms: number;
}

const DEFAULT_ALLOWED_SOUND_DIRS = ['/usr/share/soundfonts', '/usr/local/share/soundfonts'];
const PROJECT_REF_PATTERN = /^projects\/[a-zA-Z0-9._-]+$/u;

function unsafeProjectRef(): IntegrationError {
  return new IntegrationError('invalid_input', 'project_ref_unsafe', false, 'use_a_valid_project_ref');
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function getAllowedSoundDirs(): string[] {
  const raw = process.env.HME_ALLOWED_SOUND_DIRS;
  if (raw !== undefined) {
    return raw
      .split(path.delimiter)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => path.resolve(s));
  }
  return DEFAULT_ALLOWED_SOUND_DIRS.map((s) => path.resolve(s));
}

export interface AudioRoot { alias: string; realRoot: string }
export type AudioSnapshotSource =
  | { kind: 'artifact'; sessionId: string; artifact: string }
  | { kind: 'reference'; referencePath: string };
export interface AuthorizedAudioSnapshot { bytes: Buffer; sha256: string; extension: string; source_ref: string }

export interface TranscriptionScope {
  readonly kind: 'workspace' | 'project';
  readonly directory: string;
  readonly device: bigint;
  readonly inode: bigint;
}

const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const unsafeTranscriptionDirectory = () => new IntegrationError('invalid_input', 'transcription_directory_unsafe');

export function validateTranscriptionFileName(fileName: string): void {
  if (typeof fileName !== 'string' || !/^[a-zA-Z0-9._-]{1,64}\.mid$/.test(fileName) ||
      fileName.includes('..') || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(fileName)) {
    throw new IntegrationError('invalid_input', 'transcription_filename_invalid');
  }
}

function requirePrivateDirectory(fd: number): void {
  const info = fstatSync(fd);
  // Entries in the workspace and below are writable only by the service owner.
  if (info.uid !== process.geteuid?.() || (info.mode & 0o022) !== 0) throw unsafeTranscriptionDirectory();
}

function resolveRealRoot(dir: string): string {
  try {
    return existsSync(dir) ? realpathSync(dir) : path.resolve(dir);
  } catch {
    return path.resolve(dir);
  }
}

function isWithinDir(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

export class Sandbox {
  readonly root: string;
  private sessions = new Map<string, string>();
  private readonly rootRegex: RegExp;
  private readonly audioDirectories: string[];

  constructor(root: string, private readonly audioSnapshotBinary?: string) {
    this.root = path.resolve(root);
    this.audioDirectories = (process.env.HME_ALLOWED_AUDIO_DIRS ?? '').split(path.delimiter).flatMap((entry) => {
      const directory = entry.trim();
      if (!path.isAbsolute(directory)) return [];
      try { return [realpathSync(directory)]; }
      catch { return []; }
    });
    this.rootRegex = new RegExp(`${escapeRegex(this.root)}[^\\s"']*`, 'g');
  }

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true });
  }

  sessionPath(sessionId: string): string {
    const p = this.sessions.get(sessionId);
    if (!p) {
      throw new IntegrationError('precondition', 'session_unknown', false, 'create_or_open_a_project');
    }
    return p;
  }

  register(sessionId: string, projectPath: string): string {
    const p = path.resolve(projectPath);
    if (!p.startsWith(this.root + path.sep)) {
      throw new IntegrationError('invalid_input', 'project_outside_workspace');
    }
    this.sessions.set(sessionId, p);
    return p;
  }

  projectRef(projectPath: string): string {
    if (typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) {
      throw unsafeProjectRef();
    }
    const projectsDir = path.join(this.root, 'projects');
    const resolved = path.resolve(projectPath);
    const ref = `projects/${path.basename(resolved)}`;
    if (path.dirname(resolved) !== projectsDir || ref.includes('..') || !PROJECT_REF_PATTERN.test(ref)) {
      throw unsafeProjectRef();
    }
    return ref;
  }

  safeProjectRef(ref: string): string {
    if (
      typeof ref !== 'string' ||
      !ref ||
      path.isAbsolute(ref) ||
      ref.includes('\0') ||
      ref.includes('..') ||
      ref.includes('\\') ||
      !PROJECT_REF_PATTERN.test(ref)
    ) {
      throw unsafeProjectRef();
    }

    const full = path.resolve(this.root, ref);
    const projectsDir = path.join(this.root, 'projects');
    if (path.dirname(full) !== projectsDir) {
      throw unsafeProjectRef();
    }

    try {
      // lstat reports a link itself, so a linked directory fails isDirectory().
      if (!lstatSync(projectsDir).isDirectory() || !lstatSync(full).isDirectory()) {
        throw unsafeProjectRef();
      }
      const realProjects = realpathSync(projectsDir);
      const realFull = realpathSync(full);
      if (path.dirname(realFull) !== realProjects) {
        throw unsafeProjectRef();
      }
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        throw new IntegrationError('precondition', 'project_ref_not_found', false, 'create_or_select_existing_project');
      }
      if (code === 'ELOOP') throw unsafeProjectRef();
      throw error;
    }
    return full;
  }

  workspaceRelative(absPath: string): string {
    if (typeof absPath !== 'string' || !path.isAbsolute(absPath) || absPath.includes('\0')) {
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe', false, 'use_a_relative_workspace_path');
    }
    const resolved = path.resolve(absPath);
    const relative = path.relative(this.root, resolved);
    if (relative === '' || !isWithinDir(resolved, this.root)) {
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe', false, 'use_a_relative_workspace_path');
    }
    return relative.split(path.sep).join('/');
  }

  midiStaging(): MidiStagingStore {
    if (!this.audioSnapshotBinary) throw new IntegrationError('unavailable', 'midi_snapshot_unavailable');
    return new MidiStagingStore(this.root, this.audioSnapshotBinary);
  }

  async readAuthorizedTranscriptionMidi(relPath: string, expectedSha256?: string, maxBytes = MAX_TRANSCRIPTION_MIDI_BYTES): Promise<Buffer> {
    if (typeof relPath !== 'string' || !/^transcriptions\/[a-zA-Z0-9._-]{1,64}\.mid$/.test(relPath)) {
      throw new IntegrationError('invalid_input', 'transcription_path_unsafe');
    }
    const fileName = relPath.slice('transcriptions/'.length);
    validateTranscriptionFileName(fileName);
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_TRANSCRIPTION_MIDI_BYTES) {
      throw new IntegrationError('invalid_input', 'transcription_size_limit_invalid');
    }
    if (expectedSha256 !== undefined && !/^[0-9a-f]{64}$/i.test(expectedSha256)) {
      throw new IntegrationError('invalid_input', 'expected_midi_sha256_invalid');
    }
    let rootFd: number | undefined;
    let directoryFd: number | undefined;
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      rootFd = openSync(this.root, directoryFlags);
      directoryFd = openSync(`/proc/self/fd/${rootFd}/transcriptions`, directoryFlags);
      closeSync(rootFd); rootFd = undefined;
      requirePrivateDirectory(directoryFd);
      file = await fs.open(`/proc/self/fd/${directoryFd}/${fileName}`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      closeSync(directoryFd); directoryFd = undefined;
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(maxBytes)) {
        throw new IntegrationError('invalid_input', 'transcription_file_unsafe');
      }
      const data = Buffer.allocUnsafe(Number(before.size));
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, Math.min(256 * 1024, data.length - offset), offset);
        if (!bytesRead) throw new IntegrationError('invalid_input', 'transcription_file_changed');
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size || after.mtimeNs !== before.mtimeNs) {
        throw new IntegrationError('invalid_input', 'transcription_file_changed');
      }
      if (expectedSha256 && createHash('sha256').update(data).digest('hex') !== expectedSha256.toLowerCase()) {
        throw new IntegrationError('conflict', 'expected_midi_sha256_mismatch');
      }
      return data;
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') throw new IntegrationError('invalid_input', 'transcription_file_not_found');
      if (code === 'ELOOP' || code === 'EACCES') throw new IntegrationError('invalid_input', 'transcription_file_unsafe');
      throw error;
    } finally {
      if (file) await file.close().catch(() => {});
      if (directoryFd !== undefined) closeSync(directoryFd);
      if (rootFd !== undefined) closeSync(rootFd);
    }
  }

  unregister(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  // Media remains readable for import and analysis, even without an open project.
  safeOutput(relative: string, sessionId?: string): string {
    const output = sessionId === undefined ? this.safeWorkspaceFile(relative) : this.safeArtifact(sessionId, relative);
    if (path.relative(this.root, output).split(/[\\/]/).some(part => /^media[. ]*$/i.test(part))) {
      throw new IntegrationError('invalid_input', 'invalid_protected_output', false, 'choose_an_output_outside_media');
    }
    return output;
  }

  safeArtifact(sessionId: string, artifact: string): string {
    if (
      typeof artifact !== 'string' ||
      !artifact ||
      path.isAbsolute(artifact) ||
      artifact.split(/[\\/]/).includes('..') ||
      artifact.includes('\0')
    ) {
      throw new IntegrationError('invalid_input', 'artifact_path_unsafe', false, 'use_a_relative_artifact_path');
    }
    const base = this.sessionPath(sessionId);
    const full = path.resolve(base, artifact);
    if (!isWithinDir(full, base)) {
      throw new IntegrationError('invalid_input', 'artifact_path_unsafe');
    }
    const rel = path.relative(base, full);
    let cur = base;
    for (const seg of rel.split(path.sep).slice(0, -1)) {
      cur = path.join(cur, seg);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
          throw new IntegrationError('invalid_input', 'artifact_link_unsafe');
        }
      } catch (e) {
        if (e instanceof IntegrationError) throw e;
      }
    }
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || st.nlink > 1) {
        throw new IntegrationError('invalid_input', 'artifact_link_unsafe');
      }
    } catch (e) {
      if (e instanceof IntegrationError) throw e;
    }
    return full;
  }

  safeWorkspaceFile(relPath: string): string {
    if (
      typeof relPath !== 'string' ||
      !relPath ||
      path.isAbsolute(relPath) ||
      relPath.split(/[\\/]/).includes('..') ||
      relPath.includes('\0')
    ) {
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe', false, 'use_a_relative_workspace_path');
    }
    const base = this.root;
    const full = path.resolve(base, relPath);
    if (!isWithinDir(full, base) || isWithinDir(full, path.join(base, MIDI_STAGING_DIRECTORY))) {
      throw new IntegrationError('invalid_input', 'workspace_path_unsafe');
    }
    const rel = path.relative(base, full);
    let cur = base;
    for (const seg of rel.split(path.sep).slice(0, -1)) {
      if (!seg || seg === '.') continue;
      cur = path.join(cur, seg);
      try {
        const st = lstatSync(cur);
        if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
          throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
        }
      } catch (e) {
        if (e instanceof IntegrationError) throw e;
      }
    }
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink() || (st.isFile() && st.nlink > 1)) {
        throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
      }
    } catch (e) {
      if (e instanceof IntegrationError) throw e;
    }
    return full;
  }

  allowedPackRoots(): string[] {
    return [...new Set([this.root, ...getAllowedSoundDirs()].flatMap((dir) => {
      try {
        return statSync(dir).isDirectory() ? [realpathSync(dir)] : [];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    }))];
  }

  allowedAudioRoots(): AudioRoot[] {
    const roots: AudioRoot[] = [];
    const workspace = resolveRealRoot(this.root);
    const projects = path.join(workspace, 'projects');
    const realProjects = resolveRealRoot(projects);
    const workspaceRefs = path.join(this.root, 'references');
    try {
      if (realpathSync(workspaceRefs) === workspaceRefs && lstatSync(workspaceRefs).isDirectory()) {
        roots.push({ alias: 'workspace_refs', realRoot: workspaceRefs });
      }
    } catch { /* an absent dedicated reference directory grants no access */ }

    let index = 0;
    for (const realRoot of this.audioDirectories) {
      try {
        if (realpathSync(realRoot) !== realRoot) continue;
        const overlapsProjects = [projects, realProjects].some((dir) =>
          isWithinDir(realRoot, dir) || isWithinDir(dir, realRoot));
        if (!overlapsProjects && realRoot !== workspace && !isWithinDir(workspace, realRoot) &&
            statSync(realRoot).isDirectory() && !roots.some((root) => root.realRoot === realRoot)) {
          roots.push({ alias: `audio_${index++}`, realRoot });
        }
      } catch { /* nonexistent roots are ignored */ }
    }
    return roots;
  }

  async readAuthorizedAudioSnapshot(
    source: AudioSnapshotSource, maxBytes = 100 * 1024 * 1024, signal?: AbortSignal,
  ): Promise<AuthorizedAudioSnapshot> {
    const unsafe = () => new IntegrationError('invalid_input', 'audio_read_source_unsafe');
    const unauthorized = () => new IntegrationError('invalid_input', 'audio_read_source_unauthorized');
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > 100 * 1024 * 1024) {
      throw new IntegrationError('invalid_input', 'audio_read_size_limit_exceeded');
    }
    const input = source.kind === 'artifact' ? source.artifact : source.referencePath;
    if (typeof input !== 'string' || !input || input.includes('\0') || input.includes('\\') ||
        input.split('/').some((part) => part === '..' || part === '.')) throw unsafe();

    // Capture the session and open its file before the first await.
    let target: string;
    let label: string;
    if (source.kind === 'artifact') {
      if (path.isAbsolute(input) || input.split('/').some((part) => !part)) throw unsafe();
      target = path.join(this.sessionPath(source.sessionId), input);
      label = 'artifact';
    } else {
      const roots = this.allowedAudioRoots();
      if (input.startsWith('ref://')) {
        const [alias, ...segments] = input.slice(6).split('/');
        const root = roots.find((entry) => entry.alias === alias);
        if (!root) throw unauthorized();
        if (!segments.length || segments.some((segment) => !segment)) throw unsafe();
        target = path.join(root.realRoot, ...segments);
        label = root.alias;
      } else {
        if (!path.isAbsolute(input) || input.endsWith('/')) throw unsafe();
        target = path.resolve(input);
        const root = roots.find((entry) => target !== entry.realRoot && isWithinDir(target, entry.realRoot));
        if (!root) throw unauthorized();
        label = root.alias;
      }
    }

    const basename = path.basename(target);
    const extension = path.extname(basename).toLowerCase();
    const display = basename.replace(/[\p{Cc}\p{Cf}]/gu, '');
    const source_ref = `${label}:${display}`.slice(0, 80);
    if (process.platform === 'win32' || process.platform === 'darwin') {
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
      if (!this.audioSnapshotBinary) throw unsafe();
      let bytes: Buffer;
      try {
        const { stdout } = await promisify(execFile)(this.audioSnapshotBinary,
          ['audio-snapshot', target, String(maxBytes)], {
            // execFile applies maxBuffer to stderr too. Keep the native error code intact for tiny limits.
            encoding: 'buffer', maxBuffer: Math.max(64, maxBytes), signal, windowsHide: true,
          });
        bytes = stdout;
      } catch (error) {
        if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
        const detail = (error as { stderr?: Buffer }).stderr?.toString().trim();
        if (detail === 'audio_read_source_not_found' || detail === 'audio_read_source_changed' ||
            detail === 'audio_read_size_limit_exceeded') throw new IntegrationError('invalid_input', detail);
        throw unsafe();
      }
      if (bytes.length > maxBytes) throw new IntegrationError('invalid_input', 'audio_read_size_limit_exceeded');
      return { bytes, sha256: createHash('sha256').update(bytes).digest('hex'), extension, source_ref };
    }

    const segments = target.split('/').slice(1);
    let dirFd: number | undefined;
    let file: Awaited<ReturnType<typeof fs.open>> | undefined;
    try {
      // Walk trusted root ancestors too, so replacing one with a link cannot redirect
      // the root open. O_NONBLOCK lets fstat reject FIFOs without waiting for a writer.
      dirFd = openSync('/', directoryFlags);
      for (const segment of segments.slice(0, -1)) {
        const next = openSync(`/proc/self/fd/${dirFd}/${segment}`, directoryFlags);
        closeSync(dirFd);
        dirFd = next;
      }
      file = await fs.open(`/proc/self/fd/${dirFd}/${segments.at(-1)!}`,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      closeSync(dirFd);
      dirFd = undefined;
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
      const info = await file.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n) throw unsafe();
      if (info.size <= 0n || info.size > maxBytes) {
        throw new IntegrationError('invalid_input', 'audio_read_size_limit_exceeded');
      }
      const bytes = Buffer.allocUnsafe(Number(info.size));
      const hash = createHash('sha256');
      let offset = 0;
      while (offset < bytes.length) {
        if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_read_cancelled');
        const { bytesRead } = await file.read(bytes, offset, Math.min(1024 * 1024, bytes.length - offset), offset);
        if (!bytesRead) throw new IntegrationError('invalid_input', 'audio_read_source_changed');
        hash.update(bytes.subarray(offset, offset + bytesRead));
        offset += bytesRead;
      }
      const after = await file.stat({ bigint: true });
      if (after.size > maxBytes) throw new IntegrationError('invalid_input', 'audio_read_size_limit_exceeded');
      if (after.size !== info.size || after.mtimeNs !== info.mtimeNs || after.ctimeNs !== info.ctimeNs || after.nlink !== 1n) {
        throw new IntegrationError('invalid_input', 'audio_read_source_changed');
      }

      return { bytes, sha256: hash.digest('hex'), extension, source_ref };
    } catch (error) {
      if (error instanceof IntegrationError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') throw new IntegrationError('invalid_input', 'audio_read_source_not_found');
      throw unsafe();
    } finally {
      if (dirFd !== undefined) closeSync(dirFd);
      await file?.close();
    }
  }

  private openTranscriptionBase(directory: string): number {
    if (!isWithinDir(directory, this.root)) throw unsafeTranscriptionDirectory();
    let fd = openSync('/', directoryFlags);
    try {
      let current = '/';
      for (const segment of directory.split('/').filter(Boolean)) {
        const next = openSync(`/proc/self/fd/${fd}/${segment}`, directoryFlags);
        closeSync(fd);
        fd = next;
        current = path.join(current, segment);
        if (isWithinDir(current, this.root)) requirePrivateDirectory(fd);
      }
      return fd;
    } catch (error) {
      closeSync(fd);
      if (error instanceof IntegrationError) throw error;
      throw unsafeTranscriptionDirectory();
    }
  }

  captureTranscriptionScope(source: AudioSnapshotSource): TranscriptionScope {
    const directory = source.kind === 'artifact' ? this.sessionPath(source.sessionId) : this.root;
    const fd = this.openTranscriptionBase(directory);
    try {
      const info = fstatSync(fd, { bigint: true });
      return { kind: source.kind === 'artifact' ? 'project' : 'workspace', directory, device: info.dev, inode: info.ino };
    } finally {
      closeSync(fd);
    }
  }

  async publishTranscriptionMidi({ scope, fileName, bytes, overwrite, signal, soundRegistry }: {
    scope: TranscriptionScope; fileName: string; bytes: Buffer; overwrite: boolean; signal?: AbortSignal; soundRegistry?: string;
  }): Promise<{ artifact: string; workspace_artifact: string; sha256: string; bytes: number }> {
    validateTranscriptionFileName(fileName);
    if (!Buffer.isBuffer(bytes) || bytes.length < 14 || bytes.length > MAX_TRANSCRIPTION_MIDI_BYTES ||
        bytes.toString('ascii', 0, 4) !== 'MThd' || bytes.readUInt16BE(8) !== 1) {
      throw new IntegrationError('invalid_input', 'transcription_midi_invalid');
    }
    const checkAbort = () => {
      if (signal?.aborted) throw new IntegrationError('execution_failed', 'audio_transcription_cancelled');
    };
    checkAbort();
    const baseFd = this.openTranscriptionBase(scope.directory);
    let outputFd: number | undefined;
    try {
      const info = fstatSync(baseFd, { bigint: true });
      if (info.dev !== scope.device || info.ino !== scope.inode) throw unsafeTranscriptionDirectory();
      const folder = scope.kind === 'project' ? 'artifacts' : 'transcriptions';
      const absoluteOutputDir = path.join(scope.directory, folder);
      const absoluteOutput = path.join(absoluteOutputDir, fileName);
      if (soundRegistry && [path.resolve(soundRegistry), resolveRealRoot(soundRegistry)].includes(absoluteOutput)) {
        throw new IntegrationError('invalid_input', 'transcription_artifact_unsafe');
      }
      const parentRef = `/proc/self/fd/${baseFd}/${folder}`;
      try {
        try {
          outputFd = openSync(parentRef, directoryFlags);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          try {
            mkdirSync(parentRef, { mode: 0o700 });
          } catch (mkdirError) {
            if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError;
          }
          outputFd = openSync(parentRef, directoryFlags);
        }
        requirePrivateDirectory(outputFd);
      } catch {
        throw unsafeTranscriptionDirectory();
      }
      const directoryRef = `/proc/self/fd/${outputFd}`;
      const target = path.join(directoryRef, fileName);
      const staging = path.join(directoryRef, `.transcription.${randomUUID()}.tmp`);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const file = await fs.open(staging, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        try {
          await file.writeFile(bytes);
        } finally {
          await file.close();
        }
        // Check visibility and commit against the same pinned, service-owned directory.
        if (realpathSync(directoryRef) !== absoluteOutputDir) throw unsafeTranscriptionDirectory();
        checkAbort();
        if (overwrite) {
          const existing = lstatSync(target, { throwIfNoEntry: false });
          if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.uid !== process.geteuid?.())) {
            throw new IntegrationError('invalid_input', 'transcription_artifact_unsafe');
          }
          // Keep the target check and replacement in the same turn for in-process writers.
          renameSync(staging, target);
        } else {
          try {
            linkSync(staging, target);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
              throw new IntegrationError('conflict', 'artifact_already_exists');
            }
            throw error;
          }
        }
      } finally {
        await fs.rm(staging, { force: true });
      }
      return {
        artifact: path.join(folder, fileName),
        workspace_artifact: this.workspaceRelative(absoluteOutput), sha256, bytes: bytes.length,
      };
    } finally {
      if (outputFd !== undefined) closeSync(outputFd);
      closeSync(baseFd);
    }
  }

  async checkPackInput(candidate: string, roots: string[]) {
    const target = path.resolve(candidate);
    if (!roots.some((root) => isWithinDir(target, root))) {
      throw new IntegrationError('invalid_input', 'sound_path_outside_allowed_dirs');
    }
    const root = path.parse(candidate).root;
    let current = root;
    for (const segment of candidate.slice(root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      if ((await fs.lstat(current)).isSymbolicLink()) {
        throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
      }
    }
    if (await fs.realpath(target) !== target) {
      throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
    }
    return fs.stat(target);
  }

  async publishPackArtifact(relative: string, registry: string, contents: () => Promise<string>): Promise<string> {
    const output = this.safeOutput(relative);
    const base = realpathSync(this.root);
    const canonical = path.resolve(base, path.relative(this.root, output));
    const registryPaths = [path.resolve(registry), resolveRealRoot(registry)];
    const reserved = (segment: string) => ['project.mproj.json', 'project.before-clips.json', 'sound_registry.json', 'sound_packs.json']
      .includes(segment) || segment.endsWith('.lock');
    if (output === this.root || isWithinDir(output, path.join(this.root, 'projects')) ||
        [...this.sessions.values()].some((project) => isWithinDir(output, project)) ||
        path.relative(this.root, output).split(path.sep).some(reserved) ||
        registryPaths.some((registryPath) => {
          const protectedFiles = [registryPath, `${registryPath}.lock`,
            path.join(path.dirname(registryPath), 'sound_packs.json')];
          return protectedFiles.some((file) => isWithinDir(output, file) || isWithinDir(canonical, file));
        })) {
      throw new IntegrationError('invalid_input', 'invalid_protected_output');
    }

    const parent = path.dirname(canonical);
    for (let candidate = parent; isWithinDir(candidate, base); candidate = path.dirname(candidate)) {
      if (existsSync(path.join(candidate, 'project.mproj.json'))) {
        throw new IntegrationError('invalid_input', 'invalid_protected_output');
      }
      if (candidate === base) break;
    }
    const directory = await fs.open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      // Pin the validated directory throughout publication and create the final name exclusively.
      const directoryRef = `/proc/self/fd/${directory.fd}`;
      if (await fs.realpath(directoryRef) !== parent) {
        throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
      }
      const target = path.join(directoryRef, path.basename(output));
      const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (existing) throw new IntegrationError('conflict', 'artifact_already_exists');
      const data = await contents();
      if (await fs.realpath(directoryRef) !== parent) {
        throw new IntegrationError('invalid_input', 'workspace_link_unsafe');
      }
      const staging = path.join(directoryRef, `.pack-${randomUUID()}.tmp`);
      const file = await fs.open(staging, 'wx', 0o600);
      try {
        await file.writeFile(data);
        await fs.link(staging, target).catch((error: NodeJS.ErrnoException) => {
          if (error.code === 'EEXIST') throw new IntegrationError('conflict', 'artifact_already_exists');
          throw error;
        });
      } finally {
        await file.close();
        await fs.unlink(staging);
      }
      return path.relative(this.root, output);
    } finally {
      await directory.close();
    }
  }

  /**
   * Resolve a sound asset or scan directory path safely:
   * - Relative paths must remain strictly inside the workspace (no symlinks/traversal).
   * - Absolute paths are allowed ONLY inside HME_ALLOWED_SOUND_DIRS (default read-only
   *   system soundfont directories) and verified via realpath to block symlink escapes.
   */
  safeSoundPath(rawPath: string): string {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
      throw new IntegrationError('invalid_input', 'sound_path_unsafe', false, 'use_a_relative_workspace_or_allowed_sound_dir_path');
    }
    const trimmed = rawPath.trim();
    if (!path.isAbsolute(trimmed)) {
      return this.safeWorkspaceFile(trimmed);
    }

    const resolved = path.resolve(trimmed);
    const allowedRoots = getAllowedSoundDirs().map(resolveRealRoot);

    // Check realpath on the target if it exists, or on its deepest existing ancestor otherwise.
    let realCandidate = resolved;
    if (existsSync(resolved)) {
      try {
        realCandidate = realpathSync(resolved);
      } catch {
        throw new IntegrationError('invalid_input', 'sound_path_outside_allowed_dirs', false, 'use_workspace_relative_or_allowed_sound_dir');
      }
    } else {
      let ancestor = path.dirname(resolved);
      while (ancestor !== path.dirname(ancestor) && !existsSync(ancestor)) {
        ancestor = path.dirname(ancestor);
      }
      try {
        const realAncestor = existsSync(ancestor) ? realpathSync(ancestor) : ancestor;
        realCandidate = path.resolve(realAncestor, path.relative(ancestor, resolved));
      } catch {
        throw new IntegrationError('invalid_input', 'sound_path_outside_allowed_dirs', false, 'use_workspace_relative_or_allowed_sound_dir');
      }
    }

    const allowed = allowedRoots.some((root) => isWithinDir(realCandidate, root));
    if (!allowed) {
      throw new IntegrationError(
        'invalid_input',
        'sound_path_outside_allowed_dirs',
        false,
        'place_sound_assets_in_workspace_or_configure_HME_ALLOWED_SOUND_DIRS',
      );
    }
    return realCandidate;
  }

  async metadata(sessionId: string, artifact: string): Promise<WavMeta> {
    const full = this.safeArtifact(sessionId, artifact);
    const file = await fs.open(full, 'r');
    const invalid = () => new IntegrationError('execution_failed', 'invalid_wav_artifact');
    try {
      const size = (await file.stat()).size;
      const read = async (buf: Buffer, length: number, pos: number) => {
        let done = 0;
        while (done < length) {
          const { bytesRead } = await file.read(buf, done, length - done, pos + done);
          if (!bytesRead) throw invalid();
          done += bytesRead;
        }
      };
      const header = Buffer.alloc(16);
      await read(header, 12, 0);
      if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') throw invalid();
      let format = 0, channels = 0, sample_rate = 0, bits = 0, dataOffset = 0, dataSize = 0;
      for (let pos = 12; pos + 8 <= size;) {
        await read(header, 8, pos);
        const chunk = header.toString('ascii', 0, 4), length = header.readUInt32LE(4);
        pos += 8;
        if (pos + length > size) throw invalid();
        if (chunk === 'fmt ' && length >= 16) {
          await read(header, 16, pos);
          format = header.readUInt16LE(0); channels = header.readUInt16LE(2);
          sample_rate = header.readUInt32LE(4); bits = header.readUInt16LE(14);
        } else if (chunk === 'data') {
          dataOffset = pos; dataSize = length; break;
        }
        pos += length + length % 2;
      }
      if (!dataOffset || !channels || !sample_rate || !bits) throw invalid();
      const width = Math.ceil(bits / 8);
      const frames = Math.floor(dataSize / (channels * width));
      const hash = createHash('sha256');
      const block = Buffer.alloc(192 * 1024);
      let peak = 0, sum = 0, count = 0, pos = 0;
      // Split at chunk boundaries so that PCM samples never straddle analysis blocks.
      for (const end of [dataOffset, dataOffset + dataSize, size]) {
        while (pos < end) {
          const length = Math.min(end - pos, block.length);
          await read(block, length, pos);
          hash.update(block.subarray(0, length));
          if (pos >= dataOffset && pos < dataOffset + dataSize) {
            for (let i = 0; i + width <= length; i += width) {
              let v: number;
              if (format === 1 && [16, 24, 32].includes(bits)) v = block.readIntLE(i, width) / 2 ** (bits - 1);
              else if (format === 3 && bits === 32) v = block.readFloatLE(i);
              else break;
              peak = Math.max(peak, Math.abs(v)); sum += v * v; count++;
            }
          }
          pos += length;
        }
      }
      const rms = count ? Math.sqrt(sum / count) : 0;
      return { sample_rate, channels, frames, duration_seconds: frames / sample_rate, sha256: hash.digest('hex'),
        non_silent: peak > 0.001 && rms > 0.0001, peak, rms };
    } finally {
      await file.close();
    }
  }

  sanitize<T>(value: T): T {
    const sanitizeStr = (s: string): string => {
      let out = s;
      if (out.includes(this.root)) {
        out = out.replaceAll(this.rootRegex, '[redacted]');
      }
      if (
        /\/(?:home|tmp|usr|etc|var|opt|mnt)\/|route_pbd_id|\.headless_/.test(out)
      ) {
        out = out.replaceAll(
          /\/(?:home|tmp|usr|etc|var|opt|mnt)\/[^\s"']+|route_pbd_id[^\s"']*|\.headless_[^\s"']*/g,
          '[redacted]',
        );
      }
      return out;
    };

    const walk = (v: any): any => {
      if (typeof v === 'string') return sanitizeStr(v);
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        return Object.fromEntries(
          Object.entries(v)
            .filter(([k]) => k !== 'internal_path')
            .map(([k, x]) => [k, walk(x)]),
        );
      }
      return v;
    };
    return walk(value);
  }
}
