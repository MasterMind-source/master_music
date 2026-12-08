# A00 Pi 六大控制项实测矩阵

状态：`PROPOSED_EVIDENCE`，等待 AG1 人工评审  
基线：`badlogic/pi-mono@v1.7.0`，`fb0fe823539f6d04850f6e34748c01f01f212e1f`  
探针模式：只读 `reference/pi/` + 临时可写构建副本；无网络模型、无 API Key、无宿主 Pi 调用

## 1. 隔离前置条件与证据

所有探针进程均显式使用以下环境变量；`PATH` 仅用于找到 Node/pnpm，命令正文没有调用 `pi` 或 `/home/master/.local/bin/pi`：

```text
HOME=<tmp>/home
XDG_CONFIG_HOME=<tmp>/xdg-config
XDG_DATA_HOME=<tmp>/xdg-data
XDG_STATE_HOME=<tmp>/xdg-state
PI_CODING_AGENT_DIR=<tmp>/pi-agent
PI_CODING_AGENT_SESSION_DIR=<tmp>/pi-sessions
PI_OFFLINE=1
CI=true
```

宿主 `~/.pi` 在首个隔离探针前、最后一个隔离探针后分别执行只读 `find -P` 文件列表/mtime 快照与根目录 `stat`。两个列表和根 `stat` 均 `cmp` 相同：

```text
HOST_PI_SNAPSHOT_DIFF=0
before entries=25645
after entries=25645
```

快照文件：[`host_pi_snapshots/`](host_pi_snapshots/)。这证明本轮探针对宿主主力 Pi 的文件列表、大小、权限、mtime、ctime 均为零变化。

## 2. 总矩阵

| 控制项 | 原生能力与实测 | A00 结论 | 路线 II 最小改造 |
|---|---|---|---|
| 停止拦截 / Completion Gate | `turn_end`、`agent_before_settle` 可追加结构化 entry 并请求一次 continuation；`agent_settled` 是最终通知 | 原生钩子可承载 Gate 边界 | 在可控副本/Runtime 加 proof hash、预算和重复指纹 Loop Guard；不改原生边界签名 |
| 工作记忆 / 压缩 | `context_with_system` 变换完整 transcript；`session_before_compact` 可取消或提供自定义 summary；SessionManager 有 branch/compaction projection | 原生钩子可承载派生 WorkingMemory 注入与压缩摘要 | 由 Agent Core 生成只读投影；在副本中加 schema/version/hash 校验，不能把 WorkingMemory 写成真相 |
| 工具硬拦截 / 去 coding 化 | `tool_call` 在执行前可返回 `{block, reason, terminate}`；`setActiveTools` 可收缩工具集 | 原生钩子足以做前置阻断 | 音乐模式默认 allowlist、禁用 bash/read/edit/write；在 Runner 前增加二次 hard deny 和路径检查 |
| 离线确定性 Mock Provider | SDK/Extension 支持 `registerProvider`；Agent faux provider 可重放 stop/tool/usage；无网络 `PI_OFFLINE=1` | 原生注册/模型运行时可用 | 将 faux provider 固定为测试 fixture，记录 provider profile、usage、abort 事件；不设计不存在的 RPC 动态注册 |
| 流式 `abort` / 边界 `steer` / `follow_up` | Agent/Session 有 `abort()`、steer/follow-up 队列；RPC 有对应命令并以 `agent_settled` 收口 | 原生行为可用 | Runtime 将 abort 标为硬取消、steer/follow_up 标为边界队列，并把队列/生效事件写入 TaskEventLog |
| 宿主隔离 + TUI/RPC/Batch | `PI_CODING_AGENT_DIR`/`--agent-dir` 覆盖配置目录；RPC 等待 `agent_settled`；TUI renderer 可无真实终端测试 | 配置与事件边界可复用，TUI 控制面可投影 | 加启动前环境断言、TaskEventEnvelope、离线 TaskViewModel/Renderer、不可变审批卡；P2/P3 旁路默认禁用 |

## 3. 探针 1：停止拦截（Completion Gate）

### 源码证据

