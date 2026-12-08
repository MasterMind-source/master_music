# 轻量级 Agent 友好独立音乐引擎（`music_engine`）技术设计方案（v2.1）

- **状态**：`READY FOR WAVE 0 (v2.1)`（已吸收一轮 & 二轮 Codex 技术评审全部 P0/P1/P2 意见，冻结 Wave 0 与 Wave 1 边界）
- **日期**：2026-12-04
- **作者**：Architect (Antigravity)
- **基线版本**：`v3.0-p2-stable`（`headless_music_engine@7cc1000` / `music_integration@b96c015` / `music_agent_core@7c90535`）
- **关联契约**：`contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md`（v1.1 STABLE）
- **评审追踪**：
  - 一轮评审（`NO-GO`）：`docs/reviews/2026-12-04_LITE_MUSIC_ENGINE_CODEX_REVIEW.md`
  - 二轮复审（`CONDITIONAL GO`）：`docs/reviews/2026-12-04_LITE_MUSIC_ENGINE_V2_CODEX_REVIEW.md`

---

## 0. v2.0 修订追踪（响应一轮评审 P0 / P1 / P2）

| 评审编号 | 核心问题 | v2.0 修订落点 |
|---|---|---|
| **P0-1** | 隐式响应 schema、preset ID (`sf2.b<bank>.p<program>`)、`sound_catalog` 包装对象、`inspect` vs `session_summary` | §6 补齐逐 op 精确响应结构（对照 `headless_engine.cc` 真值），新增 **Wave 0 金样抓取** 作为机器验收基准 |
| **P0-2** | `midi_range_replace` 跨右边界音符、输入越界、重叠跳过、显式 `cc: []` 语义 | §5.2 完整对齐 `midi_edit.cc:216-360` 精确语义并要求金样差分测试 |
| **P0-3** | `rejected` vs `failed`、`batch` 去掉 `atomic:true` | §6.2 严格复刻 4 类 `rejected` 状态码；**移除兼容核心 `batch.atomic`**，首波仅保留旧 `stop_on_error` + `partial_failure` |
| **P0-4** | `HME_AUDIO_BACKEND`、`HME_SOUND_REGISTRY` 与 inherited `cwd` 相对路径基准 | §2.2 & §6.3 明确环境变量解释规则与相对路径解析基准（全部相对于 inherited `cwd`） |
| **P0-5** | `master`/`master_bus`、`audio_import` 下限、目录工程与 `.mproj.json` 映射 | §5.1 & §6.1 明确目录工程兼容、稳定 `track_id` 持久化、`master`/`master_bus` 全覆盖，Wave 1 纳入 caller-owned WAV/FLAC 导入 |
| **P1-1** | SF2 crate 选型无实测证据 | §3 & Wave 0 将 **OxiSynth vs rustysynth 8 维实测 Spike** 设为锁型前置门槛，未实测前不锁死 crate |
| **P1-2** | Sound Pack 存储、跨文件失败恢复、路径防穿越、双锁顺序与目录扫描边界 | §7.2 改为独立 `sound_packs.json` + 独立 sidecar 锁 + canonical 路径防穿越 + 显式失败清理 + 候选建议不静默绑定 |
| **P1-3** | Ardour 插件参数范围不可猜测、效果链顺序与 stem FX 归属 | §8.2 移除猜测值域，改为 Wave 0 运行时导出真实 descriptor；明确保存挂接顺序与 stem 仅含轨级 FX |
| **P1-4** | 音频导入格式/重采样/caller-owned 生命周期未定义 | §8.3 明确 `symphonia` + polyphase resampler、声道/异常采样处理、caller-owned 引用校验 |
| **P1-5** | 64-sample block 非亚毫秒精度、tail 与主区间帧数混淆 | §8.1 改为 block 内 **sample-accurate 子切片调度**；返回分离 `content_samples` 与 `tail_samples` |
| **P1-6** | 多段 Tempo 积分数学未定义、Wave 1 范围过重 | 将多段 Tempo/Meter Map、连续 Automation、SMF1、DSP、Sound Pack、Agent 新 op 移出 Wave 1；§8.4 补齐解析积分与 SMF1 排序规范 |

---

## 1. 背景、目标与边界

### 1.1 背景与核心目标
现有 `headless_music_engine` 基于 Ardour 9.10 二次开发，虽在 `EIP-001` 协议边界已解耦，但底层存在启动慢、运行时依赖重（`ARDOUR_*`/`VAMP_PATH`/`LD_LIBRARY_PATH`）、多进程无法安全并行回归、`export_stem` 依赖停播切 Solo 与冷启动重渲染兜底、XML 工程难读难 diff、缺少“音源组（Sound Pack）”抽象等结构性痛点。

本方案设计一个**完全脱离 Ardour 9.10** 的独立轻量级 Rust 单二进制音乐引擎 `music_engine`（产出可执行文件 `music-engine`）：
- **更快更轻**：无 Ardour 运行时依赖的单二进制；多核并发离线渲染与分轨导出；多进程在不同工程上真正并行无冲突。
- **音源与音源组更易管理**：原生 SF2 解析与合成，并将 **Sound Pack（音源组/乐队套装）** 作为一等公民（一键导入、角色映射、增益校准、一键套用）。
- **更 Agent 友好**：可读可 diff 的 `.mproj.json` 工程格式、声明式批量提交（`project_apply`）、一站式渲染与声学统计（`render_bundle`）及无状态 CLI。
- **平滑可验证接管**：严格遵循“先抓现网金样 → 再实现最小协议闭环 → 替换 `HME_BINARY` 实跑 83 项集成测试验证”的工程纪律，成熟后再逐步退役 Ardour。

