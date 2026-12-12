# 桌面 GUI 开发执行步骤

**下次从执行记录末行继续。** 本文件用于逐步修改代码、验证和续接工作。根据 V4.4（编写时 HEAD 为 `21daf97`）与[第三版布局](architecture/DESKTOP_GUI_LAYOUT.md)、[技术栈设计](architecture/DESKTOP_GUI_TECH_STACK.md)制定。已通过验证的步骤以下方勾选状态为准。

## 如何接着做

1. 收到“按步骤开发”后，先看 `git status --short --branch`、本页末尾的执行记录和相关目录的开发约定。保留已有改动。找到第一个未勾选且前置已满足的步骤；已有部分实现时先运行对应测试，从缺口接着做。
2. 在同一步内先写最小验收用例，再实现并运行。命令均从仓库根目录执行，括号内注明切换目录的除外。下文标为“新增”的文件、npm 脚本和测试是该步要交付的产物，不能假设起点就有。
3. 只有实际达到“验收”的步骤才改为 `[x]`。把测试命令、结果和下一步写到末尾，再继续下一个可执行步骤。若仅缺另一台系统或签名凭据，记录已验证平台和未验项，继续不依赖它的工作。不要用 mock、编译通过或设计截图代替真实引擎和安装包验收。
4. 本文不要求每步提交、推送或发布。实际文件名因实现调整时，同步更新本页入口和验证命令，使下次仍可照做。

## 一、先让桌面窗口调用真实引擎

### [x] S01 固定可重复的四小节工程

**前置：** 无。**入口：** [Integration 真实 MCP 测试](../music_integration/tests/real_engine_mcp.test.ts)、[引擎适配器](../music_integration/packages/core/engine-adapter.ts)。

- 新增 `music_integration/tests/desktop_baseline.test.ts`。在临时目录通过 V2 工具创建 4/4、120 BPM 工程，建一条 MIDI 轨、绑定钢琴，在第 1、4 小节各写一个音。保存、关闭、重开，再导出四小节 WAV 和 MIDI。固定输入乐句和预期事件，避免将庞大的二进制音色提交进仓库。
- **验收：** 先运行 `make doctor`、`make build`，再运行 `(cd music_integration && node --import tsx --test tests/desktop_baseline.test.ts)`。断言重开后轨道身份、音色、音符起点和力度保持一致；MIDI 可解析，WAV 有非零采样，音乐区间为 8 秒，尾音按导出配置单独核对。记录宿主与使用的音色。此步不创建 GUI。

### [x] S02 建立可运行的桌面壳

**前置：** S01。**新增：** `music_desktop/` 独立 npm 项目，含 Electron Forge、Vite、React、TypeScript、锁文件和 main/preload/renderer 入口。

- 分别提供 `start`、`build`、`typecheck`、`test`、`make` 脚本，最后一个生成本平台安装包。渲染器只加载本地资源，开启沙箱与上下文隔离。先用静态数据还原[默认聊天窗口](architecture/assets/desktop-workbench.svg)，任务树、黑色气泡、底部输入框和侧栏开关可操作。
- **验收：** `npm --prefix music_desktop ci` 后运行该包的 typecheck、test、build 和 start。窗口可打开、缩放、关闭，默认不出现编曲面板；渲染器不能调用 Node 文件系统。记录启动截图。后文“桌面测试”统一指 `npm --prefix music_desktop test`，每步的新用例必须进入此命令。

### [x] S03 拆出 TUI 与 GUI 共用的工程会话

**前置：** S01。**入口：** [工作台启动](../music_agent_core/scripts/tui-workbench.ts)、[工作台命令](../music_agent_core/packages/pi-core/src/workbench-commands.ts)、[工具执行器](../music_agent_core/packages/pi-core/src/tool-executor.ts)。

- 抽出不依赖终端输入、通知文本和播放器的会话接口，先实现打开任务、创建工程、查询音轨、修改增益和关闭。TUI 继续使用该接口，保留旧命令行为；GUI 与聊天共用同一个执行器、写队列和锁。测试两个会话切换时旧请求迟到的情况。
- **验收：** `npm --prefix music_agent_core run typecheck`，运行新增会话测试及既有 `v34_tui_workbench.test.ts`。同一工程两个来源同时修改时，过期修订被拒绝，未写入第二次；切换任务后旧结果不污染新任务。

### [ ] S04 在 Linux 安装包里完成第一次真实试听

