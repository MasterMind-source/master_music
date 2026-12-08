# A06 能力需求契约提案与模拟夹具

状态：`PASS → HUMAN_REVIEW`（AG3）  
日期：2026-11-29  
范围：`music_agent_core` ↔ `music_integration` 公开边界

## 1. 目标与边界

本轮基于 A00–A05 的真实源码、测试和根级契约规范，完成 7 项能力需求审计，提交根级 `AIP-001`（`PROPOSED`）、项目内 `ADR-004`（`PROPOSED`），并用高保真 `Eip001FaultSimulator` 驱动七类公开报文。未修改 `music_integration/`、`headless_music_engine/`、`archive/v1/` 或历史验收报告；未读取或写入宿主 Pi 配置、会话和凭据。

## 2. 能力需求审计结论

| need_id | 状态 | interface_proposal_id | 映射 | 实证 |
|---|---|---|---|---|
| `agent.need.capability_discovery` | `independently-tested` | `AIP-001` | direct-match | `tests/a04.test.ts` |
| `agent.need.project_lifecycle_summary` | `independently-tested` | `AIP-001` | composed | `tests/a04.test.ts` |
| `agent.need.arrangement_write` | `independently-tested` | `AIP-001` | composed | `tests/a04.test.ts` |
| `agent.need.local_revision_protected` | `independently-tested` | `AIP-001` | semantic-conversion | `tests/a05.test.ts` |
| `agent.need.sound_mix_render` | `independently-tested` | `AIP-001` | composed + semantic-conversion | `tests/a04.test.ts`, `tests/a05.test.ts` |
| `agent.need.audition_playback` | `independently-tested` | `AIP-001` | direct-match，可选降级 | `tests/a05.test.ts` |
| `agent.need.analysis_feedback` | `independently-tested` | `AIP-001` | 可选组合 + semantic-conversion | `tests/a05.test.ts` |

审计确认：每项都保留真实保护范围、优先级、证据路径和 TUI 可观测性约束；没有一项标为 `integration-verified`。

## 3. 契约提案与决策记录

- 根级提案：[`contracts/integration-agent/AIP-001_agent_core_capability_needs.md`](../../../contracts/integration-agent/AIP-001_agent_core_capability_needs.md)，状态 `PROPOSED`。
- 项目 ADR：[`docs/adr/ADR-004_integration_port_and_contract_proposal.md`](../adr/ADR-004_integration_port_and_contract_proposal.md)，状态 `PROPOSED`。
- 根级索引仅新增一行 `AIP-001`；L0 原则和 Engine `EIP-001` 未修改。
- L2 草案固定了版本化 `stdio JSONL` 请求/响应信封、幂等 `operation_id`、`expected_revision`、取消、deadline、统一错误分类、批量部分失败与 `RECOVERY_REQUIRED` 语义。
- Agent Core 独占事件日志与设计记录；Integration 不读内部文件。公开报文只传 opaque ID、相对 artifact 和可验证摘要。
- 夹具内部 fault 注入只用于复现实测边界，未进入 AIP-001 公开字段。

## 4. 七类可执行夹具

入口：[`examples/contract_samples/verify_contract_samples.ts`](../../examples/contract_samples/verify_contract_samples.ts)。

| 类别 | 夹具 | 真实核对 |
|---|---|---|
| 成功 | `01_success.jsonl` | discover、建轨、MIDI 写入、artifact |
| 能力不可用/不支持 | `02_unavailable.jsonl` | Dummy 试听返回 unavailable 与离线降级提示 |
| 非法输入 | `03_invalid_input.jsonl` | 越界音高拒绝且 revision 不变 |
| 并发/播放冲突 | `04_playback_conflict.jsonl` | 播放中混音写入拒绝 |
| 批量部分失败 | `05_partial_failure.jsonl` | 保留已完成步骤，返回失败索引和恢复提示 |
| 状态不确定 | `06_uncertain_recovery_required.jsonl` | 保存核验不确定，生成 `RECOVERY_REQUIRED` |
| 七类保护局部修订 | `07_protected_local_revision.jsonl` | RevisionPlan、边界长音策略、7 类保护 Diff |

脚本还生成 `tui_public_events.jsonl`，覆盖 `task_progress`、不可变 `approval_request`、`artifact_ready`、`task_blocked`、`task_settled`、`abort_requested`、`steer_queued`，并经隔离 Pi `TuiBase` 离线投影。

## 5. 零泄露与宿主隔离

黑盒扫描覆盖全部七类公开请求/响应、事件样例、AIP-001 和 ADR-004，拒绝内部宿主标识、私有文件路径、宿主绝对路径和伪造凭据模式。样例只使用 opaque 引用与相对 artifact；TUI 快照来自事件投影，不读取事件日志或工程内部文件。

`reference/pi/` 只读目录保持干净；宿主 Pi 快照差异必须为 `HOST_PI_SNAPSHOT_DIFF=0`。A06 没有修改任何下游项目或历史报告。

## 6. 回归命令与结果

```text
./scripts/check_env.sh              PASS
./scripts/build.sh                  PASS
npm run check                       PASS
npm run contract-samples            PASS
HOST_PI_SNAPSHOT_DIFF=0             PASS
reference/pi/ 只读干净                PASS
```

`npm run check` 包含 A01–A05 测试和 A06 7 类契约夹具；脚本输出：

```text
SEVEN_CONTRACT_SAMPLES_PASS=PASS
NO_INTERNAL_LEAKAGE_CHECK=PASS
TUI_PUBLIC_EVENT_MAPPING=PASS
```

## 7. 待与 `music_integration` 联合评审的问题

1. 能力快照 TTL、provider 版本、指纹和多提供者聚合标识。
2. opaque session/track/artifact 引用及 revision 的跨项目格式。
3. 批量部分失败的逐步终态、恢复索引和幂等键。
4. `uncertain` 后统一只读核对操作与重启/断线终态。
5. 七类 protection scope、跨边界长音保留和回读粒度。
6. 实时试听/离线渲染切换及播放中写保护的编排位置。
7. 音源、混音、分析指标及事实/启发式/人工证据的版本化转换。
8. 相对 artifact URI、哈希、历史保留和覆盖保护。
9. 取消与 deadline 的进程重启、断线、重复请求语义。
10. 首次真实联调最小场景及同版本契约证据归档方式。

## 8. 停止点

A06 交付停在 `HUMAN_REVIEW`（AG3）。在人工批准 AIP-001 并完成联合评审前，不启动 A07，也不把提案或需求提升为 `STABLE` / `integration-verified`。