### 1.2 M1 与 M2 边界
- **M1（Wave 0 → Wave 3）**：
  - 独立 Rust 引擎仓库 `music_engine/`；
  - 首批原生音源格式为 **SF2**（含全量 `phdr` 解析与 28 种 curated GM 预设兼容）+ caller-owned WAV/FLAC 音频轨导入 + **音源组（Sound Pack）**，并通过 `SoundBackend` trait 为 M2 格式预留插槽；
  - 实时试听在 M1 保持 Dummy 语义（`realtime_audition.availability = "unavailable"`，`play`/`pause`/`stop`/`seek`/`loop` 返回 `failed / realtime_backend_unavailable`）。
- **M2（Wave 4，不在 M1 阻塞范围）**：
  - 实时 JACK/PipeWire 播放与传输控制；
  - 扩展 `SoundBackend`：`WavKitBackend`（采样/鼓组目录）、`SfzBackend`、`Lv2Backend`。

---

## 2. 演进策略、仓库拓扑与运行时环境

### 2.1 仓库拓扑
```text
msater_music/
├── headless_music_engine/   # 保持 v3.0-p2-stable 不动，作为黄金对照基线与 Wave 0 金样来源
├── music_engine/            # [NEW] 独立 Git 仓库，纯 Rust 单二进制轻量引擎
├── music_integration/       # Wave 1 零修改做替换实测；Wave 3 轻量适配引擎识别与 music_sound 增量
├── music_agent_core/        # 保持零破坏，Wave 3 执行双引擎关键回归对照
└── contracts/               # EIP-001 保持 v1.1 向后兼容
```

### 2.2 环境变量与路径基准（P0-4 定稿）
`EngineAdapter.start()` 当前固定向子进程注入一组 Ardour 与 HME 环境变量，且 `spawn` 不指定 `cwd`（继承调用方 `cwd`）。`music-engine` 必须严格遵守以下运行时契约：
1. **忽略的 Ardour 遗留变量**：`ARDOUR_DATA_PATH`、`ARDOUR_CONFIG_PATH`、`ARDOUR_DLL_PATH`、`LV2_PATH`、`VAMP_PATH`、`E02_ARDOUR_LOCALE`、`LD_LIBRARY_PATH`（不依赖 Vamp 即可离线导出，不会误报 `vamp_path_missing`）。
2. **必须继续解释的 HME 变量**：
   - `HME_SOUND_REGISTRY`：指定音源注册表 manifest 路径（相对路径按 inherited `cwd` 解析）；**未设置或设为空字符串时退回进程内内存目录（不隐式创建磁盘文件）**，与旧 `sound_catalog.cc` 保持一致。
   - `HME_FLUIDR3_GM_SF2`：若设置，优先作为默认内置 GM SF2 字体路径解析。
   - `HME_AUDIO_BACKEND`：默认 `dummy`。若显式传入 `jack`，M1 阶段在**进程启动期即向 `stderr` 输出 `realtime_backend_unavailable` 并快速非零退出**（确保满足 J2 `EngineAdapter.start()` 8 秒内以 `unavailable/realtime_backend_unavailable` 拒绝的断言）；默认 `dummy` 正常启动，并在实时播放 op 时返回 `failed / realtime_backend_unavailable`。
3. **相对路径基准**：
   - 所有命令中的相对路径（`create`/`open`/`save_as` 工程路径、`sound_register` 音源路径、`audio_import` 音频路径、`export_wav`/`export_stem`/`export_midi`/`sound_preview` 输出路径）**一律以进程继承的 `cwd` 解析**，严禁隐式改用二进制目录或工程目录。
   - 响应中返回的 `artifact` 路径保持相对化，**绝不泄露宿主机绝对路径或内部私有文件名**。

---

## 3. 技术栈与 Crate 选型（含 Wave 0 实测 Spike 门槛）

宿主工具链已确认：`rustc 1.100.1` / `cargo 1.100.1`。

| 职责 | 候选 Crate / 方案 | 选型策略与验证要求 |
|---|---|---|
| SF2 合成引擎 | **首选评估 `oxisynth`，对照 `rustysynth`** | **Wave 0 必做 Spike 锁型**（见下表 8 维矩阵），未通过实测前不在设计中锁死 crate 或承诺精确性能指标。`oxisynth`（FluidSynth 移植路线）优先作为行为对齐首测候选，`rustysynth` 作为极简纯 Rust 备选。 |
| SF2 元数据解析 | 自研 RIFF/`sfbk`/`phdr` 解析器（~150 行） | 毫秒级扫描 Bank/Program/Preset 名称并校验合法性；生成规范原始 ID `sf2.b<bank>.p<program>`（对齐 `sound_catalog.cc:145`）。 |
| 音频解码与重采样 | `symphonia`（WAV/FLAC 统一解码）+ `rubato`（高质量 polyphase/sinc 重采样）+ `hound`（WAV 写出） | 覆盖 PCM 16/24/32-bit、IEEE Float、mono/stereo、FLAC 及 44.1k/48k/96k 跨采样率导入。 |
| 并行计算 | `rayon`（配合有界线程池与每轨独立 synth 实例） | 离线多轨并发渲染；共享只读 `Arc<SoundFont>`，但每轨实例化独立 `Synth`，并限制并发实例上限防内存暴涨。 |
| 标准 MIDI 导出 | `midly`（Wave 2） | 输出标准 SMF Format 1 多轨 MIDI。 |
| 序列化与锁 | `serde` + `serde_json` + `fs2`（或 `rustix` `flock`） | JSONL 协议、`.mproj.json`、manifest 落盘及 `flock(2)` 文件锁。 |
| 混音 DSP | 自研纯 Rust 模块（Wave 2：`eq`/`reverb`/`compressor`） | 参数值域与默认行为严格以 **Wave 0 从现网 Ardour 插件导出的真实 descriptor** 为准。 |

