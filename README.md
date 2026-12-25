# Master Music

**从编曲和跟唱录音，到人声精修、混音与成品交付。**

在 Windows、macOS 或 Linux 上，聊天和手动编曲共用一份本地工程。无需连接模型就能新建或导入工程、换音色、试听和导出。

[下载安装](#下载与开始) · [图文手册](docs/USER_MANUAL.md) · [v0.3 人声制作](#v03-人声制作) · [十首作品](examples/v024-showcase/README.md) · [系统架构](docs/ARCHITECTURE.md) · [设计哲学](docs/DESIGN_PHILOSOPHY.md)

![桌面工作区与多轨时间线](docs/assets/manual/01-workspace.png)

## 工作流概览

在可折叠的项目侧栏打开、新建和整理项目，搜索或置顶对话，也可从底部打开音色库。宽窗口内可拖动分隔线调整对话与编曲台的宽度，窄窗口可在两者之间切换。

- **起稿**　选「自由直写」或「引导追问」，也可在蓝图弹窗填写已确定的要求，发送前可逐个移除标签。只讨论想法时可独立开启「仅提供建议」。
- **精修**　锁住想保留的声部，逐音调整力度与时值。逐轮保存的写入可在[版本历史](docs/USER_MANUAL.md#曲名与版本历史)按每页 30 条查阅。可在当前工程和选定历史版本之间切换试听，确认回滚时会先保存保护版本。
- **交付**　从居中的导出弹窗生成音频、曲谱或 DAW 交接包。独立曲谱和作品资料包共用排谱规则，自动处理调号、谱号、钢琴双谱表、临时记号与附点、延音。

**混音**　用[分组总线](docs/USER_MANUAL.md#调音台与母带读数)一起调节弦乐，给副歌加大空间，让尾声渐弱。也可以选中重点音轨、加载参考曲，让 AI 先生成候选。[等响对比原版和候选](docs/USER_MANUAL.md#ai-混音预览与撤销)，满意再应用。导出时若真峰值偏高，可一键生成衰减后的[安全副本](docs/USER_MANUAL.md#导出音频曲谱与工程)。

## v0.3 人声制作

- **录制与剪辑**　跟随伴奏录多遍，试听后选一遍入轨，也可流式导入最大 512 MiB 的本地 WAV 或 FLAC。用分层缩放波形检查裁剪、滑移、片段增益和交叉淡化。录音和导入入轨可撤销，原始录音留在本机。见[人声录制与精修](docs/USER_MANUAL.md#人声录制与精修)。
- **修音与混音**　在独立人声编辑器中手调音高和时序，也可让 AI 生成隔离候选，A/B 试听并通过验峰后手动采纳。调音台可抓取底噪、降噪、去齿音，用侧链让伴奏为人声留出空间。AI 纯混音沿用 `mixOnly`，音高由独立修音流程控制。音频分析和处理采用本地经典 DSP，无需本地神经网络。见[人声清理与混音](docs/USER_MANUAL.md#清理人声并与伴奏融合)。
- **交付**　在[多形态成品交付](docs/USER_MANUAL.md#多形态成品交付)中选出完整母带、纯伴奏、插入前干声和含混音效果的湿声人声分轨。全部所选音频通过完整自然尾音的真峰校验（严格低于 −0.3 dBTP）后，与 `manifest.json` 一次发布到新目录。

## 十种风格试听

点曲名看桌面编曲图，点 MP3 打开音频。可以先听《霓虹午夜疾驰》的[初稿](examples/v024-showcase/t09/turn1.mp3)，再听表中的成品，留意鼓组进入副歌前的半拍。

| 作品与截图 | 风格 | 交互 | BPM / 轨数 | 试听 |
| --- | --- | --- | ---: | --- |
| [01 破晓冲刺](examples/v024-showcase/t01/screenshots/arrange.png) | 流行摇滚纯器乐 | 自由直写 direct | 128 / 7 | [MP3](examples/v024-showcase/t01/final.mp3) |
| [02 都市霓虹](examples/v024-showcase/t02/screenshots/arrange.png) | 复古都市电子乐 | 引导追问 guided | 106 / 4 | [MP3](examples/v024-showcase/t02/final.mp3) |
| [03 晴空单车](examples/v024-showcase/t03/screenshots/arrange.png) | 原声室内流行 | 蓝图 7/11 项 | 102 / 5 | [MP3](examples/v024-showcase/t03/final.mp3) |
| [04 雨后晴空](examples/v024-showcase/t04/screenshots/arrange.png) | 轻快器乐 | 直写＋两轮口语精修 | 111 / 6 | [MP3](examples/v024-showcase/t04/turn3_run3.mp3) |
| [05 长安月下](examples/v024-showcase/t05/screenshots/arrange.png) | 新国风纯器乐 | 自由直写 direct | 100 / 8 | [MP3](examples/v024-showcase/t05/final.mp3) |
| [06 冬夜前奏曲](examples/v024-showcase/t06/screenshots/arrange.png) | 浪漫派钢琴独奏 | 蓝图 11/11 项 | 72 / 1 | [MP3](examples/v024-showcase/t06/final.mp3) |
| [07 星港启航](examples/v024-showcase/t07/screenshots/arrange.png) | 科幻管弦电影配乐 | 引导追问 guided | 72 / 12 | [MP3](examples/v024-showcase/t07/final.mp3) |
| [08 午后林荫道](examples/v024-showcase/t08/screenshots/arrange.png) | 轻爵士室内三重奏 / Bossa Nova | 自由直写 direct | 116 / 3 | [MP3](examples/v024-showcase/t08/final.mp3) |
| [09 霓虹午夜疾驰](examples/v024-showcase/t09/screenshots/arrange.png) | 电子舞曲 / Synthwave | 直写＋口语精修 | 124 / 5 | [MP3](examples/v024-showcase/t09/turn2.mp3) |
| [10 山谷木屋](examples/v024-showcase/t10/screenshots/arrange.png) | 原声民谣室内乐 | 直写＋聊天 AI 混音 | 88 / 7 | [MP3](examples/v024-showcase/t10/post_mix.mp3) |

[查看工程、对话与完整参数](examples/v024-showcase/README.md#作品参数) · [三组改前改后对照](examples/v024-showcase/README.md#版本对照) · [说明与边界](examples/v024-showcase/README.md#说明与边界)

## 共享工程与可回滚机制

手动编辑与模型写入使用同一份本地工程。每次写入按工程修订核对，混音候选可先试听再应用。实现与接口见[系统架构](docs/ARCHITECTURE.md)和[共享契约](contracts/README.md)。创作者与程序的职责见[设计哲学](docs/DESIGN_PHILOSOPHY.md)。

## 下载与开始

从 [v0.3.0 发布页][release]下载对应平台的安装包，即可开始录制、精修和混音。下载后请用发布页的 `SHA256SUMS.txt` 核对文件，升级前退出应用并[备份工程](music_desktop/README.md#导入备份与恢复)。

| 系统 | 安装包 | 安装方法 |
| --- | --- | --- |
| Windows 10 / 11 x64 | [Master-Music-0.3.0-win-x64-Setup.exe][windows] | 运行安装向导，从开始菜单启动 |
| macOS Apple Silicon | [Master-Music-0.3.0-macos-arm64.zip][macos] | 解压，将 `Master Music.app` 拖入「应用程序」 |
| Debian / Ubuntu amd64 | [master-music-desktop_0.3.0_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.3.0_amd64.deb` |
| Fedora 43 x86_64 | [master-music-desktop-0.3.0-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.3.0-1.fc43.x86_64.rpm` |

Windows、DEB 和 RPM 安装包未签名，macOS 版没有 Developer ID 签名或公证。请核对[安装包与素材来源](docs/PACKAGE_SOURCES.md)。

[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.3.0
[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.3.0/Master-Music-0.3.0-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.3.0/Master-Music-0.3.0-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.3.0/master-music-desktop_0.3.0_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.3.0/master-music-desktop-0.3.0-1.fc43.x86_64.rpm

1. 在项目侧栏点「新建工程」。可先在编曲台添加乐器轨并手动编辑，也可用「打开工程」导入已有工程的副本。
2. 用 AI 起稿时，在「设置 → 模型连接」填写供应商和模型，测试连接后添加。测试连接和创作可能计费。操作见[连接模型](docs/USER_MANUAL.md#连接模型)。
3. 修改后核对「工程已保存」，再按[交接步骤](docs/USER_MANUAL.md#daw-交接包与分轨)导出。

## 从源码启动

准备 **Node.js 24+ 与 npm、Rust stable 与 Cargo，以及支持 C++17 的平台工具链**。引擎构建脚本 `music_engine/build.rs` 使用 C++17 编译随源码附带的 WORLD，组件采用 Modified BSD 许可证。多格式转码和参考音频分析需要 FFmpeg、FFprobe。Linux 桌面运行需要图形环境。以下命令在仓库根目录执行，使用 Make，终端工作台和离线回归脚本还需要 Bash。

```sh
make setup
make doctor
make desktop
```

首次准备可能需要联网安装依赖并下载音色。已有[匹配的 FluidR3 GM](docs/PACKAGE_SOURCES.md#随包-fluidr3-gmsf2) 时，可将 `HME_FLUIDR3_GM_SF2` 指向该文件。没有 Make 时可用 `npm run setup`、`npm run doctor` 和 `npm start`。Windows x64 也可用 [PowerShell 准备脚本](scripts/setup.ps1) 安装工具链并启动。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

[桌面开发与打包](music_desktop/README.md) · [共享契约](contracts/README.md) · [素材与组件许可](docs/PACKAGE_SOURCES.md) · [全部文档](docs/README.md)