**前置：** S02、S03。**入口：** 桌面 main/preload、新增 session 入口、Integration 的编译产物。
- 接通窗口 → 受限 IPC → 会话 → stdio MCP → Lite。先暴露 S01 所需的具名操作。将 Lite、JS 运行时、隔离 Pi、授权音色及需要的解码器编入资源清单。给渲染器一个短期媒体 ID，播放已授权产物。开发与打包路径分开解析。
- **验收：** 新增 `npm --prefix music_desktop run smoke:installed`，允许指定实际安装目录。用 `npm --prefix music_desktop run make` 产出的包在无开发工具的 Linux 用户环境复现 S01，真实听到声音并检查退出后无子进程。启动不得依赖源码、全局 Node、tsx 或用户 shell 配置。保留 smoke 日志与人工试听结果。

### [ ] S05 移植 macOS 和 Windows，逐端跑同一条 smoke

**前置：** S04。**入口：** [Rust 状态与文件操作](../music_engine/src/state/mod.rs)、[音色授权](../music_engine/src/sound/auth.rs)、[进程回收](../music_integration/packages/core/subprocess-groups.ts)、[任务锁](../music_agent_core/packages/runtime-core/src/event-log.ts)、[CI](../.github/workflows/ci.yml)。

- 把文件身份校验、锁、原子替换、资源定位和进程树清理放到平台适配层；保持 Linux 旧行为。macOS 去除对 /proc 的依赖；Windows 处理句柄、文件占用、重解析点及子进程树。CI 增加原生构建、安装包 smoke 和日志归档，保留原 Ubuntu 回归。
- **验收：** 分别记录 Ubuntu LTS x64、macOS Apple Silicon、Windows 11 x64 的包名和结果。标准用户在含空格和中文的路径完成建轨、渲染、保存重开；强制退出后锁可回收。缺哪端就保留未勾选，S06 可以先执行。

## 二、让手动修改真正写入工程

### [x] S06 为 MIDI 片段和音符建立稳定身份

**前置：** S01。**入口：** [Engine 模型](../music_engine/src/model)、[工程序列化](../music_engine/src/protocol/project.rs)、[渲染器](../music_engine/src/dsp/renderer.rs)、[MIDI 导出](../music_engine/src/dsp/midi_export.rs)。

- 先用旧格式夹具写迁移测试，再引入 clipId、noteId、轨道次序、片段起点、长度及源偏移。空片段可以保存；同拍同音高的两音仍可分别寻址。加载旧文件时不覆盖原件，新格式首次保存保留恢复副本。渲染与导出共用同一套片段到工程时间的转换。
- **验收：** 新增 `music_engine/tests/desktop_clips.rs`，运行 `(cd music_engine && cargo test --locked --test desktop_clips)`。两个片段移动其中一个后保存重开，ID、边界、CC、导出事件与预期一致。覆盖变拍、变速、跨分割线的长音和延音踏板。

### [x] S07 实现编辑事务与可撤销的轨道、片段操作

**前置：** S06。**入口：** [Engine 协议分发](../music_engine/src/protocol/mod.rs)、[共享契约](../contracts/README.md)。
- 以协议测试驱动轨道改名、复制、删除、排序，片段创建、移动、复制、分割、裁剪，以及按 noteId 增删改。复用已有原语；音频片段操作共享只读源，以样本帧存偏移。请求携带 operationId 与期望修订，一次手势原子提交一次。记录逐对象逆向补丁，为撤销和重做提供依据。
- **验收：** 增加事务测试并运行 `(cd music_engine && cargo test --locked)`。复制产生新 ID；过期修订、锁冲突和部分非法的批改均不留下半次写入；同一操作重试不重复建轨。裁剪再撤销后源文件校验值不变。其他来源已改动同一对象时不得静默覆盖。

### [x] S08 将编辑能力穿过 MCP 与 Agent

**前置：** S03、S07。**入口：** [Integration 工具](../music_integration/packages/mcp-server/tools.ts)、[Agent 工具定义](../music_agent_core/packages/pi-core/src/v2-tool-schemas.ts)、[锁检查](../music_agent_core/packages/pi-core/src/lock-guard.ts)。
- 在既有顶层工具内增加经契约确认的轨道、片段、音符与音频编辑动作。同步能力发现、schema、错误映射和 revision 读回。旧引擎缺少的动作返回可解释的限制；不把多片段静默压平。经授权的音频文件用安全引用传递。
- **验收：** `make typecheck`、`npm --prefix music_agent_core run contract-samples`，再运行新增的真实 MCP 编辑测试。确认顶层工具仍是十个，旧调用可用，新动作从执行器写入并可读回；锁定区域、越界文件和重复操作有测试覆盖。

