# MASTER_MUSIC

**MASTER_MUSIC** 是一个面向音乐创作、音频阅读、风格/曲式反推与多格式音频扒谱的三层解耦专业音乐 Agent 系统（当前已收口至 **V3.7**）。

系统严格遵循 [`docs/architecture/R01_V2总体架构与项目边界.md`](docs/architecture/R01_V2总体架构与项目边界.md) 的三板块职责边界：**Engine 负责轻量合成与渲染 → Integration 负责能力集成、音频阅读、学习反推与转谱 → Agent Core 负责意图规划、记忆与 TUI 交互**。

---

## 一、核心架构与三仓基线（V3.7）

| 仓库 | 定位与核心能力 | 最新基线 |
| :--- | :--- | :--- |
| **`music_engine/`** | 纯 Rust 轻量单二进制音频引擎（~3.5 MB，零重型外部依赖）：共享 `SF2` + `WavKit` + 纯 Rust `SFZ` 三格式采样核心、同 FD 安全授权与驻留内存预算、暖阻尼 Freeverb + 2.5 ms 前瞻限幅器（0 削波、位级确定性）。 | `87/87 PASS` |
| **`music_integration/`** | TypeScript 能力集成内核 + 标准 stdio MCP Server，严格维持 V2 **10 个顶层 MCP 工具**不变：<br>• **V3.1–V3.2**：通用×专用叠加编曲（5 套专用预设、5 个乐器法 Realizer、`SectionContext` 递进变奏）、唱片化混音（`v32_glued`）与三格式 Sound Pack。<br>• **V3.4**：`project_ref` 跨进程安全重开工程与受控 `workspace_artifact`。<br>• **V3.5–V3.5.1**：多格式音频阅读（WAV/MP3/FLAC/M4A/OGG，兼容内嵌封面图）、同 FD 只读快照与进程组回收、单遍流式纯 TS MIR 引擎（BPM/拍网/拍号/调性/律动/逐小节和弦/SSM 段落切分）。<br>• **V3.6**：音频直连反推风格与曲式（`learn_audio` / `learn_form_audio`）、确定性草稿多轨 MIDI 转谱（`audio_transcribe`）与原子 MIDI 发布。<br>• **V3.7**：可插拔社区扒谱引擎挂载（`basic_pitch_onnx` + `demucs_basic_pitch` + 预留 `e2e_multitrack` 类型契约）、单飞探针缓存、高置信度 MIDI 融合学习、`learn_arranger` 同 FD 读取转录 MIDI。 | `150+ PASS` |
| **`music_agent_core/`** | 模型无关的专业音乐 Agent 与正式交互式 **`MASTER_MUSIC` TUI 工作台**（基于隔离 Pi runtime）：<br>• 维持 10 工具契约与四代旧快照 + 运行时 `inv_hash` 100% 零漂移；<br>• 内置 PipeWire 本地试听器（`/play`、`/stop`）、HQ Sound Pack 原地导入（`/pack`）、跨会话续开、`/read` 与人工校准持久化（`audio_readings.json`）、`/learn-audio`、`/transcribe`（含 `providers` / `provider=` / `assist=`）。 | `169/169 PASS`<br>`HOST_PI_SNAPSHOT_DIFF=0`<br>`RESIDUAL_PROCESSES=0` |

---

## 二、快速开始

### 1. 构建轻量 Rust 引擎与集成层
```bash
# 1) 构建 music_engine (Rust)
cd music_engine
cargo build --release --locked

# 2) 构建 music_integration (TypeScript MCP Server)
cd ../music_integration
npm ci && npm run build
```

### 2. 启动 `MASTER_MUSIC` 交互式 TUI 工作台
```bash
cd music_agent_core
./scripts/music_tui.sh --task demo-01 --audio-dir /path/to/your/music --ww-env /path/to/ww.env
```

