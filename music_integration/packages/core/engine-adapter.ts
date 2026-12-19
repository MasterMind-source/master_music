import { supportsMixV025, usesMixV025 } from '../../mix-wire.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { IntegrationError, failed, type HistoryGroups, type LockConflict, type ResourceBudgetDetails } from './contracts.js';
import { Sandbox } from './sandbox.js';

export function engineLifecycle(event: string, fields: Record<string, string | number | null | undefined> = {}) {
  const filename = process.env.MUSIC_LIFECYCLE_LOG;
  if (!filename) return;
  try {
    appendFileSync(filename, JSON.stringify({
      at: new Date().toISOString(), component: 'integration', event, pid: process.pid, ppid: process.ppid, ...fields,
    }) + '\n', { mode: 0o600 });
  } catch { /* Diagnostics do not own the engine lifecycle. */ }
}

export interface RenderMeters {
  suggested_master_trim_db?: number;
  ebu_r128?: { integrated_lufs: number | null; lra_lu: number; true_peak_dbtp: number; rms_dbfs: number };
  gr_stats?: Array<{
    node_id: string; effect_id: 'compressor' | 'limiter'; slot: number; peak_gr_db: number; avg_gr_db: number;
  }>;
  tail_truncated?: boolean;
}

// Carry the engine's per-render readings only. A stem and the main mix may process different nodes.
export function renderMeters(result: RenderMeters | undefined) {
  return {
    ...(Number.isFinite(result?.suggested_master_trim_db) && { suggested_master_trim_db: result!.suggested_master_trim_db }),
    ...(result?.ebu_r128 && { ebu_r128: result.ebu_r128 }),
    ...(result?.gr_stats?.length && { gr_stats: result.gr_stats }),
  };
}

export interface AdapterOptions {
  binary: string;
  workspace: string;
  backend?: 'dummy' | 'jack';
  timeoutMs?: number;
  soundRegistryPath?: string;
  engineKind?: 'auto' | 'lite' | 'ardour';
}

export function engineKindFromEnv(value = process.env.HME_ENGINE_KIND): NonNullable<AdapterOptions['engineKind']> {
  if (value === undefined || value === 'auto') return 'auto';
  if (value === 'lite' || value === 'ardour') return value;
  throw new IntegrationError('invalid_input', 'invalid_engine_kind', false, 'set_HME_ENGINE_KIND_to_auto_lite_or_ardour');
}

interface InflightEntry {
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

type LateSettlement = () => Promise<void>;

const MUTATING_ENGINE_OPS = new Set([
  'create',
  'open',
  'reopen',
  'close',
  'desktop_edit','audio_import',
  'track_create',
  'track_delete',
  'midi_edit',
  'midi_range_replace',
  'sound_bind',
  'sound_preset_set',
  'sound_pack_apply',
  'project_apply',
  'project_checkpoint_restore',
  'mix_set',
  'effect_attach',
  'effect_set',
  'effect_remove',
  'save',
  'timeline_set',
  'set_timeline',
]);

export type CandidateView = {
  txn_id: string; candidate_revision: number; task_id: string; session_generation: string;
  engine_revision: number; project_revision: number; tracks: Set<string>;
};
export class EngineAdapter {
  private readonly route = new AsyncLocalStorage<{
    view: CandidateView; operationId: string; step: number; signal?: AbortSignal; failed?: boolean;
  }>();
  // Host metadata follows every subrequest, including nested batches,
  // without adding lock authority to any public tool arguments.
  private readonly locks = new AsyncLocalStorage<string[]>();
  withLocks<T>(ids: unknown, run: () => Promise<T>): Promise<T> {
    if (ids === undefined) return run();
    if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string' && id.trim()))
      throw new IntegrationError('invalid_input','invalid_locks');
    return this.locks.run([...ids], run);
  }
  private transactionGroups = false;
  supportsTransactionGroups() { return this.transactionGroups; }
  inCandidate() { return !!this.route.getStore(); }
  candidateRevision() { return this.route.getStore()?.view.candidate_revision; }
  withCandidate<T>(view: CandidateView, operationId: string, signal: AbortSignal | undefined, run: () => Promise<T>) {
    return this.route.run({ view, operationId, step: 0, signal }, async () => {
      const result = await run();
      if (this.route.getStore()?.failed) throw new IntegrationError('precondition', 'candidate_aborted');
      return result;
    });
  }
  private proc?: ChildProcessWithoutNullStreams;
  private processFinished?: Promise<void>;
  private rl?: readline.Interface;
  private inflight = new Map<string, InflightEntry>();
  private readonly lateSettlements = new Map<string, LateSettlement>();
  private queue: Promise<void> = Promise.resolve();
  private counter = 0;
  private allowUntaggedReplies = true;
  private closed = false;
  private revision = 0;
  private engineRevision?: number;
  private historyGroups?: HistoryGroups;
  takeHistoryGroups() {
    const groups = this.historyGroups;
    this.historyGroups = undefined;
    return groups;
  }
  private engineVersion?: string;
  desktopHead() { return { engine_revision: this.engineRevision, engine_version: this.engineVersion }; }
  private sessionId?: string;
  private readonly createdMidiTracks = new Set<string>();
  private sandbox: Sandbox;
  private projectPath?: string;
  private stderrTail = '';
  private backendUnavailable = false;
  private readonly engineKind: 'lite' | 'ardour';
  private readonly configuredEngineKind: NonNullable<AdapterOptions['engineKind']>;
  private restartRequired = false;
  private desktopEdits = false;
  private velocityPatch = false;
  private rangePreview = false;
  private scopedInspection = false;
  private undoableMidiRange = false;
  private undoableProjectMerge = false;
  private soundMapping = false;
  private soundCatalogV2 = false;
  private mixBusesV1 = false;
  private midiRange = false;
  private exportTrackSelection = false;
  private exportCancellation = false;
  private pitchBend = false;
  private mixEffectIds: string[] = [];
  private saturationFx = false;
  private mixV025 = false;
  private mixV022Fx = false;
  private soundRegistryPath?: string;
  private allowedPackRoots: string[] = [];

