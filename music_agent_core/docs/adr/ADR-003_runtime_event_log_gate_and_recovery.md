# ADR-003｜Runtime Event Log、Completion Gate 与恢复边界

状态：`ACCEPTED`（AG2，人工批准于 2026-11-29）

批准记录：AG2 接受当前事件快照格式作为 Agent Core 内部基线；TUI 明确区分 `PARTIAL`（保留已验证成果并补齐缺口续做）与 `BLOCKED`（核对状态恢复后解除阻塞或分支重入）两类人工恢复入口；模拟器内部 fault identifiers 不固化为跨项目契约字段，公开边界仅暴露标准错误分类与恢复提示。

## 决策

Part 1 以磁盘 `TaskEventLog` 作为任务决策层唯一真相；Pi `SessionManager` 只拥有 transcript/branch，Integration 只拥有工程 revision、history 与 artifact。`WorkingMemory` 由事件日志和当前 Pi branch 纯函数派生，永不独立写入。事件日志采用单任务 owner lease、单调 sequence、checksum、临时文件 `fsync`、原子 rename 和目录 `fsync`。

Runtime 固定五态，`abort`、`steer`、`disconnect`、`crash`、`branch-fork` 为正交处理。Completion Gate 只读取 `ProofObligation`，每个 settle 边界最多一次 remediation；重复 proof hash、错误指纹或预算耗尽收口为 `PARTIAL/BLOCKED`。外部写操作按 `intent → call → terminal → readback_proof`，`uncertain` 与 `partial_failure` 进入 `RECOVERY_REQUIRED`，先只读核对，禁止自动重放。

真实 Pi 通过隔离 `build/pi-v1.7.0` 的 `createAgentSession`、`SessionManager`、`ModelRuntime` 和 Extension hooks 装配。Extension 固定 `setActiveTools([])`、`tool_call` hard deny、`context_with_system`、`session_before_compact` 与 `agent_before_settle`；离线 faux provider catalog 在隔离运行时注册。

## AG2 拍板结论

1. 接受当前事件快照格式作为 Agent Core 内部基线，公开契约字段留待 A06/AG3 提案。
2. `PARTIAL` 与 `BLOCKED` 使用不同的人工恢复入口。
3. simulator fault identifiers 保持内部实现细节，公开边界只暴露标准错误分类与恢复提示。
