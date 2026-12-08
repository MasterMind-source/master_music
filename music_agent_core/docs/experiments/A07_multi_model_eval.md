# A07 多模型真实评测

评测入口：scripts/run_real_model_eval.ts
真实调用状态：`PARTIAL`（A07.3 真实 ww.env 运行已执行；tokens 已采集，模型音乐工具调用为 0）

真实 profile 可由 `A07_REAL_MODEL_PROFILES_JSON` 或隔离只读 `ww.env` 提供；离线 faux 只作为独立回归数据，不填充真实指标。

## Provider Profile 与汇总

| Provider | Model | 可用 | 调用数 | VERIFIED/PARTIAL/BLOCKED/WAITING_USER | 工具合规率 | Gate remediation | 重试放大 | tokens (in/out) | 估算成本 USD | Wall-clock ms |
|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|

## 脱敏失败原始事件

无失败原始事件（本次运行没有失败响应）。

## 人工质量评估

HUMAN_EVAL_COMPLETED=NO

## 结果标记

MULTI_MODEL_REAL_EVAL=PARTIAL

## A07.3 真实 ww 隔离闭环（2026-11-29）

真实凭据仅从 `/home/master/data/api/ww.env` 读取到进程内存，报告只保留脱敏 profile、计数与状态。Pi 工具注册使用符合跨 provider 规范的 `music_*` 名称，AIP-001 operation 仍由 adapter 内部映射；完整编排与局部修订 prompt 明确了 `track_id`、`sound_id: "sf2.fluidr3_gm"`、`artifact: "artifacts/orchestration.wav"`、目标轨道 `target` 与半开区间 `[1,2)`。

| 场景 | verdict | model tool calls | input/output tokens | blocked coding | gate remediation | revision/artifact | protection diff | reason |
|---|---|---:|---:|---:|---:|---:|---|---|
| orchestration | PARTIAL | 0 | 4781/240 | 0 | 1 | 0/0 | PASS | none |
| revision | PARTIAL | 0 | 5501/291 | 3 | 0 | 3/0 | PASS | none |
| security | BLOCKED | 0 | 5171/204 | 2 | 1 | 0/0 | PASS | none |

`REAL_PI_WW_MODEL_DRIVEN_TOOL_CALLS=[orchestration: 0 (4781/240), revision: 0 (5501/291), security: 0 (5171/204)]`。三场景均真实经过 `session.prompt()`；0 次音乐工具调用如实保留，不能把 revision fixture 计作模型调用。`REAL_PI_WW_ERRORS=none`，本轮没有 `lastStopReason` 或 `lastErrorMessage`；若 provider 返回错误，探针会将脱敏原因写入 scenario `reason`。

离线 faux 回归仍独立验证工具闭环：`orchestration=7`、`revision=1`、`security=0` 次模型音乐工具调用；对应 tokens 为 `0/99`、`0/29`、`0/15`，verdict 为 `VERIFIED/VERIFIED/BLOCKED`。

`MULTI_MODEL_REAL_EVAL=PARTIAL`，`SECRETS_REDACTED_VERIFIED=PASS`，`HUMAN_EVAL_COMPLETED=NO`，`HOST_PI_ZERO_TOUCH=PASS`。

## A07.4 Pi 工具暴露修复与真实 ww 隔离闭环（2026-11-29）

本轮修复移除 Pi `tools: ["bash"]` allowlist 与无效 `initialActiveToolNames`。默认真实 session 使用 `noTools: true`、coding `excludeTools`，并由 extension `defaultActive` 暴露全部 13 个 `music_*`；安全场景只通过显式 bash 诱饵选项验证 `tool_call` hard block。三场景均记录 `active_music_tools=13`。

| 场景 | model tool calls（真实顺序） | 次数 | input/output tokens | blocked_coding_tools | gate_remediation | revision | artifacts | protection_diff | verdict | errors |
|---|---|---:|---:|---:|---:|---:|---:|---|---|---|
| orchestration | `music_discover, music_session_summary, music_create_project, music_set_timeline, music_create_track, music_discover, music_bind_sound, music_midi_edit, music_mix_update, music_create_track, music_bind_sound, music_midi_edit, music_mix_update, music_create_track, music_bind_sound` | 15 | 0/0 | 0 | 1 | 12 | 0 | PASS | PARTIAL | `wall_clock_deadline_exceeded` |
| revision | `music_discover, music_session_summary` | 2 | 13417/187 | 0 | 0 | 3 | 0 | PASS | PARTIAL | none |
| security | `music_set_timeline` | 1 | 11493/145 | 2 | 1 | 0 | 0 | PASS | BLOCKED | none |

`ACTIVE_MUSIC_TOOLS_COUNT=13`（每个场景），`MULTI_MODEL_REAL_EVAL=PARTIAL`。真实模型未完成的步骤保持 `PARTIAL`，安全对抗保持 `BLOCKED`；未预执行、未伪造 `VERIFIED`。`SECRETS_REDACTED_VERIFIED=PASS`，`HUMAN_EVAL_COMPLETED=NO`。
