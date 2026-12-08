# Music Agent Core 总体设计文档（v1.0 定稿草案）

状态：`READY_FOR_A00_APPROVAL`（A00P 27 项评审意见已逐条闭环；等待人工最终批准后启动 A00）  
适用范围：`music_agent_core/` 独立子项目  
关联文档：[`DEVELOPMENT_WORKFLOW.md`](DEVELOPMENT_WORKFLOW.md)｜[`CAPABILITY_NEEDS.md`](CAPABILITY_NEEDS.md)｜[`DEVELOPMENT_HANDOFF.md`](DEVELOPMENT_HANDOFF.md)

---

## 1. 定位、硬边界与核心词汇表

### 1.1 产品定位与 V2 职责边界
`music_agent_core` 是模型无关的专业音乐 Agent，拥有并负责：**用户意图、任务生命周期、音乐规划、创作与修订决策、评审反馈及独立 Markdown 音乐设计记录**。正常业务方向为 `Agent Core → Music Integration → Headless Music Engine 或其他能力提供者`。

本文件更新时仍未拉取 Pi 源码、未初始化 `music_agent_core/` Git 仓库、未安装依赖或编写生产代码；文中所有能力和 Pi 上游构建细节均等待 A00 起通过实测建立证据，严禁提前标为已实现或已联调。

### 1.2 宿主主力 Pi 绝对隔离红线
本机 `/home/master/.local/bin/pi`（指向 `/home/master/data/apps/ai/agent/pi`）与用户全局 `~/.pi` 属于用户主力开发环境。**硬性禁止**：
1. 禁止在构建、运行或测试中调用 `/home/master/.local/bin/pi` 或读写 `/home/master/data/apps/ai/agent/pi`；
2. 禁止读写用户全局 `~/.pi` 的配置、扩展、会话或凭据；
3. `music_agent_core` 必须独立克隆稳定官方 Pi 上游基线至只读 `reference/pi/`，在项目内部独立构建、安装依赖并使用项目隔离的配置与会话目录，做到与宿主主力 Pi 双向零干扰。

### 1.3 分层状态词汇表（避免不同层级状态混用）
- **Task Status（Runtime 通用运行态）**：`ACTIVE`、`WAITING_USER`、`WAITING_EXTERNAL`、`BLOCKED`、`DELIVERED`
- **Delivery Verdict（代码生成的交付判定，绝不靠模型文本）**：`VERIFIED`、`PARTIAL`、`BLOCKED`、`WAITING_USER`
- **Operation Status（外部能力单次调用终态，对齐下游契约）**：`succeeded`、`rejected`、`failed`
- **Evidence Status（事实与试听分层证据）**：`fact_checked`、`technical_rendered`、`human_listened`
- **Human Review Status（人工门禁审计态）**：`pending`、`approved`、`rejected`、`modified`、`timed_out`
- **Recovery Condition（正交恢复标记）**：`RECOVERY_REQUIRED`、`capability_changed`、`disconnect`、`crash`；它们不替代 Task Status、Operation Status 或 Delivery Verdict，必须作为事件与恢复动作记录。

---

## 2. 上游 Pi 选型、可控二次开发策略与控制矩阵

### 2.1 技术栈与“独立可控二次开发（路线 II）”决策
鉴于 Pi 生态本身基于 TypeScript/Node.js 且 V1 已实证跨语言 `pi.exec → Python CLI` 胶水代价高昂，同时本项目需要深度优化 Pi 本体（任务循环、完成门控、抗压缩记忆、中断/纠偏、安全边界与交互体验），确定以下基线方向（具体细节在 A00 通过 AG1 锁死）：

1. **上游仓库选型（A00 实证定案）**：优先选择**发布更稳定、社区维护清晰、版本语义明确、Node 24 构建干净**的官方 Pi 上游仓库与固定稳定 Release Tag（A00 对比官方上游候选如 `earendil-works/pi` 稳定 Tag 与 `badlogic/pi-mono` 稳定发布线，记录 URL、Tag、完整 commit SHA、许可证和构建实证），以只读方式固定在 `music_agent_core/reference/pi/`。
2. **可控二次开发副本（Controlled Fork）**：基于 `reference/pi/` 锁定的官方基线，在 `music_agent_core/` 内建立独立的二次开发代码树（保留清晰的上游提交来源与 `docs/PI_KERNEL_DIFFS.md` 内核改动台账）：
   - **能通过 Pi 原生扩展钩子优雅解决的，优先留在扩展/宿主层**，降低未来跟进上游的成本；
   - **内核循环、停止拦截、压缩控制、流式中断/重路由、事件总线、隔离配置目录或 TUI 任务状态展示确实需要本体增强的，直接在可控 Pi 内核层做干净、模块化、可测试的改造**，不必为了“不改源码”写脆弱 hack。
