# 轻量级 Rust 音乐引擎设计 v2.0 独立复审

- 评审日期为 2026-12-04。评审对象为[设计 v2.0](../architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md)，逐项追踪[一轮评审](2026-12-04_LITE_MUSIC_ENGINE_CODEX_REVIEW.md)并核对 [EIP-001 v1.1](../../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md)。
- 本地三个子仓库的 HEAD 分别为 `7cc1000`、`b96c015`、`7c90535`，与设计列出的基线一致。结论来自静态核对，未运行旧引擎、新引擎、83 项集成测试、Rust Spike 或音频对照。

## 1. 复审结论

**`CONDITIONAL GO`。** Wave 1 保留了最小离线工作流所需的工程、MIDI、SF2、音频导入和渲染能力，也把高成本功能后移。启动前需要三项明确修订。第一，以逐 op 能力表及逐用例门槛统一 §6.3 与 §9，明确部分兼容、延后能力和实际替换覆盖率。第二，纠正已从旧源码确认的 `discover`、CC 替换与 JACK 启动语义，并写明裸目录与旧工程的兼容承诺。第三，将 Wave 0 限定为可复现的旧基线采集和选型实验，明确依赖可用性、运行边界、时限和退出条件。

三项修订落定后可以启动 Wave 0。Wave 1 以第 4 节退出门槛为准。Wave 1 的放行证据应表述为明确范围内的 Dummy 离线替换通过，并单列全量回归的实际结果和未覆盖能力。

## 2. 一轮 P0 / P1 / P2 逐项关闭追踪表

`CLOSED` 表示 v2.0 已落实一轮要求的设计决策。`PARTIALLY CLOSED` 表示已有修订，仍存在影响该条结论的缺口。`OPEN` 表示原问题尚未有实质修订。状态针对设计，运行时证据另行验收。一轮的四条 P2 按原文顺序编号。

