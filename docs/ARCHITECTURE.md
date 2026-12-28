# Master Music v0.4.0 系统架构

桌面端的手动编辑与模型写入共用本地工程。Desktop 负责文件授权、会话与写入结算，Agent Core 构造创作请求，Integration 将能力调用适配到 Rust 引擎。引擎持久化工程并按指定修订渲染。[图文手册](USER_MANUAL.md) · [契约索引](../contracts/interface-index.md)

## 五层架构

```mermaid
flowchart TD
    UI["桌面工作区 / 终端工作台"]
    Host["Desktop · 会话、媒体与文件授权"]
    Core["Agent Core · 创作决策与 V2 请求构造"]
    Port["Integration · MCP Schema 与能力实现"]
    Engine["Rust Lite · 工程、合成、DSP 与持久化"]
    UI -->|手动编辑或对话| Host
    UI -->|终端对话| Core
    Host -->|工程快照与本轮权限| Core
    Core -->|桌面工具提议| Host
    Host -->|已授权的操作| Port
    Core -->|终端 V2 调用| Port
    Port -->|JSONL| Engine
```

桌面使用 React、TypeScript 和 Vite，由 Electron Forge 生成平台应用。Electron 窗口启用沙箱和上下文隔离，preload 通过具名 IPC 连接主进程。终端与桌面共享能力协议和创作技能，各自管理交互入口。[桌面开发](../music_desktop/README.md) · [终端工作台](../music_agent_core/README.md) · [安装包来源](PACKAGE_SOURCES.md)

| 边界 | 职责 |
| --- | --- |
| 视图 | 作品和对话导航、时间线、钢琴卷帘、人声编辑、调音台、确认与候选试听。手动拖动先显示预览，提交后用回读状态刷新。 |
| Desktop | 维护作品会话、项目锁、修订与输出目录授权。参考工作流负责选档、校准、预览与保存，媒体交付服务负责渲染请求、验峰、清单与成套发布。[参考工作流](../music_desktop/src/reference-workflow.ts) · [人声交付服务](../music_desktop/src/vocal-delivery-service.ts) |
| Agent Core | 管理意图、段落、反馈、锁与校准。纯 V2 请求构造器以操作、调用 ID 和结构化参数构造请求，包括预期修订与多步操作归一化。调用路由负责实际派发。[V2 请求构造](../music_agent_core/packages/pi-core/src/v2-request.ts) |
| Integration | MCP 入口集中分发，经协议 Schema 校验参数后调用风格编排或音频交付模块。处理器依赖 Schema 和下层领域能力，入口负责组装，Schema 独立于处理器。风格编排处理参考资产、曲式与配方，音频交付处理分析、试听计量与受控导出。[协议 Schema](../music_integration/packages/mcp-server/tool-schemas.ts) · [风格编排](../music_integration/packages/mcp-server/style-arrange-handlers.ts) · [音频交付](../music_integration/packages/mcp-server/audio-delivery-handlers.ts) |
| 引擎 | 执行时间线编辑、音源绑定、修订与撤销，按固定图顺序进行音频合成、DSP 与渲染。[Rust 引擎协议](../music_engine/src/protocol/mod.rs) |

## 工程与版本

| 标识 | 含义与校验 |
| --- | --- |
| `schema_version` | 新工程默认使用 [Schema 2.0](../contracts/engine-integration/PROJECT_2.md)。Schema 1.0 可读取、保存和渲染，沿用原有混音与尾音语义。显式升级须核对绑定。未知版本会被拒绝，合并保留目标版本。 |
| `desktop_edit.version = 1` | [桌面编辑协议](../contracts/integration-agent/DESKTOP_EDITS.md)以能力位协商可用动作。产品版本、能力版本和工程最低应用版本各自判断。 |
| `track_id`、`clip_id`、`note_id` | 稳定身份用于选择与补丁。统计 MIDI 时同时查轨级事件和片段内事件，保留通道、控制器和未选事件。音频片段另有素材引用与偏移。 |
| `sound_binding` | [绑定快照](../contracts/engine-integration/SOUND_V2.md)带资源摘要、目录修订、显示名、预设与通道。缺失状态在运行时核验，保存仍保留原身份。 |
| `project_revision`、`engine_revision` | 工程与引擎分别推进。宿主用任务、会话代际、双修订与逻辑调用生成稳定 `operation_id`，在换代或发生冲突后重新读回。 |

