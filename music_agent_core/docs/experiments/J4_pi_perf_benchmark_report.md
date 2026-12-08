# J4｜对照 Codex 的隔离 Pi 性能与长程执行优化三层真实基准对比报告

- **验证日期**：2026-11-30
- **对比模型与三层栈**：`ww` (`gpt-6.1-sol`) + 隔离 Pi v1.7.0（`A10` 适配层优化，**`patches/pi/` 为空，零内核魔改**）+ `music_integration@b875754` + `headless_music_engine@31acfb8`
- **基准脚本**：`scripts/run_j4_perf_benchmark.ts`
- **结论**：`J4_STATUS=PASS`（两轮全部 `VERIFIED`，目标 **input tokens 降 50%–70%** 已被大幅超额达成：**较同负载 J1 降低 86.7%，较更简单的 R02 降低 61.2%**）

---

## 1. 量化对比总表（同负载真实三层实测）

| 指标 | R02 历史基线（3 轨钢琴） | J1 同负载基线（4 轨多乐器 + Ch10 鼓组 + CC 两轮） | **J4 优化后（A10）** | **较 J1 降幅** | **较 R02 降幅** |
|---|---|---|---|---|---|
| **总 Input Tokens** | `171,000` | `500,547`（R1 `358,385` + R2 `142,162`） | **`66,349`**（R1 `36,400` + R2 `29,949`） | **-86.7%（缩减至 1/7.5）** | **-61.2%** |
| **总 Output Tokens** | — | `6,996`（R1 `5,842` + R2 `1,154`） | **`5,681`**（R1 `4,823` + R2 `858`） | **-18.8%** | — |
| **总工具调用次数** | `20` | `29`（R1 `25` + R2 `4`） | **`5`**（R1 `3` + R2 `2`） | **-82.8%** | **-75.0%** |
| **`music_batch` 命中率** | — | `0%`（此前因 `steps` 数组展开 Bug 失败回退单步） | **`80.0%`（4 / 5 次调用）** | 根治回退 | — |
| **Round 1 墙钟耗时** | — | `232.3 s` | **`89.1 s`** | **-61.6%（提速 2.6×）** | — |
| **Round 2 墙钟耗时** | — | `50.1 s` | **`33.5 s`** | **-33.2%** | — |
| **两轮总墙钟耗时** | `154.0 s` | `282.4 s` | **`122.6 s`** | **-56.6%（提速 2.3×）** | **-20.4%** |

---

## 2. 实际调用序列与关键优化观测指标

- **Round 1（仅 3 次工具调用完成 8 小节 4 轨编曲 + 混音 + 保存 + 导出）**：
  - `tool_calls`: `["music_batch", "music_batch", "music_batch"]`（J1 为 25 次零散调用）
  - 产出质量：4 轨独立音色（`gm.drums_standard` Ch10、`gm.electric_bass_finger`、`gm.electric_piano` CC64、`gm.flute` CC11），`178` 音符 + `34` 条 CC；
  - 音频：`build/j4_e2e/j4_v1.wav`（48 kHz 立体声，17.778 s，非静音，`RMS=0.042982`，`Peak=0.221649`，`clipped=0`，`sha256=28e078cd24f9`）。
- **Round 2（仅 2 次工具调用完成区间切片检查 + 受保护局部修订 + 保存 + 导出）**：
  - `tool_calls`: `["music_session_summary", "music_batch"]`
  - 产出质量：`180` 音符 + `42` 条 CC，**7 类 Protection Diff（含真实 `expression` CC 保护校验）全部 PASS**；
  - 音频：`build/j4_e2e/j4_v2.wav`（48 kHz 立体声，17.778 s，非静音，`RMS=0.047395`，`Peak=0.246460`，`clipped=0`，`sha256=3fe6c7f7e08e`，与 v1 声学不同）。
- **A10 运行时优化遥测**：
  - `cache_stable_system_prefix`: `true`（静态 system 前缀零漂移，保护 Prompt Cache）
  - `folded_tool_results`: `7` 次，`saved_context_chars`: `3,156` 字符
  - `readback_skipped`: `5` 次（消除无谓全量 `inspect` 往返）
  - 32 轮长程离线 Compaction 压测（`tests/a10_perf.test.ts`）：`PASS`（`task_id / artifacts / working_memory.hash` 零丢失）

---

## 3. 核心工程改动清单（零 Pi 内核补丁）

1. **根治 `music_batch.steps` 数组展开 Bug**（`packages/integration-port/src/mcp-client.ts` + `packages/pi-core/src/context-optimizer.ts`）：修复 `Array` 被 `{ ...input }` 展开成 `{"0": ...}` 丢失 `steps` 字段的根因，并增加 `normalizeBatchSteps` 扁平兼容 `{ tool, arguments }` / `{ op, params }`，使 `music_batch` 命中率跃升至 `80%`。
2. **上下文瘦身与 Prompt Cache 稳定前缀**（`packages/pi-core/src/context-optimizer.ts`）：新增 `compactToolPayload`（28 预设 catalog 与 batch 明细瘦身）、`foldHistoricalToolMessages`（滑动窗口折叠 2 轮之外历史工具回包）、`buildCacheStableContext`（保持 `messages[0]` 静态不变、动态 `<working_memory>` 后置）。
3. **智能分层回读 + 会话短缓存 + 预算控制器**（`packages/pi-core/src/real-pi.ts` + `packages/pi-core/src/music-tui-runtime.ts` + `packages/runtime-core/src/budget.ts`）：只读工具零额外 `inspect`，关键写节点改为轻量 `session_summary(include_notes=false)`，外部模型默认窗口提升至 `128000 / 8192`，原生 Pi TUI 同步受益。

---

## 4. 安全与零残留门禁

| 门禁项 | 结果 |
|---|---|
| 离线全回归（`bash scripts/run_all_tests.sh`） | **52 / 52 PASS**（`FULL_OFFLINE_REGRESSION=PASS`） |
| `HOST_PI_SNAPSHOT_DIFF` | `0`（宿主日常 Pi 零触碰） |
| `REFERENCE_PI_WRITABLE_FILES` | `0`（`patches/pi/` 保持为空） |
| `NO_RESIDUAL_PROCESSES` | `PASS`（0 残留引擎/MCP 进程） |
| `NO_RESIDUAL_LOCKS` | `PASS` |
| 契约登记（`docs/PI_KERNEL_DIFFS.md`） | 已追加 `A10-PI-PERF-001` |
