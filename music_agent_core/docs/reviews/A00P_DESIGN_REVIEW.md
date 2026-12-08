# A00P｜Music Agent Core 总体设计对抗性评审

评审日期：2026-11-28（Asia/Shanghai）  
评审角色：独立、挑剔的首席系统与 Agent 架构评审者（Adversarial Design Reviewer）  
评审对象：`music_agent_core/docs/MUSIC_AGENT_CORE_DESIGN.md` v0.1（`DRAFT`）  
评审范围：本机 `pi 1.4.0`、Pi 本地源码与文档、V2 根级边界草案、V1 `integrations/pi/` 及 V1 真实失败记录  
变更边界：只新增本报告，不修改设计文档、根级 `contracts/`、`headless_music_engine/`、`music_integration/`、`archive/v1/` 或其他现有文件。

## 1. 总体评审判定

**设计结论：`REVISE_BEFORE_A00`**

设计文档提出的目标、V2 所有权边界和“能力感知、局部保护、失败恢复、人工试听反馈”方向成立。当前版本不能直接批准 A00，原因是关键控制面仍把 Pi Extension、SDK、RPC、Session、Compaction 和 Provider 注入混写成一个未验证的“路线 A”，同时把 Completion Gate、WorkingMemory、Checkpoint、Pi Session 和外部工程状态的职责边界留在概念层。V2 需要修订架构决策条件和最小运行时契约，才有可证伪、可实现、可交接的 A00 入口。

本结论没有要求立即 Fork Pi。Pi 1.4.0 已经提供足够的 Extension、SDK 和 RPC 钩子来实现一个受限的运行时垂直切片，但这些能力的组合方式与设计文档当前的表述不相同。优先建议先验证“TypeScript SDK 宿主 + Extension”的路径，再把 RPC 作为跨进程控制面，只有在实测确认 SDK/Extension 无法满足必要控制时才进入补丁或 Fork 决策。

## 2. 证据分类与只读方法

本报告将证据分为两类。

- **已实证事实**：来自本机命令输出、已安装 Pi 1.4.0 源码/文档、工作区现有 V2 契约、Engine 公开能力记录和 V1 归档文件。事实不会被“设计上应该如此”替代。
- **架构推演**：基于这些事实推断的失败模式、边界风险和推荐取舍。推演用于要求 A00 建立探针和验收条件，不冒充已联调结果。

只读检查没有克隆仓库、安装依赖、初始化 Git、启动 A00、修改任何既有文件，也没有执行真实外部模型调用。

## 3. 本机 `pi 1.4.0` 只读探查实证摘要

### 3.1 版本、路径和运行时

执行命令：

```text
$ /home/master/.local/bin/pi --version
1.4.0

$ node --version
v24.18.0

$ readlink -f /home/master/.local/bin/pi
/home/master/.local/bin/pi

$ sed -n '1,8p' /home/master/.local/bin/pi
#!/usr/bin/env bash
# Keep Pi's native DeepSeek provider disabled. CCSwitch's explicit
exec env -u DEEPSEEK_API_KEY node /home/master/data/apps/ai/agent/pi/packages/coding-agent/dist/cli.js "$@"

$ cd /home/master/data/apps/ai/agent/pi
$ git log -1 --oneline -- packages/coding-agent/package.json
4a080252f Release v1.4.0

$ git rev-parse HEAD
4a080252f06caf63a525d7873c5d94d3c23887e0

$ sed -n '1,8p' packages/coding-agent/package.json
{
  "name": "@earendil-works/pi-coding-agent",
  "version": "1.4.0",
```

这些输出证明本机命令包装器实际指向 `/home/master/data/apps/ai/agent/pi/packages/coding-agent/dist/cli.js`，包版本和源码仓库标签均为 `1.4.0`。包装器会移除 `DEEPSEEK_API_KEY`，所以不能把 `pi --help` 中的 Provider 清单或一次 `get_state` 结果理解为所有 Provider 都具备可用凭据。

### 3.2 CLI 公开控制面

执行命令：

```text
$ /home/master/.local/bin/pi --help
pi - AI coding assistant with read, bash, edit, write tools

Options:
  --mode <mode>                 Output mode: text (default), json, or rpc
  --session <path|id>            Use specific session file or partial UUID
  --no-session                   Don't save session (ephemeral)
  --no-tools, -nt                Disable all tools by default (built-in and extension)
  --no-builtin-tools, -nbt      Disable built-in tools by default but keep extension/custom tools enabled
  --extension, -e <path>         Load an extension file or builtin:<name>
  --provider <name>              Provider to search for --model
  --model <pattern>              Model pattern or ID
  --offline                      Disable startup network operations
```

`--no-builtin-tools` 的语义是保留 Extension/custom tools，而不是把 Pi 变成一个没有执行权限的沙箱。Extension 与 Pi 进程拥有相同的操作系统权限。这个差异直接影响设计文档第 2.1.5 节所谓“去 coding 化”和工具越界防护的可信度。

### 3.3 RPC 启动与事件事实

执行命令：

```text
$ (printf '%s\n' '{"id":"s1","type":"get_state"}'; \
   printf '%s\n' '{"id":"m1","type":"get_available_models"}') | \
  timeout 8s /home/master/.local/bin/pi --mode rpc --no-session --offline --no-extensions
{"id":"s1","type":"response","command":"get_state","success":true,
 "data":{"isStreaming":false,"isCompacting":false,"sessionId":"01a221da-6787-7596-80be-43bee6a7eb6e",
 "autoCompactionEnabled":true,"messageCount":0,"pendingMessageCount":0}}
{"id":"m1","type":"response","command":"get_available_models","success":true,
 "data":{"models":[{"provider":"sevengpt","id":"gpt-6.2-sol"},
                      {"provider":"sevengpt","id":"gpt-6.2-astra"},
                      {"provider":"zcchina","id":"deepseek-v4.1-flash-1017"}]}}
```

这证明 RPC 可以长期运行、接受状态查询并暴露模型目录，但这两个命令本身不注册 Extension、不改变 Provider、不提供 Completion Gate。RPC `prompt` 的成功响应只代表已接受/排队/开始，最终完成必须等待事件流中的 `agent_settled`。

### 3.4 Extension 生命周期、Completion Gate、Compaction 和工具拦截

只读源码与文档位置：

- `/home/master/data/apps/ai/agent/pi/packages/coding-agent/docs/extensions.md:62-125` 描述 `before_agent_start → agent_start → turns → agent_end → agent_before_settle → agent_settled` 的生命周期。
- 同文件 `:147-167` 明确 `context_with_system` 用于修改包含 system message 的完整 transcript，`agent_before_settle` 可追加条目并请求一次 continuation，`agent_settled` 只适合最终通知。
- `/home/master/data/apps/ai/agent/pi/packages/coding-agent/src/core/extensions/types.ts:784-821` 定义 `session_before_compact`。它可以取消压缩或返回自定义 `CompactionResult`，并接收 `reason`、`willRetry`、`AbortSignal`。
- 同文件 `:895-898` 定义 `context_with_system`，`:1027-1037` 定义 `agent_before_settle`，`:1251-1263` 和 `:1454-1463` 定义 `tool_call` 的 `block`/`terminate`。
- `/home/master/data/apps/ai/agent/pi/packages/coding-agent/src/core/agent-session.ts:846-895` 在 `turn_end` 边界提交 Extension continuation。`:2017-2039` 在 `agent_before_settle` 边界提交条目、检查上下文是否仍可运行，再决定是否继续。
- `/home/master/data/apps/ai/agent/pi/packages/coding-agent/docs/rpc.md:58-71` 明确 `agent_end` 不是最终 idle，客户端要等 `agent_settled`。

