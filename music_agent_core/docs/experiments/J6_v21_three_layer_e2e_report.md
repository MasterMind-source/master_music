# J6 实验报告：V2.1 三层联合真机闭环验收

- **日期**：2026-12-01
- **验证脚本**：`scripts/run_j6_v21_three_layer_e2e.ts`
- **三层组合**：
  - `headless_music_engine`（`E11` commit `ffe753f`）
  - `music_integration`（`I04 + I05` commit `3c3f54f`，`MUSIC_MCP_TOOL_PROFILE=v2`，10 个精简复合工具）
  - `music_agent_core`（`A11` commit `91b7143`，隔离 Pi v1.7.0 `InteractiveMode` `toolProfile="v2"`）
- **状态**：`J6_V21_THREE_LAYER_E2E=PASS`（总耗时 `19.1s`，`HOST_PI_SNAPSHOT_DIFF=0`，`RESIDUAL_PROCESSES=0`）

## 1. 全链路实测结果

| 阶段 | 验证内容 | 实测指标 |
| :--- | :--- | :--- |
| **MCP & Pi `v2` 挂载** | 10 工具精简集 + 零编程工具 + 12 个音乐斜杠命令 | `mcp_tools_count=10`，`activeTools=10`，`InteractiveMode.init()` 渲染通过 |
| **Phase 1 (`E11`)** | 自定义 `.sf2` 注册 + 自动 `phdr` 解析 + 一键 `sound_preview` | 解析 `189` 个预设（含 Ch10 鼓组）；电钢试音 `rms=0.11936`、鼓组试音 `rms=0.06579`，均 48 kHz 0 削波 |
| **Phase 2 (`I05`)** | 参考 MIDI 风格提取 + `70/30` 风格混搭 + 32 小节蓝图 | 客观提取 `104 BPM / F major / swing=0.158 / 4 角色`；混搭 `user.j6_blended`（`90 BPM`）；32 小节 6 段落无缝连续 |
| **Phase 2+3 (`I04+A11`)** | 32 小节编曲 + `demud`/`humanize`/`swing`/`cc_envelope` + A/B `cherry_pick` + 锁定区间 | `demud` 自动抬高 5 个低音浑浊音符；全部修订与 A/B 拼装（`16` 个副歌主旋律音符）**7 类 `protection_passed=true`**；`Intro(0-4)` 锁定自动跳过 |
| **导出与客观体检** | 32 小节全混 WAV + 全分轨 `export_all_stems` + 风格沉淀 | 全混 `48000 Hz / 85.333s / peak=-9.1 dBFS / rms=-27.7 dBFS / approx_lufs=-28.39 / headroom=9.1 dB / clipped=0 / export_readiness.safe=true`；MIDI `813 notes / 16 CC / low_end_crowding=0`；4 条分轨全非静音 0 削波；定稿沉淀为 `user.j6_master_style` |
| **安全与卫生红线** | 宿主 Pi 快照 / 进程残留 / 隐私脱敏 | `HOST_PI_SNAPSHOT_DIFF=0`，`RESIDUAL_PROCESSES=0`，全量响应与报告零 `/home/`、`/usr/`、`route_pbd_id` 泄露 |

## 2. 产物路径（本地可试听）

- 32 小节完整成品混音：`build/j6_e2e/j6_32bar_mix.wav`（`48 kHz / 16-bit / 85.333s`）
- 脱敏结构化验收报告：`build/j6_e2e/j6_report.json`
