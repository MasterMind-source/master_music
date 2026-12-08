# ADR-002｜全 TypeScript 控制面、状态所有权与安全边界

状态：`ACCEPTED`（AG1，人工批准于 2026-11-28）
日期：2026-11-28  
阶段：A00

批准记录：AG1 批准全 TypeScript 控制面与三层唯一真相（Pi `SessionManager`、Agent Core `TaskEventLog`、外部 Integration；`WorkingMemory`/`TaskViewModel` 仅为派生只读投影）。A01 已落实版本化 `TaskEventEnvelope`、不可变审批请求、去 coding 化 hard deny、路径沙箱和脱敏边界。

## 决策

控制面统一采用 TypeScript/Node：Pi 适配、Runtime、Gate、Checkpoint、TUI 投影、离线 Mock Provider、高保真模拟器和测试底座均在同一类型系统内分层维护。未来若 `music_integration` 使用 Python 或其他语言，只能作为独立外部进程，通过版本化 `stdio JSONL` 端口通信；不共享可写内存、Session 文件或工程目录。

建议工作区（A00 只冻结边界，不实现生产包）：

```text
packages/pi-core/          # Pi SDK/Extension/受控内核适配
packages/runtime-core/     # 5 态 Runtime、TaskEventLog、Gate、恢复
packages/music-domain/     # MusicBrief/Plan/Revision/设计记录
packages/integration-port/ # JSONL client、opaque IDs、错误映射
```

## 三层唯一真相

| 层 | 唯一权威 | 允许内容 | 禁止行为 |
|---|---|---|---|
| 对话层 | Pi `SessionManager` | transcript、Pi branch、compaction、tool/message entries | 不作为业务任务终态或外部工程真相 |
| 任务决策层 | Agent Core `TaskEventLog` | task、plan、decision、approval、protection、proof、feedback、artifact_ref | 不复制 Engine 私有文件/数据库 |
| 工程执行层 | 外部 Integration/Engine | opaque session/track/artifact、真实 `engine_revision`、持久化生命周期 | Agent 不直接写工程目录 |
| 派生视图 | `WorkingMemory` / `TaskViewModel` | 从 TaskEventLog + 当前 Pi branch 纯函数计算的压缩上下文和 UI 快照 | 不直接写入；更新只能追加事件 |

每条核心事件至少关联：`task_id`、`session_id`、`branch_id`、`sequence`、`plan_id`、`plan_version`、`operation_id`、`expected_revision`。A02 再补充 flock/lease、checksum、fsync、原子 rename 和损坏扫描。

## 统一事件信封（内部提案，不冻结根级契约）

A01 起定义 `TaskEventEnvelope`，供 TUI/RPC/Batch 共用：

```text
schema_version
 event_id / task_id / session_id / branch_id / sequence
 event_type: task_progress | task_waiting_user | artifact_ready |
             task_blocked | task_settled | abort_requested | steer_queued
 plan_version / operation_id / expected_revision
 payload (严格版本化、未知字段拒绝)
 evidence_status / delivery_verdict / created_at
```

`TaskViewModel` 只读消费事件信封；`Renderer` 输出稳定、可序列化快照。审批卡片绑定 `plan_version`、`expected_revision`、protection scope 和副作用摘要；过期卡片只能拒绝并要求重新生成。A00 已证明上游 TUI 的 render/overlay 面可以承载该投影，但本对象本身不是上游现成类型。

## Python/外部端口边界

JSONL 每行一个 request/response/event，至少包含：

```text
protocol_version
request_id
operation
payload (opaque IDs, relative artifact refs only)
expected_revision
cancel / deadline
status: succeeded | rejected | failed | uncertain
error_class / retry_hint
```

- 取消通过独立 `cancel` request 或父进程 AbortSignal 传播；客户端等待 terminal response 或 `uncertain`，不能把进程断开当作未执行。
- 超时、断线、批量部分成功统一进入 `RECOVERY_REQUIRED`；先只读核对，再决定重试或人工门。
- 不传绝对路径、凭据、私有 Engine 对象或可写共享目录；artifact 只传项目沙箱内相对引用和哈希。

## 安全信任边界

1. **宿主 Pi 隔离**：所有入口显式设置 `HOME`、`XDG_CONFIG_HOME`、`XDG_DATA_HOME`、`XDG_STATE_HOME`、`PI_CODING_AGENT_DIR`、`PI_CODING_AGENT_SESSION_DIR`；启动前检查 realpath 不落到宿主 `~/.pi` 或主力 Pi 源码。
2. **工具边界**：音乐模式只允许注册的音乐工具；默认 bash/read/edit/write 关闭，Extension `tool_call` 再做 hard deny；禁止 coding-tool fallback。
3. **路径边界**：工程/artifact sandbox 校验绝对路径、`..`、symlink、hard-link、目录归属和写权限；Agent Core 独占设计记录目录。
4. **脱敏边界**：事件日志、Pi custom entries、Markdown 设计记录写入前清除 API key、token、密码和宿主绝对路径，只保留 opaque IDs、相对 artifact 与哈希。
5. **Extension 信任**：受控副本只加载锁定来源的内置/项目 Extension；外部 Extension 必须显式 allowlist、版本和权限，不能静默改变 Provider、工具或目录。
6. **供应链边界**：依赖安装只在隔离构建目录执行；锁文件、构建日志和 Node/pnpm 版本写入实验报告，绝不把临时 node_modules/reference 上游提交进仓库。

## 实测依据

- Node `v24.18.0` / pnpm `11.17.0`：coding-agent unbundled 构建通过。
- Provider registry `89/89`、Agent faux provider `10/10`、Agent core `41/41`。
- RPC semantics `23/23`；TUI interactive status `43/43`；TUI node tests `66/66`。
- 宿主快照 `HOST_PI_SNAPSHOT_DIFF=0`。
- 详细 API、行号和失败阈值：[`A00_pi_control_matrix.md`](../experiments/A00_pi_control_matrix.md)。

## 未选方案与回退

- **纯 Python 控制面**：会重新引入跨语言胶水、事件/取消/类型漂移和 V1 已见的边界成本，放弃。
- **Pi Session 作为唯一真相**：无法承载 Engine revision、保护 Diff 和人工试听证据，放弃。
- **共享可写目录传状态**：绕过公开端口且无法安全恢复，禁止。

若 A01 证明某个 JSONL envelope 字段需要跨项目公开语义，先在本项目形成 `PROPOSED` 记录，A06 再按根级契约流程提交；本 ADR 不冻结 `contracts/`。