## 作品、对话与磁盘清单

- **数据所有权**　分组组织作品，作品拥有工程、媒体和修订。磁盘上的作品与线程清单决定当前对话和成员关系。每条线程独立保存历史、草稿和队列。切换线程时重新读取工程头部修订，版本时间轴和回滚属于整个作品。
- **删除和派生**　删除分组将作品移回默认分组。删除线程先更新清单再清理其记录，保留共享工程。永久删除作品须核对作品身份并结算写入，再删除工程与全部对话。派生先保存源工程并校验已结算状态，在独立目录复制工程和相关媒体，一次发布新作品。
- **并发与重启**　宿主在写入租约下串行处理共享工程写入。进程崩溃后，系统释放原持有的租约，重启按磁盘清单与持久回执恢复。离线外置盘上的作品标为暂不可用，发现其余作品时保持独立。重新连接后显式重试，重新核对可用目录。
- **历史版本**　历史试听使用独立工程，回滚前将当前工程保存为保护版本。跨机器交付时使用作品资料包和音源依赖清单。[磁盘线程存储](../music_desktop/src/thread-store.ts) · [作品目录发现](../music_desktop/src/project-folders.ts)

## 音频信号流

```mermaid
flowchart LR
    Midi[MIDI 音符与控制器] --> SF2[SF2 · OxiSynth]
    Midi --> SFZ[SFZ / WavKit 采样器]
    SF2 --> Input[轨道输入与延迟补偿]
    SFZ --> Input
    Audio[音频片段] --> Input
    Input --> Trim[Input Trim] --> FX[顺序插入 FX]
    FX --> Fader[增益与声像自动化] --> Lim[可选限幅器]
    Lim -->|直达| Sum[主输入求和]
    Lim -->|编组| Group[单层 Group 效果与推子及可选限幅] --> Sum
    Lim --> Send[推子后发送与发送增益自动化] --> ReturnFX[Return 效果与推子及可选限幅]
    ReturnFX --> Sum
    Detector[侧链源] -.检测信号.-> FX
    Sum --> Bus[Master 插入与增益自动化及可选限幅]
    Bus --> Meter[响度 真峰 尾音计量]
    Bus --> PCM[离线 PCM] --> Output[试听与导出]
```

- [SF2](../music_engine/src/sound/sf2.rs)按音库及预设合成，关闭合成器内置混响和合唱。[SFZ](../music_engine/docs/SFZ.md)支持键域、力度层、轮替、触发与循环等子集，依赖采样需保持相对引用。遇到未支持的指令以导入报告为准。[WavKit](../music_engine/docs/WAVKIT.md)承载本地采样映射。
- Schema 2.0 的 `mix_buses` 以轨道和总线 ID 连边。[路由](../music_engine/src/dsp/routing.rs)要求无环，固定求和次序并补偿路径延迟。每轨主输出直达 Master 或经单层 Group 汇入 Master。成员的推子后发送独立于组推子。默认混响和延迟返回全湿，没有发送就没有返回声。每条发送的线性倍率为 `10^(dB/20)`。
- [混音扩展](../contracts/engine-integration/MIX_V025.md)按节点和槽位区分同链多个 EQ。侧链只进入检测器，可用 `target_slot` 指定压缩器。混响的 `spatial_mode` 支持 `room`、`plate`、`hall`。发送自动化按来源与返回总线配对，Master 增益自动化在最终限幅前作用于含湿声的总和。
- [渲染图](../music_engine/src/dsp/renderer/graph.rs)依次计算输入、普通轨 Trim、插入、推子和可选的链尾限幅。增益与声像自动化在相应时间覆盖静态值。Return、Master 也有各自的处理链。默认空效果链不会自动压缩或归一化。分轨和返回之和未经过同一非线性母带链，可能与主混音不同。
- [离线计量](../music_engine/src/dsp/meter.rs)随渲染记录综合响度、LRA、真峰与处理器增益衰减。比较时对齐范围、尾音和算法。桌面按修订、范围与目标复用试听，旧产物仍代表旧版本。播放器的定位、循环、等响和 Mono 检查不修改谱面。桌面采用离线预渲染，无法提供实时输入监听。