| 编号 | 状态 | 二轮核对依据与余项 |
|---|---|---|
| P0-1 响应结构、音源 ID、消费方金样 | `PARTIALLY CLOSED` | §5.2/§6.1 已补独立 catalog 包装、GM 别名、预设 ID，以及 summary/inspect 主要字段。`discover.result.sound_catalog` 仍写错，旧实现直接写入资源数组，独立 `sound_catalog` 才返回 `{resources,host}`（`headless_engine.cc:827–832,957–959`）。`midi_query` 独立 schema、空值与缺失字段、可变值比较规则仍需明确。金样与真实消费者矩阵尚待 Wave 0。 |
| P0-2 MIDI 范围替换 | `PARTIALLY CLOSED` | §5.2 已补双边界、输入界限、字段缺省、重叠跳过和实际计数。旧逻辑对显式 CC 字段清除区间内所有可删除 CC，跨视图可见的事件受保护，输入 CC 列表不充当删除白名单（`midi_edit.cc:226–246,287–334`）。§5.2 对其他 controller/channel 的承诺与源码有冲突，仍缺 tick 量化、alias 优先级、绑定通道和共享 region view 约束。 |
| P0-3 状态、错误、ID、batch | `PARTIALLY CLOSED` | §6.2 准确保留四类 `rejected`，撤下 `atomic:true`，明确外层成功和逐步部分失败。旧 `batch` 还有显式或派生 `step_id`、首失败下标、`stop_on_error:false` 继续、空步骤错误及 `result.recovery_hint`（`headless_engine.cc:968–1004`）。旧代码按 ID 直接回放，新稿按摘要报冲突。这是需固定公开报文和测试预期的行为差异（`:949–952,1056–1064`）。 |
| P0-4 环境、cwd、registry | `PARTIALLY CLOSED` | §2.2 明确继承 cwd 与 Ardour 环境处理。旧启动在显式 JACK 无 PipeWire 时直接退出，J2 断言 `start()` 快速拒绝，新稿还允许成功启动后报告不可用。直接 JSONL 未设或设空 registry 时旧引擎采用进程内目录，新稿另选磁盘默认值。还应覆盖 `HME_FLUIDR3_GM_SF2`、manifest 已存路径及 artifact basename 规则（`headless_engine.cc:115–118,330–349`，`sound_catalog.cc:226–230,289–307,319–345,417–424`）。 |
| P0-5 替换能力下限与目录工程 | `PARTIALLY CLOSED` | §5.1/§6.1/§8.3 已明确目录落盘、稳定 ID、sidecar、master aliases、WAV/FLAC。Rust 自建目录重开与旧 Ardour 目录直接打开是两个入口，后者的支持或错误仍无定稿。旧 `create` 还接受 `template:e02_demo`、`sound_id` 或 `sf2`（`headless_engine.cc:1006–1007`）。§6.3 的全 op 承诺与 §9 的效果器/SMF 延后冲突。 |
| P1-1 SF2 选型 | `PARTIALLY CLOSED` | §3 已取消预先锁型并设同源 8 维矩阵。需要补固定版本、可构建来源、必过维度、候选均失败时的判定，以及实际合成输出的事件偏移验证。静态核对未取得两个候选的实测证据。 |
| P1-2 Sound Pack 存储与安全 | `PARTIALLY CLOSED` | §7.2 已补独立 manifest、锁序、锁内重读、原子单文件落盘、扫描上限及工程内一次提交。进程在两次写入之间退出时仍缺可重放导入记录。旧 registry 使用 `<manifest>.lock`，与新稿 `.sound_registry.lock` 无法互斥（`sound_catalog.cc:328–345`）。鼓组规则、重复 ID、与工程或独立注册调用共享资源时的清理条件留待 Wave 2 接口定稿。 |
| P1-3 效果器参数与链 | `PARTIALLY CLOSED` | §8.1/§8.2 已撤猜测值域，明确轨级与 Master 的效果归属及持久化顺序。公开 `effect_attach`/`effect_query` 只给当前参数值，`ParameterDescriptor` 仅在 `effect_set` 内部用于校验（`mix_control.cc:108–145`）。全 descriptor 采集方法和旧 PreFader/尺寸相同的 wet/dry 比对仍未定稿。 |
| P1-4 音频导入 | `PARTIALLY CLOSED` | §3/§8.3 已定解码器、格式、单声道扩展、非有限值、文件引用和校验。仍需锁定重采样延迟补偿与取整、超幅、声道上限、`position_samples`/`length_samples`/`source`、输入移动或删除后的错误和重开保证。旧桥接使用 Ardour `import_files`，公开 `length_samples` 直接设置为源文件帧数，需在跨采样率夹具上核对实际渲染与回读（`audio_import.cc:37–85`）。 |
| P1-5 调度精度、tail 和指标 | `PARTIALLY CLOSED` | §8.1 已采用块内切分并分开返回主体和尾音帧数。crate 内部可能有独立渲染粒度，需验证实际偏移。旧 `export_wav` 返回请求起止位置，现有上层读取磁盘实际帧数。兼容请求默认加 1.5 秒会改变指定区间导出的产物，应改为显式选择尾音并冻结统计窗口（`headless_engine.cc:1025–1037`，`tools.ts:2605–2617,2631–2640`）。 |
| P1-6 Tempo/Meter 与 SMF | `PARTIALLY CLOSED` | §8.4 已明确 BPM 对 beat 线性、积分公式、末段、conductor track 和事件排序，§9 也将复杂能力后移。仍需定义正且有限 BPM、拍点/帧取整及误差预算、同 tick 稳定次序、长 delta 和 SMF 重读。在量化后的整数 sample 上验收 `sample→beat→sample` 与 `beat→sample→beat` 应分别定义误差。基础 `export_midi` 是否延后须与兼容表一致。 |
| P2-1 性能口径与资源上限 | `PARTIALLY CLOSED` | §3/§10 已区分启动和 SF2 首音、目标时间及固定宿主 p50/p95，并约定限制 synth 并发和记录峰值 RSS。补齐冷/热页缓存定义、fixture 版本/哈希和并发或内存预算。`<20ms`、`<2s` 作为 benchmark 目标。 |
| P2-2 有界幂等 | `PARTIALLY CLOSED` | §6.2 补了请求摘要与冲突分支。缓存上限、淘汰后同 ID 是否重执行、重启边界、外层/内层 batch ID 占用与回放仍需说明。公开错误码应选定单一值，避免把 `invalid_request` 与 `request_id_payload_mismatch` 当作可互换值。 |
| P2-3 工程 schema 与持久化 | `PARTIALLY CLOSED` | §5.1 定版本、稳定 ID、有限数值、原子写及父目录 fsync。未知字段策略、精度时间单位、版本迁移、损坏恢复、外部素材引用和多文件一致性仍缺可测试的约束。 |
| P2-4 同源声学基线 | `PARTIALLY CLOSED` | §3/§10 已定义干声到单 FX 再到全混的对照，并列帧长、Peak/RMS、活动/静音、削波、频谱与盲听。仍缺固定渲染参数、对齐后的波形差、逐 preset 容差及重复跑的波动基线。Wave 0 应留下无 FX 可判定阈值与样本。 |