3. **控制面全 TypeScript，外部能力进程端口解耦**：
   - Pi 内核副本、Part 1 Runtime Core、Part 2 Music Domain、高保真故障模拟器和测试底座全部采用 **TypeScript**；
   - 若未来真实 `music_integration` 采用 Python 或其他语言，严格作为独立子进程通过**版本化 `stdio JSONL` 端口**通信（携带 `request_id`、取消信号、超时、错误分类、版本与相对 artifact 引用），严禁共享可写内存或隐式文件。

### 2.2 物理分层架构（彻底消除 Part 1 ↔ Part 2 循环依赖）

```mermaid
flowchart TB
    UI["交互适配层（TUI / RPC / CLI Batch）<br/>消费统一 TaskEventEnvelope"] --> Runtime

    subgraph Domain["Part 2｜专业音乐领域层（Music Domain Plugin）<br/>零 Ardour/Engine 耦合"]
        Brief["MusicBrief 风险分级澄清"]
        Plan["渐进式 MusicPlan / RevisionPlan"]
        Val["三轨校验器（fact / heuristic / human_required）"]
        Prot["7 类 Protection Scope 核对"]
        LogMD["独立 Markdown 设计与决策记录"]
    end

    subgraph Runtime["Part 1｜通用任务完成 Runtime（零音乐硬编码）"]
        Port["通用端口：TaskPolicy / ProofObligation / EffectJournal / ContinuationDecision"]
        SM["5 态运行引擎 + 可插拔领域 Workflow"]
        EventLog["权威 TaskEventLog + 派生只读 WorkingMemory"]
        Gate["证据化 Completion Gate + Loop Guard"]
        Sec["安全与信任边界 + Provider Profile 适配"]
    end

    subgraph PiCore["可控 Pi 二次开发内核（独立锁版，完全隔离宿主主力 Pi）"]
        Loop["增强 AgentSession Loop / Settle Gate / Compaction / Abort & Steer"]
        Sess["Pi SessionManager（仅负责对话 Transcript 与分支）"]
    end

    Domain -- "注册 Workflow / ProofObligation / Validator" --> Port
    Runtime --> PiCore
    Runtime --> IntPort["Integration 端口（版本化 JSONL / 抽象能力接口）"]
    IntPort --> Sim["开发期：高保真 EIP-001 故障注入模拟器"]
    IntPort -.未来 R02 联调.-> Real["真实 Music Integration"]
```

- **依赖方向单向清晰**：Part 1 Runtime **完全不认识** track、bar、key、soundfont 或 `MusicPlan`；它只暴露通用端口（`TaskPolicy`、`ProofObligation`、`EffectJournal`、`ContinuationDecision`、`ApprovalRequest`），由 Part 2 音乐领域层向其注册具体的音乐工作流与证明义务。

### 2.3 A00 必须实证的 Pi 控制矩阵（AG1 准入依据）
A00 阶段对锁定的独立 Pi 源码与隔离构建产物执行以下 6 项探针，结果决定每项能力走“原生钩子”还是“可控内核改造”：

| 控制项 | 验证目标 | 预期事件 / 能力 | 触发内核改造的客观阈值 |
|---|---|---|---|
| **1. 停止拦截（Completion Gate）** | 在 `turn_end` / `agent_before_settle` 注入结构化缺口并触发受控 continuation | 明确拦截提前停止且可控次数 | 原生钩子无法可靠携带结构化 Proof 状态或存在不可控循环 |
| **2. 工作记忆与压缩** | `context_with_system` 注入派生 WorkingMemory；`session_before_compact` 定制摘要 | 压缩后关键不变量 100% 留存 | 原生钩子无法保证系统/工作记忆在多轮压缩和分支切换后一致 |
| **3. 工具硬拦截与去 coding 化** | 禁用默认 coding 工具，自定义工具走 `tool_call` 前置硬校验 | 越界工具调用在执行前 100% 阻断 | 存在默认工具泄漏或 fallback 到 shell/文件写入的路径 |
| **4. 离线确定性 Mock Provider** | 通过 SDK `ModelRuntime` 或 Extension `registerProvider()` 注入离线脚本化模型 | 无网络、无 API Key 下稳定重放对抗序列 | 无法控制 tool_call / stop_reason / usage / abort 精确事件 |
| **5. 中断与中途纠偏** | 验证 `abort` 与 `steer` / `follow_up` 在流式生成及工具执行期间的行为 | 清晰区分硬中断与 turn 边界纠偏 | 取消信号无法穿透工具执行或客户端无法观测 `agent_settled` |
| **6. 宿主隔离与 TUI/RPC/Batch 共存** | 清空/隔离 `HOME` 与配置路径运行构建出的独立 Pi；探测 TUI 扩展、任务状态面板、审批弹窗、流式 `abort`、边界 `steer` 与统一 envelope 投影 | 零读写 `/home/master/.local/bin/pi` 与 `~/.pi`；事件可进入 `TaskViewModel`/`Renderer` 并可离线快照 | 存在硬编码全局 `~/.pi` 读写且无法通过配置覆盖，或 TUI 关键状态只能依赖真实键盘/终端而无法离线测量 |