### Wave 0 SF2 Crate 选型 8 维实测矩阵（P1-1）
在相同 SF2（本地 `generaluser_gs.sf2`、`symphony_hall_bank.sf2`、`salamander_grand_piano.sf2`）、48kHz、相同 MIDI fixture 下，分别运行 `oxisynth`、`rustysynth` 与现网 `headless_music_engine`（ACE FluidSynth）：
1. **SF2 Preset & ch9 鼓组**：bank `0..16383` / program `0..127` 精确映射，bank 128 / channel 9 鼓组正常发声；
2. **CC11 / CC64 / CC1**：验证连续 Expression、Sustain 延音踏板、ModWheel 在 0/64/127 下的包络与延音表现；
3. **Pitch Bend**：中心值、极值与默认 ±2 半音范围及复位行为；
4. **SF2 Modulators**：验证含 velocity / key-range / filter / envelope modulator 的预设，不支持项必须显式列为已知限制；
5. **复音与 Voice Stealing**：超配置 polyphony 时的抢声稳定性与内存占用；
6. **内置 FX 开关**：确认 synth 内置 reverb/chorus 可**彻底关闭**且无隐性湿声；
7. **声学与电平对照**：对比 FluidSynth 参考 WAV 的帧数、Peak/RMS、频谱差并留存试听样本（不凭空接受 ±3~6 dB，按预设定位偏差原因）；
8. **构建与分发**：`cargo tree -e features`、release 构建耗时、体积、许可证及 `ldd` 检查确认零非标准 C/C++ 动态库依赖。

---

## 4. 模块划分

```text
music_engine/
├── Cargo.toml
├── src/
│   ├── main.rs                  # 无参数 -> stdio JSONL；有子命令 -> 无状态 CLI (Wave 2)
│   ├── model/
│   │   ├── project.rs           # .mproj.json v1.0 声明式工程模型 + 严格数值校验（拒绝 NaN/Inf）
│   │   ├── timeline.rs          # Wave 1 固定 tempo/meter；Wave 2 扩展多段 Tempo/Meter 解析积分
│   │   └── midi.rs              # Note(稳定 note_id) / CC / 精确范围替换算法
│   ├── state/
│   │   ├── session.rs           # Arc<Project> 快照、工程目录兼容、flock、保存/重开
│   │   └── idempotency.rs       # 进程内 request_id 终态缓存（含请求摘要冲突校验）
│   ├── sound/
│   │   ├── backend.rs           # SoundBackend trait + SynthInstance trait
│   │   ├── sf2.rs               # Sf2Backend + RIFF phdr 解析 + Arc<SoundFont> 缓存
│   │   ├── catalog.rs           # E11 动态注册表 + 28 curated GM 别名映射 + HME_SOUND_REGISTRY
│   │   ├── pack.rs              # [Wave 2] 独立 sound_packs.json 音源组管理与角色套用
│   │   └── preview.rs           # 兼容探针 + [Wave 2] 自定义乐句与内置声学指标
│   ├── dsp/
│   │   ├── renderer.rs          # Rayon 并发渲染（block 内 sample-accurate 子切片调度）
│   │   ├── audio_io.rs          # symphonia 解码 + rubato 重采样 + WAV 写出 + SHA-256/指标
│   │   ├── effects/             # [Wave 2] 基于 Wave 0 真值 descriptor 的 eq/reverb/compressor
│   │   └── midi_export.rs       # [Wave 2] SMF Format 1 多轨导出
│   ├── protocol/
│   │   ├── envelope.rs          # JSONL 信封、rejected/failed 精确分类、request_id 全量回显
│   │   ├── dispatcher.rs        # EIP-001 v1.1 全量 op 分发 + [Wave 2] Agent 扩展 op
│   │   └── batch.rs             # 严格对齐旧 stop_on_error + partial_failure 语义
│   └── cli/                     # [Wave 2] render / pack / validate 无状态子命令
└── tests/
    ├── golden/                  # Wave 0 从现网 C++ 引擎采集的 JSONL 契约金样与参考 WAV
    ├── eip001_compat.rs         # 全量协议、错误码、幂等、并发锁与金样差分测试
    ├── midi_contract.rs         # 跨左/右边界、重叠音符、CC 按通道替换专项差分测试
    ├── render_and_audio.rs      # SF2 渲染、WAV/FLAC 导入重采样、master/stem 帧对齐测试
    └── sound_pack.rs            # [Wave 2] 音源组安全边界、并发锁、失败回滚与套用测试
```

---

## 5. 核心数据模型与 MIDI 合同

