# 共享契约目录

三个子项目在此记录公开接口的语义与审批状态，并共同维护音色包元数据。两个 TypeScript 子项目通过 `sound-registry` 包读取同一份索引。各项目的内部类型、测试工具和实现由各自维护。

## 当前实现与契约状态

- [五层可迁移架构](../docs/architecture/TRANSFERABLE_ARCHITECTURE.md)说明十工具 MCP、双修订和候选事务，以及 Run Ledger 与业务恢复之间的边界。
- 已批准的 EIP-001 和 AIP-001 版本见[接口登记索引](interface-index.md)。产品功能版本与契约版本分别维护。
- 后续增量见[参考曲素材](integration-agent/V39_reference_workflow.md)和[分层编曲与响度校准](integration-agent/V40_learned_arrangement_balance.md)。[开放音色索引](sound-registry/open_sound_index.json)提供共用的音色包元数据。

## R01 初始提案记录

- R01 只形成待人工批准的 L0 架构原则，相关文档保持 `PROPOSED` 或 `DRAFT`。
- R01 不冻结具体协议、数据结构、Schema、错误码、语言、框架、容器或目录结构。
- L1 能力语义由实际项目研究提出；L2 可执行协议在原型和真实验证后再逐步形成。

## 目录

- [`principles.md`](principles.md)：L0 边界、所有权和协作原则。
- [`interface-index.md`](interface-index.md)：接口提案索引、能力登记和差异登记的轻量约定。
- [`engine-integration/`](engine-integration/README.md)：Engine ↔ Integration 边界提案入口。
- [`integration-agent/`](integration-agent/README.md)：Integration ↔ Agent Core 边界提案入口。
- [`shared-types/`](shared-types/README.md)：跨边界概念的研究性记录；不预设统一类型。
- [`examples/`](examples/README.md)：仅用于说明语义的例子；不代表可执行合同。
- [`changelog/`](changelog/README.md)：共享规范变更记录入口。

## 权威关系

根级契约目录解释公开边界；子项目内部文档解释内部实现。发生冲突时，先暂停受影响的跨项目变更，由提供方、消费方和根级协调者共同确认；未批准的提案不能被当作稳定接口使用。

桌面编曲开发版扩展见[片段、事务与音频引用](integration-agent/DESKTOP_EDITS.md)。创作审查见[联合乐句复核](integration-agent/PHRASE_REVIEW.md)与[音源能力查询](integration-agent/SOUND_CAPABILITIES.md)。

v5 批 3 冻结接口见 [工程 2.0](engine-integration/PROJECT_2.md)、[音源身份](engine-integration/SOUND_V2.md)和[候选事务与混音](engine-integration/CANDIDATE_MIX.md)。
