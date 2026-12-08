# J7｜V2.2 精简 10 工具集真实大模型三层基准与硬锁闭环报告

- **验证日期**：2026-12-01
- **模型与三层栈**：`ww` (`gpt-6.1-sol`) + 隔离 Pi v1.7.0（`toolProfile="v2"`，10 工具）+ `music_integration` (`MUSIC_MCP_TOOL_PROFILE=v2`) + `headless_music_engine` (Ardour 9.10, E12)
- **脚本**：`scripts/run_j7_v22_real_llm_v2_e2e.ts`
- **结论**：`J7_V22_REAL_LLM_V2=PASS`

## 1. 量化对比（J7 V2.2 10 工具 vs J4 V2.0 18 工具 vs J1 基线）

| 指标 | J1 基线（18 工具未优化） | J4 基线（18 工具 + A10） | **J7（V2.2 10 工具 + 风格蓝图 + 语义修订 + 硬锁）** | 相对 J1 | 相对 J4 |
|---|---|---|---|---|---|
| **总 Input Tokens** | `500,547` | `66,349` | **`76,649`** (R1 `44,015` + R2 `32,634`) | **-84.7%** | **+15.5%** |
| **总 Output Tokens** | `6,996` | `5,681` | **`4,260`** (R1 `2,925` + R2 `1,335`) | — | — |
| **总工具调用次数** | `29` | `5` | **`9`** (R1 `5` + R2 `4`) | — | — |
| **总墙钟耗时** | `282.4 s` | `122.6 s` | **`266.4 s`** (R1 `125.4 s` + R2 `141.0 s`) | — | — |
| **工具面数量** | `18` | `18` | **`10`（V2.2 精简复合面）** | -44.4% | -44.4% |

## 2. 两轮实测产物与技术验收

- **Round 1 调用链**：`["music_project","music_arrange","music_batch","music_batch","music_analyze"]`
  - 使用 `music_arrange(setup_from_blueprint)` + 罗马数字和弦展开（`F:Imaj7/vi7/ii7/V7/ii9/V13`）+ 4 轨编曲 + checkpoint 保存 + 客观自检；
  - WAV：`build/j7_e2e/j7_v1.wav`（48 kHz 立体声，23.182s，非静音，RMS=0.032631，Peak=0.300873，clipped=0，sha256=`23887e50da79`）。
- **Round 2 调用链**：`["music_batch","music_inspect","music_batch","music_analyze"]`
  - 在 `harmony@0-4` 锁定状态下执行 4–8 小节 `reharmonize`（含 `F:V7alt`）+ `cc_envelope`，严格保护锁定小节；
  - WAV：`build/j7_e2e/j7_v2.wav`（48 kHz 立体声，23.182s，非静音，RMS=0.031094，Peak=0.239227，clipped=0，sha256=`e8cb47c5079d`，与 v1 声学不同）。
- **Trace 与持久化**：`ExecutionTracer` 记录 9 次工具调用、batch 命中率 0.444；`music_invariants.json` 持久化往返一致（`locked_scopes=1`）。

## 3. 安全与隔离门禁

- `HOST_PI_SNAPSHOT_DIFF=0`
- `RESIDUAL_ENGINE_OR_MCP_PROCESSES=0`
- 零密钥或宿主路径泄露