### 5.1 工程文件与目录工程兼容规则（P0-5 定稿）
- **标准工程落盘形式（兼容旧目录协议）**：
  - `create(path, name)` 接受工程目录 `<project_dir>`（与旧引擎完全一致，校验父目录存在性，不存在返回 `parent_missing`；并兼容可选 `template`/`sound_id`/`sf2` 参数），在目录内写入 `<project_dir>/project.mproj.json`（含 `schema_version: "1.0"`、`session_id`、自增 `next_track_seq`/`next_note_id` 计数器，确保 `save`/`close`/`reopen` 后 `session_id`、`track_id`、`note_id`、`sound_binding` 100% 稳定不变）。
  - **旧 Ardour 工程目录边界**：若 `open` 指向存在 `.ardour` 文件但无 `project.mproj.json` 的旧 Ardour 目录，M1 阶段明确返回 `failed / unsupported_legacy_session`（`error_category: "unavailable"`, `retryable: false`），**绝不修改或覆写旧目录内容**。
  - 单写者文件锁沿用工程同级 sidecar 稳定文件 `.<project_name>.headless_engine.lock`（不锁会被 rename 替换的 `.mproj.json` inode），冲突返回 `rejected / ENGINE_BUSY`。
  - 落盘严格执行 `write(project.mproj.json.tmp) -> fsync(tmp) -> rename -> fsync(project_dir)`，并在反序列化时拒绝 `NaN`/`Infinity` 与非法字段类型，未知扩展字段按 schema 版本规则显式处理。
  - Wave 2 无状态 CLI 同时允许直接传入单个 `.mproj.json` 文件路径执行只读渲染。

### 5.2 精确 MIDI 范围替换合同（P0-2 定稿，对齐 `midi_edit.cc:216-360`）
1. **区间校验**：`range_replace = true` 时必须提供 `start`、`end` 且 `end > start`（否则 `invalid_range`）。
2. **输入校验（前置全量校验，失败零修改）**：
   - 输入 `notes`：每条音符必须**完全落入区间** `note.start >= start && note.start + note.length <= end`，否则返回 `note_outside_range`；
   - 输入 CC：接受字段名 `cc` 或别名 `control_changes`，时间字段接受 `beat` 或 `start`，必须满足 `start <= cc.beat < end`，否则返回 `invalid_cc_outside_range`。
3. **既有事件清除规则**：
   - **音符**：仅当请求包含 `notes` 字段时触发删除；仅删除**完整包含于区间**的既有音符（`existing.start >= start && existing.end <= end`），**跨左边界或跨右边界的长音符均保留原样**。
   - **CC**：仅当请求显式包含 `cc` 或 `control_changes` 字段时触发清除（`cc` 优先于 `control_changes`，事件时间 `beat` 优先于 `start`）；请求未携带 CC 字段时**绝不改动既有 CC**；当显式携带 CC 字段（无论 `[]` 还是非空列表）时，严格对齐 `midi_edit.cc:296-314`，**先清除区间 `[start, end)` 内所有可删除的 CC 点（输入列表不是删除白名单，保留区间外及跨视图保护点），再按传入列表插入新 CC**。
4. **写入、重叠策略与返回值**：
   - 先删除再插入；在 `range_replace` 模式下，若新音符与剩余既有音符存在同 `pitch` 且同 `channel` 的时值重叠（`existing.start < new.end && existing.end > new.start`），按旧默认 merge 策略跳过插入（不硬塞重复重叠音符）。
   - 返回的 `added` / `removed` / `updated` 反映**实际落盘数量**，并同时返回更新后的 `notes`（每项含稳定 `note_id, pitch, start, length, velocity, channel`）与 `cc`（`controller, channel, beat, value`）。

---

## 6. 协议兼容规范（P0-1 / P0-3 定稿）

### 6.1 关键 op 精确响应结构（对照 `headless_engine.cc` 真值）
所有结构最终以 **Wave 0 抓取的现网 JSONL 金样** 为准进行字段级差分验收：
- **`ping`**：`result: { healthy: true, host: { ... } }`
- **`discover` / `capabilities`**：`result: { engine_version, protocol: { name: "stdio-jsonl", draft_version: "0.1" }, backend: { mode, realtime_audition, offline_export }, capabilities: [11 项既有 capability_id], sound_catalog: [...资源数组...], error_model, limitations }`（**注意：`discover` 内嵌 `sound_catalog` 为资源数组，与 `headless_engine.cc:831` 一致**）
- **`sound_catalog`（独立 op）**：`result: { resources: [...], host: {...} }`（**独立调用返回对象包装，与 `headless_engine.cc:959` 一致**）。SF2 解析出的原生预设 ID 统一为 `sf2.b<bank>.p<program>`，同时为内置/GM SF2 稳定保留 28 种 curated GM 预设别名（确保 `gm.drums_standard.midi_channel === 9` 且 `presets.length >= 28`）。
- **`session_summary`**：`result: { session_id, revision, dirty, timeline, transport: { backend, realtime_available, state, position_samples, loop_enabled }, tracks: [...] }`。MIDI 轨必含 `mix`, `sound_binding`（未绑定时为 `null`）, `note_count`, `cc_count`, `beat_range`；音频轨必含 `mix`, `audio_region_count`, `sample_range`。
- **`inspect`**：独立于 `session_summary`，根级必含 `session_id`, `revision`, `dirty`, `host`, `resource_diagnostics`, `timeline`, `tracks`（MIDI 轨含 `mix`, `effects`, `notes`, `cc`, 可选 `sound_binding`；音频轨含 `mix`, `effects`, `audio_regions`）, `routing: { master_bus: "Master", track_outputs: [{ track_id, destination: "Master" }] }`, `transport`, `lock: "held"`。
- **`master` / `master_bus` 特殊路由**：`export_stem`、`mix_get`/`mix_set`、`effect_attach`/`effect_set`/`effect_remove`/`effect_query` 均接受 `track_id: "master" | "master_bus"`。

