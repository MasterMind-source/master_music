<div align="center">
  <img src="music_agent_core/assets/master_music_logo.png" alt="Master Music Logo" width="108" />
  <h1>Master Music</h1>
  <p><strong>本地音乐创作工作台 · 多轨编曲、离线渲染与 AI 协同创作</strong></p>
  <p>手动编曲、试听与导出可离线使用。在设置中接入 AI 模型后，也可以在同一工程里用对话辅助创作。</p>
  <p>
    <a href="#下载与安装">下载与安装</a> ·
    <a href="#作品与界面预览">作品与界面预览</a> ·
    <a href="#从源码启动">从源码启动</a>
  </p>
</div>

## 下载与安装

| 平台 | 安装包 | 安装方式 |
| :--- | :--- | :--- |
| Windows x64 | **[下载 Windows 安装程序][windows-setup]** · 400 MiB | 双击安装程序，完成后从开始菜单打开 Master Music。 |
| Fedora 43 x86_64 | **[下载 Fedora RPM][fedora-rpm]** · 244 MiB | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.1.0-1.fc43.x86_64.rpm`。 |

当前为 **0.1.0 预览版**。Windows 安装包经 Windows 10 x64 实机验收，使用未签名的开发构建。安装包内含桌面应用和音频引擎，直接安装即可创作。macOS、Debian 和 Ubuntu 可使用[源码启动](#从源码启动)。

[版本说明][preview-release] · [SHA-256 校验文件][release-checksums] · [安装包来源与第三方组件](docs/PACKAGE_SOURCES.md)

### 开始创作

1. 打开「编曲台」，添加乐器轨。拖出片段并双击，可在钢琴卷帘里写音。
2. 选中小节后可试听或导出。需要更换音色时，打开「设置 → 音源库」，可直接试听和安装精选音源。
3. 需要 AI 辅助时，在「设置 → 模型连接」添加提供商，再从对话底部选择模型。

<p align="center">
  <img src="docs/assets/workbench-showcase.png" alt="Master Music 桌面工作台：AI 对话协同与 7 轨编曲时间线" width="100%" />
</p>

## 作品与界面预览

上图为真实创作示例 **《敲门》**：从「模仿贝多芬《命运》写一段钢琴曲」出发，通过 **8 轮自然语言对话**，演进为 **7 轨 D 小调中西民乐混搭作品**（大钢琴、拨弦、竹笛、胡琴、笙、扬琴、鼓板）。

| 演进节点 | 关键变化 | 成果试听 / 下载 |
| :--- | :--- | :--- |
| **第 2 轮 · 大钢琴加强** | 低音八度强化「三短一长」敲门动机与宏大终止 | [试听 MP3（25s）](examples/knock-fate-showcase/audio/02_knock-grand-preview.mp3) |
| **第 3 轮 · D 小调原创** | 脱离原曲动机，重写更具张力的 D 小调激进主题 | [试听 MP3（25.5s）](examples/knock-fate-showcase/audio/03_knock-d-minor.mp3) |
| **第 5 轮 · 7 轨民乐混搭** | 补全胡琴、笙、扬琴与鼓板声部，构成中西室内乐 | [试听 MP3（26s）](examples/knock-fate-showcase/audio/05_knock-chamber-fusion.mp3) |
| **第 8 轮 · 胡琴精修终版** | 细修胡琴长弓、倚音与渐强收弓曲线，保留钢琴原轨 | [MP3](examples/knock-fate-showcase/audio/08_knock-huqin-expression-extended.mp3) · [无损 WAV](examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav) · [MIDI](examples/knock-fate-showcase/knock-huqin-expression-extended.mid) · [工程文件](examples/knock-fate-showcase/project/project.mproj.json) |

> 完整 8 轮对话记录与全部阶段音频见 **[《敲门》完整创作实录](examples/knock-fate-showcase/README.md)**。

<details>
<summary><strong>展开查看：钢琴卷帘（Piano Roll）逐音编辑视图</strong></summary>
<br />
<p align="center">
  <img src="docs/assets/piano-roll-showcase.png" alt="Master Music 钢琴卷帘编辑视图" width="100%" />
</p>
</details>

## 核心功能

| 能力 | 说明 |
| :--- | :--- |
| **多轨编曲** | 在桌面时间线编辑 MIDI 与音频片段，支持钢琴卷帘、采样导入（WAV / FLAC）及会话内撤销重做。 |
| **试听与导出** | 支持全曲或指定小节试听，离线导出 WAV、MIDI 与分轨音频。 |
| **参考曲分析** | 提取参考曲的节拍、和弦与段落结构，支持校准、扒谱草稿及多风格重编。 |
| **AI 协同创作** | 在桌面直接配置 OpenAI / Anthropic / Gemini 或本地兼容服务，通过对话实时修改当前工程。 |

## 从源码启动

### Windows 10 / 11（x64）

在仓库根目录打开 PowerShell，运行以下命令。脚本会补齐 Node.js、Rust 和 FFmpeg，并校验默认音色。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

首次安装 Node.js 的 MSI 可能需要管理员权限。已有工具链后可用 `npm start` 日常启动。要构建、安装并打开 Windows 安装版，可用 `-Package -InstallApp -Start`。

从当前源码用 `-Package` 构建的 Windows 安装包提供图形向导。默认安装到 `%LOCALAPPDATA%\Programs\Master Music`，首次安装可在向导中浏览并更换位置。可选创建桌面快捷方式，完成后可直接打开应用。

### macOS / Linux

准备 Rust stable 和 Node.js 24+。Debian / Ubuntu 安装 `build-essential`，Fedora 安装 `gcc`，macOS 安装 Xcode Command Line Tools。参考音频分析需要 FFmpeg。在仓库根目录执行一条命令即可准备并启动桌面。

```sh
npm start
```

首次启动会安装项目依赖、构建引擎，并在缺少音色时下载并校验 `FluidR3_GM.sf2`。后续启动会复用符合锁文件的依赖和 Cargo 构建缓存。已有音色可通过 `HME_FLUIDR3_GM_SF2` 指定。使用 `npm start -- --no-download` 可跳过默认音色下载。

## 常用命令

| 命令 | 用途 |
| :--- | :--- |
| `npm run setup` | 提前准备整个工作区。加 `-- --desktop-only` 仅准备桌面 |
| `npm run desktop` / `npm start` | 自动准备并启动桌面工作台 |
| `npm run package` | 构建当前平台桌面安装包。产物位于 `music_desktop/out/make/` |
| `npm run doctor` | 检查工具链、音色、解码器和构建状态 |
| `npm run build` / `npm run typecheck` | 构建引擎与集成层 / 检查各模块的 TypeScript 类型 |
| `make tui` | 启动终端工作台（可先运行 `npm run setup -- --skip-desktop`） |

## 项目结构

| 目录 | 职责 |
| :--- | :--- |
| [`music_desktop/`](music_desktop/README.md) | Electron 桌面应用（多轨时间线、钢琴卷帘、试听与模型配置） |
| [`music_agent_core/`](music_agent_core/README.md) | 终端工作台、任务记忆与前后端共用的创作会话 |
| [`music_integration/`](music_integration/README.md) | 音频分析、曲式编排与混音校准等音乐工具层 |
| [`music_engine/`](music_engine/README.md) | Rust Lite 引擎，负责工程状态与离线音频渲染 |

## 延伸文档

- [示例作品：《敲门》](examples/knock-fate-showcase/README.md) — 8 轮对话过程、7 轨工程、MIDI 与全阶段音频
- [桌面使用指南](music_desktop/README.md) — 模型配置、工程备份、打包与验证说明
- [日常使用手册](docs/DAILY_USAGE_GUIDE.md) — 终端工作台高频命令、参考曲与扒谱引擎配置
- [设计文档](docs/README.md) · [跨层接口与契约](contracts/README.md)

[windows-setup]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.0-preview/Master-Music-0.1.0-win-x64-Setup.exe
[fedora-rpm]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.0-preview/master-music-desktop-0.1.0-1.fc43.x86_64.rpm
[preview-release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.1.0-preview
[release-checksums]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.0-preview/SHA256SUMS.txt
