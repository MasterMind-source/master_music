# 跨平台音乐工作台技术栈设计

设计提案 · 基于 MASTER_MUSIC V4.4 · 2026-12-10

配套阅读：[桌面布局与交互](DESKTOP_GUI_LAYOUT.md)

## 选型结论

首版采用 **Electron + React + TypeScript + Vite**，使用 **Electron Forge** 打包。保留 Agent Core、Integration 和 Rust Lite 引擎，新增桌面应用作为与 TUI 并列的入口。首个技术样机在三端跑通建轨、绑定乐器、写 MIDI 和导出试听。可交付的桌面首版还须支持不连接模型的手动编曲，包括多轨时间线、可保存的片段、钢琴卷帘、音频裁剪与撤销。

| 方案 | 与现有代码的衔接 | 需要承担的成本 | 结论 |
| --- | --- | --- | --- |
| Electron + React | 内置 Node 环境，可运行现有 TypeScript 服务的编译产物。三端使用同一套 Chromium 音频和绘图接口 | 安装包、常驻内存和 Chromium 更新成本；还要移植引擎与文件访问 | 首选。在三端安装样机上实测体积、启动时间和峰值内存 |
| Tauri 2 + React | 前端和 Rust 引擎都可复用。现有 Pi 与 Integration 仍需携带 JS 运行时或打包为独立程序 | 同时维护系统 WebView、JS 服务和引擎，逐架构打包外部程序 | 若 Electron 无法达到明确的体积或内存预算，用同一首示例曲重新对测 |

