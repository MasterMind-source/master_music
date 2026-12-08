# Music Engine M1 整体代码评审

## 1. 总体结论

**`NEEDS REWORK`。当前可以在隔离工作区对新建工程试用 Lite 离线流程，尚不具备让 `music_agent_core` 正式默认切流的条件。**

独立 Rust 引擎已跑通目录工程、MIDI/CC、SF2、原生效果器、浮点 WAV、SMF1 和声明式 CLI。Wave 3 保持 MCP `v2` 的 10 个工具，并将六个 Pack action 接入 `music_sound`。阻塞集中在三处：上层文件授权与实际读写脱节，磁盘写入结果与公开恢复状态可能分叉，正常协议允许的工作量足以压垮进程。I12 的红灯另有明确的信号链原因，应修正测试语义。

审查对象为 `music_engine@f672a4a64d5b4ead66772a29d93fdba744483b79`、`music_integration` 的 `b96c015..b58aed90a3e93721c6d4bf4daf2ddd3d65b0867d`。以 `docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md` v2.1 与 `contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md` v1.1 为准，定向读取 Ardour `7cc1000` 和 Agent Core `7c90535` 的直接调用链。下文将本轮只读实测、代码可证和既有报告相互区分。路径均相对工作区根目录，行号对应上述版本。

## 2. 分级问题

### P0 · 阻塞默认切换或安全缺陷

| 编号 | 问题与定位 | 影响与修复 |
|---|---|---|
| P0-01 | **Pack 导出可覆盖权威数据或正在持有的锁。** `music_integration/packages/mcp-server/tools.ts:857–860`、`music_integration/packages/core/sandbox.ts:121–158`、`music_integration/packages/core/engine-adapter.ts:98–102`、`music_engine/src/sound/pack.rs:238–257`、`music_engine/src/state/mod.rs:85–92`。 | 工作区包含工程、注册表及 sidecar，路径校验允许普通文件，导出最终以 `rename` 替换目标。覆盖持锁 sidecar 会切换 inode，使后续进程取得另一把锁。将导出限制在调用方拥有的产物空间，默认避免覆盖。Rust 的所有产物入口统一拒绝与工程、registry、packs 或锁重叠，并以目录句柄为基础完成发布。 |
| P0-02 | **Pack 外部路径的授权与使用有时间差。** `music_integration/packages/mcp-server/tools.ts:801–829,834–838`、`music_integration/packages/core/sandbox.ts:167–209`、`music_engine/src/sound/pack.rs:259–277,317–337`、`music_engine/src/sound/sf2.rs:11–15,76–94`。 | Integration 检查一份 manifest，并吞掉部分读取或解析失败，再向引擎转发路径和布尔值。Rust 重新读文件，`true` 直接关闭 manifest 根约束。目录扫描的文件类型检查与后续打开也分离。可变工作区中，已批准的路径或内容可能在实际打开时已变更。将外部许可绑定到服务端确定的允许根与本次打开的文件，安全打开相对路径并使用同一文件描述符校验、解析，检查失败关闭授权。对已有 registry 资源在实际加载时落实同一信任边界。 |
| P0-03 | **SF2 目录预检无法保护完整加载器。** `music_engine/src/sound/sf2.rs:11–72,76–101`、`music_engine/vendor/soundfont/src/riff.rs:165–179,246–267`、`music_engine/vendor/soundfont/src/lib.rs:45–56,118–126,155–163`、`music_engine/vendor/oxisynth/src/core/soundfont/sample_data.rs:17–34`、`music_engine/vendor/oxisynth/src/core/soundfont/sample.rs:104–113,123–140`。 | `phdr` 预读边界只覆盖元数据查询。完整加载存在按文件声明分配、子块范围未约束到父容器、bag 索引 `unwrap`、样本循环直接索引等路径。畸形或超预算音源可退出进程。完整验证同一个已打开的 regular file，逐层限制 RIFF、样本、索引与内存成本，将失败转成结构化错误。对未经信任的大型解码任务可再加资源受限的进程隔离。 |
| P0-04 | **`rename` 成功后的同步失败会让磁盘与会话对同一 revision 得出相反结论。** `music_engine/src/state/mod.rs:67–98`、`music_engine/src/protocol/mod.rs:149–158,316–324,691–719`。 | 目录 `fsync` 失败时，新文件可能已经可见。`mutate`/`save` 返回普通失败，保留旧内存状态，后续写可覆盖已经可见的版本，违反 `project_apply` 失败保持磁盘与内存不变的承诺。将“提交前失败”和“已替换但耐久性未确认”建模成不同结果，后者返回 `uncertain`，冻结后续写并通过持锁重读确认 revision 和内容。同一规则应覆盖 registry 和 Pack 写入。 |
| P0-05 | **工作量和内存缺少端到端预算。** `music_engine/src/main.rs:30–47`、`music_engine/src/protocol/mod.rs:102–140,723–767`、`music_engine/src/dsp/renderer.rs:34–55,224–230,257–261,274–322`、`music_engine/src/dsp/audio_io.rs:17–22,45–119,132–138`、`music_engine/src/sound/sf2.rs:76–101`。 | JSONL 按整行读取，缓存只限条数，batch 只限嵌套深度。渲染上限为一小时绝对结束位置，48 kHz 单个立体声缓冲约 1.29 GiB，八轨一组加 Master 约 11.59 GiB，之后还保留请求的 stem。短中段也会整段预热和分配。引入请求/响应、工程、缓存、解码、SF2 和 render 的字节与工作量预算，分块保留 DSP 状态并流式写盘，分配失败可报告。在耗费处理之前检查 WAV 格式容量。 |
| P0-06 | **合法有限输入可在 DSP 变成非有限值，指标阶段可 panic。** `music_engine/src/dsp/audio_io.rs:62–78,161–164,181–204`、`music_engine/src/dsp/renderer.rs:48–54,168–170,294–310`、`music_engine/src/protocol/bundle.rs:59–68`。 | Float32 解码只归零 `NaN`/`Inf`。有限的大幅值经 FX、增益和求和仍可溢出，写盘会归零，指标却继续使用原值，JSON 数值转换和 `unwrap` 可令进程退出，且已有 WAV 可能已发布。定义可接受输入幅度与累加精度，在各处理边界验证，指标和写盘共享同一批有限样本并返回类型化错误。保留普通高于 0 dBFS 的有效浮点信号以支持削波诊断。 |

