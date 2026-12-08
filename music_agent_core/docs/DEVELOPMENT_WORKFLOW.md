# Music Agent Core 开发流程手册

状态：`A07_PASS → HUMAN_REVIEW`（等待根级 R02 联调协调）
适用范围：`music_agent_core/` 独立子项目
关联文档：[`MUSIC_AGENT_CORE_DESIGN.md`](MUSIC_AGENT_CORE_DESIGN.md)｜[`CAPABILITY_NEEDS.md`](CAPABILITY_NEEDS.md)｜[`DEVELOPMENT_HANDOFF.md`](DEVELOPMENT_HANDOFF.md)

本文定义 `music_agent_core` 从 **A00 到 A07** 的工程执行流程、决策门禁、轻量账本与硬性红线，确保“Part 1 Pi 本体二次开发”与“Part 2 专业音乐能力”高质量并行收敛。

---

## 1. Stage 0：启动前准备（进入 A00 时一次性完成）

1. **宿主主力 Pi 绝对隔离确认**：核验所有后续脚本显式隔离 `HOME` / Pi 配置目录，不调用 `/home/master/.local/bin/pi`，不触碰 `/home/master/data/apps/ai/agent/pi` 与 `~/.pi`。
2. **独立 Git 初始化**：
   - 在 `music_agent_core/` 内初始化独立 Git 仓库（不在工作区根目录建仓）。
   - 配置 `.gitignore`，忽略：`reference/`（大型只读上游 Pi 源码）、`node_modules/`、`dist/`、`build/`、`.env*`（防凭据泄露）、临时测试任务目录与大体积临时音频产物。
3. **按需演进的目录约定**（进入对应阶段按需创建，不预建空目录）：
   ```text
   music_agent_core/
   ├── docs/
   │   ├── MUSIC_AGENT_CORE_DESIGN.md   # 总体架构与双层设计（权威参考）
   │   ├── DEVELOPMENT_WORKFLOW.md      # 本文件：执行流程与验收规范
   │   ├── DEVELOPMENT_HANDOFF.md       # 新会话快速交接入口
   │   ├── CAPABILITY_NEEDS.md          # 场景化能力需求账本
   │   ├── PI_KERNEL_DIFFS.md           # 可控 Pi 内核改动台账（A01 起维护）
   │   ├── adr/                         # 关键架构决策记录（AG1/AG2/AG3）
   │   ├── experiments/                 # 可复现的探针、源码分析与评测报告
   │   └── reviews/                     # 独立评审报告
   ├── reference/                       # 只读官方上游 Pi 源码（reference/pi/，git ignored）
   ├── packages/                        # TypeScript 工作区（pi-core / runtime-core / music-domain / integration-port）
   ├── scripts/                         # 隔离构建、环境检查与一键回归脚本
   └── tests/                           # 离线确定性回归 + 对抗性测试 + 多模型评测脚本
   ```

---

## 2. 单阶段标准执行闭环（6 步法）

每一个 A 阶段（`A00–A07`）遵循统一 6 步闭环：

```mermaid
flowchart LR
    S1["1. 阶段立项<br/>prompt/agent/A0X"] --> S2["2. 源码与探针实证<br/>docs/experiments/"]
    S2 --> S3["3. 决策沉淀<br/>docs/adr/ (过门禁时)"]
    S3 --> S4["4. 分层增量实现<br/>packages/ + scripts/"]
    S4 --> S5["5. 双轨自动化验收<br/>tests/"]
    S5 --> S6["6. 账本与交接更新<br/>Needs + Handoff + Diffs"]
```

1. **阶段立项**：严格按 `prompt/agent/A0X_*.md` 的单一目标、非目标、退出判据与安全红线执行。
2. **源码与探针先行**：凡涉及 Pi 内核钩子、Session 树、Compaction、TUI/RPC 行为，必须基于 `reference/pi/` 真实源码与隔离实测，禁止臆测。
3. **ADR 决策沉淀**：通过 AG1/AG2/AG3 时产出 1 页内 ADR，写明实测证据、备选放弃理由、内核改动范围与回退条件，待人工批准后进入下一阶段。
   - TUI 相关 ADR/实验必须同时记录 `TaskViewModel`、`Renderer`、不可变审批卡、`abort`/边界 `steer`、离线无键盘快照方法；不能只以 RPC/Batch 通过代替 TUI 证据。
