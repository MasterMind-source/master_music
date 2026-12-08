# Headless Music Engine

V2 独立子项目。定位是通用无界面音乐引擎，拥有真实音乐工程、音轨、资源、执行状态和持久化生命周期；初期研究方向是基于官方 Ardour 源码的改造方式。

本目录已完成 E01–E07 的独立真实引擎验收，并完成 E08 集成准备交接。当前状态为 `HUMAN_REVIEW`，等待根级 R02 与 `music_integration` 联合评审；首批 11 项能力均保持 `independently-tested`，没有宣称 `integration-verified`。

## 新会话必读导航

1. [`AGENTS.md`](AGENTS.md)：修改边界与协作红线。
2. [`docs/DEVELOPMENT_HANDOFF.md`](docs/DEVELOPMENT_HANDOFF.md)：当前状态快照与快速交接入口。
3. [`docs/HEADLESS_MUSIC_ENGINE_ROADMAP.md`](docs/HEADLESS_MUSIC_ENGINE_ROADMAP.md)：产品定位、开发原则、E00–E08 阶段目标与 G1/G2/G3 决策门。
4. [`docs/DEVELOPMENT_WORKFLOW.md`](docs/DEVELOPMENT_WORKFLOW.md)：具体开发流程、6 步迭代闭环、4 类轻量账本与退出判据。
5. [`docs/CAPABILITY_REGISTRY.md`](docs/CAPABILITY_REGISTRY.md)：E08 审计后的 11 项真实能力供给账本。
6. [`docs/INTEGRATION_READINESS.md`](docs/INTEGRATION_READINESS.md)：面向 `music_integration` 的启动、R02 场景、契约样例、限制与排障。
7. [`scripts/run_all_tests.sh`](scripts/run_all_tests.sh)：无图形环境的一键全量独立回归。

## 下一阶段与提示词入口

- **Codex 全阶段提示词索引（E00–E08）**：[`prompt/engine/README.md`](../prompt/engine/README.md)。
- **当前停止点**：审阅 [`docs/INTEGRATION_READINESS.md`](docs/INTEGRATION_READINESS.md) 与根级 [`contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md`](../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md)，等待根级 R02 联调协调。E07 的人工试听状态仍以 [`docs/experiments/E07_acceptance_report.md`](docs/experiments/E07_acceptance_report.md) 中的 `HUMAN_LISTENING_COMPLETED=NO` 为准。