- `packages/coding-agent/docs/extensions.md:663-695`：`agent_before_settle` 是最终 actionable boundary，可追加 entries 和请求一次 continuation；`agent_settled` 只作最终通知；abort 时 continuation 被抑制。
- `packages/coding-agent/docs/extensions.md:746-750`：boundary proposal 会验证，`continue: true` 只保证一次下一次 provider request；无条件返回会形成 endless loop。
- `packages/coding-agent/src/core/extensions/types.ts:1051-1066`：`BoundaryResult`、`AgentBeforeSettleEvent`、`AgentSettledEvent` 的真实类型。

### 隔离实测

```text
node <vitest>/vitest.mjs run test/suite/agent-session-boundaries.test.ts
```

结果：边界套件在 coding-agent 临时副本中通过；同一批联合测试总计 `Test Files 3 passed | 1 skipped`、`Tests 45 passed | 8 skipped`。`agent_before_settle`、`turn_end`、abort 抑制 continuation、settled 收口均由上游套件覆盖。

### 判定

`PASS（原生钩子）`。A00 不修改 Pi 边界；A01/A02 只在可控副本与 Runtime 层加入：每次 settle 最多一次 remediation、proof hash/error fingerprint 去重、预算耗尽转 `PARTIAL/BLOCKED`。这属于可控内核/Runtime policy 改造，不是对原生 hook 的重定义。

## 4. 探针 2：工作记忆与压缩

### 源码证据

- `packages/coding-agent/docs/extensions.md:352-355,827-836`：`context_with_system` 在完整 transcript（含 system）上执行，工具和 prompt 状态由 Pi 重建。
- `packages/coding-agent/docs/compaction.md:297-331`：`session_before_compact` 可读取 preparation、branch entries、reason/willRetry/signal，并 cancel 或返回自定义 compaction summary。
- `packages/coding-agent/src/core/session-manager.ts:91-116,1515-1520,1596-1639`：compaction/branch-summary 是 append-only entries，`buildSessionProjection()` 从当前 branch 派生模型上下文，`branch()`/`branchWithSummary()` 创建分支。

### 隔离实测

```text
node <vitest>/vitest.mjs run test/compaction-extensions.test.ts test/suite/agent-session-boundaries.test.ts
```

结果：compaction extension、手工/threshold/overflow reason、custom summary/cancel、branch projection 相关测试通过；联合结果包含在 `45 passed / 8 skipped` 记录中。Agent 核心 41/41 测试也验证 append-only transcript 和队列行为。

### 判定

`PASS（原生钩子 + Agent Core 派生投影）`。WorkingMemory 不写入 Pi Session；由 `TaskEventLog + session_id/branch_id` 纯函数派生。需要改造的部分是副本中的投影 schema/version/hash 与跨压缩不变量检查，而不是重写 SessionManager。

## 5. 探针 3：工具硬拦截与去 coding 化

### 源码证据

- `packages/coding-agent/src/core/extensions/types.ts:1222-1294`：`tool_call` 在工具执行前触发，覆盖 bash/read/edit/write/grep/find/ls/custom。
- `packages/coding-agent/src/core/extensions/types.ts:1483-1491`：返回 `block`、`reason`、`terminate` 的真实结果类型。
- `packages/coding-agent` 的 `setActiveTools`/active-tool prompt 更新测试证明工具集可在下一次 request 前收缩。

### 隔离实测

```text
node <vitest>/vitest.mjs run test/suite/agent-session-model-extension.test.ts test/suite/regressions/5998-blocked-tool-terminate.test.ts test/system-prompt-updates.test.ts
```

结果：`Test Files 2 passed`、`Tests 20 passed` 的 `tool_call` block/terminate 套件通过；联合边界测试另有 `system-prompt-updates` 覆盖 active tool 变更。没有启用 coding-agent 默认 CLI 作为探针入口。

### 判定

`PARTIAL（原生阻断可用，音乐安全边界仍需路线 II）`。原生 hook 能阻断执行，但 Pi 默认 coding 工具仍存在，不能把“默认工具关闭”误写为已完成。A01 必须在可控副本/宿主层：

