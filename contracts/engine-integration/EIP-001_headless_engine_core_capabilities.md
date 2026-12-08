# EIP-001｜Headless Engine 核心公开能力

状态：`STABLE`（**v1.1**，2026-12-01 在 v1.0 稳定基线上向后兼容演进，完成 `E11/E12` 动态音源目录 + `request_id` 全量回显 + `export_stem` 冷启动修复）

## 提出方与用途

- 提出者：Headless Music Engine E06 / V2.2 联合演进会话
- 提供方：`headless_music_engine`（Ardour 9.10，`E00–E09 + E08.2 + E11–E12`，`engine_version: headless-music-engine-v2.2`）
- 消费方：`music_integration`（标准 stdio MCP Server，支持 `v2` 10 复合工具与 `compat` 27 工具双模式）；其他本地程序或 Agent 客户端可作为独立消费者
- 用途：以不依赖 Ardour 内部实现的公开能力语义和可执行协议，发现 Engine 实例能力，管理动态音源与预设目录，读取工程摘要，执行生命周期/编排/混音/导出操作，并在失败或状态不确定时恢复。

## L1 能力语义

### 能力集合

| capability_id | 语义 | 当前状态 | 主要限制 |
|---|---|---|---|
| `engine.session.lifecycle` | 创建、打开、摘要、保存、关闭、重开真实工程 | `integration-verified` | 单进程单工程单写者 |
| `engine.session.recovery` | 终态核对、并发保护（`flock(2)`）、快照与异常恢复 | `integration-verified` | 需重开核对不确定状态 |
| `engine.timeline.tempo_meter` | 基础速度、拍号与时间线设置 | `integration-verified` | 复杂 tempo map 待后续 |
| `engine.track.crud` | MIDI/Audio 轨创建、重命名、删除、透明 `track_id` | `integration-verified` | 高级 Bus/VCA 不在首批 |
| `engine.midi.edit` | 音符与 MIDI CC（含 CC64/CC11）查询、批量编辑和半开范围替换，保护非目标范围 | `integration-verified` | 弯音/复杂 tie 待后续 |
| `engine.audio.import` | WAV/FLAC 导入与时间线放置 | `integration-verified` | 依赖 caller-owned 音频文件 |
| `engine.sound.catalog_bind` | 28 种 curated GM 预设 + Channel 10 鼓组发现、绑定、切换、重开恢复 | `integration-verified` | SF3/SFZ 如实报告 unsupported |
| `engine.mix.control` | dB 音量（上限 +6 dB）、Pan、静音/独奏、语义效果器 | `integration-verified` | 播放中写操作拒绝 |
| `engine.transport.audition` | JACK/PipeWire 播放、暂停、停止、定位、循环 | `integration-verified` | Dummy 显式 unavailable；后端启动时选择 |
| `engine.export.render` | WAV 全混/自定义区间分轨（`export_stem`）、标准 MIDI 导出 | `integration-verified` | 依赖 Vamp；播放中导出拒绝 |
| `engine.meta.discover_batch` | 能力发现、宿主可用性、结构化摘要和组合执行 | `integration-verified` | 批量默认 stop-on-error，不承诺任意事务回滚 |

Engine 拥有真实工程、轨道、资源、执行状态和持久化生命周期；Integration 只消费公开语义并负责适配、转换和组合工作流。

当前稳定运行时已覆盖 E08.1/E08.2 边界加固与 E09（28 种 GM 音色预设 + Channel 10 鼓组 + MIDI CC 表情）；discover/capabilities 精确公布上述 11 项能力；播放期间所有写操作与导出统一返回 `rejected` / `edit_while_playing`。

## L2 协议草案

### 传输与信封

建议保持本地强类型 stdio JSONL 控制面：每行一个 JSON 对象，必须包含 `request_id` 和 `op`。响应包含 `status`（`succeeded`、`rejected` 或 `failed`）、`op`，成功结果放在 `result`。同一进程内重放相同 `request_id` 返回相同终态。Engine 不要求消费方读取工程目录、Ardour XML 或 `.headless_*.json`。

核心操作：`discover`/`capabilities`、`sound_catalog`、`create`、`open`、`session_summary`、`inspect`、`track_create`、`midi_edit`/`midi_range_replace`、`sound_bind`、`mix_get`/`mix_set`、`effect_attach`/`effect_set`/`effect_remove`、`batch`、`save`、`close`/`reopen`、`export_wav`、`export_stem`、`export_midi`、`play`/`pause`/`stop`/`seek`/`loop`。

公开引用字段为 `session_id`、`track_id`、`region_id`、`sound_id`、`preset_id`、`effect_id` 和相对 `artifact`。协议不得返回 Ardour 指针、`route_pbd_id`、宿主绝对路径或私有文件名。

### 错误与恢复

失败响应在保留 `error_code` 的同时提供：

```json
{"status":"failed","op":"midi_edit","error_code":"invalid_pitch","error_category":"invalid_input","retryable":false,"recovery_hint":"correct_the_request_fields_and_retry"}
```

