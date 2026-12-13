# 接口与能力登记索引

状态：`STABLE`（**v1.5**，2026-12-04 在 v1.2–v1.4 基线上完成 V2.4/V2.5 通用编排与学习、以及 V3.0 Phase 1+2 前置标定/分轨审计/Anchor 门控/`ArrangementSpec` 与 4 大扩展插槽全栈落地，保持 Engine 零改动与 v2 10 工具不膨胀）

## 接口提案最小记录

每个提案使用唯一 ID，并至少记录：

- 提出者、提供方、消费方和用途
- 输入与输出的语义（不要求本轮给出具体结构）
- 前置条件、成功与失败语义
- 状态所有权、副作用、能力限制
- 当前版本或修订标识，以及兼容性影响
- 示例、测试证据和待决问题
- 生命周期状态：`PROPOSED → DRAFT → EXPERIMENTAL → STABLE → DEPRECATED`

`STABLE` 必须有真实提供者和消费者对同一版本完成契约测试、真实联调和变更审批记录。Mock 通过不等于稳定。未获审核的规范不得标记为冻结。

## 当前边界入口

| 边界 | 契约入口 | 提供方 | 主要消费方 | 当前状态 |
|---|---|---|---|---|
| Engine ↔ Integration | [`engine-integration/EIP-001_headless_engine_core_capabilities.md`](engine-integration/EIP-001_headless_engine_core_capabilities.md) | Engine (`headless_music_engine`) | Integration (`music_integration`) | **`STABLE` (v1.1)** |
| Integration ↔ Agent Core | [`integration-agent/AIP-001_agent_core_capability_needs.md`](integration-agent/AIP-001_agent_core_capability_needs.md) | Integration (`music_integration`) | Agent Core (`music_agent_core`) | **`STABLE` (v1.5)** |

2026-12-13 · [AIP-PHRASE-01 联合乐句复核](integration-agent/PHRASE_REVIEW.md) 为 EXPERIMENTAL 修订 4，含乐句连接证据、受保护的范围执行与中间件候选。

V3.0 Phase 1 + Phase 2 通用编曲前置流程与扩展插槽证据（2026-12-04，归档标签 `v3.0-p2-stable`）：
- Engine（冻结 0 改动，保持 `7cc1000`）：15 步全量回归 PASS。
- Integration（`I10`–`I13` @ `b96c015`）：通用声明式编排与胶水引擎（`acoustic_folk`/`light_orchestral`/`learn_arranger`）、建议式音色验活标定 `music_sound(action="calibrate")`、停播渲染型 `music_analyze(mode="stem_audit")`、LIL/CTnCTR/PCS 符号审计、`ArrangementSpec` 编曲规格书、4 大个性化扩展插槽默认实现与 `seam_list`/`generic_seam`（**83/83** 回归全绿，严格保持 `v2` 10 工具）。
- Agent Core（`A15`–`A17` @ `7c90535`）：`FullSongOrchestrator` 泛化 `glue_roles`、带指纹失效的整段 Anchor 质量门控、`stem_audit` 恢复门保护、以及 `ArrangementSpec` 共享 `groove_grid` 与减法预算指导（**112/112** 回归全绿 + 5 段三层总回归 PASS + `v30_demos` 真实模型双曲验证 PASS）。

V2.3 整曲编曲与曲式扩展证据（2026-12-01，变更记录见 [`changelog/2026-12-01_V2.3_contracts_v1.2.md`](changelog/2026-12-01_V2.3_contracts_v1.2.md)）：
- Engine（冻结 0 改动，保持 `dcf98ab`）：沿用现有 DAW 原语，V2.3a 在上层显式补偿跨界音符、`CC64` 闭合与 `form_audit` live session 取数。
- Integration（`I07` @ `2117cf5` + `I08` @ `f68dbe8`）：`FormEngine` 6 类内置曲式 + `FormLibrary` 原子 CRUD + 分级降级 `learn_form` + `Style × Form` 256 小节蓝图 + `copy_section` / 幂等 `apply_transition` + 分段宏结构审计 `form_audit`（**31/31** 回归全绿，保持 `v2` 10 工具不膨胀）。
- Agent Core（`A13` @ `d5ca092` + `J8` @ `2c224a5`）：`FullSongStateMachine` + Anchor-First `SectionChunkPlanner` + `MusicInvariantsMemory` v2（兼容 v1 迁移）+ 精确 `copy_section`/`apply_transition` 锁保护 + TUI `/form` 与 `/lock section`（**73/73** 回归全绿 + `J8` 48 小节三层整曲实测 PASS）。

V2.1 / V2.2 增量演进证据（2026-12-01，变更记录见 [`changelog/2026-12-01_V2.2_contracts_v1.1.md`](changelog/2026-12-01_V2.2_contracts_v1.1.md)）：
- Engine（`E11–E12`）：动态音源注册表（SF2 自动 `phdr` / LV2 发现 / `sound_preview` / `fallback_sound_id`）、全量 `request_id` 响应回显、`export_stem` 冷启动修复、受限 `sound_scan` 与 `flock+fsync` manifest 持久化。
- Integration（`I04–I06`）：精简高内聚 **`v2` 10 复合工具集**（`compat` 保留 27 工具零破坏）、`EngineAdapter` 串行队列 + `request_id` 精确匹配、`music_sound` 白名单沙箱、开工程态隔离预览、完整 `checkpoint_restore`、罗马数字和弦展开与小节级真实和声提取、`music_revise` 语义修订与 `export_all_stems`（22/22 回归全绿）。
- Agent Core（`A11–A12 + J6–J7`）：日常入口默认启用 `v2` 10 工具 + 确定性持久化工作区 `build/workbench/<taskId>`、`MusicInvariantsMemory` 落盘与 `/lock` 工具层硬拦截（`locked_scope_violation`）、全量 `v2ToolSchemas`、`ModelRouter`/`withExponentialBackoff`/`ExecutionTracer` 全接线（67/67 回归全绿 + `J6`/`J7` 真机验收）。