### 6.2 状态分类、幂等与 `batch` 边界
1. **`rejected` vs `failed` 精确区分**：
   - `ENGINE_BUSY`、`SESSION_ALREADY_OPEN`、`NO_SESSION`、`edit_while_playing` 必须返回 `"status": "rejected"`；
   - 其余既有公共错误码（完整对齐 `headless_engine.cc:250-274` 列表，如 `invalid_pitch`、`note_outside_range`、`invalid_cc_outside_range`、`track_missing`、`sound_unsupported`、`preset_id_invalid`、`parent_missing` 等）返回 `"status": "failed"`，并附带 `error_code`、`error_category`、`retryable`、`recovery_hint`。
2. **`request_id` 全量回显与有界幂等**：
   - 所有成功/拒绝/失败响应均回显请求方 `request_id`；
   - 进程内幂等缓存（默认有界 4096 条，仅限单进程生命周期）同时存储请求规范化摘要（SHA-256）：相同 `request_id` 且相同摘要返回缓存终态；相同 `request_id` 但请求体不同显式返回单一错误码 `request_id_payload_mismatch`（`error_category: "conflict"`, `retryable: false`），绝不静默返回旧结果。
3. **`batch` 严格兼容旧契约（移除 `atomic: true`）**：
   - 保持 `stop_on_error: true`（默认，亦支持 `stop_on_error: false` 继续执行）、空步骤错误、显式/派生 `step_id`、首失败下标与 `result.recovery_hint`，外层返回 `status: "succeeded"`，部分失败体现在 `result.partial_failure: true`、`result.failed_step_index` 与 `result.steps[i].response`；
   - 本轮不在兼容核心中引入 `atomic: true`（避免与文件导出/registry 等外部副作用回滚语义冲突）。

### 6.3 逐 op 能力矩阵（Wave 1 vs 延后项精确口径）

| 操作族 / op | 旧引擎行为 | Wave 1 行为（明确范围） | 验收归属 |
|---|---|---|---|
| `ping` / `discover` / `capabilities` / `shutdown` | 基础探活与 11 项能力声明 | **Wave 1 支持**（保留 11 项 ID，经 `limitations` 声明真实子集） | Wave 1 金样差分 |
| `create` / `open` / `reopen` / `save` / `save_as` / `close` / `snapshot` | 目录工程与锁恢复 | **Wave 1 支持**（Rust 目录 `.mproj.json` 全闭环；打开旧 `.ardour` 目录明确返回 `unsupported_legacy_session` 且零写入） | Wave 1 生命周期+并发锁 |
| `session_summary` / `inspect` | 工程摘要与完整路由/音符视图 | **Wave 1 支持**（`inspect.tracks[].effects` 返回 `[]`，`routing.master_bus: "Master"`） | Wave 1 金样差分 |
| `timeline_get` / `timeline_set`（及别名） | 固定单段 tempo/meter | **Wave 1 支持**（单段固定 tempo/meter；多段 Tempo Map 移至 Wave 2） | Wave 1 合同测试 |
| `track_create` / `track_rename` / `track_delete`（及别名） | MIDI/Audio 轨 CRUD | **Wave 1 支持**（含稳定 `track_id` 与删除清理绑定） | Wave 1 合同测试 |
| `midi_query` / `midi_edit` / `midi_batch` / `midi_range_replace` | 音符与 CC 查询/编辑/范围替换 | **Wave 1 支持**（精确对齐 `midi_edit.cc` 双边界、CC 全清除与重叠跳过） | Wave 1 MIDI 专项差分 |
| `audio_import` / `audio_query` / `audio_move` / `audio_crop` / `audio_delete` | caller-owned WAV/FLAC 导入与区间编辑 | **Wave 1 支持**（`symphonia` + `rubato` 重采样，保留 caller-owned 引用） | Wave 1 音频夹具测试 |
| `sound_catalog` / `sound_search` / `sound_register` / `sound_update` / `sound_remove` / `sound_scan` / `sound_validate` / `sound_bind` / `sound_preset_set` / `sound_binding_get` | 动态 SF2/LV2 注册与绑定 | **Wave 1 支持（SF2 + 28 GM + ch9）**；LV2 资源显式报 `sound_unsupported` | Wave 1 E11 & I12 验收 |
| `sound_preview` | 固定探针输出 WAV | **Wave 1 支持（基础探针 WAV）**；自定义乐句与内置指标移至 Wave 2 | Wave 1 I12 校准验收 |
| `mix_get` / `mix_set`（含 `master`/`master_bus`） | gain/pan/mute/solo 控制 | **Wave 1 支持** | Wave 1 混音+导出测试 |
| `export_wav` / `render_wav` / `export_stem`（含 `master`/`master_bus`） | 离线 WAV 全混与分轨导出 | **Wave 1 支持（无 FX 干声并发渲染，默认精确区间帧数）** | Wave 1 干声对齐对照 |
| `batch` | `stop_on_error` + `partial_failure` | **Wave 1 支持（严格旧语义，无 `atomic`）** | Wave 1 金样差分 |
| `transport_get` / `playback_status` / `play` / `pause` / `stop` / `seek` / `loop` | Dummy 不可用 / JACK 实时 | **Wave 1 支持 Dummy 语义**；显式 `jack` 启动期快速退出报 `realtime_backend_unavailable` | Wave 1 J2 拒绝测试 |
| `effect_attach` / `effect_set` / `effect_remove` / `effect_query` | Ardour LV2 `eq`/`reverb`/`compressor` | **Wave 1 显式延后**：返回 `failed / effect_unavailable / unavailable / retryable:false`，零状态/revision 副作用；Wave 2 完整实现 | Wave 1 unavailable 单测；Wave 2 真值验收 |
| `export_midi` | 单 `MTrk` MIDI 导出 | **Wave 1 显式延后**：返回 `failed / midi_export_unavailable / unavailable / retryable:false`，不留半成品文件；Wave 2 实现完整 SMF Format 1 | Wave 1 unavailable 单测；Wave 2 SMF1 验收 |
| `sound_pack_*` / `project_apply` / `project_dump` / `render_bundle` / 无状态 CLI | 无（新增） | **Wave 2 新增** | Wave 2 专项验收 |