标准分类为 `precondition`、`unavailable`、`invalid_input`、`conflict`、`execution_failed`、`uncertain`。`retryable` 仅在等待冲突、后端暂时不可用或状态需重新核对时为真。调用方不应在 `uncertain` 下盲目重放写操作，应先 `session_summary`/`open` 核对磁盘状态。

### 批量语义

`batch` 输入包含 `steps` 数组和可选 `stop_on_error`（默认 `true`）。每步使用普通操作字段，可带自己的 `request_id`；结果按 `index` 返回逐步响应。遇错停止时返回 `partial_failure=true`、`failed_step_index` 和恢复提示；已完成步骤保持其公开终态，未执行步骤不产生副作用。跨任意 Ardour 操作的自动事务回滚不在本提案承诺范围内。

## 五类真实报文示例

### 1. 成功

```json
{"request_id":"r-1","op":"discover"}
{"status":"succeeded","op":"discover","result":{"engine_version":"headless-music-engine-e08.1","protocol":{"name":"stdio-jsonl","draft_version":"0.1"},"backend":{"mode":"Dummy","realtime_audition":{"availability":"unavailable"},"offline_export":{"availability":"available"}},"capabilities":[{"capability_id":"engine.meta.discover_batch","availability":"available"}]}}
```

```json
{"request_id":"r-2","op":"session_summary"}
{"status":"succeeded","op":"session_summary","result":{"session_id":"sess-…","dirty":true,"timeline":{"bpm":120,"numerator":4,"denominator":4},"tracks":[{"track_id":"trk-…","kind":"midi","note_count":10,"beat_range":{"start":0,"end":8},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}}]}}
```

### 2. 无能力/前置不满足

```json
{"request_id":"r-3","op":"play"}
{"status":"failed","op":"play","error_code":"realtime_backend_unavailable","error_category":"unavailable","retryable":true,"recovery_hint":"restart_with_dummy_or_a_working_jack_pipewire_backend"}
```

### 3. 非法输入

```json
{"request_id":"r-4","op":"midi_edit","track_id":"trk-…","notes":[{"pitch":128,"start":0,"length":1,"velocity":100}]}
{"status":"failed","op":"midi_edit","error_code":"invalid_pitch","error_category":"invalid_input","retryable":false,"recovery_hint":"correct_the_request_fields_and_retry"}
```

### 4. 执行失败

```json
{"request_id":"r-5","op":"sound_bind","track_id":"trk-…","sound_id":"sfz.unsupported","preset_id":"native.default"}
{"status":"failed","op":"sound_bind","error_code":"sound_unsupported","error_category":"unavailable","retryable":false,"recovery_hint":"call_discover_or_sound_catalog_and_choose_an_available_sound"}
```

### 5. 状态不确定

```json
{"request_id":"r-6","op":"save"}
{"status":"failed","op":"save","error_code":"save_verify_uncertain","error_category":"uncertain","retryable":true,"recovery_hint":"reopen_and_inspect_disk_state_before_retrying"}
```

### 6. 执行失败

```json
{"request_id":"r-7","op":"mix_get","track_id":"trk-missing"}
{"status":"failed","op":"mix_get","error_code":"track_missing","error_category":"execution_failed","retryable":false,"recovery_hint":"inspect_the_error_and_retry_only_after_the_precondition_is_resolved"}
```

### 批量部分失败

```json
{"request_id":"b-1","op":"batch","stop_on_error":true,"steps":[{"op":"midi_edit","track_id":"trk-a","notes":[{"pitch":60,"start":0,"length":1,"velocity":100}]},{"op":"midi_edit","track_id":"trk-b","notes":[{"pitch":128,"start":0,"length":1,"velocity":100}]}]}
{"status":"succeeded","op":"batch","result":{"stop_on_error":true,"partial_failure":true,"failed_step_index":1,"steps":[{"index":0,"response":{"status":"succeeded"}},{"index":1,"response":{"status":"failed","error_category":"invalid_input"}}],"recovery_hint":"review_completed_steps_and_resume_from_the_failed_step"}}
```

## 前置条件、所有权、副作用与兼容性

- 前置条件：Engine 运行环境完成自检；写入操作需要有效工程、单写者锁和稳定不透明引用；实时试听需要启动前可用的 JACK/PipeWire。
- 状态所有权：Engine 独占真实工程和持久化状态；Integration 不得写共享内部文件。
- 副作用：创建/编辑/绑定/混音/保存/导出会改变真实工程或写出调用方指定 artifact；`discover`/`session_summary` 为只读。
- 幂等：`request_id` 在进程内幂等；重复创建/打开等冲突按错误分类返回。批量步骤可用显式 `request_id` 单独重放。
- 并发：工程级单写者锁；活锁返回 `rejected/ENGINE_BUSY`。播放中编辑和导出被拒绝以保护状态。
- 局部保护：范围替换只修改指定范围，其他轨道与范围保持不变；跨边界长音符当前保留原音符。
- 版本：本文件和 `stdio-jsonl/0.1` 均为草案。向后兼容要求保留旧 `status`/`error_code`，新增字段应可忽略；破坏性变更递增协议草案版本并重新实测。