结论是“原生完全做不到”不成立，但“RPC/Extension 可以无条件完成设计中所有控制”也不成立。

- **拦截提前停止**：Extension 可以在 `turn_end` 或 `agent_before_settle` 追加 `custom_message`/`context_edit` 并返回 `continue: true`，因此能够在一次低层运行结束后再发起下一次模型请求。它不是把已经结束的 provider response 改写成继续输出，也不能保证外部写操作已经提交。无限制地返回 `continue` 会形成循环，Pi 也会拒绝没有可运行上下文的 continuation。
- **接管工作记忆和压缩**：`context_with_system` 可以改写发给 Provider 的完整消息，`session_before_compact` 可以提供自定义摘要，Session 文件仍由 `SessionManager` 管理。设计可以实现“抗压缩字段注入”，但必须明确哪些字段写入 Pi Session、哪些字段写入 Agent Core 任务日志，不能将这两个机制视为同一个持久化真相。
- **离线确定性 Mock Provider**：`pi.registerProvider()` 和 `streamSimple` 允许 Extension 在 Pi 进程内注册 Provider。SDK 还允许宿主直接注入 `ModelRuntime`。纯外部 RPC 客户端没有一个 `register_provider` RPC 命令，必须在启动时加载 Extension，或改用 Node/TS SDK 宿主。因此“`--mode rpc` 直接注入 Mock Provider”不成立，“RPC + 预加载 Extension/SDK”成立。
- **流式中断与人工介入**：RPC 有 `abort`。`steer`/`follow_up` 只能在当前 assistant turn 和工具调用完成后进入队列，不能保证在 provider token 中途切入。要区分“取消当前请求”和“当前 turn 结束后纠偏”，并把二者纳入交互契约。

### 3.5 Provider 与多模型事实

`/home/master/data/apps/ai/agent/pi/packages/coding-agent/docs/custom-provider.md:19-30`、`:162-206` 证明 Provider 可由 Extension 注册，既可复用受支持协议，也可实现 `streamSimple`。自定义流必须自行维护 start/done/error、usage、stop reason、取消和 tool-call 事件。模型切换和 Provider 注册不等于所有模型的上下文窗口、工具协议、usage 或停止语义相同。

## 4. V1 `integrations/pi/` 只读探查实证摘要

### 4.1 TS Extension → Python CLI 的真实胶水

`archive/v1/music_agent/integrations/pi/extension.ts:28-67` 的 `registerMusicTools()` 在每次工具调用时读取 `MUSIC_AGENT_PYTHON`，组装 `PYTHONPATH`，通过 `pi.exec("env", ...)` 启动 `python -m integrations.pi.cli`，再解析 stdout JSON。此处存在跨语言进程、环境变量、超时、取消、JSON 错误和 stderr 选择的运行时边界。

`extension.ts:98-111` 的 `before_agent_start` 还会同步调用 Python `guidance.py`，把外部 guidance 和本地 context 拼入 system prompt。这个模式验证了“TS Pi 适配器 + Python 音乐服务”可以工作，也证明它不是零成本边界。

### 4.2 V1 的会话状态和 Checkpoint 形态

`archive/v1/music_agent/integrations/pi/extension.ts:72-84` 使用 `workflow = new Map()` 以 Pi session ID 为键保存工作流。`archive/v1/music_agent/integrations/pi/creation_checkpoint.mjs:12-19` 在内存中保存 `plan`、`validated`、`actual`、`renders`、`checks`、`revised` 等字段，并通过 `pi.appendEntry()` 写审计事件。

`creation_checkpoint.mjs:20-90` 的检查很严格。它会检查项目 revision、单飞、外部 revision 变化、计划漂移、目标轨和保护轨、渲染次数、分析 revision、输出文件新鲜度和失败锁存。这是 V1 证明“硬护栏应靠代码”的直接证据。

但这份 Checkpoint 的主状态是 Extension 运行时内存，审计条目只是记录，不是可恢复的规范化状态快照。Pi session 切换、Extension reload、进程重启和多分支恢复时，`Map`、Checkpoint 和 Session JSONL 之间没有一个明确的单一真相。这正是 V2 需要避免的 Split-Brain 来源。

### 4.3 V1 项目绑定和安全边界

`archive/v1/music_agent/integrations/pi/project_context.mjs:7-28` 检查绝对路径、`..`、符号链接、硬链接、权限和工程 manifest。`:31-114` 以 session ID 管理 binding generation、busy lease、取消失效、路径 identity 变化和审计。

V2 若仅在 Prompt 中写 `protection_scope` 或 `@active`，而不复制这种“opaque reference + lease + generation + recheck”的确定性机制，会退回 V1 已经解决过的越界和陈旧绑定问题。

### 4.4 V1 真实失败记录给出的反例

- `archive/v1/music_agent/docs/reviews/final-real-llm-root-cause-records.md:7-20` 记录过空 schema、未知字段静默丢弃、默认 transpose、模型调用存在但实际音乐结果没有变化的问题。
- 同文件 `:24-35` 记录过用户只说“处理”多个对象时，正确行为应是 inspect 后澄清，而不是随机猜一个操作。测试 oracle 曾把合理澄清误判成失败。
- 同文件 `:37-48` 记录过局部 velocity 修改后区域分析不支持目标范围，模型因此无法完成“修改后分析”的闭环。
- `archive/v1/music_agent/docs/reports/folk-batch-final-report.md:9-10`、`:37-43` 记录过真实 Pi 在渲染后两次调用非法分析参数、绝对音频路径与校验器相冲突的失败。最终第三次调用成功并不抹去前两次失败。
- `archive/v1/music_agent/docs/reviews/core-v1-freeze-remediation-review.md:5-7` 记录过在真实 LLM 基线执行前，scripted gateway 不能被当作真实模型证据。

V1 后续冻结报告的 34/34 是加强 oracle、补齐 schema 和真实重跑后的结果。它说明通过“可发现 schema、严格拒绝未知字段、效果级 oracle、保留失败证据”可以把失败闭合，也说明 V2 不能把 Mock 通过当作真实 Pi/模型/Integration 通过。

## 5. 七个重点攻防维度

### 维度 1｜Pi 1.4.0 真实可行性 vs Part 1 改造路线

**判断：路线 A 需要改名和拆分，当前排序条件不够可执行。**

已实证事实表明 Pi 1.4.0 的 Extension 可以注入 system/context、拦截工具、定制 compaction、注册 Provider，并在 settle 边界请求一次 continuation。RPC 可以提供事件流、`abort`、`steer`、`follow_up` 和 Session 命令。由此可实现一个受限 Completion Gate 和人工介入链路。

架构推演表明，设计文档把四个不同控制面混成“外置编排 + Extension/SDK/RPC”。RPC 是进程控制协议，Extension 是进程内钩子，SDK 是 Node/TS 嵌入接口，Provider 是模型适配层。它们的能力边界不同。尤其是 RPC 没有动态注册 Provider 的命令，`steer` 不能中断当前 turn 的工具批次，`agent_before_settle` 也不能证明外部工程写入完成。