4. **严格分层实现**：Part 1（通用 Runtime）与 Part 2（音乐领域）物理隔离；所有对 Pi 内核副本的改动同步登记到 `docs/PI_KERNEL_DIFFS.md`。
5. **双轨验证（绝不混计）**：
   - 每次提交必跑 **轨道 1（离线确定性回归 + 对抗性故障注入）**；
   - 涉及真实模型行为评估时跑 **轨道 2（多模型真实评测）**，如实保留失败原始事件、成本与时延。
6. **账本与交接更新**：仅凭真实测试证据更新 `CAPABILITY_NEEDS.md` 状态与 `DEVELOPMENT_HANDOFF.md`；涉及根级 `contracts/integration-agent/` 提案严格保持 `PROPOSED`，绝不单方面标 `STABLE`。每阶段同时回填交付路径、ADR/门编号、结构化退出字段和下一阶段前置条件。

---

## 3. 三个硬架构决策门（AG1 / AG2 / AG3）

| 决策门 | 触发节点 | 必须回答的核心问题 | 必须交付的证据与产物 |
|---|---|---|---|
| **AG1：Pi 基线与二次开发门** | A00 结束 | 1. 锁定哪个官方稳定 Pi 仓库与 Release Tag/SHA？<br>2. §2.3 六大控制项中哪些可用原生钩子、哪些需要可控内核改造？<br>3. 全 TS 工作区与未来 Python 端口协议如何划界？<br>4. 宿主主力 Pi 与 `~/.pi` 如何做到 100% 物理隔离？ | `ADR-001`、`ADR-002`、`docs/experiments/A00_*.md`、初始 `CAPABILITY_NEEDS.md` |
| **AG2：Part 1 Runtime 完整门** | A02 结束 | 1. `TaskEventLog`、`WorkingMemory` 派生投影、Pi `SessionManager` 是否彻底消除 Split-Brain？<br>2. 证据化 Completion Gate 能否拦截提前结束且不死磕？<br>3. 5 态运行引擎、安全边界与高保真故障模拟器是否全部通过离线对抗回归？ | `ADR-003`、`docs/PI_KERNEL_DIFFS.md`、Part 1 对抗性全量回归证据 |
| **AG3：公开能力需求与契约门** | A06 结束 | 1. 哪些场景化能力需求已获独立模拟实测验证？<br>2. `AIP-001` 是否清晰表达需求语义、7 类保护范围与错误/降级期望且零 Engine 耦合？ | `ADR-004`、根级 `contracts/integration-agent/AIP-001_*.md`（`PROPOSED`）、7 类契约测试样例集 |

---

## 4. 六条工程红线（触发即阻断）

1. **宿主主力 Pi 零触碰红线**：任何脚本或测试读写 `/home/master/.local/bin/pi`、`/home/master/data/apps/ai/agent/pi` 或 `~/.pi` 一律视为失败。
2. **三层唯一真相红线**：严禁把 `WorkingMemory` 变成可写状态，严禁把 Pi Session 当作外部工程或业务终态唯一真相。
3. **分层解耦红线**：Part 1 `runtime-core` 严禁 import `music-domain`；`music-domain` 严禁出现 Ardour、`.ardour`、LV2 路径或 Engine 内部细节。
4. **真实证据红线**：Completion Gate 只能依据可验证代码 Proof 产出 `VERIFIED`，严禁把模型文本或启发式评分当作完成证明；Mock/Scripted 结果严禁混入真实 LLM 或 `integration-verified` 统计。
5. **安全与脱敏红线**：禁止音乐模式下 fallback 到 coding tools；禁止任意路径写入；禁止在日志、Session 条目或 Markdown 设计文档中泄露凭据或宿主绝对路径。
6. **跨界隔离红线**：禁止修改 `archive/v1/`、`headless_music_engine/`、`music_integration/` 或 R00/R01 历史验收报告；未经协调不得覆盖根级 `contracts/` 正文。

---

## 5. TUI 第一优先验收贯通表

