# V2 项目导航

## 工作区入口

- [`headless_music_engine/`](headless_music_engine/README.md)：Headless Music Engine 独立仓库（`E00–E08.1`，Commit `3436fbe`）。
- [`music_integration/`](music_integration/README.md)：Music Integration 独立仓库（`I00–I01`，Commit `4bca1d89`）。
- [`music_agent_core/`](music_agent_core/README.md)：Music Agent Core 独立仓库（`A00–A07.4 + R02`，Commit `6e3a136`）。
- [`contracts/`](contracts/README.md)：根级共享规范权威入口，不是第四个业务模块。
- [`docs/roadmap/R02_后三层联调逐步优化总体方案.md`](docs/roadmap/R02_后三层联调逐步优化总体方案.md)：R02 后总体演进路线（区分单板块独立开发与跨板块联合开发）。
- [`docs/architecture/`](docs/architecture/)：架构研究与边界文档。
- [`docs/roadmap/`](docs/roadmap/)：阶段路线与根级协调。
- [`docs/research/`](docs/research/)：未来技术研究入口。
- [`docs/R01_规范初始化验收报告.md`](docs/R01_规范初始化验收报告.md)：R01 交付与验收（历史基线）。
- `prompt/engine/`、`prompt/integration/`、`prompt/agent/`：分方向提示词入口。
- `prompt/archive/`：V2 提示词归档入口。

## 独立开发与当前交接入口

- Engine：[`headless_music_engine/AGENTS.md`](headless_music_engine/AGENTS.md)、[`DEVELOPMENT_HANDOFF.md`](headless_music_engine/docs/DEVELOPMENT_HANDOFF.md)、[`INTEGRATION_READINESS.md`](headless_music_engine/docs/INTEGRATION_READINESS.md)。
- Integration：[`music_integration/AGENTS.md`](music_integration/AGENTS.md)、[`DESIGN_MCP_SLICE.md`](music_integration/docs/DESIGN_MCP_SLICE.md)、[`I01_mcp_real_engine_smoke.md`](music_integration/docs/experiments/I01_mcp_real_engine_smoke.md)。
- Agent Core：[`music_agent_core/AGENTS.md`](music_agent_core/AGENTS.md)、[`INTEGRATION_READINESS.md`](music_agent_core/docs/INTEGRATION_READINESS.md)、[`R02_three_layer_e2e_report.md`](music_agent_core/docs/experiments/R02_three_layer_e2e_report.md)。

## 共享边界与当前状态

正常业务方向为 `Agent Core → Integration → Engine 或其他能力提供者`，结果反向返回。公开边界、状态所有权、契约生命周期和能力匹配规则以 [`contracts/principles.md`](contracts/principles.md) 与 [`contracts/interface-index.md`](contracts/interface-index.md) 为准。

截至 2026-11-30，三板块已完成首次 R02 真机三层端到端联调（`ww` + 隔离 Pi → MCP → Ardour 9.10），`EIP-001` 与 `AIP-001` 仍保持 `PROPOSED`，后续按 [`R02_后三层联调逐步优化总体方案.md`](docs/roadmap/R02_后三层联调逐步优化总体方案.md) 分“独立轨 + 联合门”推进。

## V1 参考入口

- [`archive/v1/`](archive/v1/)：R00 切换前的完整项目快照。
- [`docs/R00_归档清单.md`](docs/R00_归档清单.md)：原始条目、映射、仓库状态和外部依赖盘点。
- [`docs/R00_归档验证与回滚报告.md`](docs/R00_归档验证与回滚报告.md)：R00 操作、校验、风险和回滚入口。

V1 仅供只读研究和选择性复用；不得修改 V1、外部资源或 R00 staging。
