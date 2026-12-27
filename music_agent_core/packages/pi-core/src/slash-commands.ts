import type { CapabilityPort, CapabilityRequest, CapabilityResponse } from "../../integration-port/src/index.ts";
import { activeGlueRoles, defaultMelodyDirective, type MusicInvariantsMemory } from "../../music-domain/src/music-memory.ts";
import { activeArrangerOf, discoverArrangers, GENERIC_ARRANGER, resolveArrangementStrategy } from "../../music-domain/src/full-song-orchestrator.ts";
import { scanWorkbenchRecovery } from "../../runtime-core/src/pi-tui.ts";
import { redactSecretsAndHostPaths } from "../../runtime-core/src/security.ts";
import { APP_NAME } from "./branding.ts";
import type { RuntimeEngine } from "../../runtime-core/src/runtime.ts";
import type { ModelRouter } from "../../runtime-core/src/resilience.ts";
import type { ExecutionTracer } from "../../runtime-core/src/trace.ts";
import type { ExecutionBudgetSnapshot, ExecutionBudgetTracker } from "../../runtime-core/src/budget.ts";
import type { IsolatedPreferenceStore, PreferencePatch } from "../../runtime-core/src/preferences.ts";
import type { createMusicToolExecutor } from "./v2-tools-contract.ts";
import { WORKBENCH_COMMANDS, type WorkbenchCommands, type WorkbenchNotify } from "./workbench-commands.ts";

interface SlashCommandDependencies {
  readonly options: {
    readonly taskId: string;
    readonly runtime: RuntimeEngine;
    readonly capabilityPort?: CapabilityPort;
    readonly modelRouter?: ModelRouter;
    readonly preferences?: IsolatedPreferenceStore;
    readonly tracer?: ExecutionTracer;
    readonly budget?: ExecutionBudgetTracker;
    readonly onMemoryChanged?: () => Promise<void> | void;
  };
  readonly workbench: WorkbenchCommands;
  readonly setActiveUiCtx: (ui: any) => void;
  readonly uiNotify: (context: any) => WorkbenchNotify;
  readonly refreshStatusUi: (ui?: any) => void;
  readonly refreshLocalPackSummary: () => Promise<void>;
  readonly invokeCommand: (tool: string, id: string, input: Record<string, unknown>) => Promise<CapabilityResponse>;
  readonly musicMemory: MusicInvariantsMemory;
  readonly executeMusicTool: ReturnType<typeof createMusicToolExecutor>;
  readonly eventsDir: string;
  readonly modelRuntime: any;
  readonly getSession: () => any;
  readonly getBudgetMetrics?: () => { est_ctx_pct: number };
  readonly enqueueModelSwitch: (switchOperation: () => Promise<void>) => Promise<void>;
  readonly onManualModelSwitch?: () => void;
}

export function formatTraceOutput(
  trace: { tool_calls: number; failed_tool_calls: number; batch_hit_ratio: number; total_retries: number; total_duration_ms: number },
  budget: Pick<ExecutionBudgetSnapshot, "readonlyCacheHits" | "foldedToolResults" | "savedContextChars" |
    "rawInputTokens" | "settledMissInputTokens" | "rawCap" | "missCap">,
  estCtxPct: number,
): string {
  const input = budget.rawInputTokens === undefined ? "" :
    ` raw_input=${budget.rawInputTokens}/${budget.rawCap} miss_input=${budget.settledMissInputTokens}/${budget.missCap}`;
  return `trace: calls=${trace.tool_calls} failed=${trace.failed_tool_calls} batch_ratio=${trace.batch_hit_ratio} retries=${trace.total_retries} elapsed=${trace.total_duration_ms}ms${input} cache_hits=${budget.readonlyCacheHits} folded=${budget.foldedToolResults} saved_chars=${budget.savedContextChars} est_ctx_pct=${estCtxPct}`;
}

