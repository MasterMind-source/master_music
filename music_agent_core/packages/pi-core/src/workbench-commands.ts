import { audioMeterNames } from "./v2-tool-schemas.ts";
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
  imitate: "/imitate <last|audio_id|path> [provider=auto] | save [allow-low-confidence] | matches | use <pack_id> | generate 参考曲一体化预览与制作",
  transcribe: "/transcribe providers | <last|audio_id|path> [provider=auto|deterministic_draft|basic_pitch_onnx|demucs_basic_pitch] [out=<file.mid>]",
  tasks: "列出工作台任务及续作命令",
  restyle: "/restyle <style_id> <JSON> 原位重编曲，JSON 提供 source_skeleton 和 skeleton_confirmed=true",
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
  private referenceSuggestions: Array<{ pack_id: string; score: number; matches: Array<{ role: string; reasons: string[] }> }> = [];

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

  private async call(tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<CapabilityResponse> {
    const result = await this.options.invoke(tool, "tui:" + randomUUID(), input, signal);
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

  async inspect(): Promise<Summary> {
    const result = await this.call("music_inspect", { view: "summary", include_notes: false });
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
    const listed = await this.call("music_sound", { action: "pack_list" });
    if (listed.status !== "succeeded") throw new Error(listed.error_code ?? listed.summary);
    const imported = (listed.result as { packs?: Array<{ pack_id: string; name?: string; roles?: Record<string, unknown> }> })?.packs ?? [];
    this.importedPackIds = imported.map((pack) => pack.pack_id);
    if (action === "list") {
      notify("引擎已导入\n" + (imported.map((pack) => pack.pack_id + " · " + (pack.name ?? pack.pack_id)).join("\n") || "无"));
      return;
    }
    const installed = imported.find((pack) => pack.pack_id === id);
    const manifest = local.find((pack) => pack.pack_id === id);
    if (!installed) {
      if (!manifest) throw new Error("找不到 Sound Pack " + id);
      const importedResult = await this.call("music_sound", { action: "pack_import", path: manifest.manifestPath, allow_external_paths: true });
      if (importedResult.status !== "succeeded") throw new Error(importedResult.error_code ?? importedResult.summary);
      this.importedPackIds.push(manifest.pack_id);
    }
    if (this.projectRef) {
      const { tracks = [], revision } = await this.inspect();
      if (tracks.length) {
        let roles = installed ? installed.roles : manifest?.roles;
        if (!roles) {
          const result = await this.call("music_sound", { action: "pack_get", pack_id: id });
          roles = (result.result as { pack?: { roles?: Record<string, unknown> } })?.pack?.roles;
        }
        const mapping = buildTrackRoleMap(tracks, roles ?? {});
        const pairs = tracks.flatMap((track) => Object.hasOwn(mapping.trackRoleMap, track.track_id)
          ? [mapping.trackRoleMap[track.track_id] + " → " + (track.name ?? track.track_id)] : []);
        notify(["角色映射 " + (pairs.join("，") || "无"),
          "缺少音轨的角色 " + (mapping.unmatchedRoles.join("，") || "无"),
          "未匹配音轨 " + (mapping.unmatchedTracks.map((track) => track.name ?? track.track_id).join("，") || "无")].join("\n"));
        if (!pairs.length) throw new Error("没有可安全套用的角色映射");
        const applied = await this.call("music_sound", {
          action: "pack_apply", pack_id: id, track_role_map: mapping.trackRoleMap, apply_default_mix: false,
          ...(revision !== undefined ? { expected_revision: revision } : {}),
        });
        if (applied.status !== "succeeded") throw new Error(applied.error_code ?? applied.summary);
      }
    }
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

  private async learnOrTranscribe(command: "learn-audio" | "transcribe", args: string, notify: WorkbenchNotify): Promise<void> {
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
      const result = await this.call("music_analyze", { mode: "audio_transcribe", list_providers_only: true });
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
        ...(provider ? { provider } : {}), ...(output ? { output_artifact: output } : {}) });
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

  private async referenceCall(input: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, any>> {
    const result = await this.call("music_style", input, signal);
    const body = (result.result ?? {}) as Record<string, any>;
    if (result.status !== "succeeded" || body.partial_failure || body.error_code) {
      throw new Error([body.failed_stage, body.error_code ?? result.error_code ?? result.summary,
        body.partial_failure ? "提取部分失败，未保存任何资产" : undefined].filter(Boolean).join(" · "));
    }
    return body;
  }

  async previewReference(selector: string, provider = "auto", name?: string, options: {
    source_mode?: "full_mix" | "solo_piano" | "solo_monophonic"; signal?: AbortSignal;
  } = {}) {
    const { input: source, overrides, analyzedRange } = await this.audioSource(selector);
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

  async saveReferencePreview(preview_id: string, allowLowConfidence: boolean) {
    if (this.state.reference_preview_id !== preview_id) throw new Error("参考预览已变更，请重新提取并核对");
    const body = await this.referenceCall({ action: "save_reference_bundle", preview_id,
      ...(allowLowConfidence ? { allow_low_confidence_save: true } : {}) });
    const bundleId = body.bundle.manifest.bundle_id as string;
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

  private async referenceMatches(notify: WorkbenchNotify): Promise<void> {
    const preview_id = this.state.reference_preview_id;
    const bundle_id = this.state.reference_bundle_id;
    if (!preview_id && !bundle_id) throw new Error("请先 /imitate last 预览参考曲");
    const local = await this.localPacks();
    const body = await this.referenceCall({ action: "suggest_reference_packs", ...(preview_id ? { preview_id } : { bundle_id }),
      pack_candidates: referencePackCandidates(local) });
    this.referenceSuggestions = Array.isArray(body.suggestions) ? body.suggestions : [];
    notify("Sound Pack 角色配对（建议，套用时由引擎验证）\n" + (this.referenceSuggestions.map((item) =>
      item.pack_id + " · " + item.score + "\n" + item.matches.map((match) => match.role + ": " + match.reasons.join(", ")).join("\n")
    ).join("\n") || "暂无候选音源包"));
    if (Array.isArray(body.installable_suggestions) && body.installable_suggestions.length) {
      const installable: Array<{ pack_id?: string; name: string; total_size_bytes: number; matched_roles: string[]; install_hint: string }> = body.installable_suggestions;
      const root = this.options.packsRoot ?? this.options.packInstaller?.root;
      const hints = await Promise.all(installable.map(async (item) => {
        const localDirectory = root && typeof item.pack_id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(item.pack_id) &&
          await lstat(join(root, item.pack_id)).then(() => true, () => false);
        const repair = localDirectory ? "本地包未注册或不可用，可重新安装以修复并注册。\n" : "";
        return item.name + " · " + item.total_size_bytes + " bytes · " + item.matched_roles.join(", ") + "\n" + repair + item.install_hint;
      }));
      notify("可安装的精选音色包\n" + hints.join("\n"));
    }
  }

  private async imitate(args: string, notify: WorkbenchNotify): Promise<void> {
    const input = args.trim();
    if (input === "matches") { await this.referenceMatches(notify); return; }
    if (/^save(?: allow-low-confidence)?$/u.test(input)) {
      if (!this.state.reference_preview_id) throw new Error("请先 /imitate last 预览并确认 DNA");
      const bundleId = await this.saveReferencePreview(this.state.reference_preview_id, input.endsWith(" allow-low-confidence"));
      notify("参考资产已原子保存 " + bundleId + "，可 /imitate matches 查看配对");
      return;
    }
    const use = /^use ([a-zA-Z0-9][a-zA-Z0-9_.-]{0,127})$/u.exec(input);
    if (use || input === "generate") {
      if (!this.state.reference_bundle_id || this.state.reference_preview_id) throw new Error("请先 /imitate save 确认当前参考资产");
      const body = await this.referenceCall({ action: "get_reference_bundle", bundle_id: this.state.reference_bundle_id });
      if (body.bundle.manifest.source_type === "midi") throw new Error("请在参考曲面板选轨导入 MIDI 或生成项目参考 Skill");
      if (body.bundle.manifest.validity !== "valid") throw new Error("校准已变更，请重新 /imitate last");
      if (use) {
        if (this.options.engineKind !== "lite") throw new Error("参考音源配对的导入和套用需要 Lite 引擎");
        await this.referenceMatches(notify);
        if (!this.referenceSuggestions.some((item) => item.pack_id === use[1] && item.score > 0)) throw new Error("该音源包没有可用的角色匹配");
        await this.pack("use " + use[1], notify);
        await this.update({ reference_pack_id: use[1] });
        notify(this.projectRef ? "音源配对已套用，可 /play 试听" : "音源包已准备，可 /imitate generate 创建编曲");
        return;
      }
      if (!body.bundle.skeleton?.tracks?.some((track: any) => track.notes?.length) || !body.bundle.skeleton?.time_mapping) throw new Error("参考骨架缺少音符或时间映射");
      // Explicit generation copies the normalized lossless skeleton through the existing public write tools.
      if (this.projectRef && (await this.inspect()).tracks?.length) throw new Error("请在空工程中生成参考编曲");
      if (!this.projectRef) {
        const created = await this.call("music_project", { action: "create", name: "Reference production" });
        if (created.status !== "succeeded") throw new Error(created.error_code ?? created.summary);
      }
      const skeleton = body.bundle.skeleton;
      const write = async (tool: string, input: Record<string, unknown>) => {
        const result = await this.call(tool, input);
        if (result.status !== "succeeded") throw new Error(result.error_code ?? result.summary);
        return result.result as Record<string, any>;
      };
      const { bpm, meter } = skeleton.time_mapping;
      await write("music_project", { action: "set_timeline", bpm, ...meter });
      let notesWritten = 0;
      for (const track of skeleton.tracks) {
        if (!track.notes.length) continue;
        const role = track.role === "melody" ? "lead" : track.role;
        const created = await write("music_arrange", { action: "create_track", kind: "midi", name: role + " · " + track.name });
        if (typeof created.track_id !== "string") throw new Error("参考音轨创建结果无效");
        const profile = body.bundle.style.role_profiles[role] ?? body.bundle.style.role_profiles.harmony;
        await write("music_sound", { action: "bind", track_id: created.track_id, sound_id: profile.sound_id,
          preset_id: profile.preset_id, allow_fallback: false });
        await write("music_arrange", { action: "edit_midi", track_id: created.track_id,
          notes: track.notes.map((note: any) => ({ pitch: note.pitch, start: note.start, length: note.length, velocity: note.velocity, channel: track.channel })) });
        notesWritten += track.notes.length;
      }
      if (!notesWritten) throw new Error("参考骨架没有可生成的音符");
      if (this.state.reference_pack_id) await this.pack("use " + this.state.reference_pack_id, notify);
      notify("已从精确参考骨架生成 " + notesWritten + " 个音符（固定 BPM），可 /play 试听。");
      return;
    }
    const match = /^(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\S+))(?:\s+provider=(auto|deterministic_draft|basic_pitch_onnx|demucs_basic_pitch))?$/u.exec(input);
    if (!match || ["save", "use", "generate"].includes(match[3])) throw new Error(WORKBENCH_COMMANDS.imitate);
    const body = await this.previewReference(match[1] ?? match[2] ?? match[3], match[4]);
    const skeleton = body.bundle.skeleton;
    notify("参考 DNA 预览 " + body.bundle.manifest.bundle_id + " · 置信度 " + body.bundle.confidence +
      "\n完整骨架：" + skeleton.sections.length + " 段 / " + skeleton.bars.length + " 小节 / " + skeleton.tracks.length + " 轨" +
      "\nProvider " + body.bundle.manifest.amt.provider + " · " + body.bundle.manifest.amt.transcription_tier +
      "\n" + (body.bundle.warnings ?? []).join(" · ") + "\n请确认 DNA 后 /imitate save；低置信度需显式 /imitate save allow-low-confidence。");
    await this.referenceMatches(notify);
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

  async run(command: keyof typeof WORKBENCH_COMMANDS, args: string, notify: WorkbenchNotify): Promise<void> {
    try {
      if (command === "learn-audio" || command === "transcribe") await this.learnOrTranscribe(command, args, notify);
      if (command === "imitate") await this.imitate(args, notify);
      if (command === "read") await this.read(args, notify);
      if (command === "restyle" || command === "fuse") {
        const match = command === "restyle" ? /^(\S+)\s+([\s\S]+)$/u.exec(args.trim()) : undefined;
        if (command === "restyle" && !match) throw new Error(WORKBENCH_COMMANDS.restyle);
        const input = JSON.parse(match?.[2] ?? args) as Record<string, unknown>;
        if (!input || input.skeleton_confirmed !== true || !input.source_skeleton) {
          throw new Error("请提供已确认的 source_skeleton 和 skeleton_confirmed=true");
        }
        let recipe = input.style_recipe;
        if (match) {
          const styleId = match[1];
          const routes: Readonly<Record<string, readonly [string, string]>> = {
            jazz_swing: ["jazz_combo_modular", "live_jazz"],
            lofi_jazz: ["jazz_combo_modular", "dry_lofi"],
            acoustic_folk: ["acoustic_folk_idiom", "v32_glued"],
            band_rock: ["band_rock_anthem", "v32_glued"],
            electronic: ["electronic_synthwave", "v32_glued"],
            guofeng: ["guofeng_ensemble", "wide_cinematic"],
            mandopop_ballad: ["mandopop_ballad_ensemble", "v32_glued"],
            cinematic: ["orchestral_symphonic", "wide_cinematic"],
            light_orchestral: ["orchestral_symphonic", "wide_cinematic"],
          };
          const [source, mix] = Object.hasOwn(routes, styleId)
            ? routes[styleId]! : ["pop_ballad_band", "v32_glued"];
          recipe = {
            form_layer: { form_id: input.form_id ?? "compact_6part" },
            harmony_layer: { style_id: styleId, reharmonize_mode: input.reharmonize_mode ?? "keep" },
            arrangement_layers: { drums_groove: source, bass: source, harmony_comping: source, strings_pad: source, lead_phrasing: "inherit" },
            instrument_layer: {
              ...(input.pack_id === undefined ? {} : { pack_id: input.pack_id }),
              ...(input.role_sound_overrides === undefined ? {} : { role_sound_overrides: input.role_sound_overrides }),
            },
            mix_layer: { preset: input.mix_preset ?? mix },
          };
        }
        if (!recipe) throw new Error(WORKBENCH_COMMANDS.fuse);
        const result = await this.call("music_arrange", {
          action: "rearrange_with_style", style_recipe: recipe, source_skeleton: input.source_skeleton,
          ...Object.fromEntries(["apply_soundbox_mix", "calibrate_band", "allow_master", "allow_effects", "allow_automation"]
            .filter(key => input[key] === true).map(key => [key, true])),
          ...(input.balance_from_bundle_id === undefined ? {} : { balance_from_bundle_id: input.balance_from_bundle_id }),
          skeleton_confirmed: true, ...(input.allow_lead_swing === true ? { allow_lead_swing: true } : {}),
          expected_revision: this.options.memory.snapshot().revision,
        });
        if (result.status !== "succeeded") {
          if (match && result.error_code === "pack_role_missing") {
            const missing = (result.result as { details?: { missing_roles?: string[] } } | undefined)?.details?.missing_roles;
            throw new Error("pack_role_missing · 音色包 " + input.pack_id + " 缺少目标角色" +
              (missing?.length ? " " + missing.join(", ") : "") + "。请通过 role_sound_overrides 补齐，或选择其他 pack_id。");
          }
          throw new Error(result.error_code ?? result.summary);
        }
        const body = result.result as { checkpoint_id?: string; lead_swing_adapted?: boolean };
        const packs = match && input.pack_id === undefined && this.options.packInstaller
          ? await this.options.packInstaller.stylePacks(match[1]).catch(() => []) : [];
        const suggestions = packs.map(({ pack, status }) => status === "registered"
          ? "pack_id=" + pack.pack_id : "/pack install " + pack.pack_id);
        notify("原位重编曲完成。" + (body.lead_swing_adapted ? "已调整主旋律 swing。" : "") +
          " 回滚命令 /checkpoint restore " + body.checkpoint_id + (body.lead_swing_adapted ? "" : " --rearrangement") +
          (suggestions.length ? "\n" + match![1] + " 音色包建议 · " + suggestions.join(" · ") : ""));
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
