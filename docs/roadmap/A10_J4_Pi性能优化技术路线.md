# A10 → J4｜对照 Codex 的隔离 Pi 性能与长程执行优化技术路线

> **范围**：单仓改造集中在 `music_agent_core/`（严格遵守宿主 Pi 零接触 `HOST_PI_SNAPSHOT_DIFF=0`、`reference/pi/` 只读零修改），随后在 `J4` 通过真实三层联调（隔离 Pi + `music_integration` MCP + 真 Ardour 9.10 + `ww` `gpt-6.1-sol`）做同负载量化基准对比。

---

## 1. 现状基线与真实根因诊断（基于 R02 / J1 实测日志）

### 实测基线数据
| 基线任务 | 轮次 / 工具调用数 | Input Tokens | Output Tokens | 墙钟耗时 |
|---|---|---|---|---|
| **R02**（3 轨钢琴基础联调） | 2 轮 / 20 calls | `171,000` | — | `154 s` |
| **J1 Round 1**（4 轨多乐器 + Ch10 鼓组 + CC 创作） | 25 calls | `358,385` | `5,842` | `232.3 s` |
| **J1 Round 2**（受保护局部修订 + 7 类 Diff） | 4 calls | `142,162` | `1,154` | `50.1 s` |
| **J1 两轮合计** | **29 calls** | **`500,547`** | **`6,996`** | **`282.4 s`** |

### 代码级 5 大真实瓶颈
1. **每次工具调用后无条件触发全量 `inspect`（含全部 MIDI notes）**：
   - `packages/pi-core/src/real-pi.ts:90` 在**每一次**工具调用（连 `music_discover`、`music_sound_catalog`、`music_session_summary` 只读调用也不例外）结束后都额外发一次 `operation: "inspect"` → 映射到 `music_session_summary(include_notes=true)`。
   - 结果：25 次工具调用实际额外跑了 25 次全量 Ardour 序列化 + MCP 往返，且无 session 时还会把正常发现误标为 `isError: true`。
2. **历史工具大回包原样驻留上下文，导致 Input Token 呈平方级膨胀**：
   - `music_sound_catalog`（28 预设完整 JSON）、`music_batch` 巨型嵌套回包、以及历史 `music_midi_edit` 原始回包被原封不动重传 25–29 轮，导致仅 4 次调用的 Round 2 单轮就消耗 `142,162` input tokens。
3. **动态 `<working_memory>` 每轮改写 `system` 头部，击穿 Prompt Cache**：
   - `real-pi.ts:100` 把每轮递增的 `runtime.projectWorkingMemory()` 直接拼接进 `messages[0]`（system prompt），导致前序 KV / Prompt Cache 无法命中。
4. **`music_batch` Schema 与参数归一化偏弱，导致模型回退逐条调工具**：
   - J1 Round 1 中模型尝试 2 次 `music_batch` 失败后退化为 4×`create_track` + 4×`bind_sound` + 4×`midi_edit` + 4×`mix_update`，白白多出 14+ 次完整 LLM 往返与 >120 s 等待。
5. **模型上下文窗口硬编码偏小（`32768`）且缺少可观测预算与长程 30+ 轮压测**：
   - `real-pi.ts:64` 硬编码 `contextWindow: 32768, maxTokens: 4096`，且缺少每轮 token/步数/墙钟预算控制与折叠收益指标。

---

## 2. 技术路线：五项核心优化（Adapter/Extension 层优先，零 Kernel Patch）

### 优化 1｜智能分层回读 + 只读会话短缓存（消掉 ~50% 无效 MCP/Ardour 往返）
- **只读工具零额外回读**：`music_discover`、`music_sound_catalog`、`music_session_summary`、`music_audition` 不再追加 `inspect`。
- **写工具轻量回读**：仅在关键落盘/交付写操作（`save_verify`、`export_artifact`、`midi_range_replace` 或显式 `verifyReadback`）做轻量 `session_summary({ include_notes: false })` 回读，不再拉全量音符数组；其余常规写操作直接使用引擎/MCP 返回的权威 `revision` 与 `status`。
- **会话级短 TTL 只读缓存**：在单次会话内缓存 `music_discover` 与 `music_sound_catalog`（带紧凑投影），避免模型跨轮反复拉取 28 预设全量 JSON。

