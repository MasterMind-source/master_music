# AIP-001｜Music Agent Core 能力需求与 Integration 端口契约

状态：`STABLE`（**v1.5**，2026-12-04 在 v1.4 稳定基线上向后兼容演进，严格保持 `v2` 10 精简复合工具不膨胀，新增理论驱动通用编曲规格书 `ArrangementSpec`、4 个个性化扩展插槽默认实现与注册表、`music_style(action="seam_list")`、显式 `generic_seam` 零专项编排器与 Agent Core 共享 `groove_grid` 指导注入）  
契约版本：`1.5`（标准 stdio MCP 实现，支持 `MUSIC_MCP_TOOL_PROFILE=v2` 10 复合工具与 `compat` 27 工具双模式，100% 向后兼容 v1.0–v1.4）  
提出者：`music_agent_core`  
提供方：`music_integration`  
消费方：`music_agent_core`  
用途：定义 Agent Core 公开音乐能力需求与 Integration 端口的可发现、可保护、可恢复、可分析、可学习风格与可硬锁约束契约。仅描述公开语义，不要求 Integration 读取 Agent Core 私有文件或内部模块。

## 1. 边界与证据等级

- 本契约遵循根级 [L0 原则](../principles.md) 与 [接口索引](../interface-index.md)。正常调用方向为 `Agent Core → Integration（stdio MCP 18 工具） → 能力提供者（Ardour Engine / 本地分析 Provider）`。
- 全部 7 项需求已完成同版本真实三层联调（`R02` + `J1` + `J2` + `J3` + `J4`），状态均为 **`integration-verified`**。
- Agent Core 独占任务事件日志、计划、保护声明、设计记录和反馈记录。Integration 只接收公开请求、返回公开响应和事件，不读取内部日志或设计记录目录。
- Engine 能力仅作为供需核对参考；AIP-001 不导入 Engine 实现、私有对象、宿主路径或内部 fault identifier。

## 2. L1 能力需求语义

| need_id | 需求语义与期望结果 | 映射分类 | 优先级 | 状态与证据 |
|---|---|---|---|---|
| `agent.need.capability_discovery` | 写入或规划前发现能力、后端、28 GM 预设/鼓组与不支持项 | `direct-match` | P0 | `integration-verified`; `music_discover` / `music_sound_catalog` (`J1–J4`) |
| `agent.need.project_lifecycle_summary` | 创建/打开/保存/关闭/重开，支持按轨与小节切片的轻量摘要与公开 revision | `composed` | P0 | `integration-verified`; `music_session_summary` (`J1–J4`) |
| `agent.need.arrangement_write` | 按 16–64 小节 MusicPlan 建轨、时间线、MIDI+CC 写入及高命中率 `music_batch` | `composed` | P0 | `integration-verified`; `music_batch` / `music_midi_edit` (`J1/J3/J4`) |
| `agent.need.local_revision_protected` | 半开区间局部替换并回读 7 类保护范围（含真实 CC `expression` 对比） | `semantic-conversion` | P0 | `integration-verified`; `music_midi_range_replace` (`J1/J3/J4`) |
| `agent.need.sound_mix_render` | 逻辑音源/预设、语义混音、效果器与 WAV/Stem/MIDI 相对 artifact 导出 | `composed + semantic-conversion` | P0 | `integration-verified`; `music_bind_sound` / `music_mix_update` / `music_export_artifact` (`J1/J3`) |
| `agent.need.audition_playback` | JACK/PipeWire 播放/暂停/停止/定位/循环与播放态写保护；Dummy 自动安全降级 | `direct-match (optional downgrade)` | P1 | `integration-verified`; `music_audition` (`J2`) |
| `agent.need.analysis_feedback` | WAV 音频技术事实与 MIDI 碰撞/呼吸分析，严格区分 `fact / heuristic / human_required` | `composed + semantic-conversion` | P1 | `integration-verified`; `music_analyze_audio` / `music_analyze_midi` (`I03/J3`) |

### 2.1 共同语义

1. 每个写操作由 Agent 生成唯一 `operation_id`，携带 `expected_revision`；Integration 不应隐式合并过期写入。
2. 引用只使用 opaque `session_id`、`track_id`、`region_id`、`sound_id`、`preset_id`、`effect_id` 和项目沙箱内相对 `artifact`。响应不得返回宿主绝对路径、内部对象指针或私有文件名。
3. `available`、`unavailable`、`unsupported` 需要区分。不可用能力不应被伪装为成功；可选需求在 `unavailable` 时可返回降级计划。
4. 写入、导出、局部替换和批量执行必须能通过响应与只读回读证明最终状态。`uncertain` 或批量 `partial_failure` 进入 `RECOVERY_REQUIRED`，先核对再决定恢复。
5. `TaskEventEnvelope` 供 TUI、RPC、Batch 共用。公开事件至少覆盖 `task_progress`、不可变 `task_waiting_user.approval_request`、`artifact_ready`、`task_blocked`、`task_settled`、`abort_requested`、`steer_queued`；事件不暴露内部日志路径。

