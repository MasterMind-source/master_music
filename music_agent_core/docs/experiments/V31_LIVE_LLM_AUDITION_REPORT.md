# V3.1 真实 LLM Lite 编曲试听

2026 年 12 月 6 日通过 WW 配置连接真实模型 `gpt-6.1-sol`，完整运行耗时 539.7 秒。两首曲目分别在独立 Pi 会话和 stdio MCP 工作区完成，使用严格 V2 十工具面、Lite `music-engine`、Soundbox 混音和本地 HQ Sound Pack。曲式均为 `compact_6part`，共 32 小节。复现入口为 [run_v31_live_llm_audition.ts](../../scripts/run_v31_live_llm_audition.ts)。

## 可播放产物

路径以 `music_agent_core/` 为根，WAV 为 48 kHz 双声道，MIDI 为 SMF Type 1。

| 曲目 | WAV | MIDI |
| --- | --- | --- |
| 东亚流行抒情 | [build/v31_live_llm_audition/song1_pop_ballad_hybrid.wav](../../build/v31_live_llm_audition/song1_pop_ballad_hybrid.wav) | [build/v31_live_llm_audition/song1_pop_ballad_hybrid.mid](../../build/v31_live_llm_audition/song1_pop_ballad_hybrid.mid) |
| 深夜 Lo-Fi 爵士 | [build/v31_live_llm_audition/song2_lofi_jazz_hybrid.wav](../../build/v31_live_llm_audition/song2_lofi_jazz_hybrid.wav) | [build/v31_live_llm_audition/song2_lofi_jazz_hybrid.mid](../../build/v31_live_llm_audition/song2_lofi_jazz_hybrid.mid) |

[report.json](../../build/v31_live_llm_audition/report.json) 含 WAV 与 MIDI 的字节数、SHA-256、最终轨道音色绑定和工具证据。

## 实测指标

| 指标 | 东亚流行抒情 | 深夜 Lo-Fi 爵士 |
| --- | ---: | ---: |
| 编曲预设 | `pop_ballad_band` | `jazz_combo_modular` |
| 会话速度与调性 | 76 BPM，C | 86 BPM，F |
| WAV 时长 | 101.053 s | 89.302 s |
| EBU R128 综合响度 | −30.9 LUFS | −29.3 LUFS |
| WAV 采样峰值 | −9.52 dBFS | −9.69 dBFS |
| 削波采样 | 0 | 0 |
| 实际低音程限制警告（LIL） | 0 | 0 |
| CTnCTR | 0.7867 | 0.8000 |
| PCS | 0.8310 | 0.7214 |
| 副歌相对主歌电平 | +2.98 dB | +1.93 dB |
| Stem audit | 通过，5 轨可闻 | 通过，4 轨可闻，弦乐低于目标 |
| LLM 工具调用 | 30 | 23 |
| 曲目墙钟耗时（含验收） | 288.1 s | 250.9 s |

模型在两首中完成了 seam 查询、蓝图设置、Sound Pack 应用、generic seam 伴奏、两步动机写作、glue、转场、WAV / MIDI 导出及 MIDI、stem、form 审计。本次脚本的 `harness_post_export` 只有独立的 WAV 音频审计。WAV 的峰值及削波由采样另外复核，综合响度采用 FFmpeg EBU R128。两首 MIDI 均含 6 轨，包括 tempo 轨。

`HOST_PI_SNAPSHOT_DIFF=0`，`REFERENCE_PI_WRITABLE_FILES=0`，`RESIDUAL_PROCESSES=0`。隔离环境中的 `npm run check` 通过 TypeScript 检查、122 项测试和 7 个契约样例。

## 编曲观察

- **流行抒情**使用 Salamander 钢琴 Lead、GeneralUser 尼龙吉他、指弹贝斯与标准鼓组，以及 Symphony Hall 慢弦乐。模型先在副歌写下曲式锚点动机，把主歌 MIDI 音高 62–74 的旋律推至副歌的 71–84，再在桥段收低。曲式和 Lead 审计均无标记。吉他与弦乐相对弱，可以试听确认弱奏织体是否仍足够清晰。
- **Lo-Fi 爵士**使用 jRhodes3 Mark I、GeneralUser 原声贝斯、Room 鼓组与中音萨克斯，以及同一组 Symphony Hall 弦乐。模型用短促的半音邻音形成萨克斯动机，在尾奏复现节奏轮廓，并用贝斯回转接入尾奏。Stem 审计标记弦乐低于目标，form audit 标记突兀分段。下一轮可试听核对段落衔接和弦乐电平。

编曲观察依据最终 MIDI 与审计，主观听感留待人工试听。
