import type { AudioBounds, AudioClipRange } from "./native-audio";
import type { Summary } from "./desktop-types";
import type { ModelPick } from "./composer-options";

export const issues = [
  "too_loud",
  "too_quiet",
  "clipping",
  "masking",
  "timing",
  "dynamics",
  "stereo",
  "reverb",
  "transition",
] as const;
export type Finding = { track_id: string; start_bar: number; end_bar: number; category: (typeof issues)[number] };
export type Diagnosis = {
  heard: AudioClipRange[];
  unheard: AudioClipRange[];
  findings: Finding[];
  audit: {
    ebu_r128: { integrated_lufs: number | null; lra_lu: number; true_peak_dbtp: number };
    stems: { track_id: string; kind: string; peak_dbfs?: number; rms_dbfs?: number; status: string }[];
    blocking_flags: string[];
    warnings: string[];
  };
};
export type Phase = "render" | "audit" | "sample" | "listen" | "diagnose" | "refine" | "commit" | "cancel" | "abort";
export type RefineOptions = {
  revision: number;
  rounds: number;
  note: string;
  targetEndpoint: string;
  consent: boolean;
  bounds?: AudioBounds;
};
export type RefineState = {
  run: string;
  phase: Phase;
  running: boolean;
  sourceRevision: number;
  revision?: number;
  group_id?: string;
  diagnosis?: Diagnosis;
  message?: string;
};
export type ListenDesktop = {
  listenStatus(
    id: string,
    pick?: ModelPick,
  ): Promise<{ verified: boolean; enabled: boolean; destination?: string; endpointKey: string; auto: boolean }>;
  listenAuto(id: string, pick: ModelPick | undefined, endpoint: string | null): Promise<void>;
  listenRefine(
    id: string,
    pick: ModelPick | undefined,
    options: RefineOptions & { bounds: AudioBounds },
  ): Promise<void>;
  cancelRefine(id: string, run: string): Promise<void>;
  refineStates(id: string): Promise<Record<string, RefineState>>;
  onListenCapability(listener: () => void): () => void;
  onRefine(listener: (id: string, state?: RefineState) => void): () => void;
};
export function audibleTracks({ tracks }: Summary) {
  const solo = tracks.some((t) => t.mix.solo);
  return tracks.filter((t) => !t.mix.mute && (!solo || t.mix.solo));
}

export function refineBlock(state?: Summary) {
  if (state?.undoable_transaction_group !== true) return "当前引擎不支持分组撤销";
  if (!state.tracks.length) return "请先添加音轨";
  const tracks = audibleTracks(state);
  if (!tracks.length) return "没有可听音轨";
  if (tracks.some((t) => t.missing_dependency)) return "请先重连、更换或静音缺失音源的轨道";
}
export function roundLimit(auto: boolean, rounds: number) {
  if (!Number.isInteger(rounds) || rounds < 1 || rounds > (auto ? 1 : 2)) throw Error("听审轮次超限");
  return rounds;
}
export function refineBounds(duration: number, rounds: number): AudioBounds {
  if (!Number.isFinite(duration) || duration <= 0 || duration > 3600) throw Error("无效的听审时长");
  // Overlap grant partitions so windows of up to ten seconds can span a boundary.
  return {
    formats: ["mp3", "wav"],
    maxBytes: rounds * 2097152,
    maxTransmissions: rounds * 12,
    intervals: Array.from({ length: Math.max(1, Math.ceil((duration - 10) / 110)) }, (_, i) => ({
      start: i * 110,
      end: Math.min(duration, i * 110 + 120),
    })),
  };
}
