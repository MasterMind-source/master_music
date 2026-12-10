# MASTER_MUSIC

MASTER_MUSIC 是用于音乐创作与参考曲分析的本地工作台。当前功能基线为 **V4.4**。可以从零编曲，也可以从参考音频提取曲式、和声与伴奏素材，对已有工程重新编曲、试听和导出。

## 三层架构

| 模块 | 负责的工作 |
| --- | --- |
| [Agent Core](music_agent_core/README.md) | 终端工作台、任务记忆、创作决策、试听与音色包安装。工作台通过 stdio MCP 使用 V2 的 10 个顶层工具。 |
| [Integration](music_integration/README.md) | 音频阅读与扒谱、参考素材库、风格与曲式、各声部的编写、混音校准和检查点。独立启动 MCP Server 时默认使用兼容工具集。 |
| [Engine](music_engine/README.md) | Rust Lite 引擎，通过 JSONL 管理工程、音轨和 MIDI 事件，支持 SF2、WavKit、SFZ 音色以及 WAV、MIDI 和分轨导出。 |

## V4.4 工作流

- **学习参考曲**。用 `/read` 检查节拍、和弦与段落，必要时执行 `/read fix`，再用 `/imitate last` 预览提取结果。保存后可复用曲式和伴奏型。详见[参考曲契约](contracts/integration-agent/V39_reference_workflow.md)。
- **重编已有工程**。`/restyle` 按目标风格重编伴奏，`/fuse` 接受分层配方。两者都要求确认源曲骨架，可从参考分轨校准声部响度并通过检查点恢复。详见[编曲与响度契约](contracts/integration-agent/V40_learned_arrangement_balance.md)。
- **选择曲风与音色**。内置风格包括国风、电子、摇滚、爵士、轻管弦和华语抒情。`mandopop_ballad` 配有明亮钢琴伴奏预设。工作台支持查看[开放音色索引](contracts/sound-registry/open_sound_index.json)，预览许可和下载信息后再确认安装。
- **导出扒谱草稿**。`/transcribe` 支持内置确定性草稿和可选的本地 Basic Pitch、Demucs 模型。权重挂载与命令示例见[日常使用手册](docs/DAILY_USAGE_GUIDE.md)。

## 本地启动

在项目根目录执行，准备 Rust 工具链、Node.js 24、npm 和 ffmpeg。渲染和测试需要 GM SoundFont（例如 FluidR3 GM）。

```bash
npm --prefix music_integration ci
npm --prefix music_agent_core ci
make build
make doctor
```

原生 Pi 界面需要隔离运行时。如果已有只读的 Pi v1.7.0 源码快照 `music_agent_core/reference/pi/`，但没有构建产物，可在 `music_agent_core` 下执行 `bash scripts/build.sh`。仓库不分发该快照，固定提交与来源见[Pi 基线记录](music_agent_core/docs/experiments/A00_pi_source_baseline.md)。

```bash
make tui TUI_ARGS="--task demo-01 --audio-dir /path/to/your/music"
```

如需使用真实模型，再追加 `--ww-env /path/to/ww.env`。`make typecheck` 检查两个 TypeScript 项目，`make test` 使用现有的 Lite release 二进制和隔离 Pi 构建运行三层离线回归。Rust 和 Integration 音色测试可通过 `HME_TEST_SF2` 指定 GM SoundFont。历史 Wave 0 对比脚本另需本地基准文件。

[设计文档索引](docs/README.md) · [跨层接口与契约](contracts/README.md)