### P1 · 本轮收口

| 编号 | 问题与定位 | 影响与修复 |
|---|---|---|
| P1-01 | **恢复门会拦住恢复动作。** `music_integration/packages/mcp-server/tools.ts:157–169,596–605,2292–2295,2347–2350,2384–2409`、`music_integration/packages/core/engine-adapter.ts:232–244,269–295`。 | `stem_audit` 的不确定结果开启恢复门，`open`/`close` 同属被拦写动作，而成功生命周期才清门。Pack/工程写超时没有进入统一恢复流程。允许明确的恢复生命周期，等待前一请求终态或重启子进程，重读工程和 registry 后再解锁。覆盖“超时→禁写→恢复→新写”的完整 MCP 用例。此项与 P0-04 同批修复。 |
| P1-02 | **Pack 两阶段的失败判别缺少独立的 Pack 提交状态。** `music_engine/src/sound/pack.rs:52–68,348–435`、`music_engine/src/protocol/mod.rs:24–84`。 | 第一阶段目录同步失败会直接返回，缺少残余诊断。第二阶段通过“本次创建资源是否被任何 Pack 引用”判断 Pack 已可见，复用已有资源或扫描生成空映射时可误判。进程在两阶段间退出时也无持久恢复记录。以事务 ID、目标 Pack 身份及已写内容确定结果，持锁维护可重启核对记录或采用单一事务存储。将 `partial_import_commit_uncertain` 规范为 `uncertain`，并保留明确的核对提示。 |
| P1-03 | **双引擎锁共享无法保护 Pack 引用。** `music_engine/src/sound/pack.rs:13–37,163–166`、`music_engine/src/sound/mod.rs:294–335`、`headless_music_engine/src/sound_catalog.cc:327–351,575–585`。 | 正常 canonical sidecar 与顺序可防 Lite 并发丢写，旧引擎能在同一 registry 锁下删除 Pack 正在引用的音源。切流期分离两引擎的可写 registry，或让两端共用引用校验与锁协议。阻塞锁需要有限等待和结构化忙碌响应，保证 TS 超时后引擎可以恢复服务。 |
| P1-04 | **预设探测接受并放大不完整输入。** `music_engine/src/sound/sf2.rs:20–72`、`music_engine/src/sound/mod.rs:402–431`、`music_engine/src/sound/pack.rs:266–315`。 | `phdr` 有长度及深度限制，但可接受不在规范 `pdta` 位置的 `phdr`，跳过末条而未校验终止记录，找到后也无需走完根容器。扫描有访问计数，但 `.sf2` 分支未要求普通文件，每个预设仍可生成候选或诊断，且达到阈值直接视作截断。限制检查位置、完整性、文件类型及累计预设/响应字节，区分确实有未扫描条目与恰好达到上限。 |
| P1-05 | **路径脱敏分散，公开对象可带出私有字段。** `music_engine/src/model/mod.rs:78–92`、`music_engine/src/protocol/project.rs:37–53,301–325`、`music_engine/src/sound/mod.rs:19–23,51–70,204–247`、`music_engine/src/sound/pack.rs:39–45,116–125`、`music_engine/src/state/mod.rs:23–31`。 | `project_dump` 会移除 `source_path`，普通 import 也只记录公开 basename，但 `inspect` 从持久化区段透传 `source`。Catalog 仅去掉顶层 `internal_path`，自定义预设可保留额外字段，Pack list/get 原样返回存盘数据。应在 ingress 校验私有与公开字段，所有公开结果使用显式 DTO 字段清单，统一生成安全相对产物名，并覆盖恢复和错误响应。 |
| P1-06 | **省略父请求 ID 的 batch 共享子步骤缓存空间。** `music_engine/src/protocol/mod.rs:102–140,723–767`、`music_engine/tests/support.rs:39–57`。 | 本轮只读探针确认两个独立的匿名 batch 会碰撞，第二个返回子步骤 `request_id_payload_mismatch`。父/子显式 ID 重复也缺少预留检查，可能造成重复入队或错误覆盖。正式校验非空字符串 ID，若保留无 ID 兼容入口，则派生本次调用独有且不会抢占显式重放 ID 的子键。加父子碰撞、命名/匿名连续批次、逐步重放和 FIFO 边界测试。 |
| P1-07 | **持久化校验缺少序号、区域和绑定不变量。** `music_engine/src/model/mod.rs:155–166,212–314`、`music_engine/src/model/midi.rs:52–60,144–174`、`music_engine/src/protocol/mod.rs:149–155,430–440,479–490,543–561`、`music_engine/src/protocol/project.rs:246–266,336–384`。 | 存盘允许溢出边缘的 revision/counter、重复 region ID 或与自动 ID 发生冲突的计数器。声明式 Note ID 可超过增量编辑允许的 `u32`，同一请求重复删除会虚增计数。旧 bind/preset 路径与 `project_apply`/Pack 的鼓组约束也不一致。统一安全整数上限、生成器和绑定校验，计数使用 checked arithmetic，明确重绑时原 Notes/CC 的声道策略，覆盖 Wave 1 文件升级和跨入口往返。 |
| P1-08 | **工程目录生命周期仍有失败残留和路径身份差异。** `music_engine/src/state/mod.rs:101–155,160–170`、`music_engine/src/protocol/mod.rs:189–208,229–235,240–279,326–354`。 | 同一工程的 reopen 走词法绝对路径比较，别名路径可能重新争抢自己的锁。create/save_as/snapshot 先建目标目录，之后保存失败可能留空目录，create 内联 SF2 注册也先于工程路径校验。复用 canonical 工程身份，持稳定 sidecar 执行锁后复验，以暂存加一次发布建立工程，限制失败清理到本次拥有的状态。 |
| P1-09 | **Bundle 只承诺单文件原子，整组失败无可核对结果。** `music_engine/src/protocol/bundle.rs:52–71`、`music_engine/src/cli/mod.rs:67–77`、`music_engine/docs/WAVE2_ACCEPTANCE_REPORT.md:101–103`。 | 各 WAV 并发发布，错误汇总发生在发布之后，CLI 的 MIDI 还在其后。单文件失败可能留下好坏混合或覆盖先前产物。使用每次独占的 staging 与一次目录发布，或明确公开 `partial_failure`、本次已发布列表和产物版本。为 I/O 阶段失败与同目标并发补测。已有文档对单文件原子的限定应保留。 |
| P1-10 | **MIDI 实际触发仍受 64-sample 块限，微短音符另有错误。** `music_engine/src/dsp/renderer.rs:60–82,126–149`、`music_engine/vendor/oxisynth/src/api/write.rs:87–91`、`music_engine/vendor/oxisynth/src/core/write/mod.rs:149–164`、`music_engine/docs/WAVE2_PROTOCOL.md:54`。 | 子切片只控制读取，Synth 内部仍批量预生成。48 kHz 最多约 1.31 ms 的块内延迟；Note On/Off 量化到同一 sample 时，Off 会先于自己的 On。对齐 V4 §8.1 的调度门槛或批准并公开偏差，明确定义零帧音符，测试非整块偏移、临界时值和击打/CC 踏板。 |
| P1-11 | **Tempo 数学、声明式 merge 与跨层时间换算未闭环。** `music_engine/src/model/timeline.rs:44–77,97–138`、`music_engine/src/model/automation.rs:48–59`、`music_engine/src/protocol/project.rs:120–130`、`music_engine/src/protocol/mod.rs:392–421`、`music_integration/packages/core/time.ts:2–10`、`music_integration/packages/mcp-server/tools.ts:348–350,2114–2139,2186–2229,2659–2682`。 | 稀疏极值或极近 Tempo 节点可使斜率或乘积非有限，转换为整数会掩盖异常。`project_apply merge` 仅输入新 scalar 时旧 map 仍覆盖它。Integration 又固定 48 kHz 和恒定 BPM/拍号，合法变速、变拍、高采样率项目会错裁、错算活跃窗口。共享 map 覆盖规则，使用归一化解析公式、总时长边界与可失败转换，公开真实 sample rate，沿用权威 beat 计算并测试斜坡、变拍及多采样率。 |
| P1-12 | **音频源验证、解码和重采样之间存在语义差。** `music_engine/src/dsp/audio_io.rs:17–26,45–119`、`music_engine/src/dsp/renderer.rs:43–54`、`music_engine/src/protocol/mod.rs:532–556`、`music_engine/src/protocol/project.rs:301–325`。 | 哈希和解码分开打开源，无法保证渲染读取的是已校验内容，存盘源采样率/帧数也未与解码结果复核。任意非零源 rate 进入 FFT 重采样规划，处理规模还依赖频率比。使用同一稳定快照读取，流式哈希并核对元数据，限制采样率、比例、FFT 规模和输出帧数。单独验证短源、损坏/提前 EOF、44.1↔48 kHz、相邻裁剪和源替换。 |
| P1-13 | **接受的工程采样率高于 Synth 上限。** `music_engine/src/model/mod.rs:212–219`、`music_engine/src/protocol/mod.rs:184–187`、`music_engine/src/sound/sf2.rs:123–132`、`music_engine/vendor/oxisynth/src/core/settings.rs:89–92,133–135`。 | 工程接受至 192 kHz，OxiSynth 至多 96 kHz，绑定 SF2 的高采样率工程可通过校验却在渲染返回 `preset_load_failed`。按工程内容做能力预检并给出 `unsupported_sample_rate`，或在受支持的内部采样率合成后高质量重采样。 |
| P1-14 | **SMF1 多轨输出可在共享 MIDI 端口发生声道冲突。** `music_engine/src/dsp/midi_export.rs:7–12,33–44,61–78,112–147`、`music_engine/src/protocol/project.rs:269–279`、`music_engine/scripts/wave2_e2e.py:100–105,154–157`。 | `MTrk` 不隔离 MIDI 通道，默认多条旋律轨都为 channel 0，各轨 Bank/Program、CC 和同音高 Note Off 在共享端口会相互影响。`tick` 还将 4 字节 VLQ 的限制用于绝对 tick，线性 Tempo 只限制单段事件数。同 tick 同优先级事件也不保证按源 beat 排序。定义可移植的通道/端口分配或明确拒绝不可表示的路由，保留 ch9，宽类型存绝对 tick，仅限制 delta，设全文件事件预算并加入独立合并回放检查。 |
| P1-15 | **引擎类型仍由相邻目录推断，正式入口无法覆盖。** `music_integration/packages/core/engine-adapter.ts:66–96,172–175`、`music_integration/packages/mcp-server/index.ts:6–18`、`music_integration/packages/mcp-server/tools.ts:277–282,996–999,1083–1088`。 | 现场目录结构能正确识别，换布局或 launcher 后可能给 Lite 注入 Ardour 环境，或剥掉 Ardour 所需环境。Adapter 选项未贯通 MCP 及辅助引擎，discover 结果也不校验选择。贯通明确的部署配置，用启动握手验证能力及类型，覆盖主进程、音源试听/校准辅助进程以及默认 Ardour 环境。 |
| P1-16 | **Pack apply 的 revision 未形成三层契约。** `music_engine/src/sound/pack.rs:234–236`、`music_integration/packages/mcp-server/tools.ts:853–856,2351–2365`、`music_integration/packages/core/engine-adapter.ts:269–303`、`music_agent_core/packages/integration-port/src/mcp-client.ts:247–259,265–305`。 | 单服务队列及 Adapter 的 expected revision 可拦陈旧写。Pack apply 仅返回 `pack_id` 与 `track_ids`，Agent 的直接及 batch revision 推断只认识 `sound.bind`。下一次带 revision 的编辑可能被拒，简单补 `+1` 也会影响幂等重放。返回权威 Integration revision 和重放标志，直接与 batch 都消费同一事实，并统一区分工程 revision 与 registry 变更。 |
| P1-17 | **有明确的旧协议差异尚未纳入差分。** `music_engine/src/protocol/mod.rs:24–84,650–662`、`headless_music_engine/src/mix_control.cc:109`、`headless_music_engine/src/headless_engine.cc:218–240,249–270`、`music_engine/tests/eip001_compat.rs:38–54,60–93`。 | 兼容的重复 effect attach 返回 Lite `effect_exists`，旧公共码是 `effect_already_attached`。错误分类表也缺真正可用的 `uncertain` 映射。用逐操作的成功和负例金样锁定公共错误矩阵，核对 `status/error_code/category/retryable` 与恢复行为。 |
| P1-18 | **Pack 套用的角色未成为上层实际使用的角色。** `music_engine/src/sound/pack.rs:225–227`、`music_engine/src/protocol/mod.rs:160–163`、`music_integration/packages/mcp-server/tools.ts:348–360,1758–1786,2218–2229`、`music_integration/tests/i14_lite_engine_and_sound_packs.test.ts:127–131`。 | Lite 持久化 `track.role`，常规 summary 未带出，校准/审计仍依赖已有蓝图映射或轨名推断。显式 role 与名称不一致或已有角色缓存时，可能按错角色使用音量预算和活跃判断。公开权威角色，应用 Pack 后更新派生映射，覆盖与角色不同的轨名、旧映射及重开。 |
| P1-19 | **I12 将不同的信号断言和实时能力绑定成同一结果。** `music_integration/tests/i12_v30_calibration_and_audit.test.ts:234–259`、`music_integration/packages/mcp-server/tools.ts:2265–2285`。 | Lite 抓住 Master 削波，却因本例的纯轨 stem 不热而整项失败。旧引擎离线断言完成后仍会被后段实时条件计作跳过。保持独立阈值，并拆分 Master、stem 和 Live 用例，具体测点见第 3 节。 |

