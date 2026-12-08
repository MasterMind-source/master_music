# ADR-004｜Integration 端口与 AIP-001 契约提案

状态：`ACCEPTED`（AG3 Agent 侧批准；待与 `music_integration` 联合评审）
日期：2026-11-29
范围：`music_agent_core` ↔ `music_integration` 公开边界

## 背景

A01–A05 已在高保真模拟 Integration 上验证 Agent Core 的 7 项能力需求：能力发现、工程生命周期摘要、渐进编排、局部修订保护、音源/混音/导出、试听播放和可选分析反馈。真实 `music_integration` 尚未联调，因此需求最高状态为 `independently-tested`。AG3 需要把需求语义和可执行夹具交给未来真实消费方，同时保持根级 L0 原则和 Engine 提案不变。

## 决策

1. **公开端口采用版本化 stdio JSONL 草案。** 每行一个 request/response/event，信封显式包含 `protocol_version`、`request_id`、`operation_id`、`operation`、`payload`、`expected_revision`、`cancel` 和 `deadline`；响应包含 `status`、`error_class`、`retry_hint`。该形态与现有 Agent Runtime 的 Python/外部端口边界相容，适合本地黑盒测试，也不要求跨项目共享类型或可写目录。
2. **公开语义按 L1 能力和 L2 草案分层。** AIP-001 先登记能力需求、前置、副作用、限制和错误/恢复语义；字段与版本只作为 `PROPOSED` 草案，真实 Integration 联调后再逐步进入 `DRAFT`/`EXPERIMENTAL`。
3. **所有写操作使用 operation_id + expected_revision。** 取消、超时、断线或保存核验不确定时返回 `uncertain`，Agent 必须生成 `RECOVERY_REQUIRED` 并先只读核对；批量部分失败保留已完成步骤并从失败索引恢复，不承诺任意事务回滚。
4. **状态所有权保持三层分离。** Agent Core 独占 `TaskEventLog`、计划、保护声明与设计记录；Integration 不读取这些内部文件。Engine/提供者拥有真实工程、revision、资源和 artifact 生命周期。公开响应只传 opaque 引用和项目沙箱内相对 artifact。
5. **模拟器内部 fault identifier 不进入公开契约。** 夹具可以用内部 fault 注入复现 `ENGINE_BUSY`、播放冲突、能力缺失和保存不确定，但 AIP-001 仅公开稳定的 `precondition`、`conflict`、`unavailable`、`invalid_input`、`execution_failed`、`uncertain`、`partial_failure` 分类与恢复提示。这样既能复现真实边界，又避免把测试实现细节变成跨项目兼容负担。
6. **TUI 只消费公开 `TaskEventEnvelope` 投影。** `TaskViewModel`/Pi `TuiBase` 离线快照验证事件映射，不读取事件日志路径、Engine 私有文件或宿主配置。不可变 approval、artifact 证据、abort 和 steer 均保留公开字段。

## 取舍与限制

- stdio JSONL 易于流式本地联调和故障注入，但多进程生命周期、重连和安全认证细节留给 Integration 联合评审。
- opaque ID 与相对 artifact 降低耦合，代价是双方需要另行约定发现、生命周期和资源 URI 语义。
- `uncertain` 强制只读恢复会牺牲部分自动化吞吐，但避免重复写入和假成功；A06 不承诺分布式事务。
- 试听和分析是可选增强，能力缺失时返回明确 `unavailable`，Agent 保留离线 artifact、技术证据和人工试听入口。

## 版本治理

- 当前端口版本：`aip-001/stdio-jsonl/0.1`，生命周期为 `PROPOSED`。
- 向后兼容变更：新增响应字段、可选 payload 字段和新的 `retry_hint`，旧客户端可忽略未知字段但不得忽略 `status`/`error_class`。
- 破坏性变更：删除/重命名字段、改变状态或错误语义、改变 revision/幂等保证时递增协议版本，并附迁移样例和双方回归结果。
- 进入 `STABLE` 前必须有真实 `music_integration` 提供方、Agent Core 消费方对同版本完成契约测试、最小场景联调和变更审批；A06 模拟器通过不能替代该门槛。

## 证据与后续

- 根级提案：[`contracts/integration-agent/AIP-001_agent_core_capability_needs.md`](../../../contracts/integration-agent/AIP-001_agent_core_capability_needs.md)。
- A04/A05 实测：[`../experiments/A04_capability_aware_orchestration.md`](../experiments/A04_capability_aware_orchestration.md)、[`../experiments/A05_local_revision_and_feedback_loop.md`](../experiments/A05_local_revision_and_feedback_loop.md)。
- A06 黑盒夹具、泄露扫描与 TUI 映射：[`../../examples/contract_samples/`](../../examples/contract_samples/)。
- 待决问题集中列在 AIP-001 §7；本 ADR 已获 AG3 Agent 侧批准；根级 AIP-001 仍为 `PROPOSED`，等待与 `music_integration` 联合评审。
