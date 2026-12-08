# A03 MusicPlan 与独立设计记录实验记录

状态：`PASS`，停止点：`HUMAN_REVIEW`

## 交付

- 新增 `packages/music-domain/src/index.ts`：风险自适应 `MusicBrief`、严格未知字段拒绝的版本化 `MusicPlan`、`Skeleton → Elaboration` 渐进细化、迁移钩子、三轨校验与 Runtime `ProofObligation` 注册。
- `MusicDesignLogWriter` 仅接受绝对受控目录与安全 `task_id`，固定按 `task_id/v{plan_version}.md` 写入；写入前清除 token/secret/password/API key 与宿主绝对路径，只保留 opaque ID 和相对 artifact。
- `TaskViewModel`/Pi `TuiBase` 投影展示 plan/version、保护范围、候选摘要和副作用摘要，并给出 `PARTIAL` 与 `BLOCKED` 不同恢复提示。
- `agent_before_settle` 真正调用 Runtime `CompletionGate`：缺口时注入一次结构化 proof gap continuation，重复 proof hash 或预算耗尽收口 `PARTIAL`；`session_before_compact` 将 `WorkingMemory` 不变量、hash 与 `TaskEventLog` 来源写入受控 compaction 摘要。

## 典型 MusicPlan 摘要

```text
plan_id=plan-a03-v1
plan_version=1
stage=Skeleton
key=C / scale=major / bpm=120 / time_signature=4/4 / total_bars=8
sections=Intro[1-4] → A[5-8]
roles=harmony,bass,rhythm
protection=notes,expression,sound,mix,timeline,artifact,project_meta
```

Elaboration v2 通过 `parent_plan_id=plan-a03-v1` 增加和声进行、声部音域、织体密度、混音空间意图与候选方案摘要。

## 脱敏 Markdown 摘要

```text
# Music Design Decision Record
- record_owner: Agent Core
## Intent and audited assumptions
## Musical concept and selection rationale
## Version evolution diff
## Three-way evaluation
### fact
### heuristic (advisory only)
### human_required
```

凭据和宿主路径会被替换为 `[REDACTED]` / `[HOST_PATH]`；输出路径由 Agent Core 控制，模型不能传入任意文件系统路径。

## 实测命令与证据

```bash
cd /home/master/data/workspace/develop/msater_music/music_agent_core
./scripts/check_env.sh
./scripts/build.sh
npm run check
```

结果：20 个测试通过（A01 7、A02 7、A03 6）；真实隔离 Pi settle/compaction 测试通过；真实 Pi TUI 审批卡离线快照输出 `TUI_MUSICPLAN_APPROVAL_SNAPSHOT=PASS`；宿主快照保持 `HOST_PI_SNAPSHOT_DIFF=0`，`reference/pi/` 未写入。

`AG2_HOOKS_WIRED=PASS`：真实 `agent_before_settle` 产生一次 remediation continuation，重复 proof 经 Loop Guard 收口 `PARTIAL`；真实 `session_before_compact` 摘要包含 `WorkingMemory` hash 与 `TaskEventLog` 来源。

## A04 进入注意事项

公开 MusicPlan/事件字段仍是 Agent Core 内部基线，不能在 A04 直接冻结根级契约；外部能力仍必须通过版本化端口。`heuristic` 只作提示，`human_required` 仍未试听，A04 应在执行编排前复核能力快照与恢复语义。