1. 只注册音乐 allowlist；
2. 通过 `tool_call` 二次阻断所有 bash/read/edit/write 等 coding fallback；
3. 对工程、artifact、symlink/hard-link、secret/绝对路径执行代码检查。

## 6. 探针 4：离线确定性 Mock Provider

### 源码证据

- `packages/coding-agent/src/core/extensions/types.ts:1870-1931`：`pi.registerProvider(provider)` 与 `pi.registerProvider(name, config)` 的 Extension API；注册在 startup extension load 后可立即生效。
- Agent `StreamFn`/faux provider 测试使用 `createAssistantMessageEventStream()` 重放 stop、toolUse、usage 和 error/aborted。

### 隔离实测

```text
PI_OFFLINE=1 node <vitest>/vitest.mjs run test/e2e.test.ts
PI_OFFLINE=1 node <vitest>/vitest.mjs run test/model-registry.test.ts
```

结果：Agent faux provider `Test Files 1 passed / Tests 10 passed`；Provider registry `Test Files 1 passed / Tests 89 passed`。两者均无 API key、无网络模型调用；模型注册、虚拟响应、tool call、stop reason、usage 事件均可重放。

### 判定

`PASS（原生 SDK/Extension）`。测试 fixture 使用 `ModelRuntime`/faux provider；未来 Python Integration 只走版本化 stdio JSONL 端口，不把 `registerProvider` 虚构成 RPC 动态命令。

## 7. 探针 5：中断与中途纠偏

### 源码证据

- `packages/coding-agent/src/modes/rpc/rpc-client.ts:193-228`：`prompt`、`steer`、`followUp`、`abort` 命令与 disposition。
- `packages/coding-agent/src/modes/rpc/rpc-client.ts:467-505`：`waitForIdle`/`collectEvents` 以 `agent_settled` 为最终收口。
- `packages/coding-agent/docs/json.md:45-56,121`：JSON/RPC 事件的 `agent_settled.aborted` 与 steering/followUp queue update。

### 隔离实测

```text
node <vitest>/vitest.mjs run test/agent-session-concurrent.test.ts test/rpc-prompt-response-semantics.test.ts
```

结果：并发 Agent、流式 abort、steer/follow-up 排队及 RPC response semantics 在联合测试中通过；RPC/Batch 侧 `23 passed`，边界联合测试结果为 `45 passed / 8 skipped`。TUI 状态测试另外验证 abort/settled 状态渲染。

### 判定

`PASS（原生队列与 abort）`。A00 不改流式信号穿透；路线 II 只增加 TaskEventLog 事件映射、operation uncertain 标记和 UI 对“硬取消/边界纠偏”的明确区分。

## 8. 探针 6：宿主配置隔离与 TUI/RPC/Batch 共存

### 配置路径源码证据

- `packages/coding-agent/src/config.ts:609-650`：`PI_CODING_AGENT_DIR` 与 `PI_CODING_AGENT_SESSION_DIR` 是显式环境变量；`getAgentDir()` 优先读取环境变量，未设置时才回退 `homedir()/.pi/agent`。
- `packages/coding-agent/src/core/session-manager.ts` 的 session directory、branch 和 projection API 均接受显式目录/manager，不要求全局 `~/.pi`。
- `packages/coding-agent/src/modes/rpc/rpc-client.ts:467-505`：RPC 以 `agent_settled` 收口，适合与 TUI/Batch 共享事件语义。
- `packages/tui/src/tui.ts:595-652`：`TuiBase` 以显式 `Terminal` 和可选 `logDirectory` 构造，渲染入口是无副作用 `render(width)`；这为离线 Renderer/快照提供承载点。

### 硬编码路径审计

在 `packages/coding-agent/src`、`packages/agent/src`、`packages/ai/src`、`packages/tui/src` 搜索 `homedir()+.pi`、`join(..., ".pi")`、`PI_CODING_AGENT_DIR`：核心 coding-agent 配置路径只有可覆盖的 `getHomeAgentDir()` fallback。源码树中的 P2/P3 应用仍有 `~/.pi/p2*`、`~/.pi/p3*` 默认目录；它们不是本 A00 选定的 coding-agent 控制面，已记入 [`ADR-001`](../adr/ADR-001_pi_baseline_and_controlled_fork_strategy.md) 的安全改造清单，A01 前禁止启用。