## 3. L2 `stdio JSONL` 端口协议草案

### 3.1 传输与请求信封

本提案建议 Integration 提供本地 `stdio JSONL` 端口：一行一个 JSON 对象，输入与输出均可流式处理。草案协议版本为 `aip-001/stdio-jsonl/0.1`，字段未知时应拒绝并给出 `invalid_input`，而不是静默丢弃。

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"req-1001","operation_id":"op-1001","operation":"capability.discover","payload":{"domains":["session","midi","render"]},"expected_revision":null,"cancel":{"requested":false},"deadline":{"at":"2026-11-29T08:00:00.000Z","timeout_ms":5000}}
```

必选或条件必选字段：

- `protocol_version`：显式版本；不得从传输端点名称猜测。
- `request_id`：一次请求的去重键；重放相同请求应返回相同终态或明确 `uncertain`。
- `operation_id`：业务操作幂等键，跨批次和恢复流程保持不变。
- `operation`：能力语义名，例如 `capability.discover`、`session.summary`、`project.write`、`revision.replace_range`、`transport.play`、`analysis.range`。
- `payload`：只放公开语义与 opaque 引用；artifact 只能是相对引用。
- `expected_revision`：写操作必须提供；只读操作可为 `null`。
- `cancel`：`{requested:boolean}`；也可用独立 `operation:"cancel"` 请求引用父 `operation_id`。
- `deadline`：绝对时间或有限 `timeout_ms`，到期后不得把未确认的写入当作未执行。

### 3.2 响应信封与错误映射

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"req-1001","operation_id":"op-1001","operation":"capability.discover","status":"succeeded","result":{"snapshot_id":"cap-17","fresh_until":"2026-11-29T08:00:30.000Z","capabilities":{"engine.session.lifecycle":"available"}},"error_class":null,"retry_hint":"none"}
```

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"req-1002","operation_id":"op-1002","operation":"project.write","status":"rejected","result":null,"error_class":"conflict","retry_hint":"read_summary_then_retry_with_fresh_expected_revision"}
```

`status` 只允许 `succeeded | rejected | failed | uncertain`。`error_class` 采用稳定分类：

| error_class | 语义 | Agent 动作 |
|---|---|---|
| `precondition` | 播放中写入、缺 session 等前置不满足 | 满足前置条件后重试 |
| `unavailable` | 后端、音源、分析器暂不可用 | 刷新能力并降级或等待 |
| `invalid_input` | 字段、范围、数值或版本非法 | 修正请求；不重放原请求 |
| `conflict` | 单写者/过期 revision/已有 artifact 冲突 | 只读核对后有限退避 |
| `execution_failed` | 提供方执行失败且终态已知 | 记录证据，按能力替代或人工门 |
| `uncertain` | 超时、断线、取消或保存核验无法确认 | 强制 `RECOVERY_REQUIRED`，先只读核对 |
| `partial_failure` | 批量已有步骤成功，后续步骤失败 | 返回完成索引，核对后从失败步恢复 |

`retry_hint` 是机器可读建议而非自动重试授权。`uncertain` 下禁止盲目重放写操作。

### 3.3 取消、超时与批量

- 取消请求引用父 `operation_id`，响应可以是 `succeeded`（已取消且未产生副作用）或 `uncertain`（副作用终态需核对）。
- 任何断线/超时/进程退出都记录 `uncertain`，Agent 生成 `RECOVERY_REQUIRED` 事件并先调用 `session.summary` 或 `project.inspect`。
- `batch` 的 `payload.steps` 是普通操作数组，默认 `stop_on_error=true`。响应保持已完成步骤的公开终态，并给出 `failed_step_index`、`partial_failure=true` 和 `recovery_hint`；不得承诺跨任意操作自动回滚。

## 4. 状态所有权、前置条件、副作用与限制

### 4.1 所有权

- Agent Core：用户意图、MusicPlan/RevisionPlan、保护声明、任务事件日志、审批和独立设计记录。
- Integration：能力登记、发现/适配/语义转换、组合工作流以及公开端口生命周期。
- Engine 或其他提供者：真实工程、音轨、资源、执行状态、artifact 持久化生命周期。
- Integration 不读取或写入 Agent Core 事件日志和设计记录；Agent 也不读取 Engine/Integration 内部文件。

### 4.2 前置条件与副作用

- 写操作需要有效 session、opaque 引用、单写者许可和匹配 `expected_revision`；播放期间写入与导出应拒绝。
- `discover`、`summary`、`inspect`、`analysis.range` 是只读；创建、编辑、绑定、混音、保存、导出会改变提供方状态或生成调用方指定 artifact。
- 局部修订必须明确 `target_scope`、7 类 `protection_scope` 与跨边界长音策略；成功响应要能回读比较目标/非目标状态。
- `sound`、`mix`、`timeline`、`artifact`、`project_meta` 的保护失败应返回 `failed` 或 `rejected`，并阻止交付证明。
- 实时试听是可选增强；无实时后端时返回 `unavailable` 并建议使用已生成的离线 artifact。分析为可选增强，缺失时不改变工程。

### 4.3 限制与兼容规则

- 本版不要求 CC/弯音/踏板、复杂变速曲线、高级 Bus/VCA 或任意事务回滚；Integration 应明确报告 `unsupported`。
- 保留既有 `status`、`operation`、`error_class` 的含义；可向后兼容地增加字段，消费者必须忽略未知响应字段。
- 破坏性字段/语义变更递增 `protocol_version`，同时保留迁移说明、样例和回归证据。提案不能单方提升为 `STABLE`；必须有真实提供者/消费者同版本契约测试、联调和变更审批。
- 模拟器 fault identifier 只存在于测试夹具；公开响应只使用本节错误分类、恢复提示和可核对业务结果。

## 5. 七类可核对真实报文样例

以下 JSONL 仅使用公开字段和 opaque 引用。每个样例均应由黑盒夹具驱动高保真模拟器，再通过 Agent 公开端口核对状态与事件。

### 5.1 成功：发现、写入与 artifact

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"s-01","operation_id":"op-discover-01","operation":"capability.discover","payload":{},"expected_revision":null,"cancel":{"requested":false},"deadline":{"timeout_ms":3000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"s-01","operation_id":"op-discover-01","operation":"capability.discover","status":"succeeded","result":{"snapshot_id":"cap-001","capabilities":{"session.lifecycle":"available","midi.edit":"available","render.wav":"available"},"backend_mode":"offline"},"error_class":null,"retry_hint":"none"}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"s-02","operation_id":"op-write-01","operation":"revision.replace_range","payload":{"session_id":"sess-001","track_id":"trk-strings","target_scope":{"start_bar":9,"end_bar":16},"notes":[{"pitch":53,"start":10,"length":1,"velocity":70}],"protection_scope":["notes","expression","sound","mix","timeline","artifact","project_meta"]},"expected_revision":12,"cancel":{"requested":false},"deadline":{"timeout_ms":5000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"s-02","operation_id":"op-write-01","operation":"revision.replace_range","status":"succeeded","result":{"engine_revision":13,"protection":{"passed":true,"scopes":{"notes":"passed","expression":"unsupported","sound":"passed","mix":"passed","timeline":"passed","artifact":"passed","project_meta":"passed"}},"artifact":{"artifact_id":"art-task-v1","relative_path":"artifacts/task-v1.wav","sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}},"error_class":null,"retry_hint":"none"}
```