  constructor(private opts: AdapterOptions) {
    this.sandbox = new Sandbox(opts.workspace, opts.binary);
    const lib = path.join(path.dirname(path.resolve(opts.binary)), 'ardour-9.10', 'lib', 'ardour9');
    this.configuredEngineKind = opts.engineKind ?? engineKindFromEnv();
    this.engineKind = this.configuredEngineKind !== 'auto'
      ? this.configuredEngineKind
      : existsSync(lib) ? 'ardour' : 'lite';
  }

  async start(): Promise<void> {
    await this.sandbox.init();
    if (!this.allowedPackRoots.length) this.allowedPackRoots = this.sandbox.allowedPackRoots();
    const binaryPath = path.resolve(this.opts.binary);
    const prefix = path.dirname(binaryPath) + '/ardour-9.10';
    const lib = prefix + '/lib/ardour9';
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.DISPLAY;
    delete env.WAYLAND_DISPLAY;
    const ardourEnv = {
      ARDOUR_DATA_PATH: prefix + '/share/ardour9',
      ARDOUR_CONFIG_PATH: prefix + '/etc',
      ARDOUR_DLL_PATH: lib,
      LV2_PATH: `${lib}/LV2:/usr/lib64/lv2`,
      VAMP_PATH: lib + '/vamp',
      E02_ARDOUR_LOCALE: prefix + '/share/ardour9/locale',
      LD_LIBRARY_PATH: `${lib}:${env.LD_LIBRARY_PATH ?? ''}`,
    };
    if (this.engineKind === 'ardour') {
      Object.assign(env, ardourEnv);
    } else {
      for (const key of Object.keys(env)) {
        if (key.startsWith('ARDOUR_') || Object.hasOwn(ardourEnv, key)) delete env[key];
      }
    }
    Object.assign(env, {
      HME_AUDIO_BACKEND: this.opts.backend ?? 'dummy',
      HME_SOUND_REGISTRY: this.soundRegistryPath ??= this.getSoundRegistryPath(),
    });
    if (this.engineKind === 'lite') {
      env.HME_ALLOWED_SOUND_DIRS = this.allowedPackRoots.join(path.delimiter);
    }

    this.proc = spawn(binaryPath, [], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    engineLifecycle('engine-started', { child: this.proc.pid });
    this.processFinished = new Promise<void>((resolve) => this.proc!.once('close', resolve));
    this.proc.on('error', (error) => { this.stderrTail = String(error); });
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (chunk: Buffer | string) => {
      this.stderrTail = (this.stderrTail + String(chunk)).slice(-8192);
      if (/(?:realtime|audio)_backend_unavailable/i.test(this.stderrTail)) {
        this.backendUnavailable = true;
      }
    });

    this.rl = readline.createInterface({ input: this.proc.stdout });
    this.rl.on('line', (line) => {
      let parsed: any;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }

      const respId = typeof parsed?.request_id === 'string' ? parsed.request_id : undefined;
      if (respId && this.inflight.has(respId)) {
        const entry = this.inflight.get(respId)!;
        this.inflight.delete(respId);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
        return;
      }
      if (respId && this.lateSettlements.has(respId)) {
        const settle = this.lateSettlements.get(respId)!;
        this.lateSettlements.delete(respId);
        void settle().catch(() => {});
        return;
      }

      // Compatibility fallback for legacy mocks that omit request_id:
      // After a timeout an untagged reply could belong to an earlier write.
      if (!respId && this.allowUntaggedReplies && this.inflight.size === 1) {
        const [onlyKey, entry] = this.inflight.entries().next().value as [string, InflightEntry];
        this.inflight.delete(onlyKey);
        clearTimeout(entry.timer);
        entry.resolve(parsed);
      }
    });

