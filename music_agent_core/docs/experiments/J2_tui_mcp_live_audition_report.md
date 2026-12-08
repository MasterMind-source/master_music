# J2 隔离交互 TUI + 真实 MCP + 真 Ardour 引擎（JACK/Dummy 试听）三层联合验证报告

- **验证日期**：2026-11-30
- **联合基线**：
  - `headless_music_engine@31acfb8`（Ardour 9.10 + 28 GM 音色 + Ch10 鼓组 + CC + JACK/PipeWire 实时试听 + `edit_while_playing` 写保护）
  - `music_integration@b875754`（`music_audition` 完整对齐 `play | pause | stop | seek | loop | status` + JACK 无服务时快速失败返回 `realtime_backend_unavailable`）
  - `music_agent_core`（`scripts/music_tui.sh` + `scripts/start_isolated_tui.ts` + `packages/runtime-core/src/pi-tui.ts` + `packages/integration-port/src/mcp-client.ts` + `packages/pi-core/src/real-pi.ts`）
- **自动化三层联调结论**：`J2_STATUS=PASS`
- **人工终端验收状态**：`TUI_MANUAL_CHECKLIST_COMPLETED=NO`（待用户在终端亲自交互体验后勾选）

---

## 1. 跨层对齐与实测修复记录

1. **Provider 侧对齐（`music_integration@b875754`）**：
   - 将 `music_audition` 与真实引擎协议逐项对齐：`status` → `transport_get`、`seek` → `{ position_samples }`（支持 `start_bar / start_beat / start_seconds` 换算）、`loop` → `{ enabled, start_samples, end_samples }`（支持区间换算与自动默认工程全长）。
   - `EngineAdapter.start()` 捕获引擎 stderr 中的 `realtime_backend_unavailable`，在无 PipeWire/JACK 时 ~30 ms 内快速抛出 `IntegrationError("unavailable", "realtime_backend_unavailable")`，并通过 `10/10` 单元与真机 JACK 测试。
2. **Consumer 侧对齐（`music_agent_core`）**：
   - `StdioMcpClient` 捕获子进程脱敏 stderr 尾部，精准透传 `realtime_backend_unavailable`。
   - `packages/runtime-core/src/pi-tui.ts` 扩展 `/audition` 命令，支持 `play | pause | stop | status | seek <beat> | loop [off|start end] | offline [artifact]`。
   - `scripts/start_isolated_tui.ts` 实现：
     - `--mode mcp --backend jack` 无 PipeWire/JACK 时自动安全降级至 `dummy` 并显式提示；
     - 同步真实 `music_export_artifact`（含 `music_batch` 内导出）为合规 `artifact_ready` 事件，使 TUI 卡片即时呈现真实相对路径并供 `/feedback` 锚定；
     - 捕获 `edit_while_playing` 并输出友好 UI 提示而不崩溃；
     - 每条交互后 `runtime.flush()` 确保持久化可恢复；
     - 规范化 `ww.env` 的 `API_PROTOCOL=responses → openai-responses` 与 512 步长预算。
   - `packages/pi-core/src/real-pi.ts` 修复深层或自定义 `--isolation-root` 路径无法定位 `build/pi-v1.7.0` 的真实缺陷，并补齐 `music_audition` 完整参数透传。

---

## 2. 三层真机联合验收数据（`scripts/run_j2_tui_mcp_e2e.ts`）

执行命令：
```bash
node --experimental-strip-types scripts/run_j2_tui_mcp_e2e.ts
```

### 场景 A｜Dummy 模式真 TUI 自然语言创作 → 降级试听 → 反馈修订 → 强杀恢复

- **端到端总耗时**：`137,172 ms`（含 2 轮真实 `ww` 模型多步工具编排 + 真 Ardour 9.10 双次 WAV 渲染）
- **实测产出 WAV（48 kHz 立体声，0 削波）**：

| 版本 | 相对路径 | 采样率 / 声道 | 帧数 / 时长 | RMS | Peak | 削波 | SHA-256（前 12 位） |
|---|---|---|---|---|---|---|---|
| v1 初版 | `build/j2_e2e/j2_v1.wav` | 48000 Hz / 2ch | 384000 / 8.000 s | `0.090055` | `0.596497` | `0` | `a3667890dee5` |
| v2 修订 | `build/j2_e2e/j2_v2.wav` | 48000 Hz / 2ch | 384000 / 8.000 s | `0.086131` | `0.580750` | `0` | `1b68be94a4cf` |

