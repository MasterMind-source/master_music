import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import type { CapabilityEngine, CapabilityRequest, CapabilityResponse, EngineNote, EngineTrack, SimulatorResponse, SimulatorSnapshot, EngineSnapshot, OperationStatus } from "./index.ts";

export type Fault = "engine_busy" | "edit_while_playing" | "save_verify_uncertain" | "restart" | "cancel_timeout" | "missing_vamp" | "dummy_realtime" | "batch_partial_failure" | "capability_change" | "no_sounds" | "analysis_unavailable";
type MutableEngineTrack = { track_id: string; role: string; notes: EngineNote[]; sound_id?: string; effects: string[]; volume: number; pan: number; };

/** In-memory EIP-001 reference implementation. Every mutation updates revision/history atomically. */
export interface SimulatorOptions { readonly artifactRoot?: string; readonly clock?: () => Date; }

export class Eip001FaultSimulator implements CapabilityEngine {
  private revision = 0;
  private history: string[] = [];
  private artifacts: Record<string, string> = {};
  private notes: EngineNote[] = [];
  private tracks: MutableEngineTrack[] = [];
  private timeSignature = { numerator: 4, denominator: 4 };
  private readonly sessionId: string;
  private readonly artifactRoot?: string;
  private readonly clock: () => Date;
  private playing = false;
  private busy = false;
  private backend: "Dummy" | "JACK" = "Dummy";
  private vamp = true;
  private uncertainNextSave = false;
  private restartCount = 0;
  private soundsAvailable = true;
  private partialBatchNext = false;
  private analysisAvailable = true;
  private playbackPosition = 0;
  private loopRange?: { readonly start: number; readonly end: number };
  private readonly sounds = ["sf2.fluidr3_gm", "lv2.reasonablesynth"];
  private readonly unsupportedSounds = ["sfz", "sf3"];
  private readonly completed = new Map<string, SimulatorResponse>();
  readonly calls: SimulatorResponse[] = [];
  constructor(sessionId = "sim-session-001", options: SimulatorOptions = {}) { this.sessionId = sessionId; this.artifactRoot = options.artifactRoot ? resolve(options.artifactRoot) : undefined; this.clock = options.clock ?? (() => new Date()); }
  get snapshot(): SimulatorSnapshot { return Object.freeze({ revision: this.revision, history: Object.freeze([...this.history]), artifacts: Object.freeze({ ...this.artifacts }), playing: this.playing, bpm: this.bpm, time_signature: Object.freeze({ ...this.timeSignature }), notes: Object.freeze([...this.notes]), tracks: Object.freeze(this.tracks.map((track) => Object.freeze({ ...track, notes: Object.freeze([...track.notes]), effects: Object.freeze([...track.effects]) }))), backend: this.backend, vamp: this.vamp, busy: this.busy, session_id: this.sessionId }); }
  inspectState(): SimulatorSnapshot { return this.snapshot; }
  assertConsistent(): boolean { return this.history.length <= this.revision && Object.values(this.artifacts).every((hash) => hash.length === 64); }
  inject(fault: Fault): void { if (fault === "engine_busy") this.busy = true; if (fault === "edit_while_playing") this.playing = true; if (fault === "save_verify_uncertain") this.uncertainNextSave = true; if (fault === "restart") { this.restartCount++; this.busy = false; this.playing = false; } if (fault === "cancel_timeout") this.uncertainNextSave = true; if (fault === "missing_vamp") this.vamp = false; if (fault === "dummy_realtime") this.backend = "Dummy"; if (fault === "no_sounds") this.soundsAvailable = false; if (fault === "capability_change") this.backend = this.backend === "Dummy" ? "JACK" : "Dummy"; if (fault === "batch_partial_failure") this.partialBatchNext = true; if (fault === "analysis_unavailable") this.analysisAvailable = false; }
  injectFault(fault: Fault): void { this.inject(fault); }
  setRealtimeBackend(backend: "Dummy" | "JACK"): void { this.backend = backend; }
  setVampAvailability(available: boolean): void { this.vamp = available; }
  restart(): void { this.inject("restart"); }
  clearFaults(): void { this.busy = false; this.uncertainNextSave = false; this.playing = false; }
  get bpm(): number { return this._bpm; }
  private _bpm = 120;
  setSoundAvailability(available: boolean): void { this.soundsAvailable = available; }
  get availableSounds(): readonly string[] { return this.soundsAvailable ? this.sounds : []; }
  async invoke(request: CapabilityRequest, signal?: AbortSignal): Promise<CapabilityResponse> {
    const operationId = request.operation_id ?? request.operationId ?? `op:${this.calls.length + 1}`;
    const response = await this.execute({ ...request, request_id: operationId, operation_id: operationId, op: request.operation, expected_revision: request.expected_revision }, signal ?? request.signal);
    return { operation_id: operationId, operationId, status: response.status, relativeArtifact: typeof (response.result as any)?.artifact === "string" ? (response.result as any).artifact : undefined, summary: response.error_code ?? "simulator operation succeeded", revision: this.revision, result: response.result, error_code: response.error_code, error_category: response.error_category };
  }
  async execute(request: any, signal?: AbortSignal): Promise<SimulatorResponse> {
    const requestId = request.request_id ?? request.operation_id ?? `op:${this.calls.length + 1}`;
    const op = request.op === "simulate" ? String(request.input ?? "") : ({ bind_sound: "sound_bind", mix_update: "mix_set", set_timeline: "set_time_signature", save_verify: "save", export_artifact: "export_wav", audition: "play", analyze: "analyze_range" } as Record<string,string>)[request.op] ?? request.op;
    const normalized = { ...request, request_id: requestId, operation_id: request.operation_id ?? requestId, op };
    const previous = this.completed.get(requestId); if (previous && !request.resume) return previous;
    if (request.expected_revision !== undefined && (!Number.isInteger(request.expected_revision) || request.expected_revision < 0)) return this.record({ ...normalized, status: "failed", error_code: "invalid_expected_revision", error_category: "invalid_input", retryable: false });
    if (request.expected_revision !== undefined && request.expected_revision !== this.revision && !["discover", "session_summary", "inspect", "open", "reopen"].includes(op)) return this.record({ ...normalized, status: "rejected", error_code: "stale_revision", error_category: "conflict", retryable: false, recovery_hint: "read_session_summary_before_retry" });
    if (request.deadline !== undefined && (!Number.isFinite(request.deadline) || Date.now() > request.deadline)) return this.record({ ...normalized, status: "uncertain", error_code: "deadline_exceeded", error_category: "uncertain", retryable: false, recovery_hint: "inspect_before_retry" });
    if (signal?.aborted) return this.record({ ...normalized, status: "uncertain", error_code: "cancel_timeout", error_category: "uncertain", retryable: false, recovery_hint: "inspect_before_retry" });
    if (this.busy && !["discover", "session_summary", "inspect"].includes(op)) return this.record({ ...request, status: "rejected", error_code: "ENGINE_BUSY", error_category: "conflict", retryable: true, recovery_hint: "wait_for_single_writer" });
    if (this.playing && ["midi_edit", "midi_range_replace", "save", "export_wav", "export_stem", "export_midi", "sound_bind", "mix_set"].includes(op)) return this.record({ ...request, status: "rejected", error_code: "edit_while_playing", error_category: "precondition", retryable: false, recovery_hint: "stop_transport_before_writing" });
    let response: SimulatorResponse;
    switch (op) {
      case "discover": response = { ...request, status: "succeeded", result: { engine_version: "sim-eip-001", provider_version: "sim-eip-001", session_id: this.sessionId, backend: { mode: this.backend, realtime_audition: { availability: this.backend === "Dummy" ? "unavailable" : "available" } }, capabilities: { "engine.session.lifecycle": "available", "engine.midi.edit": "available", "engine.export.render": this.vamp ? "available" : "unavailable", "analysis.vamp": this.vamp ? "available" : "unavailable" }, sounds: { available: this.availableSounds, unsupported: this.unsupportedSounds }, effects: { available: ["lv2.reasonablesynth"], unsupported: ["vamp"] } } }; break;
      case "session_summary": case "inspect": response = { ...request, status: "succeeded", result: this.snapshot }; break;
      case "play": if (this.backend === "Dummy") response = { ...request, status: "failed", error_code: "realtime_backend_unavailable", error_category: "unavailable", retryable: true, recovery_hint: "use_offline_wav" }; else { this.playing = true; response = this.mutate(request, { playing: true, position: this.playbackPosition, loop: this.loopRange }); } break;
      case "pause": if (this.backend === "Dummy") response = { ...request, status: "failed", error_code: "realtime_backend_unavailable", error_category: "unavailable", retryable: true, recovery_hint: "use_offline_wav" }; else { this.playing = false; response = this.mutate(request, { playing: false, position: this.playbackPosition }); } break;
      case "seek": { const position = Number(request.input); if (!Number.isFinite(position) || position < 0) response = { ...request, status: "failed", error_code: "invalid_position", error_category: "invalid_input", retryable: false }; else { this.playbackPosition = position; response = this.mutate(request, { position }); } break; }
      case "loop": { const range = request.input as { start?: number; end?: number }; const start = Number(range?.start); const end = Number(range?.end); if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) response = { ...request, status: "failed", error_code: "invalid_loop", error_category: "invalid_input", retryable: false }; else { this.loopRange = { start, end }; response = this.mutate(request, { loop: this.loopRange }); } break; }
      case "stop": this.playing = false; response = this.mutate(request, { playing: false }); break;
      case "create_project": response = this.mutate(request, { session_id: this.sessionId, empty: true }); break;
      case "create_track": { const trackId = request.track_id ?? String(request.input ?? `track-${this.tracks.length + 1}`); if (this.tracks.some((track) => track.track_id === trackId)) response = { ...request, status: "failed", error_code: "track_exists", error_category: "conflict", retryable: false }; else { this.tracks.push({ track_id: trackId, role: String(request.input ?? trackId), notes: [], effects: [], volume: 0, pan: 0 }); response = this.mutate(request, { track_id: trackId }); } break; }
      case "set_tempo": { const bpm = Number(request.input); if (!Number.isFinite(bpm) || bpm <= 0) response = { ...request, status: "failed", error_code: "invalid_tempo", error_category: "invalid_input", retryable: false }; else { this._bpm = bpm; response = this.mutate(request, { bpm }); } break; }
      case "set_time_signature": { const sig = request.input as { numerator?: number; denominator?: number }; const numerator = Number(sig?.numerator); const denominator = Number(sig?.denominator); const allowed = new Set([1,2,4,8,16,32]); if (!Number.isInteger(numerator) || numerator <= 0 || !Number.isInteger(denominator) || !allowed.has(denominator)) response = { ...normalized, status: "failed", error_code: "invalid_time_signature", error_category: "invalid_input", retryable: false }; else { this.timeSignature = { numerator, denominator }; response = this.mutate(normalized, { time_signature: this.timeSignature }); } break; }
      case "midi_edit": {
        const notes = (request.notes ?? []) as EngineNote[]; const bad = notes.find((note) => !Number.isFinite(note.pitch) || !Number.isFinite(note.start) || !Number.isFinite(note.length) || !Number.isFinite(note.velocity) || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || note.start < 0 || note.length <= 0 || note.velocity < 0 || note.velocity > 127);
        if (bad) response = { ...request, status: "failed", error_code: "invalid_pitch", error_category: "invalid_input", retryable: false, recovery_hint: "correct_request_fields" };
        else { this.notes = [...this.notes, ...notes]; const track = this.tracks.find((item) => item.track_id === request.track_id); if (track) { track.notes = [...track.notes, ...notes]; } response = this.mutate(request, { note_count: this.notes.length, track_id: request.track_id }); } break;
      }
      case "midi_range_replace": { const replacement = request.notes ?? []; const range = asRange(request.input); const boundaryPolicy = request.input && typeof request.input === "object" && (request.input as Record<string, unknown>).boundary_note_policy === "truncate" ? "truncate" : "preserve"; const track = this.tracks.find((item) => item.track_id === request.track_id); const source = track?.notes ?? this.notes; const kept = source.filter((note) => note.start < range.start || note.start >= range.end || (boundaryPolicy === "preserve" && ((note.start < range.start && note.start + note.length > range.start) || (note.start >= range.start && note.start < range.end && note.start + note.length > range.end)))); const next = [...kept, ...replacement].sort((a, b) => a.start - b.start || a.pitch - b.pitch); if (track) track.notes = next; this.notes = this.tracks.flatMap((item) => item.notes); response = this.mutate(request, { preserved_cross_boundary: true, target_range: range, note_count: this.notes.length }); break; }
      case "sound_bind": { const sound = request.input && typeof request.input === "object" && "sound_id" in (request.input as Record<string, unknown>) ? String((request.input as Record<string, unknown>).sound_id ?? "") : String(request.input); if (this.unsupportedSounds.some((item) => sound.includes(item))) response = { ...request, status: "failed", error_code: "sound_unsupported", error_category: "unavailable", retryable: false, recovery_hint: "choose_available_sound" }; else if (!this.soundsAvailable) response = { ...request, status: "failed", error_code: "no_available_sound", error_category: "unavailable", retryable: false, recovery_hint: "install_or_enable_sound" }; else { const track = this.tracks.find((item) => item.track_id === request.track_id); if (track) track.sound_id = sound; response = this.mutate(request, { bound: true, sound_id: sound, track_id: request.track_id }); } break; }
      case "mix_set": { const track = this.tracks.find((item) => item.track_id === request.track_id); if (track) { const mix = request.input as { volume?: number; pan?: number }; track.volume = Number(mix?.volume ?? 0); track.pan = Number(mix?.pan ?? 0); } response = this.mutate(request, { track_id: request.track_id }); break; }
      case "effect_set": { const track = this.tracks.find((item) => item.track_id === request.track_id); if (track) track.effects = [...track.effects, String(request.input)]; response = this.mutate(request, { track_id: request.track_id, effect: String(request.input) }); break; }
      case "export_wav": case "export_stem": case "export_midi": if (!this.vamp) response = { ...request, status: "failed", error_code: "missing_vamp", error_category: "unavailable", retryable: false, recovery_hint: "install_vamp_or_skip_export" }; else response = this.artifact(request, request.artifact ?? "artifacts/export.wav"); break;
      case "analyze_range": if (!this.analysisAvailable) response = { ...request, status: "failed", error_code: "analysis_unavailable", error_category: "unavailable", retryable: false, recovery_hint: "use_full_range_or_manual_review" }; else { const range = asRange(request.input); const tracks = this.tracks.map((track) => ({ track_id: track.track_id, note_count: track.notes.filter((note) => note.start < range.end && note.start + note.length > range.start).length })); response = { ...request, status: "succeeded", result: { range, scope: "local", tracks, metric_type: "fact_checked" } }; } break;
      case "save": if (this.uncertainNextSave) { this.uncertainNextSave = false; response = { ...request, status: "uncertain", error_code: "save_verify_uncertain", error_category: "uncertain", retryable: false, recovery_hint: "reopen_and_inspect_disk_state_before_retrying" }; } else response = this.mutate(request, { saved: true }); break;
      case "open": case "reopen": response = { ...request, status: "succeeded", result: this.snapshot }; break;
      case "batch": { const steps = Array.isArray(request.input) ? request.input as { op: string; request_id?: string }[] : []; const results: unknown[] = []; let failed: number | undefined; for (let i = 0; i < steps.length; i++) { if (this.partialBatchNext && i === 1) { this.partialBatchNext = false; const partial = { request_id: steps[i]!.request_id ?? `${request.request_id}:${i}`, op: steps[i]!.op, status: "failed" as const, error_code: "partial_failure", error_category: "partial_failure", retryable: false, recovery_hint: "review_completed_steps_and_resume" }; this.calls.push(partial); results.push({ index: i, response: partial }); failed = i; break; } const r = await this.execute({ request_id: steps[i]!.request_id ?? `${request.request_id}:${i}`, ...steps[i] }, signal); results.push({ index: i, response: r }); if (r.status !== "succeeded" && request.stop_on_error !== false) { failed = i; break; } } response = { ...normalized, status: failed === undefined ? "succeeded" : "partial_failure", result: { stop_on_error: request.stop_on_error !== false, partial_failure: failed !== undefined, failed_step_index: failed, steps: results, recovery_hint: failed === undefined ? undefined : "review_completed_steps_and_resume" } }; break; }
      default: response = { ...request, status: "failed", error_code: "unsupported_operation", error_category: "invalid_input", retryable: false };
    }
    return this.record(response);
  }
  private mutate(request: { request_id: string; op: string }, result: unknown): SimulatorResponse { this.revision++; this.history.push(`${this.revision}:${request.op}`); return { ...request, status: "succeeded", result: { revision: this.revision, ...((result && typeof result === "object") ? result : { value: result }) } }; }
  private artifact(request: { request_id: string; operation_id?: string; expected_revision?: number; op: string }, name: string): SimulatorResponse { if (isAbsolute(name) || name.split(/[\\/]/u).some((part) => !part || part === "." || part === "..")) return { ...request, status: "failed", error_code: "invalid_artifact_path", error_category: "invalid_input", retryable: false }; if (this.artifacts[name]) return { ...request, status: "failed", error_code: "artifact_overwrite_blocked", error_category: "conflict", retryable: false, recovery_hint: "write_new_versioned_artifact" }; const content = JSON.stringify({ revision: this.revision, notes: this.notes, created_at: this.clock().toISOString() }); const hash = createHash("sha256").update(content).digest("hex"); this.artifacts[name] = hash; if (this.artifactRoot) { const target = resolve(this.artifactRoot, name); mkdirSync(resolve(target, ".."), { recursive: true }); writeFileSync(target, content, { mode: 0o600 }); } return this.mutate(request, { artifact: name, relative_path: name, sha256: hash }); }
  private record(response: SimulatorResponse): SimulatorResponse { const normalized = { ...response, operation_id: response.operation_id ?? response.request_id, expected_revision: response.expected_revision ?? this.revision }; this.completed.set(response.request_id, normalized); this.calls.push(normalized); return Object.freeze(normalized); }
}

function asRange(value: unknown): { readonly start: number; readonly end: number } { const raw = value && typeof value === "object" ? value as Record<string, unknown> : {}; const start = Number(raw.start ?? 0); const end = Number(raw.end ?? Number.POSITIVE_INFINITY); if (!Number.isFinite(start) || start < 0 || !(end > start)) throw new Error("invalid_range"); return { start, end }; }

export type { SimulatorResponse, SimulatorSnapshot, EngineNote, EngineTrack } from "./index.ts";