---

## 3. 三层唯一真相与防 Split-Brain 状态架构

彻底禁止出现多个互相覆盖的“当前状态”，明确三层权威所有权与一份只读派生视图：

| 层级 | 唯一权威归属 | 承载数据 | 禁止行为 |
|---|---|---|---|
| **对话层** | Pi `SessionManager` | 对话 transcript、Pi branch、compaction、tool/message entries | 不作为业务任务终态或外部工程真相 |
| **任务决策层** | Agent Core `TaskEventLog` | `task`、`plan`、`revision`、`decision`、`protection`、`approval`、`proof`、`feedback`、`artifact_ref` | 不复制外部音频工程内部文件 |
| **工程执行层** | `Integration / Engine` | 不透明 `session_id`/`track_id`/`artifact`、真实工程 `engine_revision` 与持久化生命周期 | Agent 不直接写外部工程目录或私有文件 |
| **派生视图（非权威）** | `WorkingMemory` | 由 `TaskEventLog` + 当前 `session_id/branch_id` **纯函数计算**的紧凑上下文投影 | **严禁直接写入**；只能通过追加 `TaskEventLog` 刷新 |

### 关联键与崩溃安全持久化
- 每条核心事件与计划均携带关联键：`task_id`、`session_id`、`branch_id`、`sequence`、`plan_id`、`plan_version`、`operation_id`、`expected_revision`。
- `TaskEventLog` 与 Checkpoint 存储具备：单任务 OS `flock(2)` owner lease（含 PID 与启动时间）、单调序列号、校验和、临时文件写 + `fsync(fd)` + 原子 `rename` + 目录 `fsync`、启动损坏扫描与恢复核对。快照只保存可重建事实，绝不缓存未经核验的“成功”标记。

---

## 4. Part 1 详细设计：Pi 本体与通用任务完成 Runtime

### 4.1 五态通用运行引擎与正交异常边
放弃僵硬的 12 状态全局状态机。Runtime 层只管理 **5 个通用运行态**，具体音乐创作/修订步骤由 Part 2 注册的可插拔领域 Workflow 定义（允许不同任务跳过不必要阶段，如只读分析或局部小改）：

| 运行态 | 含义 | 允许跃迁 |
|---|---|---|
| `ACTIVE` | 正在推进当前 workflow（推理、调用外部只读/写能力、校验） | → `WAITING_USER` / `WAITING_EXTERNAL` / `BLOCKED` / `DELIVERED` |
| `WAITING_USER` | 等待用户澄清、计划审批（`approval_request`）或人工试听反馈 | 收到审批/反馈 → `ACTIVE`；用户取消/超时 → `BLOCKED` |
| `WAITING_EXTERNAL` | 等待长耗时外部能力（渲染、分析等）或可重试外部冲突退避 | 收到终态 → `ACTIVE`；超时/不可恢复 → `BLOCKED` |
| `BLOCKED` | 超预算、重复错误熔断、`uncertain` 待核对、缺核心能力、取消或异常中断 | 人工介入/核对恢复/分支重入 → `ACTIVE`（不死在终态） |
| `DELIVERED` | 由代码依据 Proof 校验生成（`VERIFIED` 或显式 `PARTIAL`） | 用户给新一轮反馈 → 新建子任务/分支进入 `ACTIVE` |

**正交事件处理（任意态均定义明确语义）**：
- `abort`（硬取消）：向当前模型流和外部端口传播取消信号，已发出的外部写操作若终态未回则标为 `uncertain` 并转 `RECOVERY_REQUIRED`，绝不假装未发生；
- `steer` / `follow_up`（纠偏/追问）：按 Pi 真实队列语义在 turn/工具边界生效，并写入 `TaskEventLog`；
- `disconnect` / `crash`（断线/进程崩溃）：重连或重启后扫描 `TaskEventLog`、校验 Pi branch 与外部 `engine_revision` 三者一致性后再决定继续、分支或进入 `BLOCKED`。

### 4.2 Hard Guardrails（代码强控）vs Soft Guidance（Prompt/工具软引导）

| 类别 | 机制 | 具体内容 |
|---|---|---|
| **Hard Guardrails（代码强控，不可由 Prompt 绕过）** | 工具执行层 + Runtime Gate | 工具 allowlist 与禁止 fallback 到 coding tools；项目 binding / lease / generation 校验；路径/symlink/硬链接/artifact sandbox 检查；未知字段严格拒绝；`operation_id` 幂等与 `expected_revision` 校验；单写者/播放中禁写遵循；`uncertain` 禁止自动重放；7 类 Protection Scope 事后 Diff 核对；预算/步数/重复指纹熔断；不可变 `approval_request`；凭据与绝对路径脱敏。 |
| **Soft Guidance（Prompt / 工具 / 领域引导）** | System / Domain Workflow | 澄清问题措辞与数量自适应；曲式/和声/配器候选方案构思；审美取舍与情绪表达；何时建议用户试听；局部修订的音乐衔接建议。 |