### 隔离实测

构建和所有测试均使用第 1 节环境。TUI/RPC/Batch 证据：

```text
node <vitest>/vitest.mjs run test/interactive-mode-status.test.ts
## Test Files 1 passed, Tests 43 passed
node --test test/terminal.test.ts test/tui-render.test.ts
## tests 66, pass 66, fail 0
node <vitest>/vitest.mjs run test/rpc-prompt-response-semantics.test.ts test/program-status-reporter.test.ts
## Test Files 2 passed, Tests 23 passed
```

TUI Node 测试覆盖无真实终端的 render scheduling、bounded/differential rendering、overlay/cursor、crash log temporary fallback、OSC status；interactive status 43/43 覆盖 waiting/blocked/settled 展示。

### 判定

`PASS（配置边界与 TUI/RPC/Batch 可观测面）`，但 `TaskViewModel` 不是上游内置对象。A01 必须在 Agent Core 层定义统一 `TaskEventEnvelope`，用纯函数 `TaskViewModel` 投影 Pi/RPC/Batch 事件，再交给 Pi TUI `Renderer`；审批卡片、音乐 artifact 和保护 Diff 属于新增领域组件，不声称本轮已存在。

## 9. 六项控制边界的 AG1 决策

### 保留原生钩子

- `turn_end` / `agent_before_settle` / `agent_settled`
- `context_with_system` / `session_before_compact`
- `tool_call` / `setActiveTools`
- `registerProvider` / faux provider / `AbortSignal`
- `abort`、steer、follow_up、RPC `agent_settled`
- TUI `Terminal`/`TuiBase` 的显式 log directory 与纯 render 组件

### 需要可控副本或 Agent Core 最小改造

- Completion Gate 的 proof obligation、proof/error fingerprint、remediation budget、`VERIFIED/PARTIAL/BLOCKED/WAITING_USER`。
- 音乐模式默认工具 allowlist、去 coding 化二次拦截、路径/symlink/hard-link/secret redaction。
- `TaskEventEnvelope`、只读 `TaskViewModel`/`Renderer`、不可变审批卡和离线快照。
- `TaskEventLog` 与 Pi Session/Engine 三层所有权关联、WorkingMemory 派生投影。
- 启动时环境断言，禁止 P2/P3/宿主全局 `~/.pi` 旁路。

## 10. 最大风险与证据边界

1. 上游 `v1.7.0` 的原生 boundary 只能控制 Pi 对话循环，不能自动提供音乐领域 Proof、Engine revision 或人工试听证据。
2. `tool_call` 可阻断，但若不显式收缩 active tools，默认 coding 工具仍可能暴露；这必须在 A01 负例中验证。
3. `TuiBase` 有稳定的无终端 render 面，但上游没有音乐 Agent 的 `TaskViewModel`/审批卡；A00 只能证明投影可行性，不能把它标为已实现。
4. `PI_CODING_AGENT_DIR` 可隔离 coding-agent 核心；P2/P3 应用的独立默认路径需要在可控副本中禁用或改为同一显式目录。

## 11. A00 结论

六项控制项均已取得真实源码和隔离测试证据；其中 1、2、4、5、6 可直接复用原生边界，3 需要 Agent Core/可控副本补齐音乐安全 allowlist。建议 AG1 批准路线 II（独立可控二次开发副本 + 全 TypeScript 控制面），进入 A01 前先完成 `TaskEventEnvelope`、TaskViewModel 离线快照和去 coding 化负例。

## 12. 项目文档相对链接核验

对 `music_agent_core/docs/**/*.md`、`AGENTS.md` 与 `README.md` 中的相对 Markdown 链接做了存在性检查；外部 URL、锚点和只读上游 `reference/pi/` 自带文档不纳入项目文档范围：

```text
AUTHORED_DOC_RELATIVE_LINKS_CHECKED=55
AUTHORED_DOC_RELATIVE_LINKS_BROKEN=0
```

`reference/pi/` 保持上游只读原样，未为修复上游自带链接而改变基线内容。
