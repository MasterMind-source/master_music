<div align="center">
  <img src="music_agent_core/assets/master_music_logo.png" alt="Master Music Logo" width="108" />
  <h1>Master Music</h1>
  <p><strong>本地音乐创作工作台 · 多轨编曲、离线渲染与 AI 协同创作</strong></p>
  <p>手动编曲、试听与导出可完全离线使用。接入 AI 模型后，可在同一工程里通过<strong>自由直写</strong>、<strong>引导追问</strong>或<strong>专业蓝图</strong>协同创作，并支持本地 GPU 扒谱与多格式子集导出。</p>
  <p>
    <a href="#下载与安装">下载与安装</a> ·
    <a href="#核心功能">核心功能</a> ·
    <a href="#真实模型跨风格实测10-首-3-分钟作品">10 首跨风格实测</a> ·
    <a href="#作品与界面预览">作品与界面预览</a> ·
    <a href="#从源码启动">从源码启动</a>
  </p>
</div>

## 下载与安装

| 平台 | 安装包 | 安装方式 |
| :--- | :--- | :--- |
| Windows x64 | **[下载 Windows 安装程序][windows-setup]** | 双击安装程序，完成后从开始菜单打开 Master Music。 |
| macOS Apple Silicon (arm64) | **[下载 macOS ZIP][macos-zip]** | 解压后将 `Master Music.app` 拖入应用程序目录打开。 |
| Ubuntu / Debian x64 | **[下载 Debian DEB][debian-deb]** | 在下载目录运行 `sudo apt install ./master-music-desktop_0.1.6_amd64.deb`。 |
| Fedora 43 x86_64 | **[下载 Fedora RPM][fedora-rpm]** | 在下载目录运行 `sudo dnf install ./master-music-desktop-0.1.6-1.fc43.x86_64.rpm`。 |

