# Music Agent Core｜开发交接

面向没有此前对话上下文的新开发会话。工作区根目录为 `/home/master/data/workspace/develop/msater_music/`，本项目目录为 `music_agent_core/`。

## 当前状态快照

- **所处阶段**：A07 已完成，状态为 **`PASS → HUMAN_REVIEW`**，等待根级 R02 联调协调。
- **契约状态**：Agent 侧 [`ADR-004`](adr/ADR-004_integration_port_and_contract_proposal.md) 已获 AG3 批准并标为 `ACCEPTED`；根级 [`AIP-001`](../../contracts/integration-agent/AIP-001_agent_core_capability_needs.md) 仍保持 `PROPOSED`，严禁标为 `STABLE`。
- **离线验收**：`scripts/run_all_tests.sh` 实测 `FULL_OFFLINE_REGRESSION=PASS`；A00–A06 全部回归、A07 长程压测、7 类契约样例、隔离 Pi 构建和泄露扫描均通过。
- **TUI 证据**：[`experiments/A07_long_run_acceptance.md`](experiments/A07_long_run_acceptance.md) 与 [`experiments/a07_tui_snapshots/`](experiments/a07_tui_snapshots/) 覆盖澄清、审批、能力发现、进度、artifact、候选比较、7 类保护 Diff、反馈、abort/steer、恢复、交付；`TUI_FULL_FLOW_SNAPSHOT_AND_MANUAL_CHECKLIST=PASS`。
- **真实模型评测**：入口为 [`scripts/run_real_model_eval.ts`](../scripts/run_real_model_eval.ts)，报告为 [`experiments/A07_multi_model_eval.md`](experiments/A07_multi_model_eval.md)。本会话未提供显式隔离的真实模型凭据，诚实状态为 `MULTI_MODEL_REAL_EVAL=NOT_TESTED`，未发生付费调用。
- **Pi 基线**：`reference/pi/` 固定为只读 `badlogic/pi-mono@v1.7.0`（`fb0fe823539f6d04850f6e34748c01f01f212e1f`）；A07 通过真实隔离 Pi `TuiBase` 和 compaction hook。

## 必读入口

- 根级共享规范：[`contracts/README.md`](../../contracts/README.md)、[`contracts/principles.md`](../../contracts/principles.md)、[`contracts/interface-index.md`](../../contracts/interface-index.md)、[`contracts/integration-agent/README.md`](../../contracts/integration-agent/README.md)。
- 本项目约定：[`../AGENTS.md`](../AGENTS.md)。
- 总体设计：[`MUSIC_AGENT_CORE_DESIGN.md`](MUSIC_AGENT_CORE_DESIGN.md)（重点 §4.6、§9）。
- 具体流程：[`DEVELOPMENT_WORKFLOW.md`](DEVELOPMENT_WORKFLOW.md)。
- 能力需求账本：[`CAPABILITY_NEEDS.md`](CAPABILITY_NEEDS.md)，7 项均为 `independently-tested`。
- R02 联调包：[`INTEGRATION_READINESS.md`](INTEGRATION_READINESS.md)。
- Pi 内核差异：[`PI_KERNEL_DIFFS.md`](PI_KERNEL_DIFFS.md)。

## A07 运行入口

```bash
cd music_agent_core
scripts/run_all_tests.sh
npm run eval:real-model  # 仅在显式设置隔离 A07_REAL_MODEL_PROFILES_JSON 时执行真实调用
```

离线回归脚本会建立 `build/isolation/`，构建隔离的 `build/pi-v1.7.0/`，运行 A01–A06 测试、A07 长程验收和契约样例，然后检查 `HOST_PI_SNAPSHOT_DIFF=0`、`reference/pi/` 可写文件数为 0、零残留子进程/锁文件。真实模型评测不绑定到日常离线回归。

## 边界与停止点

- 只修改 `music_agent_core/`、`prompt/agent/`，以及 AIP-001 这份根级 `PROPOSED` 证据链接；严禁修改 `music_integration/`、`headless_music_engine/`、`archive/v1/`、R00/R01 历史验收报告或宿主 Pi。
- 7 项能力需求最高保持 `independently-tested`；真实 `music_integration` 提供方/消费方完成同版本契约测试、最小场景联调和审批前，不得提升状态。
- A07 当前停止在 `HUMAN_REVIEW`，下一步等待根级 R02 联调安排，不自动启动或替代联合评审。
