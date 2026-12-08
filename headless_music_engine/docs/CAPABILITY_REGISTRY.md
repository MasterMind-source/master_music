# Headless Music Engine 能力供给登记

状态：`DRAFT`（E08 审计完成；EIP-001 仍为 `PROPOSED`，等待 R02 跨项目评审）
提供方：`headless_music_engine`
字段标准：严格对齐根级 [`contracts/interface-index.md`](../../contracts/interface-index.md)

## E08 冻结口径

本表的 11 项首批能力均已由独立客户端驱动真实 Engine、真实工程和真实产物验证，当前统一保持 `independently-tested`。没有任何一项标记为 `integration-verified`；该状态只能在根级协调下与 `music_integration` 完成同一版本的真实联调、契约测试和变更审批后使用。

公开接口草案版本为 **EIP-001 / `stdio-jsonl/0.1`**。请求每行一个 JSON 对象，必须有 `request_id` 与 `op`；响应包含 `status`、`op`，成功结果放在 `result`，失败保留 `error_code` 并附 `error_category`、`retryable`、`recovery_hint`。向后兼容约定：保留既有 `status`、`op`、`error_code` 和字段含义；新增响应字段必须可忽略；破坏性输入/输出或错误语义变更递增协议草案版本并重新完成独立实测；未获双方批准前不移除旧字段、不将提案升为 `STABLE`。

共同宿主限制：SF3/SFZ 当前 `unsupported`；音频后端在进程启动时选择且不热切换；播放中拒绝编辑/保存/导出；一个进程只持有一个工程、一个工程只有一个写者；离线导出依赖可用 Vamp 路径；实时试听需要启动前可用的 JACK/PipeWire，Dummy 只提供离线路径。所有不透明引用均由 Engine 生成，消费方不得读取 Ardour XML、`.headless_*` 文件或宿主绝对路径。

## E08.1 运行时口径

运行时版本为 `headless-music-engine-e08.1`；`discover` 与 `capabilities` 使用同一代码定义表精确返回下列 11 项能力。

## 能力总览

| capability_id | 能力域 | 当前状态 | 证据入口 | 关联提案 |
|---|---|---|---|---|
| `engine.session.lifecycle` | 创建、打开、查询、保存、关闭与重开 | `independently-tested` | E01/E02 客户端与 E07 回归 | EIP-001 |
| `engine.session.recovery` | 终态核对、并发保护、快照与异常恢复 | `independently-tested` | E02/E07 故障注入、契约样例 | EIP-001 |
| `engine.timeline.tempo_meter` | 速度、拍号与基础时间线 | `independently-tested` | `tests/e03_client.py`、E07 | EIP-001 |
| `engine.track.crud` | MIDI/Audio 轨增删改查 | `independently-tested` | E03/E06/E07 客户端 | EIP-001 |
| `engine.midi.edit` | 音符批量编辑、范围替换与局部保护 | `independently-tested` | E03/E07、契约样例 | EIP-001 |
| `engine.audio.import` | WAV/FLAC 导入与时间线放置 | `independently-tested` | E03/E04 客户端 | EIP-001 |
| `engine.sound.catalog_bind` | 逻辑音源发现、绑定、预设与重开恢复 | `independently-tested` | E04/E07 客户端 | EIP-001 |
| `engine.mix.control` | 音量、Pan、静音/独奏、效果器与路由 | `independently-tested` | E05/E07 客户端 | EIP-001 |
| `engine.transport.audition` | JACK/PipeWire 播放控制与试听 | `independently-tested` | E05.1/E07 JACK 证据 | EIP-001 |
| `engine.export.render` | WAV（整曲/范围/分轨）与 MIDI 导出 | `independently-tested` | E05/E07 产物与指标 | EIP-001 |
| `engine.meta.discover_batch` | ping/discover、宿主状态、批量与结构化错误 | `independently-tested` | E06/E07、R02 契约样例 | EIP-001 |

## 详细登记记录

### `engine.session.lifecycle`