## 3. 本轮新发现或遗留事项

### P0

1. **用逐 op 能力表统一 §6.3、§8 和 §9。** 冻结三列，分别为旧行为、Wave 1 行为和对应验收。Wave 1 应显式保留基础单段 `timeline_set`、轨道 CRUD、`midi_query`、`mix_get/set`、`transport_get`、会话恢复及音频 query/move/crop/delete 的实际范围。§4 已提兼容预览探针，§9 应把基础 `sound_preview` 和 SF2 registry 操作列入门槛。I12 校准会另外启动 Dummy 实例调用 `sound_preview`，并读取生成的真实 WAV（`tools.ts:927–951`，`i12_v30_calibration_and_audit.test.ts:194–220`）。保留 11 个 capability ID 和旧字段类型，经 `limitations` 或附加逐 op 字段声明真实子集。显式说明 LV2 发现/回退与旧 Ardour 目录打开的支持边界，冻结可识别旧工程的结构化返回及失败无落盘。如果目标包含直接接续旧工程，应另有转换格式与真实 fixture 验收。

   - **效果器。** Wave 1 保留 `master`/`master_bus` 的 mix 和 dry render；`inspect.tracks[].effects` 返回空数组。对合法且前置条件满足的 `effect_attach/set/query/remove`，建议返回 `failed`、`effect_unavailable`、`unavailable`、`retryable:false`，回显 `request_id`，并保持该 op 的工程、revision 和链状态。`batch` 内仍遵循旧式逐步失败。一条 `music_mix_update` 可先成功 `mix_set` 后调用效果器，测试应保留第一条请求已经提交的事实（`tools.ts:2575–2594`）。
   - **MIDI 导出。** 若 Wave 1 延后整条 op，对合法 `export_midi` 建议返回 `failed`、`midi_export_unavailable`、`unavailable`、`retryable:false`。这是 Wave 1 部分兼容下的新增错误，逐 op 表须明确记录。失败时保留目标原文件且无半成品，上层预先创建的输出目录按其现有行为处理。上层在 `export_midi` 成功后直接读文件并计算 SHA-256，空文件、占位报文或复用旧引擎输出均不能计通过（`tools.ts:2598–2629`）。若必须在 Wave 1 支持旧成功行为，可单独保留基础固定 tempo 导出，按旧引擎单 `MTrk` 的 Format 1、tempo、notes/CC 和错误语义做可解析产物验收，将多轨 conductor、tempo map 等留给 Wave 2（`transport_export.cc:32–77`）。
   - **当前测试证据。** 该提交的 `music_integration/tests` 静态计数为 83 个 `test(...)` 声明。未确认其中有调用 `effect_attach/set` 或引擎 `export_midi` 并要求成功的用例。I10 的 `warm hall reverb` 是风格数据断言，I08 的 reverb tail 来自合成测试缓冲区，I05/I06 中的 MIDI 夹具部分由 TypeScript 自制。明确要求这些 Engine op 成功且读回产物的旧黑盒例子在 `headless_music_engine/tests/e05_client.py:84–87`。Wave 0 用实际调用清单复核；若有成功依赖，将具体用例列为后续波次缺口，Wave 1 的补充协议测试覆盖明确的 unavailable。原用例若失败，完整运行的报告照录失败及原因。

