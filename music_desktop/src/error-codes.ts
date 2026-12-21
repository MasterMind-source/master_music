type ErrorGuidance = {
  readonly title: string;
  readonly summary: string;
  readonly steps: readonly string[];
};

const errorCodes = {
  "MM-MODEL-AUTH": {
    rawCodes: ["http_401", "http_403"],
    title: "模型服务鉴权失败",
    summary: "服务商拒绝了当前连接的访问权限。",
    steps: ["在模型连接设置中核对 API 密钥、服务地址和模型访问权限，再测试连接。"],
  },
  "MM-MODEL-PROXY": {
    rawCodes: ["http_407"],
    title: "模型代理鉴权失败",
    summary: "代理服务器要求有效的身份验证。",
    steps: ["检查模型连接使用的代理地址和凭据，再测试连接。"],
  },
  "MM-MODEL-LIMIT": {
    rawCodes: ["http_402", "http_429"],
    title: "模型服务额度或频率受限",
    summary: "服务商限制了当前请求。",
    steps: ["检查服务商账户余额、用量和频率限制。", "若达到频率限制，等服务商的限流窗口结束。"],
  },
  "MM-MODEL-FIRST-RESPONSE-TIMEOUT": {
    rawCodes: ["model_ttfb_timeout"],
    title: "模型首段响应超时",
    summary: "等待模型首段有效输出超过了时限。",
    steps: ["检查网络和代理，缩短输入或调低推理强度。"],
  },
  "MM-MODEL-STREAM": {
    rawCodes: ["model_idle_timeout", "model_stream_aborted", "model_empty_response"],
    title: "模型输出流异常",
    summary: "模型输出中断或未收到有效内容。",
    steps: ["在模型设置中测试连接，并确认服务商支持所选协议的流式输出。"],
  },
  "MM-MODEL-OUTPUT-LIMIT": {
    rawCodes: ["model_output_limit"],
    title: "模型输出达到上限",
    summary: "本轮输出被截断。",
    steps: ["核对已显示的回复与工具回执，把剩余编曲需求分成更小的段落。"],
  },
  "MM-MODEL-CONTEXT-LIMIT": {
    rawCodes: ["context_length_exceeded", "input_tokens_exceeded", "model_input_budget_exceeded"],
    title: "模型输入超过上限",
    summary: "本轮输入超出模型上下文或任务预算。",
    steps: ["精简输入，缩小音轨或小节范围，必要时压缩上下文或选择上下文更长的模型。"],
  },
  "MM-MODEL-SERVICE": {
    rawCodes: [],
    title: "模型服务暂时不可用",
    summary: "模型服务或网关返回了服务端错误。",
    steps: ["核对服务商运行状态，在模型设置中测试连接。"],
  },
  "MM-MODEL-REQUEST": {
    rawCodes: ["model_request_failed"],
    title: "模型请求失败",
    summary: "当前连接未能完成模型请求。",
    steps: ["在模型设置中核对服务地址、协议和模型名称，再测试连接。"],
  },
  "MM-ENGINE-UNAVAILABLE": {
    rawCodes: ["engine_exit", "engine_not_running", "adapter_closed", "engine_kind_mismatch", "realtime_backend_unavailable"],
    title: "音乐引擎不可用",
    summary: "引擎进程或实时音频后端未能提供服务。",
    steps: ["检查桌面引擎安装和音频设备设置。", "重新打开工程并核对当前修订与版本历史。"],
  },
  "MM-ENGINE-REVISION": {
    rawCodes: ["stale_expected_revision", "session_generation_mismatch"],
    title: "工程版本已变化",
    summary: "操作引用的工程修订或会话已过期。",
    steps: ["刷新当前工程，重新确认目标音轨、片段及小节范围。"],
  },
  "MM-ENGINE-RECOVERY": {
    rawCodes: ["recovery_required", "RECOVERY_REQUIRED", "write_interrupted", "write_outcome_uncertain", "missing_tool_receipt"],
    title: "工程操作需要核对",
    summary: "引擎或工具报告需要检查工程状态与操作回执。",
    steps: ["重新打开工程并核对磁盘状态和版本历史。", "按已确认的回执找出尚未完成的步骤。"],
  },
  "MM-ENGINE-LOCKED-SCOPE": {
    rawCodes: ["locked_scope", "locked_scope_violation"],
    title: "操作涉及已锁定范围",
    summary: "本次工具操作触及受保护的音轨或范围。",
    steps: ["在编曲台核对锁定范围，将修改目标限制在已授权的区域。"],
  },
  "MM-ENGINE-EXECUTION": {
    rawCodes: ["engine_failed", "ENGINE_BUSY", "instrument_missing", "resource_budget_exceeded"],
    title: "引擎操作未完成",
    summary: "引擎报告操作执行遇到问题。",
    steps: ["核对原始错误码、当前工程和引用的音源。", "若问题持续，导出脱敏诊断包以便排查。"],
  },
  "MM-AMT-CONFIGURATION": {
    rawCodes: ["amt_provider_not_configured", "amt_provider_configuration_invalid", "amt_python_unavailable",
      "amt_timeout_configuration_invalid", "invalid_transcription_provider_id", "transcription_provider_unavailable"],
    title: "扒谱组件未就绪",
    summary: "当前扒谱方案或本地运行环境不可用。",
    steps: ["核对扒谱方案、本地 Python（HME_AMT_PYTHON）和模型目录（HME_AMT_MODEL_DIR）。"],
  },
  "MM-AMT-WEIGHTS": {
    rawCodes: ["amt_model_weights_missing", "amt_model_weight_identity_mismatch", "amt_model_weight_hash_mismatch"],
    title: "扒谱模型权重不可用",
    summary: "本地权重缺失或与扒谱组件要求的版本不符。",
    steps: ["检查本地模型目录，安装与当前扒谱组件版本匹配的权重。"],
  },
  "MM-AMT-INPUT": {
    rawCodes: ["invalid_amt_stereo_pcm", "amt_audio_resource_limit_exceeded", "amt_stereo_resource_limit_exceeded",
      "transcription_note_limit_exceeded", "transcription_midi_size_limit_exceeded"],
    title: "参考音频超出扒谱处理范围",
    summary: "输入格式、音频大小或预期扒谱结果超出处理范围。",
    steps: ["确认音频能正常播放，选择更短的片段，必要时分段处理。"],
  },
  "MM-AMT-STORAGE": {
    rawCodes: ["amt_cache_invalid", "amt_stem_cache_quota_exceeded", "amt_audio_staging_quota_exceeded",
      "amt_staging_directory_unsafe", "amt_staging_lock_unavailable"],
    title: "扒谱临时存储异常",
    summary: "扒谱组件无法使用缓存或临时目录。",
    steps: ["检查缓存与临时目录的可用空间和写入权限，确认目录未被其他扒谱进程占用。"],
  },
  "MM-AMT-TIMEOUT": {
    rawCodes: ["transcription_provider_timeout"],
    title: "参考音频扒谱超时",
    summary: "扒谱组件未在时限内返回结果。",
    steps: ["选择更短的音频片段，并检查本机 CPU、内存和其他扒谱任务的占用。"],
  },
  "MM-AMT-WORKER": {
    rawCodes: ["amt_worker_failed", "amt_worker_invalid_json", "amt_worker_invalid_probe",
      "amt_worker_stdout_limit_exceeded", "amt_worker_stderr_limit_exceeded", "invalid_transcription_provider_output"],
    title: "扒谱组件执行异常",
    summary: "扒谱进程未返回可用结果。",
    steps: ["检查本地扒谱组件及依赖版本。", "若问题持续，记录原始错误码并导出脱敏诊断包。"],
  },
  "MM-AMT-CANCELLED": {
    rawCodes: ["audio_transcription_cancelled"],
    title: "参考音频扒谱已中止",
    summary: "本次扒谱流程已停止。",
    steps: ["核对当前已生成的扒谱结果与选中的音频片段。"],
  },
  "MM-UI-HISTORY-SAVE": {
    rawCodes: ["history_save_pending"],
    title: "聊天记录待保存",
    summary: "本轮聊天记录尚未完成保存。",
    steps: ["检查可用空间和目录权限，再使用「补存记录」保存本轮对话。"],
  },
  "MM-UI-CHAT": {
    rawCodes: ["chat_failed", "chat_start_failed", "chat_worker_exited", "chat_delta_handler_failed"],
    title: "桌面对话未完成",
    summary: "对话进程未能完成本轮处理。",
    steps: ["核对已收到的输出和工程回执。", "若问题持续，导出脱敏诊断包。"],
  },
  "MM-UI-TOOL": {
    rawCodes: ["timeout", "tool_request_failed", "write_not_started", "tool_calls_exceeded", "wall_clock_exceeded",
      "failure_loop_blocked"],
    title: "工具操作未完成",
    summary: "工具执行遇到错误、超时或达到任务预算。",
    steps: ["核对工具回执和目标范围，将未完成的需求拆成较小步骤。"],
  },
  "MM-UI-SKILL": {
    rawCodes: ["skill_digest_mismatch", "skill_budget_exhausted"],
    title: "参考技能加载受限",
    summary: "技能内容发生变化或超过本轮加载预算。",
    steps: ["核对已授权的技能版本，仅选择本轮需要的技能。"],
  },
  "MM-UI-UNKNOWN": {
    rawCodes: [],
    title: "本轮未完成",
    summary: "应用没有识别出本次错误类型。",
    steps: ["查看错误详情并核对当前工程状态。", "若问题持续，导出脱敏诊断包并记下原始错误。"],
  },
} as const satisfies Record<string, ErrorGuidance & { readonly rawCodes: readonly string[] }>;