**建议**：A00 将路线 A 改为三层探针矩阵。

1. `SDK + Extension` 探针验证 Completion Gate、SessionManager、custom entry/custom message、custom compaction、Provider/Mock 注入。
2. `RPC + 预加载 Extension` 探针验证跨进程事件、`agent_settled`、`abort`、`steer`、客户端断线和恢复。
3. 只有当两者都无法满足明确的控制需求，才触发路线 B。路线 C 需要一个可复现的“缺失钩子”证据，而不是“实现起来麻烦”。

### 维度 2｜状态机与 LLM 自主性的张力

**判断：12 状态作为全局控制器偏重，作为领域工作流的投影可以保留。**

`INTAKE/CLARIFY/DISCOVER/PLAN/EXECUTE/VERIFY/CRITIQUE/REVISE/HUMAN_REVIEW` 既包含用户交互状态，又包含工具事务状态，又包含音乐质量判断。它们的重试、回滚、用户新请求、并发请求、取消和 `BLOCKED` 恢复路径没有定义。把这些状态做成一个不可跳过的总状态机会迫使 LLM 先满足形式阶段，再处理用户实际意图。

应由代码硬控的内容是权限、项目 binding、opaque ID、expected revision、保护范围、未知字段、单写者/播放中限制、`uncertain` 禁止重放、幂等 request ID、预算和取消。应由 Prompt/工具/钩子软引导的内容是澄清问题、曲式选项、音色偏好、审美取舍、何时需要人工试听以及局部修改候选。

**建议**：把全局状态简化为 `ACTIVE`、`WAITING_USER`、`WAITING_EXTERNAL`、`BLOCKED`、`DELIVERED` 五类运行态，再把 `MusicWorkflow` 作为可插拔领域子状态。阶段完成由证据和 guard 决定，不能由 LLM 口头宣称决定。

### 维度 3｜状态双份真相与双层边界

**判断：当前设计存在明显 Split-Brain 风险，Part 1/Part 2 依赖方向也有循环。**

Pi SDK 文档明确 `SessionManager` 是 finalized model context 的权威来源，Session JSONL 是一个带分支、compaction、context edit、custom entry 和 custom message 的树。`custom` 会持久化 Extension 状态但不进入 LLM context，`custom_message` 会进入 LLM context。设计中的 `WorkingMemory`、Checkpoint、Session JSONL 和外部工程摘要却都被描述为“当前状态”，没有规定谁能覆盖谁。

架构图写成 `Domain → Runtime → Boundary`，但 Completion Gate 又要求合法 `MusicPlan`、保护范围核对、外部回读和 Markdown 设计记录。Runtime 因此已经知道音乐语义，Domain 又需要 Runtime 的状态、预算、错误和 Gate 结果，形成隐性循环依赖。

**建议**：建立一个 Agent Core 自有的、可版本化的 `TaskEventLog` 作为任务语义真相。`WorkingMemory` 只能是该日志按 `session_id + task_id + branch_id` 计算的投影。Pi Session 只负责对话上下文和 Pi 事件，外部工程只负责真实工程状态。两者通过 entry ID、session ID、expected revision、operation ID 关联，不互相复制完整状态。

### 维度 4｜技术栈与语言边界

**判断：留白已经晚到会影响 A01，且 V1 已证明跨语言胶水不是免费选择。**

Pi 是 Node/TS 生态。V1 的 `extension.ts → pi.exec → Python CLI → JSON stdout` 证明 Python 可以承载音乐能力，但也引入进程启动、环境、超时、取消、stderr、版本和序列化问题。V2 的设计把 Provider、Runtime、Checkpoint、状态机、Completion Gate 和 Music Domain 都留到 A01/A04 再决定语言，会导致第一条垂直切片的 API 和持久化方式反复重写。

**建议**：控制面、Runtime、Pi Adapter、Checkpoint、Gate 和模拟 Integration Client 全部使用 TypeScript。若真实 Integration 继续是 Python，明确它是独立进程，通过版本化 JSONL/stdio 端口通信，不能共享可写内存或隐式文件。A00 输出语言 ADR 和取消/错误/序列化基线，A01 只实现一条端到端 TS 路径。

### 维度 5｜音乐专业性边界

**判断：一次性完整 `MusicPlan` 和“符号规则自检”都存在过度承诺。**

第 5.2 节要求在任何写入前同时给出全局、曲式、逐小节和声、配器、音域、混音和试听检查点。这会造成大上下文、计划过早锁定和局部创作空间不足。第 5.5 节列出的“和声一致度、节奏落点合理性、动态弧线”等有一部分只能提供事实统计或启发式提示，不能据此判定音乐性，更不能把规则分数当人工听感。

局部修订的“技术上未越界”也不等于“音乐上衔接自然”。需要保留锚点 revision、相邻段落上下文、和声/动机/音域连续性和用户听感反馈，且允许模型提出多版本候选而不是强行单一自动修订。

**建议**：采用渐进细化：`Brief → 骨架 MusicPlan → 段落/声部细化 → 执行候选 → 事实校验 → 人工试听 → RevisionPlan`。校验器只报告可证事实，启发式评审标记为 `heuristic`，人工听感只来自用户。MusicPlan 版本必须和执行 revision、能力快照和候选方案关联。

### 维度 6｜交互形态与用户体验盲区

**判断：当前文档是 Batch/Core 设计，不是完整的 Pi 用户交互架构。**

Pi 1.4.0 的 TUI、RPC 和非交互模式有不同的输入、队列、取消、输出和生命周期。设计中的 `HUMAN_GATE_PLAN`、`HUMAN_REVIEW` 没有定义 TUI 如何停住、RPC 客户端如何知道要提问、批处理如何返回 `WAITING_USER`，也没有定义用户试听后如何附带 artifact、版本或自然语言反馈。多版本方案对比、分支恢复和“试听后只改副歌第 9–16 小节”都会影响任务日志和 Session branch。

**建议**：A01 的垂直切片同时定义三种交互协议：TUI 交互、RPC headless、CLI batch。统一事件包括 `task_waiting_user`、`task_progress`、`artifact_ready`、`task_blocked`、`task_settled`，并明确 `abort`、`steer`、`follow_up` 的语义。试听反馈必须以 artifact/version/revision 引用回流，不能只拼接成普通聊天文本。

### 维度 7｜模拟 Integration 失真与 A00–A08 路线切分

**判断：模拟器必须先变成“契约故障注入器”，当前路线把关键边界推迟到 A07/A08。**

EIP-001 和 Engine 资料给出的现实限制包括单进程单工程单写者、播放中拒绝编辑/保存/导出、Dummy 不提供实时试听、SF3/SFZ unsupported、复杂 tempo map 不在首批、Vamp 可能缺失、batch 默认 stop-on-error 且不承诺任意跨操作回滚、`uncertain` 要先 reopen/session_summary 核对。设计第 6 节的能力需求表和第 5.3 节的“优雅降级”没有把这些限制提升为模拟器的强制行为。

