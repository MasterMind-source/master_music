# master_music

V2 独立子项目。定位是模型无关的专业音乐 Agent，拥有用户意图、任务状态、音乐规划、创作与修订决策、评审反馈和独立 Markdown 音乐设计记录；采用**“独立稳定 Pi 上游基线 + 可控二次开发（Part 1 Pi 本体优化 + Part 2 专业音乐能力优化）”**双层架构。

本目录已完成 **A07**：A00–A06 真实代码与夹具完成长程离线压测，真实 Pi TUI 全流程快照、设计记录脱敏、多模型真实评测入口和 R02 联调交接包已落盘；当前停在 **`HUMAN_REVIEW`**，等待根级联调协调。所有实验严格与本机主力 Pi（`/home/master/.local/bin/pi`、`~/.pi`）物理隔离。

V3.4 master_music 工作台可用 `./scripts/music_tui.sh --task my-song` 启动，默认连接 Lite 引擎。`./scripts/music_tui.sh --list-tasks` 列出可续作任务。参数和试听、导出、音源包命令见[日常使用手册](../docs/DAILY_USAGE_GUIDE.md)。

原生 Pi TUI 使用 master_music 专属启动 Header，按终端宽度展示 Logo、任务、引擎、音频后端、音源包和当前模型，终端标题同步为 `master_music — <taskId>`。透明底高清 Logo 位于 [`assets/master_music_logo.png`](assets/master_music_logo.png)；`NO_COLOR=1` 可关闭 Header 颜色。

## 新会话必读导航

1. [`AGENTS.md`](AGENTS.md)：修改边界与协作红线。
2. [`docs/DEVELOPMENT_HANDOFF.md`](docs/DEVELOPMENT_HANDOFF.md)：当前状态快照与快速交接入口。
3. [`docs/MUSIC_AGENT_CORE_DESIGN.md`](docs/MUSIC_AGENT_CORE_DESIGN.md)：v1.0 定稿草案（已逐条闭合 A00P 评审全部 27 项意见）。
4. [`docs/DEVELOPMENT_WORKFLOW.md`](docs/DEVELOPMENT_WORKFLOW.md)：执行流程、6 步闭环、AG1/AG2/AG3 决策门与 6 条工程红线。
5. [`docs/CAPABILITY_NEEDS.md`](docs/CAPABILITY_NEEDS.md)：场景化能力需求账本（7 项均为 `independently-tested`）。
6. [`docs/reviews/A00P_DESIGN_REVIEW.md`](docs/reviews/A00P_DESIGN_REVIEW.md)：v0.1 对抗性设计评审归档报告。
7. [`docs/INTEGRATION_READINESS.md`](docs/INTEGRATION_READINESS.md)：R02 联调前置、最小场景和未决项。
8. [`docs/experiments/A07_multi_model_eval.md`](docs/experiments/A07_multi_model_eval.md)：真实模型评测入口与诚实状态。
9. [`docs/experiments/A00_pi_source_baseline.md`](docs/experiments/A00_pi_source_baseline.md)：Pi 上游候选、锁版与隔离构建证据。
10. [`docs/experiments/A00_pi_control_matrix.md`](docs/experiments/A00_pi_control_matrix.md)：六项控制探针、TUI/RPC/Batch 与宿主隔离证据。
11. [`docs/adr/ADR-001_pi_baseline_and_controlled_fork_strategy.md`](docs/adr/ADR-001_pi_baseline_and_controlled_fork_strategy.md)、[`docs/adr/ADR-002_ts_architecture_state_and_security_boundary.md`](docs/adr/ADR-002_ts_architecture_state_and_security_boundary.md)：AG1 已批准记录。
12. [`docs/experiments/A01_pi_fork_vertical_slice.md`](docs/experiments/A01_pi_fork_vertical_slice.md)：A01 构建、切片与测试证据。

## A07 收官入口

- 离线全量回归：`scripts/run_all_tests.sh`（实测 `FULL_OFFLINE_REGRESSION=PASS`）。
- 长程压测：`tests/acceptance/a07_long_run_acceptance.ts`。
- 真实模型评测（仅显式隔离配置）：`npm run eval:real-model`。

## 下一阶段与提示词入口

- **Codex 全阶段提示词索引（A00–A07）**：[`prompt/agent/README.md`](../prompt/agent/README.md)。
- **当前停止点**：A07 已完成，等待根级 R02 联调协调；不得自行标记 AIP-001 为 `STABLE`。
