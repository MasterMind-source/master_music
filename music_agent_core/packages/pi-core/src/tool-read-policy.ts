import { projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { normalizeBatchSteps } from "./context-optimizer.ts";

export function isVocalInspection(tool: string, params: Record<string, unknown>): boolean {
  return tool === "music_inspect" && params.view === "vocal_edits" ||
    tool === "music_analyze" && params.mode === "vocal_notes";
}

export function isVocalPreview(tool: string, params: Record<string, unknown>): boolean {
  return tool === "music_audition_render" && params.action === "preview_vocal";
}

// A stem render still needs the engine's playback and recovery fences. Only the
// desktop replay guard can treat this temporary render as a repeatable read.
export function isReadOnlyMusicTool(tool: string, params: Record<string, unknown>, purpose?: "dedup"): boolean {
  if (isVocalInspection(tool, params) || isVocalPreview(tool, params)) return true;
  if (tool === "music_analyze" && params.project_import !== undefined) return false;
  if (projectIndependentOperation(tool, params) === "audio_transcription_providers") return true;
  if (tool === "music_style" && ["save_reference_bundle", "invalidate_reference_bundles"].includes(String(params.action))) return false;
  if (params.save_as !== undefined || params.save === true || params.output_artifact !== undefined) return false;
  if (projectIndependentOperation(tool, params)) return true;
  if (tool === "music_batch") {
    const steps = normalizeBatchSteps(params.steps);
    return steps.length > 0 && steps.every((step) => isReadOnlyMusicTool(String(step.op), step, purpose));
  }
  if (["music_inspect", "music_session_summary", "music_discover", "music_sound_catalog", "music_analyze_audio", "music_analyze_midi"].includes(tool)) return true;
  if (tool === "music_analyze") return params.mode !== "stem_audit" || purpose === "dedup";
  const action = String(params.action ?? "");
  if (tool === "music_mix") return action === "effect_query";
  if (tool === "music_project") return action === "checkpoint_list";
  if (tool === "music_arrange") return ["preview_midi", "preview_bass_range", "discard_bass_preview"].includes(action);
  if (tool === "music_sound") return ["catalog", "search", "validate", "capabilities", "calibrate", "pack_list", "pack_get"].includes(action);
  if (tool === "music_style") return ["list", "get", "blueprint", "seam_list", "form_list", "form_get", "arranger_list", "arranger_get"].includes(action) ||
    (action === "learn_arranger" && !params.save && !params.save_as);
  if (tool === "music_audition") return (params.action ?? params.transport) === "status";
  if (tool === "music_audition_render") return action === "audition" && (params.transport_action ?? params.transport ?? "status") === "status";
  return false;
}