A00–A08 还存在顺序问题。A01/A02 需要先有语言、TaskEventLog、交互和 Pi 控制面决策。A07 才提交 `AIP-001` 会让 A04–A06 依赖一组未登记的能力语义。A08 才做真实多模型和长程故障压测过晚，无法为 A02/A03 的 Runtime 选择提供早期证据。

**建议**：A00 完成 Pi 控制矩阵和边界契约最小草案，A01 完成单任务/单工具/单人工介入垂直切片，A02 合并状态、Gate、任务日志和恢复，A03 再扩展多 Provider/压缩。A04–A06 只实现 progressive MusicPlan、能力快照和局部保护。A07 在第一批需求稳定后登记 `CAPABILITY_NEEDS` 与 `AIP-001`，A08 才做真实联调和长程评测。

## 6. 分级问题清单

以下问题按阻塞程度排序。每条均包含位置、问题本质、失效原因和具体建议。`事实` 表示已实证，`推演` 表示需要 A00 通过探针证伪或确认。

### 6.1 严重阻塞（Major）

#### M-01｜路线 A 把 SDK、Extension、RPC 和 Provider 当成同一个控制面

- **位置**：设计文档 §4.1、§8.1、A00–A03。
- **问题本质**：`--mode rpc` 只提供命令/事件协议，没有动态 Provider 注册接口；Completion Gate 和自定义 compaction 属于进程内 Extension/SDK 钩子；`--no-builtin-tools` 仍保留 Extension/custom tools。
- **为什么会出事**：如果 A01 选 Python RPC 客户端，却按文档假设直接注入 Mock Provider、接管压缩和拦截停止，会在实现阶段才发现必须预加载 TS Extension 或改用 SDK。路线排序会失真，触发 Fork 的判断也没有可测阈值。
- **证据性质**：已实证事实，见本报告 §3.2–§3.5。
- **具体修改建议**：把路线 A 拆成 SDK+Extension、RPC+预加载 Extension、纯 RPC 三个候选；为每项列出“能否继续一次、能否自定义 compaction、能否注册 Provider、能否中途 abort、能否读取 Session entry、能否运行离线 Mock”的探针结果和失败阈值。没有探针证据不得声称路线 A 支持某能力。

#### M-02｜Completion Gate 没有可验证的提交证明，且天然可能死磕

- **位置**：§4.3、§4.2 的 `VERIFY/CRITIQUE/DELIVER`、§8.4。
- **问题本质**：`agent_before_settle` 能追加消息并请求一次 continuation，但它只控制下一次模型请求，不证明外部工程写入已提交、设计文档已持久化、artifact 可读或保护范围已通过独立回读。
- **为什么会出事**：弱模型可能反复生成“缺少检查”的文本，强模型可能让模型可见状态满足表面条件却没有真实副作用。固定 N=2–3 既可能太低，也可能在高延迟任务上浪费预算。无限 `continue` 会进入 Pi continuation loop。
- **证据性质**：已实证钩子语义 + 架构推演。
- **具体修改建议**：把 Gate 定义为“证据策略”，每个退出条件绑定 `operation_id`、`expected_revision`、回读摘要哈希、artifact 引用和设计记录版本。Gate 只允许一次结构化 remediation continuation，超过预算输出 `PARTIAL` 或 `BLOCKED`，不能偷偷继续写。`DELIVERED` 必须由代码根据证据生成，不能由模型文本生成。

#### M-03｜WorkingMemory、Checkpoint、Pi Session 和外部工程之间存在 Split-Brain

- **位置**：§3、§4.2、§4.4、§8.3。
- **问题本质**：设计同时把 WorkingMemory、Checkpoint 快照、Pi 原生 Session JSONL、外部工程摘要和 Markdown 设计记录视为长期事实，但没有定义权威层、覆盖方向、分支语义和冲突解决。
- **为什么会出事**：Pi Session 有 branch/compaction/context edit。Pi `custom` entry 不进入 LLM context，`custom_message` 会进入。外部 Checkpoint 可能比 Session 新，或 Session 恢复到另一分支。模型看到的状态、Gate 读取的状态和 Engine 实际 revision 会不一致。
- **证据性质**：已实证 Pi Session 语义 + 架构推演，见 §3.4。
- **具体修改建议**：新增 `TaskEventLog` 作为 Agent Core 任务语义唯一真相，包含 `task_id/session_id/branch_id/sequence/plan_version/expected_revision/operation_id`。WorkingMemory 只能由该日志派生。Pi Session 只保留对话和 Pi 生命周期，Engine 只保留工程。恢复时先校验三者引用和 revision，再决定继续、分支或阻塞。

#### M-04｜Part 1“零音乐硬编码”与 Gate/保护/设计记录要求互相矛盾

- **位置**：§3 的双层图、§3 核心解耦原则、§4.3、§5.4–§5.5。
- **问题本质**：Runtime 被声明为通用层，却要求检查 `MusicPlan`、保护音轨、音乐设计 Markdown 和外部工程回读。Domain 又依赖 Runtime 的状态、预算、错误恢复和 Gate 结果。
- **为什么会出事**：实现会出现 Runtime import Domain 类型，Domain 反过来调用 Runtime 私有状态，或把“通用接口”做成带音乐字段的伪通用抽象，最终无法独立测试和复用。
- **证据性质**：架构推演。
- **具体修改建议**：Runtime 只提供 `TaskPolicy`、`ProofObligation`、`EffectJournal`、`ContinuationDecision` 等通用端口。Music Domain 注册自己的 obligation/validator。Runtime 不认识 track/bar/key，Domain 不读取 Pi 内部对象。依赖图改成 Domain/Adapter 实现端口，Runtime 只消费端口结果。

#### M-05｜12 状态全局状态机过重，且没有硬护栏/软引导矩阵

- **位置**：§4.2、§8.2。
- **问题本质**：状态图把意图澄清、能力发现、计划质量、工具事务、技术核验、审美批评、人工试听和交付放进一个串行状态机，没有定义嵌套任务、用户新请求、并发、取消、超时和恢复后的重入。
- **为什么会出事**：模型为了满足形式顺序而跳过真正需要的判断。局部修订、只读分析、试听反馈和计划比较不一定需要经历完整创作链。`BLOCKED → [*]` 也没有恢复或分支语义。
- **证据性质**：架构推演，并由 V1 `CreationCheckpoint` 的窄流程经验反向印证。
- **具体修改建议**：用五类运行态加可插拔领域 workflow。代码硬控权限、binding、revision、保护、错误类别、幂等、预算、取消和 `uncertain`。Prompt/工具软引导澄清、审美、候选和人工试听。每个 workflow 明确可跳过、可回退、可等待和可恢复边。

#### M-06｜Integration ↔ Agent Core 尚无可消费的稳定契约，设计却按未来接口做架构承诺

- **位置**：§6、A05–A07、§8.6。
- **问题本质**：`contracts/integration-agent/README.md` 明确为 `PROPOSED` 入口，没有稳定 AIP。EIP-001 也仍为 `PROPOSED`。设计已把能力发现、工程摘要、编排、试听、导出和音频分析当成可调用能力集合。
- **为什么会出事**：A04–A06 会先写出自定义 schema、错误码和结果语义，A07 再提交提案，导致 Agent Core 内部接口与实际 Integration 语义错位。根级规则明确 Mock 通过不等于稳定接口。
- **证据性质**：已实证事实，见 `contracts/README.md:7-11`、`contracts/interface-index.md:17-27`、`contracts/integration-agent/README.md:1-18`。
- **具体修改建议**：A00 先在 `music_agent_core` 内建立需求记录，不伪造稳定协议。每条需求标注 `planned/independently-tested/integration-verified`、前置条件、限制、副作用、版本、证据和开放问题。A07 只把已经由模拟器和最小真实样例验证的语义提交为 `PROPOSED`。