### P2 · 下阶段优化

| 编号 | 问题与定位 | 影响与修复 |
|---|---|---|
| P2-01 | `music_engine/src/dsp/effects/filters.rs:52–59`、`music_engine/src/dsp/effects/reverb.rs:15–26,46–55`、`music_engine/src/dsp/effects/mod.rs:123–148`。 | 正常值域下混响反馈小于 1，未发现常规输入引发自激的代码证据。递归状态缺少 denormal 处理，低采样率多个高频段还会被压到相近频率。对递归状态做受控归零，记录低采样率响应并加长尾/静音 CPU 测量。非有限崩溃另由 P0-06 收口。 |
| P2-02 | `music_engine/src/dsp/renderer.rs:84–109,154–167`、`music_engine/src/model/timeline.rs:79–129`、`music_engine/src/model/automation.rs:63–96`、`music_engine/src/dsp/midi_export.rs:149–171`。 | 每 sample 从头扫 Tempo Map，CC lane 先扩展再排序，密集项目增加耗时和临时内存。手工 CC 可覆盖末点后的自动化保持值，下降曲线从半整数开始时跳过起点切换。预计算累计积分并按 sample 推进，定义手工 CC 与自动化优先级，覆盖量化边界及 WAV/SMF 一致性。 |
| P2-03 | `music_engine/src/dsp/audio_io.rs:199–219`、`music_engine/scripts/wave2_e2e.py:36–45`、`docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md:248`。 | V4 表述 50 ms 滑窗，实际为不重叠块加尾部短块，另有全段 RMS。独立测量脚本验证了相同口径，无法证明滑窗口径。对齐规范并明确步长、短尾权重和 clipping 的 `>= 1`，补跨窗脉冲 fixture。 |
| P2-04 | `music_engine/src/dsp/effects/mod.rs:163–178`、`music_engine/tests/wave2_expression.rs:59–67`。 | 选频测试比较处理后的 1 kHz 和默认 EQ 的 50 Hz，只能证明中心增益。样本对比使用 `zip`，可让被截断的前缀通过。用相同处理链对比两频率，先断言帧长、通道和采样率。 |
| P2-05 | `music_engine/tests/support.rs:18–25,91–108`、`music_engine/scripts/integration_lane.py:18–50`、`music_engine/scripts/measure.py:25–50`、`music_engine/scripts/wave2_e2e.py:87–124`。 | 测试依赖忽略目录的 Wave 0 金样、宿主音源、隔离工具及本机布局。隔离脚本会复用已存在的副本，且退出码成功时可放过零匹配或空选择。`--out` 复用时 E2E 脚本会清理同名产物。固定副本提交和金样身份、逐项校验实际匹配与启动的引擎，发布最终日志，使用专用新目录记录产物。 |
| P2-06 | `music_engine/src/dsp/effects/mod.rs:79–105,110–119`、`music_engine/src/protocol/project.rs:30–35`、`music_engine/src/protocol/mod.rs:635–653`。 | 声明式 FX 归一化会忽略多余字段和传入 URI，持久化 `comp` 别名可通过参数校验，渲染却只识别 `compressor`，不同别名还绕过去重。统一以 canonical ID 校验、去重和 dispatch，显式接受旧声明的字段与别名并验证 URI。 |