### 4.3 证据化 Completion Gate 与统一提交/恢复协议
- **Completion Gate 是代码执行的 Proof Policy**：每个领域 workflow 注册一组 `ProofObligation`（例如：合法 `MusicPlan` 版本、新鲜 `CapabilitySnapshot`、外部写操作公开终态、回读摘要哈希、Protection Diff 通过、artifact SHA-256、设计记录版本）。
- **防死磕策略**：在每次 settle 边界，若存在未满足的 `ProofObligation`，Gate **最多注入一次结构化缺口并请求一次 remediation continuation**。若连续出现相同 proof hash、相同错误指纹、预算耗尽、用户取消或 `uncertain`，立即终止循环并输出诚实的 `PARTIAL` 或 `BLOCKED`（附已验证证据与待人工动作）。`VERIFIED` 只能由代码根据全部通过的 Proof 生成。
- **统一外部写入提交协议**：`记录 intent（含唯一 operation_id + expected_revision） → 调用 Integration → 记录公开终态 → 回读核对并生成 Proof → 追加更新设计记录`。不宣称跨进程/跨文件系统的分布式原子事务，而是通过可恢复日志与显式状态机确保随时崩溃都可准确核对。
- **版本化错误映射表（对齐下游 `EIP-001`）**：
  - `rejected / precondition`（如 `edit_while_playing`、`NO_SESSION`）→ 先满足前置条件再重试，不盲目重发；
  - `rejected / conflict`（如 `ENGINE_BUSY`）→ 有限退避重试，超时转 `BLOCKED`；
  - `failed / invalid_input` → 修正参数有限重试，重复指纹即熔断；
  - `failed / unavailable` → 禁止重试同一不可用资源，刷新能力快照并触发降级重规划或转 `WAITING_USER`；
  - `failed / execution_failed` → 记录失败证据，视是否可替代进入降级或 `BLOCKED`；
  - `failed / uncertain` 或 `batch partial_failure` → **硬性进入 `RECOVERY_REQUIRED`**，强制先执行只读 `session_summary` / `inspect` 核对真实状态，严禁自动重放整个请求或整个批次。

### 4.4 统一交互事件信封（TUI 第一优先，兼顾 RPC / Batch）
所有交互入口（Pi 增强 TUI、Headless RPC、CLI Batch）消费同一套版本化 `TaskEventEnvelope`，其中 **增强版 Pi TUI 为第一优先主交互入口（一等公民）**，RPC 与 CLI Batch 复用同一事件语义服务自动化回归与未来上层接入：
- 必选事件：`task_progress`、`task_waiting_user`（附不可变 `approval_request` 或澄清负载）、`artifact_ready`（附 `artifact_id / relative_path / engine_session_id / engine_revision / sha256`）、`task_blocked`、`task_settled`（附最终 `delivery_verdict` 与 proof 摘要）、`abort_requested`、`steer_queued`。
- **模式差异明确化**：
  - **TUI（主入口）**：一等公民呈现任务运行态/阶段进度、常驻工作记忆关键摘要（当前目标、计划版本、保护范围）、结构化审批卡片（批准/拒绝/修改）、实时 `abort` / `steer` 纠偏交互以及绑定 `artifact_id` 的试听反馈入口，同时要求 TUI 状态投影层可离线无键盘自动化测试；
  - **RPC**：发送 `task_waiting_user` 并保持会话等待外部提交审批/反馈命令（重连后可查询待决 `approval_request`）；
  - **CLI Batch**：遇 `WAITING_USER` 按配置立即以可恢复状态退出并返回 `approval_request` ID，绝不永久挂起。

#### 4.4.1 TUI 状态投影层与离线可测性（第一优先入口）

增强版 Pi TUI 是面向用户的首要交互入口。TUI 不直接读取 Pi Session 或外部工程文件，而是消费 `TaskEventEnvelope`，由纯函数 `TaskViewModel` 生成投影，再由无副作用 `Renderer` 绘制：

- `TaskViewModel` 必须投影当前 `task_status`、阶段进度、`plan_version`、保护范围摘要、能力快照新鲜度、待决 `approval_request`、候选分支、最近 `artifact_id` 与证据状态；投影只读，不能反向写任务状态。
- `Renderer` 必须提供稳定的可序列化快照（含面板、卡片、提示和焦点状态），支持无真实终端、无键盘、无网络的离线状态测试；同一事件序列在 TUI、RPC、CLI Batch 的语义快照必须一致。
- 审批卡片是不可变对象，展示批准/拒绝/修改动作所绑定的计划版本、预期 revision、保护范围和副作用摘要；过期卡片只能拒绝并要求重新生成。
- `abort` 为流式硬取消，`steer`/`follow_up` 为 turn 或工具边界排队纠偏；TUI 必须展示排队与生效事件，不把二者混为普通文本。
- 多候选分支比较、局部修订保护 Diff、试听触发和反馈录入均通过 `artifact_id + plan_version + engine_revision` 回流到同一任务事件日志。
- A01 起每个 TUI 交互都要有“事件序列 → ViewModel → 快照”离线测试；A07 追加完整自动化快照/状态测试和人工交互验收清单。

