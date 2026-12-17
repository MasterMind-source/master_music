# Master Music

Master Music 是本地优先的桌面音乐创作工作台。从一段旋律到能交给乐手或后期的分轨，你可以在同一个工程里写 MIDI、编排音频、混音、试听和离线导出。**手动创作无需连接模型。** 想和 AI 合作时，选中要改的轨道和小节，把想保留的声部锁住，再从时间线听修改结果。

[下载与开始](#下载与开始) · [混音工作台](#混音工作台) · [图文手册](docs/USER_MANUAL.md) · [从源码启动](#从源码启动)

![《雾港晨光》八小节草稿，左侧对话与试听结果卡，右侧为钢琴、弦乐、贝斯和钟琴的时间线](docs/assets/manual/05-workspace.png)

## 下载与开始

[预发行页][release]和下表对应 **v0.2.2-beta**（包版本 **0.2.2**）。请在发布页核对资产是否已公开，下载后用 `SHA256SUMS.txt` 核对安装包。Windows 和 Linux 包未签名，macOS 包未使用 Developer ID 签名，也未公证。

显式写入 Input Trim 或压缩器 `blend` 的工程[最低需要 0.2.2](docs/PACKAGE_SOURCES.md#工程兼容性)。

| 平台 | 安装包 | 启动 |
| --- | --- | --- |
| Windows 10/11 x64 | [Master-Music-0.2.2-win-x64-Setup.exe][windows] | 运行安装向导，从开始菜单打开 Master Music |
| macOS Apple Silicon | [Master-Music-0.2.2-macos-arm64.zip][macos] | 解压 ZIP，把应用拖到「应用程序」 |
| Debian / Ubuntu amd64 | [master-music-desktop_0.2.2_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.2.2_amd64.deb` |
| Fedora 43 x86_64 | [master-music-desktop-0.2.2-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.2.2-1.fc43.x86_64.rpm` |

第一次打开，选「打开编曲台」即可开始。要用对话起稿，选「连接 AI」，按[模型向导](docs/USER_MANUAL.md#2-连接模型与排查网络)设置提供商。发送前核对模型，所选服务会收到对话、工程摘要和相关工具结果。

## 做完一段八小节的编曲

1. **写下主题。** 点「＋ 音轨」选钢琴，横拖画出片段，双击进入钢琴卷帘，调整音高、时值和力度。已有 MIDI 可拖到时间线，先预览轨道、速度和拍号。录好的 WAV 或 FLAC 用「导入采样」加入。
2. **补齐声部。** 让贝斯落在重拍，弦乐托住长音，钟琴只在句尾回应。想用对话试另一个版本，可以选中目标轨和小节，说“把这两小节的贝斯改得更疏，保留第一拍的根音”。只讨论配器时选「仅提供建议」。
3. **循环听接缝。** 设好起止小节，交替听「仅选中轨」和「全曲」。在「参考曲」里可分析本地 MIDI 或音频。用音频作参考时，可校准首拍并核对和弦。想比较两种低音走向，可用[重编贝斯](music_desktop/README.md)先听候选，满意后再应用。

可在[音源库](docs/USER_MANUAL.md#5-音源库改名与缺失音源)试听 SF2、SFZ 和 WavKit，或从[20 份官方技能](docs/USER_MANUAL.md#技能与参考曲)中选择编曲、演奏或混音指导。图中的《雾港晨光》来自离线演示。

## 混音工作台

打开「调音台」，先定各轨的远近，再听它们叠在一起的效果。比如钟琴盖住钢琴时，可以先收一点钟琴的 **Trim**，再逐步加混响发送。要一起收小这些声部的混响，就调 **Return** 的增益。

![钟琴通道的输入 Trim、6 段 EQ 和两路发送，钢琴轨内锁、共享返回及 Master 推子后的限幅器](docs/assets/manual/07-arranger-mixer.png)

| 想听清什么 | 在通道条上怎么做 |
| --- | --- |
| 输入和输出差在哪里 | Input Trim 调进入效果链的电平，增益推子调处理后的电平。通道条按信号流排列。用「+ FX」添加效果，用 ↑↓ 上下移动，点「旁通」对比，点 × 删除。Limiter 固定在推子后、链尾。 |
| 两件乐器是否挤在一起 | 调 6 段 EQ 的频率、增益和 Q，按工程采样率计算的只读 SVG 频响曲线随滑块更新。用 Compressor 的湿声比例 `blend` 做并行压缩，也可选另一轨作侧链源。 |
| 尾音会不会盖住下一句 | 用 Delay 的高通和低通收窄回声频段。点音符时值，按起始小节 BPM 一键换算为固定毫秒。用 Return 声像安排位置，点 M 静音整个返回通道作比较。 |
| 强拍有没有余量 | 试听后看通道下方的离线 Peak、LUFS、GR 迷你读数。Master 另列综合响度、响度范围和真峰值。看清测量范围，横线表示没有相应读数。 |

[调音台操作](docs/USER_MANUAL.md#调音台与母带计量) · [效果器参数与软饱和示例](docs/USER_MANUAL.md#效果器与信号流)

### 让 AI 试一版混音

在轨头或通道条点「锁」保护整条音轨。点「让 AI 混音优化」，写下目标，例如“保留钢琴主题，让钟琴回应轻一点”。本机先做客观预审计，把工程摘要、分轨读数和母带计量发给当前模型，**不发送音频**。模型只能在隔离候选中调整混音，不能通过共享返回或主输出绕过锁轨。引擎检查全曲和完整自然尾音，真峰值必须满足 `< -0.3 dBTP` 才能提交。

![AI 混音结果展开了模型说明、宿主变更单和两版母带读数，B 版等响试听已暂停，播放条可切换 Mono](docs/assets/manual/07b-mix-ab.png)

- **核对改动。** 模型说明解释调整理由。具体改了哪些通道、从多少调到多少，以宿主对照前后工程生成的变更单为准。
- **比较两版。** 提交后，工程已经切到 B 版。用短期等响 A/B 试听同一乐句，播放器只衰减较响的一版。点「单声道检查 (Mono)」听离线 `(L+R)/2` 副本，留意旋律或低频有没有变弱。试听不写工程，已提交的混音可单独[整组撤销或重做](docs/USER_MANUAL.md#试听和撤销)。
- **需要模型听音频时**，使用独立的[让 AI 听并优化](docs/USER_MANUAL.md#6-让-ai-听并优化)，通过听辨测试后再核对发送范围并授权。

## 导出与交接

退出 A/B，回到当前工程，检查独奏、静音和起止小节。用 WAV 留存混音，用 MP3 分享试听。要继续编辑音符，可导出整曲 MIDI。交给后期时，选「导出 DAW 交接包」，把包里的 MIDI 和 WAV 分轨放在同一起点，按交接清单核对轨名和范围。

[DAW 交接实例](docs/benchmarks/daw-handoff-2026-12-12.md) · [工程备份与恢复](music_desktop/README.md#导入备份与恢复) · [常见问题](docs/USER_MANUAL.md#8-常见问题)

## 从源码启动

在仓库根目录操作。Windows 10/11 x64 可用 PowerShell 准备工具链并启动。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

macOS、Linux 或已有工具链的 Windows 需要 Rust stable、Node.js 24+ 和平台构建工具。参考音频分析和 MP3 导出需要 FFmpeg。

```sh
npm start
```

首次启动会准备依赖、本地引擎和默认音色，可能需要联网。已有 FluidR3 GM 时可用 `HME_FLUIDR3_GM_SF2` 指定文件。用 `npm run doctor` 检查环境。构建、测试和打包见[桌面开发指南](music_desktop/README.md)。

## 项目与素材

- [安装包与素材来源](docs/PACKAGE_SOURCES.md)列出 Rust 引擎（LGPL-2.1-or-later）、Windows 随包 FFmpeg 和 FFprobe（GPLv3）、FluidR3 GM（MIT）的来源与校验方式。10 份公有领域参考曲风技能只分发汇总统计与原创写作建议。
- [《敲门》创作实录](examples/knock-fate-showcase/README.md) · [十首跨风格实测](examples/guided-10songs-benchmark/README.md)
- [文档索引](docs/README.md) · [共享契约](contracts/README.md) · [五层架构与可复现性边界](docs/architecture/TRANSFERABLE_ARCHITECTURE.md)

[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/Master-Music-0.2.2-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/Master-Music-0.2.2-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/master-music-desktop_0.2.2_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.2-beta/master-music-desktop-0.2.2-1.fc43.x86_64.rpm
[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.2.2-beta