## 3. 分维度深度核查

### Rust 内核与协议

- `.mproj.json` 的字段类型、未知字段和核心浮点值域已有防线。`mutate` 先克隆、运行请求、统一验证再原子写盘，正常非法输入路径可以零修改。工程 sidecar 独立于会被替换的 JSON inode，存在的工程经 canonical 路径绑定锁，旧 `.ardour` 工程先走显式不兼容分支。MIDI range replace 对字段省略、跨边界长音、CC 半开区间和同 pitch/channel 重叠的主要语义与 V4 §5.2 对齐。剩余风险见 P0-04、P1-07/08。`music_engine/src/model/midi.rs:12–38,98–101,119–143,160–195`，`music_engine/src/state/mod.rs:101–155`。
- JSONL 对可解码文本中的坏 JSON 返回结构化失败并继续，坏 UTF-8 与 IO 读错走 `lines()` 的错误分支后退出。CLI 使用 `std::env::args()`，也应改为支持不可解码系统参数的结构化拒绝。普通有 ID 的请求规范化后重复回放正确，4096 条 FIFO 行为已只读核实。Named `batch` 的 stop/continue、第一失败下标和无通用回滚语义对齐 EIP；匿名批次例外见 P1-06。`music_engine/src/main.rs:13–20,30–50`，`music_engine/src/protocol/mod.rs:102–140,723–767`。
- `Cargo.toml` 锁定关键音频组件并以本地 vendor 覆盖。与本机 Wave 0 vendor 对照，`SoundFont` 定义上的 patch 为 `#[derive(Clone)]`。它复制 `Vec` 和 `Arc<Preset>` 句柄，PCM 位于 `Arc<[i16]>`，vendor 有 `Send + Sync` 编译期约束，每轨独立构建 Synth。浅克隆在所审路径上成立。缓存当前上限为 8 项，未按字节计量，锁内执行加载。`music_engine/Cargo.toml:11–30`，`music_engine/vendor/oxisynth/src/core/soundfont/mod.rs:19–33`，`music_engine/vendor/oxisynth/src/core/soundfont/sample_data.rs:8–14,45–46`，`music_engine/src/sound/sf2.rs:74–101,123–139`。

