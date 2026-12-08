# Pi Kernel Diff Ledger

状态：A07；上游源码差异为 0，受控适配层差异已登记，A07 长程验收确认 reference/pi 仍只读。

A01 起每一项对 `packages/pi-core/` 或受控 Pi 副本的修改必须追加记录，至少包含：

```text
change_id:
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines:
reason:
native_hook_alternative:
security_or_state_impact:
tests_and_evidence:
rollback:
status: proposed | implemented | reverted
```

A00 只读 `reference/pi/`，没有写入任何内核差异。

## A01 受控适配层记录

```text
change_id: A01-PI-ADAPTER-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: packages/pi-core/src/index.ts; scripts/check_env.sh; scripts/build.sh
reason: 将锁版 Pi 依赖闭包复制到 build/pi-v1.7.0，并在启动前强制隔离 HOME/XDG/PI_CODING_AGENT_*；不启用 P2/P3 旁路。
native_hook_alternative: 原生配置目录可覆盖，但不能同时表达项目级环境断言与构建目录卫生，因此在适配层补充。
security_or_state_impact: 阻止宿主 ~/.pi、宿主 pi 可执行路径和未隔离会话目录进入进程；reference/pi 保持只读。
tests_and_evidence: scripts/check_env.sh 输出 HOST_PI_SNAPSHOT_DIFF=0；scripts/build.sh 构建 coding-agent 依赖闭包成功；A01 测试套件通过。
rollback: 删除 packages/pi-core/src/index.ts 与 scripts 中适配逻辑；不触碰 reference/pi。
status: implemented
```

## A03 真实 Pi 边界钩子与 MusicPlan TUI

```text
change_id: A03-PI-REAL-HOOKS-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: packages/pi-core/src/real-pi.ts; packages/runtime-core/src/runtime.ts; packages/runtime-core/src/tui.ts; packages/runtime-core/src/pi-tui.ts; packages/runtime-core/src/envelope.ts
reason: agent_before_settle 真实调用 Runtime CompletionGate，最多一次 remediation 并由 proof hash/预算熔断；session_before_compact 将 WorkingMemory 关键不变量、哈希与来源写入受控 compaction 摘要；TUI 展示 MusicPlan 审批卡及 PARTIAL/BLOCKED 不同恢复入口。
native_hook_alternative: A00 原生 hooks 已足够承载边界逻辑，无需修改 reference/pi；本项目适配层补充领域 ProofObligation 与只读 WorkingMemory 摘要。
security_or_state_impact: compaction 只写 TaskEventLog 派生的只读投影；审批卡只携带 opaque session/revision、保护范围和相对摘要；宿主 Pi 与 reference/pi 仍隔离。
tests_and_evidence: tests/a03.test.ts 真实隔离 Pi settle continuation/loop guard、compaction invariant summary 与 TUI_MUSICPLAN_APPROVAL_SNAPSHOT=PASS；全量 npm run check。
rollback: 删除 A03 hook 适配与 MusicPlan TUI 投影，保留 reference/pi 不变。
status: implemented
```

## A02 受控适配层与真实运行时桥接

```text
change_id: A02-PI-REAL-BRIDGE-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: packages/pi-core/src/real-pi.ts; packages/runtime-core/src/pi-tui.ts
reason: 通过 build/pi-v1.7.0 的 createAgentSession/SessionManager/ModelRuntime/Extension 与 pi-tui TuiBase 连接真实隔离运行时；注册离线 faux provider，关闭默认 coding tools，并挂载 tool_call、agent_before_settle、context_with_system、session_before_compact hooks。
native_hook_alternative: A00 已确认这些原生 hooks 足够承载控制面，因此没有修改 reference/pi 或生成 patches/pi。
security_or_state_impact: 所有目录、凭据、session 与构建产物均位于 build 隔离根；宿主 pi 与 reference/pi 不可达。
tests_and_evidence: A02 runtime/bridge/TUI 离线测试；scripts/check_env.sh 与 scripts/build.sh。
rollback: 删除 real-pi.ts/pi-tui.ts；不触碰 reference/pi。
status: implemented
```