#### M-07｜模拟 Integration 当前没有被要求复现真实 Engine 失效边界

- **位置**：§5.3、§6、A05–A08、§8.6。
- **问题本质**：设计提到“模拟 Integration”，但没有把单写者、播放中拒绝写/导出、Dummy 无实时试听、SF3/SFZ unsupported、Vamp 缺失、复杂 tempo map 缺失、batch 部分成功和 uncertain 恢复设为强制模拟行为。
- **为什么会出事**：Agent 在理想替身上通过能力发现、局部保护和 Completion Gate，到了 R02 才遇到 `ENGINE_BUSY`、`edit_while_playing`、`partial_failure` 或 `save_verify_uncertain`，任务状态和恢复策略需要整体重写。
- **证据性质**：已实证 Engine/EIP 限制，见 `contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md:16-28,52-56,114-122` 及 `headless_music_engine/docs/CAPABILITY_REGISTRY.md`。
- **具体修改建议**：模拟器按真实能力版本固定限制，并提供故障注入矩阵：播放状态、单写者冲突、重启、取消、每个批次 step 失败、unknown/uncertain、资源不可用、跨边界长音、无 Vamp。每个场景检查工程 revision、artifact、history 和保护范围，而不是只检查返回 JSON。

#### M-08｜语言边界延迟到 A01，已经会改变 Runtime 和契约形态

- **位置**：§4.6、§7 A01–A03、§8.8。
- **问题本质**：Provider、Runtime、Checkpoint、Domain 和模拟 Integration 的语言未定，但它们需要共享取消、事件、错误、序列化和持久化语义。
- **为什么会出事**：如果 A01 先写 Python RPC，后续发现 Pi SDK 的关键能力只在 TS 可用，就会重做 Session、Extension、Provider 和测试底座。如果先写 TS 又把 Python 直接 import 进来，会违反 V2 项目边界并重演 V1 胶水成本。
- **证据性质**：V1 胶水为已实证事实，重构风险为架构推演。
- **具体修改建议**：A00 决定“TS 控制面 + 可选 Python 进程端口”。所有跨语言通信使用版本化 JSONL、request ID、取消、错误分类、能力版本和相对 artifact 引用。禁止共享可写状态。A01 先只实现 TS SDK/Extension 垂直切片。

#### M-09｜交互形态缺失使人工门、试听反馈和中途纠偏无法落地

- **位置**：§4.2、§5.5、§7 A01/A06/A08、§8.7。
- **问题本质**：文档描述了 TUI、RPC、Batch 的可能性，却没有规定它们的共同事件模型、输入队列、人工等待、取消、artifact 引用和版本比较。
- **为什么会出事**：TUI 可以等待 UI prompt，RPC 客户端可能只看到 `agent_settled`，Batch 不能交互。用户在长任务中发送“停一下，只保留鼓组第 17–24 小节”时，steer 可能等到当前工具批次结束才生效。试听反馈没有稳定的 revision/artifact 关联。
- **证据性质**：Pi 输入队列事实 + 架构推演，见 `/home/master/data/apps/ai/agent/pi/packages/coding-agent/docs/rpc-commands.md:20-128`。
- **具体修改建议**：在 A00/A01 前定义统一 task event envelope。最少包含 `task_waiting_user`、`task_progress`、`artifact_ready`、`task_blocked`、`task_settled`、`abort_requested`、`steer_queued`。把 TUI、RPC、Batch 都映射到同一事件语义，试听反馈必须引用 artifact、plan_version 和 engine revision。

#### M-10｜MusicPlan 和符号自检把事实校验、启发式和审美判断混为一层

- **位置**：§5.2、§5.5、§8.5。
- **问题本质**：一次性 MusicPlan 要求过多细节，且“和声一致度、节奏落点合理性、动态弧线、音域重叠”没有标注哪些是确定性事实、哪些是启发式、哪些必须人工判断。
- **为什么会出事**：模型会为了通过 schema 生成表面完整但没有音乐价值的计划。规则分数可能被当作质量证明。局部修订只比较范围和音符合法性时，仍可能破坏动机、和声功能或段落衔接。
- **证据性质**：架构推演，V1 的“只看工具调用不能代表实际效果”提供相同类别的历史反例。
- **具体修改建议**：采用渐进细化和多候选。校验器输出 `fact`、`heuristic`、`human_required` 三类结果，禁止把 heuristic 变成“通过/失败”的唯一依据。局部修订必须保存锚定 revision、邻接上下文、动机/和声约束和试听反馈。

#### M-11｜外部写操作、Checkpoint 和设计记录缺少统一提交/幂等协议

- **位置**：§4.2、§4.3、§4.5、§5.4–§5.5、§6。
- **问题本质**：设计要求每次状态跃迁原子写快照、外部工程回读、Markdown 设计记录更新和保护 diff，但没有统一 `operation_id`、expected revision、重放语义、提交顺序和崩溃恢复。
- **为什么会出事**：Engine batch 可能部分成功，`uncertain` 可能发生在保存后、回读前，Checkpoint 可能已写而 Markdown 未写，或反之。重启后再次调用会重复创建、重复导出或把未确认结果当成成功。
- **证据性质**：Engine `request_id`/partial failure/uncertain 事实 + 架构推演，见 EIP-001 `:38-56,93-121`。
- **具体修改建议**：所有写操作使用唯一 `operation_id` 和 `expected_revision`，先记录 intent，再调用 Integration，再记录公开终态，再生成 Gate proof。`uncertain` 只能进入 `RECOVERY_REQUIRED`，先执行只读核对。Checkpoint、TaskEventLog 和设计记录采用可恢复日志或明确的两阶段状态，不声称跨 Engine/文件系统原子事务。

#### M-12｜“去 coding 化”没有形成真正的工具和信任边界

- **位置**：§2.1.5、§3、§4.1、§4.6。
- **问题本质**：设计把 `--no-builtin-tools`、自定义 Extension 和外部 Integration 视作工具隔离，但 Pi Extension 与 Agent 进程拥有相同 OS 权限，V1 又通过 `pi.exec` 运行 Python 和读取路径。
- **为什么会出事**：模型不能直接调用 builtin `bash/edit/write` 不等于 Extension 不能执行 shell、读任意文件或写任意路径。若音乐工具失败后让模型退回通用工具，公开能力边界会被绕过。项目 trust、绝对路径、symlink、凭据、日志脱敏和子进程权限也未纳入 Runtime 设计。
- **证据性质**：Pi Extension 权限事实 + V1 路径绑定事实 + 架构推演。
- **具体修改建议**：A00 产出工具暴露清单、Extension trust 模型、Integration 子进程权限、项目路径解析、artifact sandbox、凭据不进入事件/Session、错误信息脱敏和“禁止 fallback 到 coding tools”的测试。安全门必须在工具执行层和 Adapter 层双重存在，不能依赖 Prompt。