## 三、逐屏接入真实手动编曲功能

### [ ] S09 完成聊天、任务恢复与建轨侧栏

**前置：** S04、S08。**对照：** [建轨图](architecture/assets/desktop-add-track.svg)。
- 先用真实工程摘要替换 S02 的静态数据。接通任务导航、聊天事件/取消、原有斜杠命令、输入草稿恢复和参考音频阅读/校准。用户选乐器轨、命名、搜索两个兼容预设，用同一乐句试听，确认后建轨绑定。实现已有轨换音色、M/S、增益和轨道管理菜单；绑定失败只重试绑定。
- **验收：** 桌面测试覆盖“连续试听后取消，轨数、绑定和 revision 都不变”“绑定失败不重复建轨”“聊天改增益后侧栏读回”。断网、不配置模型可走完整手动路径；有凭据时另验真实聊天，记录实际验证范围。

### [x] S10 交付可保存的多轨时间线

**前置：** S09。**对照：** [时间线图](architecture/assets/desktop-arranger.svg)。
- 新增 renderer 的时间轴坐标转换、轨头、标尺、Canvas 片段层、选区与检查器。先实现画空片段、拖标题移动，再做复制、分割、边缘裁剪和撤销。视口、播放头、对象选择和循环范围独立保存；拖动预览留在窗口，松手才提交。
- **验收：** 桌面测试覆盖缩放与命中、变拍小节换算、跨轨类型拒绝、拖动取消。通过 UI 在第 9–12 小节画片段，移动、复制、撤销再重开，核对轨道和片段 ID；缩放全曲不得产生工程写入。

### [x] S11 交付钢琴卷帘和批量力度编辑

**前置：** S10。**对照：** [钢琴卷帘图](architecture/assets/desktop-piano-roll.svg)。
- 双击片段展开编辑器，共用时间轴转换。依次实现绘音、选音、移动音高与起点、拉时值、删除、吸附、量化预览和力度栏。多选支持相对增减、统一设值与数值表输入，鼓轨按鼓件名显示。
- **验收：** 用桌面测试写入 D4/F4/A4，力度 68/76/82，加 6 后读回 74/82/88。一次撤销恢复原值，重做后重开仍正确。另测上限截断、同音同拍、非选区音符和 CC 完全不变。中文输入组合时 Enter 不应提交工程动作。

### [x] S12 接入音频轨、波形、循环与导出

**前置：** S08、S10，可与 S11 独立开发。**入口：** 桌面主进程的媒体服务、音频时间线层及 Integration 的导出动作。
- 实现选择文件、导入到指定轨与位置、移位和非破坏裁剪。后台分块计算波形峰值。试听缓存包含工程修订、轨道、范围和格式。选区生成后可播放、定位、停止和循环；更改工程时原产物持续显示原 revision。接通 WAV、MIDI 和分轨导出。
- **验收：** 在四小节选区连续播放三遍只渲染一次；改音后仍明确标出旧版，重新渲染成功才切换。取消渲染可继续听已有产物，切任务后迟到回执不串轨。导出的 MIDI 事件、WAV 有效区间和分轨数量与工程一致。

## 四、用安装包验收

### [ ] S13 三端跑完整用户故事并做发布候选

**前置：** S05、S09–S12。除非真实验证通过，不标记对应平台支持。
- 在打包流水线中加入资源许可清单、Windows 签名和 macOS 签名/公证流程；对旧 TUI 工程使用副本导入，写锁占用时只读提示。补上安装、升级、恢复和音色缺失指引。不得将签名密钥或模型凭据放入仓库。
- 运行 `make build && make typecheck && make test` 复核原 Linux 栈，并在三端分别运行桌面测试、打包和安装 smoke。从安装包、不登录模型完成“新建轨 → 选乐器 → 画和弦 → 导入并裁剪音频 → 撤销/重做 → 循环试听 → 导出 → 保存重开”。另测同时打开同一工程、崩溃恢复、升级及卸载保留工程。
- **验收：** 每端记录安装包、系统架构、实际试听、退出清理和已知限制。用 32 轨、10 分钟工程分别记录已缓存选轨响应和冷渲染耗时，已缓存选轨以 100 ms 内为目标；核对宽屏、窄屏、200% 缩放、键盘与中文输入。复核桌面外观时以默认聊天截图为准。最终产物是可安装的候选包及验证记录，是否对外发布另行决定。

