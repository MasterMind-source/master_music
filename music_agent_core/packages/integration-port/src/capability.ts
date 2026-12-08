/** Capability and artifact records exposed by the versioned Integration port. */
export type CapabilityAvailability = "available" | "unavailable" | "unsupported";
export interface CapabilitySnapshot {
  readonly provider_version: string;
  readonly captured_at: string;
  readonly ttl: number;
  readonly engine_session_id: string;
  readonly backend_mode: string;
  readonly capability_fingerprint: string;
  readonly capabilities: Readonly<Record<string, CapabilityAvailability>>;
  readonly sounds: Readonly<Record<string, CapabilityAvailability>>;
  readonly effects: Readonly<Record<string, CapabilityAvailability>>;
}
export interface ArtifactLedgerEntry {
  readonly artifact_id: string;
  readonly relative_path: string;
  readonly engine_session_id: string;
  readonly engine_revision: number;
  readonly sha256: string;
  readonly created_by: "Agent Core";
  readonly availability: "available" | "unavailable";
  readonly technical_rendered: boolean;
  readonly human_listened: boolean;
}
export function isCapabilitySnapshotFresh(snapshot: CapabilitySnapshot, now = new Date()): boolean {
  return now.getTime() - new Date(snapshot.captured_at).getTime() <= snapshot.ttl;
}