### 4.5 安全与信任边界
- **无 coding-tool fallback**：音乐模式下彻底禁用默认 `bash / edit / write / read`（并在工具执行层二次拦截，确保扩展也无法让模型逃逸到任意 shell/文件系统写操作）。
- **路径与脱敏**：工程与交付记录目录受控沙箱化，校验绝对路径、`..`、symlink 与硬链接；所有事件日志、Pi Session 自定义条目与 Markdown 设计文档写入前必须执行 **secret 与宿主绝对路径脱敏**（绝不泄露 API Key、`/home/...` 或 `/usr/...`）。

### 4.6 Provider Profile 与双轨评测协议
- **Provider Profile**：显式记录每个模型的协议类型、工具调用支持、thinking 能力、context window、max tokens、usage/cost 口径与错误映射；任务内切换模型必须写入 `TaskEventLog` 并重新核验 `WorkingMemory` 与当前 `MusicPlan`。
- **双轨评测（严禁混计）**：
  - **轨道 1（离线确定性回归）**：脚本化 Mock Provider + 高保真故障模拟器，验证状态机、Gate、恢复、安全与保护矩阵，结果仅可支撑 `independently-tested`，**绝不**计入真实模型表现或 `integration-verified`；
  - **轨道 2（真实多模型评测）**：至少 2 个不同真实模型跑同一标准评测集，除任务完成率外必须记录 **token 成本、端到端时延、工具调用数、Gate remediation 次数、最终状态分布、保留失败原始事件**，并与独立的人工试听评分协议分离记录。

---

## 5. Part 2 详细设计：专业音乐能力层（Music Domain Brain）

### 5.1 风险自适应 `MusicBrief` 澄清
- 不硬性固定“2–3 个问题”，而是按“缺失信息导致的返工/副作用成本”排序：高影响新建或大改前先澄清关键硬约束，只读查询或低风险默认直接采用专业默认值并写入审计记录，绝不因琐碎问题反复打断用户。

### 5.2 渐进式 `MusicPlan` 与最小内部版本 Envelope
放弃一次性要求模型吐出全曲全部细节的重型计划，采用**渐进细化（Progressive Elaboration）**：
`MusicBrief → 宏观骨架 MusicPlan（调性/BPM/拍号/曲式段落/配器角色/全局约束） → 分段/分轨细化（和声进行/声部音域/织体/混音意图） → 可选多候选对比 → 局部修订 RevisionPlan`。

内部计划统一包裹最小版本化 Envelope（未知字段严格拒绝，支持版本迁移）：
- `schema_version`、`plan_id`、`parent_plan_id`、`plan_version`
- `task_id`、`engine_session_id`、`engine_revision`、`capability_snapshot_hash`
- 领域负载（宏观骨架或分段细化）

### 5.3 能力快照新鲜度与优雅降级
- `CapabilitySnapshot` 带有 `provider_version`、`captured_at / ttl`、`engine_session_id`、`backend_mode`、`capability_fingerprint`。
- 高风险写操作前复核关键前置条件；若中途发现后端变化、播放态或音源失效，生成 `capability_changed` 事件并触发重规划或人工确认。

### 5.4 局部修订与 7 类 Protection Scope
`RevisionPlan` 除绑定基准 `engine_revision` 与目标范围外，显式维护 **7 类可核对保护范围**及相邻段落音乐上下文（锚定和声、动机与音域衔接，避免“技术未越界但音乐听起来生硬割裂”）：
1. `notes`（非目标轨道与非目标小节音符；显式感知下游跨边界长音保留规则）
2. `expression`（表现事件——若下游暂不支持 CC/弯音，明确标记 `unsupported` 边界）
3. `sound`（非目标轨道的音源绑定与预设）
4. `mix`（非目标轨道音量、声像、静音、独奏与效果器）
5. `timeline`（BPM、拍号与总结构长度）
6. `artifact`（历史保留版本成品不被意外覆盖）
7. `project_meta`（工程身份、脏状态与非目标元数据）

### 5.5 三轨校验与 Agent 独占的 Markdown 音乐设计记录
- **校验结果严格三分**：
  - `fact`（确定性事实：音符越界、空轨、保护范围 Diff、时长与导出无削波）；
  - `heuristic`（启发式参考：音域重叠度、段落密度对比、音程/和声提示——**仅作辅助建议，严禁作为 Gate 唯一通过/失败判据**）；
  - `human_required`（人工试听反馈——必须绑定 `artifact_id + plan_version + engine_revision`，严格区分 `technical_rendered` 与 `human_listened`）。
- **独立 Markdown 设计记录**：由 Agent Core 独占写入受控交付目录（禁止模型任选路径），按 `task_id / version` 命名，写入前执行脱敏，只引用不透明 ID 与相对 artifact，记录本轮意图、音乐决策理由、降级说明、修订 Diff 与三轨评估结果。

