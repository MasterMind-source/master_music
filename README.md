# Master Music

**在同一份本地工程里编曲、录音、精修、混音和交付。**

Master Music v0.4.0 适用于 Windows、macOS 和 Linux。手动编辑、试听和导出可离线使用，连接模型后可在对话中起稿并推进制作。

[下载安装](#下载与开始) · [图文手册](docs/USER_MANUAL.md) · [十首作品](examples/v024-showcase/README.md) · [系统架构](docs/ARCHITECTURE.md) · [设计哲学](docs/DESIGN_PHILOSOPHY.md) · [English](#english)

![桌面工作区与多轨时间线](docs/assets/manual/01-workspace.png)

## v0.4.0 工作流

- **组织作品与对话**　在侧栏按分组整理作品，为同一作品建立多条命名对话。对话共享工程及修订历史，各自保存聊天记录、草稿和待发送队列。删除分组会把作品移回默认分组，删除对话会保留工程，永久删除作品才会移除工程及全部对话。需要制作另一版时可派生独立作品。外置盘离线时，其他作品仍可使用，重新连接后可重试。[管理作品与对话](docs/USER_MANUAL.md#管理作品与对话)
- **长对话与安全续作**　接近上下文上限时，应用可折叠较早的工具结果并保留完整工具声明。受保护的创作中断后，可先核对磁盘上的工程与修订，再到新对话继续未完成的部分。原对话的续作权随新对话的发布一并封存。[核盘续作](docs/USER_MANUAL.md#核盘续作)
- **在对话中推进制作**　在「自由创作」「引导追问」「仅建议」中选择本轮方式。展开能力目录将示例填入草稿，发送前查看参考、曲风、待选录音、音源和候选状态。通过一次性确认卡读取参考、保存当前预览、融合已学曲风或锁住主旋律重编伴奏。自定义曲风可以结合曲式、和声、伴奏织体、音色与混音五层配方。[自然语言操作与确认](docs/USER_MANUAL.md#自然语言操作与确认)
- **试听、采纳与交付**　隔离混音以 `mixOnly` 生成候选，支持等响 A/B。人声可手动精修，也可咨询修音、直接请求隔离试听，或先确认再生成候选。采纳后可导出完整母带、纯伴奏、插入前干声与含混音效果的湿声。四形态交付会检查每份所选音频及完整自然尾音，真峰必须严格低于 −0.3 dBTP。[多形态成品交付](docs/USER_MANUAL.md#多形态成品交付)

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

## 下载与开始

发布后可从 [v0.4.0 发布页][release]下载对应平台的安装包。用发布页的 `SHA256SUMS.txt` 核对文件，升级前退出应用并备份工程。[备份与恢复](music_desktop/README.md#导入备份与恢复)

| 系统 | 安装包 | 安装方法 |
| --- | --- | --- |
| Windows 10 / 11 x64 | [Master-Music-0.4.0-win-x64-Setup.exe][windows] | 运行安装向导，从开始菜单启动 |
| macOS Apple Silicon | [Master-Music-0.4.0-macos-arm64.zip][macos] | 解压，将 `Master Music.app` 拖入「应用程序」 |
| Debian / Ubuntu amd64 | [master-music-desktop_0.4.0_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.4.0_amd64.deb` |
| Fedora 43 x86_64 | [master-music-desktop-0.4.0-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.4.0-1.fc43.x86_64.rpm` |

Windows、DEB 和 RPM 安装包未签名，macOS 版没有 Developer ID 签名或公证。请核对[安装包与素材来源](docs/PACKAGE_SOURCES.md)。

[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.4.0
[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.4.0/Master-Music-0.4.0-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.4.0/Master-Music-0.4.0-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.4.0/master-music-desktop_0.4.0_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.4.0/master-music-desktop-0.4.0-1.fc43.x86_64.rpm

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

## English

Master Music is a local desktop workstation for arranging, recording, vocal tuning, mixing, and export on Windows, macOS, and Linux. Manual editing, playback, and export work offline.

- Organize projects into groups and give each project multiple named conversations. Conversations share the saved arrangement and revision history, with separate chat histories, drafts, and send queues. After an interrupted session, verify the project on disk and continue in a new conversation.
- Choose Free Create, Guided, or Advice Only. The collapsible capability catalog offers editable prompts, while live indicators show the assets and candidates available in the project. Single-use confirmation cards cover reference previews and saving, style blending and melody-preserving rearrangement, isolated mix and vocal tuning candidates, and vocal delivery.
- Compare mix candidates at matched loudness and audition vocal tuning before applying it. Export the full mix, instrumental mix, dry vocals, and wet vocals with natural tails and true peaks strictly below −0.3 dBTP.

[Installation](#下载与开始) · [Illustrated user guide](docs/USER_MANUAL.md) · [Architecture](docs/ARCHITECTURE.md)