相应公开事件可以是：

```json
{"schema_version":1,"event_id":"evt-01","task_id":"task-001","session_id":"sess-001","branch_id":"main","sequence":1,"event_type":"task_progress","task_status":"ACTIVE","plan_version":1,"operation_id":"op-write-01","expected_revision":12,"payload":{"message":"局部修订已提交","stage":"revision.replace_range","engine_revision":13},"created_at":"2026-11-29T08:00:00.000Z"}
{"schema_version":1,"event_id":"evt-02","task_id":"task-001","session_id":"sess-001","branch_id":"main","sequence":2,"event_type":"artifact_ready","task_status":"ACTIVE","plan_version":1,"operation_id":"op-write-01","expected_revision":13,"payload":{"artifact_id":"art-task-v1","relative_path":"artifacts/task-v1.wav","engine_revision":13,"sha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","evidence_status":"technical_rendered","availability":"available"},"created_at":"2026-11-29T08:00:01.000Z"}
{"schema_version":1,"event_id":"evt-03","task_id":"task-001","session_id":"sess-001","branch_id":"main","sequence":3,"event_type":"task_settled","task_status":"DELIVERED","plan_version":1,"operation_id":"op-write-01","expected_revision":13,"payload":{"summary":"公开回读与七类保护证明通过","artifact_id":"art-task-v1"},"delivery_verdict":"VERIFIED","created_at":"2026-11-29T08:00:02.000Z"}
```