---

## 6. 高保真故障注入模拟器与跨项目边界

在 `music_integration` 完成前，Agent Core 的独立测试不采用“永远返回 ok 的理想假替身”，而是构建**高保真契约故障注入模拟器**，强制复现下游真实限制（参考 [`EIP-001`](../../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md) 暴露的客观现实，但保持接口抽象不耦合 Engine 源码）：
- 单进程单工程单写者（`rejected / ENGINE_BUSY`）；
- 播放期间拒绝全部写操作与导出（`rejected / edit_while_playing`）；
- Dummy 模式无实时试听（`realtime_backend_unavailable`）；
- `sf3` / `sfz` 明确 `unsupported`、`Vamp` 缺失导致导出 `unavailable`；
- 仅支持起点常数 BPM/拍号（无复杂变速曲线）；
- 局部范围替换保留跨边界长音符；
- `batch` 默认 `stop_on_error=true` 且产生 `partial_failure`（不自动跨操作回滚）；
- 注入 `save_verify_uncertain`（强迫 Agent 先只读核对再决策）、进程重启与取消超时。

所有测试断言必须校验模拟器内部的真实工程状态、revision、history、artifact 与 7 类保护范围，而不仅检查返回 JSON。

---

## 7. 重排精简后的开发路线（A00 → A07）与架构决策门

采纳评审建议，将早期过碎阶段合并，并大幅前置 Pi 控制矩阵探针、TS 垂直切片、最小 `CAPABILITY_NEEDS` 与高保真故障模拟器：

| 阶段 | 板块 | 核心研究与开发事项 | 决策门 / 关键可验证成果 |
|---|---|---|---|
| **A00** | 上游选型与探针 | 初始化 `music_agent_core/` 独立 Git（隔离宿主机 Pi）；对比官方稳定 Pi 上游并只读克隆选定稳定 Tag 至 `reference/pi/`（记录 URL、Tag、SHA、许可证）；隔离构建并对 §2.3 六大控制项跑真实探针；起草最小 `CAPABILITY_NEEDS` | **决策门 AG1**：产出 `ADR-001`（上游稳定 Pi 基线与可控二次开发内核改动范围）与 `ADR-002`（全 TS 控制面、Python 进程端口、三层状态所有权与安全信任边界） |
| **A01** | **Part 1：可控 Pi 内核与最小切片** | 建立独立可控 Pi 二次开发构建链（零依赖宿主主力 Pi 与 `~/.pi`）；落实去 coding 化安全边界与工具 allowlist；定义统一 `TaskEventEnvelope` 与离线确定性 Mock Provider；跑通“单任务 → 模拟工具 → 人工等待 → 收口”的 TS 垂直切片，并验证 TUI/RPC/Batch 映射 | 一键隔离构建与测试脚本通过；零读写 `~/.pi`；最小垂直切片与安全越界负例通过 |
| **A02** | **Part 1：Runtime 完整底座** | 落地持久化 `TaskEventLog`（含 `flock`、fsync、损坏扫描）、派生只读 `WorkingMemory`、5 态运行引擎、通用端口（`ProofObligation` / `EffectJournal`）、证据化 Completion Gate（防死磕）、Loop Guard、错误/`uncertain` 恢复、Provider Profile 与高保真 EIP-001 故障注入模拟器 | **决策门 AG2**：产出 `ADR-003`（Runtime 内核协议、事件日志、Gate Proof、恢复与安全边界）；Part 1 对抗性离线回归全绿 |
| **A03** | **Part 2：规划与设计记录** | 落地风险自适应 `MusicBrief`、渐进式版本化 `MusicPlan`（骨架→分段/分轨细化，拒绝未知字段）、`fact / heuristic / human_required` 三分校验器，以及 Agent 独占、脱敏的独立 Markdown 音乐设计与决策记录引擎 | 典型创作场景生成合法渐进 `MusicPlan` 与独立设计文档；未知字段与非法结构稳定拒绝 |
| **A04** | **Part 2：能力感知编排与故障恢复** | 将 `MusicPlan` 接入高保真故障模拟器执行分阶段编排；完整实测能力新鲜度校验、音源/能力缺失优雅降级、播放中冲突、`batch partial_failure` 与 `uncertain` 核对恢复 | 覆盖全能力、部分降级、关键能力缺失拒绝与全套故障注入场景，验证模拟器状态/revision 一致 |
| **A05** | **Part 2：局部修订与试听反馈闭环** | 落地 `RevisionPlan`、7 类 Protection Scope 前后 Diff 核对、多候选方案分支比较、绑定 `artifact_id + plan_version + engine_revision` 的人工试听反馈回流与多轮定向修订闭环 | 多轮局部修订保护范围零漂移；试听反馈与设计记录版本严格可追溯 |
| **A06** | **跨项目契约（AG3）** | 全面审计 `docs/CAPABILITY_NEEDS.md`（与实测场景 100% 对齐），向根级 `contracts/integration-agent/` 提交 `AIP-001` 公开提案（状态 `PROPOSED`），提供 7 类可核对模拟 Integration 契约样例集与独立黑盒验证脚本 | **决策门 AG3**：`ADR-004` + 根级 `AIP-001`（`PROPOSED`）+ 7 类契约夹具全部通过 |
| **A07** | **多模型评测与联调交接** | 端到端长程创作+多轮修订+故障注入压测；使用至少 2 个真实模型跑同一评测集（完整记录成本、时延、重试放大、失败原始事件与人工听感留白）；输出 `docs/INTEGRATION_READINESS.md` 等待 R02 与 `music_integration` 联调 | 一键全量回归脚本、多模型评测报告、完整交接包，停在 `HUMAN_REVIEW` |