### DSP 与声学

- 轨级链顺序为 synth/decode → pre-fader FX → gain/pan，Master 汇总可听轨后执行自己的 FX 和 gain/pan。显式 stem 无工程 solo/mute 副作用，裁剪前预热会保留中段混响。gain/pan 是绝对值且按 sample 在 beat 域求值。Tempo 常速、step 及常见线性区间有解析式和逆函数测试，Meter 本身不改变物理时间。FX 参数有金样/边界测试。MIDI 调度、时间极值、采样率及整体预算的限制见第 2 节。`music_engine/src/dsp/renderer.rs:126–174,247–322`，`music_engine/src/model/timeline.rs:149–185`，`music_engine/tests/wave2_expression.rs:23–73`。
- WAV/FLAC 走 Symphonia，单声道等幅复制，输入 `NaN`/`Inf` 归零，WAV 输出为 32-bit IEEE float，重采样调用 Rubato `FftFixedInOut` 并补偿输出延时。V4 §8.3 写的是 polyphase/sinc。需用实际 FFT 算法与导入信号边界验收，保留 caller-owned 所有权。SMF1 的 Conductor、PPQ 480、Tempo/Meter、事件优先级、越界错误有 midly 独立读取，消费端合并声道问题见 P1-14。`music_engine/src/dsp/audio_io.rs:24–119,138–164`，`music_engine/src/dsp/midi_export.rs:33–109,112–183`，`music_engine/tests/wave2_expression.rs:220–399`。