## 实测证据

- [E06 实验报告](../../headless_music_engine/docs/experiments/E06_public_api_and_client_experience.md)
- [独立参考客户端](../../headless_music_engine/examples/reference_client.py)
- [E06 客户端验收](../../headless_music_engine/tests/e06_client.py)
- [E01–E05 客户端与报告](../../headless_music_engine/tests/)
- [E07 长程稳定性与完整作品验收](../../headless_music_engine/docs/experiments/E07_acceptance_report.md)（技术验收已通过；人工试听仍由 `HUMAN_LISTENING_COMPLETED=NO` 明确留白）
- [E08 Integration 交接包](../../headless_music_engine/docs/INTEGRATION_READINESS.md)
- [E08 七类契约样例](../../headless_music_engine/examples/contract_samples/README.md)
- [E08 一键独立回归](../../headless_music_engine/scripts/run_all_tests.sh)

## J5 正式联合评审决议（2026-11-30，`STABLE` v1.0）

- 联合证据链已闭合：[`E09 多乐器与 CC 报告`](../../headless_music_engine/docs/experiments/E09_gm_presets_drums_and_cc.md)、[`J1 多乐器联调`](../../music_agent_core/docs/experiments/J1_multi_instrument_e2e_report.md)、[`J2 交互 TUI 与 JACK/Dummy 试听`](../../music_agent_core/docs/experiments/J2_tui_mcp_live_audition_report.md)、[`J3 32 小节与分析自检`](../../music_agent_core/docs/experiments/J3_full_form_and_self_check_report.md)、[`J4 Pi 性能基准`](../../music_agent_core/docs/experiments/J4_pi_perf_benchmark_report.md)。
- 评审结论：
  1. 确认 stdio JSONL 作为 Engine 本地控制面，由 `music_integration` 对上提供标准 stdio MCP Server；
  2. 确认 `batch` 维持 `stop_on_error` + 显式恢复语义；
  3. 确认相对 `artifact` 路径由 Integration 沙箱管理并附带 SHA-256 与音频元数据；
  4. 确认 `session_summary` 与 `midi_range_replace` 的半开区间 `[start, end)` 与 CC 保护满足全部 V2 编曲/修订需求；
  5. 经 `HUMAN_REVIEW` 批准，`EIP-001` 正式晋升为 **`STABLE`（v1.0）**，11 项能力全部标记 `integration-verified`，变更记录见 [`contracts/changelog/2026-11-30_J5_eip001_aip001_stable.md`](../changelog/2026-11-30_J5_eip001_aip001_stable.md)。向后兼容规则：保留既有 `status`/`op`/`error_code` 语义，新增响应字段对旧消费方可忽略，破坏性变更须递增主版本号并重新走联合评审。

## V2.1 / V2.2 增量演进（2026-12-01，`STABLE` v1.1，向后兼容）

- 对应变更记录：[`contracts/changelog/2026-12-01_V2.2_contracts_v1.1.md`](../changelog/2026-12-01_V2.2_contracts_v1.1.md)
- 实测证据：`headless_music_engine/tests/e11_sound_registry_client.py`、`music_integration/tests/i06_v22_remediation.test.ts`、`music_agent_core/scripts/run_j6_v21_three_layer_e2e.ts`、`music_agent_core/scripts/run_j7_v22_real_llm_v2_e2e.ts`。
- v1.1 新增与加固语义（100% 向后兼容 v1.0）：
  1. **动态音源注册表与预览**（`E11`）：新增 `sound_search`、`sound_register`、`sound_update`、`sound_remove`、`sound_scan`、`sound_validate`、`sound_preview`，支持自动解析 SF2 `phdr` 全量 Bank/Program 预设、动态发现系统 LV2 乐器、配置 `fallback_sound_id` 及 manifest 持久化（`flock` + `fsync` 原子落盘，失败显式返回 `manifest_save_failed`）；
  2. **全量 `request_id` 响应回显**（`E12`）：所有成功、拒绝与失败 JSONL 响应均稳定回显请求方 `request_id`，配合上层 `EngineAdapter` 串行队列与精确关联杜绝并发串包；
  3. **`export_stem` 首次冷启动修复与安全边界**（`E12`）：`master`/`master_bus` 直接跳过 solo 走全混导出；普通轨在导出前保存/恢复 solo 与 mute 并内置非空 MIDI 冷启动重渲染兜底；`sound_scan` 强制深度上限（`<= 6`）、条目上限（`<= 2000`）与跳过 symlink/dotfile；`track_delete` 同步清理 `sound_bindings_`；`discover` 报告 `headless-music-engine-v2.2`。
