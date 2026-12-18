# Master Music v0.2.4

**在同一份本地工程里和 AI 编曲，逐轨改谱、试听，再把分轨交给 DAW。**

Master Music 是面向 Windows、macOS 和 Linux 的桌面音乐创作工作台。Electron 把对话、时间线、钢琴卷帘和调音台放在一起。Agent Core 通过 MCP 工具组织编曲与复核，本地 Rust 音频引擎负责工程写入、音源合成、效果处理和离线渲染。

[下载安装](#下载与开始) · [从源码启动](#从源码启动) · [六章实战教程](docs/TUTORIAL.md) · [图文手册](docs/USER_MANUAL.md) · [试听作品](examples/v023-multistyle-showcase/SHOWCASE_REPORT.md)

![创作对话与多轨时间线并排显示，可对照每一轮写入的声部](examples/v023-multistyle-showcase/screenshots/theme-light-workbench.png)

## 下载与开始

[正式版发布页][release]对应 **v0.2.4**。下列链接在发布后生效。下载后请用发布页的 `SHA256SUMS.txt` 核对安装包，升级前退出应用并[备份工程](music_desktop/README.md#导入备份与恢复)。

| 系统 | 安装包 | 安装方法 |
| --- | --- | --- |
| Windows 10 / 11 x64 | [Master-Music-0.2.4-win-x64-Setup.exe][windows] | 运行安装向导，从开始菜单启动 |
| macOS Apple Silicon | [Master-Music-0.2.4-macos-arm64.zip][macos] | 解压，将 `Master Music.app` 拖入「应用程序」 |
| Debian / Ubuntu amd64 | [master-music-desktop_0.2.4_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.2.4_amd64.deb` |
| Fedora 43 x86_64 | [master-music-desktop-0.2.4-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.2.4-1.fc43.x86_64.rpm` |

Windows、DEB 和 RPM 安装包未签名，macOS 版没有 Developer ID 签名或公证。请核对[安装包与素材来源](docs/PACKAGE_SOURCES.md)。

[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.2.4
[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.4/Master-Music-0.2.4-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.4/Master-Music-0.2.4-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.4/master-music-desktop_0.2.4_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.4/master-music-desktop-0.2.4-1.fc43.x86_64.rpm

**先离线听一首。** 在欢迎页点「打开离线示例工程」，工作台会复制并播放 8 轨、20 小节的《潮汐来信》。试着静音长笛，听电钢琴如何填补旋律空隙，再到钢琴卷帘改几个音。手动编辑、试听和本地渲染都无需配置模型。

**需要 AI 时再连接。** 点「连接 AI」，按[模型连接指南](docs/USER_MANUAL.md#2-连接模型与排查网络)配置服务，确认模型后点「保存并测试」。测试和对话可能计费。常规创作会向所选服务发送对话、工程摘要与相关工具结果。让模型直接听音频需要单独授权。

## v0.2.4 创作体验

### 从一句话到分段编曲

点「新建曲目」，在输入框下选择起稿方式。只想讨论方案时，可以切到「仅提供建议」。

| 模式 | 适用场景 | 可以这样说 |
| --- | --- | --- |
| 自由直写 `direct` | 已有方向，直接写入。未指定人声时默认写器乐编曲 | “写 16 小节钢琴小品，开头三个音在末段再出现一次，渐弱收尾并保存。” |
| 引导追问 `guided` | 关键方向不清时先对齐一轮。方向明确或要求直接开始时可以跳过追问 | “想写一段春雨里等船的音乐。先给我两种主奏和情绪走向，等我选。” |

两种模式都能**启用蓝图**。11 个字段全部可选，只把填过的内容与自由文本一起发送。可以先定段落，再逐轮补齐配器。

| 创作决定 | 蓝图字段 |
| --- | --- |
| 确定听感 | 曲风与风格、情绪与意象、空间与音色质感 |
| 确定时间和音高 | 调式与主音、拍号、速度 BPM、目标小节数或时长 |
| 安排声部和起伏 | 主奏乐器、伴奏与律动声部、段落与动态设计、特别要求或禁忌 |

以[《渡口春迟》](examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/preview.mp3)为例，先按 4 + 4 + 8 小节铺钢琴与弦乐，再加入笛子和拨弦应答，最后让贝斯和鼓把副歌推起来。每轮都能停下来听，核对[四轮编曲记录](examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/run-summary.json)中的段落和声部变化。

### 在原工程里逐轮精修

先锁定主旋律和鼓组，再选中吉他轨的第 9–16 小节，告诉助手“只在这段加弱拍扫弦，保留其他声部”。听听《沿海公路》的[原版](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/before.mp3)和[改写版](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/preview.mp3)，重点比较第 8 小节进入副歌的衔接。

- **微时移人性化**可以轻微错开起音、改变力度，也能让多轨同拍音符共享偏移。对同通道、同音高的连续音，算法保留起音顺序，必要时缩短相撞的音尾，避免微移导致丢音。一次六轨精修实测中，处理前后均为 860 个音符。
- **写入诊断**在工具回执的 `note_diagnostics` 中记录请求新增数。能对账时给出实际新增数和丢音数，无法对账时说明原因。已知范围时，首个越界音会标出小节、音高、起止拍和边界，方便缩小范围后重试。
- **试听与恢复**支持在当前工程会话中按操作组撤销、重做。要跨会话保留某一版，请保存工程快照。关闭工程后撤销栈不会保留。

### 单独做一次全曲混音

在调音台点「让 AI 混音优化」，写下“让长笛更靠前，低音别盖住底鼓”，再点「开始混音」。这次授权覆盖全曲，试听选区不会限制混音范围。

1. 本地先做分轨审计（`stem_audit`），检查频段重叠，再测量含自然尾音的全曲响度与真峰值。模型接收工程摘要、锁轨信息和计量数据，音频留在本机。
2. 在隔离的候选工程中调整混音。引擎提交前复核锁定范围，要求全曲真峰值严格低于 −0.3 dBTP。
3. 提交成功后，对照变更单检查增益、声像和效果器，切换等响 A/B 和单声道试听。试听[《潮汐来信》原版](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/01_original.mp3)与[等响混音版](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/03_loudness_matched.mp3)，比较主奏位置和空间感。

| 深炭 · 调音台 | 暖纸 · 钢琴卷帘 | 霓虹 · 多轨编排 |
| --- | --- | --- |
| ![增益、声像与共享返回](examples/v023-multistyle-showcase/screenshots/theme-dark-mixer.png) | ![音符与力度编辑](examples/v023-multistyle-showcase/screenshots/theme-eyecare-pianoroll.png) | ![合成器声部编排](examples/v023-multistyle-showcase/screenshots/theme-neon-synthwave.png) |

### 本地渲染与交付

随包提供 FluidR3 GM SoundFont（SF2）。也可在音源库导入自己的 SF2、受支持的 SFZ 或 WAV / FLAC 采样。引擎按音源身份和摘要核对依赖，缺失时可先重连音源，再离线渲染。

| 交付对象 | 在「导出」中选择 |
| --- | --- |
| 听众 | 原生浮点 WAV、24 位 FLAC、320 kbps MP3 或 M4A（AAC，目标 256 kbps） |
| 编曲与混音合作者 | 整曲 MIDI、WAV 分轨，或含选区 MIDI、等长分轨、活跃 Return 输出和清单的 [DAW 交接包](docs/USER_MANUAL.md#daw-交接与分轨) |
| 演奏者 | [MusicXML 3.1](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.musicxml) 或 [A4 PDF 曲谱](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.pdf)，可按轨出谱 |
| 接手工程的人 | 作品资料包，含工程、获准素材、音源依赖清单、主混音、MIDI、曲谱和歌曲简介。第三方音源需另行准备 |

### 长对话的缓存与上下文

桌面**可写聊天**取消了每轮累计输入 Token 的固定上限。「运行记录」继续显示累计输入、工具调用和耗时。单次请求仍受模型上下文窗口和输出上限约束，工具次数与执行时间也有预算。

- **Prompt Cache** 尽量复用稳定的请求前缀。一次官方 `deepseek-flash` 六轨精修回合中，含摘要共输入 634,490 个 Token，其中缓存读取 540,672 个，命中率约 **85.21%**。实际命中率随模型、历史和编辑内容变化。
- **上下文压缩**优先折叠较早的工具结果。空间仍紧张时，再将旧对话整理为偏好与禁忌、已确认的决定、待试听事项，保留近期对话。在线摘要不可用时回退到本地摘录。
- **安全余量**在官方 `deepseek-flash` 请求中按估算输入调整输出额度，额外预留 4,096 个 Token。空间不足时尝试压缩本轮较早的工具结果，仍无法容纳时停止并报告超限。

## 系统架构与目录

一次对话改谱依次经过桌面、Agent Core、集成层和引擎。引擎检查修订后执行写入，工具回传结果，桌面刷新时间线。手动编辑可直接调用本地工程能力。

| 目录 | 职责 |
| --- | --- |
| [music_desktop](music_desktop/) | Electron 工作台，管理模型连接、创作对话、编曲、调音、试听与导出 |
| [music_agent_core](music_agent_core/) | Agent Core，组织意图、编曲计划、锁定范围、工具调用与复核，提供 [20 份官方技能](music_agent_core/skills/) |
| [music_integration](music_integration/) | 桌面采用 v2 的 10 个顶层 MCP 工具，封装引擎协议、MIDI 变换、乐句复核与分轨审计 |
| [music_engine](music_engine/) | 本地 Rust 引擎，管理工程、修订与事务，负责音源合成、DSP、离线渲染和计量 |
| [contracts](contracts/) | 记录引擎、集成层和 Agent 的接口边界、工程格式、音源身份及兼容性约定 |

## 从源码启动

准备 **Node.js 24+ 与 npm、Rust stable 与 Cargo**，以及平台编译工具。多格式转码和参考音频分析需要 FFmpeg、FFprobe。Linux 桌面运行需要图形环境。以下命令在仓库根目录执行，使用 Make，终端工作台和离线回归脚本还需要 Bash。

```sh
make setup
make doctor
make desktop
```

首次准备可能需要联网安装依赖并下载音色。已有[匹配的 FluidR3 GM](docs/PACKAGE_SOURCES.md#随包-fluidr3-gmsf2) 时，可将 `HME_FLUIDR3_GM_SF2` 指向该文件。没有 Make 时可用 `npm run setup`、`npm run doctor` 和 `npm start`。Windows x64 也可用 [PowerShell 准备脚本](scripts/setup.ps1) 安装工具链并启动。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

### 常用命令

| 命令 | 用途 |
| --- | --- |
| `make setup` | 安装或复用三个模块的 npm 依赖，准备音色，构建引擎、集成层和桌面运行资源 |
| `make doctor` | 检查工具链、依赖、音色、解码器、引擎与桌面资源，标明缺失和可选项 |
| `make desktop` 或 `make start` | 准备运行资源，构建并启动 Electron 工作台 |
| `make tui` | 启动终端工作台。可用 `make tui TUI_ARGS=--plain` 指定纯文本界面 |
| `make build` | 复用已安装依赖，构建 Rust 引擎和集成层。直接执行 `make` 也会运行此目标 |
| `make typecheck` | 依次检查集成层、Agent Core 和桌面端的 TypeScript 类型 |
| `make test` | 运行引擎、集成层和 Agent Core 的离线回归 |
| `make test-desktop` | 检查桌面类型、准备运行资源，构建并运行桌面测试 |
| `make package` | 为当前平台打包，输出到 `music_desktop/out/make/` 下 |
| `make help` | 列出 [Makefile](Makefile) 提供的常用入口 |

### 测试与开发

先完成依赖准备，再按改动范围选择检查。修改跨层接口时，对照[共享契约](contracts/README.md)和[架构说明](docs/architecture/TRANSFERABLE_ARCHITECTURE.md)，运行类型检查及相关回归。涉及桌面交互时另跑 `make test-desktop`。无显示器的 Linux 环境可用 Xvfb，具体命令与平台打包依赖见[桌面测试与打包](music_desktop/README.md#测试与打包)。

## 版本与开源许可

桌面应用版本为 **0.2.4**，发布标签为 **v0.2.4**。新工程默认使用 [Schema 2.0](contracts/engine-integration/PROJECT_2.md)，打开 1.0 工程不会自动升级。[桌面编辑接口](contracts/integration-agent/DESKTOP_EDITS.md)保持 `desktop_edit.version = 1`。工程最低应用版本随实际写入的字段变化，详见[兼容性说明](docs/PACKAGE_SOURCES.md#工程兼容性)。

[Rust 引擎](music_engine/Cargo.toml)采用 LGPL-2.1-or-later，FluidR3 GM 采用 [MIT 许可](music_desktop/licenses/FluidR3.txt)，Windows 随包的 FFmpeg 和 FFprobe 采用 GPLv3。仓库根目录未声明统一许可证，各组件的许可和素材来源见[分发说明](docs/PACKAGE_SOURCES.md)。
