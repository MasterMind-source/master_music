# I04 + I05 实验记录：V2.1 工具合并瘦身、风格学习与个人风格库、语义定点精修与 A/B 拼装

- **日期**：2026-12-01
- **所属阶段**：V2.1 Phase 2（`music_integration` 单仓演进）
- **状态**：`PASS`（`18/18` 测试全绿，既有 `13/13` 零修改直接通过，`0` 残留进程）

## 1. 改造目标与边界

1. **工具合并瘦身与 100% v1.0 向后兼容**：将原 18 个碎片化工具整合为 9 个高内聚 V2.1 复合工具（+ `music_batch` 共 10 个精简工具），通过 `MUSIC_MCP_TOOL_PROFILE=v2|compat` 切换；默认 `compat` 暴露全部 27 个工具（保留 `TOOL_NAMES` 为既有 18 工具集合），确保 `AIP-001` v1.0 与 `J1–J5` 零回归。
2. **风格知识正式迁入并扩展为风格学习/沉淀/混搭引擎（`I05`）**：将原硬编码在 `music_agent_core` 的 5 套内置曲风迁入 `StyleLibrary`，新增零外部依赖纯 TypeScript SMF 解析/编码与参考 MIDI 风格 DNA 提取（`StyleProfile`）、磁盘持久化个人风格库 CRUD（内置风格受 `builtin_style_protected` 保护）、加权风格混搭（`blend`）与 16–64 小节风格蓝图生成。
3. **语义级定点精修、A/B 拼装与导出增强（`I04`）**：新增 Humanize、Swing、Transpose（自动跳过 Ch10 鼓组）、De-mud、Double Octave、平滑声部连接 `expandChords` / `reharmonize`、CC11 呼吸包络，全部强制经过 7 类 `protectionDiff` 校验；新增 Checkpoint 快照保存/恢复/A-B `cherry_pick` 与一键全分轨导出 `export_all_stems`（含 `approx_lufs`、`headroom_db`、`export_readiness`）。

## 2. 核心新增与升级模块

- `packages/core/midi-io.ts`：纯 TS 标准 SMF（Format 0/1）解析与编码（零外部 npm 依赖）。
- `packages/core/style-engine.ts`：
  - 5 套内置风格（`pop_ballad`、`cinematic`、`lofi_jazz`、`electronic`、`band_rock`）；
  - `extractStyleProfileFromMidi()`：Krumhansl-Schmuckler 调性/大小调相关性估计、16 分音符鼓组网格与 Swing 偏移估算、贝斯-底鼓对齐率、角色自动归类与音域/力度/CC 统计（`evidence_layer: "fact"`）；
  - `StyleLibrary`：工作区隔离持久化 `<workspace>/styles/library.json` + CRUD + `blend`；
  - `generateStyleBlueprint()`：风格驱动多段曲式蓝图。
- `packages/core/music-transforms.ts`：确定性种子 PRNG `humanizeNotes`、`applySwing`、`transposeNotes`、`demudNotes`、`doubleOctave`、平滑声部连接 `expandChords`、`generateCcEnvelope`。
- `packages/core/checkpoints.ts`：工作区隔离 `<workspace>/checkpoints/<session_id>/` 原子快照管理。
- `packages/core/analysis.ts`、`packages/core/sandbox.ts`、`packages/core/engine-adapter.ts`：
  - `analyzeWavBuffer` 新增 `approx_lufs`、`headroom_db`、`export_readiness`；
  - `Sandbox` 新增 `safeWorkspaceFile` 并增强 `/usr/`、`internal_path`、`.headless_` 脱敏；
  - `EngineAdapter` 默认注入工作区隔离 `HME_SOUND_REGISTRY`。
- `packages/mcp-server/tools.ts` & `packages/mcp-server/index.ts`：
  - 新增 9 个复合工具：`music_project`、`music_inspect`、`music_sound`、`music_style`、`music_arrange`、`music_revise`、`music_mix`、`music_audition_render`、`music_analyze`；
  - 完整对接 `E11` 音源注册/更新/删除/扫描/校验/检索/Fallback 绑定/一键 `preview`；
  - `export_all_stems` 内置非空分轨首次冷启动静音自动 1 次重试保护。

## 3. 验收与回归证据

执行命令：

```bash
npm run typecheck && npm run build && npm test
```

关键结果：

| 测试集 | 结果 | 核心验证项 |
| :--- | :--- | :--- |
| 原有 4 个测试文件（`I01–I03` / `J2` / `mock_engine`） | **13/13 PASS** | 零修改直接全绿，v1.0 18 工具表面、JACK 实时试听与 7 类保护零回归 |
| `tests/i04_v21_tools_and_transforms.test.ts` | **3/3 PASS** | 7 类语义变换单测；`MUSIC_MCP_TOOL_PROFILE=v2` 精确暴露 10 个复合工具；真引擎 `E11` 音源注册/试音 + `demud`/`humanize`/`cc_envelope`/`transpose` 全部 7 类 `protection_passed=true` + A/B `cherry_pick` + `export_all_stems` 非静音与 `approx_lufs`/`headroom_db` |
| `tests/i05_style_learning.test.ts` | **2/2 PASS** | SMF 编解码往返保真；参考 MIDI（104 BPM / F major / 16% swing / 4 声部 / CC64+CC11）客观 DNA 提取 + `StyleLibrary` 持久化/内置保护 + `70% lofi_jazz + 30% user.city_lofi` 混搭 + 32 小节蓝图 + 真引擎 WAV 渲染非静音 + `music_analyze(mode='style_profile')` |
| 隐私脱敏与进程卫生 | **PASS** | 全量断言零 `/home/`、`/usr/`、`/tmp/`、`route_pbd_id`、`internal_path`、`.headless_` 泄露；`0` 残留引擎进程 |