### 6.2 需细化修订（Moderate）

#### Mo-01｜A00–A08 阶段过细且局部顺序倒挂

- **位置**：§7 全表。
- **问题本质**：A01/A02/A03 分拆了 Pi 宿主、状态机、记忆和多 Provider，但这些能力共享同一条 Session/事件/语言基础。A07 才整理跨边界需求，A08 才开始长程故障压测。
- **为什么会出事**：前面每阶段都可能重新定义事件和持久化，跨项目需求晚到会造成重复实现。早期没有真实或故障注入样例，无法判断 Runtime 设计是否有效。
- **证据性质**：架构推演。
- **具体修改建议**：将 A00+A01 合并为“控制面与一条垂直切片”，将 A02+A03 合并为“任务日志、Gate、恢复和 Provider profile”，把最小 `CAPABILITY_NEEDS` 提前到 A00/A01。A08 只做扩展联调和长程评测。

#### Mo-02｜MusicPlan/RevisionPlan “概念层”没有版本、迁移和兼容策略

- **位置**：§5.2、§5.4、§7 A04/A06。
- **问题本质**：文档刻意不冻结 schema，但 Gate、Checkpoint、Diff、设计记录和评测都依赖字段存在。
- **为什么会出事**：计划结构改变后，旧任务无法恢复，模型输出无法重放，设计记录无法判断同一计划是否漂移。
- **证据性质**：架构推演。
- **具体修改建议**：先冻结内部最小 envelope，包含 schema version、plan id、parent plan id、engine revision、capability snapshot hash。音乐字段允许扩展，但必须有迁移和未知字段拒绝策略。

#### Mo-03｜Checkpoint 的“原子持久化”未定义崩溃语义

- **位置**：§4.2 第 121 行。
- **问题本质**：只写“原子持久化快照”，没有 lock、fsync、临时文件、损坏检测、并发写、恢复选择和版本。
- **为什么会出事**：进程在 rename、Engine 写入或 Markdown 更新之间崩溃时，可能留下新旧快照混合状态。多个 Pi Session 同时写同一任务也没有 owner。
- **证据性质**：架构推演，Engine 现有文档也明确存在单写者与 uncertain 边界。
- **具体修改建议**：定义单任务 owner/lease、序列号、校验和、原子替换和启动扫描。快照只保存可重建事实，不保存无法验证的“成功”标记。

#### Mo-04｜Protection Scope 只覆盖轨道/小节，不覆盖真实音乐和工程副作用

- **位置**：§4.2、§5.4、§6 能力表。
- **问题本质**：没有定义跨边界长音、重叠区域、CC/弯音/踏板、音源绑定、混音、导出 artifact、tempo map 和非目标元数据如何比较。
- **为什么会出事**：Engine 当前局部保护保留跨边界长音，但并不承诺复杂 CC、弯音或自动化。仅比较音符 pitch/start/length 可能漏掉音色、力度、Pan、效果器或工程 dirty 状态变化。
- **证据性质**：已实证 Engine 限制，见 EIP-001 `:21-28,120-121`。
- **具体修改建议**：Protection Scope 分成音符、表现、音源、混音、时间线、artifact 和工程元数据七类。每类定义可观察字段、比较方式和“不支持即阻塞”的规则。

#### Mo-05｜HUMAN_GATE_PLAN/HUMAN_REVIEW 没有批准、拒绝、超时和审计语义

- **位置**：§4.2、§5.5、§8.7。
- **问题本质**：人工门只画在状态图中，没有定义用户批准的是计划版本、具体副作用还是降级方案，也没有拒绝、超时、断线和重新进入语义。
- **为什么会出事**：模型可能把用户的“看起来可以”解释为批准写入，Batch 可能永远等待，RPC 客户端重连后也无法知道待批准对象。
- **证据性质**：架构推演。
- **具体修改建议**：人工门产生不可变 `approval_request`，绑定 plan/revision/capability snapshot 和副作用摘要。批准、拒绝、修改、超时、断线都写入 TaskEventLog，默认拒绝高影响写入。

#### Mo-06｜多 Provider 切换和双轨评测没有上下文/质量政策

- **位置**：§4.6、§7 A03/A08、§8.1/§8.8。
- **问题本质**：设计允许无缝切换 Provider/模型，却未定义 context window、工具协议、思考级别、usage、缓存、响应风格、计划漂移和失败重试的兼容条件。
- **为什么会出事**：在同一任务中切换模型可能改变计划、压缩摘要和工具选择。把不同模型的完成率简单比较会把模型能力、网络、Provider 错误和 Gate 策略混在一起。
- **证据性质**：Pi Provider API 事实 + 架构推演。
- **具体修改建议**：建立 Provider profile，记录支持的 API、工具/图像能力、context window、max tokens、取消、usage 和错误映射。任务内切换必须显式记录并重新验证 plan/working-memory。评测拆分逻辑正确性、契约合规、成本/延迟和人工听感。

#### Mo-07｜Capability Snapshot 没有新鲜度、失效和后端变化语义

- **位置**：§4.4 `capability_snapshot`、§5.3、§6 能力发现。
- **问题本质**：发现结果被当作工作记忆不变量，但 Engine 后端、播放状态、音源目录和 Vamp 可用性可能在任务中变化。
- **为什么会出事**：计划阶段发现可用，执行阶段因播放中或进程重启变成 rejected/unavailable。旧 snapshot 也可能诱导模型继续使用已失效 sound_id。
- **证据性质**：Engine 后端启动选择和播放限制为已实证事实，失效传播为架构推演。
- **具体修改建议**：能力快照带 provider/version、timestamp/TTL、session_id、backend state 和 capability fingerprint。写操作前对高风险前置条件重新核验，发生变化时生成 `capability_changed` 事件并进入重规划或人工门。

#### Mo-08｜渲染、试听和 artifact 生命周期不足以支持多轮反馈

- **位置**：§5.5、§6 “音源/混音/试听与导出”、A06/A08。
- **问题本质**：文档要求“导出产物存在”“人工试听反馈”，但没有定义 artifact 的相对引用、revision、哈希、过期、删除、播放中导出拒绝和多版本比较。
- **为什么会出事**：用户听到的音频可能不是当前 revision，设计记录也无法证明它对应哪一版。Dummy 可离线导出但没有实时试听，Agent 不能把渲染成功当作人工听感完成。
- **证据性质**：Engine EIP-001 与交接材料为已实证事实，artifact 影响为推演。
- **具体修改建议**：每个 artifact 记录 `artifact_id/relative_path/engine_session_id/revision/sha256/created_by/availability`。试听反馈绑定 artifact ID。把 `technical_rendered` 和 `human_listened` 分成两个独立证据状态。

#### Mo-09｜错误分类与批量部分失败的映射不完整

- **位置**：§4.5、§6、§8.6。
- **问题本质**：设计使用 `invalid_input/unavailable/conflict/uncertain/precondition`，而 EIP-001 同时有 `status=succeeded/rejected/failed`、`execution_failed` 和 batch `partial_failure`。没有定义映射和状态机转移。
- **为什么会出事**：`rejected/edit_while_playing`、`ENGINE_BUSY`、`partial_failure` 可能被错误当成可重试失败。Gate 可能在部分成功后宣称阶段完成，或重复执行已经成功的 step。
- **证据性质**：已实证 EIP-001 `:44-56,107-122`。
- **具体修改建议**：建立版本化错误映射表，区分命令接受状态、业务终态和任务终态。每个 batch step 保存 request ID、执行 revision 和恢复提示。部分成功默认进入 `RECOVERY_REQUIRED`，不能自动回滚或重放整个批次。