### 优化 2｜Prompt Cache 友好的上下文布局 + 历史工具输出折叠（目标砍掉 50%–70% Input Tokens）
新增独立可单测模块 `packages/pi-core/src/context-optimizer.ts`：
- **稳定静态 System 前缀**：`messages[0]` 始终保持静态 `MUSIC_SYSTEM_INSTRUCTION`，绝不每轮拼接动态变化的 JSON；动态 `<working_memory>` 以紧凑单行摘要追加到尾部动态上下文槽位（或最后一条非 system 上下文前），最大化 Prompt Cache 命中率。
- **结构化工具回包瘦身（Emit-time Compaction）**：
  - `music_sound_catalog`：返回紧凑格式（`presets: ["gm.piano(ch0)", ..., "gm.drums_standard(ch9)"]`），体积缩减 >70%；
  - `music_batch`：每步只保留 `{ index, op, status, track_id?, revision?, note_count?, artifact?, error_code? }`，剥离重复外壳与大数组；
  - `music_session_summary`：当 `include_notes=false` 时剔除冗余字段。
- **滑动窗口历史折叠（Context-time Folding）**：
  - 最近 `keepRecentToolTurns`（默认 `2`）轮的 `toolResult` 保持完整；
  - 更早的历史 `toolResult` 自动折叠为紧凑 1 行 `[folded <tool> rev=<r> status=<s> key=<track_id|artifact|summary>]`，同时统计 `foldedCount` 与 `savedChars`。
- **强化确定性 Compaction（30+ 轮不变量零丢失）**：
  - `session_before_compact` 保留 `TaskEventLog` 派生的完整只读不变量（`task_id / session_id / revision / tracks / artifacts / protection_scope / hash`），并以 30+ 轮离线长程压测验收零漂移。

### 优化 3｜强化 `music_batch` 协议与参数平滑归一化（目标工具往返减半）
- 在 `real-pi.ts` 与 `music-tui-runtime.ts` 为 `music_batch` 明确 Schema 与用法提示：`steps` 每项支持 `{ op: "<tool_name>", ...params }`，并在适配器层平滑兼容 `{ tool, arguments }` / `{ op, args }` / `{ name, params }` 扁平展开，避免模型因为套壳字段名导致整批失败而退化为逐条调用。
- 在 `MUSIC_SYSTEM_INSTRUCTION` 写入简洁的「最少轮次编排原则」：建工程+时间线+建轨合并一批、音色+MIDI+混音按轨合批、修订时必用 `music_session_summary` 区间切片查询。

### 优化 4｜预算控制、合理上下文窗口与精准单次 Remediation
- 新增 `packages/runtime-core/src/budget.ts`（或集成进 `RuntimeEngine`）：支持可配置 `maxToolCallsPerRound`、`maxInputTokensPerRound`、`maxWallClockMs`，超阈值给出结构化预算告警与精准单次 Remediation 提示。
- 将外部模型默认 `contextWindow` 升级为可配置（默认 `128000`，`maxTokens: 8192`），不再人为卡死在 `32768`。

### 优化 5｜同负载三层基准对比脚本（`J4` 真机门禁）
- 新增 `scripts/run_j4_perf_benchmark.ts`：
  - 复用与 **J1 完全同规格的 4 轨多乐器 + Ch10 鼓组 + CC 创作（Round 1）+ 受保护局部修订（Round 2）** 负载（真 `ww` `gpt-6.1-sol` + 隔离 Pi + 真 MCP + 真 Ardour 9.10），导出 `build/j4_e2e/j4_v1.wav` 与 `j4_v2.wav`；
  - 输出与 R02（`171k tokens / 154s / 20 calls`）和 J1（`500.5k tokens / 282.4s / 29 calls`）的量化对照表：
    - `input_tokens` 降幅（目标较 J1 降低 **50%–70%+**）
    - 墙钟耗时（目标 Round 1+2 大幅压缩，力争单轮/基础同等任务压入 **60s 级**）
    - `music_batch` 命中率、折叠节省字符数、7 类 Protection Diff 全过、48 kHz 非静音 0 削波 WAV、`HOST_PI_SNAPSHOT_DIFF=0`、0 残留进程/锁。
- 所有适配层优化登记到 `docs/PI_KERNEL_DIFFS.md`（若原生 Extension Hook 已完全满足目标，则 `patches/pi/` 保持为空）。

---

## 3. 执行拆分（先 `A10`，再 `J4`）

1. **阶段 A10（交给 Codex CLI `gpt-6.1-sol` 执行，单仓离线闭环）**：
   - 实现 `context-optimizer.ts`、`budget.ts`，升级 `real-pi.ts` 与 `music-tui-runtime.ts`，补齐 `tests/a10_perf.test.ts`（含 30+ 轮长程折叠与 Compaction 不变量零丢失压测），编写 `scripts/run_j4_perf_benchmark.ts`，更新 `docs/PI_KERNEL_DIFFS.md`，跑通 `bash scripts/run_all_tests.sh`。
2. **阶段 J4（审计 A10 后执行三层真机基准）**：
   - 运行 `node --experimental-strip-types scripts/run_j4_perf_benchmark.ts`，核验真实降本提速量化结果与可试听 WAV，落盘 `docs/experiments/J4_pi_perf_benchmark_report.md` 后停在 `HUMAN_REVIEW`。
