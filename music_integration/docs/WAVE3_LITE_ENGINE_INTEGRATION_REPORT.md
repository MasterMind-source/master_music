# Wave 3 轻量引擎接入与双引擎对照

验收日期为 2026-12-04。Integration 基线为 `b96c015`，Lite Release 为 `music_engine@f672a4a`，Ardour 基线为 `headless_music_engine@7cc1000`，Agent Core 基线为 `7c90535`。

## 接入结果

- `EngineAdapter` 默认按二进制旁的 `ardour-9.10/lib/ardour9` 自动识别引擎，可通过 `engineKind` 显式指定。实测 Lite 子进程清除了继承的 Ardour、LV2、Vamp、动态库和显示变量，并收到 HME 后端及注册表配置。Ardour 继续使用原有运行环境。
- 实际 MCP `v2` 的 10 个工具名称与基线一致。使用本地 `control.sf2` 通过 `music_sound` 完成导入、按 `tag` 和 `query` 筛选、读取、建轨、应用、导出 `sound_pack.json` 及删除。Wave 2 返回完整列表，Integration 对返回值应用筛选。Manifest 的 `name` 由 manifest 提供，导入的 `name` 参数透传给引擎供目录扫描使用。
- `session_summary` 回读 `sf2.wave3.local / sf2.b0.p0`，声道 0，轨道增益 −9 dB，声像 0.25。Pack 应用和 `project_apply` 各将 Integration revision 加一，陈旧 revision 被拒绝。相同 Pack 操作 ID 重放沿用原结果。补充探针注入未决导出错误，确认恢复门在发送引擎请求前拦截 Pack 应用。
- 导入和导出拒绝工作区路径穿越及越权符号链接。补充探针验证了 `allow_external_paths: true` 可引用工作区中位于 manifest 目录之外的 SF2，而工作区与允许音源目录以外的 SF2 仍被拒绝。Ardour 的音源目录操作正常，Pack 请求返回原引擎错误 `unknown_operation`，随后仍可查询目录。

## 回归结果

`npm run typecheck && npm run build` 通过。轻量引擎以 `HME_BINARY=/home/master/data/workspace/develop/msater_music/music_engine/target/release/music-engine` 执行全套 `npm test`。旧引擎取消 `HME_BINARY`，沿用默认 Ardour 路径，按 `--test-concurrency=1` 运行关键回归。两轮主测试使用隔离的空运行目录，Dummy、Mock 与缺少实时后端的分支均保留。

表中依次为通过 / 失败 / 运行时跳过 / 预先排除。启动真实引擎和 TypeScript 测试的分布以测试文件为单位。

| 测试组 | Lite | Ardour 默认路径 |
|---|---:|---:|
| I01–I02 真实 MCP | 2 / 0 / 0 / 0 | 2 / 0 / 0 / 0 |
| I03–I05 | 8 / 0 / 0 / 0 | 8 / 0 / 0 / 0 |
| I06 | 4 / 0 / 0 / 0 | 3 / 0 / 0 / 1 |
| I07–I11 | 47 / 0 / 0 / 0 | 47 / 0 / 0 / 0 |
| I12 | 8 / 1 / 0 / 0 | 7 / 0 / 1 / 1 |
| I13 | 5 / 0 / 0 / 0 | 5 / 0 / 0 / 0 |
| I14 波次专项 | 4 / 0 / 1 / 0 | 5 / 0 / 0 / 0 |
| J2 | 2 / 0 / 1 / 0 | 2 / 0 / 1 / 0 |
| Mock | 5 / 0 / 0 / 0 | 5 / 0 / 0 / 0 |
| **总计** | **85 / 1 / 2 / 0** | **84 / 0 / 2 / 2** |
| **墙钟耗时** | **24.403 s** | **83.931 s** |

- 轻量轮有 88 项，`npm test` 退出码为 1。I14 的 Ardour 专用用例跳过，全轮实测没有启动 Ardour。
- 旧引擎轮有 86 项进入测试，`npm test` 退出码为 0。I14 中四条 Lite 专项仍使用独立的 Lite Release，Ardour 降级用例走旧引擎。正式回归以 50 ms 周期采样进程，Ardour 峰值为 1。两轮的纳入范围不同，墙钟耗时记录的是整轮测试。
- 首轮预检中，过长的 `TMPDIR` 使 I01 / I04 的 `tsx` IPC 套接字失败，缩短路径后两组均通过。预检也观察到旧 I06 工程内试听、I12 校准会在主 Ardour 运行时另启辅助 Ardour，曾短时出现两个旧进程。发现重叠后终止旧轮预检，正式旧引擎轮排除这两条用例。
- J2 缺少实时后端时的快速拒绝在两轮均通过。隔离运行目录内没有 PipeWire 套接字，J2 实时播放分支在主测试中跳过。旧 I12 混音断言通过后，同样在实时播放检查处跳过。随后在现有 PipeWire 会话中单独串行实跑了旧引擎 J2，播放、编辑保护、暂停、定位、循环和停止均通过，墙钟耗时 3.80 s。

## I12 分轨阈值差异

使用同一 I12 工程复测，四条钢琴轨在同一时点演奏相同和弦，轨道各加 6 dB，Master 再加 6 dB。

| 指标 | Lite | Ardour |
|---|---:|---:|
| 4 条分轨的峰值（dBFS） | 均为 −4.71 | 均为 0.00 |
| Master 峰值（dBFS） | +13.33 | 0.00 |
| `master_clipping` | 触发 | 触发 |
| `stem_hot_headroom`（任意分轨峰值 > −1 dBFS） | 未触发 | 触发 |