## 人声制作链路

1. 跟随伴奏录音并选取一遍入轨，或导入 WAV、FLAC。原始媒体保留在本机且不可变。裁剪、滑移、片段增益、交叉淡化与音高编辑保存为工程参数，以原始采样率的采样帧定位，支持撤销。
2. 引擎以本地经典 DSP 处理人声。降噪使用 STFT 与 Ephraim–Malah 增益估计，去齿音处理 5–9 kHz。修音用 pYIN 跟踪基频，使用 TD-PSOLA 或 WORLD 进行合成。WORLD 重合成有基频的片段，清辅音等无基频片段以原声旁路。
3. 纯修音咨询以只读方式运行。直接修音可生成隔离候选，明确要求先确认时，宿主先核对音轨与片段，再开启隔离修音。用户试听 A/B 并请求采纳后，宿主验峰并写入。AI 混音通过 `mixOnly` 调整电平、效果和侧链，为混音提供独立的隔离候选。
4. 交付可选完整母带、纯伴奏、插入前干声人声分轨、含混音效果的湿声人声分轨。所有选定音频渲染完整自然尾音，真峰均低于 −0.3 dBTP 后，与交付清单一并发布。

## 工具与沙箱

MCP v2 提供 **10 个顶层工具**，兼容模式提供 27 个工具。宿主按任务筛选可见动作，并在执行时核对授权、锁与修订。见 [Agent Core 端口契约](../contracts/integration-agent/AIP-001_agent_core_capability_needs.md)与 [v2 工具声明](../music_agent_core/packages/pi-core/src/v2-tool-schemas.ts)。

| 工具 | 职责 |
| --- | --- |
| `music_project` | 工程生命周期、速度拍号、检查点与保存 |
| `music_inspect` | 摘要、轨道细节、谱面和事件分页 |
| `music_sound` | 音色搜索、试听、能力、绑定与校准 |
| `music_style` | 风格、参考素材、蓝图和编曲器 |
| `music_arrange` | 建轨、片段、MIDI、导入及桌面编辑 |
| `music_revise` | 范围替换、力度、微时序和控制器变换 |
| `music_mix` | 通道、效果、自动化及复合路由 |
| `music_audition_render` | 试听、主混音、分轨及导出 |
| `music_analyze` | 音频、谱面、曲式及分轨分析 |
| `music_batch` | 按顺序执行多步操作并逐项报告结果 |

**技能。** 发布清单固定 20 份官方技能。通用创作技能参与隐式发现，参考曲风由用户显式选择。宿主通过本地 `music_skill` 按需加载正文，加载时校验摘要与字节预算。[技能清单](../music_desktop/scripts/skill-resources.mjs)

**程序化工具调用（PTC）。** 本地 `music_program` 在独立 Worker 的 QuickJS WASM 沙箱内运行，通过 JSON 桥调用已授权工具。沙箱限制运行时长、内存和回调次数，隔离文件、网络和宿主全局对象。[程序调用宿主](../music_desktop/src/ptc.ts)

## 一轮对话怎样推进

