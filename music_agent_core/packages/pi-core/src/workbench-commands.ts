import { audioMeterNames, RECIPE_MIX_PRESETS } from "./v2-tool-schemas.ts";
import type { SoundInstaller } from "./sound-installer.ts";
import { projectIndependentOperation } from "../../integration-port/src/audio-operation.ts";
import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { extname, join } from "node:path";
import type { CapabilityPort, CapabilityResponse } from "../../integration-port/src/index.ts";
import type { MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { isWorkspaceRelativePath, resolveSafeWorkspaceWav, type LocalAudioPlayer } from "../../runtime-core/src/local-player.ts";
import { listWorkbenchTasks, type WorkbenchState, type WorkbenchStatePatch, type WorkbenchStateStore } from "../../runtime-core/src/workbench-state.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { buildTrackRoleMap, discoverHqPacks, referencePackCandidates, type WorkbenchTrack } from "./hq-packs.ts";
import type { AudioReadingEntry, AudioReadingStore, AudioSourceLocator, AudioReadingOverrides } from "../../runtime-core/src/audio-reading-store.ts";
import { redactAudioReading, toAuthorizedAudioRef } from "../../runtime-core/src/audio-reference.ts";
import { describeReadingOverrides, parseReadingOverrides, renderAudioReadingCard } from "./audio-reading-card.ts";
import { compactToolPayload, normalizeBatchSteps } from "./context-optimizer.ts";

export type WorkbenchNotify = (message: string, level?: "info" | "warning" | "error") => void;
type ToolInvoker = (tool: string, operationId: string, input: Record<string, unknown>, signal?: AbortSignal) => Promise<CapabilityResponse>;

type CommandStatus = CapabilityResponse["status"] | "needs_input" | "needs_reference";
type ReferenceSuggestions = Array<{ pack_id: string; score: number; matches: Array<{ role: string; reasons: string[] }> }>;

export interface WorkbenchCommandData {
  /** A tool confirmed a write to a project, reference asset, or sound-pack registry. */
  written: boolean;
  projectWritten: boolean;
  /** A submitted write still needs readback. Earlier writes may already be confirmed. */
  writeUncertain: boolean;
  missingFields?: string[];
  nextAction?: "choose_style" | "confirm_skeleton" | "choose_reference" | "preview_reference" |
    "save_reference" | "matches" | "choose_pack" | "generate" | "play" | "inspect";
  hints?: { text: string; bpm?: number };
  styleId?: string;
  styleCandidates?: string[];
  previewId?: string;
  bundleId?: string;
  packId?: string;
  matches?: ReferenceSuggestions;
  notesWritten?: number;
  revision?: number;
  checkpointId?: string;
  rearrangementOnly?: boolean;
  missingRoles?: string[];
  recoveryHint?: string;
  rollbackStatus?: string;
}

export interface WorkbenchCommandResult {
  ok: boolean;
  status: CommandStatus;
  code: string;
  data: WorkbenchCommandData;
  message: string;
}

type CommandWrite = { data: WorkbenchCommandData; project?: boolean };

class CommandCapabilityError extends Error {
  readonly response: CapabilityResponse;

  constructor(response: CapabilityResponse, message: string) {
    super(message);
    this.response = response;
  }
}

function commandData(): WorkbenchCommandData {
  return { written: false, projectWritten: false, writeUncertain: false };
}

function commandResult(data: WorkbenchCommandData, status: CommandStatus, code: string, message: string): WorkbenchCommandResult {
  return { ok: status === "succeeded", status, code, data, message: String(redactSecretsAndHostPaths(message)) };
}

function requireCommandSuccess(result: CapabilityResponse): Record<string, any> {
  const body = (result.result ?? {}) as Record<string, any>;
  if (result.status !== "succeeded" || result.error_code || body.error_code || body.partial_failure) {
    throw new CommandCapabilityError(result, [body.failed_stage, body.error_code ?? result.error_code ?? result.summary,
      body.partial_failure && body.saved === false ? "提取部分失败，未保存任何资产" : undefined].filter(Boolean).join(" · "));
  }
  return body;
}

function commandFailure(data: WorkbenchCommandData, command: string, error: unknown): WorkbenchCommandResult {
  const response = error instanceof CommandCapabilityError ? error.response : undefined;
  const body = response?.result as Record<string, any> | undefined;
  const details = body?.details;
  const checkpointId = details?.checkpoint_id ?? body?.checkpoint_id;
  if (typeof checkpointId === "string") data.checkpointId = checkpointId;
  if (response?.recovery_hint) data.recoveryHint = response.recovery_hint;
  const rollback = response?.rollback_status ?? body?.rollback_status ?? details?.rollback_status;
  if (typeof rollback === "string") data.rollbackStatus = rollback;
  if (data.writeUncertain || data.written || data.checkpointId) data.nextAction = "inspect";
  const status = data.writeUncertain || response?.status === "uncertain" ? "uncertain"
    : data.written || response?.status === "partial_failure" || body?.partial_failure ? "partial_failure"
    : response?.status === "rejected" ? "rejected" : "failed";
  const message = error instanceof Error ? error.message : String(error);
  return commandResult(data, status, response?.error_code ?? body?.error_code ?? command + "_failed",
    data.writeUncertain ? "写入结果待核对，请先检查当前状态。\n" + message : message);
}

function commandHints(text: string): NonNullable<WorkbenchCommandData["hints"]> {
  const bpm = /(?:\b(\d{2,3}(?:\.\d+)?)\s*(?:bpm\b|拍\/分钟)|(?:\bbpm\s*[:=]?|速度\s*[:：=]?)\s*(\d{2,3}(?:\.\d+)?)(?![\d.]))/iu.exec(text);
  return { text: String(redactAudioReading(text)), ...(bpm ? { bpm: Number(bpm[1] ?? bpm[2]) } : {}) };
}

const restyleRoutes: Readonly<Record<string, readonly [string, (typeof RECIPE_MIX_PRESETS)[number]]>> = {
  jazz_swing: ["jazz_combo_modular", "live_jazz"],
  lofi_jazz: ["jazz_combo_modular", "dry_lofi"],
  acoustic_folk: ["acoustic_folk_idiom", "v32_glued"],
  band_rock: ["band_rock_anthem", "v32_glued"],
  electronic: ["electronic_synthwave", "v32_glued"],
  guofeng: ["guofeng_ensemble", "wide_cinematic"],
  mandopop_ballad: ["mandopop_ballad_ensemble", "v32_glued"],
  cinematic: ["orchestral_symphonic", "wide_cinematic"],
  light_orchestral: ["orchestral_symphonic", "wide_cinematic"],
  pop_ballad: ["pop_ballad_band", "v32_glued"],
};

type RestyleArranger = {
  arranger_id: string;
  builtin: boolean;
  supported_styles: string[];
  supported_forms: string[];
  supported_meters: Array<{ numerator: number; denominator: number }>;
  delegatable_stages: string[];
  glue_roles: string[];
};

const restyleAliases: Readonly<Record<string, RegExp>> = {
  lofi_jazz: /\blo[ -]?fi(?: jazz)?\b|低保真/u,
  jazz_swing: /\b(?:swing|jazz)\b|爵士|摇摆/u,
  acoustic_folk: /\b(?:acoustic folk|folk)\b|民谣/u,
  band_rock: /\b(?:pop rock|band rock|rock)\b|摇滚/u,
  electronic: /\b(?:electronic|synthwave|edm)\b|电子|合成器浪潮/u,
  guofeng: /\b(?:guofeng|chinese traditional)\b|国风|中国风/u,
  mandopop_ballad: /\b(?:mandopop|mandarin ballad)\b|华语抒情|华语流行/u,
  cinematic: /\b(?:cinematic|film score)\b|电影配乐|电影感/u,
  light_orchestral: /\b(?:light orchestral|orchestral)\b|轻管弦|管弦乐/u,
  pop_ballad: /\b(?:pop ballad|ballad|pop)\b|流行抒情|流行/u,
};

function restyleCandidates(text: string): string[] {
  const explicit = [...text.matchAll(/\bstyle\s*[:=]\s*([\w.-]+)|风格\s*[:：=]\s*([a-z][\w.-]*)/giu)]
    .map((match) => match[1] ?? match[2]);
  if (explicit.length) return [...new Set(explicit)];
  const normalized = text.toLowerCase().replace(/_/gu, " ")
    .replace(/\bpop rock\b|流行摇滚/gu, "rock")
    .replace(/\bmandopop ballad\b|华语流行/gu, "mandopop")
    .replace(/\bmandarin ballad\b/gu, "mandopop")
    .replace(/\blo[ -]?fi jazz\b/gu, "lofi");
  return Object.entries(restyleAliases).filter(([, alias]) => alias.test(normalized)).map(([id]) => id);
}

const referenceProvider = /^(?:auto|deterministic_draft|basic_pitch_onnx|demucs_basic_pitch)$/u;
const referenceSelector = /^(?:last|[a-f0-9]+(?::.*)?)$/iu;
const audioFileHint = /\.(?:wav|mp3|flac|m4a|ogg|aiff?|aac|opus|wma)$/iu;

function imitateReferenceHints(text: string): string[] {
  // Quoted filenames may contain spaces, and a path containing "last" is one selector.
  const tokens = text.matchAll(/"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'，。！？,;<>()[\]{}]+)/gu);
  const selectors = new Set<string>();
  const prose: string[] = [];
  for (const match of tokens) {
    const token = (match[1] ?? match[2] ?? match[3]).replace(/[。！？!?]+$/u, "");
    if (/^(?:ref:\/\/|\/|\.\.?\/)/u.test(token) || audioFileHint.test(token)) selectors.add(token);
    else if (/^[a-f0-9]{16,}(?::.*)?$/iu.test(token)) selectors.add(token.includes(":") ? token : token.toLowerCase());
    else prose.push(token);
  }
  for (const match of text.matchAll(/(?:\baudio[ _-]?id|音频\s*id)\s*[:=：]?\s*([a-f0-9]+)\b/giu)) {
    selectors.add(match[1].toLowerCase());
  }
  if (/\b(?:last|latest|most recent)(?:\s+(?:audio|reference|recording|reading|track|clip|one|or|and)\b|$)|上一首|上一段|上次(?:读|的)?|最近(?:读|的|一首)|最后一次/iu.test(prose.join(" "))) {
    selectors.add("last");
  }
  return [...selectors];
}

export async function reopenWorkbenchProject(port: CapabilityPort, projectRef: string) {
  if (!isWorkspaceRelativePath(projectRef)) throw new Error("工作台工程引用无效");
  const open = await port.invoke({ operation: "project", operation_id: "tui:resume:" + randomUUID(), input: { action: "open", project_ref: projectRef } });
  if (open.status !== "succeeded") throw new Error(open.error_code ?? open.summary);
  const summary = await port.invoke({ operation: "inspect_view", operation_id: "tui:resume:" + randomUUID(), input: { view: "summary", include_notes: false } });
  const body = summary.result as Summary | undefined;
  const project = open.result as { project_ref?: string; session_id?: string } | undefined;
  const revision = summary.revision ?? body?.revision;
  if (summary.status !== "succeeded" || project?.project_ref !== projectRef || !body?.session_id ||
    body.session_id !== project.session_id || !Array.isArray(body.tracks) || typeof revision !== "number" ||
    !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error(summary.error_code ?? "工程摘要校验失败");
  }
  return { ...body, session_id: body.session_id, revision };
}

export interface Summary {
  readonly session_id?: string;
  readonly tracks?: readonly WorkbenchTrack[];
  readonly revision?: number;
  readonly timeline?: { bpm?: number };
}

interface CommandOptions {
  readonly taskId: string;
  readonly engineKind: WorkbenchState["engine_kind"];
  readonly invoke: ToolInvoker;
  readonly memory: MusicInvariantsMemory;
  readonly store?: WorkbenchStateStore;
  readonly initialState?: WorkbenchState;
  readonly resumedSummary?: Summary;
  readonly player?: Pick<LocalAudioPlayer,"status"|"play"|"stop">;
  readonly workspace?: string;
  readonly allowedAudioDirs?: readonly string[];
  readonly audioReadings?: AudioReadingStore;
  readonly packsRoot?: string;
  readonly packInstaller?: SoundInstaller;
  readonly workbenchesRoot?: string;
  readonly onArtifact?: (body: Record<string, unknown>) => void;
  readonly transportTool?: "music_audition_render";
}

export const AUDIO_READING_GUIDANCE =
  'For audio references, use music_analyze(mode="audio_read") with an authorized ref:// reference_path or a project-relative artifact. ' +
  'Prefer music_style(action="learn_audio") and music_style(action="learn_form_audio") to infer style and form directly from audio; use expected_sha256 and calibrated overrides when reusing a reading. ' +
  'Use music_analyze(mode="audio_transcribe", list_providers_only=true) to check mounted transcription engines before choosing one. Select basic_pitch_onnx for solo audio or demucs_basic_pitch for a full mix only when available; external weights are not assumed installed. ' +
  'Use music_analyze(mode="audio_transcribe") for draft MIDI, with output_artifact only when a disk output is requested. Always state transcription_tier, limitations and the need for human audition. ' +
  'Call all four audio operations separately from music_batch. Distinguish measured facts from musical inferences, and ask the user to confirm low-confidence or unknown findings by listening. ' +
  'Prefer user_overrides from <audio_reading_overrides> for the matching reading_key. Re-read with bpm_hint or meter_hint before relying on beat grids or chords after those corrections. ' +
  'For dense section timelines, columns describe each row and chord_symbols, when present, maps the encoded chord characters to chord names. ';

export const WORKBENCH_COMMANDS = {
  play: "本地试听 /play [start_bar end_bar | project_rel_wav]",
  stop: "停止试听",
  pack: "HQ Sound Pack /pack [list | use <pack_id> | catalog [query] | install <pack_id> [--confirm <token>]]",
  tracks: "查看音轨、音色与混音摘要",
  export: "导出 /export [wav|midi|stems] [name]",
  read: "/read <path|current|list|fix> 阅读音频与校准",
  "learn-audio": "/learn-audio <last|audio_id|path> [style=<id>] [form=<id>] [assist=none|auto|basic_pitch_onnx|demucs_basic_pitch] 反推风格与曲式",
  imitate: "/imitate <参考提示|last|audio_id|path> [provider=auto] | save [allow-low-confidence] | matches | use <pack_id> | generate 参考曲预览与制作",
  transcribe: "/transcribe providers | <last|audio_id|path> [provider=auto|deterministic_draft|basic_pitch_onnx|demucs_basic_pitch] [out=<file.mid>]",
  tasks: "列出工作台任务及续作命令",
  restyle: "/restyle <风格描述> 或 /restyle <style_id> <JSON>，原位重编前需确认原曲骨架",
  fuse: "/fuse <JSON> 原位融合，JSON 提供 style_recipe、source_skeleton 和 skeleton_confirmed=true",
} as const;

export class WorkbenchCommands {
  private readonly options: CommandOptions;
  private state: WorkbenchState;
  private summary: Summary;
  private projectRef?: string;
  private transport = "idle";
  private playRequest = 0;
  private importedPackIds: string[] = [];
  private referenceSuggestions: ReferenceSuggestions = [];

  constructor(options: CommandOptions) {
    this.options = options;
    this.state = options.initialState ?? {
      schema_version: 1, task_id: options.taskId, engine_kind: options.engineKind, updated_at: "",
    };
    this.summary = options.resumedSummary ?? {};
    if (options.resumedSummary) this.projectRef = this.state.active_project_ref;
  }

  get status() {
    const local = this.options.player?.status.state;
    return {
      playState: this.options.engineKind === "lite" || local === "playing" ? local ?? "unavailable" : this.transport,
      pack: this.state.active_pack_id,
      tracks: this.summary.tracks?.length ?? 0,
      bpm: this.summary.timeline?.bpm,
      revision: this.summary.revision ?? 0,
      project: this.projectRef ? this.state.active_project_name ?? this.projectRef : undefined,
      artifact: this.projectRef ? this.state.last_exported_artifact : undefined,
    };
  }

  sessionState() {
    const pack = this.state.active_pack_id;
    return {
      ...(pack ? { active_pack: String(redactSecretsAndHostPaths(pack)) } : {}),
      ...(this.projectRef ? { export_stale: this.summary.revision !== this.state.last_exported_revision } : {}),
    };
  }

  private async update(patch: WorkbenchStatePatch): Promise<void> {
    this.state = this.options.store ? await this.options.store.update(patch) : { ...this.state, ...patch };
  }

  private async call(tool: string, input: Record<string, unknown>, signal?: AbortSignal, write?: CommandWrite): Promise<CapabilityResponse> {
    // An abort before dispatch leaves any earlier confirmed writes intact.
    signal?.throwIfAborted();
    let result: CapabilityResponse;
    try {
      result = await this.options.invoke(tool, "tui:" + randomUUID(), input, signal);
    } catch (error) {
      if (write) write.data.writeUncertain = true;
      throw error;
    }
    if (write) {
      const body = result.result as Record<string, any> | undefined;
      const rollback = result.rollback_status ?? body?.rollback_status ?? body?.details?.rollback_status;
      if (result.status === "succeeded" && !result.error_code && !body?.error_code && !body?.partial_failure) {
        if (result.revision_confirmed === false || body?.revision_confirmed === false) {
          write.data.writeUncertain = true;
          throw new CommandCapabilityError(result, "工程修订尚未确认，已停止后续操作。");
        }
        write.data.written = true;
        if (write.project) {
          write.data.projectWritten = true;
          write.data.revision = result.revision ?? body?.revision;
        }
      } else if (rollback === "uncertain" || result.status === "uncertain" ||
        (rollback !== "rolled_back" && (result.status === "partial_failure" || body?.partial_failure))) {
        write.data.writeUncertain = true;
      }
    }
    await this.observe(tool, input, result);
    return result;
  }

  async observe(tool: string, args: Record<string, unknown>, result: Pick<CapabilityResponse, "result" | "revision" | "status">): Promise<void> {
    const body = (result.result ?? {}) as Record<string, any>;
    if (tool === "music_batch" && Array.isArray(body.steps)) {
      const sent = normalizeBatchSteps(args.steps);
      for (const step of body.steps) {
        const params = sent[step.index];
        const response = step.response;
        if (!params || !response || response.error_code || ["failed", "rejected", "uncertain"].includes(response.status)) continue;
        await this.observe(String(params.op), params, {
          status: response.partial_failure ? "partial_failure" : "succeeded", result: response, revision: response.revision,
        });
      }
    }
    if (projectIndependentOperation(tool, args) || ["audio_reading", "audio_transcription_providers", "audio_transcription", "audio_style_learning", "audio_form_learning"].includes(body.report_kind)) {
      if (result.status === "succeeded" && !body.error_code && body.report_kind === "audio_reading") {
        await this.options.audioReadings?.saveReport(body, compactToolPayload("music_analyze", body), {
          source_locator: this.sourceLocator(args),
          requested_range_seconds: {
            start: typeof args.start_seconds === "number" ? args.start_seconds : undefined,
            end: typeof args.end_seconds === "number" ? args.end_seconds : undefined,
          },
          hints: { ...(typeof args.bpm_hint === "number" ? { bpm_hint: args.bpm_hint } : {}),
            ...(args.meter_hint ? { meter_hint: args.meter_hint as AudioReadingOverrides["meter"] } : {}) },
        });
      }
      return;
    }
    if (result.status !== "succeeded") return;
    const action = args.action;
    const changedProject = tool === "music_project" && (action === "create" || action === "open") ||
      tool === "music_create_project" || tool === "music_open_project";
    const closed = tool === "music_project" && action === "close" || tool === "music_close_project";
    if (changedProject || closed) {
      const projectRef = changedProject && typeof body.project_ref === "string" && isWorkspaceRelativePath(body.project_ref)
        ? body.project_ref : undefined;
      const sameProject = projectRef !== undefined && projectRef === this.projectRef;
      await this.stopLocal();
      this.projectRef = projectRef;
      this.transport = "idle";
      this.summary = {};
      await this.update({
        engine_kind: this.options.engineKind,
        active_project_ref: projectRef,
        active_project_name: projectRef
          ? (typeof args.name === "string" ? args.name : sameProject ? this.state.active_project_name : projectRef.split("/").at(-1))
          : undefined,
        ...(!sameProject ? {
          last_exported_artifact: undefined, last_exported_workspace_artifact: undefined, last_exported_revision: undefined,
          last_mix_wav_artifact: undefined, last_mix_wav_workspace_artifact: undefined,
          last_mix_wav_revision: undefined, last_mix_wav_sha256: undefined,
        } : {}),
      });
    }
    const revision = result.revision ?? body.revision;
    if (typeof revision === "number") this.summary = { ...this.summary, revision };
    if (Array.isArray(body.tracks)) this.summary = { ...this.summary, tracks: body.tracks };
    if (typeof body.timeline?.bpm === "number") this.summary = { ...this.summary, timeline: { bpm: body.timeline.bpm } };
    if (tool === "music_sound" && action === "pack_apply" && typeof args.pack_id === "string") {
      await this.update({ active_pack_id: args.pack_id });
    }
    if (tool === "music_audition_render" && typeof body.state === "string") {
      this.transport = body.state;
    }
    if (!(tool === "music_audition_render" && typeof action === "string" && action.startsWith("export_"))) return;
    this.options.onArtifact?.(body);
    const artifact = Array.isArray(body.stems) ? body.stems[0] : body;
    if (!this.projectRef || !artifact || typeof artifact.workspace_artifact !== "string" ||
      !isWorkspaceRelativePath(artifact.workspace_artifact) || !artifact.workspace_artifact.startsWith(this.projectRef + "/")) return;
    // Range previews have their own filenames and do not replace the full preview.
    if (typeof args.artifact === "string" && /^artifacts\/_preview_b\d+_\d+\.wav$/u.test(args.artifact)) return;
    const fullMix = tool === "music_audition_render" && action === "export_wav" &&
      !["start_bar", "end_bar", "start_beat", "end_beat", "start_seconds", "end_seconds", "start_samples", "end_samples"]
        .some((key) => args[key] !== undefined) &&
      typeof artifact.artifact === "string" && isWorkspaceRelativePath(artifact.artifact) &&
      extname(artifact.artifact).toLowerCase() === ".wav" &&
      artifact.workspace_artifact === this.projectRef + "/" + artifact.artifact;
    await this.update({
      ...(fullMix ? {
        last_mix_wav_artifact: artifact.artifact,
        last_mix_wav_workspace_artifact: artifact.workspace_artifact,
        last_mix_wav_revision: typeof revision === "number" ? revision : undefined,
        last_mix_wav_sha256: typeof artifact.sha256 === "string" && /^[a-f0-9]{64}$/iu.test(artifact.sha256) ? artifact.sha256 : undefined,
      } : {}),
      last_exported_artifact: typeof artifact.artifact === "string" ? artifact.artifact : undefined,
      last_exported_workspace_artifact: artifact.workspace_artifact,
      last_exported_revision: typeof revision === "number" ? revision : undefined,
    });
  }

  async readingOverridesContext(): Promise<string | undefined> {
    const readings = await this.options.audioReadings?.list();
    const overrides = readings?.flatMap(({ audio_id, reading_key, source_ref, user_overrides }) =>
      user_overrides ? [{ audio_id, reading_key, source_ref, user_overrides }] : []);
    return overrides?.length ? JSON.stringify(overrides).replaceAll("<", "\\u003c") : undefined;
  }

  async inspect(signal?: AbortSignal): Promise<Summary> {
    const result = await this.call("music_inspect", { view: "summary", include_notes: false }, signal);
    if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
    return { ...result.result as Summary, revision: result.revision ?? (result.result as Summary)?.revision };
  }

  private async play(args: string, notify: WorkbenchNotify): Promise<void> {
    const { player, workspace } = this.options;
    const ref = this.projectRef;
    if (!ref || !workspace || !player) throw new Error("请打开工程后再试听");
    const request = ++this.playRequest;
    const input = args.trim();
    const bars = input.match(/^(\d+)\s+(\d+)$/u);
    if (input && !bars) {
      if (!isWorkspaceRelativePath(input) || extname(input).toLowerCase() !== ".wav") {
        throw new Error("用法 /play [start_bar end_bar | project_rel_wav]，小节从 0 开始");
      }
      await player.play(resolveSafeWorkspaceWav(workspace, ref + "/" + input, ref));
      return;
    }
    const start = Number(bars?.[1]);
    const end = Number(bars?.[2]);
    if (bars && (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start)) {
      throw new Error("小节范围需要满足 0 ≤ start_bar < end_bar");
    }
    if (!bars) {
      const { revision } = await this.inspect();
      const cached = this.state.last_exported_workspace_artifact;
      if (cached && revision !== undefined && revision === this.state.last_exported_revision) {
        let file: string | undefined;
        try { file = resolveSafeWorkspaceWav(workspace, cached, ref); } catch {}
        if (file && request === this.playRequest) {
          await player.play(file);
          return;
        }
      }
    }
    if (request !== this.playRequest) return;
    notify("正在渲染试听 WAV…");
    const result = await this.call("music_audition_render", {
      action: "export_wav", artifact: bars ? "artifacts/_preview_b" + start + "_" + end + ".wav" : "artifacts/_preview_latest.wav",
      ...(bars ? { start_bar: start, end_bar: end } : {}),
    });
    const artifact = (result.result as { workspace_artifact?: string })?.workspace_artifact;
    if (request !== this.playRequest) return;
    if (this.projectRef !== ref || !artifact) throw new Error("当前工程的渲染结果缺少工作区 WAV 路径");
    await player.play(resolveSafeWorkspaceWav(workspace, artifact, ref));
  }

  private async stopLocal(): Promise<void> {
    this.playRequest += 1;
    await this.options.player?.stop();
  }

  async audition(args: string, notify: WorkbenchNotify): Promise<void> {
    const [action = "status", ...rest] = args.trim().split(/\s+/u).filter(Boolean);
    try {
      if (this.options.engineKind === "lite") {
        if (action === "play") await this.play(rest.join(" "), notify);
        else if (action === "stop" || action === "pause") await this.stopLocal();
        else if (action === "seek" || action === "loop") notify("Lite 区间试听请用 /play <start_bar> <end_bar>（从 0 开始）");
        else if (action === "status") {
          const status = this.options.player?.status;
          notify(["本地试听 " + (status?.state ?? "unavailable"), status?.state === "playing" ? status.elapsedSeconds + "s" : "", status?.error].filter(Boolean).join(" | "));
        } else throw new Error("用法 /audition play|stop|pause|status|seek|loop");
        return;
      }
      const tool = this.options.transportTool ?? "music_audition_render";
      const [first, last] = rest;
      const input = { action: "audition", transport_action: action };
      const result = await this.call(tool, {
        ...input,
        ...(action === "seek" ? { start_beat: Number(first ?? 0) } : {}),
        ...(action === "loop" ? {
          enabled: first !== "off" && first !== "false",
          ...(last !== undefined ? { start_beat: Number(first), end_beat: Number(last) } : {}),
        } : {}),
      });
      const body = result.result as { availability?: string; error_code?: string; state?: string; position_samples?: number; loop?: { enabled: boolean } };
      if (body?.availability === "unavailable") {
        this.transport = "unavailable";
        notify("实时试听不可用 (" + (body.error_code ?? "unavailable") + ")，请用 /play", "warning");
      } else {
        this.transport = body?.state ?? action;
        notify(["试听 " + action + " " + this.transport,
          body?.position_samples !== undefined ? "pos=" + body.position_samples : "",
          body?.loop ? "loop=" + (body.loop.enabled ? "on" : "off") : ""].filter(Boolean).join(" "));
      }
    } catch (error) {
      notify(String(redactSecretsAndHostPaths(String(error))), "error");
    }
  }

  async completions(command: keyof typeof WORKBENCH_COMMANDS, prefix: string) {
    let values: string[] = [];
    if (command === "play") {
      const ref = this.projectRef;
      const artifact = this.state.last_exported_workspace_artifact;
      values = ["0 4", ...(ref && artifact?.startsWith(ref + "/") && extname(artifact).toLowerCase() === ".wav"
        ? [artifact.slice(ref.length + 1)] : [])];
    }
    if (command === "imitate") values = ["last", "save", "save allow-low-confidence", "matches", "generate", ...this.referenceSuggestions.filter((item) => item.score > 0).map((item) => "use " + item.pack_id)];
    if (command === "read") values = ["current", "list", "fix last"];
    if (command === "export") values = ["wav", "midi", "stems"];
    if (command === "pack") {
      const ids = new Set([...this.importedPackIds, ...(await this.localPacks()).map((pack) => pack.pack_id)]);
      const catalog = this.options.packInstaller ? ["catalog", "install"] : [];
      values = ["list", "use", ...catalog, ...[...ids].sort().map((id) => "use " + id)];
    }
    return values.filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value }));
  }

  private localPacks() {
    return this.options.packsRoot ? discoverHqPacks(this.options.packsRoot) : Promise.resolve([]);
  }

  private installer() {
    if (!this.options.packInstaller) throw new Error("精选音色包安装目录不可用");
    return this.options.packInstaller;
  }

  async installFromTui(args: string, sessionId: string, notify: WorkbenchNotify) {
    const [action, id, flag, token, ...rest] = args.trim().split(/\s+/u);
    try {
      if (action !== "install" || !id || rest.length || (flag && (flag !== "--confirm" || !token))) {
        throw new Error("用法 /pack install <pack_id> [--confirm <token>]");
      }
      const installer = this.installer();
      if (token) {
        const result = await installer.confirm(sessionId, id, token);
        notify([result.pack_id, result.status, result.reason,
          result.status === "local_ready" ? "本地已就绪，可在 MCP + Lite 工作台注册" : undefined,
          result.status === "recovery_needed" ? "请检查注册状态，再重新预览并确认安装" : undefined,
        ].filter(Boolean).join(" · "), result.status === "recovery_needed" ? "warning" : "info");
        return;
      }
      const preview = await installer.preview(sessionId, id);
      notify([
        preview.pack.name + " · " + id + " @" + preview.pack.version,
        "下载总量 " + preview.totalSize + " bytes",
        "允许的 HTTPS 主机 " + preview.hosts.join(", "),
        "目标 " + preview.target,
        ...preview.pack.assets.map(({ filename, url, size_bytes, license }) => [
          filename + " · " + new URL(url).hostname + " · " + size_bytes + " bytes",
          license.name + " · " + license.attribution + " · " + license.terms + " · " + license.url,
        ].join("\n")),
        "两分钟内直接提交 /pack install " + id + " --confirm " + preview.token,
      ].join("\n"));
    } catch (error) {
      notify(String(redactSecretsAndHostPaths(error instanceof Error ? error.message : String(error))), "error");
    }
  }

  private async pack(args: string, notify: WorkbenchNotify): Promise<void> {
    const [action = "list", id, extra] = args.trim().split(/\s+/u).filter(Boolean);
    if (action === "catalog") {
      const catalog = await this.installer().catalog(args.trim().slice(action.length).trim());
      notify(catalog.map(({ pack, status, totalSize }) => [
        pack.pack_id + " · " + pack.name + " · " + status + " · " + totalSize + " bytes",
        ...pack.assets.map(({ filename, license }) => filename + " · " + license.name + " · " + license.attribution),
      ].join("\n")).join("\n\n") || "暂无匹配的精选音色包");
      return;
    }
    if (action === "install") throw new Error("请在 TUI 编辑器中直接提交 /pack install 命令");
    const local = await this.localPacks();
    if (!(action === "list" && !id) && !(action === "use" && id && !extra)) {
      throw new Error("用法 /pack [list | use <pack_id>]");
    }
    if (action === "list") {
      notify("本地 HQ Sound Packs\n" + (local.map((pack) => pack.pack_id + " · " + pack.name + " [" + pack.formats.join("/") + "]").join("\n") || "无"));
    }
    if (this.options.engineKind !== "lite") {
      notify("HQ Sound Pack 导入和套用使用 Lite 引擎，可用 --engine lite 启动", "warning");
      return;
    }
    const imported = await this.registeredPacks();
    if (action === "list") {
      notify("引擎已导入\n" + (imported.map((pack) => pack.pack_id + " · " + (pack.name ?? pack.pack_id)).join("\n") || "无"));
      return;
    }
    await this.usePack(id!, local, imported, notify);
  }

  private async registeredPacks(signal?: AbortSignal) {
    const body = requireCommandSuccess(await this.call("music_sound", { action: "pack_list" }, signal));
    const imported = (body.packs ?? []) as Array<{ pack_id: string; name?: string; roles?: Record<string, unknown> }>;
    this.importedPackIds = imported.map((pack) => pack.pack_id);
    return imported;
  }

  private async usePack(id: string, local: Awaited<ReturnType<WorkbenchCommands["localPacks"]>>,
    imported: Awaited<ReturnType<WorkbenchCommands["registeredPacks"]>>, notify: WorkbenchNotify, data?: WorkbenchCommandData, signal?: AbortSignal) {
    const installed = imported.find((pack) => pack.pack_id === id);
    const manifest = local.find((pack) => pack.pack_id === id);
    if (!installed) {
      if (!manifest) throw new Error("找不到 Sound Pack " + id);
      requireCommandSuccess(await this.call("music_sound", { action: "pack_import", path: manifest.manifestPath, allow_external_paths: true },
        signal, data && { data }));
      this.importedPackIds.push(manifest.pack_id);
    }
    if (this.projectRef) {
      const { tracks = [], revision } = await this.inspect(signal);
      if (tracks.length) {
        let roles = installed ? installed.roles : manifest?.roles;
        if (!roles) {
          const result = await this.call("music_sound", { action: "pack_get", pack_id: id }, signal);
          roles = (result.result as { pack?: { roles?: Record<string, unknown> } })?.pack?.roles;
        }
        const mapping = buildTrackRoleMap(tracks, roles ?? {});
        const pairs = tracks.flatMap((track) => Object.hasOwn(mapping.trackRoleMap, track.track_id)
          ? [mapping.trackRoleMap[track.track_id] + " → " + (track.name ?? track.track_id)] : []);
        notify(["角色映射 " + (pairs.join("，") || "无"),
          "缺少音轨的角色 " + (mapping.unmatchedRoles.join("，") || "无"),
          "未匹配音轨 " + (mapping.unmatchedTracks.map((track) => track.name ?? track.track_id).join("，") || "无")].join("\n"));
        if (!pairs.length) throw new Error("没有可安全套用的角色映射");
        requireCommandSuccess(await this.call("music_sound", {
          action: "pack_apply", pack_id: id, track_role_map: mapping.trackRoleMap, apply_default_mix: false,
          ...(revision !== undefined ? { expected_revision: revision } : {}),
        }, signal, data && { data, project: true }));
      }
    }
    signal?.throwIfAborted();
    if (this.state.active_pack_id !== id) await this.update({ active_pack_id: id });
    notify("已选择 Sound Pack " + id);
  }

  private sourceLocator(args: Record<string, unknown>): AudioSourceLocator | undefined {
    if (typeof args.reference_path === "string" && this.options.workspace) {
      return { kind: "reference", reference_path: toAuthorizedAudioRef(args.reference_path,
        this.options.allowedAudioDirs ?? [], this.options.workspace) };
    }
    if (typeof args.artifact === "string" && isWorkspaceRelativePath(args.artifact) && this.projectRef) {
      return { kind: "artifact", project_ref: this.projectRef, artifact: args.artifact };
    }
    return undefined;
  }

  private async audioSource(selector: string): Promise<{
    input: Record<string, unknown>; overrides: AudioReadingOverrides; analyzedRange?: AudioReadingEntry["analyzed_range_seconds"];
  }> {
    if (selector !== "last" && !/^[a-f0-9]+(?::.*)?$/iu.test(selector)) {
      if (!this.options.workspace) throw new Error("请以 --mode mcp 启动以使用音频工具");
      return { input: { reference_path: toAuthorizedAudioRef(selector, this.options.allowedAudioDirs ?? [], this.options.workspace) }, overrides: {} };
    }
    const entry = await this.options.audioReadings?.requireSource(selector);
    if (!entry) throw new Error("音频阅读存储不可用");
    const locator = entry.source_locator;
    let source: Record<string, unknown>;
    if (locator.kind === "reference") {
      if (!this.options.workspace) throw new Error("音频授权工作区不可用");
      source = { reference_path: toAuthorizedAudioRef(locator.reference_path, this.options.allowedAudioDirs ?? [], this.options.workspace) };
    } else {
      if (!this.projectRef || this.projectRef !== locator.project_ref) throw new Error("来源工程与活动工程不一致，请重新 /read 或直接传路径");
      source = { artifact: locator.artifact };
    }
    // Revalidate persisted calibration; private notes and timestamps never go on the wire.
    const raw = entry.user_overrides;
    const bpm = raw?.bpm;
    const meter = raw?.meter;
    const key = raw?.key_string;
    const filtered = {
      ...(typeof bpm === "number" && Number.isFinite(bpm) && bpm >= 40 && bpm <= 240 ? { bpm } : {}),
      ...(typeof key === "string" && /^[A-G][#b]?(?: major| minor)?$/u.test(key) ? { key_string: key } : {}),
      ...(meter && audioMeterNames.includes(meter.numerator + "/" + meter.denominator)
        ? { meter: { numerator: meter.numerator, denominator: meter.denominator } } : {}),
      ...(typeof raw?.downbeat_seconds === "number" && Number.isFinite(raw.downbeat_seconds) && raw.downbeat_seconds >= 0
        ? { downbeat_seconds: raw.downbeat_seconds } : {}),
    };
    const analyzedRange = entry.analyzed_range_seconds ?? entry.report.analyzed_range_seconds as AudioReadingEntry["analyzed_range_seconds"];
    // A compressed decode can end before the requested timestamp. Replay the original seek and duration.
    const range = entry.requested_range_seconds ?? analyzedRange;
    return { input: { ...source, expected_sha256: entry.sha256,
      ...(range?.start !== undefined ? { start_seconds: range.start } : {}),
      ...(range?.end !== undefined ? { end_seconds: range.end } : {}),
      ...(entry.hints?.bpm_hint !== undefined ? { bpm_hint: entry.hints.bpm_hint } : {}),
      ...(entry.hints?.meter_hint ? { meter_hint: entry.hints.meter_hint } : {}),
      ...(filtered.bpm !== undefined ? { bpm_hint: filtered.bpm } : {}),
      ...(filtered.meter ? { meter_hint: filtered.meter } : {}),
    }, overrides: filtered, analyzedRange };
  }

  private async learnOrTranscribe(command: "learn-audio" | "transcribe", args: string, notify: WorkbenchNotify, signal?: AbortSignal): Promise<void> {
    // A quoted source may contain spaces. Options are strictly key=value tokens.
    const match = /^\s*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))(?:\s+(.*))?$/u.exec(args);
    if (!match) throw new Error(WORKBENCH_COMMANDS[command]);
    const selector = match[1] ?? match[2] ?? match[3];
    const options = new Map<string, string>();
    for (const token of match[4]?.trim().split(/\s+/u).filter(Boolean) ?? []) {
      const option = /^(style|form|out|provider|assist)=([^=]+)$/u.exec(token);
      const allowed = command === "transcribe" ? ["out", "provider"] : ["style", "form", "assist"];
      if (!option || options.has(option[1]) || !allowed.includes(option[1])) {
        throw new Error(WORKBENCH_COMMANDS[command]);
      }
      options.set(option[1], option[2]);
    }
    const provider = options.get("provider");
    if (provider && !["auto", "deterministic_draft", "basic_pitch_onnx", "demucs_basic_pitch"].includes(provider)) throw new Error(WORKBENCH_COMMANDS.transcribe);
    const assist = options.get("assist");
    if (assist && !["none", "auto", "basic_pitch_onnx", "demucs_basic_pitch"].includes(assist)) throw new Error(WORKBENCH_COMMANDS[command]);
    if (command === "transcribe" && args.trim() === "providers") {
      const result = await this.call("music_analyze", { mode: "audio_transcribe", list_providers_only: true }, signal);
      if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
      const body = result.result as Record<string, any>;
      const providers = Array.isArray(body.providers) ? body.providers : [];
      notify(providers.map((item: any) => [
        `${item.id ?? "unknown"} · ${item.tier ?? "unknown"} · ${item.available ? "可用" : "不可用"}`,
        item.device ? `设备 ${item.device === "cuda" ? "CUDA" : item.device.toUpperCase()}` : undefined,
        item.reason ? String(redactAudioReading(item.reason)) : undefined,
        item.install_hint ? `挂载指引：${String(redactAudioReading(item.install_hint))}` : undefined,
      ].filter(Boolean).join("\n")).join("\n\n") || "未发现可用转谱引擎");
      return;
    }
    const output = options.get("out");
    if (output && (!/^[a-zA-Z0-9._-]{1,64}\.mid$/u.test(output) || output.includes(".."))) throw new Error("out 必须是受控的单个 .mid 文件名");
    const { input, overrides } = await this.audioSource(selector);
    if (command === "transcribe") {
      const result = await this.call("music_analyze", { mode: "audio_transcribe", ...input,
        ...(provider ? { provider } : {}), ...(output ? { output_artifact: output } : {}) }, signal);
      if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
      const body = result.result as Record<string, any>;
      notify(["转谱层级 " + body.transcription_tier + " · Provider " + body.provider,
        ...(Array.isArray(body.tracks) ? body.tracks.map((track: any) =>
          track.name + " · 音符 " + track.note_count + " · 音域 " + (track.pitch_range?.join("–") ?? "未知")) : []),
        ...(body.workspace_artifact || body.artifact ? ["MIDI 输出 " + (body.workspace_artifact ?? body.artifact)] : []),
        ...(body.limitations ?? []).map((value: string) => "局限 " + value),
        ...(body.warnings ?? []).map((value: string) => "提示 " + value), "需人工试听确认。",
      ].join("\n"));
      return;
    }
    for (const [kind, action] of [["style", "learn_audio"], ["form", "learn_form_audio"]] as const) {
      const label = kind === "style" ? "风格" : "曲式";
      try {
        const id = options.get(kind);
        const result = await this.call("music_style", { action, ...input, ...(Object.keys(overrides).length ? { overrides } : {}),
          ...(kind === "style" && assist ? { transcription_assist: assist } : {}),
          ...(id ? { save_as: id } : {}) });
        if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
        const body = result.result as Record<string, any>;
        notify(label + (body.saved ? "已保存 " : "预览 ") + (body.profile?.[kind + "_id"] ?? body[kind + "_id"] ?? "") +
          " · 置信度 " + body.confidence + (body.warnings?.length ? "\n提示 " + body.warnings.join(" · ") : "") + "\n需人工试听确认。");
      } catch (error) {
        notify(label + "失败：" + String(redactAudioReading(String(error))), "error");
      }
    }
  }

  private async referenceCall(input: Record<string, unknown>, signal?: AbortSignal, write?: CommandWrite): Promise<Record<string, any>> {
    return requireCommandSuccess(await this.call("music_style", input, signal, write));
  }

  async previewReference(selector: string, provider = "auto", name?: string, options: {
    source_mode?: "full_mix" | "solo_piano" | "solo_monophonic"; signal?: AbortSignal;
  } = {}) {
    return this.previewAudioSource(await this.audioSource(selector), provider, name, options);
  }

  private async previewAudioSource(
    { input: source, overrides, analyzedRange }: Awaited<ReturnType<WorkbenchCommands["audioSource"]>>,
    provider = "auto", name?: string, options: {
      source_mode?: "full_mix" | "solo_piano" | "solo_monophonic"; signal?: AbortSignal;
    } = {},
  ) {
    options.signal?.throwIfAborted();
    this.referenceSuggestions = [];
    await this.update({ reference_preview_id: undefined, reference_pack_id: undefined });
    const body = await this.referenceCall({ action: "learn_reference_bundle", ...source,
      ...(Object.keys(overrides).length ? { overrides } : {}), provider, ...(name ? { name } : {}),
      ...(options.source_mode ? { source_mode: options.source_mode } : {}) }, options.signal);
    options.signal?.throwIfAborted();
    if (typeof body.preview_id !== "string" || !body.bundle?.manifest) throw new Error("参考预览结果无效");
    const decodedRange = body.bundle.manifest.analyzed_range_seconds;
    if (analyzedRange && (decodedRange?.start !== analyzedRange.start || decodedRange?.end !== analyzedRange.end))
      throw new Error("参考曲分析范围已变化，请重新读取音频片段后再提取。");
    await this.update({ reference_preview_id: body.preview_id });
    return body;
  }

  async previewMidiReference(source: { staged_ref: string; source_sha256: string; name: string } |
      { preview_id?: string; bundle_id?: string; midi_overrides: object }, signal?: AbortSignal) {
    const body = await this.referenceCall({ action: "learn_reference_bundle", ...source }, signal);
    signal?.throwIfAborted();
    if (typeof body.preview_id !== "string" || body.bundle?.manifest?.source_type !== "midi")
      throw new Error("MIDI 参考预览结果无效");
    this.referenceSuggestions = [];
    await this.update({ reference_preview_id: body.preview_id, reference_pack_id: undefined });
    return body;
  }

  async saveReferencePreview(preview_id: string, allowLowConfidence: boolean, data?: WorkbenchCommandData, signal?: AbortSignal) {
    if (this.state.reference_preview_id !== preview_id) throw new Error("参考预览已变更，请重新提取并核对");
    const body = await this.referenceCall({ action: "save_reference_bundle", preview_id,
      ...(allowLowConfidence ? { allow_low_confidence_save: true } : {}) }, signal, data && { data });
    const bundleId = body.bundle.manifest.bundle_id as string;
    if (data) data.bundleId = bundleId;
    signal?.throwIfAborted();
    try {
      await this.bindReferenceBundle(bundleId);
    } catch (cause) {
      throw new Error("参考资产已保存，工作台绑定失败，请从已保存参考曲列表重新选择。", { cause });
    }
    return bundleId;
  }

  async bindReferenceBundle(bundleId: string) {
    await this.update({ reference_bundle_id: bundleId, reference_preview_id: undefined, reference_pack_id: undefined });
    this.referenceSuggestions = [];
  }

  private async referenceMatches(local: Awaited<ReturnType<WorkbenchCommands["localPacks"]>>, data: WorkbenchCommandData, signal?: AbortSignal) {
    const preview_id = this.state.reference_preview_id;
    const bundle_id = this.state.reference_bundle_id;
    if (!preview_id && !bundle_id) throw new Error("请先 /imitate last 预览参考曲");
    const body = await this.referenceCall({ action: "suggest_reference_packs", ...(preview_id ? { preview_id } : { bundle_id }),
      pack_candidates: referencePackCandidates(local) }, signal);
    this.referenceSuggestions = Array.isArray(body.suggestions) ? body.suggestions : [];
    data.matches = this.referenceSuggestions;
    const messages = ["Sound Pack 角色配对（建议，套用时由引擎验证）\n" + (this.referenceSuggestions.map((item) =>
      item.pack_id + " · " + item.score + "\n" + item.matches.map((match) => match.role + ": " + match.reasons.join(", ")).join("\n")
    ).join("\n") || "暂无候选音源包")];
    if (Array.isArray(body.installable_suggestions) && body.installable_suggestions.length) {
      const installable: Array<{ pack_id?: string; name: string; total_size_bytes: number; matched_roles: string[]; install_hint: string }> = body.installable_suggestions;
      const root = this.options.packsRoot ?? this.options.packInstaller?.root;
      const hints = await Promise.all(installable.map(async (item) => {
        const localDirectory = root && typeof item.pack_id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(item.pack_id) &&
          await lstat(join(root, item.pack_id)).then(() => true, () => false);
        const repair = localDirectory ? "本地包未注册或不可用，可重新安装以修复并注册。\n" : "";
        return item.name + " · " + item.total_size_bytes + " bytes · " + item.matched_roles.join(", ") + "\n" + repair + item.install_hint;
      }));
      messages.push("可安装的精选音色包\n" + hints.join("\n"));
    }
    return messages;
  }

  /** Shared by the slash command and callers that present their own guidance. */
  async executeImitate(args: string, signal?: AbortSignal): Promise<WorkbenchCommandResult> {
    const data = commandData();
    const input = args.trim();
    const messages: string[] = [];
    const finish = (status: CommandStatus, code: string, message: string) =>
      commandResult(data, status, code, [...messages, message].filter(Boolean).join("\n"));
    const guide = (status: "needs_input" | "needs_reference", code: string, fields: string[],
      nextAction: WorkbenchCommandData["nextAction"], message: string) => {
      Object.assign(data, { missingFields: fields, nextAction });
      return finish(status, code, message);
    };
    try {
      signal?.throwIfAborted();
      if (input === "matches") {
        if (!this.state.reference_preview_id && !this.state.reference_bundle_id) {
          return guide("needs_reference", "reference_missing", ["reference"], "preview_reference",
            "请先用 /imitate last 或指定音频路径预览参考曲，再查看音源配对。");
        }
        messages.push(...await this.referenceMatches(await this.localPacks(), data, signal));
        data.nextAction = this.state.reference_preview_id ? "save_reference" : "choose_pack";
        return finish("succeeded", "reference_matches", "");
      }
      if (/^save(?:\s+allow-low-confidence)?$/u.test(input)) {
        data.previewId = this.state.reference_preview_id;
        if (!data.previewId) {
          return guide("needs_reference", "reference_preview_required", ["preview_id"], "preview_reference",
            "请先用 /imitate last 或指定音频路径预览参考曲，核对参考 DNA 后再保存。");
        }
        const bundleId = await this.saveReferencePreview(data.previewId, input.endsWith("allow-low-confidence"), data, signal);
        data.nextAction = "matches";
        return finish("succeeded", "reference_saved", "参考资产已原子保存 " + bundleId + "，可 /imitate matches 查看配对");
      }
      if (/^save(?:\s|$)/u.test(input)) {
        return guide("needs_input", "invalid_save_option", ["save_option"], "save_reference",
          "请用 /imitate save 保存。试听确认低置信度结果后，可用 /imitate save allow-low-confidence。");
      }
      const use = /^use\s+([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})$/u.exec(input);
      if (input === "use") {
        return guide("needs_input", "pack_required", ["pack_id"], "choose_pack",
          "请先用 /imitate matches 查看可用音色包，再输入 /imitate use 加上音色包 ID。");
      }
      const packId = use?.[1];
      if (packId || input === "generate") {
        const bundleId = this.state.reference_bundle_id;
        if (!bundleId || this.state.reference_preview_id) {
          return guide("needs_reference", "confirmed_reference_required", ["bundle_id"],
            this.state.reference_preview_id ? "save_reference" : "preview_reference",
            "请先预览参考曲并用 /imitate save 确认当前参考资产。");
        }
        data.bundleId = bundleId;
        const { bundle } = await this.referenceCall({ action: "get_reference_bundle", bundle_id: bundleId }, signal);
        signal?.throwIfAborted();
        if (bundle.manifest.source_type === "midi" || bundle.manifest.validity !== "valid") {
          const midi = bundle.manifest.source_type === "midi";
          return guide("needs_reference", midi ? "audio_reference_required" : "reference_invalidated", ["audio_reference"], "preview_reference",
            midi ? "参考编曲需要音频参考曲。MIDI 可在参考曲面板选轨导入或生成项目参考 Skill。"
              : "参考曲校准已变更，请用 /imitate last 重新预览。");
        }
        if (packId) {
          data.packId = packId;
          if (this.options.engineKind !== "lite") throw new Error("参考音源配对的导入和套用需要 Lite 引擎");
          const local = await this.localPacks();
          messages.push(...await this.referenceMatches(local, data, signal));
          if (!this.referenceSuggestions.some((item) => item.pack_id === packId && item.score > 0)) {
            return guide("needs_input", "pack_match_required", ["pack_id"], "choose_pack", "请选择有可用角色匹配的音源包。");
          }
          await this.usePack(packId, local, await this.registeredPacks(signal), message => messages.push(message), data, signal);
          signal?.throwIfAborted();
          await this.update({ reference_pack_id: packId });
          data.nextAction = data.projectWritten ? "play" : "generate";
          return finish("succeeded", data.projectWritten ? "reference_pack_applied" : "reference_pack_prepared",
            data.projectWritten ? "音源配对已套用，可 /play 试听" : "音源包已准备，可 /imitate generate 创建编曲");
        }
        if (!bundle.skeleton?.tracks?.some((track: any) => track.notes?.length) || !bundle.skeleton?.time_mapping) {
          return guide("needs_reference", "reference_skeleton_required", ["reference_skeleton"], "preview_reference",
            "参考骨架缺少音符或时间映射，请重新预览参考曲并核对提取结果。");
        }
        if (this.projectRef && (await this.inspect(signal)).tracks?.length) {
          return guide("needs_input", "empty_project_required", ["empty_project"], "generate", "请在空工程中生成参考编曲。");
        }
        await this.generateReference(bundle, data, messages, signal);
        signal?.throwIfAborted();
        data.nextAction = "play";
        return finish("succeeded", "reference_generated", "已从精确参考骨架生成 " + data.notesWritten + " 个音符（固定 BPM），可 /play 试听。");
      }

      const providerOptions = [...input.matchAll(/"[^"\r\n]*"|'[^'\r\n]*'|(?<![^\s，。！？,;；])provider=([^\s，。！？,;；]*)/giu)]
        .filter((option) => option[1] !== undefined);
      const providerMatch = providerOptions[0];
      const provider = providerMatch?.[1]?.toLowerCase();
      if (providerOptions.length > 1 || (providerMatch && !referenceProvider.test(provider ?? ""))) {
        return guide("needs_input", "invalid_reference_provider", ["provider"], "preview_reference",
          "请选择有效的转谱 Provider，例如 provider=auto。");
      }
      const description = providerMatch
        ? (input.slice(0, providerMatch.index) + input.slice(providerMatch.index + providerMatch[0].length)).trim()
        : input;
      const exact = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))$/u.exec(description);
      const direct = exact?.[1] ?? exact?.[2] ?? exact?.[3];
      const selectors = direct && (exact?.[1] || exact?.[2] || referenceSelector.test(direct) ||
        direct.includes("/") || audioFileHint.test(direct))
        ? [direct.toLowerCase() === "last" ? "last" : direct] : imitateReferenceHints(description);
      if (description && (!direct || !selectors.includes(direct))) data.hints = commandHints(description);
      // A legacy positional filename may also be a single token without an extension.
      const selector = selectors[0] ?? direct;
      if (selectors.length > 1 || !selector) {
        return guide("needs_reference", selectors.length ? "reference_ambiguous" : "reference_required", ["reference"], "choose_reference",
          (selectors.length ? "找到多个参考来源，请指定其中一个。" : "请告诉我想参考哪段音频。") +
          "可输入「参考上次读取的音频」、/imitate last、音频 ID 或已授权的音频路径。路径含空格时请加引号。");
      }
      let source: Awaited<ReturnType<WorkbenchCommands["audioSource"]>>;
      try {
        source = await this.audioSource(selector);
      } catch (error) {
        return guide("needs_reference", "reference_unavailable", ["reference"], "choose_reference",
          "请从 /read list 选择一条音频记录，或提供已授权的音频路径。\n" + String(redactAudioReading(String(error))));
      }
      const body = await this.previewAudioSource(source, provider, undefined, { signal });
      data.previewId = body.preview_id;
      data.bundleId = body.bundle.manifest.bundle_id;
      data.nextAction = "save_reference";
      const skeleton = body.bundle.skeleton;
      messages.push("参考 DNA 预览 " + data.bundleId + " · 置信度 " + body.bundle.confidence +
        "\n完整骨架：" + skeleton.sections.length + " 段 / " + skeleton.bars.length + " 小节 / " + skeleton.tracks.length + " 轨" +
        "\nProvider " + body.bundle.manifest.amt.provider + " · " + body.bundle.manifest.amt.transcription_tier +
        "\n" + (body.bundle.warnings ?? []).join(" · ") + "\n请确认 DNA 后 /imitate save；低置信度需显式 /imitate save allow-low-confidence。");
      messages.push(...await this.referenceMatches(await this.localPacks(), data, signal));
      return finish("succeeded", "reference_previewed", "");
    } catch (error) {
      if (error instanceof CommandCapabilityError && error.response.error_code === "low_confidence_reference_requires_review") {
        return guide("needs_input", "low_confidence_reference_requires_review", ["allow_low_confidence_save"], "save_reference",
          "请先试听和核对低置信度参考预览，确认后可使用 /imitate save allow-low-confidence。");
      }
      const result = commandFailure(data, "imitate", error);
      return finish(result.status, result.code, result.message);
    }
  }

  private async generateReference(bundle: Record<string, any>, data: WorkbenchCommandData, messages: string[], signal?: AbortSignal) {
    // Explicit generation copies the normalized lossless skeleton through the existing public write tools.
    const write = async (tool: string, input: Record<string, unknown>) =>
      requireCommandSuccess(await this.call(tool, input, signal, { data, project: true }));
    if (!this.projectRef) {
      await write("music_project", { action: "create", name: "Reference production" });
      if (!this.projectRef) throw new Error("已创建工程，工作台未收到有效工程引用。");
    }
    const { bpm, meter } = bundle.skeleton.time_mapping;
    await write("music_project", { action: "set_timeline", bpm, ...meter });
    data.notesWritten = 0;
    for (const track of bundle.skeleton.tracks) {
      if (!track.notes.length) continue;
      const role = track.role === "melody" ? "lead" : track.role;
      const created = await write("music_arrange", { action: "create_track", kind: "midi", name: role + " · " + track.name });
      if (typeof created.track_id !== "string") throw new Error("参考音轨创建结果无效");
      const profile = bundle.style.role_profiles[role] ?? bundle.style.role_profiles.harmony;
      await write("music_sound", { action: "bind", track_id: created.track_id, sound_id: profile.sound_id,
        preset_id: profile.preset_id, allow_fallback: false });
      await write("music_arrange", { action: "edit_midi", track_id: created.track_id,
        notes: track.notes.map((note: any) => ({ pitch: note.pitch, start: note.start, length: note.length, velocity: note.velocity, channel: track.channel })) });
      data.notesWritten += track.notes.length;
    }
    const packId = this.state.reference_pack_id;
    if (packId && this.options.engineKind === "lite") {
      data.packId = packId;
      await this.usePack(packId, await this.localPacks(), await this.registeredPacks(signal), message => messages.push(message), data, signal);
    } else if (packId) {
      messages.push("HQ Sound Pack 导入和套用使用 Lite 引擎，可用 --engine lite 启动");
    }
  }

  async calibrateReading(selector: string, overrides: AudioReadingOverrides) {
    const store = this.options.audioReadings;
    if (!store) throw new Error("音频阅读存储不可用");
    const entry = await store.saveOverrides(selector, overrides);
    this.referenceSuggestions = [];
    await this.update({ reference_preview_id: undefined, reference_bundle_id: undefined, reference_pack_id: undefined });
    const range = entry.analyzed_range_seconds ?? entry.report.analyzed_range_seconds;
    const raw = entry.user_overrides!;
    const invalidated = await this.call("music_style", { action: "invalidate_reference_bundles", source_sha256: entry.sha256,
      analyzed_range_seconds: range, overrides: {
        ...(raw.bpm !== undefined ? { bpm: raw.bpm } : {}), ...(raw.key_string ? { key_string: raw.key_string } : {}),
        ...(raw.meter ? { meter: raw.meter } : {}),
        ...(raw.downbeat_seconds != null ? { downbeat_seconds: raw.downbeat_seconds } : {}),
      } });
    if (invalidated.status !== "succeeded") throw new Error("校准已保存，但参考资产失效同步失败，请重试：" + (invalidated.error_code ?? invalidated.summary));
    return entry;
  }

  async readReference(ref: string, range?: { start: number; end: number }) {
    if (!this.options.workspace) throw new Error("请以 --mode mcp 启动以阅读音频");
    return this.readSource({ reference_path: toAuthorizedAudioRef(ref, this.options.allowedAudioDirs ?? [], this.options.workspace) }, range);
  }

  private async readSource(source: { artifact: string } | { reference_path: string }, range?: { start: number; end: number }) {
    const result = await this.call("music_analyze", { mode: "audio_read", ...source,
      ...(range ? { start_seconds: range.start, end_seconds: range.end } : {}),
    });
    if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
    const report = redactAudioReading(result.result) as Record<string, unknown> | undefined;
    if (report?.report_kind !== "audio_reading" || typeof report.reading_key !== "string") throw new Error("音频阅读结果无效");
    const entry = await this.options.audioReadings?.find(report.reading_key);
    return { report, entry };
  }

  private async read(args: string, notify: WorkbenchNotify): Promise<void> {
    const store = this.options.audioReadings;
    if (!store) throw new Error("音频阅读存储不可用");
    const input = args.trim();
    if (!input) throw new Error(WORKBENCH_COMMANDS.read);
    if (input === "list") {
      const entries = await store.list();
      notify(entries.map((entry) => {
        const id = entries.some((other) => other !== entry && other.audio_id === entry.audio_id) ? entry.reading_key : entry.audio_id;
        const musical = entry.report.musical as { tempo?: { bpm?: number }; key?: { key_string?: string } };
        const range = entry.report.analyzed_range_seconds as { start: number; end: number };
        const calibration = entry.user_overrides ? "已校准 " + describeReadingOverrides(entry.user_overrides) : "未校准";
        return [id, entry.source_ref, range && range.start + "–" + range.end + "s",
          musical?.tempo?.bpm && musical.tempo.bpm + " BPM", musical?.key?.key_string, calibration].filter(Boolean).join(" · ");
      }).join("\n") || "暂无音频阅读记录");
      return;
    }
    const fix = /^fix\s+(\S+)\s*(.*)$/u.exec(input);
    if (input === "fix") throw new Error('用法 /read fix <audio_id|reading_key|last> [bpm=120] [key="C major"] [meter=4/4]');
    if (fix) {
      const overrides = parseReadingOverrides(fix[2]);
      const entry = await this.calibrateReading(fix[1], overrides);
      notify("已校准 " + entry.audio_id + " · " + describeReadingOverrides(entry.user_overrides!));
      if (overrides.bpm !== undefined || overrides.meter) notify("原拍网和和弦需要带新的 bpm_hint / meter_hint 重读。", "warning");
      return;
    }

    if (input === "current") {
      const artifact = this.state.last_mix_wav_artifact;
      if (!this.projectRef || !artifact || !isWorkspaceRelativePath(artifact) || extname(artifact).toLowerCase() !== ".wav") {
        throw new Error("当前工程尚无主混音 WAV，请先执行 /export wav");
      }
      const revision = Math.max(this.options.memory.snapshot().revision ?? -1, this.summary.revision ?? -1);
      if (revision >= 0 && this.state.last_mix_wav_revision !== undefined && this.state.last_mix_wav_revision !== revision) {
        notify("主混音 WAV 为 revision " + this.state.last_mix_wav_revision + "，当前工程为 revision " + revision, "warning");
      }
      const { report, entry } = await this.readSource({ artifact });
      notify(renderAudioReadingCard(report, entry?.user_overrides));
      return;
    }
    const path = /^(["'])(.*)\1$/u.exec(input)?.[2] ?? input;
    const { report, entry } = await this.readReference(path);
    notify(renderAudioReadingCard(report, entry?.user_overrides));
  }

  private async resolveLearnedRestyle(styleId: string, input: Record<string, unknown>, data: WorkbenchCommandData,
    signal?: AbortSignal): Promise<{ source: string; formId: string; revision?: number } | WorkbenchCommandResult> {
    const needs = (code: string, fields: string[], message: string) => {
      Object.assign(data, { missingFields: fields, nextAction: "choose_style" });
      return commandResult(data, "needs_input", code, message);
    };
    const { arranger_id, form_id } = input;
    if (arranger_id !== undefined && (typeof arranger_id !== "string" || !arranger_id.trim())) {
      return needs("restyle_arranger_required", ["arranger_id"], "请提供已保存的编曲器 ID（arranger_id）。");
    }
    if (form_id !== undefined && (typeof form_id !== "string" || !form_id.trim())) {
      return needs("restyle_form_required", ["form_id"], "请提供已保存的曲式 ID（form_id）。");
    }
    const revision = this.options.memory.snapshot().revision;
    const getStyle = (fields: Record<string, unknown>) => this.call("music_style", fields, signal);
    const { arrangers } = requireCommandSuccess(await getStyle({ action: "arranger_list", style_id: styleId })) as {
      arrangers: RestyleArranger[];
    };
    if (!Array.isArray(arrangers)) throw new Error("编曲库返回的列表无效。");
    const mapped = arrangers.filter((entry) => entry.builtin === false && (arranger_id === undefined
      ? entry.supported_styles.includes(styleId)
      : entry.arranger_id === arranger_id && (entry.supported_styles.includes(styleId) || entry.supported_styles.includes("*"))));
    if (!mapped.length) {
      return needs("restyle_arranger_required", ["arranger_id"],
        "曲风 " + styleId + " 缺少独立的编曲器映射。请指定可用于该曲风的已保存 arranger_id，或先学习并关联编曲器。");
    }
    const style = requireCommandSuccess(await getStyle({ action: "get", style_id: styleId })).profile;
    if (style?.style_id !== styleId) throw new Error("曲风库返回的 style_id 与请求不一致。");
    const pairs = mapped.flatMap((entry) => {
      const forms = typeof form_id !== "string" ? entry.supported_forms.filter((id) => id !== "*")
        : [form_id].filter((id) => entry.supported_forms.includes(id) || entry.supported_forms.includes("*"));
      return [...new Set(forms)].map((formId) => ({ entry, formId }));
    });
    if (!pairs.length) {
      return needs("restyle_form_required", ["form_id"], "请提供编曲器支持的曲式 ID（form_id）。");
    }

    const state = await this.call("music_inspect", { view: "summary", include_notes: false }, signal);
    const summary = requireCommandSuccess(state);
    const liveRevision = state.revision ?? summary.revision;
    if (revision !== undefined && liveRevision !== undefined && revision !== liveRevision) {
      data.nextAction = "confirm_skeleton";
      data.missingFields = ["skeleton_confirmed"];
      return commandResult(data, "needs_input", "restyle_revision_changed", "工程已更新，请重新核对并确认原曲骨架。");
    }
    const { numerator, denominator, meter_map } = summary.timeline ?? {};
    if (!Number.isInteger(numerator) || numerator < 1 || numerator > 32 ||
      ![1, 2, 4, 8, 16, 32].includes(denominator) || meter_map?.length > 1) {
      data.nextAction = "confirm_skeleton";
      data.missingFields = ["meter"];
      return commandResult(data, "needs_input", "restyle_fixed_meter_required", "请确认工程采用有效的固定拍号。");
    }
    const meterMatches = pairs.filter(({ entry }) => !entry.supported_meters.length ||
      entry.supported_meters.some((meter) => meter.numerator === numerator && meter.denominator === denominator));
    if (!meterMatches.length) {
      return needs("restyle_arranger_meter_unsupported", ["arranger_id"],
        "请为工程的 " + numerator + "/" + denominator + " 拍号选择兼容的 arranger_id。");
    }
    const compatible = meterMatches.filter(({ entry }) => entry.delegatable_stages.includes("accompaniment") &&
      entry.delegatable_stages.includes("glue") && entry.glue_roles.includes("strings"));
    if (!compatible.length) {
      return needs("restyle_arranger_roles_unsupported", ["arranger_id"],
        "请指定支持鼓、贝斯、和声伴奏与弦乐编排的 arranger_id。");
    }
    if (compatible.length > 1) {
      const fields = [
        ...(new Set(compatible.map(({ entry }) => entry.arranger_id)).size > 1 ? ["arranger_id"] : []),
        ...(new Set(compatible.map(({ formId }) => formId)).size > 1 ? ["form_id"] : []),
      ];
      const choices = compatible.map(({ entry, formId }) => entry.arranger_id + " / " + formId).join("、");
      return needs("restyle_mapping_ambiguous", fields, "请指定 " + fields.join(" 和 ") + "。可选的编曲器 / 曲式组合为 " + choices + "。");
    }
    const [{ entry, formId }] = compatible;
    const form = requireCommandSuccess(await getStyle({ action: "form_get", form_id: formId })).form;
    if (form?.form_id !== formId) throw new Error("曲式库返回的 form_id 与请求不一致。");
    return { source: entry.arranger_id, formId, revision: liveRevision ?? revision };
  }

  /** Plain-text style requests can use a separately confirmed skeleton from the caller. */
  async executeRestyle(args: string, context: Record<string, unknown> = {}, signal?: AbortSignal): Promise<WorkbenchCommandResult> {
    const data = commandData();
    const text = args.trim();
    const positional = /^(\S+)\s+([\s\S]+)$/u.exec(text);
    let input = context;
    const startsWithJson = /^[\[{]/u;
    if (positional && startsWithJson.test(positional[2]) && !startsWithJson.test(text)) {
      data.styleId = positional[1];
      try {
        const parsed: unknown = JSON.parse(positional[2]);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object required");
        input = parsed as Record<string, unknown>;
      } catch {
        Object.assign(data, { missingFields: ["parameters"], nextAction: "confirm_skeleton" });
        return commandResult(data, "needs_input", "invalid_restyle_json",
          "请检查风格 ID 后面的 JSON 对象。也可以先直接输入风格描述，例如「温暖的爵士摇摆」。");
      }
    } else if (text && !startsWithJson.test(text)) {
      const candidates = restyleCandidates(text);
      if (candidates.length === 1) data.styleId = candidates[0];
      if (candidates.length > 1) data.styleCandidates = candidates;
      if (text !== data.styleId) data.hints = commandHints(text);
    }

    const missingFields = [
      ...(!data.styleId ? ["style_id"] : []),
      ...(!input.source_skeleton ? ["source_skeleton"] : []),
      ...(input.skeleton_confirmed !== true ? ["skeleton_confirmed"] : []),
    ];
    if (missingFields.length) {
      data.missingFields = missingFields;
      data.nextAction = data.styleId ? "confirm_skeleton" : "choose_style";
      return data.styleId
        ? commandResult(data, "needs_input", "confirmed_skeleton_required",
          "请先核对并确认原曲的段落、调性和和弦骨架（source_skeleton，skeleton_confirmed=true），确认后就能按目标风格重编。")
        : commandResult(data, "needs_input", data.styleCandidates ? "style_ambiguous" : "style_required",
          data.styleCandidates ? "识别到多个目标风格，请明确选一个：" + data.styleCandidates.join("、") + "。"
            : "请告诉我想改成什么风格，例如「爵士摇摆」「原声民谣」或「电影配乐」。");
    }

    const styleId = data.styleId!;
    try {
      const route = Object.hasOwn(restyleRoutes, styleId) ? restyleRoutes[styleId] : undefined;
      const preset = input.mix_preset === undefined ? route?.[1] ?? "v32_glued" : input.mix_preset;
      if (!RECIPE_MIX_PRESETS.some((allowed) => allowed === preset)) {
        Object.assign(data, { missingFields: ["mix_preset"], nextAction: "choose_style" });
        return commandResult(data, "needs_input", "restyle_mix_preset_invalid",
          "请选择有效的 mix_preset：" + RECIPE_MIX_PRESETS.join("、") + "。");
      }
      const mapping = route ? { source: route[0], formId: input.form_id ?? "compact_6part", revision: undefined }
        : await this.resolveLearnedRestyle(styleId, input, data, signal);
      if ("status" in mapping) return mapping;
      const { source, formId, revision } = mapping;
      const recipe = {
        form_layer: { form_id: formId },
        harmony_layer: { style_id: styleId, reharmonize_mode: input.reharmonize_mode ?? "keep" },
        arrangement_layers: { drums_groove: source, bass: source, harmony_comping: source, strings_pad: source, lead_phrasing: "inherit" },
        instrument_layer: {
          ...(input.pack_id === undefined ? {} : { pack_id: input.pack_id }),
          ...(input.role_sound_overrides === undefined ? {} : { role_sound_overrides: input.role_sound_overrides }),
        },
        mix_layer: { preset },
      };
      const body = await this.rearrange(input, recipe, { data, project: true }, signal, revision);
      data.checkpointId = typeof body.checkpoint_id === "string" ? body.checkpoint_id : undefined;
      data.rearrangementOnly = !body.lead_swing_adapted;
      data.nextAction = "play";
      const packs = input.pack_id === undefined && this.options.packInstaller
        ? await this.options.packInstaller.stylePacks(styleId).catch(() => []) : [];
      signal?.throwIfAborted();
      const suggestions = packs.map(({ pack, status }) => status === "registered"
        ? "pack_id=" + pack.pack_id : "/pack install " + pack.pack_id);
      return commandResult(data, "succeeded", "restyle_applied", this.rearrangedMessage(body) +
        (suggestions.length ? "\n" + styleId + " 音色包建议 · " + suggestions.join(" · ") : "") +
        (data.hints?.bpm !== undefined ? "\n本次重编沿用工程速度。目标速度 " + data.hints.bpm + " BPM 可另行调整。" : ""));
    } catch (error) {
      const result = commandFailure(data, "restyle", error);
      const missingAsset = result.code === "style_not_found" ? "style_id" : result.code === "form_not_found" ? "form_id" : undefined;
      if (missingAsset && !data.written && !data.writeUncertain) {
        Object.assign(data, { missingFields: [missingAsset], nextAction: "choose_style" });
        return commandResult(data, "needs_input", result.code, "请提供曲风库中已保存的 " + missingAsset + "。");
      }
      if (result.code === "pack_role_missing") {
        const response = error instanceof CommandCapabilityError ? error.response : undefined;
        const missing = (response?.result as { details?: { missing_roles?: string[] } } | undefined)?.details?.missing_roles;
        if (missing?.length) data.missingRoles = missing;
        if (!data.written && !data.writeUncertain) {
          Object.assign(data, { missingFields: ["role_sound_overrides"], nextAction: "choose_pack" });
          return commandResult(data, "needs_input", result.code, "pack_role_missing · 音色包 " + input.pack_id + " 缺少目标角色" +
            (missing?.length ? " " + missing.join(", ") : "") + "。请通过 role_sound_overrides 补齐，或选择其他 pack_id。");
        }
      }
      return result;
    }
  }

  private async rearrange(input: Record<string, unknown>, recipe: unknown, write?: CommandWrite, signal?: AbortSignal,
    revision = this.options.memory.snapshot().revision) {
    return requireCommandSuccess(await this.call("music_arrange", {
      action: "rearrange_with_style", style_recipe: recipe, source_skeleton: input.source_skeleton,
      ...Object.fromEntries(["apply_soundbox_mix", "calibrate_band", "allow_master", "allow_effects", "allow_automation"]
        .filter(key => input[key] === true).map(key => [key, true])),
      ...(input.balance_from_bundle_id === undefined ? {} : { balance_from_bundle_id: input.balance_from_bundle_id }),
      skeleton_confirmed: true, ...(input.allow_lead_swing === true ? { allow_lead_swing: true } : {}),
      expected_revision: revision,
    }, signal, write));
  }

  private rearrangedMessage(body: Record<string, any>): string {
    return "原位重编曲完成。" + (body.lead_swing_adapted ? "已调整主旋律 swing。" : "") +
      (typeof body.checkpoint_id === "string"
        ? " 回滚命令 /checkpoint restore " + body.checkpoint_id + (body.lead_swing_adapted ? "" : " --rearrangement") : "");
  }

  async run(command: keyof typeof WORKBENCH_COMMANDS, args: string, notify: WorkbenchNotify, signal?: AbortSignal): Promise<void> {
    try {
      if (command === "learn-audio" || command === "transcribe") await this.learnOrTranscribe(command, args, notify, signal);
      if (command === "imitate" || command === "restyle") {
        const result = await (command === "imitate" ? this.executeImitate(args, signal) : this.executeRestyle(args, {}, signal));
        const guided = result.status === "needs_input" || result.status === "needs_reference";
        notify(result.message, result.ok ? "info" : guided ? "warning" : "error");
        return;
      }
      if (command === "read") await this.read(args, notify);
      if (command === "fuse") {
        const input = JSON.parse(args) as Record<string, unknown>;
        if (!input || input.skeleton_confirmed !== true || !input.source_skeleton) {
          throw new Error("请提供已确认的 source_skeleton 和 skeleton_confirmed=true");
        }
        if (!input.style_recipe) throw new Error(WORKBENCH_COMMANDS.fuse);
        notify(this.rearrangedMessage(await this.rearrange(input, input.style_recipe)));
      }
      if (command === "play") await this.play(args, notify);
      if (command === "stop") {
        await this.stopLocal();
        if (this.options.engineKind === "ardour" && (this.projectRef || this.options.workspace)) await this.audition("stop", notify);
      }
      if (command === "pack") await this.pack(args, notify);
      if (command === "tracks") {
        const { tracks = [] } = await this.inspect();
        const locks = this.options.memory.snapshot().locked_scopes;
        notify(tracks.map((track) => {
          const locked = locks.some(({ target }) => target === "all" || target === track.track_id || target === track.name || target === track.role);
          const binding = track.sound_binding;
          const gain = track.mix?.volume_db ?? track.mix?.gain_db;
          return [
            (track.name ?? track.track_id) + " [" + track.track_id + "]", binding?.sound_id ? [binding.sound_id, binding.preset_id].filter(Boolean).join("/") : "",
            track.note_count === undefined ? "" : "notes=" + track.note_count, gain === undefined ? "" : "gain=" + gain + "dB",
            track.mix?.pan === undefined ? "" : "pan=" + track.mix.pan,
            track.mix?.mute === undefined ? "" : "mute=" + track.mix.mute, track.mix?.solo === undefined ? "" : "solo=" + track.mix.solo,
            locked ? "锁定" : "",
          ].filter(Boolean).join(" | ");
        }).join("\n") || "无音轨");
      }
      if (command === "export") {
        const [format = "wav", name, extra] = args.trim().split(/\s+/u).filter(Boolean);
        if (!["wav", "midi", "stems"].includes(format) || extra || (name && !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(name))) {
          throw new Error(WORKBENCH_COMMANDS.export);
        }
        const { revision = 0 } = await this.inspect();
        const base = name ?? (format === "stems" ? "stems" : "mix_v" + revision);
        const extension = format === "midi" ? ".mid" : ".wav";
        const path = "artifacts/" + base;
        const result = await this.call("music_audition_render", format === "stems"
          ? { action: "export_all_stems", directory: path }
          : { action: format === "midi" ? "export_midi" : "export_wav", artifact: path.toLowerCase().endsWith(extension) ? path : path + extension });
        const body = result.result as { artifact?: string; stem_count?: number };
        notify(format === "stems" ? "已导出 " + (body?.stem_count ?? 0) + " 个分轨至 " + path :
          "已导出 " + (body?.artifact ?? path) + (format === "wav" ? "，可直接 /play" : ""));
      }
      if (command === "tasks") {
        const tasks = this.options.workbenchesRoot ? await listWorkbenchTasks(this.options.workbenchesRoot) : [];
        notify(tasks.join("\n") || "暂无工作台任务");
      }
    } catch (error) {
      notify(String(["read", "learn-audio", "transcribe"].includes(command) ? redactAudioReading(String(error)) : redactSecretsAndHostPaths(String(error))), "error");
    }
  }
}