当前最新版本为 **[v0.1.6-preview][preview-release]**。Windows 与 macOS 安装包为未签名的开发构建，内含桌面应用、Rust Lite 音频引擎与随包运行时；其他平台或架构也可使用[源码启动](#从源码启动)。

[版本说明][preview-release] · [SHA-256 校验文件][release-checksums] · [安装包来源与第三方组件](docs/PACKAGE_SOURCES.md)

### 快速上手

1. **手动编曲**：打开右侧「编曲台」，点击「＋ 音轨」在底部非遮挡停靠面板选择乐器或音频轨；拖出片段并双击进入钢琴卷帘逐音编辑，随时用工具栏首位双箭头或 `Ctrl/⌘+Z` / `Ctrl/⌘+Shift+Z` / `Ctrl/⌘+Y` 撤回与前进。
2. **选轨试听与导出**：在轨头支持 `Ctrl/⌘` 多选与 `Shift` 连选，点击「导出」可按任意小节范围与音轨子集离线导出 **WAV、320 kbps 便携 MP3、整曲 MIDI、分轨音频或 DAW 交接包**；需要更多音色可在「设置 → 音源库」直接试听安装精选音源（支持系统 `HTTPS_PROXY` 代理）。
3. **AI 协同创作**：在「设置 → 模型连接」添加提供商，在对话底部切换模型、固定项目技能与创作模式（**自由直写 / 引导追问 / 专业蓝图**）。深度完整编曲优先推荐 **`gpt-6.3-astra`**，日常局部改轨与快速迭代可选 **`sol`** 系列；长程编曲完成后可点击回复末尾的**工程结果卡片**直接展开编曲台试听。

<p align="center">
  <img src="docs/assets/workbench-showcase.png" alt="Master Music 桌面工作台：AI 对话协同与 7 轨编曲时间线" width="100%" />
</p>

## 核心功能

| 能力 | 说明 |
| :--- | :--- |
| **多轨编曲台与表现力编辑** | 支持 MIDI 与音频混合时间线、钢琴卷帘、采样拖放导入（WAV / FLAC）、底部非遮挡可折叠停靠式声音浏览器、双箭头撤回/前进（`Ctrl/⌘+Z` / `Ctrl/⌘+Shift+Z` / `Ctrl/⌘+Y`）、对数等比缩放与精确「缩放全曲」；支持空工程弹性 `tempo_map`、有界弯音/踏板/CC11 表情曲线及轨内效果器（EQ / 混响 / 压缩 / 延迟 / 合唱 / 限幅）。 |
| **多轨子集与便携 MP3 导出** | 支持轨头 `Ctrl/⌘` 多选、`Shift` 连选与导出面板音轨勾选，全链路支持 **WAV、320 kbps CBR MP3、整曲 MIDI、分轨音频与 DAW 交接包**（含 `schema_version: 1` 清单）按指定小节区间与音轨子集离线导出；WAV/MP3 严格遵循全工程 mute/solo 发声语义，并自动执行定向音色缺失预检与一键补绑。 |
| **三种 AI 创作模式与质量引导** | 兼容 OpenAI / Anthropic / Gemini / DeepSeek 等接口，支持 **自由直写**（默认按完整纯器乐作品独立成篇）、**引导追问**（首轮明确确认纯器乐 vs 人声/歌词方向、情绪与曲式后再动笔）与 **专业蓝图**（主音 + 调式拆分选择及自定义拍号/配器/约束）；突出推荐 **`gpt-6.3-astra`** 承担高阶完整编曲，强化跨小节乐句连贯性、织体延续与动态推进。 |
| **高效稳健的 Agent 执行与闭环** | 内置多轨聚合读取（`music_inspect`）、音色能力缓存、`music_batch` 四态子步骤防重与 `music_program`（PTC）打包执行，显著压缩单次编曲往返轮数；分级首段超时与统一终态结算避免长思考误杀；长程编曲完成后提供**可点击工程结果卡片**、**失焦系统通知**与**清脆提示音**（均可在偏好设置开关）。 |
| **本地 GPU 高精度扒谱与技能库** | 支持最长 300s 整曲本地 CUDA 加速扒谱（如 RTX 4060 8 GB）：集成 `HTDemucs 6s` 六轨分离、`Beat This!` 拍点与下拍检测（支持 `2/4` 拍与 fermata 分段置信度）、`ByteDance Piano` 与 `Basic Pitch`；提取纯客观 `fact_profile` 与 11 类扩展和弦，内置 **10 份官方声明式 `SKILL.md`**，在设置页与快捷面板均支持关键词 + 分类 + 来源/状态多维筛选，并支持原生音频听感笔记与参考曲/分轨 A/B 对比。 |

## 真实模型跨风格实测（10 首 3 分钟作品）

在 **引导创作模式（Guided Mode）** 下，分别使用 **DeepSeek Flash** 与 **GPT-6.2-Sol** 完成 **5 种截然不同风格 × 3 轮以上对话 = 10 首约 3 分钟完整作品**（全部由内置 Agent 自主编曲、配器、挂接效果器并离线渲染导出，0 削波）：

| 曲风 | DeepSeek Flash（试听 / 对话） | GPT-6.2-Sol（试听 / 对话） | 编制与听感亮点 |
| :--- | :--- | :--- | :--- |
| **莫扎特风格钢琴曲** | [MP3](examples/guided-10songs-benchmark/audio/01_mozart_piano__deepseek.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/01_mozart_piano__deepseek.mid) · [对话](examples/guided-10songs-benchmark/dialogues/01_mozart_piano__deepseek.md) | [MP3](examples/guided-10songs-benchmark/audio/01_mozart_piano__gpt.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/01_mozart_piano__gpt.mid) · [对话](examples/guided-10songs-benchmark/dialogues/01_mozart_piano__gpt.md) | 94–96 小节奏鸣曲快板，阿尔贝蒂低音、古典转调与踏板表情自然 |
| **中国古典乐曲混合演奏** | [MP3](examples/guided-10songs-benchmark/audio/02_chinese_classical__deepseek.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/02_chinese_classical__deepseek.mid) · [对话](examples/guided-10songs-benchmark/dialogues/02_chinese_classical__deepseek.md) | [MP3](examples/guided-10songs-benchmark/audio/02_chinese_classical__gpt.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/02_chinese_classical__gpt.mid) · [对话](examples/guided-10songs-benchmark/dialogues/02_chinese_classical__gpt.md) | 12–13 轨真实曲笛、北箫、扬琴与交响弦乐对答，LRA 18–21 LU |
| **中国流行抒情乐曲伴奏** | [MP3](examples/guided-10songs-benchmark/audio/03_chinese_pop_ballad__deepseek.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/03_chinese_pop_ballad__deepseek.mid) · [对话](examples/guided-10songs-benchmark/dialogues/03_chinese_pop_ballad__deepseek.md) | [MP3](examples/guided-10songs-benchmark/audio/03_chinese_pop_ballad__gpt.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/03_chinese_pop_ballad__gpt.mid) · [对话](examples/guided-10songs-benchmark/dialogues/03_chinese_pop_ballad__gpt.md) | 72 BPM 6 轨华语抒情编配，钢琴、Rhodes、真鼓与弦乐层层推升 |
| **中国吉他民谣乐曲伴奏** | [MP3](examples/guided-10songs-benchmark/audio/04_chinese_guitar_folk__deepseek.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/04_chinese_guitar_folk__deepseek.mid) · [对话](examples/guided-10songs-benchmark/dialogues/04_chinese_guitar_folk__deepseek.md) | [MP3](examples/guided-10songs-benchmark/audio/04_chinese_guitar_folk__gpt.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/04_chinese_guitar_folk__gpt.mid) · [对话](examples/guided-10songs-benchmark/dialogues/04_chinese_guitar_folk__gpt.md) | 纯正钢弦木吉他指弹/扫弦 + 箱鼓 + 大提琴，准确规避民乐音色 |
| **K-Pop 风格乐曲伴奏** | [MP3](examples/guided-10songs-benchmark/audio/05_kpop_backing__deepseek.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/05_kpop_backing__deepseek.mid) · [对话](examples/guided-10songs-benchmark/dialogues/05_kpop_backing__deepseek.md) | [MP3](examples/guided-10songs-benchmark/audio/05_kpop_backing__gpt.mp3) · [MIDI](examples/guided-10songs-benchmark/midi/05_kpop_backing__gpt.mid) · [对话](examples/guided-10songs-benchmark/dialogues/05_kpop_backing__gpt.md) | 8–11 轨全电子音色（TR-808、Sub Bass、Synth），Hook 与 Break 反差鲜明 |

> 完整 10 首数据对比、补充音源清单、听感评析与全部多轮引导对话记录见 **[10 首跨风格真实实测完整报告](examples/guided-10songs-benchmark/README.md)**。

## 作品与界面预览

上方工作台截图为另一首真实创作示例 **《敲门》**：从「模仿贝多芬《命运》写一段钢琴曲」出发，通过 **8 轮自然语言对话**，演进为 **7 轨 D 小调中西民乐混搭作品**（大钢琴、拨弦、竹笛、胡琴、笙、扬琴、鼓板）。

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

## 从源码启动

### Windows 10 / 11（x64）

在仓库根目录打开 PowerShell，运行以下命令。脚本会补齐 Node.js、Rust 和 FFmpeg，并校验默认音色。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
```

首次安装 Node.js 的 MSI 可能需要管理员权限。已有工具链后可用 `npm start` 日常启动。要构建、安装并打开 Windows 安装版，可用 `-Package -InstallApp -Start`。

从当前源码用 `-Package` 构建的 Windows 安装包提供图形向导。默认安装到 `%LOCALAPPDATA%\Programs\Master Music`，首次安装可在向导中浏览并更换位置。可选创建桌面快捷方式，完成后可直接打开应用。

### macOS / Linux

准备 Rust stable 和 Node.js 24+。Debian / Ubuntu 安装 `build-essential`，Fedora 安装 `gcc`，macOS 安装 Xcode Command Line Tools。参考音频分析与 MP3 导出需要 FFmpeg（含 `libmp3lame`）。在仓库根目录执行一条命令即可准备并启动桌面：

```sh
npm start
```

首次启动会安装项目依赖、构建引擎，并在缺少音色时下载并校验 `FluidR3_GM.sf2`。后续启动会复用符合锁文件的依赖和 Cargo 构建缓存。已有音色可通过 `HME_FLUIDR3_GM_SF2` 指定；使用 `npm start -- --no-download` 可跳过默认音色下载。

## 常用命令

| 命令 | 用途 |
| :--- | :--- |
| `npm run setup` | 提前准备整个工作区。加 `-- --desktop-only` 仅准备桌面 |
| `npm run desktop` / `npm start` | 自动准备并启动桌面工作台 |
| `npm run package` | 构建当前平台桌面安装包。产物位于 `music_desktop/out/make/` |
| `npm run doctor` | 检查工具链、音色、解码器和构建状态 |
| `npm run build` / `npm run typecheck` | 构建引擎与集成层 / 检查各模块的 TypeScript 类型 |
| `make test` / `xvfb-run -a make test-desktop` | 运行全量离线回归 / Linux 无头桌面端测试 |
| `make tui` | 启动终端工作台（可先运行 `npm run setup -- --skip-desktop`） |

## 项目结构

| 目录 | 职责 |
| :--- | :--- |
| [`music_desktop/`](music_desktop/README.md) | Electron 桌面应用（多轨时间线、钢琴卷帘、停靠式声音浏览器、试听导出、音源库与模型配置） |
| [`music_agent_core/`](music_agent_core/README.md) | 终端工作台、任务记忆、声明式 Skill 库与前后端共用的创作会话 |
| [`music_integration/`](music_integration/README.md) | 音频分析、曲式编排、多轨聚合检查与混音校准等确定性音乐工具层 |
| [`music_engine/`](music_engine/README.md) | Rust Lite 引擎，负责工程状态、子集过滤与离线音频/MIDI 渲染 |

## 延伸文档

- [10 首跨风格真实引导实测](examples/guided-10songs-benchmark/README.md) — 5 曲风 × DeepSeek / GPT 双模型音频、MIDI 与完整多轮对话
- [示例作品：《敲门》](examples/knock-fate-showcase/README.md) — 8 轮对话过程、7 轨工程、MIDI 与全阶段音频
- [桌面使用指南](music_desktop/README.md) — 模型配置、工程备份、打包与验证说明
- [日常使用手册](docs/DAILY_USAGE_GUIDE.md) — 终端工作台高频命令、参考曲与扒谱引擎配置
- [设计文档](docs/README.md) · [跨层接口与契约](contracts/README.md)

[windows-setup]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.6-preview/Master-Music-0.1.6-win-x64-Setup.exe
[macos-zip]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.6-preview/Master-Music-0.1.6-macos-arm64.zip
[debian-deb]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.6-preview/master-music-desktop_0.1.6_amd64.deb
[fedora-rpm]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.6-preview/master-music-desktop-0.1.6-1.fc43.x86_64.rpm
[preview-release]: https://github.com/MasterMind-source/master_music/releases/tag/v0.1.6-preview
[release-checksums]: https://github.com/MasterMind-source/master_music/releases/download/v0.1.6-preview/SHA256SUMS.txt