### Sound Pack 与安全

- 正常 Lite 双锁顺序为 registry → packs，持锁重读再写。已有真实目录与 symlink 目录别名八进程导入测试，以及同文件/同锁 inode 的拒绝用例。Pack apply 先完整校验工作副本，再通过工程提交逻辑应用；目录扫描只产角色建议，初始 roles 为空。静态路径 containment、Pack 角色与 Bank 128/ch9 约束有测试。共享旧 registry 的引用保护、授权时间差、完整 SF2 和两阶段恢复状态见 P0/P1。`music_engine/src/sound/pack.rs:13–68,77–109,163–236,266–315`，`music_engine/tests/wave2_packs.rs:72–197`。

### 跨层接入与 I12

- Wave 3 在一个 schema 增加 `pack_import/list/get/apply/export/delete`，I14 向真实 MCP 执行 `listTools`，核验 10 个工具名称并走完 Pack 生命周期。I04–I08 的修改仅将 binary 选择改为环境变量优先。现有 Ardour 固定 layout 继续取得原环境，I14 也覆盖 Pack `unknown_operation` 后的旧 catalog 查询。`music_integration/packages/mcp-server/tools.ts:832–863,2968–3004,3274–3280,3325`，`music_integration/tests/i14_lite_engine_and_sound_packs.test.ts:27–66,69–154,226–241`。
- I12 的两条告警对应不同测点。Lite stem 取轨级 FX 后 gain/pan，报告四轨均为 −4.71 dBFS；四轨同相加总再经 Master +6 dB，计算为 `−4.71 + 20 log10(4) + 6 ≈ +13.33 dBFS`。Ardour 临时 solo 目标后走整条 Master 导出链，本机导出预设采用 16-bit PCM，满刻度读数无法反映超幅大小。`stem_hot_headroom` 的 `> −1 dBFS` 与 Master 的 `>= −0.3 dBFS` 可各自保留。给报告标注实际测点与格式，添加单轨刚过/刚低于阈值、多个未过阈值的轨叠加触发 Master 两个 Dummy 用例，并把实时拒绝放到独立 Live 用例。`music_integration/tests/i12_v30_calibration_and_audit.test.ts:234–259`，`music_integration/packages/mcp-server/tools.ts:2265–2285`，`music_integration/docs/WAVE3_LITE_ENGINE_INTEGRATION_REPORT.md:37–48`，`headless_music_engine/src/headless_engine.cc:848–891`，`headless_music_engine/build/ardour-9.10/share/ardour9/export/WAV (tagged).format:3–14`。

