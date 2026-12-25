# Master Music v0.3.0 系统架构

桌面端的手动编辑与模型写入共用本地工程。宿主核对权限、锁和修订，引擎负责持久化并按指定修订渲染试听。操作步骤见[用户手册](USER_MANUAL.md)，模块间接口见[契约索引](../contracts/interface-index.md)。

## 五层架构

```mermaid
flowchart TD
    UI["1 · React 工作区 / 终端工作台"]
    Session["2 · 会话与授权 · Electron Main / Agent Core"]
    Plan["3 · 创作决策 · Pi worker / 技能 / PTC"]
    Port["4 · Integration · MCP 工具与引擎适配"]
    Engine["5 · Rust Lite · 工程、合成、DSP、持久化"]
    UI -->|编辑或对话意图| Session
    Session -->|模型任务| Plan
    Plan -->|工具请求| Session
    Session -->|经校验的手动与模型操作| Port
    Port -->|JSONL| Engine
    Engine -->|修订与产物| Port
    Port -->|结构化回执| Session
    Session -->|状态与试听| UI
```

桌面与终端分别启动，共用工程能力和创作技能。桌面使用 React、TypeScript 和 Vite，由 Electron Forge 生成平台应用。随包资源包含会话服务、MCP 服务、引擎和技能。运行与打包见[桌面开发](../music_desktop/README.md)、[终端工作台](../music_agent_core/README.md)和[安装包来源](PACKAGE_SOURCES.md)。

1. **视图**　可折叠的项目侧栏集中提供工程和对话入口。聊天与编曲台按可用宽度并排，窄窗口显示一个面板。时间线、全曲概览与钢琴卷帘把工程时间映射到可见网格。滚动、缩放、选择对象与试听区间互相区分。拖动过程先显示预览，提交后用回读结果刷新。音符列表提供精确编辑入口，输入框保留文本编辑焦点。
2. **宿主**　[窗口](../music_desktop/src/main.ts)启用沙箱和上下文隔离，关闭 Node 集成。preload 只提供具名 IPC。主进程管理文件授权、媒体、任务代际和子进程。[会话后端](../music_desktop/src/backend-entry.ts)将手势和模型工具请求绑定到实际工程。切换任务后按任务身份分离事件。手工编辑不依赖模型。
3. **决策**　Agent Core 保存角色、段落、反馈、锁与校准。桌面 [Pi worker](../music_desktop/src/pi-worker.mjs)根据意图、模型、权限组装请求。模型可以提出修改，宿主决定是否派发。候选工程有隔离的上下文，不能用候选内的版本替代主工程版本。
4. **能力适配**　桌面通过 stdio MCP 连接 [Integration](../music_integration/packages/mcp-server/tools.ts)。它把复合动作拆成引擎请求，完成音色能力查询、MIDI 变换、参考分析与受控产物导出。跨层只传约定的身份和数据。
5. **执行**　[Rust 引擎](../music_engine/src/protocol/mod.rs)持有实际工程、音源绑定、撤销历史和渲染状态。模型输出具有随机性。固定工程、资源、算法和参数后，渲染按稳定的图顺序执行。

## 工程与版本

| 标识 | 含义与校验 |
| --- | --- |
| `schema_version` | 新工程默认使用 [Schema 2.0](../contracts/engine-integration/PROJECT_2.md)。Schema 1.0 可读取、保存和渲染，沿用原有混音与尾音语义。显式升级须核对绑定。未知版本会被拒绝，合并保留目标版本。 |
| `desktop_edit.version = 1` | [桌面编辑协议](../contracts/integration-agent/DESKTOP_EDITS.md)以能力位协商可用动作。产品版本、能力版本和工程最低应用版本各自判断。 |
| `track_id`、`clip_id`、`note_id` | 稳定身份用于选择与补丁。统计 MIDI 时同时查轨级事件和片段内事件，保留通道、控制器和未选事件。音频片段另有素材引用与偏移。 |
| `sound_binding` | [绑定快照](../contracts/engine-integration/SOUND_V2.md)带资源摘要、目录修订、显示名、预设与通道。缺失状态在运行时核验，保存仍保留原身份。 |
| `project_revision`、`engine_revision` | 工程与引擎分别推进。宿主用任务、会话代际、双修订与逻辑调用生成稳定 `operation_id`，在换代或发生冲突后重新读回。 |

工程副本、检查点和桌面分支保留源版本。版本时间轴分页读取完整的已保存版本。历史试听使用独立的临时工程，回滚前保存当前工程为保护版本。工程文件保留重开所需信息，库的本机位置、聊天历史与内存撤销栈分别管理。跨机器交付时使用作品资料包及音源依赖清单。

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
3. AI 修音在隔离候选中生成可 A/B 试听的结果，通过验峰后由用户手动采纳。AI 人声与伴奏混音通过 `mixOnly` 调整电平、效果和侧链。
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
| `music_analyze` | 音频、谱面、曲式及分轨审计 |
| `music_batch` | 按顺序执行多步操作并逐项报告结果 |

