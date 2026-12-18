<h1 align="center">Master Music</h1>
<p align="center"><strong>在同一个本地工程里，和 AI 写歌，亲手改谱，把分轨带进 DAW。</strong></p>
<p align="center">
  <code>Windows · macOS · Linux</code>　<code>离线编曲</code>　<code>20 份技能</code>　<code>Rust 音频引擎</code>
</p>
<p align="center">
  <a href="#下载与开始">下载安装</a> ·
  <a href="docs/TUTORIAL.md">六章实战</a> ·
  <a href="docs/USER_MANUAL.md">图文手册</a> ·
  <a href="examples/v023-multistyle-showcase/SHOWCASE_REPORT.md">试听与实测</a>
</p>
<p align="center">
  <img src="examples/v023-multistyle-showcase/screenshots/theme-light-workbench.png" width="100%" alt="创作对话与多轨时间线并排，直接检查每一段写入的声部">
</p>

| 黑白极简 · 编排 | 夜间深炭 · 调音台 | 护眼暖纸 · 钢琴卷帘 | 霓虹暗色 · 合成器 |
|:---:|:---:|:---:|:---:|
| ![极简](examples/v023-multistyle-showcase/screenshots/theme-light-workbench.png) | ![深炭](examples/v023-multistyle-showcase/screenshots/theme-dark-mixer.png) | ![暖纸](examples/v023-multistyle-showcase/screenshots/theme-eyecare-pianoroll.png) | ![霓虹](examples/v023-multistyle-showcase/screenshots/theme-neon-synthwave.png) |

## 从创作对话到本地工程

Master Music 是一台可离线使用的桌面编曲工作站。你可以从一段 MIDI、一个动机或一句描述开始。每次写入都落在可编辑的轨道上。想保留主旋律、只重写副歌的贝斯时，先锁轨，再指定小节，听完还能撤销。

### 四层架构与数据流

| 层 | 职责 | 交给下一步的内容 |
| --- | --- | --- |
| [music_engine](music_engine/) | Rust 引擎，LGPL-2.1-or-later。管理工程修订、锁和事务，执行合成、效果、渲染与计量 | 可重开的工程、音频与操作回执 |
| [music_integration](music_integration/) | 用 10 个 MCP 工具封装引擎协议、MIDI 读写与客观审计 | 结构化工具输入、测量结果和错误信息 |
| [music_agent_core](music_agent_core/) | 20 份内置技能配合确定性工作流，组织模型调用、选区、复核和恢复 | 有范围的编辑请求、进度和复核记录 |
| [music_desktop](music_desktop/) | Electron 工作台用严格 CSP、隔离渲染进程和受限 IPC 连接对话、编曲与播放器 | 用户确认的操作、可试听的结果与交付文件 |

**一次改写**从桌面选区出发，经 Agent 和 MCP 到引擎。引擎核对修订与锁定范围后写入，回执和新时间线沿原路返回。手动编辑和导出可直接走本地工具链。模型参与创作时，所选服务会收到对话、工程摘要及相关工具结果。发送音频听审需要单独授权。

## 核心能力

| 想做什么 | 从哪里开始 |
| --- | --- |
| 不配模型先听一首 | 打开离线示例《潮汐来信》，在独立副本里试听 8 轨、20 小节。顶栏四套主题即时切换，记住选择，下一次启动首帧直接使用上次配色，避免闪屏。 |
| 从旋律发展到整曲 | 用自由直写、引导追问或专业蓝图起稿。多轨编排与钢琴卷帘可改音高、长度、力度。安全导入本地 WAV、FLAC、MP3、OGG、M4A、AIFF 采样。 |
| 控制层次与空间 | 在调音台调 Trim、推子、声像、FX 和共享 Return。锁轨冲突提示指出受影响的通路。AI 混音先测量，再交付变更单，支持等响 A/B 与 Mono 检查。 |
| 交给听众与合作者 | 导出 WAV、FLAC、MP3、M4A，或交接 MIDI、等长 WAV 分轨和 Return。生成 MusicXML 3.1、A4 PDF、Markdown 歌曲简介，按白名单打包工程与依赖清单。 |

## 多风格创作与混音实测

**8 个场景，10 次入选运行。** DeepSeek（`deepseek-flash`）完成 8 题，GPT-6.3-Astra 另做 06、08 两题。点击曲名试听 MP3，将快照另存为独立目录中的 `project.mproj.json`，用「打开工程」选择该目录导入副本。全部只用内置 FluidR3 GM。每道对照题每个模型仅取一次成品，不能据此给模型排名。