#### Mo-10｜Markdown 设计记录的所有权、路径、并发和脱敏未定义

- **位置**：§5.5、§6、§7 A04/A08。
- **问题本质**：文档要求独立 Markdown 记录，但没有规定由 Agent Core 还是 Pi Extension 写、如何绑定 task/version、如何防止模型写入任意路径、如何避免凭据和绝对路径泄露。
- **为什么会出事**：记录可能与 Checkpoint/Session 不一致，多个任务追加同一文件，或把 Provider payload、工程绝对路径和 API 错误写入报告。V1 已经需要路径和日志脱敏约束。
- **证据性质**：架构推演，V1 路径安全事实见 §4.3。
- **具体修改建议**：由 Agent Core 独占交付记录目录，使用 task/version 文件名和追加事件，不允许模型直接选择任意路径。写入前做 secret/absolute-path redaction，记录只引用 opaque IDs 和相对 artifact。

### 6.3 建议优化（Minor）

#### Mi-01｜状态、结果和生命周期词汇不统一

- **位置**：全文的 `DONE`、`DELIVER`、`HUMAN_REVIEW`、`BLOCKED`、`uncertain`、`rejected`、`failed`。
- **问题本质**：有些词是运行态，有些是命令状态，有些是人工证据状态，未区分。
- **为什么会出事**：日志、测试 oracle 和用户界面会把不同层级的状态直接比较。
- **证据性质**：架构推演。
- **具体修改建议**：增加词汇表，分别定义 task status、operation status、evidence status 和 human review status。

#### Mi-02｜“最多 2–3 个澄清问题”没有按风险和上下文自适应

- **位置**：§5.1。
- **问题本质**：问题数量被固定为经验值，没有区分高影响写入、只读分析、已有工程修订和纯规划。
- **为什么会出事**：复杂修订可能需要更多必要信息，简单只读请求则不应被多轮阻塞。
- **证据性质**：架构推演。
- **具体修改建议**：按“缺失信息导致的副作用/返工成本”排序问题，允许 workflow 配置上限和直接采用默认值的审计记录。

#### Mi-03｜示例没有展示任务 ID、计划版本、operation ID 和 expected revision

- **位置**：§4.2、§4.3、§5.4、§6 表格。
- **问题本质**：概念字段只有 `task_goal`、`active_plan_summary` 和 `protection_scope`，缺少恢复与幂等所需关联字段。
- **为什么会出事**：读者无法据此设计可重放的事件、测试夹具或跨进程关联。
- **证据性质**：架构推演。
- **具体修改建议**：在每个概念样例中展示 `task_id/plan_id/plan_version/operation_id/session_id/engine_revision`。

#### Mi-04｜状态图缺少取消、超时、断线、并发和分支路径

- **位置**：§4.2 Mermaid 图。
- **问题本质**：图只表达成功、失败和人工审查，没有表示 Pi `abort`、RPC 断线、Engine 重启和 Session fork。
- **为什么会出事**：实现者会自行发明不同的恢复语义，导致测试不可比。
- **证据性质**：架构推演。
- **具体修改建议**：补充正交的 cancel/timeout/recovery/fork 边，或在图旁给出状态转移表。

#### Mi-05｜评测指标没有成本、延迟、重试放大和人工基线

- **位置**：§4.6、A08。
- **问题本质**：只列任务完成率、工具合规率、Gate 拦截次数、规划完整度和人工听感，没有 token/cost、wall-clock、重试次数、失败证据和人工评分协议。
- **为什么会出事**：一个不断调用模型直到 Gate 通过的实现可能完成率更高，但成本和用户体验更差。
- **证据性质**：架构推演。
- **具体修改建议**：增加每任务成本、时延、工具调用数、Gate remediation 数、最终状态分布和人工试听评分协议，并保留原始事件。

## 7. 对设计文档第 8 节八个质疑点的明确回答

### 质疑 1｜Pi 1.4.0 是否真的支持路线 A 的控制粒度？

**答案：部分支持，当前表述过宽。** `agent_before_settle`、`turn_end`、`context_with_system`、`session_before_compact`、`tool_call` 和 Provider Extension 足以实现受限 Gate、工作记忆注入、自定义 compaction、工具阻断和离线 Provider。RPC 本身不能动态注册 Provider，也不能把 steer 插入当前 provider token 流中。A00 必须以 SDK+Extension 为首个探针，并把 RPC 定义成外部控制面，而不是把 RPC 当作全部内核能力。

### 质疑 2｜12 状态是必要还是过重？

**答案：作为音乐 workflow 草图有用，作为 Runtime 全局状态机过重。** 硬控应集中在授权、binding、revision、保护、幂等、错误、预算、取消和 uncertain。澄清、规划、审美、候选、试听和是否修订应由领域 workflow、Prompt、工具和人工门软引导。建议采用五类运行态加可插拔领域子状态。

### 质疑 3｜如何避免 WorkingMemory 与 Pi Session 双份真相？

**答案：必须明确三层所有权。** Pi `SessionManager` 是对话 context 的权威，Agent Core `TaskEventLog` 是任务/计划/决策/反馈的权威，Engine 是真实工程和 revision 的权威。WorkingMemory 只能是任务日志的派生投影，不能再成为第四份可写真相。所有关联通过 session/entry/task/operation/revision 引用完成。

### 质疑 4｜Completion Gate 如何避免死磕循环？

**答案：固定 N=2–3 不足以作为协议。** Gate 应在每次 settle 只生成一次结构化缺口和 remediation continuation，缺口必须可由代码验证。超过预算、重复 proof hash 或相同失败指纹时转 `PARTIAL`/`BLOCKED`，并交付已验证证据和待人工动作。Gate 不能在没有外部回读的情况下把模型文本当成功。

### 质疑 5｜MusicPlan 应一次性完整生成还是渐进细化？

**答案：采用渐进细化。** 先稳定全局骨架、能力限制和保护范围，再按段落/声部生成细节和候选。每次细化保存 plan version 和 parent version。符号检查区分 fact/heuristic/human_required，局部修订同时使用相邻音乐上下文和试听反馈。

### 质疑 6｜如何防止模拟 Integration 自证循环？

**答案：模拟器必须把现实限制作为不可绕过的测试行为。** 至少复现单写者、播放中拒绝、Dummy 无实时试听、SF3/SFZ unsupported、常数 tempo、Vamp 缺失、batch 部分成功、uncertain 先核对、跨边界长音和不透明 ID。测试必须核对 revision、artifact、history、保护范围和失败后的真实状态。Mock 通过只能标 `independently-tested`，不能标 `integration-verified` 或 `STABLE`。

### 质疑 7｜交互形态未明会怎样影响架构？

