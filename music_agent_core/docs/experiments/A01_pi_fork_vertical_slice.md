# A01 可控 Pi 内核与最小 TS 垂直切片

状态：`PASS`，停止点：`HUMAN_REVIEW`

## 基线与隔离

- 上游：`badlogic/pi-mono@v1.7.0`，`fb0fe823539f6d04850f6e34748c01f01f212e1f`。
- `reference/pi/` 保持只读且未写入；`scripts/build.sh` 只复制 coding-agent 的依赖闭包到 git-ignored `build/pi-v1.7.0/`。
- 启动硬断言覆盖 `HOME`、XDG 四目录、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`；路径不会落入宿主 `~/.pi` 或 `/home/master/data/apps/ai/agent/pi`。

## 实现证据

- `packages/runtime-core`：严格未知字段拒绝的版本化 `TaskEventEnvelope`、不可变 `approval_request`、工具 allowlist/二次 hard deny、路径沙箱、secret/宿主绝对路径脱敏、`TaskViewModel`/纯渲染快照。
- `packages/integration-port`：离线 `ScriptedMockProvider` 与 `OfflineMockCapability`，无网络和 API Key。
- `packages/pi-core`：隔离环境断言与受控切片装配。
- 垂直流：输入任务 → `simulate.capability` → `WAITING_USER` 审批卡 → 批准 → `artifact_ready` → `task_settled(VERIFIED)`。
- RPC headless 与 CLI Batch 消费相同事件序列；Batch 遇 `WAITING_USER` 返回退出码 75 和待审批 ID，不永久挂起。
- TUI 无终端/无键盘/离线快照覆盖 `ACTIVE`（steer queued）、`WAITING_USER`、`BLOCKED`（abort）与 `DELIVERED`。

## 验证命令

```bash
./scripts/check_env.sh
./scripts/build.sh
npm run check
```

结果：`ISOLATED_PI_BUILD=PASS`、`HOST_PI_SNAPSHOT_DIFF=0`、A01 测试 `6 passed / 0 failed`。

## 边界与下一阶段风险

- 本轮没有修改上游 Pi 源码；所有差异在 Agent Core 适配层，详见 [`../PI_KERNEL_DIFFS.md`](../PI_KERNEL_DIFFS.md)。
- Runtime 仍是最小内存事件流，A02 需要补齐持久化 `TaskEventLog`、五态引擎、Proof Gate、Loop Guard、`uncertain` 恢复和高保真故障模拟器。
- AI provider catalog 在上游 Release 源码快照中未携带生成 JSON；构建脚本仅在隔离 build 中生成空 catalog 占位并以 `--noCheck` 编译，A02 前需决定是否固定完整离线 catalog。
