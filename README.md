# Master Music

Master Music 是本地音乐创作工作台。你可以在桌面时间线上编写 MIDI、裁剪音频，也可以在终端分析参考曲、重编伴奏，最后导出 WAV、MIDI 或分轨。手动编曲、渲染和本地斜杠命令都可以离线使用。自然语言对话需要接入模型服务。

## 从源码开始

在仓库根目录执行下列命令。准备 Rust stable、Node.js 24 和 npm。以下示例使用 Linux 和 Make。桌面渲染需要 FluidR3 GM SoundFont，参考曲分析用到 ffmpeg 和 ffprobe。

```sh
npm --prefix music_integration ci
npm --prefix music_agent_core ci
make build
```

**打开桌面工作台**。安装桌面依赖并启动。若音色文件不在默认的 `/usr/share/soundfonts/FluidR3_GM.sf2`，请先将 `HME_FLUIDR3_GM_SF2` 设为该文件的绝对路径。

```sh
npm --prefix music_desktop ci
npm --prefix music_desktop start
```

在「编曲台」点「添加第一条音轨」，选一个钢琴音色。在轨道上拖出片段，双击进入钢琴卷帘写音，然后选定小节试听。桌面开发版自带构建 Pi 工作进程的脚本。模型配置、工程备份和各平台的打包说明见[桌面使用指南](music_desktop/README.md)。

**启动终端工作台**。原生 Pi 界面需要隔离的 Pi v1.7.0 运行时。仓库不分发上游源码快照。若本地已有 `music_agent_core/reference/pi/` 只读快照，可先在 `music_agent_core` 下运行 `bash scripts/build.sh`。来源和固定提交见[Pi 基线记录](music_agent_core/docs/experiments/A00_pi_source_baseline.md)。

```sh
make doctor
make tui TUI_ARGS="--task demo-01 --audio-dir /path/to/your/music"
```

终端接入真实模型时可追加 `--ww-env /path/to/ww.env`。请将凭据放在仓库外。

## 创作与参考曲工作流

| 想做什么 | 入口 |
| --- | --- |
| 手动编曲或与 AI 合作 | 在同一桌面工程内编排音轨、片段和音符，或用对话工具修改工程。编辑按修订号提交，支持会话内撤销和重做。 |
| 从参考曲提取素材 | 用 `/read` 检查节拍、和弦与段落，`/read fix` 校准，`/imitate last` 试听提取结果。详见[参考曲工作流](contracts/integration-agent/V39_reference_workflow.md)。 |
| 重编已有伴奏 | 确认源曲骨架后，用 `/restyle` 选择目标曲风，或用 `/fuse` 指定分层配方。支持国风、电子、摇滚、爵士、轻管弦、华语抒情等风格。见[编曲与响度校准](contracts/integration-agent/V40_learned_arrangement_balance.md)。 |
| 扒谱与选音色 | `/transcribe` 提供确定性草稿，也可接入本地 Basic Pitch、Demucs。可浏览[开放音色索引](contracts/sound-registry/open_sound_index.json)，确认许可和下载信息后再安装。 |

## 仓库导航

| 模块 | 职责 |
| --- | --- |
| [Desktop](music_desktop/README.md) | Electron 桌面客户端，提供多轨时间线、钢琴卷帘、试听和模型对话。 |
| [Agent Core](music_agent_core/README.md) | 终端工作台、任务记忆、创作决策以及桌面和终端共用的工程会话。 |
| [Integration](music_integration/README.md) | 通过 stdio MCP 提供音频分析、曲式、声部编写、混音校准与检查点。工作台使用 V2 的十个顶层工具。 |
| [Engine](music_engine/README.md) | Rust Lite 引擎，持有真实工程状态，处理 MIDI 与音频，使用 SF2、WavKit 或 SFZ 离线渲染。 |

当前编曲功能基线为 V4.4。桌面编辑扩展处于开发阶段，其[片段与事务契约](contracts/integration-agent/DESKTOP_EDITS.md)尚未冻结。

## 开发验证

| 命令 | 覆盖范围与前置条件 |
| --- | --- |
| `make typecheck` | 检查 Integration 和 Agent Core 的 TypeScript 类型。 |
| `make test` | 运行 Rust、Integration 和 Agent Core 离线回归。需要已构建的 Lite release、隔离 Pi 和测试音色，可通过 `HME_TEST_SF2` 指定 GM 文件。 |
| `make test-desktop` | 检查桌面类型、准备运行资源并测试桌面窗口与真实工程。先完成桌面依赖安装和 `make build`。无图形会话的 Linux 需要 Xvfb 和 xauth。 |

[日常使用手册](docs/DAILY_USAGE_GUIDE.md) · [设计文档](docs/README.md) · [跨层接口与契约](contracts/README.md)