```text
capability_id: engine.session.lifecycle
provider: headless_music_engine
status: independently-tested
operation_semantics: create/open/session_summary/inspect/save/save_as/close/reopen/snapshot 管理真实工程生命周期，并返回不透明稳定 session_id。
preconditions: Engine 进程健康；目标目录父级存在且可读写；单进程尚未持有其他工程。
limitations: 单进程单工程单写者；工程引用只在公开操作中使用；不提供多租户或跨进程共享写入。
side_effects: 创建或更新工程文件、工程旁元数据、写者锁和操作日志。
evidence: docs/experiments/E01_vertical_slice.md; docs/experiments/E02_lifecycle_and_recovery.md; tests/e01_client.py; tests/e02_client.py; scripts/run_all_tests.sh
interface_proposal_id: EIP-001
open_questions: R02 是否需要多工程工作进程模型；保存后磁盘一致性校验的跨平台约定。
```

### `engine.session.recovery`

```text
capability_id: engine.session.recovery
provider: headless_music_engine
status: independently-tested
operation_semantics: 为写入命令记录可判定终态，提供工程级锁、快照、陈旧锁恢复和异常退出后的重新打开核对。
preconditions: 工程目录可写；调用方能在 uncertain 响应后先 open/session_summary 核对磁盘状态。
limitations: 不自动重放未终结写操作；锁为本机工程目录旁的单写者锁；不承诺跨主机恢复。
side_effects: 写入 `.headless_*` 元数据、备份/快照和操作日志；工程锁在会话期间保持。
evidence: docs/experiments/E02_lifecycle_and_recovery.md; docs/experiments/E07_acceptance_report.md; tests/e02_client.py; tests/acceptance/e07_one_minute_piece.py; examples/contract_samples/run_contract_samples.py
interface_proposal_id: EIP-001
open_questions: 强杀后的恢复粒度、Undo/Redo 与快照职责边界、跨平台锁实现。
```

### `engine.timeline.tempo_meter`

```text
capability_id: engine.timeline.tempo_meter
provider: headless_music_engine
status: independently-tested
operation_semantics: 查询和修改工程起点 BPM、拍号及基础小节/拍时间线。
preconditions: 存在已打开的有效工程；写入不在播放状态。
limitations: 仅支持单一起点常数 BPM/拍号；复杂 tempo map、变速曲线和拍号序列不在首批范围；MIDI 按 BeatTime 保存。
side_effects: 修改时间线和脏状态；BPM 会影响音频样本时长/导出位置，但不漂移 MIDI beat 起始。
evidence: docs/experiments/E03_music_editing_and_protection.md; docs/experiments/E07_acceptance_report.md; tests/e03_client.py; tests/acceptance/e07_one_minute_piece.py
interface_proposal_id: EIP-001
open_questions: Music Time/Audio Time 锁定策略、复杂 tempo map 的公开表示。
```

### `engine.track.crud`

```text
capability_id: engine.track.crud
provider: headless_music_engine
status: independently-tested
operation_semantics: 创建、查询、重命名、删除 MIDI/Audio 轨，并以不透明稳定 track_id 引用。
preconditions: 存在已打开的有效工程；写入不在播放状态。
limitations: 首批不含 Bus/VCA 等高级轨类型；Ardour 可能为重复名称自动加序号。
side_effects: 修改真实音轨列表、默认路由和工程脏状态。
evidence: docs/experiments/E01_vertical_slice.md; docs/experiments/E03_music_editing_and_protection.md; docs/experiments/E07_acceptance_report.md; tests/e03_client.py; tests/e06_client.py; tests/acceptance/e07_one_minute_piece.py
interface_proposal_id: EIP-001
open_questions: 删除轨道时关联 Region/插件状态的清理与撤销语义。
```

### `engine.midi.edit`