2. **按实际启动路径报告替换覆盖率。** `HME_BINARY` 对 I02 真实 MCP、I03、I09–I13 的相关入口和 J2 生效。I04/I05/I07/I08 有绝对旧路径，I06 有相对旧路径，I04 的 MCP 子进程还覆盖传入环境变量（`i04_v21_tools_and_transforms.test.ts:27,99–126`，`i05_style_learning.test.ts:10,92–94`，`i06_v22_remediation.test.ts:12,166–168`，`i07_form_engine.test.ts:19,339–341`，`i08_section_ops_and_audit.test.ts:11,135–137`）。仅设环境变量得到的全套结果可能混合旧引擎、Rust 和 mock。

   - Wave 1 首先存档旧基线与 Rust 候选的全套 TAP。逐用例记录实际启动的 binary、后端、关键 op、结果以及 skip/差异原因。Rust 门槛是冻结的范围内真实用例全部在 Rust 上通过，且协议/音频专项通过。mock/纯逻辑、仍跑旧引擎、显式延后和环境跳过各自如实计数。全量运行结果无论红绿均保留，新增未解释失败阻断 Wave 1。
   - 硬编码用例可在经验证的隔离容器内使用测试期待的绝对和相对路径，将二者都映射到该轮候选，并核对 spawn 路径与二进制摘要。无法建立隔离映射时用未修改测试的受控选择执行 `HME_BINARY` 子集，在 Rust 侧用等价黑盒 fixture 补上硬编码用例所覆盖的 Wave 1 行为，原用例标为未替换。全量 Rust 替换应在后续门槛中明确如何消除路径限制。禁止覆盖宿主旧二进制作为测试手段。
   - J2 无 PipeWire 用例要求 `EngineAdapter.start()` 在 8 秒内以 `unavailable/realtime_backend_unavailable` 拒绝（`j2_audition.test.ts:57–76`）。建议 M1 对显式 `jack` 保持启动期快速失败，通过旧适配器能识别的 stderr 错误与退出传递；默认 `dummy` 成功启动且实时操作返回不可用。真实 JACK 成功路径明确延至 Wave 4 或继续在 Ardour lane 验证。I12 有一个先断言 Dummy Master clipping、再跳过 live 分支的混合用例，跳过状态之外仍需有 Dummy 段通过的证据（`i12_v30_calibration_and_audit.test.ts:234–259`）。因此 §9 Wave 3 的 `83/83` 指标也应写明环境条件、各 lane 和接受的 skip。

3. **锁定数据语义及 Wave 0 的可采集边界。** `discover.sound_catalog` 按旧数组结构，独立 catalog 保留对象。旧 dispatcher 通过 `op:"midi_range_replace"` 进入替换模式。针对直接 JSONL 的 CC 替换，`cc` 优先于 `control_changes`，`beat` 优先于 `start`。省略 CC 字段则保留。显式 `[]` 清除全部可删除的区间内 CC。非空列表同样先按旧规则清除，再按传入的 controller/channel 插入。将共享 view 区间外可见性、ticks 量化和绑定默认通道写入直接协议夹具，并独立跑上层保护用例。全部公开 op 做静态清点，Wave 0 执行范围以第 4 节为准。现有旧二进制的 descriptor 采集依赖公开协议之外的入口，完整运行时采集放到 Wave 2 门槛。