export function notifyProtectedCompaction(notify: WorkbenchNotify): void {
  notify("/compact 已在安全边界停止。没有可安全归档的完整回合，未闭合或受保护的工具调用组和待确认的写入链必须保留。"
    + "请先核对磁盘上已保存的工程和相关写入结果，确认后用 /new 开启新会话，从已核实的工程状态继续。", "warning");
}

export function registerSlashCommands(
  pi: any,
  registeredCommands: string[],
  builtinCommandOverrides: Map<string, any>,
  dependencies: SlashCommandDependencies,
): void {
  const { options, workbench, setActiveUiCtx, uiNotify, refreshStatusUi, invokeCommand, musicMemory,
    executeMusicTool, eventsDir, modelRuntime, getSession, refreshLocalPackSummary } = dependencies;
  const addCmd = (name: string, def: any) => {
    registeredCommands.push(name);
    if (name === "model" || name === "export") builtinCommandOverrides.set(name, def);
    pi.registerCommand(name, def);
  };

  for (const [name, description] of Object.entries(WORKBENCH_COMMANDS)) {
    const command = name as keyof typeof WORKBENCH_COMMANDS;
    addCmd(command, {
      description,
      getArgumentCompletions: (prefix: string) => workbench.completions(command, prefix),
      handler: async (args: string, ctx: any) => {
        setActiveUiCtx(ctx?.ui);
        await workbench.run(command, args, uiNotify(ctx));
        if (command === "pack" || command === "imitate") await refreshLocalPackSummary();
        refreshStatusUi();
      },
    });
  }

  addCmd("audition", {
    description: "试听控制 /audition play|pause|stop|status|seek|loop",
    getArgumentCompletions: (prefix: string) => ["play", "pause", "stop", "status", "seek", "loop", "loop off"]
      .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      await workbench.audition(args, uiNotify(ctx));
      refreshStatusUi();
    },
  });

  addCmd("summary", {
    description: "查看当前工程摘要、风格和导出记录",
    handler: async (_args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const notify = uiNotify(ctx);
      if (!options.capabilityPort) {
        notify("任务 " + options.taskId + "（离线模式），事件数=" + options.runtime.eventLog.length);
        return;
      }
      try {
        const { tracks = [] } = await workbench.inspect();
        const status = workbench.status;
        const inv = musicMemory.snapshot();
        notify([
          "工程 " + (status.project ?? "-") + " | rev=" + status.revision + " | BPM=" + (status.bpm ?? "-"),
          "音轨(" + tracks.length + ") " + (tracks.map((track) => track.name ?? track.track_id).join("，") || "无"),
          "风格 " + (inv.active_style_id ?? "-") + " | 音源包 " + (status.pack ?? "-") + " | 锁定区间 " + inv.locked_scopes.length,
          "最新导出 " + (status.artifact ?? "-") + " | 快照 " + (inv.active_checkpoint_id ?? "-"),
        ].join("\n"));
      } catch (error) {
        notify(String(error), "warning");
      }
      refreshStatusUi();
    },
  });

  addCmd("feedback", {
    description: "记录锚定 WAV 版本的人工听感反馈: /feedback <artifact> <听感说明>",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [art, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
      const text = rest.join(" ").trim();
      if (!art || !text) {
        ctx?.ui?.notify?.("用法: /feedback <artifact路径> <听感反馈>", "warning");
        return;
      }
      options.runtime.emit("task_progress", "ACTIVE", { feedback: { status: "submitted", artifact_id: art, text } }, `tui:feedback:${art}`, 0);
      musicMemory.addFeedback(art, text);
      await options.onMemoryChanged?.();
      await options.runtime.flush();
      ctx?.ui?.notify?.(`已记录对 ${art} 的听感反馈`, "info");
    },
  });

  addCmd("revise", {
    description: "基于当前工程发起受保护局部修订: /revise <修改要求>",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const instruction = args.trim();
      if (!instruction) {
        ctx?.ui?.notify?.("用法: /revise <具体局部修订要求>", "warning");
        return;
      }
      options.runtime.steer(instruction);
      await options.runtime.flush();
      const promptText = `请基于当前工程执行受保护局部修订（优先使用 music_inspect(view="track_detail") 切片查询与 music_revise 执行受保护修改，严格遵守 <music_invariants> 锁定区间，修订后通过 music_project(action="save") 保存并通过 music_audition_render(action="export_wav") 导出新版本 WAV）：${instruction}`;
      pi.sendUserMessage?.(promptText);
    },
  });

  addCmd("recover", {
    description: "扫描任务事件日志并检查崩溃恢复状态",
    handler: async (_args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const scan = await scanWorkbenchRecovery(eventsDir, options.taskId);
      ctx?.ui?.notify?.(`恢复扫描 task=${options.taskId}: status=${scan.status}${scan.reason ? ` (${scan.reason})` : ""}`, scan.requiresReadback ? "warning" : "info");
    },
  });

  addCmd("style", {
    description: "风格库管理 /style list | use <style_id> | learn <ref.mid> [save_as]",
    getArgumentCompletions: (prefix: string) => ["list", "use", "learn"].filter((value) => value.startsWith(prefix))
      .map((value) => ({ value, label: value })),
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [sub, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
      const action = sub ?? "list";
      if (action === "use" && rest[0]) {
        musicMemory.setActiveStyle(rest[0]);
        refreshStatusUi(ctx?.ui);
        ctx?.ui?.notify?.(`已切换当前风格锚点为 ${rest[0]}`, "info");
        return;
      }
      if (!options.capabilityPort) {
        ctx?.ui?.notify?.(`离线模式: 当前风格=${musicMemory.snapshot().active_style_id ?? "未设定"}`, "info");
        return;
      }
      try {
        if (action === "learn" && rest[0]) {
          const res = await invokeCommand("music_style", `tui:style:learn:${Date.now()}`, {
            action: "learn_midi", reference_paths: [rest[0]], ...(rest[1] ? { save_as: rest[1] } : {}),
          });
          const body = (res.result ?? {}) as Record<string, any>;
          const sid = body.profile?.style_id;
          if (sid) musicMemory.setActiveStyle(sid);
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已学习风格 ${sid ?? "-"} (BPM=${body.measured_facts?.bpms?.[0] ?? "-"}, key=${body.measured_facts?.estimated_key ?? "-"})`, "info");
          return;
        }
        const res = await invokeCommand("music_style", `tui:style:list:${Date.now()}`, { action: "list" });
        const styles = Array.isArray((res.result as any)?.styles) ? (res.result as any).styles : [];
        const seams = await invokeCommand("music_style", `tui:style:seams:${Date.now()}`, { action: "seam_list" });
        const presets = (seams.result as { arrangement_presets?: Array<{ preset_id: string }> })?.arrangement_presets ?? [];
        uiNotify(ctx)(`可用风格(${styles.length}) ${styles.map((s: { style_id: string }) => s.style_id).join(", ")}\nV3.1 编曲预设(${presets.length}) ${presets.map((preset) => preset.preset_id).join(", ")}`);
      } catch (error) {
        ctx?.ui?.notify?.(`风格操作失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
      }
    },
  });

  addCmd("checkpoint", {
    description: "工程快照管理: /checkpoint save [label] | list | restore <id> [--rearrangement]",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [sub, ...rest] = args.trim().split(/\s+/u).filter(Boolean);
      const action = sub ?? "list";
      if (!options.capabilityPort) {
        ctx?.ui?.notify?.(`离线模式快照: ${musicMemory.snapshot().checkpoints.join(", ") || "无"}`, "info");
        return;
      }
      try {
        if (action === "save") {
          const label = rest.join(" ").trim() || undefined;
          const res = await invokeCommand("music_project", `tui:ckpt:save:${Date.now()}`, { action: "checkpoint_save", ...(label ? { label } : {}) });
          const ckId = (res.result as any)?.checkpoint_id;
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已保存快照 ${ckId ?? "-"}`, "info");
        } else if (action === "restore" && rest[0]) {
          if (rest.length > 2 || (rest[1] && rest[1] !== "--rearrangement")) throw new Error("用法 /checkpoint restore <id> [--rearrangement]");
          const res = await invokeCommand("music_project", `tui:ckpt:restore:${Date.now()}`, {
            action: "checkpoint_restore", checkpoint_id: rest[0], ...(rest[1] ? { rearrangement_only: true } : {}),
          });
          if (res.status !== "succeeded") throw new Error(res.error_code ?? res.summary);
          refreshStatusUi(ctx?.ui);
          ctx?.ui?.notify?.(`已恢复快照 ${rest[0]}`, "info");
        } else {
          const res = await invokeCommand("music_project", `tui:ckpt:list:${Date.now()}`, { action: "checkpoint_list" });
          const list = Array.isArray((res.result as any)?.checkpoints) ? (res.result as any).checkpoints : [];
          ctx?.ui?.notify?.(`快照(${list.length}): ${list.map((c: any) => `${c.checkpoint_id}(${c.label})`).join(", ") || "无"}`, "info");
        }
      } catch (error) {
        ctx?.ui?.notify?.(`快照操作失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
      }
    },
  });

  addCmd("ab", {
    description: "A/B 零件拼装: /ab <checkpoint_id> <track_id> [start_bar end_bar]",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [ckptId, trackId, sb, eb] = args.trim().split(/\s+/u).filter(Boolean);
      if (!ckptId || !trackId) {
        ctx?.ui?.notify?.("用法: /ab <checkpoint_id> <track_id> [start_bar end_bar]", "warning");
        return;
      }
      if (!options.capabilityPort) {
        ctx?.ui?.notify?.("离线模式无法执行 A/B 拼装", "warning");
        return;
      }
      try {
        const res = await invokeCommand("music_project", `tui:ab:${Date.now()}`, {
            action: "cherry_pick",
            checkpoint_id: ckptId,
            track_id: trackId,
            ...(sb !== undefined && eb !== undefined ? { start_bar: Number(sb), end_bar: Number(eb) } : {}),
        });
        const body = (res.result ?? {}) as Record<string, any>;
        ctx?.ui?.notify?.(`A/B 拼装完成: copied=${body.copied_notes ?? 0} notes, protection_passed=${String(body.protection_passed)}`, "info");
      } catch (error) {
        ctx?.ui?.notify?.(`A/B 拼装失败: ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "error");
      }
    },
  });

  addCmd("arranger", {
    description: "查看或切换编排器 /arranger [list | use <id> [augment|delegate_stage] | generic]",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [action = "list", id, mode, ...extra] = args.trim().split(/\s+/u).filter(Boolean);
      const discovery = options.capabilityPort ? { invoke: (request: CapabilityRequest) =>
        invokeCommand("music_style", request.operation_id ?? "", request.input as Record<string, unknown>) } : undefined;
      const notify = (message: string, level = "info") => ctx?.ui?.notify?.(message, level);
      const blocked = () => notify("恢复门开启或有未完成写入，暂不能切换编排器。", "warning");
      try {
        if (action === "list" && !id) {
          const current = musicMemory.snapshot().active_arranger ?? GENERIC_ARRANGER;
          const available = await discoverArrangers(discovery);
          const entries = available.map((arranger) => {
            const source = arranger.source === "learned_midi" ? "learned" : arranger.source ?? "unknown";
            return `${arranger.arranger_id} (${arranger.supported_modes.join("/")}, source=${source}, glue_roles=${activeGlueRoles(arranger).join("/")})`;
          });
          notify(`当前编排器 ${current.arranger_id} (${current.mode}) | 专项包 ${entries.join(", ") || "无"}`);
          return;
        }
        const use = action === "use" && id && !extra.length && (mode === undefined || mode === "augment" || mode === "delegate_stage");
        if ((action !== "generic" || id) && !use) {
          notify("用法 /arranger list | use <id> [augment|delegate_stage] | generic", "warning");
          return;
        }
        if (!executeMusicTool.canSwitchArranger()) return blocked();
        const active = action === "generic" ? GENERIC_ARRANGER :
          activeArrangerOf(await resolveArrangementStrategy(discovery, { arranger_id: id, mode: mode as "augment" | "delegate_stage" | undefined }));
        if (action === "use" && active.mode === "generic") {
          notify(`编排器或模式不可用 ${id}${mode ? ` (${mode})` : ""}`, "warning");
          return;
        }
        if (!await executeMusicTool.switchArranger(active)) return blocked();
        notify(`已切换编排器 ${active.arranger_id} (${active.mode}, glue_roles=${activeGlueRoles(active).join("/")})`);
      } catch (error) {
        notify(`编排器操作失败 ${String(redactSecretsAndHostPaths(String(error))).slice(0, 140)}`, "warning");
      }
    },
  });

  addCmd("form", {
    description: "只读查看当前整曲曲式结构、段落状态与核心动机: /form",
    handler: async (_args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const snap = musicMemory.snapshot();
      const arranger = snap.active_arranger ?? GENERIC_ARRANGER;
      const formLabel = snap.active_form_id ?? "未设定";
      const secLines = snap.sections.length
        ? snap.sections
            .map(
              (s) =>
                `${s.name}[${s.start_bar}-${s.end_bar}](${s.status ?? "pending"}) ` +
                `melody_directive=${JSON.stringify(s.melody_directive ?? defaultMelodyDirective(s))} ` +
                `accompaniment_done=${s.accompaniment_done ?? "-"} lead_done=${s.lead_done ?? "-"}`,
            )
            .join(" -> ")
        : "暂无曲式段落";
      const motifSummary = snap.motifs.length
        ? ` | Motifs(${snap.motifs.length}): ${snap.motifs.map((m) => `${m.motif_id}@${m.section_id}:${m.summary}`).join("; ")}`
        : "";
      ctx?.ui?.notify?.(
        `曲式=${formLabel} | 编排器=${arranger.arranger_id} (${arranger.mode}) | 阶段=${snap.song_stage} | 总小节=${snap.total_bars} | 段落 ${secLines}${motifSummary}`,
        "info",
      );
    },
  });

  addCmd("lock", {
    description: "锁定保留段落/音轨: /lock list | add <track|all> <start_bar> <end_bar> [reason] | section <name_or_id> [reason] | clear",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const [sub, target, sb, eb, ...reasonParts] = args.trim().split(/\s+/u).filter(Boolean);
      const action = sub ?? "list";
      if (action === "clear") {
        musicMemory.clearLocks();
        await options.onMemoryChanged?.();
        refreshStatusUi(ctx?.ui);
        ctx?.ui?.notify?.("已清空所有锁定区间", "info");
        return;
      }
      if (action === "section" && target) {
        const restTokens = args.trim().slice("section".length).trim();
        const quoted = /^"([^"]+)"\s*(.*)$/u.exec(restTokens);
        const secQuery = quoted ? quoted[1]! : target;
        const secReason = quoted ? quoted[2]?.trim() : [sb, eb, ...reasonParts].filter(Boolean).join(" ").trim();
        const lock = musicMemory.lockSection(secQuery, secReason || undefined);
        if (!lock) {
          ctx?.ui?.notify?.(`未找到曲式段落 "${secQuery}"；请先运行 /form 查看段落名或 ID`, "warning");
          return;
        }
        await options.onMemoryChanged?.();
        refreshStatusUi(ctx?.ui);
        ctx?.ui?.notify?.(`已按段落锁定 ${secQuery}: ${lock.target}@${lock.start_bar}-${lock.end_bar} (${lock.reason})`, "info");
        return;
      }
      if (action === "add" && target && sb !== undefined && eb !== undefined) {
        const lock = musicMemory.lockScope({
          target,
          start_bar: Number(sb),
          end_bar: Number(eb),
          reason: reasonParts.join(" ") || "user_confirmed_keep",
        });
        await options.onMemoryChanged?.();
        refreshStatusUi(ctx?.ui);
        ctx?.ui?.notify?.(`已锁定 ${lock.target}@${lock.start_bar}-${lock.end_bar} (${lock.reason})`, "info");
        return;
      }
      const locks = musicMemory.snapshot().locked_scopes;
      ctx?.ui?.notify?.(`当前锁定(${locks.length}): ${locks.map((l) => `${l.target}@${l.start_bar}-${l.end_bar}`).join(", ") || "无"}`, "info");
    },
  });

  addCmd("model", {
    description: "多模型路由 /model list | use <role> | switch <role> <modelId>",
    getArgumentCompletions: (prefix: string) => [
      "list", ...["planner", "reviser", "fallback"].flatMap((role) => ["use " + role, "switch " + role]),
    ].filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      const notify = uiNotify(ctx);
      const router = options.modelRouter;
      if (!router) return notify("当前会话未配置模型路由");
      const [action = "list", role, modelId, extra] = args.trim().split(/\s+/u).filter(Boolean);
      const apply = dependencies.enqueueModelSwitch(async () => {
        const routes = router.list();
        if (action === "list" && !role) {
          notify("路由模型 " + routes.map((item) => item.role + "=" + item.providerId + "/" + item.modelId).join(", ") +
            (routes.length ? " | active=" + router.getActive().role : ""));
          return;
        }
        const route = routes.find((item) => item.role === role);
        if (!route || extra || !(action === "use" && !modelId || action === "switch" && modelId)) {
          throw new Error("用法 /model list | use <role> | switch <role> <modelId>");
        }
        const resolved = action === "use" ? modelRuntime.getModel(route.providerId, route.modelId) :
          modelRuntime.getModel(route.providerId, modelId) ??
          modelRuntime.getModels().find((item: any) => item.provider + "/" + item.id === modelId);
        if (!resolved || !await modelRuntime.checkAuth(resolved.provider)) throw new Error("目标模型未注册或 Provider 缺少鉴权");
        await getSession().setModel(resolved, { persist: false });
        if (action === "switch") {
          router.hotSwitch(route.role, {
            providerId: resolved.provider, modelId: resolved.id, baseUrl: resolved.baseUrl,
            ...(resolved.api === "openai-responses" || resolved.api === "openai-completions" ? { api: resolved.api } : {}),
            reasoning: resolved.reasoning, contextWindow: resolved.contextWindow, maxTokens: resolved.maxTokens,
          }, "slash_model_switch");
        }
        router.select(route.role);
        dependencies.onManualModelSwitch?.();
        refreshStatusUi();
        notify("已切换模型 " + route.role + " → " + resolved.provider + "/" + resolved.id);
      });
      try { await apply; }
      catch (error) { notify(String(error), "error"); }
    },
  });

  addCmd("prefs", {
    description: "隔离工作台偏好: /prefs show | set <key> <value>",
    handler: async (args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      if (!options.preferences) {
        ctx?.ui?.notify?.("未启用持久化偏好存储（默认内存配置）", "info");
        return;
      }
      const [sub, key, value] = args.trim().split(/\s+/u).filter(Boolean);
      if (sub === "set" && key && value !== undefined) {
        const patch: { -readonly [K in keyof PreferencePatch]: PreferencePatch[K] } = {};
        if (key === "default_backend" && (value === "jack" || value === "dummy")) patch.default_backend = value;
        else if (key === "default_engine" && (value === "lite" || value === "ardour")) patch.default_engine = value;
        else if (key === "tool_profile" && (value === "v2" || value === "compat")) patch.tool_profile = "v2";
        else if (key === "default_style_id") patch.default_style_id = value;
        else if (key === "auto_self_check") patch.auto_self_check = value === "true";
        else {
          ctx?.ui?.notify?.(`不支持的偏好键或值: ${key}=${value}`, "warning");
          return;
        }
        const updated = await options.preferences.update(patch);
        ctx?.ui?.notify?.(`已保存隔离偏好: ${JSON.stringify(updated)}`, "info");
        return;
      }
      const current = await options.preferences.load();
      ctx?.ui?.notify?.(`隔离偏好: engine=${current.default_engine ?? "lite"}, backend=${current.default_backend}, profile=${current.tool_profile}, style=${current.default_style_id ?? "-"}`, "info");
    },
  });

  addCmd("trace", {
    description: "查看当前任务工具调用耗时、batch 命中率与重试统计",
    handler: async (_args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      if (!options.tracer) {
        ctx?.ui?.notify?.("当前会话未挂载 ExecutionTracer", "info");
        return;
      }
      const s = options.tracer.summarize();
      const budget = options.budget?.snapshot();
      const estCtxPct = dependencies.getBudgetMetrics?.().est_ctx_pct ?? 0;
      ctx?.ui?.notify?.(formatTraceOutput(s, budget ?? { readonlyCacheHits: 0, foldedToolResults: 0, savedContextChars: 0 }, estCtxPct), "info");
    },
  });

  addCmd("music-help", {
    description: `查看 ${APP_NAME} 工作台快捷命令说明`,
    handler: async (_args: string, ctx: any) => {
      setActiveUiCtx(ctx?.ui);
      ctx?.ui?.notify?.(`${APP_NAME} | 直接输入自然语言创作 | /play | /stop | /audition | /tracks | /pack | /export | /tasks | /summary | /style | /restyle | /fuse | /checkpoint | /ab | /lock | /model | /feedback | /revise | /prefs | /trace | /recover | Esc 中断 | Ctrl+C 退出`, "info");
    },
  });
}

export function trustedPackInstallArgs(text: string): string | undefined {
  return /^\/pack[ \t]+(install(?:[ \t]+[^\r\n]*)?)$/u.exec(text.trim())?.[1];
}

export function installBuiltinCommandOverrides(
  CustomEditor: any, ctx: any, builtinCommandOverrides: Map<string, any>, submitPackInstall?: (args: string) => void,
): void {
  // Pi handles its built-in /model and /export before it reaches extension commands.
  ctx?.ui?.setEditorComponent?.((tui: any, theme: any, keybindings: any) => {
    class WorkbenchEditor extends CustomEditor {
      constructor() { super(tui, theme, keybindings); }
      handleInput(data: string): void {
        const submit = this.onSubmit;
        this.onSubmit = (text: string) => {
          const install = trustedPackInstallArgs(text);
          if (install !== undefined && submitPackInstall) {
            submitPackInstall(install);
            return;
          }
          const command = /^\/(model|export)(?:\s+(.*))?$/su.exec(text.trim());
          const override = command && builtinCommandOverrides.get(command[1]);
          if (!override) return submit?.(text);
          this.addToHistory(text);
          void override.handler(command[2] ?? "", ctx);
        };
        try { super.handleInput(data); }
        finally { this.onSubmit = submit; }
      }
    }
    return new WorkbenchEditor();
  });
  ctx?.ui?.addAutocompleteProvider?.((base: any) => ({
    triggerCharacters: base.triggerCharacters,
    getSuggestions: async (lines: string[], line: number, cursor: number, request: any) => {
      const match = /^\/(model|export)\s+(.*)$/u.exec(lines[line]?.slice(0, cursor) ?? "");
      const override = match && builtinCommandOverrides.get(match[1]);
      if (!override) return base.getSuggestions(lines, line, cursor, request);
      const prefix = match[2];
      const items = await override.getArgumentCompletions(prefix);
      return items.length ? { items, prefix } : null;
    },
    applyCompletion: base.applyCompletion.bind(base),
    shouldTriggerFileCompletion: base.shouldTriggerFileCompletion?.bind(base),
  }));
}