---

## 7. 音源管理与“音源组（Sound Pack）”设计（P1-2 定稿）

### 7.1 `SoundBackend` 抽象与 SF2 缓存
- `SoundBackend` trait 隔离格式实现（Wave 1: `Sf2Backend`；M2: `WavKitBackend` / `SfzBackend` / `Lv2Backend`）。
- 全局只读 `Arc<SoundFont>` 缓存按 `(canonical_path, mtime, size)` 索引；多轨并发渲染时共享音色只读数据，每轨独立创建合成器实例，线程安全零数据竞争。

### 7.2 独立 `sound_packs.json`、安全边界与并发锁
1. **单一真源分层存储**：
   - `sound_registry.json`（由 `HME_SOUND_REGISTRY` 指定）继续作为**音源资源事实唯一真源**（path、format、presets、availability、fallback）；
   - `sound_packs.json` 独立存放在 `sound_registry.json` 同目录，仅存储 pack 元数据（`pack_id`, `name`, `version`, `tags`）及角色到 `(sound_id, preset_id, midi_channel, default_gain_db, default_pan, fallback)` 的映射。
2. **双锁固定顺序与原子落盘**：
   - 使用独立稳定 sidecar 锁文件：registry 锁名与旧引擎对齐为 `<canonical_manifest_path>.lock`（确保双引擎共写同一 registry 时可互斥），packs 锁名为 `<canonical_packs_path>.lock`（绝不锁会被 rename 替换的 JSON inode，也不复用工程锁）；
   - 跨文件操作（如 `sound_pack_import`）严格按固定锁序 **先锁 registry lock，再锁 packs lock** 防死锁；
   - 每次修改必须在持锁后重新读取磁盘最新版本再执行读-改-写，落盘采用 `write(tmp) -> fsync(tmp) -> rename -> fsync(parent_dir)`。
3. **跨文件导入失败恢复（不宣称跨文件天然原子）**：
   - `sound_pack_import` 分两步：① 注册并校验关联 SF2 资源至 `sound_registry.json`（记录本次新建的 `created_sound_ids`）；② 写入 `sound_packs.json`。
   - 若步骤②失败，自动清理本次新建且未被其他 pack 引用的 `created_sound_ids`；若清理仍失败，返回明确可恢复诊断（`partial_import_cleanup_failed` + 残余 ID 列表）。
4. **路径防穿越与目录扫描上限**：
   - `sound_pack.json` 中的相对路径以 manifest 所在目录为根，经 `canonicalize` 解析后强制校验最终路径落于允许根目录内（彻底阻断 `..` 与 symlink 逃逸）；引用根外路径必须显式声明 `allow_external_paths: true` 且由调用方授权。
   - 目录自动建组（`sound_pack_import` 扫描模式）强制要求用户显式提供目录与 `pack_id`，沿用旧扫描硬上限（**最大深度 6、最大条目 2000、跳过 symlink 与 dotfile**），仅基于 GM program 与 SF2 bank/category 元数据输出**带置信度的建议映射与未映射诊断列表**，绝不静默误绑。
5. **`sound_pack_apply` 工程内原子套用 & 上层零工具膨胀**：
   - 在 `Project` 工作副本上预先校验所有目标轨道、`sound_id`/`preset_id`（含 ch9/bank 128 鼓组通道规则）及 `gain_db`/`pan` 范围，全部通过后一次原子提交内存快照；
   - Wave 3 接入 `music_integration` 时，将 `sound_pack_*` 动作合并进现有 `music_sound` 工具 schema，**严格维持 `v2` 10 工具不膨胀**。

---

## 8. 离线并发渲染、DSP、音频导入与时间线数学

