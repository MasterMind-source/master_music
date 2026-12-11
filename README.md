<div align="center">
  <img src="music_agent_core/assets/master_music_logo.png" alt="Master Music Logo" width="112" />
  <h1>Master Music</h1>
  <p><strong>本地音乐创作工作台 · 多轨编曲、离线渲染与 AI 协同创作</strong></p>
  <p>手动编曲、试听与导出完全离线可用；也可在桌面一键接入 AI 模型，在同一工程中对话辅助创作。</p>
  <p>
    <a href="#快速开始">快速开始</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#常用命令">常用命令</a> ·
    <a href="#项目结构">项目结构</a> ·
    <a href="#延伸文档">延伸文档</a>
  </p>
</div>

---

## 快速开始

### 1. 准备依赖

需要 **Make**、**Rust stable**（含 Cargo）、**Node.js 24+**（含 npm），以及用于桌面试听的 **FluidR3 GM 音色**（参考曲分析另需 **FFmpeg / ffprobe**）。

| 系统 | 安装编译工具、音色与 FFmpeg |
| :--- | :--- |
| **Debian / Ubuntu** | `sudo apt install build-essential fluid-soundfont-gm ffmpeg` |
| **Fedora** | `sudo dnf install gcc make fluid-soundfont-gm ffmpeg` |

### 2. 一键安装并启动

在仓库根目录执行：

```sh
make setup
make desktop
```

> **提示**
> - 启动后在「编曲台」添加音轨、拖出片段并双击进入钢琴卷帘即可写音。
> - 脚本会自动探测常见路径的 `FluidR3_GM.sf2`，也可通过环境变量 `HME_FLUIDR3_GM_SF2=/绝对路径/FluidR3_GM.sf2` 手动指定。
> - 如需本地打包安装包运行 `make package`；使用终端工作台运行 `make tui`；排查环境问题运行 `make doctor`。

## 核心功能

| 能力 | 说明 |
| :--- | :--- |
| **多轨编曲** | 在桌面时间线编辑 MIDI 与音频片段，支持钢琴卷帘、采样导入（WAV / FLAC）及会话内撤销重做。 |
| **试听与导出** | 支持全曲或指定小节试听，离线导出 WAV、MIDI 与分轨音频。 |
| **参考曲分析** | 提取参考曲的节拍、和弦与段落结构，支持校准、扒谱草稿及多风格重编。 |
| **AI 协同创作** | 在桌面直接配置 OpenAI / Anthropic / Gemini 或本地兼容服务，通过对话实时修改当前工程。 |

## 常用命令

| 命令 | 用途 |
| :--- | :--- |
| `make setup` | 检查环境、安装依赖并构建引擎与桌面运行资源 |
| `make desktop` | 一键启动桌面工作台（别名 `make start`，缺依赖时自动准备） |
| `make package` | 构建当前平台桌面安装包，产物位于 `music_desktop/out/make/` |
| `make tui` | 启动终端工作台（仅用终端可先运行 `bash scripts/setup.sh --skip-desktop`） |
| `make doctor` | 检查本地环境与构建状态（终端严格检查运行 `bash scripts/doctor.sh --tui`） |
| `make help` | 查看全部可用命令 |

## 项目结构

| 目录 | 职责 |
| :--- | :--- |
| [`music_desktop/`](music_desktop/README.md) | Electron 桌面应用（多轨时间线、钢琴卷帘、试听与模型配置） |
| [`music_agent_core/`](music_agent_core/README.md) | 终端工作台、任务记忆与前后端共用的创作会话 |
| [`music_integration/`](music_integration/README.md) | 音频分析、曲式编排与混音校准等音乐工具层 |
| [`music_engine/`](music_engine/README.md) | Rust Lite 引擎，负责工程状态与离线音频渲染 |

## 延伸文档

- [桌面使用指南](music_desktop/README.md) — 模型配置、工程备份、打包与验证说明
- [日常使用手册](docs/DAILY_USAGE_GUIDE.md) — 终端工作台高频命令、参考曲与扒谱引擎配置
- [设计文档](docs/README.md) · [跨层接口与契约](contracts/README.md)
