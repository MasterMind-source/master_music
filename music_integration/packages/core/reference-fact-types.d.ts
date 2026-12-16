export type ReferenceFactRole = "melody" | "lead" | "harmony" | "bass" | "drums" | "strings";
export type ReferenceStemName = "vocals" | "drums" | "bass" | "guitar" | "piano" | "other" | "mix";

export type ReferenceNoteStatistics = {
  note_count: number;
  notes_per_second: number;
  pitch_range: [number, number] | null;
  velocity: { p10: number; p50: number; p90: number } | null;
  onset_offset_ms: { mean: number; std: number; p10: number; p90: number } | null;
};

export type ReferenceStemSignal = {
  integrated_lufs: number | null;
  active_lufs: number | null;
  spectral_centroid_hz: number | null;
  stereo_width: number;
  spectrum_bands: Record<"sub" | "low" | "low_mid" | "mid" | "presence" | "air", number>;
};

export type ReferenceFactProfile = {
  schema_version: 1;
  evidence_layer: "fact";
  event_source: "transcription" | "heuristic_transcription" | "unavailable";
  timing_basis: "nearest_grid_pulse" | "unavailable";
  tracks: Array<ReferenceNoteStatistics & { track_index: number; role: ReferenceFactRole }>;
  roles: Partial<Record<ReferenceFactRole, ReferenceNoteStatistics>>;
  stems: Partial<Record<ReferenceStemName, ReferenceStemSignal>>;
};

export type MidiReferenceFactProfile = {
  schema_version: 2;
  evidence_layer: "fact";
  event_source: "midi";
  bpm: number;
  meter: { numerator: number; denominator: number };
  trim_beats: number;
  duration_seconds: number;
  harmony: Array<{
    bar: number;
    start_beat: number;
    end_beat: number;
    pitch_class_beats: number[];
    bass: number | null;
    candidate: string;
    confidence: number;
    override?: string;
  }>;
};