**答案：影响很大。** TUI、RPC 和 Batch 对人工等待、队列、取消、输出和重连的语义不同。应先定义统一 task event envelope，再分别实现 TUI/RPC/Batch adapter。长任务纠偏使用 `abort` 或 turn 边界 `steer`，试听反馈使用 artifact/version 引用，多版本方案使用 TaskEventLog 分支，而不是依赖聊天历史自然记忆。

### 质疑 8｜V2 应选全 TS、纯 Python RPC 还是混合？

**答案：控制面全 TypeScript，Python 只作为明确的外部能力进程。** Pi SDK/Extension、Runtime、Gate、Checkpoint、模拟器和测试底座放在 TS。若真实 Integration 的既有能力仍在 Python，使用版本化 stdio JSONL 端口，不共享文件和内存状态。A00 必须先冻结该边界，否则 A01 会同时承担架构试错和业务实现。

## 8. 修订后的推荐架构取舍

### 8.1 Pi 适配层

- 以 Pi 1.4.0 SDK+Extension 作为第一实现基线，不 Fork。
- Extension 负责音乐工具注册、工具执行前置检查、`turn_end`/`agent_before_settle` Gate 边界、`context_with_system` 工作记忆注入、`session_before_compact` 自定义摘要、TUI 状态显示和可选 Provider 注册。
- TypeScript SDK 宿主负责确定性测试、TaskEventLog、Mock Provider 和模拟 Integration Client。
- RPC 作为 Python/其他语言/上层 UI 的隔离控制面。RPC 客户端等待 `agent_settled`，不把 `prompt` response 当完成。Provider 注入通过启动时 Extension 或 SDK，不设计不存在的 `register_provider` RPC。
- 路线 B/C 只有在探针证明“不能请求边界 continuation、不能提供可信 compaction、不能阻断工具或不能注入测试 Provider”时才触发。

### 8.2 状态与所有权

```text
Pi SessionManager       -> 对话 transcript、Pi branch、compaction、tool/message entry
Agent Core TaskEventLog -> task、plan、decision、protection、feedback、proof、approval
Integration/Engine      -> opaque session/track/artifact、真实工程 revision 和持久化生命周期
WorkingMemory           -> TaskEventLog + 当前 Pi branch 的派生投影
```

任务事件至少关联 `task_id/session_id/branch_id/sequence/plan_version/operation_id/expected_revision`。任何一层都不能通过共享可写目录替代公开边界。

### 8.3 Gate 与恢复

- Gate 是代码执行的 proof policy，不是模型审美评分器。
- 每个领域 workflow 注册 `ProofObligation`，如 plan schema、能力快照、操作终态、回读摘要、保护 diff、artifact 和设计记录版本。
- Gate 在 `agent_before_settle` 只允许一次 remediation continuation。重复 proof hash、重复错误指纹、预算耗尽、用户取消或 uncertain 均转人工可解释状态。
- 交付状态分为 `VERIFIED`、`PARTIAL`、`BLOCKED`、`WAITING_USER`。`VERIFIED` 只能由代码根据证据生成。

### 8.4 音乐领域层

- `MusicBrief` 只表达意图、硬约束、保护和可接受默认。
- `MusicPlan` 采用骨架到分段/分轨的 progressive elaboration，带版本和父版本。
- 结构校验器输出事实；规则评审输出启发式；试听输出用户反馈。三者不得合并成单一“音乐质量通过”。
- `RevisionPlan` 绑定基准 revision、目标/保护七类 scope、相邻上下文、候选方案和回读 proof。

### 8.5 Integration 端口和模拟器

- 只消费 opaque IDs、能力快照、结构化摘要、operation ID、expected revision 和错误分类。
- 模拟器按 EIP-001 限制运行，并注入冲突、播放、资源、Vamp、uncertain、部分成功和重启故障。
- AIP-001 在最小真实样例和模拟器证据后保持 `PROPOSED`，不在 A01/A02 私自冻结稳定 schema。

## 9. A00 启动前最小文档修订清单

下面是允许进入 A00 前必须补齐的最小文档修订，不要求在本次评审中直接修改设计文档。

1. **Pi 控制矩阵**：逐项记录 SDK、Extension、RPC、TUI、Provider 的可行性、探针命令、预期事件、成功/失败阈值。
2. **路线 ADR 前置条件**：明确路线 A 的三种实现形态，以及触发 B/C 的可证伪条件。
3. **状态所有权图**：标出 Pi Session、TaskEventLog、WorkingMemory、Checkpoint、Engine revision、artifact 的唯一权威和引用关系。
4. **Hard/Soft Guardrail 表**：列出代码强控、Prompt/工具软引导、人工决策和不可自动恢复项。
5. **Gate Proof 规范**：定义 proof obligation、remediation 次数、重复指纹、`VERIFIED/PARTIAL/BLOCKED/WAITING_USER` 和未通过交付格式。
6. **语言 ADR**：确定 TS 控制面，写清 Python 进程端口、JSONL envelope、取消、超时、错误、版本和绝对路径禁止项。
7. **内部最小数据 envelope**：为 TaskEvent、MusicPlan、RevisionPlan、CapabilitySnapshot、OperationResult 和 artifact 增加版本、ID、revision、hash 和迁移规则。
8. **交互契约**：定义 TUI/RPC/Batch 共用事件，说明人工等待、`abort`、`steer`、`follow_up`、断线、重连和多版本分支。
9. **现实能力矩阵**：把 Engine/EIP-001 的单写者、播放中禁写、Dummy、SF3/SFZ、Vamp、常数 tempo、partial batch、uncertain 写入模拟器验收表。
10. **安全边界说明**：定义 Extension trust、工具 allowlist、Integration 子进程权限、工程路径/symlink/硬链接检查、artifact sandbox、secret redaction 和禁止 coding-tool fallback。
11. **A00–A08 重排表**：把最小 `CAPABILITY_NEEDS`、一条 TS 垂直切片和 Pi 控制探针前置，把 A02/A03 的 Runtime 基础合并，避免 A07 才发现接口缺口。
12. **评测协议**：增加成本、时延、重试放大、原始事件、失败保留、Provider profile 和人工试听评分规则。Scripted/Mock 结果不得进入真实 LLM 或 integration-verified 统计。

## 10. 结论

V2 草案的边界意识和 V1 经验吸收方向是对的，但当前文本仍把“想要的 Agent 行为”当作“Pi 已提供的控制面”，把“模拟能力成功”当作“未来真实边界可联调”，把“计划/记忆/Checkpoint/Session”当作可并存而无需权威规则的状态。Pi 1.4.0 足以支持一个不 Fork 的第一版运行时，但必须先完成本报告列出的控制矩阵、状态所有权、语言边界、Gate proof、交互契约和契约保真模拟器修订。

在这些修订完成前，不建议启动 A00 的源码路线拍板，更不建议进入 A01 生产实现。修订后可以从 SDK+Extension 的最小垂直切片开始，并在同一任务上同时验证 TUI、RPC、取消、人工等待、Mock Provider、压缩恢复和真实边界故障。

DESIGN_REVIEW_STATUS=PASS
DESIGN_VERDICT=REVISE_BEFORE_A00
MAJOR_ISSUES=12
MODERATE_ISSUES=10
MINOR_ISSUES=5
LOCAL_PI_PROBED=YES
V1_LESSONS_CHECKED=YES
EXISTING_FILES_MODIFIED=NO
NEXT_STAGE=HUMAN_REVIEW