### 5.2 能力不可用/不支持

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"u-01","operation_id":"op-play-01","operation":"transport.play","payload":{"session_id":"sess-001"},"expected_revision":13,"cancel":{"requested":false},"deadline":{"timeout_ms":2000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"u-01","operation_id":"op-play-01","operation":"transport.play","status":"failed","result":null,"error_class":"unavailable","retry_hint":"use_offline_artifact_or_bind_a_realtime_backend"}
```

### 5.3 非法输入

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"i-01","operation_id":"op-midi-bad","operation":"arrangement.write","payload":{"session_id":"sess-001","track_id":"trk-strings","notes":[{"pitch":128,"start":0,"length":1,"velocity":90}]},"expected_revision":13,"cancel":{"requested":false},"deadline":{"timeout_ms":3000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"i-01","operation_id":"op-midi-bad","operation":"arrangement.write","status":"failed","result":null,"error_class":"invalid_input","retry_hint":"correct_pitch_and_retry_with_same_revision"}
```

### 5.4 并发/播放冲突

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"c-01","operation_id":"op-mix-01","operation":"mix.set","payload":{"session_id":"sess-001","track_id":"trk-strings","volume_db":-6},"expected_revision":13,"cancel":{"requested":false},"deadline":{"timeout_ms":3000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"c-01","operation_id":"op-mix-01","operation":"mix.set","status":"rejected","result":null,"error_class":"precondition","retry_hint":"stop_transport_then_read_summary_before_retry"}
```

### 5.5 批量部分失败

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"p-01","operation_id":"op-batch-01","operation":"batch","payload":{"stop_on_error":true,"steps":[{"operation":"track.create","payload":{"track_id":"trk-a"}},{"operation":"arrangement.write","payload":{"track_id":"trk-b","notes":[{"pitch":128,"start":0,"length":1,"velocity":90}]}},{"operation":"session.save","payload":{}}]},"expected_revision":13,"cancel":{"requested":false},"deadline":{"timeout_ms":8000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"p-01","operation_id":"op-batch-01","operation":"batch","status":"succeeded","result":{"partial_failure":true,"failed_step_index":1,"completed_step_indexes":[0],"recovery_condition":"RECOVERY_REQUIRED"},"error_class":"partial_failure","retry_hint":"read_summary_and_resume_from_failed_step"}
```