J5 正式收敛证据（2026-11-30，变更审批见 [`changelog/2026-11-30_J5_eip001_aip001_stable.md`](changelog/2026-11-30_J5_eip001_aip001_stable.md)）：
- Engine（`E00–E09 + E08.2`）：11 项能力全部 `integration-verified`，含 28 种 GM 预设 + Ch10 鼓组 + MIDI CC + JACK/Dummy 试听，入口 [`headless_music_engine/docs/INTEGRATION_READINESS.md`](../headless_music_engine/docs/INTEGRATION_READINESS.md) 与 [`E09_gm_presets_drums_and_cc.md`](../headless_music_engine/docs/experiments/E09_gm_presets_drums_and_cc.md)。
- Integration（`I00–I03 + J2/J5`）：TypeScript 内核 + **18 工具**标准 stdio MCP Server（含 `music_analyze_audio`、`music_analyze_midi`、`music_audition` 与全区间 `export_stem`），入口 [`music_integration/docs/DESIGN_MCP_SLICE.md`](../music_integration/docs/DESIGN_MCP_SLICE.md)。
- Agent Core（`A00–A10 + J1–J4`）：7 项需求全部 `integration-verified`，原生隔离 Pi v1.7.0 `InteractiveMode` TUI + 16–64 小节专业编曲与自检闭环 + 较 J1 降 86.7% input tokens 的 `A10` 优化，见 [`J1`](../music_agent_core/docs/experiments/J1_multi_instrument_e2e_report.md)、[`J2`](../music_agent_core/docs/experiments/J2_tui_mcp_live_audition_report.md)、[`J3`](../music_agent_core/docs/experiments/J3_full_form_and_self_check_report.md)、[`J4`](../music_agent_core/docs/experiments/J4_pi_perf_benchmark_report.md)。

## 能力供需登记

本轮只建立字段，不填入未经验证的能力。各项目可在自己的文档或后续提案中维护登记，并在这里链接已评审版本。

**Engine 能力供给记录**

```text
capability_id:
provider: headless_music_engine
status: planned | implemented | independently-tested | integration-verified
operation_semantics:
preconditions:
limitations:
side_effects:
evidence:
interface_proposal_id:
open_questions:
```

**Agent Core 能力需求记录**

```text
need_id:
consumer: music_agent_core
status: planned | implemented | independently-tested | integration-verified
music_scenario:
required_input_semantics:
expected_result:
protection_scope:
priority:
evidence:
open_questions:
```

**Integration 匹配/差异记录**

```text
match_id:
engine_or_provider_capability:
agent_need:
classification: direct-match | composed | semantic-conversion | unsupported | needs-validation
mapping_summary:
known_gaps:
next_evidence:
related_proposals:
```

不得把不可用能力登记为已可用；原子操作和组合能力都可以存在，不要求工具一一对应。

## 轻量变更流程

1. 任一项目提出需求、供给或语义变更，并在对应边界入口记录影响。
2. Integration 汇总供需匹配和差异；提供方与消费方共同评审涉及双方的公开契约。
3. 发现冲突时，提交根级协调和用户决策；在结论前保持原状态，不并行覆盖。
4. 对稳定接口使用明确版本和兼容性规则；不得由单方破坏性修改。
5. 变更结论写入 `changelog/`，并更新受影响提案、登记和测试证据。

未来独立仓库如何固定契约版本（可追溯快照、依赖包或其他方式）留待实际拆分时决定。

## 独立测试与首次联调门槛

- Engine：使用独立客户端测试真实引擎。
- Integration：使用模拟提供者和测试客户端，验证适配、转换和组合语义。
- Agent Core：使用模拟 Integration 或公开能力提供接口，验证规划、决策、反馈和记录。

后续各方从同一版本契约生成或维护可核对的样例，覆盖成功、无能力、非法输入、失败和状态不确定。写入类能力还要讨论幂等、并发、局部修改保护和恢复语义。模拟器不能代替真实音乐工程验证。

首次真实联调应选择一个最小而有意义的音乐场景，例如创建工程、写入一小段 MIDI、回读、保存和渲染；这是建议门槛，不是冻结的工具清单。各项目形成第一批匹配能力即可申请联调，不必等待全部能力完成。

真实音乐生成或修订的交付，除工程、试听音频和技术报告外，还应保留独立 Markdown 音乐设计与决策记录及路径，并区分工程技术质量、音乐结构质量和人工试听反馈。

- AIP 音源能力增量（EXPERIMENTAL）见[音源能力查询](integration-agent/SOUND_CAPABILITIES.md)，同时记录 Lite 的只读映射事实。
- [作曲与合奏证据增量](integration-agent/COMPOSITION_REVIEW.md)（EXPERIMENTAL）涵盖预设目录、角色提示、相对运动草图与双声部时序对照、相对构思、匿名选材、候选推演、完整音程交叉核对、收束与声部路径复核、候选与发展句及伴奏对照、会话构思引用和已写乐段转折复核、段内占时、末段覆盖、合奏证据和 Lite 空白工程拍号设置，未提升稳定级别。