### 测试与证据质量

| 证据 | 审计结果 |
|---|---|
| 本轮只读实测 | 两仓提交与范围正确，工作树干净。Lite Release SHA-256 为 `97548bf989f9f078cfdfd7aa9c00475b385401cf914a4af7186a54f092d75b4b`，与 Wave 2 一致。`readelf` 显示 `libgcc_s.so.1`、`libm.so.6`、`libc.so.6` 为直接依赖。`tsc --noEmit --incremental false`、差异空白检查通过。对该二进制实测 ping/discover/catalog、内存 Pack list、JSONL 坏 JSON 后继续、键序变化重放、payload 冲突、4096 FIFO、命名 batch stop/continue、JACK 启动拒绝、CLI 声明校验通过。另复核匿名 batch 错误见 P1-06。 |
| Wave 1 | 报告按实际引擎列出了 9 条真引擎、6 条未替换的 I04–I08 及 66 条 Mock，明确记录 I12 的 Dummy 断言失败和 J2 实时跳过。19 PASS 是当时版本证据。金样与六份 dry WAV 比对覆盖主要契约，但合成的 32 小节 fixture 没有同工程 Ardour 性能对照，也未独立测量约 30 MB SF2 首次加载到首音；V4 §10 性能/频谱门槛部分未验。`music_engine/docs/WAVE1_ACCEPTANCE_REPORT.md:15–43,45–73`，`music_engine/scripts/measure.py:25–50`，`docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md:295–299`。 |
| Wave 2 | 当前源码计数为 47 个 `#[test]`，与报告数量相符，历史 47 PASS 沿用原报告。两作品/四音源脚本确实复读 14 个 WAV、检查独立统计、比较同区间 CLI/JSONL 字节和 SMF 字节。字节一致不检验 SMF 重放声部。两件作品的 `VmHWM` 来自同一长驻进程的累计峰值，不能当作各自独立峰值或 CLI 峰值。第二阶段失败有定向测试，目录同步部分为向恢复函数传入失败结果，未在真实 syscall/进程中覆盖所有提交相位。Wave 2 报告明示仅静态 TTL/06 金样和无人工盲听，V4 §8.2、§9.2 的运行时 descriptor、单 FX 旧/新声学比较和盲听门槛尚无完成证据。`music_engine/docs/WAVE2_ACCEPTANCE_REPORT.md:19–51,64–108`，`music_engine/scripts/wave2_e2e.py:27–29,121–166`，`music_engine/src/sound/pack.rs:453–524`，`docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md:250–252,286–299`。 |
| Wave 3 | Lite **85 PASS / 1 FAIL / 2 SKIP**，退出码 1。Ardour 列为 **84 PASS / 0 FAIL / 2 SKIP / 2 EXCLUDED**，其中含 I14 四个 Lite 专项，旧 I06 和 I12 排除项包含实际恢复、校准与治理断言。旧 J2 实时另有报告实测，无法替代上述排除用例。I14 三个隔离实例证实独立工作区可同时运行并得到六个非静音文件；共享资源竞争由 Rust Pack 测试覆盖正常导入，跨引擎和失败窗口尚缺。报告中的外部路径正例和恢复门注入为补充探针，在已提交 I14 中未见对应断言或可复核的原始输出。`music_integration/docs/WAVE3_LITE_ENGINE_INTEGRATION_REPORT.md:5–35,50–58`，`music_integration/tests/i14_lite_engine_and_sound_packs.test.ts:105–220`。 |