```mermaid
sequenceDiagram
    participant U as 创作者
    participant H as 桌面宿主
    participant W as Pi worker
    participant M as 模型
    participant E as Integration 与引擎
    U->>H: 发送意图和选区
    H->>E: 读取当前工程和双修订
    E-->>H: 快照、锁、绑定
    H->>W: 历史、快照、锚点与本轮授权
    W->>W: 可写创作轮冻结工程前缀
    loop 当前轮按需调用
        W->>M: 稳定前缀 + 本轮追加消息
        M-->>W: 工具请求
        W->>H: 提交完整参数
        H->>H: 预扣调用并检查授权、锁、修订
        H->>E: 派发允许的操作
        E-->>H: 实际结果与新修订
        H-->>W: 回执、状态增量或恢复提示
        W->>W: 追加回执并检查剩余窗口
    end
    H-->>U: 展示写入与保存状态
    U->>H: 手改或下一轮
    H->>E: 重新读取现场
```

可写创作轮首次构造工程消息时冻结请求前缀。后续工具结果在当前轮追加，宿主继续核对实时授权和双修订。历史压缩后重建快照，下一轮重新读入工程状态。紧急折叠只缩短请求副本中允许折叠的旧结果，完整保留工具声明、保护中的调用组和落盘记录。[上下文折叠](../music_desktop/src/context-optimizer.ts)

## 确认、候选与交付

1. **意图与授权。** 自由创作、引导追问与仅建议共享同一对话入口，宿主按模式和任务分配能力。可折叠能力目录填写示例，输入区资产提示回读参考、曲风、录音、音源和在途候选。
2. **一次性确认。** 模型提出结构化操作，宿主签发绑定作品、线程、轮次、会话代次、工程修订及参数摘要的一次性令牌。确认时先消耗令牌，再复核绑定和范围。状态变化或过期时，需要重新发起。[确认桥](../music_desktop/src/host-action-bridge.ts)
3. **制作服务。** 参考读取由宿主完成文件选择与授权，保存绑定当前预览。可确认融合两种已学曲风，再使用曲式、和声、编配、音色、混音五层配方。锁旋律换风格核对全曲骨架，保存保护版本后重编伴奏。[曲风配方 Schema](../music_integration/packages/core/style-recipe.ts)
4. **候选事务。** `mixOnly` 候选在独立修订中渲染，可等响对比原版和候选。修音候选按选定人声片段处理。采纳时复核锁、修订、音源身份和全曲含尾音的真峰值。独立候选的真峰须严格低于 −0.3 dBTP。[混音候选契约](../contracts/engine-integration/CANDIDATE_MIX.md)
5. **成套交付。** Desktop 经原生目录选择取得目标授权，按明确指定的人声轨渲染完整母带、纯伴奏、插入前干声和含混音效果的湿声。所选文件全部通过真峰校验后，音频与清单从暂存区一次发布。[多形态成品交付](USER_MANUAL.md#多形态成品交付)

## 保护边界与核盘续作

工具执行、工程修订推进和保存各有回执。多步操作中断时，已确认的步骤可能已经生效，结果不明的写入或未确认导出需要先结算。桌面保护过期修订、锁范围与输入截断等边界。

核盘把**工程引用、原生会话、引擎修订、盘面摘要和会话代次**绑定为五元组，同时关联源线程、轮次、原请求、选区和历史。用户点「在新对话继续」时，宿主持有作品租约并再次核对磁盘。续作在磁盘上分阶段暂存，以原线程续作权封存为提交点，完成后原子发布新线程的清单。若中途崩溃，恢复时按封存状态完成发布或清理暂存。新线程只接收核对过的工程快照与剩余意图。[核盘与续作结算](../music_desktop/src/chat-settlement.ts)

[文档首页](README.md) · [共享契约目录](../contracts/README.md) · [引擎协议](../music_engine/docs/WAVE2_PROTOCOL.md) · [设计哲学](DESIGN_PHILOSOPHY.md)