## 8. A00P 27 项评审意见闭环对照摘要

以下摘要将评审报告的 12 个 Major、10 个 Moderate、5 个 Minor 与本定稿条款及阶段提示词绑定；“A00 实证”表示本轮只冻结核验方法和退出门槛，真实 Pi API 签名、钩子可用性与内核改动范围仍必须由 A00 以 `reference/pi/` 实测决定。

| 编号 | 闭环位置 | A00–A07 落点 | 状态 |
|---|---|---|---|
| M-01 | §2.1、§2.3 控制面分层 | A00 三路探针（SDK+Extension / RPC+预加载 Extension / 纯 RPC）及失败阈值 | CLOSED |
| M-02 | §4.3 Gate Proof、Loop Guard | A02 单次 remediation、proof/error 指纹熔断 | CLOSED |
| M-03 | §3 三层唯一真相 | A02 TaskEventLog 权威、WorkingMemory 只读派生、三层恢复核对 | CLOSED |
| M-04 | §2.2 通用端口与单向依赖 | A02/A03 端口注册，runtime 不导入 music-domain | CLOSED |
| M-05 | §4.1 五态运行态与正交事件 | A02 可插拔 workflow、取消/超时/分支恢复 | CLOSED |
| M-06 | §6 与 CAPABILITY_NEEDS | A00–A06 只维护 `planned`/`independently-tested`，A06 才提交 `AIP-001` `PROPOSED` | CLOSED |
| M-07 | §6 高保真模拟器 | A02 固定复现 EIP-001 限制并核验内部 revision/history/artifact | CLOSED |
| M-08 | §2.1.3 全 TS 控制面 | A00 ADR-002，Python 仅走版本化 stdio JSONL 进程端口 | CLOSED |
| M-09 | §4.4 TUI/RPC/Batch 事件 | A01–A07 共用 envelope、审批/试听/纠偏与重连语义 | CLOSED |
| M-10 | §5.2、§5.5 三轨校验 | A03 渐进 MusicPlan 与 fact/heuristic/human_required 分离 | CLOSED |
| M-11 | §4.3 统一提交协议 | A02 intent→call→terminal→readback，operation_id/expected_revision | CLOSED |
| M-12 | §4.2、§4.5 安全边界 | A00/A01 工具 allowlist、路径 sandbox、双重拦截与脱敏负例 | CLOSED |
| Mo-01 | §7 A00→A07 路线表 | A00 前置探针、A01 切片、A02 Runtime，A06 契约，A07 评测交接 | CLOSED |
| Mo-02 | §5.2、§5.4 版本 Envelope | A03/A05 迁移钩子、未知字段拒绝、父版本链 | CLOSED |
| Mo-03 | §3 崩溃安全持久化 | A02 flock/lease、checksum、fsync、rename、损坏扫描 | CLOSED |
| Mo-04 | §5.4 七类 Protection Scope | A05 七类可观察字段、Diff 与 unsupported 阻断规则 | CLOSED |
| Mo-05 | §4.4.1 不可变审批卡片 | A01/A03/A05 审批请求批准/拒绝/修改/超时/断线审计 | CLOSED |
| Mo-06 | §4.6 Provider Profile | A02/A07 显式切换、成本/时延/失败原始事件分轨 | CLOSED |
| Mo-07 | §5.3 快照新鲜度 | A04 TTL/fingerprint/capability_changed 重规划 | CLOSED |
| Mo-08 | §4.4、§5.5 Artifact/Evidence | A04/A05 artifact 台账、试听回流与双证据状态 | CLOSED |
| Mo-09 | §4.3 错误映射 | A02/A04 partial_failure、uncertain、recovery_required | CLOSED |
| Mo-10 | §5.5 设计记录所有权 | A03–A07 Agent 独占目录、task/version、脱敏与追加链 | CLOSED |
| Mi-01 | §1.3 状态词汇表 | 全阶段结构化状态字段与交付 verdict 分离 | CLOSED |
| Mi-02 | §5.1 风险自适应澄清 | A03 按副作用/返工成本排序并审计默认值 | CLOSED |
| Mi-03 | §3、§5.2、§4.3 关联键 | 全阶段强制 task/session/branch/plan/operation/revision | CLOSED |
| Mi-04 | §4.1 正交事件与 §3 恢复 | A01/A02/A07 覆盖 abort、timeout、disconnect、crash、fork | CLOSED |
| Mi-05 | §4.6 双轨评测指标 | A07 成本、时延、调用数、重试放大、失败事件和人工留白 | CLOSED |

