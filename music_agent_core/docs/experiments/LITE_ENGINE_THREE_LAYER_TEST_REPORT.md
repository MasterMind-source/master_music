# 轻量音乐引擎三层实测报告

2026-12-05（Asia/Shanghai）。Agent Core 基线为 `7c90535`，Integration 为 `7ef7b99`，Music Engine 为 `e79748b`，旧 Ardour Engine 基线为 `7cc1000`。三条 E2E 均使用本地 Release 二进制、`HME_ENGINE_KIND=lite` 和 Dummy 音频后端。二进制 SHA-256 为 `394ae94083bdeb8ef5446e7d6a0d28d1f7cddaae5966b1b69ce66eecf299e1ca`。

## 回归与契约

- 在隔离环境中离线执行 `npm run check && bash scripts/run_all_tests.sh`。两轮均通过 **115/115** 项测试（原 112 项，新增 3 项），类型检查、七类契约样例和 A07 自动长程验收通过。
- Pi schema 对六个 `pack_*` action 验证有效和无效输入。Agent 与 MCP 的 V2 工具清单均为 **10** 项。`pack_list` 和 `pack_get` 为只读，成功的 `pack_apply` 使 anchor gate 和校准证据失效，直接和批量重放均保留当前证据。
- 旧快照固定 `inv_hash` `3505439e6a9f5b85`、`739513daa4f0dc21` 和 `ff5876b7fb803e6f` 均零漂移。读取 Sound Pack 后也保持原哈希。
- 原生和纯文本 TUI 均以 Lite MCP 启动并正常退出。退出后两类引擎和 MCP 服务的进程数均为 0。

## 真实三层 E2E

三条链路均经 Agent Core 的 MCP 客户端调用 Integration 和实际轻量引擎。下表耗时为进程墙钟，活跃度为音频审计中 RMS 高于 −55 dBFS 的分析窗占比。三份 WAV 均为 48 kHz，文件 SHA-256 与审计返回值一致。

| 运行项 | 结果 | 耗时 | WAV 时长 | Peak（dBFS） | RMS（dBFS） | 削波样本 | 活跃度 | 残留进程 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| J6 32 小节混音 | PASS | 6.50 s | 85.333 s | −9.61 | −27.61 | 0 | 98.24% | 0 |
| J8-A 48 小节全曲 | PASS | 8.93 s | 102.857 s | −6.24 | −24.48 | 0 | 97.57% | 0 |
| Sound Pack 绑定与渲染 | PASS | 1.13 s | 2.000 s | −31.89 | −40.01 | 0 | 100.00% | 0 |

- **J6** 验证自定义 SF2、风格学习、7 项保护、A/B 音符提取、4 条非静音且无削波的分轨及混音审计。MIDI 统计为 813 个音符、16 条 CC，低频拥挤项为 0。
- **J8-A** 验证锚点优先编排、过渡重放、分段保护、局部修订和 7 段曲式审计。审计记录 5 次配器变化，能量曲线标准差为 0.2006，并保留 `abrupt_section_boundary` 提示。验收按非 LLM 的 J8-A 口径执行，J8-B 跳过。
- **Sound Pack** 验证导入、筛选列表、查询、直接应用、批量应用、导出、WAV 渲染审计和删除。工程 revision 实测为 `3 → 4 → 4（直接重放）→ 5 → 5（批量重放）`，使用新操作 ID 提交过期 revision 返回 `stale_expected_revision`。工程读回确认轨道角色为 `lead`、混音增益为 −9 dB、声像为 0.25。删除后的查询返回 `pack_missing`，工程 revision 保持为 5。

| WAV | SHA-256 |
| --- | --- |
| J6 | `101478b7bae78388f7be8f8a8e198131da725478ccff59255bc9aeb3fc7a09d9` |
| J8-A | `faa01b9c8219a2583740363afeb59560dd0e5094e6974c99951b390af746a71f` |
| Sound Pack | `0a5992bffeab014802da633cb4137145972aad2fa6e746c38144f19ff1ec1905` |

## 隔离与复跑

`HOST_PI_SNAPSHOT_DIFF=0`、`REFERENCE_PI_WRITABLE_FILES=0`、`NO_RESIDUAL_CHILD_PROCESSES=PASS`、`NO_RESIDUAL_LOCK_FILES=PASS`。J6 和 J8 的前后检查仅使用宿主 Pi 文件元数据，Pi 运行和工程写入均在隔离目录。残留进程检查覆盖 `music-engine`、`headless_engine` 和 MCP 服务。三个外部基线工作树均干净。实测期间未读取模型凭据或发起模型 API 调用。

从 Agent Core 根目录运行以下命令。常规入口默认 `auto` 并沿用旧 Ardour 二进制路径，设为 `lite` 可选择轻量引擎，`HME_BINARY` 可覆盖二进制路径。

```bash
export HME_ENGINE_KIND=lite
export HME_BINARY="$PWD/../music_engine/target/release/music-engine"
run_root="$(mktemp -d)"
export J6_ISOLATION_ROOT="$run_root/j6-isolation" J6_OUTPUT_ROOT="$run_root/j6-output"
export J8_ISOLATION_ROOT="$run_root/j8-isolation" J8_OUTPUT_ROOT="$run_root/j8-output"
node --experimental-strip-types scripts/run_j6_v21_three_layer_e2e.ts
J8_LIVE_LLM=0 node --experimental-strip-types scripts/run_j8_v23_full_song_e2e.ts
node --experimental-strip-types scripts/run_sound_pack_three_layer_e2e.ts
```