本轮遵守仅写评审报告的约束，未运行会落盘的 Cargo 测试、Integration 全套、WAV/SMF 写盘基准、故障注入和真实 Agent/PipeWire 流程。报告中的数值与断言按源码、脚本和保留的二进制交叉核验，历史声学文件与测试日志未随验收报告保留到本轮可用位置。

## 4. 默认切流与下阶段演进

1. **先收口安全、资源和提交状态。** 修复 P0-01 至 P0-06，连同 P1-01/02 统一确认完成、确定失败与状态不确定。上线前验收只读输入、产物写入、两个引擎的状态目录、资源预算及真实故障后的恢复，再行扩大 Lite 试用面。
2. **锁定离线切流合同。** 完成 I12 的独立测点用例，跑清 Lite Dummy、Ardour Dummy、Ardour Live 和 Mock；对原有 I06/I12 排除项拆分后补齐。关闭或签署 MIDI sample 时序、运行时 FX 真值/声学门槛与 SMF 路由的偏差。每条 lane 记录真实二进制哈希、完整测试计数与逐条排除理由。
3. **先切新建离线工程。** 将明确的 engine kind 与能力发现贯通 Agent → MCP → Engine。实际 Agent 启动脚本在无 `HME_BINARY` 时仍选 Ardour，默认修改应以隔离三层 E2E 为前提，覆盖创建、Pack 应用和 revision 回放、范围替换、stem/Master 验证、重开、故障恢复及回退。保留 Ardour 作为既有 `.ardour` 工程和 JACK/PipeWire 的明确路由；现有 Lite/Ardour 之间没有可直接互开的工程格式。`music_agent_core/scripts/start_isolated_tui.ts:70–100`，`music_agent_core/scripts/start_pi_music_tui.ts:83–99`，`music_engine/src/state/mod.rs:115–125`，`music_engine/src/main.rs:8–12`。
4. **试运行过门后再改默认值。** 对新工程以可反转配置逐步扩大，记录恢复、进程异常、内存峰值与真实音频产出。确认新版 project、Pack 数据和回退路由可持续使用后，推进 Wave 4 的实时输出与扩展音源；持续保持 Agent Core 通过 MCP 消费公开能力。
