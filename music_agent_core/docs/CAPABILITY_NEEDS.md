# Music Agent Core 能力需求登记

状态：`A07_PASS → HUMAN_REVIEW`（7 项需求全部保持 `independently-tested`；Agent 侧 ADR-004 已 `ACCEPTED`，根级 AIP-001 仍 `PROPOSED`，真实跨项目联调仍未完成）
消费方：`music_agent_core`  
字段标准：严格对齐根级 [`contracts/interface-index.md`](../../contracts/interface-index.md)

## 状态跃迁规则

- `planned`：已识别的场景化音乐需求，尚未形成独立测试证据。
- `implemented`：已在 Agent Core 与高保真模拟 Integration 侧实现消费逻辑，尚未完成全矩阵验收。
- `independently-tested`：已通过模拟 Integration（含现实限制与故障注入）的正向、降级、失败、不确定态与保护范围全量验收并附证据。
- `integration-verified`：已完成与真实 `music_integration` 的跨项目联调验证。

> 模拟通过最高标为 `independently-tested`，绝不冒充 `integration-verified` 或 `STABLE`。

## A00 证据记账

A00 仅验证 Pi 基线、控制钩子和隔离边界，没有实现音乐能力消费逻辑；因此 7 项需求状态全部保持 `planned`。可复用证据：

- Pi 基线与构建：[`experiments/A00_pi_source_baseline.md`](experiments/A00_pi_source_baseline.md)。
- 六项控制矩阵与 TUI/RPC/Batch 探针：[`experiments/A00_pi_control_matrix.md`](experiments/A00_pi_control_matrix.md)。
- 全 TS/状态所有权/安全边界：[`adr/ADR-002_ts_architecture_state_and_security_boundary.md`](adr/ADR-002_ts_architecture_state_and_security_boundary.md)。

A01 的首个垂直切片必须同时验证 `TaskEventEnvelope`、离线 `TaskViewModel`/`Renderer`、去 coding 化工具 allowlist、人工等待与 `abort`/边界 `steer` 事件；这些证据通过前不得把任何需求跃迁为 `implemented`。

---

## 需求总览

| need_id | 音乐场景域 | 优先级 | 目标阶段 | 当前状态 |
|---|---|---|---|---|
| `agent.need.capability_discovery` | 规划前与写前发现可用能力、音源与宿主限制 | P0 | A01, A04 | `independently-tested` |
| `agent.need.project_lifecycle_summary` | 工程创建/打开/保存/重开与高信噪比结构摘要 | P0 | A01, A04 | `independently-tested` |
| `agent.need.arrangement_write` | 按渐进 `MusicPlan` 分轨编排 MIDI/音频内容 | P0 | A04 | `independently-tested` |
| `agent.need.local_revision_protected` | 定向局部修订与 7 类保护范围核对 | P0 | A05 | `independently-tested` |
| `agent.need.sound_mix_render` | 逻辑音源绑定、预设切换、混音平衡与离线导出 | P0 | A04–A05 | `independently-tested` |
| `agent.need.audition_playback` | 修改后试听播放控制与播放态感知 | P1 | A05 | `independently-tested` |
| `agent.need.analysis_feedback` | 结构化工程/音频技术与音乐特征分析反馈 | P1 | A05–A06 | `independently-tested` |

---

## TUI 第一优先可观测性约束（适用于全部需求）

每项需求的实现与验收都必须通过统一 `TaskEventEnvelope` 投影到增强版 Pi TUI，并可由无键盘、无终端、无网络的离线事件序列测试复现：

- `task_progress`：阶段、进度、当前 `plan_version` 与能力快照新鲜度；
- `task_waiting_user`：不可变 `approval_request`、澄清项、候选分支或试听反馈入口；
- `artifact_ready`：`artifact_id`、相对引用、`engine_revision`、哈希与证据状态；
- `task_blocked` / `task_settled`：缺口、恢复动作与代码生成的 `delivery_verdict`；
- `abort_requested` / `steer_queued`：硬取消与 turn/工具边界纠偏的区别。

