# A05 局部修订保护与试听反馈闭环实验记录

状态：`PASS（模拟器全矩阵与离线 TUI 证据）`，停止点：`HUMAN_REVIEW`

## 实施范围

- `packages/music-domain/src/revision.ts` 增加严格拒绝未知字段的版本化 `RevisionPlan`。计划绑定 `engine_session_id`、基准 `engine_revision`、`parent_plan_id`、明确 `target_scope`、完整 7 类 `protection_scope` 与前后相邻小节/声部的音乐上下文摘要。
- `createRevisionCandidates` / `compareRevisionCandidates` / `adoptRevisionCandidate` 保留候选 branch、独立计划版本和证据摘要；`LocalRevisionOrchestrator` 将候选比较、保护 Diff、Artifact 和反馈投影到统一 `TaskEventEnvelope`，Pi TUI 离线快照可重放。
- `checkSevenScopeProtection` 是强制 `ProofObligation` 的输入。它核对 `notes`（含跨边界长音保留）、`expression`（模拟器不支持时显式 `unsupported`）、`sound`、`mix`、`timeline`、`artifact` 历史哈希、`project_meta`。任一非目标变更均返回 `BLOCKED` 并追加 `RECOVERY_REQUIRED`，不生成 `VERIFIED`。
- `HumanFeedbackLedger` 只接受严格绑定 `artifact_id + plan_version + engine_revision` 的 `HumanListeningFeedback`。Artifact 在技术渲染后保持 `human_listened=false`，收到匹配的真实反馈才变为 `true`；旧 revision 反馈进入 `WAITING_USER`，不会自动改最新工程。
- `auditionPlayback` 支持实时后端状态；Dummy 后端明确返回 `unavailable` 并引导绑定的离线 WAV。`analysisFeedback` 支持局部范围，能力不可用时返回清晰降级信息。
- 模拟器补充局部替换、试听控制、局部分析和历史 Artifact 路径覆盖拦截；设计记录使用 `wx` 追加版本写入，历史 Markdown 不覆盖。

## 自动化对抗证据

`tests/a05.test.ts` 覆盖：

1. 连续三轮定向修订（第 9–16 小节弦乐音符 → 音源 → 混音），七类保护零漂移、三份独立设计记录和三个历史 Artifact；首个 Artifact 经反馈后才标 `human_listened=true`。
2. 注入非目标钢琴混音变化，`mix` Diff 失败，整体保护失败并阻断交付。
3. 引用旧 Artifact revision 的反馈返回 `WAITING_USER` 和版本偏移摘要。
4. Candidate A/B 分支比较与 B 采纳，`parent_plan_id`、`plan_version`、`engine_revision` 保持一致。
5. Dummy 实时试听优雅降级离线 WAV，JACK 试听可用；局部分析不可用时清晰降级。
6. 真实 Pi `TuiBase` 离线快照包含候选比较、保护状态和绑定 Artifact 的反馈流。

测试输出包含：

```text
TUI_CANDIDATE_DIFF_FEEDBACK_FLOW=PASS
```

一键命令：

```bash
cd music_agent_core
./scripts/check_env.sh
./scripts/build.sh
npm run check
```

证据边界：全部证据来自 `Eip001FaultSimulator` 与隔离的 Pi TUI 构建，尚未与真实 `music_integration` 联调，因此能力状态最高标记为 `independently-tested`，不标记 `integration-verified`。
