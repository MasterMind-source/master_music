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

### Windows 10 / 11（x64）

在仓库根目录打开 PowerShell，运行以下命令自动安装 Node.js、Rust 和 FFmpeg，下载并校验音色，构建后启动桌面。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

首次安装 Node.js 的 MSI 可能需要以管理员身份打开 PowerShell。没有 Visual Studio 时，脚本使用 Rust GNU 工具链和便携 GNU binutils。

生成安装包用 `-Package`，生成并静默安装用 `-Package -InstallApp`。安装包位于 `music_desktop/out/make/`，也可直接双击 `Setup.exe`。

### macOS / Linux

先安装 Rust stable、Node.js 24+ 和 FFmpeg。Debian / Ubuntu 需有 `build-essential`，Fedora 需有 `gcc`，macOS 需有 Xcode Command Line Tools。然后在仓库根目录运行：

```sh
npm run setup
npm start
```

首次准备会在本地缺少音色时自动下载并校验。已有音色可通过 `HME_FLUIDR3_GM_SF2` 指定。启动后在「编曲台」添加音轨、拖出片段，再双击进入钢琴卷帘写音。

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
| `npm run setup` | 安装项目依赖并构建引擎与桌面资源 |
| `npm run desktop` 或 `npm start` | 启动桌面工作台，缺少运行资源时先准备 |
| `npm run package` | 构建当前平台桌面安装包 |
| `npm run doctor` | 检查工具链、音色、解码器和构建状态 |
| `npm run build` / `npm run typecheck` | 构建引擎与集成层 / 检查 TypeScript 类型 |
| `make tui` | 启动终端工作台，可先运行 `npm run setup -- --skip-desktop` |

## 项目结构

| 目录 | 职责 |
| :--- | :--- |
| [`music_desktop/`](music_desktop/README.md) | Electron 桌面应用（多轨时间线、钢琴卷帘、试听与模型配置） |
| [`music_agent_core/`](music_agent_core/README.md) | 终端工作台、任务记忆与前后端共用的创作会话 |
| [`music_integration/`](music_integration/README.md) | 音频分析、曲式编排与混音校准等音乐工具层 |
| [`music_engine/`](music_engine/README.md) | Rust Lite 引擎，负责工程状态与离线音频渲染 |

## 延伸文档

- [示例作品：《敲门》](examples/knock-fate-showcase/README.md) — 从模仿《命运》到 7 轨中西民乐混搭的 8 轮对话过程、工程、MIDI 与音频成品
- [桌面使用指南](music_desktop/README.md) — 模型配置、工程备份、打包与验证说明
- [日常使用手册](docs/DAILY_USAGE_GUIDE.md) — 终端工作台高频命令、参考曲与扒谱引擎配置
- [设计文档](docs/README.md) · [跨层接口与契约](contracts/README.md)