判断依据是本仓库已有两层 TypeScript 服务和一层独立 Rust 引擎。Electron 的进程职责见[官方进程模型](https://www.electronjs.org/docs/latest/tutorial/process-model)，Tauri 的外部程序交付机制见[官方 sidecar 文档](https://v2.tauri.app/develop/sidecar/)。

## 运行边界

~~~text
React 窗口                    对话、建轨侧栏、Canvas 时间线与钢琴卷帘、预听播放器
  ↕ preload 白名单 IPC
Electron 主进程               窗口、文件选择、授权、媒体读取、子进程生命周期
  ↕ 带 taskId / requestId 的请求与事件
Agent Core 桌面会话           编译后的 JS，复用 Pi、任务记忆、检查点和工具执行器
  ↕ stdio MCP · V2 十个工具
Integration                  编译后的 JS，负责工具分发、分析、编曲和导出
  ↕ JSONL
music-engine / music-engine.exe   工程、音轨、混音与离线渲染
~~~

- **桌面会话**。建议新增 music_desktop 目录，分 main、preload、renderer、session 四个入口。Agent 与 Integration 分别在后台进程运行；使用 Electron utility process 运行 JS，在原型中验证 MCP 专用管道与正常退出。若现有 stdio 客户端不能直接接该管道，随包携带固定的 Node 可执行文件来运行 Integration。发布包使用编译后的 JS，禁止依赖系统 npm、tsx、Bash 或将 Electron 的 process.execPath 当作 Node。Pi 隔离构建随包交付，制作安装包前核对依赖和再分发许可。
- **共享业务逻辑**。从[工作台命令](../../music_agent_core/packages/pi-core/src/workbench-commands.ts)抽出返回结构化结果的会话操作，保留 TUI 的文本呈现；GUI 订阅结果与进度。聊天、命令和鼠标操作都进入同一个[工具执行器](../../music_agent_core/packages/pi-core/src/tool-executor.ts)，共用锁、修订检查和恢复逻辑。渲染器只保存选中轨、展开状态、可调整的栏宽等视图状态。
- **桌面 IPC**。公开少量具名方法，例如 openTask、inspectTracks、setTrackMix、renderPreview、cancel、subscribe。混音请求带 taskId、trackId、expectedRevision、operationId；成功回送 revision，界面读回摘要后更新工程状态。只在松开推子或键盘调节结束时写入。修订冲突先刷新，展示当前值和用户意图；执行结果不确定时进入只读恢复，禁止自动重放写入。任务切换后丢弃旧任务的迟到事件。
- **权限**。窗口开启 sandbox、contextIsolation，关闭 nodeIntegration。preload 不暴露原始 IPC、任意路径、shell 或工具调用。主进程核对发送窗口、任务、参数和授权，用户选择的外部音频只读。模型回复按安全 Markdown 渲染。音色下载保留人工预览确认，凭据留在后台。遵循 [Electron 安全指南](https://www.electronjs.org/docs/latest/tutorial/security)。

## 音轨侧栏如何获得真实数据

| 界面操作 | 现有能力或新增实现 | 可以向用户承诺的结果 |
| --- | --- | --- |
| 打开音轨、查看绑定与混音 | music_inspect 的 summary / track_detail；锁范围从 Agent 任务记忆取得 | 仅按工程返回值显示，音色或声部未知时标为未绑定或未知 |
| 静音、独奏、增益、声像 | music_mix 的 update；走共享执行器与权限检查 | 改动保存到工程。已导出的 WAV 继续代表原修订 |
| 主混音、分轨或选区试听 | music_audition_render 的 export_wav / export_stem；桌面层新增受控媒体读取与播放器 | 实际播放 Lite 渲染产物。播放、暂停、定位只控制本地预听 |
| 波形与播放位置 | 后台按文件块提取每声道 min/max 峰值，按缩放级别缓存，Canvas 只绘可见像素 | 没有产物时显示“生成试听”。不把 MIDI 音符密度画成音频波形 |
| 对话与 TUI 命令 | 保留 /tracks、/read、/play、/export 等语义，桌面试听接到 GUI 播放器 | 高级用户可键盘完成同一操作，不需要装终端或开第二套工程 |

[Integration 工具定义](../../music_integration/packages/mcp-server/tools.ts)是上述音乐操作的依据。新增 IPC、媒体协议和进度事件属于桌面层提案。

**试听缓存**以工程引用、revision、轨道或主混音、渲染范围和格式作为键。主进程用短期媒体 ID 映射授权产物，提供支持范围读取的本地媒体协议。播放用 HTMLAudioElement，长曲流式读取；可选 Web Audio Analyser 只显示当前预听输出电平。单轨试听直接渲染分轨，不改写工程 Solo。修订变化后保留旧波形并标明版本，由用户决定何时重新渲染。切任务时停止播放、撤销媒体 ID、取消旧请求；退出时清理临时产物，保留用户主动导出的文件。

## 手动编曲的工程模型与接口

GUI 的图标、侧栏和输入框由 React/DOM 绘制。时间线、音符和峰值包络由 Canvas 2D 按可见范围绘制；各层共享工程时间到屏幕像素的转换，缩放、横滚后保持拍线对齐。DOM 提供键盘焦点、数值检查器和等价的音符表。指针移动只更新本地手势预览，松手生成一次编辑请求。模型、TUI 和 GUI 共享工程写入队列，用户直接编辑无需模型凭据。

| 需求 | V4.4 已有基础 | 首版要补的工作 |
| --- | --- | --- |
| 创建乐器轨、加载或更换乐器 | music_arrange/create_track 支持 midi 和 audio；music_sound/search、preview、bind 提供音色与预设能力 | 新增结构化建轨会话操作。绑定失败时返回已创建轨的身份，支持单独重试；未确认创建前的音色试听不改工程 |
| 改轨名、删轨、复制、调整顺序 | [Rust 工程协议](../../music_engine/src/protocol/mod.rs)有 track_rename 和 track_delete；V2 工作台编曲动作未完整覆盖轨道管理 | 为既有顶层工具增设经评审的动作，补齐跨层 schema、锁保护和读回。复制时生成新 ID，音频源可共享只读内容；轨序单独持久化 |
| 手工写 MIDI、改力度、时值和音高 | music_arrange/edit_midi、music_revise/range_replace 和 track_detail 可作为事件读写基础 | 增加稳定 noteId、片段内事件寻址与集合补丁；同音同拍的音符以 ID 区分。保留非选区事件、通道、CC 与延音状态，不用全轨覆盖模拟单音编辑 |
| 多片段 MIDI 时间线 | Lite 当前用轨级 notes/cc，并从是否有事件派生 midi_region_count；部分编曲操作只接受单个未裁剪 region | Engine 持有 clipId、trackId、起点、长度、源偏移、音符与 CC。支持空片段、移动、独立复制、分割和非破坏裁剪。渲染、MIDI 导出、工程保存都从同一模型计算 |
| 音频导入、移动与裁剪 | Lite 已有 audio_import、audio_move、audio_crop、audio_delete；现有 V2 侧栏缺少完整的 Region 编辑接口 | Integration 提供受控文件授权与 regionId 级动作。分割、复制和向外恢复裁剪需要扩展契约。共享只读源，保存样本偏移与长度；换机或源丢失时可重新定位并核验文件身份 |
| 手动撤销与重做 | 已有工程修订、检查点和恢复机制 | 会话记录操作及逆向补丁，Engine 原子提交或返回未修改。多音量化、跨轨移动等复合操作占一个历史项。普通撤销不得回滚其他来源后续的写入 |

**时间与兼容性。** MIDI 片段以工程拍位定位，音符以片段内相对拍位保存；音频源偏移使用整数采样帧。通过项目 tempo/meter map 转换拍位、小节与采样位置，变速或变拍工程禁止用常量 BPM 推算整曲。界面显示第 9–12 小节时，对应协议半开区间 [8,12)。MIDI 分割时保留跨界持续音与踏板的连续性，并以渲染和导出测试防止重音、断音和卡音。旧工程首次打开只读投影轨级事件；首次保存新格式时保留可恢复的旧版本。对仅支持单 region 的旧编曲动作，检测多片段工程并返回具体限制，完成适配前不静默展平。

**提交与并发。** 新编辑请求携带 projectRef、expectedRevision、operationId、目标 ID 与补丁。宿主检查写锁、区域锁和能力后提交；服务回传实际修订和变更对象，失败时丢弃手势预览。重试使用原操作 ID 去重。创建与绑定若跨多个已有调用，必须区分未创建、已建未绑定和已绑定。删除含片段轨、量化多音、恢复检查点均展示范围。工程与用户预听分别记录 revision；音符拖动时的音高提示若未提供经验证的本地低延迟音源，则只更新网格，在释放后按需渲染选区。

**旧工具兼容。** 保持 V2 十个顶层工具；新增动作须同时更新 Integration schema、Agent 工具定义、能力发现和契约测试。现有调用继续可用。客户端按当前引擎声明的能力启用命令，旧引擎无法持久化片段时提供查看或升级提示。片段身份、撤销与变更历史不可只保存在窗口缓存中。

### 音色比较、循环试听与多音编辑

- **音色比较。** 会话提供统一示范乐句，固定速度、音符、力度与预听增益。当前 music_sound/preview 已能隔离试听单个预设，面向 GUI 的服务仍需验证两个候选实际使用同一乐句。若现有预览不能指定乐句，在隔离预览工程中绑定候选、写入固定 MIDI 并渲染。用单调递增的请求序号丢弃较早完成的预览，退出时停止播放。预听素材缓存键包含预设、音色资源版本和乐句版本。
- **视口、时间选区、循环边界与对象选择分别存储。** 视口使用拍位范围，循环边界使用项目 tempo map 换算到输出采样帧。渲染时区分有效循环内容和释放尾音，循环终点不包含尾音或下一段的首帧。播放同一产物无需重新调用引擎；重新渲染失败继续保留旧产物并显示其来源。首版不承诺采样级无缝切换两个修订。
- **音符批量修改。** 请求携带 noteId 集合及 delta 或 absolute 模式。以同一快照算出逐音结果并校验范围，作为一个编辑事务提交。撤销保存每个音符的旧值，避免截断到边界后通过反向增减算错。界面显示同一快照的预览；若工程已更新，刷新并重新计算差异。

## 三端移植清单

桌面框架解决窗口分发，底层兼容性需要单独实施。目前[引擎状态层](../../music_engine/src/state/mod.rs)使用 flock、openat 和 /proc/self/fd；[音频读入](../../music_integration/packages/core/audio-ingest.ts)、[子进程组](../../music_integration/packages/core/subprocess-groups.ts)、[任务锁](../../music_agent_core/packages/runtime-core/src/event-log.ts)和[启动入口](../../music_agent_core/scripts/tui-workbench.ts)也含平台假设。

| 领域 | Linux | macOS | Windows |
| --- | --- | --- | --- |
| 工程锁与安全 IO | 保留现有已打开句柄校验、锁和原子提交 | 用本机文件描述符核对文件身份，替换 /proc 路径解析 | 用句柄核对身份，处理 reparse point、卷、占用文件与原子替换。验证独占锁在崩溃后释放 |
| 子进程回收 | 进程组停止，超时强制退出 | 原生进程组，移除对 Linux /proc 的退出判断 | 用 Job Object 管理整棵引擎、解码器和可选 AMT 进程树 |
| 安装与资源 | 首轮 Ubuntu LTS x64，提供 deb；覆盖 Wayland 与 X11 | 首轮 Apple Silicon，发布签名、公证后的 DMG；Intel 需单独构建并验收 | 首轮 Windows 11 x64，签名安装包，测试标准用户、空格路径和中文用户名 |
| 音频与运行目录 | GUI 不要求 pw-play；用户数据走 XDG | 通过系统输出播放；工程状态放用户 Application Support | 通过系统输出播放；数据放用户应用数据目录，不写 Program Files |

统一通过资源清单定位架构匹配的 Lite、ffmpeg/ffprobe、可再分发的 GM 音色及其许可证。原生程序和只读音色放真实文件系统，安装目录保持只读；缓存、偏好和工程分开存。GM 音色未获分发许可时，提供显式导入与可验证的缺失提示。可选外部 AMT 权重独立挂载，未挂载仍可用确定性草稿。对旧 TUI 任务提供“从本机工作台导入”，先读归属与锁，拷贝后核对摘要和修订，保留原目录；不要让新窗口与 TUI 同时持有同一工程写锁。

## 实施与验收

1. **先打通三端最短路径。** 用 [Electron Forge](https://www.electronforge.io/core-concepts/why-electron-forge) 在三套原生 runner 构建安装包。在无 Node、Rust、系统音色的干净用户环境启动，验证打开示例、查询一条音轨、改增益、渲染 4 小节、播放、退出后无子进程。此步未通过的平台只标实验支持。
2. **接入手动编辑器。** 跑通空工程新建轨道、选择乐器、绘制片段、编辑音符、导入与裁剪音频、撤销重做、保存重开；加入时间签名变化、跨切点长音、锁冲突和旧工程迁移测试。 复用会话与十工具契约，完成任务续开、对话、侧栏、保存和导出。在同一工程对比 TUI/GUI 的音轨 ID、M/S、增益、修订和导出时长。验证写冲突、取消、断线恢复、旧试听提示和锁定区域保护。
3. **验证可发布性。** 三端安装包分别做升级与卸载测试，保留用户工程。以 32 轨、10 分钟曲目测波形峰值缓存、反复切轨和高 DPI 键盘操作。设计目标为已缓存选轨反馈 100 ms 内；冷渲染单独计时，不伪装成缓存命中。记录设备、安装包大小、空闲内存和渲染峰值后确定最终预算。

首版包含手动多轨编曲与离线渲染试听。录音输入监听、实时插件宿主和低延迟多轨播放需单独验证音频后端；本版离线选区预听与这些能力分别验收。现有 Linux 回归只证明当前基线，三端支持以各自安装包的实测记录为准。
