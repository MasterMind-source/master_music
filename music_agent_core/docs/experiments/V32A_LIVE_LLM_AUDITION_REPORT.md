# V3.2-A 真实 LLM 对比试听

2026 年 12 月 6 日 16:54（UTC+8），两首 32 小节曲目均通过 V3.2-A 真实 LLM 技术验收。此次使用 `gpt-6.1-sol`、`music_integration@a4d1002` 的 `v32_glued` 与 `music_engine@c845903` 的 Lite 二进制。两首沿用 `compact_6part` 曲式，流行抒情为 C 调 76 BPM，Lo-Fi 爵士为 F 调 86 BPM。各版独立创作，指标反映完整试听流程。基线见 [V3.1 试听报告](V31_LIVE_LLM_AUDITION_REPORT.md)。

| V3.2-A 曲目 | WAV（48 kHz 双声道） | MIDI（SMF Type 1，6 轨） |
| --- | --- | --- |
| 东亚流行抒情 | [song1_pop_ballad_v32a.wav](../../build/v32a_live_llm_audition/song1_pop_ballad_v32a.wav) | [song1_pop_ballad_v32a.mid](../../build/v32a_live_llm_audition/song1_pop_ballad_v32a.mid) |
| 深夜 Lo-Fi 爵士 | [song2_lofi_jazz_v32a.wav](../../build/v32a_live_llm_audition/song2_lofi_jazz_v32a.wav) | [song2_lofi_jazz_v32a.mid](../../build/v32a_live_llm_audition/song2_lofi_jazz_v32a.mid) |

[report.json](../../build/v32a_live_llm_audition/report.json) 包含段落角色预算、弦乐 MIDI 实测、全曲与副歌 stem 审计、form 审计、绝对推子电平、模型调用和产物 SHA-256。复现入口见 [run_v32a_live_llm_audition.ts](../../scripts/run_v32a_live_llm_audition.ts)，上一轮产物已备份至 `build/v32a_before_strings_restraint`。

## 实测对比

| 指标 | 流行抒情 V3.1 | 流行抒情 V3.2-A | Lo-Fi 爵士 V3.1 | Lo-Fi 爵士 V3.2-A |
| --- | ---: | ---: | ---: | ---: |
| Stem RMS 极差（dB） | 19.70 | 20.86 | 20.01 | 23.33 |
| Stem audit 可闻轨数 | 5/5 | 5/5 | 4/5 | 5/5 |
| `reverbs_attached` | — | 3 | — | 3 |
| EBU R128 综合响度（LUFS） | −30.9 | −20.8 | −29.3 | −19.8 |
| WAV 样本峰值（dBFS） | −9.52 | −1.01 | −9.69 | −1.01 |
| EBU R128 真峰值（dBTP） | −9.3 | −0.9 | −9.7 | −1.0 |
| 削波采样 | 0 | 0 | 0 | 0 |
| 实际 LIL 警告 | 0 | 0 | 0 | 0 |
| CTnCTR | 0.7867 | 0.7021 | 0.8000 | 0.8462 |
| PCS | 0.8310 | 0.8162 | 0.7214 | 0.7205 |
| 副歌相对主歌电平（dB） | +2.98 | +2.64 | +1.93 | +1.94 |

## 慢弦乐的段落和电平

两首的 `effective_active_roles` 仅在预副歌（零基小节 `[12, 16)`）和副歌（`[16, 24)`）包含弦乐，MIDI 读回与角色预算一致。`a4d1002` 对多于两层的安静非管弦乐段落减去弦乐。本次为两层前奏和需要留白的桥段显式设定了无弦乐的角色组，主歌和尾奏也全段休止弦乐。两首预副歌的弦乐最高 MIDI 力度均为 63，副歌升至 76。

`band_glued` 的弦乐相对 RMS 目标为 −13.5 dB。音色校准后，两首弦乐绝对推子均为 −1.37 dB。保存的工程确认弦乐 EQ 启用，在 160 Hz 低架削减 4.0 dB，在 300 Hz 削减 3.5 dB。Bass 和 Drums 保持干声，Lead、Harmony、Strings 的混响湿声分别为 3%、8%、14%。

| 有效发声区间 RMS（dBFS） | 流行抒情全曲 | 流行抒情副歌 | Lo-Fi 爵士全曲 | Lo-Fi 爵士副歌 |
| --- | ---: | ---: | ---: | ---: |
| Lead | −33.11 | −31.94 | −30.12 | −28.93 |
| Harmony | −31.99 | −35.06 | −30.27 | −34.59 |
| Strings | −45.57 | −44.19 | −44.26 | −43.41 |

两首的弦乐在全曲和副歌 stem 审计中均为 `audible`。在副歌与 Lead 共同发声的窗口内，流行抒情的弦乐低 12.97 dB，爵士的弦乐低 15.08 dB。因弦乐休止段落增多且发声更轻，两首弦乐全曲 RMS 分别降至 −49.81 和 −48.50 dBFS。上表的 Stem RMS 极差采用各轨全曲 RMS。

- 两首均使用 Salamander 钢琴 Lead 与 Symphony Hall PC88 慢弦乐。流行抒情搭配 GeneralUser 尼龙吉他、指弹贝斯和标准鼓组。爵士搭配 jRhodes3 Mark I、原声贝斯和 Room Kit。
- 两首均完成五轨音色校准。首遍样本峰值分别为 −4.75、−3.40 dBFS，第二遍 Master trim 分别为 +3.745、+2.395 dB。
- 模型先写副歌动机，再发展其余 Lead，并在零基小节 16 加入转场。两首每个四小节乐句都有至少连续两拍 Lead 留白，前奏完整交给伴奏，桥段开头交接两拍。Form audit 对两首均提示前奏到主歌及副歌到桥段的能量突变，边界为零基小节 4 和 24。

`npm run check` 通过 TypeScript 检查、125 项测试和 7 个契约样例。四代快照 `inv_hash` 全部匹配，Pi 和 MCP 均声明 10 个顶层 V2 工具。试听与回归均实测 `HOST_PI_SNAPSHOT_DIFF=0`、`REFERENCE_PI_WRITABLE_FILES=0`、`RESIDUAL_PROCESSES=0`。四个发布产物的 SHA-256 均与报告一致。
