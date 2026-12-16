# Master Music

Master Music 是本地桌面创作工作台。你可以手动写 MIDI、编曲、混音并离线导出，也可以让模型在同一工程里协作。你在时间线上试听并保留决定权，工程写入由双修订校验、音轨／混音／FX 锁、隔离候选事务、分组撤销和磁盘对账约束。

![Master Music 桌面工作台的创作对话、结果卡和多轨时间线](docs/assets/manual/05-workspace.png)

## 下载与开始

**v0.2.1-beta** 的安装包内版本为 **0.2.1**。以下是预定发布资产，链接在本轮预发行公开后生效。Windows 和 Linux 包未签名，macOS 包未使用 Developer ID 签名，也未公证。下载后请与发布页的 `SHA256SUMS.txt` 核对。

| 平台 | 安装包 | 启动 |
| --- | --- | --- |
| Windows 10/11 x64 | [Master-Music-0.2.1-win-x64-Setup.exe][windows] | 运行安装向导，从开始菜单打开 Master Music |
| macOS Apple Silicon | [Master-Music-0.2.1-macos-arm64.zip][macos] | 解压 ZIP，把应用拖到「应用程序」 |
| Debian / Ubuntu amd64 | [master-music-desktop_0.2.1_amd64.deb][debian] | 在下载目录运行 `sudo apt install ./master-music-desktop_0.2.1_amd64.deb` |
| Fedora 43 x86_64 | [master-music-desktop-0.2.1-1.fc43.x86_64.rpm][fedora] | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.2.1-1.fc43.x86_64.rpm` |

[预发行页][release] · [图文用户手册](docs/USER_MANUAL.md) · [安装包来源](docs/PACKAGE_SOURCES.md)

首次打开可选「打开编曲台」离线手动创作，或点「连接 AI」配置模型。已有 MIDI 可拖入时间线，核对轨道和时间线选项后导入。完成后在结果卡或编曲台试听，从「导出」选择成品、分轨或 DAW 交接包。

## v0.2.1-beta 能力

**工程兼容性**　含软饱和（`saturation`）的工程最低需要 **0.2.1**，即使效果已旁通也一样。0.2.0 会拒绝打开且不覆盖原文件。Schema 1.0 工程显式禁用 `saturation`，可继续按原方式编辑和渲染。

| 场景 | 可用能力 |
| --- | --- |
| 搭建工程 | 管理项目与多个创作任务、导入工程副本、MIDI 逐轨预览与导入、WAV／FLAC 音频片段、钢琴卷帘与力度编辑。新工程使用 Schema 2.0，旧 1.0 工程保留原渲染语义。 |
| 模型协作 | 三步连接向导、模型与推理档位切换、共享代理和文本连接诊断。支持 OpenAI Chat／Responses、Anthropic、Gemini 协议及兼容服务，含自由直写、引导追问、专业蓝图三种创作模式。 |
| 技能与参考 | 20 份官方声明式技能，含 10 份经作品、编配与 MIDI 演绎三层公有领域核验的参考曲风。支持参考音频／MIDI 分析、首拍与和声校准、项目参考技能、贝斯候选 A/B。可选本地 AMT 处理音频。 |
| 编曲与混音 | 声音浏览器、参考曲、调音台共用底部停靠区。轨头可锁定整轨。Schema 2.0 支持共享 Send/Return、侧链和延迟补偿，可在音轨、Return、Master 通道微调 EQ、压缩、软饱和、立体声宽度与限幅。Master 显示 EBU R128 综合 LUFS、LRA 和真峰值 dBTP。 |
| AI 混音优化 | 单次授权检查与混音，不发送音频。候选全曲含尾音真峰值须低于 −0.3 dBTP 才能提交。可按本次混音的历史分组撤销、重做并试听 A/B。 |
| 音源库 | 支持 SF2、SFZ 与由 WAV／FLAC 导入创建的 WavKit。跨任务共享、试听、改名与历史别名，显示 SFZ Opcode 兼容性。可以查看缺失轨、按原内容重连或明确选择替代音色。 |
| 听审与撤销 | 通过合成音盲测并授权后可发起「让 AI 听并优化」。长曲有界取样并标明未听区间，诊断经校验后写入隔离候选，成功提交后可一键撤销。 |
| 长任务与追踪 | 查看 Run Ledger 的时间线、每轮预算与最后安全续跑点。切换创作后后台任务仍可独立停止，支持任务完成通知和白名单脱敏诊断包。 |
| 离线交付 | 试听和渲染留在本机。按小节和轨道子集导出 WAV、便携 MP3、MIDI、分轨音频及同起点的 DAW 交接包。 |

## 执行边界与架构

成本和速度是设计目标。每轮有 token、调用次数与墙钟硬预算，多轨聚合、批处理／PTC 和字节受限技能减少往返和上下文。Rust 本地渲染使用受控暂存，MIDI 直接解析无需音频转录。**26 ms** 是 `迟迟(1).mid` 解析与分析的单样本记录。

确定性覆盖固定混音拓扑与求和次序、可复现 DSP、工程状态转移和幂等回执。**LLM 创意生成是概率性的**，最终效果通过客观校验、人工试听及授权听审迭代。引擎、精简 Agent（含任务记忆与恢复状态）、事务与工具、声明式技能和 Run Ledger 组成[五层可迁移架构](docs/architecture/TRANSFERABLE_ARCHITECTURE.md)。这是可应用于其他生产领域的设计模式，通用 SDK 不在本版交付范围内。

## 从源码启动

Windows 可在仓库根目录用 PowerShell 执行。已有工具链时可直接运行 `npm start`。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

macOS / Linux 需要 Rust stable、Node.js 24+ 和平台构建工具。参考音频分析和 MP3 导出需要 FFmpeg。准备后在仓库根目录启动。

```sh
npm start
```

初次启动会准备依赖与随包音色。已有音色可通过 `HME_FLUIDR3_GM_SF2` 指定。用 `npm run doctor` 检查环境，开发与打包命令见[桌面开发指南](music_desktop/README.md)。

## 许可与项目资料

- Rust 引擎使用 LGPL-2.1-or-later。Windows 安装包中的 FFmpeg／FFprobe 独立随包分发，使用 GPLv3。默认 FluidR3 GM SF2 使用 MIT 许可，打包时同时校验音源的 SHA-256 和对应许可文本。公有领域参考技能只分发汇总统计和原创写作建议，核验清单含作品、编配、MIDI 演绎三层。详见[安装包与素材来源](docs/PACKAGE_SOURCES.md)。
- SF3 延至 v0.2.x 第二阶段，DLS、VST、LV2 也在当前支持范围之外。
- [文档索引](docs/README.md) · [共享契约](contracts/README.md) · [十首跨风格实测](examples/guided-10songs-benchmark/README.md) · [《敲门》创作实录](examples/knock-fate-showcase/README.md)

[windows]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.1-beta/Master-Music-0.2.1-win-x64-Setup.exe
[macos]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.1-beta/Master-Music-0.2.1-macos-arm64.zip
[debian]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.1-beta/master-music-desktop_0.2.1_amd64.deb
[fedora]: https://github.com/MasterMind-source/master_music/releases/download/v0.2.1-beta/master-music-desktop-0.2.1-1.fc43.x86_64.rpm
[release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.2.1-beta