export type UnifiedErrorCode = keyof typeof errorCodes;

const byRawCode = new Map<string, UnifiedErrorCode>();
for (const code of Object.keys(errorCodes) as UnifiedErrorCode[]) {
  for (const rawCode of errorCodes[code].rawCodes) byRawCode.set(rawCode, code);
}

// Only exact registered codes and model HTTP statuses belong to the diagnostic allowlist.
export function findUnifiedErrorCode(rawCode: string): UnifiedErrorCode | undefined {
  const registered = byRawCode.get(rawCode);
  if (registered) return registered;
  if (/^http_5\d\d$/.test(rawCode)) return "MM-MODEL-SERVICE";
  if (/^http_4\d\d$/.test(rawCode)) return "MM-MODEL-REQUEST";
  return undefined;
}

// Presentation only. The caller uses runtime settlement or receipts for write state and
// runtime action rules for retry. A code or its guidance carries neither decision.
export function describeError(error: { code?: string; details?: unknown }): ErrorGuidance & {
  readonly code: UnifiedErrorCode;
  readonly rawCode: string | undefined;
  readonly details: unknown;
} {
  const { code: rawCode, details } = error;
  const code = (rawCode === undefined ? undefined : findUnifiedErrorCode(rawCode)) ?? "MM-UI-UNKNOWN";
  const { title, summary, steps } = errorCodes[code];
  return { code, rawCode, details, title, summary, steps };
}