```text
capability_id: engine.midi.edit
provider: headless_music_engine
status: independently-tested
operation_semantics: 对目标 MIDI 轨执行 Note 与基础 MIDI CC（CC64/CC1/CC11/CC7 等）查询、批量编辑和半开范围替换，保护范围外及其他轨道。
preconditions: 有效工程与目标 MIDI track_id；写入不在播放状态；音符 pitch/start/length/velocity 与 CC controller/beat/value 合法。
limitations: E09 已覆盖 Note 与基础 MIDI CC（含 CC64 离散延音）；弯音、触后与复杂 tie 待后续；跨边界长音符采用保留原音符策略。
side_effects: 修改目标 MIDI Region、音符、CC 自动化列表和工程脏状态。
evidence: docs/experiments/E01_vertical_slice.md; docs/experiments/E03_music_editing_and_protection.md; docs/experiments/E07_acceptance_report.md; docs/experiments/E09_gm_presets_drums_and_cc.md; tests/e03_client.py; tests/e09_client.py; tests/acceptance/e07_one_minute_piece.py; examples/contract_samples/run_contract_samples.py
interface_proposal_id: EIP-001
open_questions: ticks/beats/samples 的长期表示、跨边界 tie/overlap 的截断规则。
```

### `engine.audio.import`

```text
capability_id: engine.audio.import
provider: headless_music_engine
status: independently-tested
operation_semantics: 将可读 WAV/FLAC 素材导入目标 Audio 轨并放置到指定时间，支持查询、移动、裁剪和删除。
preconditions: 有效工程、目标 Audio track_id、素材文件可读且格式受支持。
limitations: 复杂拉伸、时间伸缩、多通道拆分和峰值分析不在首批范围；默认将素材复制入工程以保持自包含。
side_effects: 写入工程 interchange/audiofiles 并更新 AudioRegion。
evidence: docs/experiments/E03_music_editing_and_protection.md; docs/experiments/E04_sound_sources_and_plugins.md; tests/e03_client.py; tests/e04_client.py; docs/experiments/E07_acceptance_report.md
interface_proposal_id: EIP-001
open_questions: 逻辑资源引用与工程内复制的默认策略、跨工程资源生命周期。
```

### `engine.sound.catalog_bind`

```text
capability_id: engine.sound.catalog_bind
provider: headless_music_engine
status: independently-tested
operation_semantics: sound_catalog 返回逻辑 sound_id/格式/加载器/类别/许可证/availability/预设（E09 覆盖 28 个 FluidR3 GM 预设及 Channel 10 鼓组）；sound_bind 与 sound_preset_set 绑定或切换 MIDI 轨音源并在重开后恢复。
preconditions: Engine 启动自检完成；资源 availability=available；目标为 MIDI 轨；写入不在播放状态。
limitations: 已验证 FluidR3 GM SF2（28 预设含 3 套 Channel 10 鼓组）、GPL Reasonable Synth LV2 和 caller-owned WAV；SF3/SFZ 返回 unsupported；Reasonable Synth 只有 native.default，不响应 Program Message；不返回宿主绝对路径。
side_effects: 替换目标轨乐器插件、写入必要 MIDI Patch Change（含延迟补落）、持久化逻辑绑定与通道状态。
evidence: docs/experiments/E04_sound_sources_and_plugins.md; docs/experiments/E07_acceptance_report.md; docs/experiments/E09_gm_presets_drums_and_cc.md; tests/e04_client.py; tests/e06_client.py; tests/e09_client.py; tests/acceptance/e07_one_minute_piece.py; examples/contract_samples/minimal_r02.py
interface_proposal_id: EIP-001
open_questions: SF3/SFZ 许可清晰资源与宿主出现后的兼容验证；资源版本/指纹是否纳入公开目录。
```

### `engine.mix.control`

```text
capability_id: engine.mix.control
provider: headless_music_engine
status: independently-tested
operation_semantics: mix_get/mix_set 提供 dB 音量、-1..+1 Pan、静音/独奏；effect_attach/effect_set/effect_remove 暴露逻辑效果器和语义参数；inspect 返回主总线路由。
preconditions: 有效工程与目标轨；写入不在播放状态；效果器必须在 catalog/宿主中可用。
limitations: 暂无自动化包络；效果器参数集合随逻辑效果器而定；播放中写操作统一拒绝。
side_effects: 修改混音器、效果链、路由状态并持久化。
evidence: docs/experiments/E05_playback_mix_and_export.md; docs/experiments/E07_acceptance_report.md; tests/e05_client.py; tests/acceptance/e07_one_minute_piece.py
interface_proposal_id: EIP-001
open_questions: 语义效果器参数的长期命名/单位、自动化包络和更复杂路由。
```