### 8.1 Sample-Accurate 离线并发渲染与 Tail 语义（P1-5 定稿）
- **Sample-Accurate 子切片调度**：内部以 64-sample 为默认最大渲染块，但若块内存在 MIDI Note/CC 或 Automation 关键点，按**精确 sample offset 切分子块**执行事件派发与合成，消除 1.33ms 块边界量化抖动。
- **零 Solo 副作用并发导出**：`export_stem` 与 `render_bundle` 直接并行渲染各目标轨并按需汇总 Master，不修改工程内存中的 `mute`/`solo` 状态；`track_id: "master" | "master_bus"` 走全混总线（含 Master FX），普通轨 stem **仅渲染该轨自身 Pre-Fader FX + Gain/Pan**（与旧行为在 Wave 0/Wave 1 做音频金样对照）。
- **主区间帧数与尾音分离**：
  - 兼容的 `export_wav` 与 `export_stem` 对指定区间**默认精确输出区间帧数（`tail_seconds = 0`）**，保留旧请求起止字段，避免改变现有上层读取磁盘帧数的断言；尾音通过显式参数 `tail_seconds > 0` opt-in（或在 Wave 2 `render_bundle` 中配置），响应显式分开返回 `content_samples` 与 `tail_samples`；
  - 声学指标（`peak_dbfs`, `rms_dbfs`, `active_ratio`, `clipping`）明确定义口径：全通道立体声最大绝对峰值（允许 >0 dBFS Float 检出削波）、RMS 按 50ms 滑动窗计算、`active_ratio` 为 RMS > `-60 dBFS` 的窗口占比。

### 8.2 效果器参数真值与链顺序（P1-3 定稿，Wave 2）
- **禁止猜测参数值域**：Wave 0 直接从现网 `headless_music_engine` 运行时查询 `a-reverb`、`a-comp`、`a-eq` 的真实 `ParameterDescriptor`（`label` / `lower` / `upper` / `default` / `unit`），写入 `tests/golden/effect_descriptors.json` 作为唯一实现规范。
- **显式效果链顺序**：`track.effects` 与 `master.effects` 严格按挂接顺序持久化、处理并在 `inspect` / `effect_query` 中原样回显。

### 8.3 Caller-Owned WAV/FLAC 音频导入（P1-4 定稿，Wave 1）
- 统一使用 `symphonia` 解码 WAV（16/24/32-bit PCM & 32-bit Float）与 FLAC，搭配 `rubato` 高质量 polyphase/sinc 重采样至工程 `sample_rate`；
- 单声道素材自动双声道等幅扩展至立体声；解码入口对 `NaN`/`Infinity` 归零保护；
- 严格维持 **caller-owned 文件所有权**（工程仅保存源文件路径引用、源采样率、总帧数与 SHA-256 校验值，不擅自复制）；重开或渲染时若源文件缺失或校验变更，显式返回结构化错误/诊断。

### 8.4 多段 Tempo/Meter Map 与 SMF Format 1 规范（P1-6 定稿，Wave 2）
- **Tempo Map 解析积分**：
  - `tempo_map` 强制 `beat = 0.0` 起步且 `beat` 严格递增；末段之后保持常速延伸；
  - `curve: "step"`：区间 `[b_0, b_1]` 常速 $B_0$，时长 $\Delta t = \frac{60(b_1 - b_0)}{B_0}$；
  - `curve: "linear"`：定义为 **BPM 随 beat 线性变化** $B(b) = B_0 + k(b - b_0)$（其中 $k = \frac{B_1 - B_0}{b_1 - b_0}$），解析积分 $\Delta t = \int_{b_0}^{b_1} \frac{60}{B(b)}\,db = \frac{60}{k}\ln\left(\frac{B_1}{B_0}\right)$（$|k| < 10^{-9}$ 时退化为常速公式），并提供精确解析反函数确保 beat↔sample 往返误差 `< 1 sample`。
  - `meter_map` 仅影响小节/拍号表示与 SMF Meta Event，不改变物理时间。
- **SMF Format 1 规范**：
  - 默认 PPQ = `480`；Track 0 为 Conductor Track（Tempo/Meter Meta Events，微秒四舍五入至最近整数，线性变速按每 1/8 拍采样离散化写入）；
  - 同 tick 事件确定性排序：`Tempo/Meter Meta` → `Bank Select (CC0/CC32)` → `Program Change` → `Note Off` → `CC` → `Note On`。

---

## 9. 分阶段实施路线（Wave 0 → Wave 4）

### 9.1 Wave 0 执行顺序与 3 条硬退出门槛
Wave 0 所有产物均写入独立目录 `music_engine/wave0/`（严禁修改三个既有子仓与只读目录），按 **0A → 0B → 0C** 顺序执行：
- **0A 预检**：固定旧二进制 SHA-256、三仓 HEAD、Rust/Node/宿主信息、Ardour runtime 及本地 SF2/WAV/FLAC fixture 哈希；验证旧 Dummy `ping`/`discover`/最小干声导出可达；核验 `oxisynth` 与 `rustysynth` 及其传递依赖的构建来源可用性；采集 Ardour bundle 中 `a-reverb`/`a-comp`/`a-eq` 的静态 TTL 声明（完整运行时 descriptor 探针留作 Wave 2 前置）。
- **0B 协议与用例基线**：在隔离 cwd 串行跑一次旧基线 `music_integration` 测试（`node --test --test-concurrency=1 --import tsx --test-reporter=tap tests/*.test.ts`）并输出 83 项用例的实际执行矩阵（区分 `HME_BINARY` 生效 / 硬编码旧路径 / Mock 纯逻辑 / 环境跳过）；以直接 JSONL 采集最小契约金样（覆盖 `discover`/`sound_catalog`/`session_summary`/`inspect`/`midi_query`、生命周期与锁、固定 tempo/meter、E11 注册与 `sound_preview`、MIDI 双边界/CC/共享 view、`rejected` 与 `batch`、导入重开、Dry WAV/Stem 及 `master`/`master_bus`、`HME_AUDIO_BACKEND=jack` 快速退出等），并做两次回放一致性核验。
- **0C SF2 Spike 与干声对照**：用同一 SF2（先用系统 `FluidR3_GM.sf2` + 本地多 bank SF2）、相同 MIDI/增益/48kHz/关闭内置 FX，对比实测 `oxisynth`、`rustysynth` 与旧引擎参考 WAV，产出 §3 8 维实测报告、事件偏移误差、传递依赖与 `ldd` 检查，锁定 Wave 1 选型。

