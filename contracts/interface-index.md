# 接口与能力登记索引

本页汇总当前跨模块公开契约的提供方、消费方与覆盖范围。对外协议固定为 **10 个 MCP v2 顶层工具**、**Schema 2.0 工程格式**与 **`desktop_edit.version = 1`** 能力协商机制。

## 边界总览

| 边界 | 契约文档 | 提供方 | 消费方 | 覆盖范围 |
| --- | --- | --- | --- | --- |
| Engine ↔ Integration | [EIP-001 核心公开能力](engine-integration/EIP-001_headless_engine_core_capabilities.md) | `music_engine` | `music_integration` | 工程生命周期、轨道/MIDI、音源注册与离线渲染 |
| Engine ↔ Integration | [工程 Schema 2.0](engine-integration/PROJECT_2.md) | `music_engine` | `music_integration` / `music_desktop` | 版本兼容、2.0 音源绑定快照与总线图结构 |
| Engine ↔ Integration | [用户音源与版本化绑定](engine-integration/SOUND_V2.md) | `music_engine` | `music_integration` / `music_desktop` | 共享音源库、摘要校验、SF2/SFZ/WavKit 导入与重连 |
| Engine ↔ Integration | [候选事务与原子复合混音](engine-integration/CANDIDATE_MIX.md) | `music_engine` | `music_integration` / `music_desktop` | `mix_composite`、软饱和、输入增益、并行压缩、离线 GR 与真峰提交校验 |
| Integration ↔ Agent | [AIP-001 能力需求与端口](integration-agent/AIP-001_agent_core_capability_needs.md) | `music_integration` | `music_agent_core` / `music_desktop` | 10 工具语义、局部保护、审校与恢复契约 |
| Integration ↔ Agent | [桌面编曲与混音扩展](integration-agent/DESKTOP_EDITS.md) | `music_integration` | `music_desktop` | 片段编辑、选区力度、贝斯预览、MIDI 分页与导入、DAW 交接与 AI 混音回执 |
| Integration ↔ Agent | [参考曲工作流](integration-agent/V39_reference_workflow.md) | `music_integration` | `music_agent_core` / `music_desktop` | 参考音频/MIDI 读取、校准与可追溯素材资产 |
| Integration ↔ Agent | [分层编曲与参考响度校准](integration-agent/V40_learned_arrangement_balance.md) | `music_integration` | `music_agent_core` / `music_desktop` | 风格融合、局部重编曲与声部电平参照 |
| Integration ↔ Agent | [联合乐句复核](integration-agent/PHRASE_REVIEW.md) | `music_integration` | `music_agent_core` | 乐句连接证据与受保护范围修订 |
| Integration ↔ Agent | [创作与曲式复核](integration-agent/COMPOSITION_REVIEW.md) | `music_integration` | `music_agent_core` | 曲式结构、声部路径与合奏客观复核 |
| Integration ↔ Agent | [音源能力查询](integration-agent/SOUND_CAPABILITIES.md) | `music_integration` | `music_agent_core` | 音色能力只读元数据与映射事实 |

## 变更约束

- 跨边界破坏性变更须同步更新对应契约、能力位协商与双方回归测试。
- 新特性优先通过 `discover()` 能力位与版本字段向后兼容扩展，不随意增加顶层 MCP 工具数。
- 写入类能力须明确幂等键（`operation_id`）、预期修订（`expected_revision`）、保护锁与异常恢复语义。