### `engine.transport.audition`

```text
capability_id: engine.transport.audition
provider: headless_music_engine
status: independently-tested
operation_semantics: 通过显式启动的 JACK/PipeWire 后端提供 play/pause/stop/seek/loop 和状态查询；Dummy 清晰返回 realtime_backend_unavailable。
preconditions: HME_AUDIO_BACKEND=jack 且启动前 JACK/PipeWire 可用；隔离运行需要有效 XDG_RUNTIME_DIR；工程已打开。
limitations: 后端在进程启动时选定，运行中不热切换；播放中不承诺硬实时编辑；Dummy 仅可离线渲染。
side_effects: 驱动实时后端播放头、循环点和传输状态；与离线导出互斥。
evidence: docs/experiments/E05_playback_mix_and_export.md; docs/experiments/E07_acceptance_report.md; tests/e05_client.py; tests/acceptance/e07_one_minute_piece.py
interface_proposal_id: EIP-001
open_questions: 后端切换代价、播放中修改的安全降级策略、客户端音频设备选择。
```

### `engine.export.render`

```text
capability_id: engine.export.render
provider: headless_music_engine
status: independently-tested
operation_semantics: export_wav/export_stem 导出整曲、范围和分轨 WAV；export_midi 导出标准 MIDI；结果返回相对 artifact 引用。
preconditions: 有效工程、Vamp 路径可用、输出父目录可写、范围合法且不在播放状态。
limitations: 当前分轨复用离线渲染入口；不提供 MP3/FLAC；导出依赖 bundled Vamp，缺失时返回 vamp_path_missing。
side_effects: 在调用方指定目录写入音频或 MIDI 产物。
evidence: docs/experiments/E01_vertical_slice.md; docs/experiments/E05_playback_mix_and_export.md; docs/experiments/E07_acceptance_report.md; tests/e05_client.py; tests/acceptance/e07_one_minute_piece.py; examples/contract_samples/minimal_r02.py
interface_proposal_id: EIP-001
open_questions: reverb tail 时长、分轨拓扑、实时播放与离线导出的并发互斥细化。
```

### `engine.meta.discover_batch`

```text
capability_id: engine.meta.discover_batch
provider: headless_music_engine
status: independently-tested
operation_semantics: ping/discover/capabilities 返回协议版本、宿主可用性、资源目录、能力 availability 与限制；batch 按顺序执行普通操作并返回逐步响应。
preconditions: Engine 进程能启动；discover 无需打开工程，工程类 batch 步骤需先满足自身前置。
limitations: stdio JSONL 和 EIP-001 仍为草案；batch 默认 stop_on_error=true，不承诺跨任意 Ardour 操作事务回滚；部分成功需调用方按恢复提示继续。
side_effects: 取决于 batch 内具体步骤；discover/ping 本身只读。
evidence: docs/experiments/E06_public_api_and_client_experience.md; docs/experiments/E07_acceptance_report.md; tests/e06_client.py; tests/acceptance/e07_one_minute_piece.py; examples/contract_samples/run_contract_samples.py; scripts/run_all_tests.sh
interface_proposal_id: EIP-001
open_questions: atomic=true 子集还是显式 stop-on-error；协议适配由 Integration 选择 MCP/HTTP/其他 RPC 的边界。
```

## 审计证据与使用入口

- 一键回归：[`scripts/run_all_tests.sh`](../scripts/run_all_tests.sh)，在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下重建并运行 E01–E07、7 类契约样例和 R02 最小联调。
- R02 交接包：[`INTEGRATION_READINESS.md`](INTEGRATION_READINESS.md)。
- 根级提案：[`contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md`](../../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md)。