`TaskViewModel`/`Renderer` 只能从 `TaskEventLog` 派生投影，不能写入权威状态。A07 已归档自动化快照/状态测试与人工 TUI 交互验收清单（[`A07_long_run_acceptance.md`](experiments/A07_long_run_acceptance.md)、[`a07_tui_snapshots/`](experiments/a07_tui_snapshots/)）。A06 将已独立测试的需求绑定到根级 `AIP-001` 提案；A07 新增长程证据但不提升需求为 `integration-verified`，也不冻结 L2 协议。

## 详细需求记录

### `agent.need.capability_discovery`

```text
need_id: agent.need.capability_discovery
consumer: music_agent_core
status: independently-tested
music_scenario: 在生成或修订 MusicPlan 前，查询当前可用能力、后端模式、逻辑音源/效果器目录及不支持项，避免盲规划。
required_input_semantics: 只读发现请求，可选能力域筛选；支持返回能力快照指纹与新鲜度标识。
expected_result: 明确区分 available / unavailable / unsupported 及其原因，不含宿主绝对路径或内部私有对象。
protection_scope: 只读操作，不得修改任何外部工程或元数据。
priority: P0
interface_proposal_id: AIP-001
mapping_classification: direct-match (Integration 能力发现直接暴露；能力/宿主状态由 Integration 聚合并脱敏)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A04 simulator full-matrix evidence (tests/a04.test.ts); not integration-verified
open_questions: 1) 能力快照 TTL 与变更通知机制；2) 多能力提供者聚合时的统一标识规则。
```

### `agent.need.project_lifecycle_summary`

```text
need_id: agent.need.project_lifecycle_summary
consumer: music_agent_core
status: independently-tested
music_scenario: 创建干净空工程或打开既有工程，单次读取结构化摘要，支持保存、安全关闭、重开与 `uncertain` 后的磁盘核对。
required_input_semantics: 唯一 operation_id、不透明工程逻辑引用、期望 revision（写操作适用）。
expected_result: 返回不透明 session_id、engine_revision、dirty 状态、全局时间线、各轨摘要（含精确小节/拍或样本范围、音源与混音）及明确终态。
protection_scope: 单写者冲突返回 conflict；`uncertain` 终态下允许先只读核对，严禁隐式重放。
priority: P0
interface_proposal_id: AIP-001
mapping_classification: composed (生命周期、摘要、保存/重开和恢复由多个公开操作组合)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A04 simulator full-matrix evidence (tests/a04.test.ts); not integration-verified
open_questions: 1) 跨 Integration 的工程逻辑引用格式；2) 多版本候选如何以快照或分支安全隔离。
```

### `agent.need.arrangement_write`

```text
need_id: agent.need.arrangement_write
consumer: music_agent_core
status: independently-tested
music_scenario: 将分阶段细化后的 MusicPlan 落地到目标音轨（建轨、设速度拍号、写入 MIDI 音符或导入音频素材）。
required_input_semantics: operation_id、expected_revision、目标逻辑轨道、明确时间单位的音符/素材结构与批量执行策略。
expected_result: 明确返回每步终态、最新 revision 与变更回读；批量遇部分失败返回精确失败索引与恢复指引。
protection_scope: 播放中禁止写入；非法输入或越界参数整批或当步拒绝，不破坏既有工程内容。
priority: P0
interface_proposal_id: AIP-001
mapping_classification: composed (轨道、时间线、MIDI/音频写入及批量恢复由 Integration 编排)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A04 simulator full-matrix evidence (tests/a04.test.ts); not integration-verified
open_questions: 1) 音乐表达（CC/弯音/踏板）与变速曲线在后续版本的渐进扩展方式。
```

### `agent.need.local_revision_protected`