### P1

- **区间渲染可比。** Wave 1 的兼容 WAV/Stem 默认精确输出区间帧数，保留旧 `export_wav` 的起止字段，尾音显式 opt-in 或放到扩展 op。冻结量化、取整、预滚、跨起点持续音符/CC、普通轨当前 mute/solo 和 Master mix 的效果，分别验证 `master` 与 `master_bus`、首个冷启动 stem 及非零起点。旧普通 stem 会临时解除目标 mute/切 Solo 后渲染全工程总线，含 Master FX 的实测可能与 §8.1 新约定不同（`headless_engine.cc:848–892`）。Wave 2 应用 wet/dry 金样决定等价边界。
- **导入与 registry 持久化。** 区分源帧数、渲染帧数、工程区间和对外 `length_samples`，覆盖 44.1→48k、96→48k 和 FLAC、非零位置、素材变更/缺失以及 `save_as`。直接 JSONL 用例覆盖空、相对、绝对 registry 配置及两进程写入。双引擎若共写同一 registry，使用同一 canonical manifest 派生锁名及兼容序列化；否则用隔离副本做对照。Wave 2 的 Pack 日志需能区分写入已提交但目录 fsync 失败等状态，恢复前重新核对 registry、pack 与现有引用。
- **descriptor 证据分层。** 本地 Ardour 9.10 bundle 已找到 EQ、Compressor（含 stereo 变体）、Reverb 的 TTL，能先核对静态声明。例如 Reverb `Room Size` 的 TTL 最小值为 `0.5`。运行时实际应用的 descriptor 仍待验证。Wave 0 记录插件 URI、TTL 来源、默认回读和有界 `effect_set` 边界探针；Wave 2 开工前再用隔离的一次性只读探针导出运行时 `ParameterDescriptor`，包括语义名和端口索引、lower/upper、默认值、normal、单位、log/toggled，以及实际链顺序。该探针可链接同构建的 Ardour 库或在隔离构建副本上加临时采集入口，旧公开协议无需改动（`mix_control.cc:87–145`）。

### P2

- **预先定义指标与允许差异。** 性能记录冷/热缓存、编译版本、硬件、fixture SHA-256、线程数及峰值 RSS。声学以重复跑基线确定底噪和容差，分别比较主体/尾音、通道聚合、窗口 RMS、波形或频谱误差及盲听样本。工程 schema 另列未知字段、数值精度与损坏恢复用例。SMF 扩展验收包含文件重读、同 tick 次序、长 delta 以及独立 DAW 导入。

## 4. Wave 0 执行建议与最小退出门槛

以下为启动后执行的顺序与建议工时，本次复审未执行。按单人约 2.5 个工作日设首轮硬上限，前提是旧运行时可启动且候选依赖可离线重建。等待依赖与人工试听单列，不计作验证通过。

