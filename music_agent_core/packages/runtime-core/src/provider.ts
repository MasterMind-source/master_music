import { createHash } from "node:crypto";
import type { TaskEventEnvelope } from "./envelope.ts";
import type { TaskEventLog } from "./event-log.ts";

export interface ProviderProfile {
  readonly provider_id: string;
  readonly model_id: string;
  readonly protocol: "offline-deterministic" | "stdio-jsonl" | "native";
  readonly tools: readonly string[];
  readonly thinking: boolean;
  readonly context_window: number;
  readonly max_tokens: number;
  readonly usage: { readonly input: number; readonly output: number; readonly currency: string };
  readonly error_mapping: Readonly<Record<string, string>>;
}
export function validateProviderProfile(profile: ProviderProfile): ProviderProfile {
  if (!profile.provider_id || !profile.model_id || profile.context_window <= 0 || profile.max_tokens <= 0) throw new Error("invalid ProviderProfile");
  if (!profile.protocol || !Array.isArray(profile.tools)) throw new Error("invalid ProviderProfile protocol/tools");
  return Object.freeze({ ...profile, tools: Object.freeze([...profile.tools]), error_mapping: Object.freeze({ ...profile.error_mapping }) });
}
export class ProviderRegistry {
  private readonly profiles = new Map<string, ProviderProfile>();
  register(profile: ProviderProfile): ProviderProfile { const valid = validateProviderProfile(profile); this.profiles.set(valid.provider_id, valid); return valid; }
  get(providerId: string): ProviderProfile | undefined { return this.profiles.get(providerId); }
  list(): readonly ProviderProfile[] { return Object.freeze([...this.profiles.values()]); }
  async switchForTask(taskId: string, providerId: string, log?: Pick<TaskEventLog, "append" | "entries">): Promise<ProviderProfile> {
    const profile = this.get(providerId); if (!profile) throw new Error(`unknown provider profile: ${providerId}`);
    if (log) {
      const last = log.entries.at(-1);
      if (!last) throw new Error("cannot switch provider without task event log identity");
      const event = { ...last, event_id: `${taskId}:provider:${profile.provider_id}:${Date.now()}`, sequence: last.sequence + 1, event_type: "task_progress" as const, payload: { message: `provider switched to ${profile.provider_id}`, provider_id: profile.provider_id, profile_hash: createHash("sha256").update(JSON.stringify(profile)).digest("hex") }, created_at: new Date().toISOString() };
      await log.append(event as TaskEventEnvelope);
    }
    return profile;
  }
}

export const OFFLINE_PROVIDER_CATALOG: readonly ProviderProfile[] = Object.freeze([
  validateProviderProfile({ provider_id: "offline-deterministic", model_id: "replay-v1", protocol: "offline-deterministic", tools: ["simulate.capability"], thinking: false, context_window: 32768, max_tokens: 4096, usage: { input: 0, output: 0, currency: "USD" }, error_mapping: {} }),
  validateProviderProfile({ provider_id: "offline-deterministic-alt", model_id: "replay-v2", protocol: "offline-deterministic", tools: ["simulate.capability", "approval.submit"], thinking: true, context_window: 65536, max_tokens: 8192, usage: { input: 0, output: 0, currency: "USD" }, error_mapping: {} }),
]);