| 场景 | MP3 试听 | 模型 | 用户轮次 | 轨 / 小节 | 音符 | LUFS | dBTP | 快照 |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| [01](examples/v023-multistyle-showcase/01-minimal-piano-deepseek/run-summary.json) 极简钢琴 | [晨窗](examples/v023-multistyle-showcase/01-minimal-piano-deepseek/preview.mp3) | DeepSeek | 1 | 1 / 16 | 64 | -33.78 | -20.23 | [工程](examples/v023-multistyle-showcase/01-minimal-piano-deepseek/project.mproj.json) |
| [02](examples/v023-multistyle-showcase/02-lofi-hiphop-deepseek/run-summary.json) Lo-Fi Hip-Hop | [末班雨](examples/v023-multistyle-showcase/02-lofi-hiphop-deepseek/preview.mp3) | DeepSeek | 1 | 4 / 16 | 419 | -23.62 | -6.67 | [工程](examples/v023-multistyle-showcase/02-lofi-hiphop-deepseek/project.mproj.json) |
| [03](examples/v023-multistyle-showcase/03-synthwave-8bit-deepseek/run-summary.json) Synthwave × 8-bit | [像素夜航](examples/v023-multistyle-showcase/03-synthwave-8bit-deepseek/preview.mp3) | DeepSeek | 1 | 3 / 16 | 445 | -25.92 | -12.71 | [工程](examples/v023-multistyle-showcase/03-synthwave-8bit-deepseek/project.mproj.json) |
| [04](examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/run-summary.json) 中国风流行 | [渡口春迟](examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/preview.mp3) | DeepSeek | 4 | 6 / 16 | 447 | -20.99 | -7.39 | [工程](examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/project.mproj.json) |
| [05](examples/v023-multistyle-showcase/05-jazz-bossa-deepseek/run-summary.json) 爵士 Bossa Nova | [海盐咖啡](examples/v023-multistyle-showcase/05-jazz-bossa-deepseek/preview.mp3) | DeepSeek | 4 | 5 / 16 | 744 | -22.43 | -10.33 | [工程](examples/v023-multistyle-showcase/05-jazz-bossa-deepseek/project.mproj.json) |
| [06A](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/run-summary.json) 史诗管弦 | [破晓之门](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/preview.mp3) | DeepSeek | 4 | 6 / 16 | 436 | -15.83 | -3.30 | [工程](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/project.mproj.json) |
| [06B](examples/v023-multistyle-showcase/06b-epic-orchestral-astra/run-summary.json) 史诗管弦 | [破晓之门](examples/v023-multistyle-showcase/06b-epic-orchestral-astra/preview.mp3) | Astra | 4 | 6 / 16 | 253 | -33.41 | -18.61 | [工程](examples/v023-multistyle-showcase/06b-epic-orchestral-astra/project.mproj.json) |
| [07](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/run-summary.json) 流行摇滚改写 | [沿海公路](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/preview.mp3) | DeepSeek | 2 | 4 / 16 | 628 | -22.42 | -9.22 | [工程](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/project.mproj.json) |
| [08A](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/run-summary.json) 客观混音 | [潮汐来信](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/02_mixed.mp3) | DeepSeek | 2 | 8 / 20 | 636 | -16.20 | -3.49 | [工程](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/project.mproj.json) |
| [08B](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/run-summary.json) 客观混音 | [潮汐来信](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/02_mixed.mp3) | Astra | 2 | 8 / 20 | 636 | -18.64 | -5.85 | [工程](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/project.mproj.json) |

01–06 取引擎读数，07 复测改写版 WAV，08 使用 MP3 解码后共同的前 44.444437 秒。不同计量窗口的数值不宜横向排序。含重试共记录 20 条尝试、108 次请求，含输入超限和流式中断。详见[逐轮记录与测量方法](examples/v023-multistyle-showcase/SHOWCASE_REPORT.md)。

### 三组值得切换着听的片段

- **06 · 同一段破晓**　两版都是 96 BPM。先调平音量，再听长笛与圆号的衔接，以及双簧管版本留下的空隙。两版 LRA 分别为 17.32 和 16.34 LU。
- **07 · 让副歌动起来**　从[改写前](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/before.mp3)切到[改写后](examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/preview.mp3)，第 9–16 小节吉他弱拍扫弦从 0 增至 32 次，主旋律和鼓组内容均无变化。
- **08 · 先消除响度偏差**　[原版 A](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/01_original.mp3) → [等响 A](examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/03_loudness_matched.mp3) 相差 0.00 LU，[原版 B](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/01_original.mp3) → [等响 B](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/03_loudness_matched.mp3) 相差 0.01 LU。两次追问都保留了锁定的长笛及路由。还可对照[上一版《未寄的潮声》混音实验](examples/v022-mix-showcase/EVAL_SUMMARY.md)。