## 执行记录

| 日期 | 步骤 | 本次实际改动及验证结果 | 下一次从哪里继续 |
| --- | --- | --- | --- |
| 2026-12-10 | 准备 | 步骤文档就绪，尚未执行开发或测试 | S01，先读真实 MCP 测试，编写四小节工程用例 |
| 2026-12-10 | S01 完成 | Fedora 43 x64，FluidR3 GM / gm.piano。doctor、build、desktop_baseline.test.ts 通过。MIDI 事件与两音输入一致，WAV 为 8 秒且非静音，默认尾音 0 秒。 | S02 |
| 2026-12-10 | S02 完成 | Electron/React/Vite 桌面壳已运行。npm ci、typecheck、build、真实窗口回归通过；虚拟显示器截图在 music_desktop/build/workbench-linux.png。测试确认 renderer 无 Node 全局、侧栏、任务切换、缩放及关闭。 | S03 |
| 2026-12-10 | S03 完成 | 两个 TUI 入口及桌面共用 project-session 和原工具执行器。并发同修订写入只提交一次，任务释放后拒收迟到响应。在 Agent 隔离环境运行 typecheck 以及 desktop_session、v34_tui_workbench，19 项通过。 | S04 |
| 2026-12-10 | S04 已有可运行包 | Fedora 43 x64 RPM 经 rpm2cpio 解包后在 Xvfb 启动两次。真实 renderer 经受限 IPC → 会话 → MCP → Lite 建轨绑定、写首尾两音、重开、解码四小节非静音 WAV，并从渲染器导出 MIDI 核对首尾两音。包内含 Electron、MCP、Lite、FluidR3 及音色许可。尚未验收全新系统安装、完整 Pi/解码器及人工试听。 | 继续 S04 缺项及 S05，S06 可独立推进 |
| 2026-12-10 | S05 进行中 | Unix 输出路径检查改为 fstatat；macOS 描述符路径使用 F_GETPATH。Linux Rust 全套测试及 release 构建通过。增加 Ubuntu 桌面安装包无界面 CI 步骤，尚未远程运行。Windows 与 macOS 原生验收均未完成。 | 保留未验项，推进平台适配及 S06 |
| 2026-12-10 | S04 已通过 Fedora 自动验收 | RPM 在独立根目录及 rpm 数据库中安装。应用在临时 HOME、空 PATH、无模型凭据下经 Xvfb 启动两次，写入、撤销、重做并重开，媒体 URL 加载成功，MIDI 事件和 8 秒非静音 WAV 均通过，退出后无任务进程。包内提供 Pi，WAV／FLAC 轨道解码内置，Linux 压缩参考音频声明发行版解码器依赖。 | 新系统正常依赖安装、扬声器或耳机试听 |
| 2026-12-10 | S05 平台代码已接入 | Linux 完整回归通过。Rust 的 Windows GNU x64、Apple Silicon 目标检查通过。已配置 Windows／macOS 原生构建、安装烟测和产物归档。 | 原生验证 Windows 锁和进程树、macOS 文件身份；参考曲分析及转录的部分目录操作仍依赖 Linux 文件描述符路径 |
| 2026-12-10 | S06、S07 完成 | 旧 MIDI 轨只读显示，首次改片段保留旧清单。真实 Lite 验证稳定 ID、变拍变速、跨分割线长音、踏板、重复请求、修订冲突和失败回滚。对轨道复制、排序、删除、跨轨移动以及音频无损裁剪另有真实桌面服务测试。 | 继续以旧工程夹具回归 |
| 2026-12-10 | S08 完成 | 维持十个 V2 工具。真实 stdio MCP 验证能力发现、编辑、幂等及拒绝越界媒体引用。Agent 覆盖跨轨目标锁、批次和撤销。增量语义见[契约提案](../contracts/integration-agent/DESKTOP_EDITS.md)。 | 契约仍处于提案状态 |
| 2026-12-10 | S09 手动路径及本地模型验证 | 侧栏搜索真实音色、试听、换绑、增益、静音与独奏。绑定失败可直接重试原轨；参考 WAV 阅读、校准、重开均通过。隔离 Pi 用本地流式服务发起真实 MCP 写入。 | 单独验证有凭据的云端模型及音色商店的安装流程 |
| 2026-12-10 | S10 时间线已实现 | 真实窗口在第 9 至 12 小节画片段、拖动、复制、撤销，缩放全曲不增加修订。支持变拍标尺、视口、编辑定位线和选区记忆。 | 试听光标按当前音频时间与该版工程速度图换算，点击标尺可在已有选区内定位；原生高分屏留待复核 |
| 2026-12-10 | S11 完成 | GUI 支持写音、拖移、拉时值、Shift 多选、力度滑块和批改。真实读回验证和弦力度 68/76/82 加 6，撤销、重做及重开，保留同拍同高的非选中音和 CC。窗口回归实际操作写音、力度和撤销，中文 IME 组合 Enter 未拦截。 | 保留声学试听与原生窗口复核 |
| 2026-12-10 | S12 已接通 | WAV／FLAC 导入、峰值、移动与裁剪、按修订缓存、循环、MIDI／WAV／分轨导出已运行。取消标志在 Rust 音轨准备和分块渲染时检查，已有试听产物不被取消的输出覆盖。 | 对实际音频设备验证循环边界和输出切换，波形按解码包累计源振幅峰值，不保留整段 PCM，已验证 24 kHz 源在 48 kHz 工程中裁剪静音与非静音半段 |
| 2026-12-10 | S13 Fedora 开发包通过，三端未完成 | 增加资源清单、签名配置入口、备份与恢复说明。最初 32 轨稀疏工程遭遇 render_budget_exceeded，修复为在无效果、无活跃声部、无待处理样本或事件时跳过可证明静音的完整块。活跃块仍计费，其他限制保留。10 分钟冷导出成功，对照测试确认跳过空块与连续渲染的 PCM 逐字节一致。 | 下一轮从下方待验收项继续 |