`patches/pi/`：本轮为空；未发现需要修改锁版 Pi 源码的本体缺陷。

```text
change_id: A01-RUNTIME-BOUNDARY-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: packages/runtime-core/src/{envelope,security,tools,slice,tui,adapters}.ts
reason: 在 Pi 原生 tool_call/registerProvider/TUI render 边界之上提供统一事件信封、二次 hard deny、沙箱与无终端投影。
native_hook_alternative: A00 已证明原生 hook 可阻断和渲染，但不提供 Agent 的 TaskEventEnvelope、审批卡和脱敏策略。
security_or_state_impact: 未知字段拒绝；bash/read/edit/write/grep/find/ls 与未知工具拒绝；绝对路径、..、symlink、hard-link 拒绝；secret/宿主路径脱敏；审批对象冻结。
tests_and_evidence: tests/a01.test.ts 6/6 通过，覆盖 RPC/Batch/TUI、abort、steer、审批恢复与负例。
rollback: 移除 runtime-core 包；Pi 上游副本不含此改动。
status: implemented
```


## A07 收官核验

```text
change_id: A07-PI-VERIFICATION-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: scripts/run_all_tests.sh; tests/acceptance/a07_long_run_acceptance.ts; packages/runtime-core/src/pi-tui.ts
reason: 通过隔离 build/pi-v1.7.0 完成长程故障恢复、真实 TuiBase 全流程快照与 compaction hook 验收；不修改上游源码。
native_hook_alternative: 继续使用 A02/A03 已验证的原生 extension hooks，无需 Pi fork patch。
security_or_state_impact: 仅使用 build/isolation/，reference/pi 可写文件数为 0，宿主 Pi 零触碰。
tests_and_evidence: scripts/run_all_tests.sh；docs/experiments/A07_long_run_acceptance.md；docs/experiments/a07_tui_snapshots/。
rollback: 删除 A07 验收脚本和交接证据；reference/pi 不变。
status: implemented
```

## A10 对照 Codex 的 Pi 性能与长程执行优化

```text
change_id: A10-PI-PERF-001
upstream_sha: fb0fe823539f6d04850f6e34748c01f01f212e1f
files_and_lines: packages/pi-core/src/context-optimizer.ts; packages/runtime-core/src/budget.ts; packages/pi-core/src/real-pi.ts; packages/pi-core/src/music-tui-runtime.ts; packages/integration-port/src/mcp-client.ts
reason: 在不修改上游 reference/pi 内核的前提下消除 5 项实测性能瓶颈：修复 mcp-client/real-pi 对 music_batch.steps 数组展开缺陷并归一化步项格式；取消每次只读/常规写工具后的全量 inspect 回读并改为关键节点轻量 session_summary；为 discover/sound_catalog 增设会话短缓存与回包瘦身；保持 messages[0] 静态前缀以保护 Prompt Cache 并将超过 2 轮的历史 toolResult 折叠为单行不变量摘要；加入 ExecutionBudgetTracker 与 128k 默认上下文窗口。
native_hook_alternative: 完全通过原生 context_with_system、session_before_compact、tool 注册适配层实现；patches/pi/ 保持为空，无需修改 reference/pi。
security_or_state_impact: 全部压缩与折叠输出仍经 redactSecretsAndHostPaths 脱敏；32 轮确定性 compaction 保持 TaskEventLog 派生不变量与哈希完整；宿主 Pi 与 reference/pi 仍零接触。
tests_and_evidence: tests/a10_perf.test.ts（含 32 轮长程不变量压测）+ bash scripts/run_all_tests.sh + scripts/run_j4_perf_benchmark.ts。
rollback: 回退 A10 提交并移除 context-optimizer.ts / budget.ts；reference/pi 零差异。
status: implemented
```
