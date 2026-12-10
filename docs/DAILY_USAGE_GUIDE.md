# MASTER_MUSIC V4.4 日常使用与运维手册

## 1. 启动 `MASTER_MUSIC` 交互式音乐工作台

```bash
cd music_agent_core
./scripts/music_tui.sh --task my-song-01
./scripts/music_tui.sh --list-tasks
```

如需阅读本地参考音频或启用大模型创作，可显式追加 `--audio-dir`（可重复指定多个只读目录）与 `--ww-env`：

```bash
./scripts/music_tui.sh \
  --task my-song-01 \
  --audio-dir /path/to/your/reference_music \
  --ww-env /path/to/ww.env
```

`MASTER_MUSIC` 原生 Pi 工作台默认使用 `--mode mcp --tool-profile v2`，通过 `music_integration` 启动纯 Rust Lite 引擎（`music-engine`），采用 Dummy 渲染 + 内置 PipeWire 本地播放器试听。启动时展示月光配色块状 `MASTER_MUSIC` Header 与像素 Logo（[`music_agent_core/assets/master_music_logo.png`](../music_agent_core/assets/master_music_logo.png)），终端标题为 `master_music — <taskId>`；设置 `NO_COLOR=1` 可关闭颜色。

- **引擎路由**：`--engine lite|ardour|auto` > `HME_ENGINE_KIND` > 任务偏好 `default_engine` > 默认 `lite`（`HME_BINARY` 可覆盖 Lite 二进制路径）。
- **运行模式**：`--mode offline` 仅启动隔离界面；`--plain --mode mcp` 适用于管道输入与纯文本交互；`--tui-mode alt-screen` 切换全屏。
- **持久化隔离**：任务默认保存在 `build/workbench/` 下。中文名、空格等需要编码的任务使用独立目录。已有状态文件可确认归属的旧任务沿用原目录。用原任务名即可续开（`pi-sessions/` 存对话，`workbench_state.json` 存工程/音源包/主混音 WAV 槽位，`audio_readings.json` 独立存参考曲阅读与人工校准，`music_invariants.json` 严格只存工程不变量快照）。

---

## 2. 工作台高频命令一览

### 2.1 创作、试听与工程管理
| 命令 | 用途 |
| :--- | :--- |
| `/play`、`/play 0 4`、`/play artifacts/mix.wav` | 本地试听当前版本主混音 WAV、按 0-based 小节范围渲染试听，或播放当前工程受控相对 WAV（自动探测 `pw-play` → `paplay` → `ffplay` → `aplay`）。 |
| `/stop`、`/audition play\|stop\|pause\|status\|seek\|loop` | 停止本地试听或桥接试听状态（Ardour 模式同时尝试停止实时 transport）。 |
| `/pack list`、`/pack use <pack_id>` | 查看与原地导入 HQ Sound Pack（`build/hq_sound_packs/*/sound_pack.json`），预览角色映射后安全套用并默认保留现有混音增益/声像。 |
| `/tracks`、`/summary` | 查看音轨绑定、混音与锁定状态，或查看工程/BPM/风格/导出摘要。 |
| `/export [wav\|midi\|stems] [name]` | 导出主混音 WAV（默认 `artifacts/mix_v<rev>.wav`）、MIDI 或全部分轨。 |
| `/tasks` | 列出工作台任务及各自续作命令。 |
| `/style list`、`/style use <id>`、`/style learn <ref.mid> [save_as]` | 查看、切换或基于 MIDI 学习风格与专用编曲预设。 |
| `/model list`、`/model use <role>`、`/model switch <role> <modelId>` | 在已注册且鉴权的模型间真切换当前会话（`planner` / `reviser` / `fallback`）。 |
| `/prefs show`、`/prefs set default_engine lite\|ardour` | 查看或持久化任务默认引擎。 |

### 2.2 音频阅读、人工校准、直连反推与扒谱（V3.5–V3.7）
| 命令 | 用途 |
| :--- | :--- |
| `/read <audio_path>` | 阅读外部参考音频（支持 **WAV / MP3 / FLAC / M4A / OGG**，兼容内嵌专辑封面图），展示 BPM/拍号/调性候选、段落时间轴与能量条、逐段和弦与低置信度提示，并持久化受控 `source_locator`。 |
| `/read current` | 阅读当前工程最近一次主混音导出的 WAV，做音乐性自检（不会被 MIDI/分轨导出覆盖）。 |
| `/read list` | 列出本任务已阅读的参考曲目与人工校准状态。 |
| `/read fix <audio_id\|last> [bpm=<n>] [key="<Key>"] [meter=<num/den>]` | 对低置信度项进行人工纠偏，后续 `/learn-audio` 与 `/transcribe` 自动采纳校准值。 |
| `/learn-audio <last\|audio_id\|path> [style=<id>] [form=<id>] [assist=none\|auto\|basic_pitch_onnx\|demucs_basic_pitch]` | **直连反推风格与曲式**（保留音频 SSM 多段曲式与能量弧线），可选开启 `assist` 用社区扒谱 MIDI 逐字段增强鼓点、贝斯与力度画像。 |
| `/transcribe providers` | 查看已注册扒谱引擎（`deterministic_draft`、`basic_pitch_onnx`、`demucs_basic_pitch`）的就绪状态、CPU/CUDA 设备与脱敏挂载指引。 |
| `/transcribe <last\|audio_id\|path> [provider=auto\|deterministic_draft\|basic_pitch_onnx\|demucs_basic_pitch] [out=<name.mid>]` | 音频转多轨 MIDI 乐谱；省略 `out` 仅内存分析返回摘要，指定 `out` 时以同 FD 原子发布受控 `.mid` 文件（可直接喂给 `learn_arranger` 反推演奏法）。 |

