export const REFERENCE_BUNDLE_ACTIONS = ["learn_reference_bundle", "save_reference_bundle", "list_reference_bundles", "get_reference_bundle", "invalidate_reference_bundles", "suggest_reference_packs", "export_reference_fact_draft"] as const;

/** Request semantics shared by the transport and both workbench entry points. */
export function audioOperation(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "music_style" && input.action === "learn_reference_bundle" && (input.staged_ref || input.midi_overrides)) return undefined;
  if (tool === "music_analyze" && input.mode === "audio_transcribe" && input.list_providers_only === true) return "audio_transcription_providers";
  if (tool === "music_analyze" && (input.mode === "audio_read" || input.mode === "audio_transcribe")) return input.mode;
  if (tool === "music_style" && (input.action === "learn_audio" || input.action === "learn_form_audio" || input.action === "learn_reference_bundle")) return input.action;
  return undefined;
}

/** Library writes and audio jobs cannot mutate the active project's invariants. */
export function projectIndependentOperation(tool: string, input: Record<string, unknown>): string | undefined {
  if (tool === "music_analyze" && input.mode === "audio_transcribe" && input.project_import !== undefined) return undefined;
  return audioOperation(tool, input) ??
    (tool === "music_style" && (input.action === "learn_arranger" || REFERENCE_BUNDLE_ACTIONS.includes(input.action as never)) ? String(input.action) : undefined);
}

/** Scan every supported batch envelope before dispatching any step. */
export function batchAudioOperation(steps: unknown): string | undefined {
  if (!Array.isArray(steps)) return undefined;
  for (const raw of steps) {
    if (!raw || typeof raw !== "object") continue;
    const op = raw.op ?? raw.tool ?? raw.tool_name ?? raw.name;
    const input = { ...(raw.arguments ?? raw.args ?? raw.params ?? raw.input),
      ...Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined)) };
    const audio = audioOperation(op, input) ??
      (op === "music_style" && (REFERENCE_BUNDLE_ACTIONS.includes(input.action as never) || input.action === "import_reference_tracks") ||
        op === "music_arrange" && ["rearrange_with_style", "preview_midi", "import_midi"].includes(input.action) ? String(input.action) : undefined) ??
      (op === "music_batch" ? batchAudioOperation(input.steps) : undefined);
    if (audio) return audio;
  }
  return undefined;
}