| 阶段 | TUI 必须落地的证据 | 离线/人工验收 |
|---|---|---|
| A00 | 控制矩阵覆盖扩展、状态面板、审批弹窗、`abort`/`steer`、配置隔离；记录真实钩子边界 | A00 实验记录列出探针命令、事件和失败阈值；真实 API 签名以实测为准 |
| A01 | `TaskViewModel`/`Renderer`、任务进度、常驻工作记忆摘要、不可变审批卡、TUI/RPC/Batch 同一 envelope | 无键盘、无终端的事件序列快照/状态测试；人工检查主流程可操作 |
| A02 | 五态运行态、Gate 缺口、`uncertain`/恢复、压缩后投影在 TUI 的一致呈现 | 离线事件回放验证 ViewModel 零漂移；不把模型文本当完成态 |
| A03 | `MusicPlan` 审批卡、骨架/细化版本与 fact/heuristic/human_required 分栏 | 快照测试审批批准/拒绝/修改/超时/断线 |
| A04 | 能力快照、降级说明、分阶段进度、artifact_ready 与等待外部状态 | 离线回放 capability_changed 与降级卡；人工确认可理解 |
| A05 | 多候选比较、保护 Diff 展示、试听入口、绑定 artifact 的反馈录入 | 快照覆盖候选切换、越界告警、过期 artifact；人工试听清单 |
| A06 | 契约样例映射 TUI 事件与审批/反馈字段，保持公开边界无内部泄露 | 黑盒事件快照与泄露扫描 |
| A07 | 完整创作→审批→试听→修订→交付交互流 | 自动化快照/状态测试 + 人工交互验收清单，均需归档 |

任何阶段 TUI 证据缺失时，阶段状态不得标记 `PASS`。

## 6. 分阶段退出判据速查表（A00–A07）

| 阶段 | 核心交付 | 必须满足的退出判据（Exit Criteria） |
|---|---|---|
| **A00** | 稳定 Pi 基线 + 6 项控制探针 + AG1 | 独立 Git 与 `.gitignore` 就绪；官方稳定 Pi 只读克隆至 `reference/pi/`；6 项控制探针全部实测落盘；`ADR-001`/`ADR-002` 就绪待审 |
| **A01** | 可控 Pi 内核副本 + 最小 TS 垂直切片 | 独立隔离构建成功（零触碰 `~/.pi`）；去 coding 化安全拦截生效；Mock Provider 跑通单任务/单模拟工具/单人工等待切片及 TUI/RPC/Batch 事件映射 |
| **A02** | Part 1 Runtime 完整底座 + AG2 | `TaskEventLog`、`WorkingMemory` 派生、5 态引擎、证据化 Gate、Loop Guard、错误/`uncertain` 恢复、Provider Profile、高保真故障模拟器全部通过离线对抗回归；`ADR-003` 就绪 |
| **A03** | 渐进式 `MusicPlan` + 独立 Markdown 记录 | 风险自适应 `MusicBrief`、版本化渐进 `MusicPlan`（拒绝未知字段）、`fact/heuristic/human_required` 三分校验、脱敏设计记录通过回归 |
| **A04** | 能力感知编排与故障恢复 | 对接高保真故障模拟器跑通全能力、部分音源降级、能力失效重规划、播放中冲突、`partial_failure` 与 `uncertain` 核对恢复 |
| **A05** | 局部修订 + 7 类保护 + 试听反馈闭环 | `RevisionPlan`、7 类 Protection Scope 前后 Diff 零漂移、多候选分支比较、绑定 `artifact_id + plan_version + engine_revision` 的多轮试听修订通过 |
| **A06** | `CAPABILITY_NEEDS` + `AIP-001`（AG3） | 需求账本审计一致；向根级提交 `AIP-001`（`PROPOSED`）+ 7 类可核对契约测试夹具；`ADR-004` 就绪 |
| **A07** | 多模型评测 + 一键回归 + 联调交接 | 长程创作/修订/故障压测全绿；2+ 真实模型对比评测（含成本/时延/失败事件留存）；`INTEGRATION_READINESS.md` 就绪等待 R02 联调 |

## 7. 阶段依赖与结构化汇报字段审计

A00 必须先由人工批准 v1.0；A01 仅在 AG1 的 `ADR-001`/`ADR-002` 批准后进入；A02 仅在 A01 切片通过后进入并产出 `ADR-003`/AG2；A03 仅在 AG2 批准后进入；A04→A05→A06 线性推进，A06 产出 `ADR-004` 与根级 `AIP-001`（仍为 `PROPOSED`/AG3）；A07 仅在 A06/AG3 人工评审后进入并停在 R02 `HUMAN_REVIEW`。不得以模拟通过替代真实联调，也不得提前把任何需求标为 `integration-verified`。

每个 A 阶段提示词的结构化状态块必须包含阶段主状态、核心验收字段、`BOUNDARY_SAFETY` 和 `NEXT_STAGE=HUMAN_REVIEW`；交付文件路径必须与设计文档 §9 对齐。真实 Pi 内部 API 签名、钩子可用性、内核改动范围和 Release Tag 只允许在 A00 实证后冻结。