进入工作台后即可直接体验音频阅读、校准、风格/曲式反推与扒谱闭环：
- `/read <音频路径>` 或 `/read current`：阅读 WAV/MP3/FLAC/M4A/OGG 骨架、调性、和弦与曲式段落；
- `/read fix last bpm=120 key="C minor"`：人工纠偏低置信度推断；
- `/learn-audio last style=my_style form=my_form [assist=auto]`：直连反推风格与曲式模板；
- `/transcribe providers` / `/transcribe last [provider=auto|basic_pitch_onnx|demucs_basic_pitch|deterministic_draft] [out=draft.mid]`：查看挂载引擎或导出多轨 MIDI 乐谱；
- `/play`、`/stop`、`/pack list|use`、`/tracks`、`/export`、`/tasks`：本地试听、音色包与工程管理。

### 3. 可选：挂载本地社区扒谱引擎（Basic Pitch ONNX / HTDemucs）
未配置外部模型时系统默认零依赖使用 `deterministic_draft`。如需启用高精复音或 GPU 分轨多轨扒谱，准备独立 Python 3.11/3.12 虚拟环境与只读本地模型权重目录后，通过环境变量挂载即可：
```bash
HME_AMT_PYTHON=/path/to/.venv-amt/bin/python \
HME_AMT_MODEL_DIR=/path/to/readonly_models \
./scripts/music_tui.sh --task demo-01 --audio-dir /path/to/your/music --ww-env /path/to/ww.env
```

详细操作、回归命令与安全红线见 [`docs/DAILY_USAGE_GUIDE.md`](docs/DAILY_USAGE_GUIDE.md)。

---

## 根目录开发入口

```bash
make build      # 构建 Rust Lite 引擎和 Integration
make test       # 运行 Rust、Integration、Agent Core 离线回归
make doctor     # 检查本机编译、音频与构建环境
```

`make typecheck` 检查两个 TypeScript 项目，`make tui` 启动 Agent Core 工作台。
`make test` 使用现有的 Lite release 二进制和隔离 Pi 构建。Rust 回归还依赖本地 `music_engine/wave0/` 测试夹具。

---

## 三、权威架构文档与共享契约

- **架构定稿**：
  - [`docs/architecture/R01_V2总体架构与项目边界.md`](docs/architecture/R01_V2总体架构与项目边界.md)
  - [`docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md`](docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md)
  - [`docs/architecture/V3.1_LIGHTWEIGHT_ARRANGEMENT_DESIGN.md`](docs/architecture/V3.1_LIGHTWEIGHT_ARRANGEMENT_DESIGN.md)
  - [`docs/architecture/V3.2_MIX_FUSION_AND_REALISTIC_SAMPLER_DESIGN.md`](docs/architecture/V3.2_MIX_FUSION_AND_REALISTIC_SAMPLER_DESIGN.md)
  - [`docs/architecture/V3.3_HQ_SAMPLER_PACKS_AND_PRODUCTION_DESIGN.md`](docs/architecture/V3.3_HQ_SAMPLER_PACKS_AND_PRODUCTION_DESIGN.md)
  - [`docs/architecture/V3.4_INTERACTIVE_TUI_WORKBENCH_DESIGN.md`](docs/architecture/V3.4_INTERACTIVE_TUI_WORKBENCH_DESIGN.md)
  - [`docs/architecture/V3.5_AUDIO_READING_DESIGN.md`](docs/architecture/V3.5_AUDIO_READING_DESIGN.md)
  - [`docs/architecture/V3.6_AUDIO_LEARNING_AND_TRANSCRIPTION_DESIGN.md`](docs/architecture/V3.6_AUDIO_LEARNING_AND_TRANSCRIPTION_DESIGN.md)
  - [`docs/architecture/V3.7_PLUGGABLE_AMT_PROVIDERS_DESIGN.md`](docs/architecture/V3.7_PLUGGABLE_AMT_PROVIDERS_DESIGN.md)
- **共享契约**：见 [`contracts/`](contracts/README.md)。