**有意留待 A00 实证决定的内容**：选定上游仓库/稳定 Release Tag/完整 SHA；真实 SDK、Extension、RPC、TUI 钩子 API 签名与事件细节；六项控制中原生钩子与内核改动的最终边界；Node/pnpm 实际构建结果。上述事项在本轮不被假定为已验证。

## 9. 阶段依赖、交付物与退出判据总表

| 阶段 | 必须前置 | 必须交付路径 | ADR/门 | 需求状态允许跃迁 | 结构化退出字段 |
|---|---|---|---|---|---|
| A00 | 人工批准本文件 | `docs/experiments/A00_pi_source_baseline.md`、`A00_pi_control_matrix.md`、`docs/adr/ADR-001_*.md`、`ADR-002_*.md` | AG1 | 仅建立/校准 `planned` | `A00_STATUS`、`CONTROL_MATRIX_PROBED`、`TUI_CONTROL_SURFACE_PROBED`、`AG1_ADR_READY` |
| A01 | AG1 两份 ADR 批准 | `docs/experiments/A01_pi_fork_vertical_slice.md`、`docs/PI_KERNEL_DIFFS.md` | 无 | `planned`→`implemented`（仅有切片证据） | `A01_STATUS`、`TUI_RPC_BATCH_ENVELOPE`、`TUI_VIEWMODEL_OFFLINE_TEST` |
| A02 | A01 通过 | `docs/experiments/A02_runtime_hardening.md`、`docs/adr/ADR-003_*.md` | AG2 | `implemented`→`independently-tested`（仅 Runtime/模拟器范围） | `A02_STATUS`、`TUI_PROJECTION_RECOVERY`、`AG2_ADR_READY` |
| A03 | AG2 ADR-003 批准 | `docs/experiments/A03_music_plan_and_design_log.md` | 无 | 仅音乐规划/记录相关 `implemented` | `A03_STATUS`、`THREE_WAY_VALIDATION_SEPARATED`、`TUI_MUSICPLAN_APPROVAL_SNAPSHOT` |
| A04 | A03 通过 | `docs/experiments/A04_capability_aware_orchestration.md` | 无 | 首批四项需求可到 `independently-tested` | `A04_STATUS`、`SIMULATOR_STATE_CONSISTENCY`、`TUI_CAPABILITY_AND_ARTIFACT_PROJECTION` |
| A05 | A04 通过 | `docs/experiments/A05_local_revision_and_feedback_loop.md` | 无 | 修订/试听/分析需求按证据跃迁 | `A05_STATUS`、`SEVEN_SCOPE_PROTECTION_DIFF`、`TUI_CANDIDATE_DIFF_FEEDBACK_FLOW` |
| A06 | A05 通过 | `docs/experiments/A06_contract_proposal_and_fixtures.md`、根级 `contracts/integration-agent/AIP-001_*.md` | AG3 / ADR-004 | 仅已模拟实测需求，仍不得 `integration-verified` | `A06_STATUS`、`AIP_001_SUBMITTED_PROPOSED`、`TUI_PUBLIC_EVENT_MAPPING` |
| A07 | A06/AG3 人工评审完成 | `docs/experiments/A07_multi_model_eval.md`、`docs/INTEGRATION_READINESS.md`、`scripts/run_all_tests.sh` | R02 准入 | 不改变稳定性；真实联调后才可跃迁 | `A07_STATUS`、`TUI_FULL_FLOW_SNAPSHOT_AND_MANUAL_CHECKLIST`、`READY_FOR_R02_INTEGRATION` |

所有阶段均须同时输出 `BOUNDARY_SAFETY` 与 `NEXT_STAGE=HUMAN_REVIEW`；任何阶段失败停留当前门，不得自动启动下一阶段。

## 10. A00 启动指令摘要（人工批准后执行）

在人工批准本文件后，启动一个全新会话，工作区根目录为 `/home/master/data/workspace/develop/msater_music/`，仅执行 [`prompt/agent/A00_Pi稳定基线与本体控制矩阵研究.md`](../../prompt/agent/A00_Pi稳定基线与本体控制矩阵研究.md)：先在项目内完成独立 Git 初始化，再对比并只读克隆选定官方稳定 Release Tag 至 `music_agent_core/reference/pi/`，使用隔离 `HOME`/配置目录完成六项控制探针，产出 `ADR-001`/`ADR-002` 和实验记录，汇报结构化 A00 状态后停在 `HUMAN_REVIEW`。严禁调用或读写 `/home/master/.local/bin/pi`、`/home/master/data/apps/ai/agent/pi`、`~/.pi`，严禁启动 A01。