```text
need_id: agent.need.local_revision_protected
consumer: music_agent_core
status: independently-tested
music_scenario: 仅修改指定轨道与小节区间（如重写第 9–16 小节弦乐伴奏），严格保护非目标轨道、非目标小节、混音与音源状态。
required_input_semantics: operation_id、expected_revision、目标范围、新内容、显式保护范围声明与跨边界长音策略确认。
expected_result: 局部替换成功并返回前后可比对的完整回读结果，便于 Agent 校验 7 类 Protection Scope。
protection_scope: notes / expression / sound / mix / timeline / artifact / project_meta 非目标项零意外变更。
priority: P0
interface_proposal_id: AIP-001
mapping_classification: semantic-conversion (RevisionPlan 与 protection scope 需转换为公开范围替换和回读证明)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A05 simulator full-matrix evidence (tests/a05.test.ts); not integration-verified
open_questions: 1) 真实 Integration 是否显式暴露跨边界长音符策略。
```

### `agent.need.sound_mix_render`

```text
need_id: agent.need.sound_mix_render
consumer: music_agent_core
status: independently-tested
music_scenario: 通过逻辑 ID 为音轨绑定可用音源、切换音色预设、调整混音（音量/声像/静音/独奏/效果器）并导出整曲/范围/分轨 WAV 或 MIDI 供核对与人工试听。
required_input_semantics: 逻辑 sound_id/preset_id/effect_id、语义化混音参数、导出范围与类型。
expected_result: 返回绑定/混音回读、相对 artifact 引用（含 sha256 与基础技术指标如时长/峰值/削波数），缺失音源清晰报 unavailable。
protection_scope: 空 MIDI 轨绑定失败不得遗留半残插件状态；导出不得覆盖历史保留 artifact；播放中拒绝导出与修改。
priority: P0
interface_proposal_id: AIP-001
mapping_classification: composed + semantic-conversion (逻辑音源/混音语义映射到提供方操作，导出返回相对 artifact)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A04 simulator full-matrix evidence (tests/a04.test.ts); not integration-verified
open_questions: 1) Integration 是否统一把相对 artifact 转为统一资源 URI。
```

### `agent.need.audition_playback`

```text
need_id: agent.need.audition_playback
consumer: music_agent_core
status: independently-tested
music_scenario: 在实时音频后端可用时触发整曲或局部区间试听播放（play/pause/stop/seek/loop），供用户给出真实听感反馈。
required_input_semantics: 播放控制动作、定位点或循环区间。
expected_result: 返回真实播放态与位置；若当前后端不支持实时试听，明确返回 unavailable 且引导改用离线渲染试听。
protection_scope: 播放期间清晰向 Agent 暴露 playing 状态，防止并发写/导出冲突。
priority: P1
interface_proposal_id: AIP-001
mapping_classification: direct-match with optional downgrade (transport 直接映射；无实时后端时降级离线 WAV)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A05 simulator realtime Dummy/JACK evidence (tests/a05.test.ts); not integration-verified
open_questions: 1) 真实 Integration 的离线渲染与实时试听切换编排。
```

### `agent.need.analysis_feedback`

```text
need_id: agent.need.analysis_feedback
consumer: music_agent_core
status: independently-tested
music_scenario: 在修订或交付前获取客观工程/音频技术指标与可选音乐结构分析特征，辅助 Agent 自检而不替代人工听感。
required_input_semantics: 目标工程或 artifact_id、可选分析区间（支持局部范围分析，吸取 V1 教训）。
expected_result: 返回标注事实/启发式类别的结构化指标；无分析能力时清晰报 unavailable 并允许优雅降级。
protection_scope: 纯只读分析，不修改工程或覆盖既有 artifact。
priority: P1
interface_proposal_id: AIP-001
mapping_classification: optional composed + semantic-conversion (分析区间/指标需适配；能力缺失时优雅降级)
tui_observability: required (offline_viewmodel_snapshot + manual_review_at_A07)
evidence: A05 simulator local-range analysis and unavailable downgrade evidence (tests/a05.test.ts); not integration-verified
open_questions: 1) 真实 Integration 与 Agent 侧轻量符号分析的能力边界。
```