| 听各轨送进共享空间 | 选择交付格式 | 查看 A4 谱面 |
|:---:|:---:|:---:|
| ![深炭调音台](examples/v023-multistyle-showcase/screenshots/theme-dark-mixer.png) | ![新版导出面板](examples/v023-multistyle-showcase/screenshots/export-dialog-v023.png) | <img src="examples/v023-multistyle-showcase/screenshots/score-pdf-preview.png" alt="潮汐来信谱面首页" width="160"> |

| 精选交付 | 音频 | 曲谱 | 随附资料 |
| --- | --- | --- | --- |
| 06A 破晓之门 | [MP3](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/delivery/export_320k.mp3) · [M4A](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/delivery/export.m4a) | [MusicXML](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/delivery/score.musicxml) · [PDF 6 页](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/delivery/score.pdf) | [歌曲简介](examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/delivery/歌曲简介.md) |
| 08B 潮汐来信 | [MP3](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/export_320k.mp3) · [M4A](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/export.m4a) | [MusicXML](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.musicxml) · [PDF 10 页](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.pdf) | [歌曲简介](examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/歌曲简介.md) |

<a id="下载与安装"></a>

## 下载与开始

[预发行页][release]和下表对应 **v0.2.3-beta**（包版本 **0.2.3**）。下载后建议使用发布页附带的 `SHA256SUMS.txt` 核对文件完整性。

| 平台 | 架构 | 安装包 | 安装与启动 |
| --- | --- | --- | --- |
| **Windows 10 / 11** | x64 | [Master-Music-0.2.3-win-x64-Setup.exe][windows] | 运行安装向导，完成后从开始菜单打开 **Master Music** |
| **macOS** | Apple Silicon (`arm64`) | [Master-Music-0.2.3-macos-arm64.zip][macos] | 解压 ZIP，将 `Master Music.app` 拖入「应用程序」 |
| **Debian / Ubuntu** | `amd64` | [master-music-desktop_0.2.3_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.2.3_amd64.deb` |
| **Fedora 43** | `x86_64` | [master-music-desktop-0.2.3-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.2.3-1.fc43.x86_64.rpm` |

> 预发行包公开后，上表下载链接生效。也可以[从源码启动](#从源码启动)。

测试包可能触发系统签名或公证提示。请核对来源和 SHA-256，升级前退出应用并[备份工程](music_desktop/README.md#导入备份与恢复)。安装后可直接打开编曲台，或点「连接 AI」[配置模型](docs/USER_MANUAL.md#2-连接模型与排查网络)。

[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.3-beta/Master-Music-0.2.3-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.3-beta/Master-Music-0.2.3-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.3-beta/master-music-desktop_0.2.3_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.3-beta/master-music-desktop-0.2.3-1.fc43.x86_64.rpm
[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.2.3-beta

## 从源码启动

准备 Node.js 24+、Rust stable（含 Cargo）、FFmpeg 与 FFprobe。在仓库根目录执行，首次准备依赖和 FluidR3 GM 可能需要联网。已有音色可将 `HME_FLUIDR3_GM_SF2` 指向[匹配的 SF2](docs/PACKAGE_SOURCES.md#随包-fluidr3-gmsf2)。

**Linux / macOS**　安装平台编译工具和上述依赖后运行。Linux 需要图形桌面，macOS 可用 Xcode 命令行工具。

```sh
npm run setup
npm start
```

**Windows 10 / 11 x64**　在 PowerShell 中运行工具链准备与启动脚本。已有完整工具链也可使用上面的 npm 命令。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

后续启动用 `npm start`，环境排查用 `npm run doctor`。打包与平台验收见[桌面开发指南](music_desktop/README.md)。

## 实战教程与文档

- [六章实战教程](docs/TUTORIAL.md) · [16 图用户手册](docs/USER_MANUAL.md) · [文档索引](docs/README.md)
- [共享契约](contracts/README.md) · [可迁移架构与恢复边界](docs/architecture/TRANSFERABLE_ARCHITECTURE.md)
- [《敲门》创作实录](examples/knock-fate-showcase/README.md) · [十首跨风格实测](examples/guided-10songs-benchmark/README.md) · [DAW 交接实例](docs/benchmarks/daw-handoff-2026-12-12.md)

## 开源许可与素材

[Rust Lite 引擎](music_engine/Cargo.toml)采用 LGPL-2.1-or-later。FluidR3 GM 采用 [MIT 许可](music_desktop/licenses/FluidR3.txt)，Windows 随包的 FFmpeg 与 FFprobe 采用 GPLv3。各组件和参考曲风的来源、摘要及分发范围见[安装包与素材来源](docs/PACKAGE_SOURCES.md)。