Lite 的 Master 将四条同相分轨相加，再加 6 dB，与 −4.71 + 20 log₁₀(4) + 6 ≈ +13.33 dBFS 的测量相符。Lite 输出浮点 WAV，保留超过满刻度的样本供分析。这个素材在 Lite 上仍触发 Master 削波告警，但分轨峰值未达到现有告警阈值。I12 原断言与阈值保持原样。

## 三进程并行渲染

三个 `music-engine` 进程同时启动，各自使用独立工作区、工程和注册表。正式轻量轮观测到 3 个同时存活的进程。各实例分别建工程、绑定钢琴、写入不同音高，再执行 `export_wav` 与 `export_stem`。启动及六次渲染核验共 200 ms，六个 48 kHz WAV 均为非静音，无锁冲突或崩溃。

| 实例 | 整混峰值（线性） | 分轨峰值（线性） |
|---|---:|---:|
| 1 | 0.183778 | 0.183778 |
| 2 | 0.185977 | 0.185977 |
| 3 | 0.181176 | 0.181176 |

交付时 `music_engine/`、`headless_music_engine/`、`music_agent_core/` 的 `git status --short` 均为空。宿主 Pi 的可执行文件与配置目录未访问。

## M1.1 收口波 B（2026-12-05）

Integration 基线为 `b58aed9`，Lite Release 为 `music_engine@e79748b`（SHA-256 `394ae94083bdeb8ef5446e7d6a0d28d1f7cddaae5966b1b69ce66eecf299e1ca`），Ardour 为 `headless_music_engine@7cc1000`（SHA-256 `5488273b803359a591ed22936b144407b8a494f1313b6603efee50389b0a6542`）。

- `pack_export` 通过工作区目录句柄独占发布新产物，拒绝覆盖已有目标，并保护工程目录、registry、packs 和锁文件。I14 直接比较被拒绝的权威文件前后字节。Pack 导入遇到 manifest 读取或解析失败时立即报错，并将工作区与 `HME_ALLOWED_SOUND_DIRS` 确定的 `allowed_roots` 传给 Lite 执行第二层校验。I14 覆盖外部允许目录、越权路径和符号链接。
- 真实 MCP stdio 测试分别触发审计渲染超时与 Pack 写入超时，验证恢复门阻止新 Pack 和混音写入。显式 `open`、`reopen`、`close` 均可恢复。超时后终止未决进程并重新加载工程及音源状态，后续新写通过。
- `HME_ENGINE_KIND` 支持 `auto | lite | ardour`，默认 `auto` 保留目录识别。显式选择经握手校验，贯通 MCP 主进程及试听、校准辅助进程。`pack_apply` 返回权威 Integration `revision` 和 `idempotent_replay`，批量中保留步骤结果并提供批量结束时的 revision。Engine 权威 `track.role` 进入轨道摘要与派生角色映射，I14 覆盖轨名推断失配、校准和重开回读。真实 MCP `v2` 工具数为 **10**。
- I12 分别验证 Dummy 多轨叠加触发 Master 削波、Dummy 单轨热余量，以及 Live 播放时保护。Master 先于分轨临时 solo 渲染。Lite 读取浮点 WAV 的轨级 stem，Ardour 的 solo 分轨经过 Master 并导出 PCM。阈值仍为 `stem_hot_headroom > -1 dBFS` 与 `master_clipping >= -0.3 dBFS`。

| 验收 | 通过 | 失败 | 跳过 | 未纳入 |
|---|---:|---:|---:|---:|
| Lite 全套 `npm test` | 90 | 0 | 3 | 0 |
| Ardour 串行回归 | 91 | 0 | 0 | 2 |

`npm run typecheck && npm run build` 零错误通过。最终 Lite 全套指定 Wave A Release，93 项中 90 通过、0 失败、3 跳过，耗时 29.19 秒。I12 Live、J2 Live 因该引擎的实时后端不可用跳过；I14 Ardour 专用降级用例只在旧引擎轮执行。真实 MCP `v2` 工具数仍为 **10**。

补充修复了 Ardour `export_stem` 返回后临时 solo/mute 尚未恢复的竞争窗口：Master 保持先渲染，每个 stem 后通过公开 `session_summary` 有界轮询原始混音状态；无法确认则报告 `uncertain` 并开启恢复门。新增测试验证延迟恢复、最终 stem 恢复和超时禁写，I13 的 4/4、3/4、6/8 真实渲染审计回归通过。J2 Live 测试也独立处理实时后端启动不可用，并回收测试临时目录；I14 新增 `HME_ENGINE_KIND` 环境配置与非法值断言。

最终 Ardour 回归取消 `HME_BINARY`，采用两个顺序批次、明确文件列表与正向用例名单，均设置 `--test-concurrency=1`。I06 工程内试听和 I12 校准会在主 Ardour 存活期间创建辅助实例，因此这两项不纳入严格串行轮；它们已在 Lite 全套通过。第一批 76 项、第二批 15 项，合计 91 通过、0 失败、0 跳过、2 项未纳入。50 毫秒采样确认 Ardour 并发峰值为 1；I12 Dummy Master 削波、Dummy 单轨余量、独立 Live 保护、I14 Ardour 降级与 I13 全部通过。最终指定关键用例复核为 6/6 通过，并发峰值同为 1。一次重跑中的 I12 Live 曾间歇出现 `engine_exit`；隔离复测与最终所在批次均通过。此前负向筛选未实际排除辅助实例的扩展轮不计作严格串行验收。

临时基线 worktree、测试目录、demo 产物与 TypeScript 构建输出已移除；保留项目依赖。

交付时四个仓库的 `git status --short` 均为空。宿主 Pi 可执行文件与配置目录未访问。