### 5.6 状态不确定：`RECOVERY_REQUIRED`

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"r-01","operation_id":"op-save-01","operation":"session.save","payload":{"session_id":"sess-001"},"expected_revision":14,"cancel":{"requested":true},"deadline":{"timeout_ms":1000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"r-01","operation_id":"op-save-01","operation":"session.save","status":"uncertain","result":null,"error_class":"uncertain","retry_hint":"run_session_summary_before_any_write_retry","recovery_condition":"RECOVERY_REQUIRED"}
{"schema_version":1,"event_id":"evt-recovery-01","task_id":"task-001","session_id":"sess-001","branch_id":"main","sequence":4,"event_type":"task_blocked","task_status":"BLOCKED","plan_version":1,"operation_id":"op-save-01","expected_revision":14,"payload":{"reason":"save终态无法确认","recovery_condition":"RECOVERY_REQUIRED","stage":"session.save"},"delivery_verdict":"BLOCKED","created_at":"2026-11-29T08:00:03.000Z"}
```

### 5.7 七类保护范围局部修订

```json
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"g-01","operation_id":"op-revision-07","operation":"revision.replace_range","payload":{"session_id":"sess-001","track_id":"trk-strings","target_scope":{"start_bar":9,"end_bar":16},"boundary_note_policy":"preserve","protection_scope":{"notes":"preserve_non_target","expression":"preserve_or_report_unsupported","sound":"preserve_non_target","mix":"preserve_non_target","timeline":"preserve","artifact":"append_new_version","project_meta":"preserve"},"requested_changes":{"kind":"notes","notes":[{"pitch":53,"start":10,"length":1,"velocity":70}]}},"expected_revision":21,"cancel":{"requested":false},"deadline":{"timeout_ms":5000}}
{"protocol_version":"aip-001/stdio-jsonl/0.1","request_id":"g-01","operation_id":"op-revision-07","operation":"revision.replace_range","status":"succeeded","result":{"engine_revision":22,"target_range":{"start_bar":9,"end_bar":16},"protection":{"passed":true,"scopes":{"notes":{"status":"passed","changed":"target_only"},"expression":{"status":"unsupported"},"sound":{"status":"passed","changed":"none"},"mix":{"status":"passed","changed":"none"},"timeline":{"status":"passed","changed":"none"},"artifact":{"status":"passed","changed":"new_version"},"project_meta":{"status":"passed","changed":"none"}}},"artifact":{"artifact_id":"art-task-v2","relative_path":"artifacts/task-v2.wav","sha256":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}},"error_class":null,"retry_hint":"none"}
{"schema_version":1,"event_id":"evt-protection-01","task_id":"task-001","session_id":"sess-001","branch_id":"main","sequence":5,"event_type":"task_waiting_user","task_status":"WAITING_USER","plan_version":2,"operation_id":"op-revision-07","expected_revision":22,"payload":{"approval_request":{"approval_id":"approval-07","task_id":"task-001","plan_version":2,"expected_revision":22,"protection_scope":["notes","expression","sound","mix","timeline","artifact","project_meta"],"side_effect_summary":"仅更新目标区间并生成新 artifact","engine_session_id":"sess-001","engine_revision":22,"artifact_id":"art-task-v2"},"reason":"等待人工试听反馈","artifact_id":"art-task-v2"},"created_at":"2026-11-29T08:00:04.000Z"}
```

## 6. 实测证据与黑盒验证入口

- 需求账本与逐项证据：[`music_agent_core/docs/CAPABILITY_NEEDS.md`](../../music_agent_core/docs/CAPABILITY_NEEDS.md)。
- A04 能力发现、生命周期、渐进编排、降级、批量恢复：[`music_agent_core/tests/a04.test.ts`](../../music_agent_core/tests/a04.test.ts)。
- A05 7 类保护、候选分支、试听与局部分析降级：[`music_agent_core/tests/a05.test.ts`](../../music_agent_core/tests/a05.test.ts)。
- 统一公开事件和 TUI 投影：[`music_agent_core/packages/runtime-core/src/envelope.ts`](../../music_agent_core/packages/runtime-core/src/envelope.ts)、[`music_agent_core/packages/runtime-core/src/tui.ts`](../../music_agent_core/packages/runtime-core/src/tui.ts)、[`music_agent_core/packages/runtime-core/src/pi-tui.ts`](../../music_agent_core/packages/runtime-core/src/pi-tui.ts)。
- A06 夹具与黑盒扫描：[`music_agent_core/examples/contract_samples/`](../../music_agent_core/examples/contract_samples/)。

## A07 新增实测证据

- 长程离线验收与 TUI 快照：[`music_agent_core/docs/experiments/A07_long_run_acceptance.md`](../../music_agent_core/docs/experiments/A07_long_run_acceptance.md)。
- 联调交接：[`music_agent_core/docs/INTEGRATION_READINESS.md`](../../music_agent_core/docs/INTEGRATION_READINESS.md)。
- 全量离线回归：[`music_agent_core/scripts/run_all_tests.sh`](../../music_agent_core/scripts/run_all_tests.sh)。

## 7. J5 正式联合评审决议（2026-11-30，`STABLE` v1.0）

- 真实联调证据链：[`J1 多乐器+CC`](../../music_agent_core/docs/experiments/J1_multi_instrument_e2e_report.md)、[`J2 交互 Pi TUI 与 JACK/Dummy 试听`](../../music_agent_core/docs/experiments/J2_tui_mcp_live_audition_report.md)、[`J3 32 小节与音频/MIDI 自检闭环`](../../music_agent_core/docs/experiments/J3_full_form_and_self_check_report.md)、[`J4 Pi 性能基准 (-86.7% tokens)`](../../music_agent_core/docs/experiments/J4_pi_perf_benchmark_report.md)。
- 经 `HUMAN_REVIEW` 批准，`AIP-001` 正式晋升为 **`STABLE`（v1.0）**：
  1. 确定 `music_integration` 对上提供 **18 个标准 stdio MCP 工具**（含 `music_analyze_audio`、`music_analyze_midi`、`music_audition`、`music_batch`）；
  2. 确定全部 7 类 Protection Diff（含真实 MIDI CC `expression` 对比）与三轨证据分层（`fact / heuristic / human_required`）为稳定不变量；
  3. 确定 `music_agent_core` 隔离版 Pi v1.7.0 保持零上游内核补丁（`patches/pi/` 为空）与宿主机 Pi 零触碰（`HOST_PI_SNAPSHOT_DIFF=0`）；
  4. 变更审批记录见 [`contracts/changelog/2026-11-30_J5_eip001_aip001_stable.md`](../changelog/2026-11-30_J5_eip001_aip001_stable.md)。

## 8. V2.1 / V2.2 增量演进（2026-12-01，`STABLE` v1.1，向后兼容）

- 对应变更记录：[`contracts/changelog/2026-12-01_V2.2_contracts_v1.1.md`](../changelog/2026-12-01_V2.2_contracts_v1.1.md)
- 实测证据：`music_integration/tests/i04_v21_tools_and_transforms.test.ts`、`i05_style_learning_and_blueprint.test.ts`、`i06_v22_remediation.test.ts`；`music_agent_core/tests/a11_v21_agent_core.test.ts`、`a12_v22_remediation.test.ts`；三层实测 `J6` 与真模型 `J7`。
- v1.1 新增与加固契约：
  1. **精简高内聚 10 工具面（`MUSIC_MCP_TOOL_PROFILE=v2`，日常工作台默认启用）**：`music_project`、`music_inspect`、`music_sound`、`music_style`、`music_arrange`、`music_revise`、`music_mix`、`music_audition_render`、`music_analyze`、`music_batch`；`compat` 模式保留全部 18 个 v1.0 工具 + 新增 9 个复合工具（共 27 工具）实现零破坏兼容；
  2. **风格库与语义编曲/修订闭环（`I04/I05/I06`）**：支持从参考 MIDI 实测提取小节级和声进行（`measured_facts.harmony_source: "measured" | "heuristic"`）、动态 3/4/4/4 鼓组步数网格、双风格混合、32–64 小节蓝图生成、`Key:Roman` 和弦（如 `F:Imaj7`/`F:V13`/`F:V7alt`）展开与 `reharmonize/humanize/swing/transpose/demud/double_octave/cc_envelope` 受保护语义修订、完整 `checkpoint_restore`（timeline/sound_bind/mix/MIDI）与 A/B `cherry_pick`、批量分轨 `export_all_stems` 及开工程态隔离音色预览；
  3. **沙箱与运行时硬约束（`I06/A12`）**：`music_sound` 路径严格限制在工作区相对路径或 `HME_ALLOWED_SOUND_DIRS` 只读白名单（含 `realpath` 防 symlink 逃逸）；`/lock` 升级为工具执行层硬拦截（命中锁定区间直接返回 `status: "rejected", error_code: "locked_scope_violation"`，包含 `music_batch` 内每步展开检查）；
  4. **持久化工作台与韧性接线（`A12`）**：默认使用确定性隔离目录 `build/workbench/<taskId>` 持久化 `TaskEventLog`、`preferences.json`、`music_invariants.json` 与 `traces/<taskId>.json`，并接线 `ModelRouter`（`/model`）、`withExponentialBackoff` 只读重试与 `ExecutionTracer`。

## 10. V2.3（v1.2）整曲编曲与可扩展曲式扩展

在保持 V2 **10 个顶层复合工具不膨胀** 的前提下，向后兼容扩展以下整曲能力（`headless_music_engine` 零改动）：

1. **Style × Form 正交曲式体系（`I07` · `music_style`）**：
   - 新增动作：`form_list`、`form_get`、`form_save`、`form_update`、`form_delete`、`learn_form`（严格动作级必填校验 + 内置曲式保护 `builtin_form_protected`）；
   - 内置 6 类曲式原型（`compact_6part`、`pop_standard`、`hiphop_boom_bap`、`jazz_aaba`、`classical_aba`、`electronic_build_drop`），`blueprint` / `setup_from_blueprint` 支持 `form_id`、`section_overrides` 与 `total_bars` 放宽至 **`8..256`**（保证每段 `>= 2` 小节，统一和声槽位回退链）；
   - `learn_form` 采用纯 TypeScript 确定性 MIR（弱起校正、Rubato 降级、单轨增强特征、SSM + Foote 棋盘核新颖度切段、余弦聚类 `relation_to`）与低置信度防误存门禁（`low_confidence_form_requires_review`）。
2. **段落级结构原语与上层 Engine 边界补偿（`I08` · `music_arrange`）**：
   - `copy_section`：半开区间复制 + 跨边界长音预处理（默认 `overhang_policy='clip'` 补偿 `midi_edit.cc:200-209`）+ 末端 `CC64=0` 闭合 + 移调自动跳过 Ch10 鼓轨 + 力度/密度/叠八度变奏 + 写前备份失败回滚；
   - `apply_transition`：6 类过渡（`drum_fill`、`cymbal_crash`、`mute_drop`、`cc11_swell`、`cc11_fade`、`turnaround_bass`），确定性 `transition_id` 幂等防叠加，`mute_drop` 默认保护主旋律轨不被盲删，`cymbal_crash` 合并写回保留首拍其他鼓点。
3. **分段宏结构审计（`I08` · `music_analyze(mode="form_audit")`）**：
   - MIDI 事实严格取自 live session（显式规避当前 `transport_export.cc` 单轨/丢 CC 的 `export_midi` 限制）；
   - 可选传入整曲 WAV + `export_meta`（支持 6/8 等任意拍号与混响尾音排除窗口），输出每段 `rms_dbfs`/`approx_lufs`/`active_tracks`、宏观曲线与 6 类可复测阈值诊断旗标（`flat_energy_curve`、`chorus_not_elevated`、`static_instrumentation`、`monotonous_loop_copy`、`low_motif_coherence`、`abrupt_section_boundary`）。
4. **半自动整曲编排状态机与 Memory v2（`A13`）**：
   - `SectionChunkPlanner`（严格入参校验 + Anchor-First 调度）与 `FullSongStateMachine`（`blueprint_loaded → anchor_drafted → sections_progressing → transitions_applied → form_audit_required → repair_pending → locked_export`）；
   - `MusicInvariantsMemory` 升级 `schema_version: 2`（向下兼容 v1 快照迁移，新增 `active_form_id`、`anchor_section_id`、`song_stage`、`motifs`）；
   - `/lock` 硬拦截精确区分 `copy_section` 只校验目标写入区间（不误拦源读取区间），支持多轨锁、`music_batch` 展开与 TUI `/form`、`/lock section <name|id>`。

## 11. V2.4 / V2.5（v1.3）通用化三层编排、胶水引擎与样板编排模式学习

在保持 V2 **10 个顶层复合工具不膨胀** 且 `headless_music_engine` 零改动的前提下，向后兼容演进以下编排契约（验证证据：`I10`、`I11`、`A15` 与 5 段三层总回归）：

1. **可发现双模式编排器与声明式模式引擎（`I10/I11` · `music_style` & `music_arrange`）**：
   - `music_style` 扩展动作：`arranger_list`、`arranger_get`、`learn_arranger`、`arranger_delete`；`ArrangerDescriptor` 暴露 `source`、`builtin`、`supported_modes`、`delegatable_stages`、`supported_styles`、`supported_forms`、`supported_meters`、`glue_roles`、`glue_pitch_range`、`glue_cc_controllers`。
   - 内置编排器：`jazz_combo`（4/4 Swing 专用实现保持 100% 确定性）、`acoustic_folk`（吉他民谣，支持 `4/4`、`3/4`、`6/8`）、`light_orchestral`（轻管弦，支持 `4/4`、`3/4`、`6/8`，兼容 `cinematic`）。
   - `ArrangerLibrary` 持久化于 `<workspaceRoot>/arrangers/library.json`（含 `schema_version: 1`、完整校验、串行原子落盘与内置 ID 保护），支持 `'*'` 通配样式/曲式发现。
2. **样板 MIDI 编曲模式学习（`I11` · `music_style(action="learn_arranger")`）**：
   - 支持单/多首参考 MIDI（`reference_paths`/`reference_path`/`artifact`）或 `from_current_session: true`，支持可选 `role_overrides` 显式角色映射；
   - 按实际拍号提取能量分档（`low/mid/high`）与相对和弦/节拍编曲语法（伴奏 + 中景胶水），低置信度默认拒绝保存（需显式 `allow_low_confidence_save: true`）。
3. **泛化胶水角色与 `apply_arranger_stage` 幂等/回滚合同（`I10/I11` · `music_arrange`）**：
   - `glue_roles` 强制非空且与伴奏/主奏角色（`drums`、`bass`、`harmony`、`lead`）严格互斥；`glue` 写入、备份、回读与失败回滚均按 `(controller ∈ glue_cc_controllers, channel)` 精确限定作用域，并使用 `barsToBeats` 支持任意拍号。
   - 会话级 `operation_id` 终态去重：相同 `(session_id, operation_id)` 且请求指纹一致时直接返回缓存终态（`idempotent_replay: true`）；参数指纹不一致时返回 `conflict / operation_id_payload_mismatch`。
4. **Agent Core 编排调度与快照兼容（`A15`）**：
   - `ActiveArranger` 新增可选 `glue_roles`（默认 `["strings"]` 省略不进 `snapshot().core`，保证 V2.4.1 旧快照 `inv_hash` 100% 不变；非默认 `glue_roles` 经深拷贝冻结并保证保存/重载哈希恒等）；
   - `resolveArrangementStrategy` 遵循“唯一精确匹配优先 → 多重精确匹配报歧义回退 `generic` → 唯一通配匹配”优先级；`FullSongOrchestrator` 与 `v2-tools-contract.ts` 锁检查及 `glue_done` 派生按 `activeGlueRoles` 逐角色核验全覆盖。

## 12. V3.0 Phase 1（v1.4）通用编曲前置门控与双维审计契约

在保持 V2 **10 个顶层复合工具不膨胀** 且 `headless_music_engine` 零改动的前提下，向后兼容扩展以下前置标定、双维审计与 Anchor 门控契约（验证证据：`I12`、`A16` 与 5 段三层总回归）：

1. **建议式音色验活标定（`I12` · `music_sound(action="calibrate")`）**：
   - 纯建议式只读操作（不修改混音/工程状态），按 `(sound_id, preset_id, midi_channel)` 去重调用隔离 `sound_preview` 固定探针；
   - 分开报告 `preview_duration_seconds` 与 `wall_elapsed_ms`，显式记录有效绑定与 `used_fallback`（禁止将 fallback 音源结果归因给原音源），并基于 `SoundboxBalancePolicy` 返回 `advisory_volume_db`（`advisory_only: true`）与探针告警（`probe_silent` / `probe_fallback_used` / `probe_headroom_hot`）。
2. **停播分轨与 Master 联合审计（`I12` · `music_analyze(mode="stem_audit")`）**：
   - **明确归类为有渲染副作用的非只读操作**：播放中拒绝执行、受 `RECOVERY_REQUIRED` 恢复门管控；使用沙箱内独占临时目录导出区间分轨与同区间 Master WAV，结束后（含失败路径）强制清理临时目录；
   - 按角色与实际活动窗口区分 `planned_tacet`、`missing_events`、`silent_signal`、`audible`/`under_target`（持续轨测活动窗 RMS，稀疏打击乐测事件窗峰值/能量）；独立检测 `master_clipping`（同区间 Master WAV Peak ≥ `-0.3 dBFS`）、`stem_hot_headroom`（单轨 Peak > `-1.0 dBFS`）与 `stem_inaudible` 并输出 `suggested_mix_deltas`。
3. **证据型符号审计（`I12` · `music_analyze(mode="midi")` / `form_audit`）**：
   - 新增 LIL 低音程限界检查（排除无定音打击乐与短经过音/开放弦宽排列，分列 `lil_actual_warning` 与 `lil_assumed_root_warning`）以及和弦契合度 `ctnctr` / 纵向协和分 `pcs`（缺可信和声时间线时返回 `harmony_metrics_status: "not_evaluable"`）；
   - 新增符号告警严格作为证据型 `warnings` 返回，不误触发仅面向阻断旗标的 `repair_pending`。
4. **整段 Anchor 质量门控与快照兼容（`A16`）**：
   - `MusicInvariantsMemory` 新增可选、冻结的 `calibration_evidence` 与 `anchor_gate`（绑定 `session_id`、`section_id`、`start_bar`、`end_bar`、`midi_revision`、`audio_revision`、`policy_id`、`passed`、`blocking_flags`）；
   - 未设置时在 `snapshot().core` 中省略，保证 V2.4.1/V2.5 旧快照 `inv_hash` 与旧调度 100% 兼容；`fromSnapshot()` 显式校验并冻结恢复；换音色、改 Anchor MIDI/CC、改混音、切会话或进入恢复门时自动按规则失效。

## 13. V3.0 Phase 2（v1.5）通用编曲规格书与 4 大个性化扩展插槽

在保持 V2 **10 个顶层复合工具不膨胀** 且 `headless_music_engine` 零改动的前提下，向后兼容演进以下通用内核与扩展契约（验证证据：`I13`、`A17` 与 5 段三层总回归）：

1. **`ArrangementSpec` 编曲规格书（`I13` · `music_style(action="blueprint")` & `music_arrange(action="setup_from_blueprint")`）**：
   - 两个动作均支持可选 `taste_profile` 与 `policy_id`/`balance_policy`，自动编译并返回 `arrangement_spec`（含功能声层矩阵与减法配器预算 `max_active_layers` / `effective_active_roles`、支持 `4/4` / `3/4` / `6/8` 的共享 `groove_grid`、及源自 `role_profiles` 单一真源的 `soundbox_budget`），原 `blueprint` 字段 100% 向后兼容。
2. **4 个个性化扩展插槽默认实现与可发现性（`I13` · `music_style(action="seam_list")`）**：
   - 只读动作 `seam_list` 返回内置与已注册的 `TasteProfile`、`SoundboxBalancePolicy`、`GrooveAndHarmonyProvider`、`InstrumentIdiomRealizer` 元数据；
   - 新增显式可选的零专项编排器 `generic_seam`（不污染 `arranger_list` 通配候选计数），在 `4/4`、`3/4`、`6/8` 下经真实 Engine 验证满足 0 实际 LIL 违规、0 Master 削波、0 静音分轨。
3. **Agent Core 共享律动与减法预算指导（`A17`）**：
   - `MusicInvariantsMemory` 新增可选冻结的 `arrangement_spec` 摘要（未设置时省略不进 `snapshot().core`，V2.4.1/V2.5/V3.0-P1 旧快照固定 `inv_hash` 100% 不变）；
   - `FullSongOrchestrator` 将共享 `groove_grid` 重音与换气位置注入 `lead_melody` 指导，将段落减法声部预算注入 `accompaniment` 指导。