    const child = this.proc.pid;
    this.proc.on('close', (code, signal) => {
      engineLifecycle('engine-closed', { child, code, signal, inflight: this.inflight.size, revision: this.revision });
      this.restartRequired = true;
      for (const settle of this.lateSettlements.values()) void settle().catch(() => {});
      this.lateSettlements.clear();
      const closeEnvelope = this.backendUnavailable
        ? failed('unknown', 'unknown', {
            error_code: 'realtime_backend_unavailable',
            error_category: 'unavailable',
            retryable: true,
            recovery_hint: 'restart_with_dummy_or_a_working_jack_pipewire_backend',
          })
        : failed('unknown', 'unknown', {
            error_code: 'engine_exit',
            error_category: 'uncertain',
            retryable: true,
            recovery_hint: 'RECOVERY_REQUIRED_reopen_and_inspect_disk_state',
          });

      const entries = [...this.inflight.entries()];
      this.inflight.clear();
      for (const [, entry] of entries) {
        clearTimeout(entry.timer);
        entry.resolve(closeEnvelope);
      }
    });

    try {
      await this.call('ping');
      const discovery = await this.call('discover');
      this.engineVersion = discovery?.engine_version?.replace(/^music-engine-/, '');
      this.desktopEdits = this.engineKind === 'lite' && discovery?.desktop_edit?.version === 1;
      this.transactionGroups = this.desktopEdits && discovery.desktop_edit.undoable_transaction_group === true;
      this.mixBusesV1 = this.desktopEdits && discovery.desktop_edit.mix_buses_v1 === true;
      this.soundCatalogV2 = this.desktopEdits && discovery.desktop_edit.sound_catalog_v2 === true;
      this.velocityPatch = this.desktopEdits && discovery?.desktop_edit?.velocity_patch === true;
      this.rangePreview = this.desktopEdits && discovery?.desktop_edit?.range_preview === true;
      this.scopedInspection = this.desktopEdits && discovery?.desktop_edit?.scoped_inspection === true;
      this.undoableProjectMerge = this.desktopEdits && discovery.desktop_edit.undoable_project_merge === true;
      this.undoableMidiRange = this.desktopEdits && discovery?.desktop_edit?.undoable_midi_range === true;
      const mixCapability = this.engineKind === 'lite' && Array.isArray(discovery?.capabilities)
        ? discovery.capabilities.find((cap: any) => cap?.capability_id === 'engine.mix.control' &&
          cap.availability === 'available' && Array.isArray(cap.effect_ids))
        : undefined;
      this.mixEffectIds = mixCapability?.effect_ids ?? [];
      this.mixV025 = this.engineKind === 'lite' && supportsMixV025(discovery);
      this.mixV022Fx = this.mixBusesV1 && discovery.desktop_edit.mix_v022_fx_v1 === true &&
        mixCapability?.mix_v022_fx_v1 === true;
      this.saturationFx = this.mixBusesV1 && discovery.desktop_edit.saturation_fx_v1 === true &&
        this.mixEffectIds.includes('saturation');
      this.pitchBend = discovery?.midi_pitch_bend?.version === 1;
      this.midiRange = discovery?.midi_export?.range === true;
      this.exportTrackSelection = discovery?.artifact_export?.track_ids === true;
      this.exportCancellation = discovery?.artifact_export?.cancel_job === true;
      this.soundMapping = discovery?.sound_mapping?.version === 1;
      if (this.configuredEngineKind !== 'auto') {
        const version = discovery?.engine_version;
        const prefix = this.engineKind === 'lite' ? 'music-engine-' : 'headless-music-engine-';
        const capabilities = discovery?.capabilities;
        if (typeof version !== 'string' || !version.startsWith(prefix) ||
            discovery.protocol?.name !== 'stdio-jsonl' || !Array.isArray(capabilities) || !capabilities.length) {
          throw new IntegrationError('precondition', 'engine_kind_mismatch', false, 'check_HME_BINARY_and_HME_ENGINE_KIND');
        }
      }
    } catch (e) {
      await this.stopProcess().catch(() => {});
      if (this.backendUnavailable) {
        throw new IntegrationError(
          'unavailable',
          'realtime_backend_unavailable',
          true,
          'restart_with_dummy_or_a_working_jack_pipewire_backend',
        );
      }
      throw e;
    }
  }