### 重跑本轮验收

1. 运行 `make build && make typecheck && make test`。引擎新增用例在 `music_engine/tests/desktop_clips.rs`，真实 MCP 用例在 `music_integration/tests/desktop_baseline.test.ts`。
2. 运行 `npm --prefix music_desktop run resources && npm --prefix music_desktop run typecheck && env -u DISPLAY npm --prefix music_desktop test`。Fedora 测试会自行启动虚拟显示器。默认聊天和钢琴卷帘截图、缓存选轨延迟保存在本地 `music_desktop/build`。
3. 运行 `node music_desktop/scripts/benchmark.mjs`。本机 32 条钢琴轨各含一个音，120 BPM、48 kHz 双声道，最后一音在第 1200 拍末结束。首次完整导出约 1.48 秒，WAV 230400044 字节。Xvfb 窗口已加载 32 轨后，31 次选轨的 P95 多次实测约 34–55 毫秒，计时包含选轨和两次动画帧回调。两组数据都只代表此夹具。
4. 运行 `npm --prefix music_desktop run make` 并对实际包运行 `smoke:installed`。本次 Fedora 43 x86_64 使用 Linux 用户命名空间，将 RPM 安装到临时根目录并从该目录启动。隔离 rpm 数据库使用 --nodeps --noscripts，图形和音频系统库来自宿主。使用 `bash music_desktop/scripts/smoke-fedora.sh <RPM路径>` 可复验安装、同版本重装和卸载，同一测试中核对用户工程清单哈希保持一致。本结果不涵盖全新系统依赖解析或跨版本升级。

### 优先续接事项

- **Linux 可继续**。旧 Lite 工程已可从文件选择器复制导入，覆盖原件写锁、外部媒体授权及源媒体移除后副本可渲染。继续验证自定义音色迁移、整机中断恢复及跨版本升级。在真实大型素材库中持续跟踪波形内存及绘制时间。
- **平台队列**。运行仓库里的 Ubuntu LTS、Windows 与 macOS CI，并对原生失败逐项修复。重点检查中文路径、同一工程双开、强制退出后恢复、参考曲目录与可选解码器。Windows Server CI 的结果还需在 Windows 11 用户安装环境补测。正式签名、公证需要对应凭据。
- **人工队列**。在耳机或扬声器确认试听音色差异、循环接缝、剪辑边界和分轨独奏。使用真实输入法和高分屏核对显示。未做以上验收前，保持开发版状态。

### 本次交付凭据

