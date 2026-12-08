# ADR-001｜Pi 稳定基线与可控二次开发策略

状态：`ACCEPTED`（AG1，人工批准于 2026-11-28）
日期：2026-11-28  
阶段：A00

批准记录：AG1 已批准 `badlogic/pi-mono@v1.7.0` / `fb0fe823539f6d04850f6e34748c01f01f212e1f`，采用路线 II（可控二次开发副本）。A01 只复制 core/tui/coding-agent 依赖闭包到 git-ignored `build/pi-v1.7.0/`，`reference/pi/` 保持只读；本轮未修改上游源码，因此没有需要放入 `patches/pi/` 的补丁。

## 决策

锁定 `https://github.com/badlogic/pi-mono` 的 `v1.7.0`，完整 commit SHA 为 `fb0fe823539f6d04850f6e34748c01f01f212e1f`，许可证为 MIT。源码只读固定在 `music_agent_core/reference/pi/`，detached HEAD，目录不进入 Agent Core Git 提交。

选定该 URL 是为了保留单一、可追溯的公共上游引用。A00 对比发现 `https://github.com/earendil-works/pi` 的同一 Tag 指向同一 commit tree（5244 个文件），两者不能以源码差异区分；`@earendil-works/*` 包名是该 Release 的发布命名空间，不建立第二份权威基线。

路线采用 **II：独立可控二次开发副本 + 全 TypeScript 控制面**：

```text
reference/pi/                 # 官方锁版，只读，不安装依赖，不写构建物
packages/pi-core/              # A01 起的受控 Pi 适配/必要内核改动
packages/runtime-core/         # A02 起的通用 Runtime
packages/music-domain/         # A03 起的音乐领域层
packages/integration-port/     # A04/A06 起的版本化外部端口
```

A00 不创建上述生产包，也不把参考源码复制成第二份可写树；A01 以锁定 SHA 为上游基线创建可审计的副本，并把每一项内核变化登记到 [`../PI_KERNEL_DIFFS.md`](../PI_KERNEL_DIFFS.md)。

## 证据

- 基线与构建：[`A00_pi_source_baseline.md`](../experiments/A00_pi_source_baseline.md)。
- 六项控制矩阵：[`A00_pi_control_matrix.md`](../experiments/A00_pi_control_matrix.md)。
- Node `v24.18.0` / pnpm `11.17.0` 隔离 unbundled coding-agent 构建通过。
- 宿主 `~/.pi` 探针前后快照 `HOST_PI_SNAPSHOT_DIFF=0`。

## 原生钩子清单（保留，不改签名）

1. `turn_end`、`agent_before_settle`、`agent_settled`：完成边界、一次 continuation 和最终通知。
2. `context_with_system`、`session_before_compact`：完整上下文变换与自定义 compaction。
3. `tool_call`、`setActiveTools`：工具执行前阻断与 active tool loadout。
4. `registerProvider`、faux provider、`AbortSignal`：离线模型和流式取消。
5. Agent/Session 的 `abort`、steer、follow-up 队列与 RPC `agent_settled` 收口。
6. TUI `TuiBase`/Terminal 的显式 log directory、overlay/render 生命周期。

## 受控副本的最小改造清单

1. 在 settle 边界接入通用 `ProofObligation`、proof/error fingerprint、一次 remediation 预算和交付 verdict；无条件 `continue` 必须被 Loop Guard 拦截。
2. 音乐模式启动时只启用 Agent Core allowlist，禁用 bash/read/edit/write 等 coding fallback；`tool_call` 之后再做一次 hard deny。
3. 统一 `TaskEventEnvelope`，以只读 `TaskViewModel`/`Renderer` 投影 TUI、RPC、Batch；审批请求不可变并绑定 plan/revision/protection。
4. 让 `WorkingMemory` 只能由 `TaskEventLog + Pi branch` 派生；不把它写成 Session 或 Engine 的第四份真相。
5. 启动前强制检查 `HOME`、XDG 四目录、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR` 均指向项目/临时隔离目录；不允许 P2/P3 应用旁路运行。
6. 在受控副本中补齐 instrumentation：环境审计、相对 artifact、secret/绝对路径脱敏、工具 allowlist 和离线快照输出。

## 宿主路径审计与改造台账

coding-agent 核心的 `getAgentDir()` 在 `packages/coding-agent/src/config.ts:609-650` 优先读取 `PI_CODING_AGENT_DIR`，未设置才回退到 `homedir()/.pi/agent`；本轮未发现绕过该环境变量的核心 hard-coded `~/.pi` 写入。源码树中的 P2/P3 应用仍有 `~/.pi/p2*`、`~/.pi/p3*` 默认路径，虽然各自有目录参数/环境变量，但不属于本阶段控制面，列为 A01 必须禁用或改造的旁路。

所有后续差异必须登记：文件、上游行号、改动目的、是否可由 Extension 替代、测试、回退方式和当前状态。空台账见 [`../PI_KERNEL_DIFFS.md`](../PI_KERNEL_DIFFS.md)。

## 未选方案

- **路线 I：只用原生 Extension/SDK，不改内核**：无法承载音乐模式的二次 hard deny、统一 TaskEventEnvelope、审计环境断言和可控 TUI 投影，保留为回退实验，不作为主线。
- **路线 III：外部 RPC 代理全部控制**：RPC 能发送 prompt/steer/follow_up/abort，但不能动态注册 Provider，也不能替代当前进程的 boundary continuation；会把状态和取消语义拆成双份，放弃。
- **漂移 `main`/`master`**：不可复现，放弃。

## 回退与批准门

若后续需要改动上游源码，必须以 `patches/pi/*.patch` 提交并回填台账；本轮适配层差异可独立回退，A01 已按批准门启动。