**Wave 0 三条退出门槛（全满足方可进入 Wave 1）**：
1. 逐 op 能力矩阵与 83 项用例分类矩阵可执行且旧基线 TAP 无未解释失败；
2. 最小 JSONL 金样覆盖核心路径且两轮回放结构与不变量一致；
3. 至少一个 SF2 候选通过 bank/program+ch9、CC11/64、无内置湿声、超复音无卡音、事件偏移、精确帧数与零非标准动态库依赖检查，并锁定版本与 feature。

### 9.2 Wave 1 → Wave 4 里程碑总览

| 波次 | 定位 | 核心交付物 | 硬性验收门槛 |
|---|---|---|---|
| **Wave 1** | **最小可替代核心闭环** | 独立 `music_engine/` 仓库：stdio JSONL 协议、`create/open/save/close/reopen` 目录工程与 `.mproj.json`、稳定 ID、精确 MIDI 合同（含 `midi_range_replace` 全边界）、Sound Catalog（SF2 + 28 GM + ch9 + `HME_SOUND_REGISTRY` + 基础 `sound_preview`）、caller-owned WAV/FLAC 导入、无 FX 并发 WAV/Stem 导出（含 `master`/`master_bus`）、旧语义 `batch` 与幂等、显式 `unavailable` 延后项（`effect_*`/`export_midi`） | 1) `cargo test` 全绿（含 Wave 0 金样差分与 MIDI/音频专项测试）；<br>2) **按实际启动二进制分栏统计替换覆盖率**：所有 `HME_BINARY` 生效且在 Wave 1 范围内的真实用例在 `music-engine` 上全通过，硬编码旧路径用例（I04–I08）如实单列为“未替换”并在 Rust 侧用等价黑盒 fixture 覆盖；禁止覆盖宿主旧二进制；<br>3) 输出同源干声 WAV 对照报告及固定宿主冷启动/渲染 p50/p95 基准 |
| **Wave 2** | **音源组 + 校准 DSP + 表现力 + Agent 扩展** | 独立 `sound_packs.json`（含 `<manifest>.lock` 双锁、路径防穿越、失败清理、目录建议建组、`sound_pack_apply`）、基于运行时 descriptor 的 `eq`/`reverb`/`compressor`、增强 `sound_preview`、多段 Tempo/Meter Map + 连续 Automation + SMF1、`project_apply`/`project_dump`/`render_bundle` 与无状态 CLI | 1) 无 FX → 单 FX 逐级对比现网 FluidSynth/LV2 声学误差并留存盲听样本；<br>2) 用本地 4 个 SF2 建组并一键渲染 24–32 小节民谣与华尔兹作品；<br>3) 并发锁与路径穿越安全测试全绿 |
| **Wave 3** | **三层双引擎对齐与平滑接入** | `music_integration` 识别轻量引擎跳过 `ARDOUR_*` 环境注入并消除 I04–I08 硬编码路径限制；在现有 `music_sound` 中增量接入 `sound_pack` 动作（严格维持 `v2` 10 工具）；跑通全量双引擎关键回归 | 分 lane（Dummy/Live/Mock/Skip）清晰报告全量回归与双引擎对照结果；验证多进程并行回归零冲突 |
| **Wave 4** | **M2 按需扩展** | 实时 JACK/PipeWire 试听、`WavKitBackend`（采样鼓组）、`SfzBackend` / `Lv2Backend`；全面超越后归档 Ardour 内核 | 视 Wave 3 验收结论排期 |

---

## 10. 性能与声学度量口径（P2 定稿）

- **冷启动 benchmark 口径**：固定宿主下连续 20 次测量（报告 p50 / p95），拆分两项指标：① `spawn -> ping + discover`（不含 SF2 采样加载，目标 `< 20ms`）；② 首次加载 30MB SF2 渲染首音耗时。
- **渲染吞吐 benchmark 口径**：固定宿主、相同 32 小节 5 轨（`v30_folk_calibrated_32bar`）工程，对比新旧引擎的全混 + 5 分轨总耗时（目标 `< 2s`）与峰值 RSS 内存。
- **声学一致性基线**：以现网 `headless_music_engine` 导出的同源同参数 WAV 为参考，分阶段（① 无 FX 干声 → ② 单轨 EQ/Comp/Reverb → ③ 全混）对比帧数、Peak/RMS、静音比例、削波、频谱差并保留盲听样本，所有差异须定位到具体合成器/DSP 原因而非笼统接受宽容差。