| 顺序 | 建议工时 | 动作与产物 |
|---|---:|---|
| 0A 预检 | 0.5 天 | 选隔离执行目录及新引擎工作区，固定旧 binary SHA-256、三个子仓版本、Node/Rust/宿主信息、Ardour runtime 及 SF2/WAV/FLAC fixture 哈希。确认旧 Dummy `ping/discover`、注册表和一次真实 WAV/Stem 最小探针可达，确认两套候选和传递依赖能在已授权来源离线构建。现场已有旧二进制、Vamp/LV2 bundle 与系统 `FluidR3_GM.sf2`，默认 Cargo 源目录里未找到这两个候选。三种设计所列字体的实际路径、版本和 32 小节工程 fixture 仍需确认。依赖不足时记录缺失版本与来源，先完成可运行的旧协议采样。 |
| 0B 协议与用例基线 | 1 天 | 由 dispatcher、EIP 与消费者生成 op/alias/用例矩阵。以项目原命令 `node --test --test-concurrency=1 --import tsx --test-reporter=tap tests/*.test.ts` 串行跑旧 lane 一次，从隔离的 Integration 根执行，保存 TAP 与进程路径。另以直接 JSONL 采样成功、代表性失败和边界。效果器、MIDI、live JACK、LV2 等延后项记录旧成功路径或限制，采样优先覆盖会影响 Wave 1 的协议。每个 fixture 保存请求序列、原始 stdout、stderr/退出码、文件及预期对照。 |
| 0C SF2 Spike 与干声 | 1 天 | 用同一可复验 SF2、MIDI、增益、48 kHz、禁用内置 FX，驱动两候选与旧参考，先用系统 FluidR3 GM 固定上层依赖的音色与鼓组，再补可用的多 bank 字体。记录 §3 的八维结果、音频样本、事件偏移和传递依赖。对 JSONL 无法输入的 pitch bend/modulator 压力项使用直接 synth 事件夹具及对应预制 MIDI 或独立同版本 FluidSynth 参照，记录两条证据来源。锁定通过候选的版本、依赖和编译 feature。 |

- **隔离与时间约束。** 旧引擎输入工程用副本，测试 temp、cwd、XDG runtime/config/cache、registry、输出及日志限定到专用任务目录或隔离账户，字体及 Ardour bundle 只读，旧引擎用例串行。旧 `audio_import` 会在继承 cwd 创建音频源 symlink，直接协议采集务必从可写隔离 cwd 启动（`audio_import.cc:37–49`）。集成全套由各用例建立 sandbox registry，统一覆盖 `HME_SOUND_REGISTRY` 会改变被测行为。建议为控制请求和短音频渲染分别设置初始 10 秒、120 秒超时并记录超时/退出原因。0A 到时仍缺依赖或无法启动旧基线时列为相应退出项阻塞，协议与选型分别记账。完整 LV2 运行时 descriptor、wet FX 系统对照、生产切换与实时实现计入后续波次。
- **退出 1，能力和用例矩阵可执行。** 每项 op 与 alias 标明 `Wave 1 支持`、`具名 unavailable`、`后续验收` 或仅旧引擎支持。83 项有真实执行/Mock 分类和硬编码路径、后端、跳过原因记录。旧基线 TAP 和范围内的 Rust 执行计划能独立复跑。Smoke、J2 缺服务以及 FX/MIDI 延后项均有精确预期。任何未定位的范围内旧基线失败保持为阻塞。
- **退出 2，最小金样覆盖且可重放。** 至少覆盖 discover/catalog/summary/inspect/query、生命周期与锁恢复、固定 tempo/meter、E11 注册与预览、MIDI 区间边界/CC/共享 view、拒绝与 batch/replay、导入后重开、Dry WAV/Stem 与两个 Master 别名、registry/cwd 和后端选择。前两轮回放输出结构和不变量一致。JSON 差分只对生成 ID 作稳定映射，对版本、时延、临时路径单列白名单，严格比较类型、可空与缺失、错误值、计数和样本位置。跨引擎有意变更写入能力矩阵。音频保存同源 PCM/WAV、主体帧数和所用指标；至少一份直接 `export_midi` 旧成功样本及 FX 默认/失败样本为后续留证。
- **退出 3，至少一个候选有可复验的落选/采用比较。** 采用者须通过实际 bank/program 与 ch9、CC11/64 行为、无内置湿声、超复音无卡音、关键事件 sample offset、有效音频与精确区间帧数、发布二进制依赖检查。CC1、默认 bend、modulators 和响度/频谱差异逐项记录，必过 fixture 的差异需落入预先冻结的容差，其他偏差有已知限制及其对 Wave 1 声明的影响。记录两个候选的实测或具体排除证据。关键项缺证或两个候选均不满足时，Wave 1 保持阻塞并重新决策。