- **Dummy `/audition play` 诚实降级**：`PASS`（卡片明确输出 `realtime_backend_unavailable` 与离线 WAV 路径提示，进程不崩溃）
- **反馈与局部修订**：`/feedback artifacts/j2_v1.wav ...` + `/revise ...` 真实触发 `music_midi_range_replace` 并导出声学不同的 `j2_v2.wav`（`v1.sha256 != v2.sha256`）
- **异常强杀恢复**：注入孤儿 `.events.json.tmp-sigkill` 后用同 `--task j2-live-dummy` 重启 TUI，自动识别 `RECOVERY_REQUIRED` 并完成 `/summary`、`/recover` 续跑（累计持久化 **59 条**事件，校验和完整）

### 场景 B｜PipeWire/JACK 实时试听、播放中写保护与无 JACK 快速自动降级

- **B1（无 PipeWire/JACK 自动降级 Dummy）**：在空临时 `XDG_RUNTIME_DIR` 下启动 `scripts/music_tui.sh --mode mcp --backend jack`，**`1,809 ms`** 内自动安全降级至 Dummy 并输出 `"JACK/PipeWire 不可用，已安全降级为 Dummy 离线模式"`，`/quit` 退出码 `0`。
- **B2（真实 PipeWire/JACK 实时试听与写保护）**：
  - `music_audition(play)` → 350 ms 后 `status` 实测 `state="playing"`、`position_samples=13312`（播放头真实推进）；
  - 播放期间执行 `music_midi_edit` → 精准触发 **`edit_while_playing`** 拒绝拦截，MCP 与引擎进程存活；
  - `pause` → `seek(start_beat=1)` → `status` 确认 `state="stopped"`；
  - `loop(enabled=true, start_beat=0, end_beat=2)` → 实测回读 `[0, 48000]` samples → `loop(enabled=false)` → `stop` → 优雅关闭。

### 场景 C｜安全与零残留门禁

| 门禁项 | 实测结果 |
|---|---|
| `HOST_PI_SNAPSHOT_DIFF` | `0`（宿主机日常 Pi 零接触） |
| `REFERENCE_PI_WRITABLE_FILES` | `0` |
| `NO_RESIDUAL_PROCESSES` | `PASS`（0 残留 `headless_engine` / MCP 进程） |
| `NO_RESIDUAL_LOCKS` | `PASS`（0 活跃锁 / 0 引擎锁文件） |
| `SECRET_LEAK_CHECK` | `PASS`（全量 stdout/stderr/报告零明文凭据） |
| `TUI_MANUAL_CHECKLIST_COMPLETED` | `NO`（待人工终端实测后勾选） |

---

## 3. 人工终端交互试听验收清单（供你亲自体验后勾选）

请在终端中运行以下命令启动隔离版音乐工作台（JACK 实时试听模式，若音频服务不可用会自动降级为 Dummy）：

```bash
cd /home/master/data/workspace/develop/msater_music/music_agent_core
./scripts/music_tui.sh --mode mcp --backend jack --ww-env /home/master/data/api/ww.env --task j2-manual
```

建议依次体验以下 6 步并反馈是否通过：
- [ ] **1. 自然语言创作 v1**：直接输入例如 `请创作一段 4 小节 110 BPM 的温暖电钢与鼓组律动，并导出 artifacts/manual_v1.wav`，确认 TUI 卡片显示 `ARTIFACT=artifacts/manual_v1.wav`
- [ ] **2. 实时试听与控制**：输入 `/audition play` 听真实声卡/耳机声音，随后测试 `/audition status`、`/audition loop 0 4`、`/audition loop off`、`/audition pause`、`/audition stop`
- [ ] **3. 播放态写保护提示**：在 `/audition play` 播放中发起一次修改，确认界面友好提示先暂停再修改，且 TUI 不崩溃
- [ ] **4. 锚定反馈与局部修订 v2**：先 `/audition stop`，输入 `/feedback artifacts/manual_v1.wav 希望电钢旋律再明亮一些` 与 `/revise 用局部替换提高后两小节电钢音高并导出 artifacts/manual_v2.wav`，对比试听 v2
- [ ] **5. 退出与断点续跑**：输入 `/quit` 退出后，用同一 `--task j2-manual` 重新启动，执行 `/summary` 确认上下文延续
- [ ] **6. 宿主机安全感官核验**：日常使用的宿主 `pi` 未受任何影响