> 快捷键：`Esc` 中断生成，`Ctrl+D` / 连按两次 `Ctrl+C` / `/quit` 安全退出（自动回收播放器、MCP 与解码/AMT 子进程组）。

---

### 2.3 参考曲、风格与音色包

- `/imitate last` 预览刚读入的参考曲，`/imitate save` 保存。低置信度预览需要显式追加 `allow-low-confidence`。用 `/imitate matches` 查看音色建议，`/imitate generate` 在空工程中生成。对参考曲执行 `/read fix` 会使关联的旧素材失效。
- 已有工程可执行 `/restyle mandopop_ballad <JSON>`。JSON 必须提供 `source_skeleton` 和 `skeleton_confirmed: true`。需要校准时可加 `"calibrate_band": true`，或用 `"balance_from_bundle_id": "<bundle_id>"` 指定参考素材。工作台会返回恢复检查点的命令。
- `/fuse <JSON>` 使用同样的源曲骨架，并接受完整的 `style_recipe`。配方可分别指定曲式、和声、伴奏型、音色和混音。
- `/pack catalog` 浏览可安装音色包。`/pack install <pack_id>` 先展示来源、大小和许可，用户在编辑器中提交带确认令牌的命令后才开始安装。

## 3. 可选挂载社区扒谱引擎

系统在未配置外部模型时默认零依赖运行 `deterministic_draft`。若需启用 **Basic Pitch ONNX**（轻量复音）或 **HTDemucs + Basic Pitch**（全混音分轨多轨，支持 NVIDIA CUDA GPU）：

1. 在独立隔离目录（与宿主系统 Python 隔离）创建 Python 3.11/3.12 虚拟环境并安装依赖：
   ```bash
   uv venv --python 3.11 /path/to/amt_runtime/venv
   uv pip install --python /path/to/amt_runtime/venv/bin/python \
     "numpy<2" "setuptools<81" scipy soundfile onnxruntime basic-pitch demucs torch torchaudio
   # 可选：卸载不需要的 tensorflow 以减小体积、纯走 ONNX Runtime
   uv pip uninstall --python /path/to/amt_runtime/venv/bin/python tensorflow tensorflow-estimator tensorflow-io-gcs-filesystem tensorboard keras
   ```
2. 预先将离线模型权重放置于只读目录 `/path/to/amt_runtime/models/`：
   - `basic_pitch/nmp.onnx`（来自 `basic_pitch/saved_models/icassp_2022/nmp.onnx`）
   - `hub/checkpoints/955717e8-8726e21a.th`（四分轨，也支持 `htdemucs/demucs.th`）或 `hub/checkpoints/5c90dfd2-34c22ccb.th`（六分轨）
   - 设为只读权限：`chmod -R a-w /path/to/amt_runtime/models`
3. 启动工作台时通过环境变量注入：
   ```bash
   HME_AMT_PYTHON=/path/to/amt_runtime/venv/bin/python \
   HME_AMT_MODEL_DIR=/path/to/amt_runtime/models \
   ./scripts/music_tui.sh --task my-song-01 --audio-dir /path/to/music --ww-env /path/to/ww.env
   ```
   （可选 `HME_AMT_TIMEOUT_MS` 调整重型分轨超时，范围 `10000..300000` ms。）

---

## 4. 全仓自动化回归门禁

1. **`music_engine/`**：
   ```bash
   cargo fmt --check --all && cargo test --locked && cargo build --release --locked
   ```
2. **`music_integration/`**：
   ```bash
   npm run typecheck && npm run build && npm test
   ```
3. **`music_agent_core/`**：
   ```bash
   npm run check
   HME_ENGINE_KIND=lite bash scripts/run_all_tests.sh
   ```

---

## 5. 安全与隔离红线
- 宿主主力 Pi（`~/.local/bin/pi`、`~/.pi`）全程零接触（`HOST_PI_SNAPSHOT_DIFF=0`）；
- `music_agent_core/reference/pi/` 与 `archive/v1/` 保持只读（`REFERENCE_PI_WRITABLE_FILES=0`）；
- 退出、超时与取消时强制按进程组回收播放器、`ffmpeg`、AMT Worker 与引擎子进程（`RESIDUAL_PROCESSES=0`）；
- 所有外部凭据、模型目录路径与宿主机绝对路径在工具返回、事件日志、trace 与持久化报告中自动脱敏。
