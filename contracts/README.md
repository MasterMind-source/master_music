# 共享契约目录

本目录定义 Master Music 各子系统之间的公开接口边界，并维护跨模块共用的开放音色索引（`sound-registry`）。各子系统的内部实现、私有数据结构与测试工具由各自模块独立维护。

## 架构与核心规范

- [系统架构](../docs/ARCHITECTURE.md)：五层架构、十工具 MCP 协议面、双修订机制、候选事务与运行账本边界。
- [架构边界原则](principles.md)：Engine、Integration 与 Agent Core 之间的职责划分、依赖方向与状态所有权。
- [接口登记索引](interface-index.md)：当前稳定接口与扩展规范总览。
- [开放音色索引](sound-registry/open_sound_index.json)：桌面端、Integration 与 Agent Core 共用的音色包元数据。

## 边界目录

- [Engine ↔ Integration 契约](engine-integration/README.md)：核心引擎能力（[EIP-001](engine-integration/EIP-001_headless_engine_core_capabilities.md)）、[工程 Schema 2.0](engine-integration/PROJECT_2.md)、[用户音源与版本化绑定](engine-integration/SOUND_V2.md)、[候选事务与原子复合混音](engine-integration/CANDIDATE_MIX.md)。
- [Integration ↔ Agent Core 契约](integration-agent/README.md)：核心能力端口（[AIP-001](integration-agent/AIP-001_agent_core_capability_needs.md)）、[桌面编曲与混音扩展](integration-agent/DESKTOP_EDITS.md)、[参考曲工作流](integration-agent/V39_reference_workflow.md)、[分层编曲与参考响度校准](integration-agent/V40_learned_arrangement_balance.md)、[联合乐句复核](integration-agent/PHRASE_REVIEW.md)、[创作与曲式复核](integration-agent/COMPOSITION_REVIEW.md)、[音源能力查询](integration-agent/SOUND_CAPABILITIES.md)。
