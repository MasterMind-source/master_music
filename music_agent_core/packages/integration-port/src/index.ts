/** AIP-001 aligned Integration Port. All mutating requests carry an id and revision fence. */
export type OperationStatus = "succeeded" | "rejected" | "failed" | "uncertain" | "partial_failure";
export type CapabilityOperation =
  | "discover" | "sound_catalog" | "create_project" | "session_summary" | "set_timeline" | "set_tempo" | "set_time_signature"
  | "create_track" | "bind_sound" | "sound_bind" | "midi_edit" | "midi_range_replace" | "mix_update" | "mix_set"
  | "effect_set" | "save_verify" | "save" | "export_artifact" | "export_wav" | "export_stem" | "export_midi"
  | "audition" | "analyze_audio" | "analyze_midi" | "play" | "pause" | "stop" | "seek" | "loop" | "analyze" | "analyze_range" | "batch"
  | "open" | "reopen" | "close" | "inspect" | "simulate"
  | "project" | "inspect_view" | "sound" | "style" | "arrange" | "revise" | "mix" | "audition_render";

export interface CapabilityRequest {
  readonly operation: CapabilityOperation;
  /** Stable idempotency key. operation_id is canonical; operationId is retained for A01 compatibility. */
  readonly operation_id?: string;
  readonly operationId?: string;
  readonly expected_revision?: number;
  readonly locked_tracks?: readonly string[];
  readonly input?: unknown;
  readonly deadline?: number;
  readonly signal?: AbortSignal;
  readonly track_id?: string;
  readonly notes?: readonly unknown[];
  readonly artifact?: string;
  readonly stop_on_error?: boolean;
}
export interface CapabilityResponse {
  readonly operation_id: string;
  readonly operationId: string;
  readonly status: OperationStatus;
  readonly relativeArtifact?: string;
  readonly summary: string;
  readonly revision?: number;
  /** False when the port inferred the revision from the mutation rather than receiving it. */
  readonly revision_confirmed?: boolean;
  readonly result?: unknown;
  readonly error_code?: string;
  readonly error_category?: string;
  readonly retryable?: boolean;
  readonly recovery_hint?: string;
  readonly rollback_status?: string;
}
export interface EngineSnapshot {
  readonly revision: number;
  readonly history: readonly string[];
  readonly artifacts: Readonly<Record<string, string>>;
  readonly playing: boolean;
  readonly bpm: number;
  readonly time_signature: { readonly numerator: number; readonly denominator: number };
  readonly notes: readonly unknown[];
  readonly tracks: readonly unknown[];
  readonly backend: "Dummy" | "JACK";
  readonly vamp: boolean;
  readonly busy: boolean;
  readonly session_id: string;
}
export interface CapabilityEngine extends CapabilityPort {
  execute(request: Record<string, unknown>, signal?: AbortSignal): Promise<any>;
  readonly snapshot: any;
  inspectState?(): EngineSnapshot;
  assertConsistent?(): boolean;
  restart?(): void;
  readonly availableSounds?: readonly string[];
}

export interface EngineNote { readonly pitch: number; readonly start: number; readonly length: number; readonly velocity: number; }
export interface EngineTrack { readonly track_id: string; readonly role: string; readonly notes: readonly EngineNote[]; readonly sound_id?: string; readonly effects: readonly string[]; readonly volume: number; readonly pan: number; }
export interface SimulatorResponse { readonly request_id: string; readonly operation_id?: string; readonly expected_revision?: number; readonly op: string; readonly status: OperationStatus; readonly result?: unknown; readonly error_code?: string; readonly error_category?: string; readonly retryable?: boolean; readonly recovery_hint?: string; }
export interface SimulatorSnapshot extends EngineSnapshot { readonly notes: readonly EngineNote[]; readonly tracks: readonly EngineTrack[]; }

export interface CapabilityPort { invoke(request: CapabilityRequest, signal?: AbortSignal): Promise<CapabilityResponse>; }
export interface ProviderStep { readonly kind: "tool_call" | "text" | "stop" | "abort"; readonly name?: string; readonly text?: string; }
export interface DeterministicProvider { next(): ProviderStep; reset(): void; }
export * from "./capability.ts";
export * from "./mcp-client.ts";
