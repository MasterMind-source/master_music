# Headless Music Engine｜开发交接

面向没有此前对话上下文的新开发会话。工作区根目录为 `<workspace>/`，本项目目录为 `headless_music_engine/`。

## 当前状态快照

- **所处阶段**：E08 集成准备与跨项目联调交接已完成，状态停在 `HUMAN_REVIEW`，等待根级 R02 联调协调。G3 已接受 Engine 侧 `ADR-004`（本地强类型 stdio JSONL、批量默认 `stop_on_error=true`、公开不透明相对引用、不将 MCP 绑入内核）；根级 `EIP-001` 保持 `PROPOSED`。后端仍采用显式 Dummy/JACK-PipeWire 启动边界，未热替换后端。
- **代码状态**：Ardour 9.10 固定 commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c` 在 `build/ardour-src-9.10/` 与 `build/ardour-9.10/`；引擎按 JSON、MIDI 编辑、音频导入、逻辑音源目录、混音/效果器、导出和生命周期/stdio 模块拆分构建。`scripts/run_all_tests.sh` 串联构建、E01–E07、7 类契约样例与 R02 最小联调，统一在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下执行。E07 技术证据位于 [`docs/experiments/E07_acceptance_report.md`](experiments/E07_acceptance_report.md)，试听文件仅保留在本地 `build/e07_acceptance/`。
- **下一步入口**：根级协调安排 `music_integration` 的 R02 首次最小真实联调；在联合评审完成前不把任何能力标为 `integration-verified`，也不把 EIP-001 标为 `STABLE`。交接总入口为 [`docs/INTEGRATION_READINESS.md`](INTEGRATION_READINESS.md)。

## 定位与核心方向

本项目提供独立、通用、无图形界面的音乐工程操作能力，拥有真实工程、音轨、资源、执行状态和持久化生命周期。初期研究方向是基于官方 Ardour 源码的改造方式；具体改造范围、运行形态、双音频后端机制与对外协议均待实证后通过决策门确定。

Engine 不承担用户意图、创作规划、模型选择或音乐审美决策。其他项目通过公开能力访问 Engine，不得依赖 Ardour 内部实现、内部文件路径或可写共享状态。

## 必读入口

- 根级共享规范：[`contracts/README.md`](../../contracts/README.md)、[`contracts/principles.md`](../../contracts/principles.md)、[`contracts/interface-index.md`](../../contracts/interface-index.md)。
- 本项目约定：[`../AGENTS.md`](../AGENTS.md)。
- 总体路线图：[`HEADLESS_MUSIC_ENGINE_ROADMAP.md`](HEADLESS_MUSIC_ENGINE_ROADMAP.md)（产品目标、原则、E00–E08 与决策门）。
- 具体开发流程：[`DEVELOPMENT_WORKFLOW.md`](DEVELOPMENT_WORKFLOW.md)（Stage 0、6 步迭代闭环、G1/G2/G3 决策门、4 类轻量账本与 V1 红线）。
- 能力供给账本：[`CAPABILITY_REGISTRY.md`](CAPABILITY_REGISTRY.md)。
- R00 状态：[`../../docs/R00_归档验证与回滚报告.md`](../../docs/R00_归档验证与回滚报告.md)，结论为 `R00_STATUS=PARTIAL`，风险记录保持不变。
- V1 参考：[`../../archive/v1/`](../../archive/v1/)，只读参考，非 V2 强制技术基线，不要求向后兼容。

## 工作方式与决策门

后续每个 E 阶段均遵循 [`DEVELOPMENT_WORKFLOW.md`](DEVELOPMENT_WORKFLOW.md) 的 **6 步闭环**：
`阶段立项 → 源码与最小实验 → 架构决策(ADR) → 垂直增量实现 → 独立客户端真实引擎验收 → 账本与交接更新`。

三个硬架构决策门把控全局风险：
- **G1（E00 末）**：确定 Ardour 版本基线、改造策略、无界面运行入口及 Dummy/PipeWire 双后端方案（`ADR-001`、`ADR-002`）。
- **G2（E02 末）**：确定进程运行模型、命令终态闭环、错误语义与稳定不透明引用模型（`ADR-003`）。
- **G3（E06 核心）**：基于真实能力向根级 [`../../contracts/engine-integration/README.md`](../../contracts/engine-integration/README.md) 提交公开 L1/L2 契约提案。

开发与验证期坚持 **Fedora 原生优先**（不以容器作为核心研发前提）、**E01 垂直切片含真实发声**、**独立客户端真实工程验收**（Mock 不替代实测）。

## E01 交接重点

- 已验证：无 GUI Dummy 初始化、MIDI 轨与 `a-fluidsynth.lv2`、MIT FluidR3 GM SF2、保存/彻底退出/重开回读、48 kHz WAV 离线导出及三项负例。
- 已知限制：JACK/PipeWire 仅完成编译，未完成真实设备试听；E01 原型仍保留 500 ms 等待，仅作为回归基线，不再作为 E02 运行入口。

## E02 交接重点

- 已验证：常驻 stdio JSONL 控制面、`create/open/inspect/save/save_as/close/reopen/snapshot` 生命周期、请求幂等、工程级单写者锁、陈旧锁恢复、十轮重开零漂移和 `SIGKILL` 后磁盘核对。
- 已修复：E02 引擎对 LV2 worker 使用有上限的可观测等待与保存后状态核对；Session 删除前清空外置 Ardour shared handle，十轮压测无 `SessionHandleRef` 警告；缺失工程/SF2 路径继续入口层快速拒绝。
- 待 G2 拍板：是否接受 stdio JSONL 作为内部控制面基线、PID 文件锁的宿主边界、以及 G3 前是否需要 Unix Domain Socket 适配层。

## E03 交接重点

- 已验证：`timeline_get/set_tempo` 的 BPM/拍号查询与保存重开；MIDI Note 结构化回读、批量新增/更新/删除、范围替换；MIDI 以 BeatTime（PPQN=1920）保存，BPM 修改不改变 beat 起始位置。
- 已验证：基于 Ardour Route `PBD::ID` 的 `.headless_identity.json` 映射；轨道重命名、保存、彻底关闭、重开后 `track_id` 不漂移。MIDI/Audio 轨 CRUD、音频 Region 查询/移动/裁剪/删除和 WAV/FLAC 导入路径通过真实工程回读。
- 核心门禁已通过：三条 MIDI 轨 12 小节工程仅替换伴奏第 5–8 小节，范围外音符和其他轨道逐音符一致；五轮范围编辑 + BPM 调整导出 WAV 的帧数和峰值与预期一致；客户端 stderr 未出现 `SessionHandleRef` 告警。
- 已知限制：范围替换对跨边界长音符采用“保留原音符”策略；TempoMap 当前仅支持起点单一常数 BPM/拍号；Ardour 会自动给重复/冲突轨道名加序号；SimpleExport 需要 bundled Vamp 路径可用。

## E04 交接重点

- 已验证：`sound_catalog` 只返回逻辑 `sound_id`/`preset_id`、格式、加载器、类别、许可证和 `availability`；不向控制面返回音源或插件绝对路径。`sound_bind`/`sound_preset_set` 可替换 MIDI 乐器并写入 GM bank/program，既有 MIDI 音符保持不变。
- 已通过五连测：内置 `a-fluidsynth.lv2` + MIT FluidR3 GM SF2、内置 GPL Reasonable Synth LV2、WAV 音频素材与 MIDI 多轨协同。实测数据与保存重开证据见 E04 报告。
- 已通过专项：10 轮“绑定/切换→保存→关闭→重开→校验→渲染”保存竞态压测，0 次保存失败、0 次状态丢失、0 条 `SessionHandleRef` 警告；不存在的 sound_id/非法 preset_id 稳定拒绝，缺失资源工程可降级打开并诊断。
- 已登记不支持：SF3（无可用宿主插件或许可清晰资源）、SFZ（无 `sfizz` LV2 或许可清晰资源）。
- 宿主自检：`ping`/`inspect` 报告 `LV2_PATH`、`VAMP_PATH` 和 Dummy 状态；缺失 Vamp 时导出入口返回 `vamp_path_missing`，避免底层断言。

## E05 交接重点

- 已验证：音轨/主总线 dB 音量、-1..+1 Pan、mute、solo、路由查询，内置 `a-reverb` 等 LV2 效果器的逻辑 ID、语义参数、旁路、移除和保存重开读回。
- 已验证：整曲/范围/分轨 WAV 与标准 MIDI 导出；独立客户端读取真实文件完成 RMS/峰值、声像、静音和效果器差异量化，MIDI 解析得到 8 个音符。
- 已验证：显式 `HME_AUDIO_BACKEND=jack` 的 PipeWire/JACK 控制面 play/pause/stop/seek/loop；播放头在 48 kHz 输出图中真实递增，Loop 区间 0..24000 样本实际回绕；Dummy 后端返回 `realtime_backend_unavailable`。播放中混音、MIDI、效果器和保存统一返回 `edit_while_playing`，导出与实时播放互斥。
- 已知边界：JACK/PipeWire 仅在启动时选择，运行中不热替换；隔离 `XDG_RUNTIME_DIR` 的 JACK 启动在入口快速返回 `realtime_backend_unavailable`，Dummy 离线导出保持正常。未承诺硬实时播放中修改。

## E06 交接重点

- 已验证：`discover`/`capabilities` 返回引擎版本、stdio JSONL 草案版本、Dummy/JACK/PipeWire 后端真实可用性、离线导出可用性、逻辑音源目录、统一错误分类和限制；不可用能力明确标为 `unavailable`。
- 已验证：`session_summary` 单次返回 BPM/拍号、脏状态、透明轨道 ID、音源绑定、混音/效果器、MIDI 音符数与 beat 范围字段、音频区域统计和播放状态；`batch` 默认 `stop_on_error=true`，返回逐步响应、失败索引和恢复提示。
- 已验证：错误响应统一包含 `error_code`、`error_category`、`retryable`、`recovery_hint`，并兼容 E01–E05 旧错误码；参考客户端与 `tests/e06_client.py` 完成发现→编排→局部失败/恢复→混音→保存重开→WAV 验收，stderr 无 `SessionHandleRef`。
- 公开边界：`EIP-001` 保持 `PROPOSED`；Engine 建议继续使用轻量强类型 stdio JSONL 控制面，由 Integration 决定是否适配 MCP/HTTP，不把 MCP 绑定进内核。

## E07 交接重点

- 已验证：独立黑盒客户端 [`tests/acceptance/e07_one_minute_piece.py`](../tests/acceptance/e07_one_minute_piece.py) 在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下驱动真实 `build/headless_engine`，完成 120 BPM、4/4、32 小节、约 64 秒的 6 轨作品。
- 已验证：实际混用 `sf2.fluidr3_gm`（钢琴、弦乐、低音、合成鼓）、`lv2.reasonablesynth`（副旋律）和 caller-owned WAV 音频素材；完成局部 MIDI 替换、预设切换音频差异、混音/声像和 Reverb 效果器修订。
- 已验证：两次彻底硬重启后公开摘要/检查回读的 BPM、拍号、稳定 `track_id`、全部 MIDI 音符、音源绑定、混音和效果器全量 Diff 为空；非法输入、缺失音源/非法预设、`ENGINE_BUSY` 并发以及写入间隔 `SIGKILL` 后重开均通过，无 `SessionHandleRef` 告警。
- 已验证：显式 `HME_AUDIO_BACKEND=jack` 打开已保存工程，播放位置递增、seek 定位和 0..24000 样本 Loop 实际回绕后优雅关闭；Dummy 离线回归仍保持可用。
- 成品与证据：技术报告 [`docs/experiments/E07_acceptance_report.md`](experiments/E07_acceptance_report.md)，自动化证据与试听文件位于 `build/e07_acceptance/`（不提交 Git）。人工试听仍保留 `HUMAN_LISTENING_COMPLETED=NO`，不能把听感验收写成已完成。

## E08 交接重点

- 已审计 [`docs/CAPABILITY_REGISTRY.md`](CAPABILITY_REGISTRY.md)：全部 11 项能力均为 `independently-tested`，每项都列有真实前置、限制、副作用、EIP-001 关联和证据；没有任何 `integration-verified`。
- 已交付 [`docs/INTEGRATION_READINESS.md`](INTEGRATION_READINESS.md)、[`examples/contract_samples/`](../examples/contract_samples/) 和 [`scripts/run_all_tests.sh`](../scripts/run_all_tests.sh)。R02 样例覆盖创建工程、短 MIDI 范围写入、逻辑音源绑定、摘要回读、保存重开和 WAV 导出；契约样例覆盖七类响应路径。
- 一键回归会在无图形环境中重建 Ardour/Controller/Engine，运行 E01–E07、契约样例和 R02 样例，检查 `SessionHandleRef`、残留 Engine 进程和锁文件。提交中不包含 `build/`、WAV、`__pycache__` 或 `reference/ardour` 变更。
- 待根级 R02 联合评审：适配层传输选择、batch 原子性、artifact URI 与生命周期、摘要范围/tempo map 扩展、协议版本快照和提案晋级条件。跨项目联调尚未完成。

## 修改范围约束

默认只修改 `headless_music_engine/` 与 `prompt/engine/`。根级共享契约、根级架构文档或其他子项目的修改必须先形成提案并协调，禁止无协调覆盖。禁止修改 `archive/v1/`、R00/R01 历史验收报告、外部音源/插件、Podman 存储和 R00 staging。

## E08.1 hardening

统一 dispatcher、严格 JSON、11 项能力发现、全量播放保护和独立 `e08_hardening_client.py` 已纳入回归；EIP-001 仍为 PROPOSED。