- Fedora 开发包为 `master-music-desktop-0.1.0-1.fc43.x86_64.rpm`。本次构建的 SHA-256 为 `b7b77f3adccb3d00390fda0ec7ff72d0213f2ce32f7cd5e2ccef9814c0fe1eca`，重新打包时摘要可能变化。
- 9 项桌面回归通过，包含实际 React 窗口、播放定位的变速换算、选区渲染取消、模拟模型端点与真实工程操作。8 项桌面相关 Rust 用例通过，包含受写锁保护的旧工程副本导入。完整离线回归、V2 契约样例和两个 Rust 交叉目标检查通过。
- 最近一次性能复测为整曲导出 1.45 秒、WAV 230400044 字节。真实窗口的缓存选轨 P95 为 33.5 毫秒。一次试验的力度相对增加 100，窗口确认上限截为 127，撤销回到 80。
- 安装包实际运行的验证包括片段撤销及重做、重开读回相同片段 ID、授权媒体 URL 加载和可解码音频。文件选择器导入、音频裁剪与参考曲校准另有服务和引擎测试，尚未在三台原生桌面上由用户完整操作同一故事。

### 2026-12-10 · S09 模型接入复验

- 聊天输入框可以查看和切换连接。ww 使用服务端公布的模型 ID `gpt-6.2-sol`。Linux 无显示器测试实际打开设置、选择 ww、勾选发送并从对话窗口读回远程回复。线上检查只发送合成短句，音乐工具写入仍由本地流式服务回归覆盖。
- 桌面类型检查和 10 项回归通过。更新后的 Fedora RPM SHA-256 为 `a68c262ad18f727a9ddb3de26fde2548280869ad60e6a3ceba61d927a1a7869e`。临时根目录中的安装、同版本重装和卸载均通过，工程校验和保持一致。Windows、macOS 的原生模型设置窗口待验。

### 2026-12-10 · 手动、AI 与混合创作联测

- 侧栏可选择创作方式、添加音轨和定位已有轨道。混合模式保留时间线、对话和音轨编辑器。工程编辑通过同一任务会话刷新窗口。
- 真实 ww 联测在临时工程中手动创建随机命名的乐器轨，再通过输入框提问；模型正确返回了轨名。可重复的本地测试另外覆盖手动写入音符后下一轮模型获得新版本，以及在模型等待期间手动修改增益后旧工具写入被拒绝。
- Fedora 通过 10 项桌面回归；集成回归 199 项通过，3 项跳过。更新后的 RPM 已在隔离目录验证安装、同版本重装及卸载。Windows 和 macOS 的原生窗口与人工试听仍待验。

### 2026-12-10 · S13 进程中断恢复

- Fedora 无界面测试在中文及空格路径下强制终止持有工程写锁的 Lite 引擎。第二个进程在终止前收到 ENGINE_BUSY，终止后能重新打开，忽略模拟的残缺暂存文件。已确认的工程文件逐字节不变，原片段与音符保持一致，续写片段后再次打开成功。
- 独立测试强制终止运行桌面任务会话的 Node 宿主，未执行正常关闭。重建会话后核对片段及音符，再写入第二个音符并重开读回。复验命令为 `cargo test --offline --manifest-path music_engine/Cargo.toml --test desktop_clips interrupted_desktop_writer` 和准备好桌面运行资源后的 `node --test music_desktop/tests/interruption.test.cjs`。
- 此项只覆盖已确认写入后的进程退出。整机断电、真实写入途中断电、跨版本升级和自定义音色迁移仍待验。

### 2026-12-12 · Windows 10 原生安装包验收

- Windows 10 专业版 x64（19045）从新目录安装依赖并编译 Rust Lite，使用已核对 SHA-256 的 Electron 44.12.2 ZIP 构建 Squirrel 开发包。产物 `Master Music-0.1.0 Setup.exe` 的 SHA-256 为 `b2c2d6402796d6877c0b7be45924003676fe6f9663a0d5a76397ee4978b4330e`。
- 运行 `scripts/smoke-windows.ps1 -VerifyUninstall` 通过当前版本安装、资源逐文件校验、随包 MP3 编解码、含中文和空格路径的建轨写音与重开、MIDI 导出、8 秒非静音 WAV、同版本重装和卸载。测试工程的 SHA-256 在重装和卸载后保持一致。安装时核对了开始菜单和桌面快捷方式的目标。
- Windows 桌面回归通过 78 项，跳过 4 项真实模型用例和 1 项 Linux 专属进程恢复用例。窗口回归包含设置内试听和精选音源真实下载。Fedora 安装应用通过更新后的运行资源校验和渲染验收。
- 这次使用未签名的 Windows 10 开发包。Windows 11、macOS、跨版本升级和人工听感验证继续单独记录。