**技能。** Pi 关闭通用技能自动发现（`noSkills: true`）。[发布清单](../music_desktop/scripts/skill-resources.mjs)固定 20 份官方技能，其中 10 份参与隐式发现，10 份参考曲风显式选择。隐式目录为 **2055 B**，仅列索引。宿主本地 `music_skill` 按需加载正文，先校验摘要和字节预算，压缩后再校验。预算不够时拒绝加载，避免截断正文导致约束丢失。

**程序化工具调用（PTC）。** 本地 `music_program` 在独立 Worker 的 [QuickJS WASM 沙箱](../music_desktop/src/ptc-worker.mjs)中执行同步 JavaScript。只经 JSON 桥 `call(name, args)` 调单项工具，不能嵌套批次、访问文件、网络或 Node 全局。两个本地入口都不增加 MCP 工具数。沙箱堆 16 MiB、栈 256 KiB，纯计算约 1 秒，宿主回调等待另计。[程序宿主](../music_desktop/src/ptc.ts)限制源码 32 KiB、每程序 64 次调用、总时长 120 秒。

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

一次用户发送是一轮，轮内可有多次模型请求。**Prompt Cache 冻结的是可写创作轮首次构造的工程消息**。工具声明、已整理历史、工程消息排在本轮消息前。写后修订和定位锚点随工具结果追加，只有主进程接受下一次写入的修订。发生真正的历史压缩时会重建快照，下一轮重新读取手改、锁和工程状态。

[上下文管理](../music_desktop/src/context-manager.ts)区分整轮历史和当前调用链。估算占用达到 72% 先折叠旧轮结果，仍达 82% 且有可压缩历史时，按完整轮次摘要，保留偏好、已确认决定和待办。切模型时清理不兼容推理，保留有效签名与调用配对。Flash 发送前另检查输出余量，必要时[紧急折叠](../music_desktop/src/context-optimizer.ts)本轮较早的成功结果。压缩只改变请求副本。

## 预算、写入结算与恢复

- **执行边界**　普通桌面可写聊天默认累计输入 `unlimited`，仍记录输入、缓存和推理用量。每轮墙钟 600 秒、256 次工具调用、最多 24 个 PTC 程序。批次外壳和子步骤预扣，PTC 外壳及动态回调分别计数。显式有限额度、只读与独立候选流程按各自配置执行。[执行器](../music_agent_core/packages/pi-core/src/tool-executor.ts)对相同参数和错误连续两次失败给出改策提示，再次原样调用会拦截。请求超时、手停、截断参数拒绝和恢复锁仍有效。
- **回执结算**　[聊天服务](../music_desktop/src/chat-service.ts)区分成功、失败、跳过与未知。`no_op_reason`、力度修改零音符等不会冒充实际写入。按已确认回执推进版本，保存另核对对应修订。批次或 PTC 中途失败，前面成功的步骤可能已生效。先核对父回执中的 `steps`，仅补未完成部分。未知写入先恢复，禁止盲重放。
- **原子范围**　`mix_composite` 在副本校验后整体应用。[独立混音候选](../contracts/engine-integration/CANDIDATE_MIX.md)有自己的 `txn_id` 与修订。宿主先预审计，提交前复核锁、音源身份、完整自然尾音和全曲真峰。无法计量或真峰达到 −0.3 dBTP 即拒交。音频听审另按端点、范围、格式、字节与次数授权。
- **提交与撤销**　活动候选可取消，进入 `COMMITTING` 后断连须核对持久提交身份，确认 `COMMITTED`、`ABORTED` 或进入 `UNCERTAIN`。同一提交可取回原回执。工程和任务记忆按 `group_id` 协调，保存异常先冻结写入并对账。整组撤销或重做重验锁、修订和栈顶身份。重开可能失去内存历史。
- **可观测性**　[Run Ledger](../music_desktop/src/desktop-ledger.ts)由 Electron Main 单写，按任务、运行、轮、步骤与调用关联，分段追加 NDJSON。队列有界，磁盘满会报告缺口。仅修复末段残缺末行，中段损坏隔离。全局限 128 MiB、保留 30 天。续作依据是保存回执与核盘结果，日志仅供定位。

[文档首页](README.md) · [共享契约目录](../contracts/README.md) · [引擎协议](../music_engine/docs/WAVE2_PROTOCOL.md) · [设计哲学](DESIGN_PHILOSOPHY.md)