  private nextRequestId(): string {
    return `integration-${++this.counter}-${crypto.randomUUID()}`;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async raw(op: string, body: any = {}, { timeoutMs } = { timeoutMs: this.opts.timeoutMs ?? 30000 }): Promise<any> {
    return this.enqueue(() => this.request(op, body, timeoutMs));
  }

  private async request(
    op: string, body: any, timeoutMs = this.opts.timeoutMs ?? 30000, onLateSettlement?: LateSettlement,
  ): Promise<any> {
    if (!this.proc || this.closed) {
      throw new IntegrationError('precondition', 'engine_not_running');
    }
    if (this.proc.exitCode !== null || this.proc.signalCode !== null) {
      if (this.backendUnavailable) {
        throw new IntegrationError(
          'unavailable',
          'realtime_backend_unavailable',
          true,
          'restart_with_dummy_or_a_working_jack_pipewire_backend',
        );
      }
      throw new IntegrationError(
        'uncertain',
        'engine_exit',
        true,
        'RECOVERY_REQUIRED_reopen_and_inspect_disk_state',
      );
    }

    if (op === 'desktop_edit' && body.action === 'mix_composite' || op.startsWith('effect_') ||
        ['project_apply', 'render_bundle', 'render_wav', 'export_wav', 'mix_set'].includes(op))
      this.requireMixV025(body);
    if (op === 'txn_preview_render' && !this.supportsMixV025())
      throw new IntegrationError('unsupported', 'mix_v025_bus_auto_v1_required');
    const request_id = this.nextRequestId();
    const context = this.route.getStore();
    context?.signal?.throwIfAborted();
    if (context?.failed) throw new IntegrationError('precondition', 'candidate_aborted');
    const req = { request_id, op, ...body };
    const locks = this.locks.getStore();
    if (locks?.length && this.engineKind === 'lite' &&
        (MUTATING_ENGINE_OPS.has(op) || ['batch','midi_batch','track_rename','clip_create','clip_place',
          'audio_move','audio_crop','audio_delete','txn_commit'].includes(op))) req.locked_tracks = locks;
    if (context) {
      const { tracks, ...binding } = context.view;
      // One tool call can issue many reads and writes. Bind every subrequest
      // to the host operation and the staged head observed at dispatch.
      const operation_id = crypto.createHash('sha256').update(JSON.stringify([
        binding.txn_id, context.operationId, context.step++, binding.candidate_revision,
      ])).digest('hex');
      Object.assign(req, binding, { operation_id, expected_revision: binding.engine_revision });
    }

    const response = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.restartRequired = true;
        this.allowUntaggedReplies = false;
        this.inflight.delete(request_id);
        if (onLateSettlement) this.lateSettlements.set(request_id, onLateSettlement);
        reject(
          new IntegrationError(
            'uncertain',
            'RECOVERY_REQUIRED',
            true,
            'RECOVERY_REQUIRED_reopen_and_inspect_disk_state_before_retrying',
          ),
        );
      }, timeoutMs);
      this.inflight.set(request_id, { resolve, reject, timer });
      try {
        this.proc!.stdin.write(JSON.stringify(req) + '\n');
      } catch (err) {
        this.inflight.delete(request_id);
        clearTimeout(timer);
        reject(err);
      }
    });

    const clean = this.sandbox.sanitize(response);
    const groups = clean.history_groups;
    if (!context && clean.status === 'succeeded' && Array.isArray(groups?.undo_group_ids)
        && Array.isArray(groups.redo_group_ids)) {
      this.historyGroups = groups;
    }
    if (context) {
      if (clean.status !== 'succeeded' || !Number.isSafeInteger(clean.candidate_revision)) context.failed = true;
      else context.view.candidate_revision = Math.max(context.view.candidate_revision, clean.candidate_revision);
    }
    if (clean.status === 'succeeded' && ['create', 'open', 'reopen'].includes(op)) {
      this.projectPath = body.path ?? this.projectPath;
      this.sessionId = clean.result?.session_id ?? this.sessionId;
      if (this.sessionId && this.projectPath) {
        this.sandbox.register(this.sessionId, this.projectPath);
      }
    }
    if (clean.status === 'succeeded' && op === 'close') {
      this.sessionId = undefined;
    }
    return clean;
  }

  async call(op: string, body: any = {}, expectedRevision?: number, onLateSettlement?: LateSettlement, timeoutMs?: number): Promise<any> {
    return this.enqueue(async () => {
      this.checkRevision(expectedRevision);
      const mutates = MUTATING_ENGINE_OPS.has(op);
      try {
        const r = await this.request(op, body, timeoutMs, onLateSettlement);
        if (r.status !== 'succeeded') {
          const e = r.error ?? {
            error_code: r.error_code ?? 'engine_failed',
            error_category: r.error_category ?? 'execution_failed',
            retryable: r.retryable ?? false,
            recovery_hint: r.recovery_hint ?? 'inspect_the_error_and_retry_only_after_the_precondition_is_resolved',
          };
          if (e.error_code === 'locked_scope') {
            const data = e.details ?? r.details;
            let details: LockConflict | undefined;
            if (data && ['global_freeze','global','master','track','sidechain','shared_return','group'].includes(data.conflict_kind)
                && Array.isArray(data.locked_track_ids) && data.locked_track_ids.length <= 8
                && data.locked_track_ids.every((id: unknown) => typeof id === 'string' && id.length <= 1024)) {
              details = { conflict_kind: data.conflict_kind, locked_track_ids: data.locked_track_ids,
                ...(typeof data.bus_id === 'string' && data.bus_id.length <= 128 && { bus_id: data.bus_id }) };
            }
            throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint, details);
          }
          if (e.error_code === 'instrument_missing') {
            const ids = (e.details ?? r.details ?? r).unbound_track_ids;
            if (Array.isArray(ids) && ids.every(id => typeof id === 'string')) {
              throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint,
                { unbound_track_ids: ids });
            }
          }
          if (e.error_code === 'resource_budget_exceeded') {
            // Lite sends budget counters at the top level. Only expose the documented fields.
            const { scope, limit_bytes, requested_bytes } = e.details ?? r.details ?? r;
            const details: Partial<ResourceBudgetDetails> = {};
            if (scope === 'instrument' || scope === 'render' || scope === 'process') details.scope = scope;
            if (Number.isInteger(limit_bytes) && limit_bytes >= 0) details.limit_bytes = limit_bytes;
            if (Number.isInteger(requested_bytes) && requested_bytes >= 0) details.requested_bytes = requested_bytes;
            throw new IntegrationError('invalid_input', e.error_code, details.scope === 'process',
              'reduce_sound_residency_or_release_concurrent_renders', details);
          }
          throw new IntegrationError(e.error_category, e.error_code, e.retryable, e.recovery_hint, e);
        }
        const view = this.route.getStore()?.view;
        if (view) {
          if (op === 'track_create' && (r.result?.kind ?? body.kind) === 'midi') view.tracks.add(r.result.track_id);
          if (op === 'track_delete') view.tracks.delete(body.track_id);
          return r.result;
        }
        if (op === 'txn_commit' && r.result.revision !== this.engineRevision) {
          this.engineRevision = r.result.revision;
          this.revision++;
        }
        if (['create', 'open', 'reopen', 'close'].includes(op)) this.createdMidiTracks.clear();
        if (op === 'track_create' && (r.result?.kind ?? body.kind) === 'midi' && r.result?.track_id) {
          this.createdMidiTracks.add(r.result.track_id);
        }
        if (op === 'track_delete') this.createdMidiTracks.delete(body.track_id);
        if (mutates) this.revision += 1;
        if (mutates || op === 'session_summary') {
          this.engineRevision = Number.isSafeInteger(r.result?.revision) ? r.result.revision : undefined;
        }
        return r.result;
      } catch (error) {
        if (this.route.getStore()) { this.route.getStore()!.failed = true; throw error; }
        if (mutates && error instanceof IntegrationError && ['uncertain', 'partial_failure'].includes(error.category)) {
          this.revision += 1;
        }
        throw error;
      }
    });
  }

  checkRevision(expectedRevision?: number): void {
    if (expectedRevision !== undefined && expectedRevision !== this.getRevision()) {
      throw new IntegrationError('conflict', 'stale_expected_revision', true, 'refresh_session_summary_and_retry');
    }
  }

  getProjectPath(): string | undefined {
    return this.projectPath;
  }

  getSandbox(): Sandbox {
    return this.sandbox;
  }

  getEngineKind(): 'lite' | 'ardour' {
    return this.engineKind;
  }

  supportsDesktopEdits(): boolean {return this.desktopEdits;}

  supportsVelocityPatch(): boolean { return this.velocityPatch; }

  supportsRangePreview(): boolean { return this.rangePreview; }
  supportsUndoableProjectMerge(): boolean { return this.undoableProjectMerge; }
  supportsUndoableMidiRange(): boolean { return this.undoableMidiRange; }
  supportsMixBusesV1(): boolean { return this.mixBusesV1; }
  supportsSoundCatalogV2(): boolean { return this.soundCatalogV2; }
  supportsSoundMapping(): boolean { return this.soundMapping; }

  supportsScopedInspection(): boolean { return this.scopedInspection; }

  supportsDelay(): boolean { return this.mixEffectIds.includes('delay'); }
  supportsMixV025(): boolean { return this.mixV025; }
  requireMixV025(body: unknown) {
    if (!this.supportsMixV025() && usesMixV025(body))
      throw new IntegrationError('unsupported', 'mix_v025_bus_auto_v1_required');
  }
  supportsMixV022Fx(): boolean { return this.mixV022Fx; }
  supportsSaturation(): boolean { return this.saturationFx; }
  supportsChorus(): boolean { return this.mixEffectIds.includes('chorus'); }

  supportsPitchBend(): boolean { return this.pitchBend; }

  supportsMidiRange(): boolean { return this.midiRange; }
  supportsExportTrackSelection(): boolean { return this.exportTrackSelection; }
  supportsExportCancellation(): boolean { return this.exportCancellation; }

  getConfiguredEngineKind(): NonNullable<AdapterOptions['engineKind']> {
    return this.configuredEngineKind;
  }

  getSoundRegistryPath(): string {
    return this.soundRegistryPath ?? path.resolve(
      process.env.HME_SOUND_REGISTRY ?? this.opts.soundRegistryPath ?? path.join(this.sandbox.root, 'sound_registry.json'),
    );
  }

  getAllowedPackRoots(): string[] {
    return [...this.allowedPackRoots];
  }

  async restartForRecovery(): Promise<boolean> {
    if (!this.restartRequired) return false;
    // Do not send a recovery request while an earlier timed-out request could still be running.
    await this.stopProcess();
    this.allowUntaggedReplies = true;
    this.backendUnavailable = false;
    this.stderrTail = '';
    this.restartRequired = false;
    try {
      await this.start();
    } catch (error) {
      this.restartRequired = true;
      throw error;
    }
    return true;
  }

  getRevision(): number {
    return this.revision;
  }

  getSessionId(): string | undefined {
    return this.sessionId;
  }

  isMidiTrackCreatedInCurrentOpenSession(trackId: string): boolean {
    return !!this.route.getStore()?.view.tracks.has(trackId) || this.createdMidiTracks.has(trackId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    try {
      if (this.proc && this.proc.exitCode === null) {
        const result = await this.raw('shutdown', {}, { timeoutMs: 5000 });
        if (result.status === 'succeeded') {
          let deadline: NodeJS.Timeout | undefined;
          try {
            await Promise.race([this.processFinished, new Promise<void>(resolve => {
              deadline = setTimeout(resolve, 500);
            })]);
          } finally { clearTimeout(deadline); }
        }
      }
    } catch {
      // ignore shutdown error when already exiting
    }
    this.closed = true;
    for (const [, entry] of this.inflight.entries()) {
      clearTimeout(entry.timer);
      entry.resolve(
        failed('unknown', 'unknown', {
          error_code: 'adapter_closed',
          error_category: 'precondition',
          retryable: false,
          recovery_hint: 'restart_engine_adapter',
        }),
      );
    }
    this.inflight.clear();
    await this.stopProcess();
  }

  private async stopProcess(): Promise<void> {
    this.rl?.close();
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      engineLifecycle('engine-stop', { child: this.proc.pid, signal: 'SIGKILL' });
      this.proc.kill('SIGKILL');
    }
    await this.processFinished;
    this.proc = undefined;
  }
}
