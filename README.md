<div align="center">

<img src="music_agent_core/assets/master_music_logo.png" alt="Master Music Logo" width="84" />

# Master Music

**本地优先的 AI 协作桌面音乐创作工作台**

从灵感起稿、多轨 MIDI / 采样编排、信号流混音到可交接后期的分轨导出，全程在你的电脑上完成。

`当前版本 v0.2.2-beta (0.2.2)` · `Windows / macOS / Linux` · `手动创作完全离线` · `Rust 引擎 LGPL-2.1`

[核心特性](#核心特性) · [下载与开始](#下载与开始) · [创作工作流](#创作工作流) · [混音工作台](#混音工作台) · [技术架构](#技术架构) · [从源码启动](#从源码启动) · [文档与实录](#文档与实录)

</div>

---

![《雾港晨光》八小节草稿，左侧对话与试听结果卡，右侧为钢琴、弦乐、贝斯和钟琴的时间线](docs/assets/manual/05-workspace.png)

## 目录

- [为什么做 Master Music](#为什么做-master-music)
- [核心特性](#核心特性)
- [下载与开始](#下载与开始)
- [创作工作流](#创作工作流)
- [混音工作台](#混音工作台)
- [导出、DAW 交接与工程兼容性](#导出daw-交接与工程兼容性)
- [技术架构](#技术架构)
- [从源码启动](#从源码启动)
- [当前边界与路线说明](#当前边界与路线说明)
- [文档与实录](#文档与实录)
- [许可证与素材来源](#许可证与素材来源)

---

## 为什么做 Master Music

传统音频生成工具往往只能输出整段不可拆解的成品音频——听起来接近，却改不动一个小节的贝斯、压不住太亮的钟琴，也无法交到专业 DAW 里继续缩混。

Master Music 选择另一条路：**以可编辑、确定性、可回滚的本地工程为中心，让 AI 作为受控协作者参与编曲与混音**。

- **本地优先，离线可用**：所有工程文件、音源采样、渲染与导出均在本机完成。**手动编曲与混音无需账号，也无需连接任何模型。**
- **精确控制，不做黑箱代管**：你可以指定目标轨道与小节范围、锁定不想被改动的声部、在只提建议与执行修改之间切换，并由宿主程序生成权威变更单。
- **原子提交与全程可逆**：AI 改动先在隔离候选工程中验证（混音提交强制通过全曲自然尾音真峰值门禁），确认后再原子落盘，所有操作支持按组整批撤销与重做。
- **面向真实后期的开放交接**：既可一键导出成品 WAV / MP3，也可导出整曲 MIDI 与公共起点对齐的 DAW 交接包（MIDI + 分轨 WAV + 交接清单）。

---

## 核心特性

| 模块 | 核心能力 |
| --- | --- |
| **多轨编排与 MIDI** | 多轨时间线与钢琴卷帘（音高、时值、力度、CC）；拖拽导入标准 SMF MIDI（导入前预览轨道、速度与拍号）；导入本地 WAV / FLAC 采样；区间循环与「仅选中轨 / 全曲」试听 |
| **本地音源库** | 随包附带 FluidR3 GM（SF2）；支持导入与管理本地 SF2、SFZ 与 WavKit 采样包；支持音色试听、自定义重命名以及工程缺失音源重连 |
| **专业调音台** | 按真实信号流排布的通道条：Input Trim（-24 ~ +24 dB）、FX 链增/删/上下移/旁通、推子（Shift 精细微调与双击复位）、Pan、Mute / Solo、轨内单轨锁与推子后末端 Limiter |
| **DSP 效果与精确曲线** | 6 段参数 EQ（配对齐 Rust 引擎的只读精确 SVG 频响曲线）、并行压缩 `blend` 与侧链源选择、Delay 高低通滤波与一键 BPM 换算固定毫秒助手、Chorus、软饱和 Saturation、Return 声像与静音 |
| **AI 编曲与客观混音闭环** | 支持接入自有 OpenAI 兼容模型；内置 20 份官方声明式技能与参考曲分析；AI 混音前由宿主先跑客观预审计（**不发送音频**），受锁轨与共享返回保护，提交后提供宿主变更单、短期等响 A/B 与离线 `(L+R)/2` Mono 检查 |
| **可追溯与安全导出** | 完整运行账本、后台任务取消与隐私脱敏诊断导出；支持 WAV、MP3、整曲 MIDI 及 DAW 交接包；工程写入采用原子提交，损坏或异常中断可按磁盘真相恢复 |

---

## 下载与开始

[预发行页][release]和下表对应 **v0.2.2-beta**（包版本 **0.2.2**）。下载后建议使用发布页附带的 `SHA256SUMS.txt` 核对文件完整性。

| 平台 | 架构 | 安装包 | 安装与启动 |
| --- | --- | --- | --- |
| **Windows 10 / 11** | x64 | [Master-Music-0.2.2-win-x64-Setup.exe][windows] | 运行安装向导，完成后从开始菜单打开 **Master Music** |
| **macOS** | Apple Silicon (`arm64`) | [Master-Music-0.2.2-macos-arm64.zip][macos] | 解压 ZIP，将 `Master Music.app` 拖入「应用程序」 |
| **Debian / Ubuntu** | `amd64` | [master-music-desktop_0.2.2_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.2.2_amd64.deb` |
| **Fedora 43** | `x86_64` | [master-music-desktop-0.2.2-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.2.2-1.fc43.x86_64.rpm` |

<details>
<summary>安装前说明：校验 SHA-256 与测试版未签名系统提示</summary>

- **签名状态**：当前测试版中，Windows 与 Linux 安装包未签名；macOS 包未使用 Developer ID 签名，也未公证（仅含本地 ad-hoc 签名）。首次运行可能触发 Windows SmartScreen 或 macOS 访达安全拦截，核对 SHA-256 一致后再按系统指引放行。
- **工程版本要求**：显式写入 `Input Trim` 或压缩器 `blend` 的工程[最低需要 0.2.2](docs/PACKAGE_SOURCES.md#工程兼容性)；旧版工程可无损重开。
- **升级建议**：覆盖升级或重装前请先退出应用，并按[备份说明](music_desktop/README.md#导入备份与恢复)备份用户数据目录。
- **核对 SHA-256 示例**：
  - **Windows (PowerShell)**：`Get-FileHash .\Master-Music-0.2.2-win-x64-Setup.exe -Algorithm SHA256`
  - **macOS**：`shasum -a 256 Master-Music-0.2.2-macos-arm64.zip`
  - **Linux**：`sha256sum -c --ignore-missing SHA256SUMS.txt`

</details>

### 首次启动的两种方式

1. **纯离线手动创作**：打开应用后直接选择 **「打开编曲台」**，立即开始写音符、导入 MIDI / 采样、混音与导出，全程不联网。
2. **连接 AI 协作**：选择 **「连接 AI」**，按[模型向导与网络排查](docs/USER_MANUAL.md#2-连接模型与排查网络)填写你的模型提供商与 API Key。发送请求前请核对当前选定的模型——所选服务会收到你的对话、工程摘要与相关工具结果；本地原始音频不会在常规对话或混音预审计中上传。

---

## 创作工作流

### 1. 写下主题与补齐声部

- **从零起稿**：点击「＋ 音轨」选择钢琴或其它乐器，在时间线横向拖拽创建片段，双击打开钢琴卷帘编辑音高、时值与力度。
- **导入已有素材**：将本地 `.mid` 拖入时间线，先预览轨道分配、速度与拍号变化再落轨；录好的 WAV 或 FLAC 可通过「导入采样」加入工程。
- **局部 AI 协作**：框选需要调整的轨道与小节，对不需要改动的轨点「锁」保护，再用自然语言提出方向（例如“把第 5–6 小节的贝斯改得更疏，保留第一拍根音”）。只想讨论配器思路时，可切换到 **「仅提供建议」** 模式。
- **候选对比与回退**：设好起止小节循环听接缝，交替切换「仅选中轨」与「全曲」。需要比较不同低音走向时，可用[重编贝斯](music_desktop/README.md)先听候选，满意后再应用。

### 2. 音源库、官方技能与参考曲

- **音源库管理**：在[音源库](docs/USER_MANUAL.md#5-音源库改名与缺失音源)浏览与试听随包 FluidR3 GM 以及你导入的 SF2、SFZ、WavKit，支持一键重命名与工程换机后的缺失音源重连。
- **20 份官方技能**：覆盖编曲结构、常见乐器演奏法、10 份基于公有领域乐谱统计的参考曲风写作指导，以及混音与空间处理建议，可按需启用或关闭（详见[技能与参考曲](docs/USER_MANUAL.md#技能与参考曲)）。
- **参考曲分析**：导入本地 MIDI 或音频作为参考曲，查看速度、调性、配器与动态摘要；使用音频参考时支持校准首拍并核对和弦进行。

<details>
<summary>查看音源库与参考曲分析界面截图</summary>

![本地音源库支持试听、导入与管理 SF2、SFZ 和 WavKit 采样包](docs/assets/manual/08-sound-library.png)

![参考曲分析面板展示本地 MIDI 与音频的节奏、和弦与结构参考](docs/assets/manual/11-reference.png)

</details>

---

## 混音工作台

打开底部 **「调音台」**，在同一个视图内完成增益分级、效果链编排、发送路由、母带计量与 AI 混音对比。

```text
通道信号流（单轨）
音源 / 采样 ──▶ PDC 延迟对齐 ──▶ Input Trim (-24~+24 dB)
                                      │
                                      ▼
                     FX 插入链 (EQ / Compressor / Delay / Chorus / Saturation)
                                      │
                                      ▼
                   推子 (Shift 精调 / 双击复位) ──▶ Pan / Mute / Solo / 轨内锁
                                      │
                 ┌────────────────────┴────────────────────┐
                 ▼                                         ▼
        推子后末端 Limiter ──▶ Master 总线          Return 发送 ──▶ Return 总线 (FX / Pan / Mute) ──▶ Master
```

![钟琴通道的输入 Trim、6 段 EQ 和两路发送，钢琴轨内锁、共享返回及 Master 推子后的限幅器](docs/assets/manual/07-arranger-mixer.png)

### 调音台核心操作一览

| 混音环节 | 调音台操作方式 |
| --- | --- |
| **增益分级与信号流** | **Input Trim** 调节进入效果链前的电平，推子控制处理后的输出电平（按住 `Shift` 拖动可精细微调，双击复位）；通道条严格按信号流自上而下排布。 |
| **完整 FX 链管理** | 点 **「+ FX」** 添加效果器，用 **↑ / ↓** 调整顺序，点 **「旁通」** 前后对比，点 **×** 删除；删除压缩器时自动原子清理依赖它的侧链路由；**Limiter** 固定位于推子后链尾。 |
| **EQ 与动态控制** | **6 段参数 EQ** 配对齐 Rust `filters.rs` 的**只读精确 SVG 频响曲线**，随滑块、旁通与输出增益实时刷新；**Compressor** 支持并行湿声比例 `blend`（`0..1`）与侧链源选择；另有软饱和 **Saturation** 与 **Chorus**。 |
| **空间、延迟与返回总线** | **Delay** 支持高低通滤波与**一键 BPM 换算助手**（按选区起始小节 BPM 将 1/4、1/8、附点 1/8 等拍值换算为固定毫秒快照，不跟随变速）；**Return** 通道支持独立声像、静音与效果链。 |
| **离线计量读数** | 试听或渲染后，每条通道下方显示离线 **Peak / LUFS / GR（压缩与限幅衰减）** 迷你读数；**Master** 另列 EBU R128 综合响度、响度范围（LRA）与真峰值（dBTP）。横线表示当前范围暂无对应读数。 |

更多效果器参数细节见：[调音台与母带计量](docs/USER_MANUAL.md#调音台与母带计量) · [效果器与信号流](docs/USER_MANUAL.md#效果器与信号流)

### AI 混音闭环（客观预审计 + 权威变更单 + 等响 A/B / Mono）

在轨头或通道条点击 **「锁」** 锁定不想被动的声部，点击 **「让 AI 混音优化」** 并用自然语言描述目标（例如“保留钢琴主题，让钟琴回应轻一点，中低频更干净”）：

1. **客观预审计（不上传音频）**：宿主在开启候选事务前先在本机执行分轨客观体检，仅将白名单内的物理指标（综合/分轨 EBU R128 响度、真峰值、LRA、Crest、6 频段绝对功率与占比、频谱倾斜、相位与宽度、掩蔽热点、离线 GR 读数）及工程摘要发给模型，彻底剔除预设增益处方，且与工程记忆严格隔离。
2. **受限候选与安全门禁**：模型只能在隔离候选工程中调用受限混音工具，无法修改 MIDI、音色绑定、时间线，也无法通过共享 Return 或 Master 绕过锁轨保护。落盘前由引擎独立渲染全曲及完整自然尾音，**真峰值必须满足 `< -0.3 dBTP`** 才允许原子提交。
3. **宿主权威变更单 + 模型理由**：提交后展示模型的人话调整说明，同时由宿主对比提交前后完整调音台快照生成**权威变更单**（精确到通道、效果槽与数值变化）并温和标出受影响的轨道与 FX。
4. **短期等响 A/B 与离线 Mono 检查**：工程自动切至优化后的 B 版，可直接在播放条切换等响 A/B（仅衰减较响一方对齐较低 LUFS，切换时保持播放进度或暂停状态；任一响度缺失时自动禁用对齐），或点击 **「单声道检查 (Mono)」** 离线生成 `(L+R)/2` 副本排查相位抵消。试听不改写工程，即便短期试听过期，历史混音仍支持独立[整组撤销或重做](docs/USER_MANUAL.md#试听和撤销)。

![AI 混音结果展开了模型说明、宿主变更单和两版母带读数，B 版等响试听已暂停，播放条可切换 Mono](docs/assets/manual/07b-mix-ab.png)

> 需要模型直接“听”音频提出修改建议时，可使用独立的[让 AI 听并优化](docs/USER_MANUAL.md#6-让-ai-听并优化)流程：需先通过听辨能力校验，再由你逐次核对音频片段范围并显式授权发送。

---

## 导出、DAW 交接与工程兼容性

### 导出格式

- **WAV / MP3**：退出 A/B 试听回到当前工程，确认独奏、静音与起止小节后离线导出高质量 WAV 成品或便携 MP3 试听版。
- **整曲 MIDI**：导出标准 SMF，包含多轨音符、速度图、拍号与关键控制器。
- **DAW 交接包**：一键生成对齐公共起点的多轨 WAV 分轨、整曲 MIDI 与结构化交接清单，方便直接拖入 Reaper、Cubase、Logic、Ardour 等宿主继续后期（参考[DAW 交接实录](docs/benchmarks/daw-handoff-2026-12-12.md)）。

### 工程 Schema 与版本兼容

| 工程特征 | Schema | 最低支持版本 | 兼容性说明 |
| --- | --- | --- | --- |
| 基础编曲、标准 EQ / Compressor / Delay / Chorus / Limiter / Return | `1.0` / `2.0` | `0.2.0` | 保持完整向后兼容，旧工程重开与渲染逐样本零回归 |
| 轨道 / 总线启用软饱和 `saturation` | `2.0` | `0.2.1` | 未启用时不提升工程最低版本 |
| 显式使用 `Track.mix.input_trim_db` 或 `compressor.parameters.blend` | `2.0` | `0.2.2` | 旧版 `0.2.1` 打开时确定性拒开且不改写原文件；旧工程加载/保存不自动补写默认值 |

---

## 技术架构

Master Music 采用**四层严格解耦架构**，确定性音频合成与 AI 协作层物理隔离：

```mermaid
flowchart LR
    UI["music_desktop — Electron + React\n工作台 / 调音台 / 试听与导出"]
    Agent["music_agent_core\nPi 执行内核 + 20 份声明式 SKILL.md"]
    MCP["music_integration\n10 工具 MCP 协议层 / 审计分析 / SMF 编解码"]
    Engine["music_engine (Rust)\n确定性合成 / DAG / DSP / PDC / EBU R128 / 原子事务与锁"]

    UI <-->|"IPC / 宿主隔离候选"| Agent
    UI <-->|"公开 Mix / 导出 / 预览"| MCP
    Agent <-->|"严格十工具 MCP 契约"| MCP
    MCP <-->|"JSONL stdio 协议"| Engine
```

- **`music_engine/`（Rust，LGPL-2.1-or-later）**：纯确定性音频渲染引擎（SF2 / SFZ / WavKit 合成、信号路由图、PDC 自动延迟补偿、双二阶滤波器与动态/空间效果、EBU R128 计量、文件锁与事务回执），**零 AI 逻辑、零硬编码审美规则**。
- **`music_integration/`（TypeScript）**：维护稳定的 **10 工具 MCP 契约**，提供客观声学/谱面体检（如 `stem_audit`）、SMF 编解码与原子批处理透传。
- **`music_agent_core/`（TypeScript + Markdown）**：极简 Agent 内核与 20 份声明式官方技能（`SKILL.md`），按需挂载指导，不污染工程底层状态。
- **`music_desktop/`（Electron + React）**：本地桌面应用、专业调音台 UI、精确只读 SVG EQ、短期等响 A/B、离线 Mono 检查、运行账本与跨平台打包脚本。

<details>
<summary>查看仓库目录结构</summary>

```text
.
├── music_engine/        # Rust 离线合成、DSP、PDC、计量与事务引擎 (LGPL-2.1-or-later)
├── music_integration/   # MCP 服务端、客观音频/分轨审计、SMF MIDI 工具与适配层
├── music_agent_core/    # Agent 会话内核、工具 Schema 与 20 份官方技能 (skills/)
├── music_desktop/       # Electron + React 桌面应用、调音台、打包与冒烟脚本
├── contracts/           # 跨层共享接口与协议契约文档
├── docs/                # 用户手册、架构文档、安装包来源说明、基准实录与高清截图
├── examples/            # 真实创作实录与跨风格评测样例
└── scripts/             # 跨平台环境检查、发布校验、Windows 回归与截图验证脚本
```

</details>

---

## 从源码启动

### 环境要求

| 工具 | 版本 / 说明 | 用途 |
| --- | --- | --- |
| **Rust (`cargo` / `rustc`)** | `stable` | 编译本地 `music_engine` |
| **Node.js** | `24+` | 运行 TypeScript 中间件与 Electron 桌面端 |
| **FFmpeg / FFprobe** | 系统安装或随包提供 | 参考音频分析与 MP3 编码导出 |
| **FluidR3 GM (`FluidR3_GM.sf2`)** | 首次启动自动准备，或用 `HME_FLUIDR3_GM_SF2` 指定 | 默认通用乐器音色库 |

### 快速启动

在仓库根目录执行：

- **Windows 10 / 11 x64（PowerShell 一键准备工具链并启动）**：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

- **macOS / Linux / 已有工具链的 Windows**：

```sh
npm start
```

首次启动会安装依赖、编译本地 Rust 引擎并准备默认音色（首次可能需要联网）。已有本地 FluidR3 GM 时，可通过环境变量 `HME_FLUIDR3_GM_SF2` 指定文件路径。

### 常用开发与验证命令

```sh
npm run doctor        # 检查 Rust、Node.js、FFmpeg 与音色库环境
make typecheck        # 全仓 TypeScript 类型检查
make test             # 运行 Rust 引擎、Integration 与 Agent Core 回归测试
make test-desktop     # 运行桌面后端与 Electron GUI 测试
```

详细的构建、低内存并发控制、离线打包与安装冒烟流程见[桌面开发指南](music_desktop/README.md)。

---

## 当前边界与路线说明

为保持清晰预期，当前 `v0.2.2-beta` 明确聚焦于**离线 MIDI / 采样编曲、混音与 DAW 交接**：

- **当前不包含**：实时麦克风/音频接口录音监听、第三方 VST3 / AU / CLAP 插件宿主、云端同步与多人实时协作。
- **已知测试版限制**：各平台安装包尚未完成商业代码签名；AI 混音短期等响 A/B 复用普通 3-URL / 1 小时临时试听池（过期后不影响历史 `group_id` 撤销/重做）；Delay 拍值换算为固定毫秒快照，暂不随曲中变速动态调制。
- **后续方向**：动态 Delay 节拍同步、轨级声像法则、更多本地音源与后期 DAW 交接增强。

---

## 文档与实录

| 分类 | 文档入口 | 说明 |
| --- | --- | --- |
| **使用文档** | [图文用户手册](docs/USER_MANUAL.md) | 覆盖安装、联网排障、编曲、调音台、AI 混音、音源库与常见问题（含 16 张高清截图） |
| **开发文档** | [桌面开发指南](music_desktop/README.md) | 源码启动、工程备份恢复、测试与跨平台打包说明 |
| **架构与契约** | [文档索引](docs/README.md) · [共享契约](contracts/README.md) · [五层架构与可复现性边界](docs/architecture/TRANSFERABLE_ARCHITECTURE.md) | 了解模块边界、协议契约与架构设计取舍 |
| **实战与基准** | [《敲门》创作实录](examples/knock-fate-showcase/README.md) · [十首跨风格实测](examples/guided-10songs-benchmark/README.md) · [DAW 交接实例](docs/benchmarks/daw-handoff-2026-12-12.md) | 查看真实工程从起稿到交接的完整记录 |

---

## 许可证与素材来源

详细的组件版本、下载来源、许可证文本与校验方式均记录于[安装包与素材来源](docs/PACKAGE_SOURCES.md)：

| 组件 / 素材 | 许可证 | 说明 |
| --- | --- | --- |
| **Rust Lite 引擎 (`music_engine`)** | `LGPL-2.1-or-later` | 独立本地二进制，通过标准协议与上层通信 |
| **Windows 随包 FFmpeg & FFprobe** | `GPLv3` | 仅随 Windows 安装包独立分发，与 LGPL 引擎解耦 |
| **FluidR3 GM 音色库 (`FluidR3_GM.sf2`)** | `MIT` | 随包附带默认通用音色库及许可声明 |
| **10 份参考曲风技能** | 公有领域统计派生 | 仅分发汇总统计特征与原创写作建议，不含受版权保护曲谱 |

[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/Master-Music-0.2.2-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/Master-Music-0.2.2-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/master-music-desktop_0.2.2_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/master-music-desktop-0.2.2-1.fc43.x86_64.rpm
[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.2.2-beta
