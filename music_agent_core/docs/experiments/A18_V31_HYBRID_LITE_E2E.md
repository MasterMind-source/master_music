# A18 · V3.1 Wave 3 三层 Lite 验收

Agent Core 通过 stdio MCP 调用 Integration `d01bd65`，由 Lite `music-engine` `e79748b` 使用本机 FluidR3 GM SF2 渲染。A18 确认顶层工具数为 10，`seam_list` 返回 5 套预设。两首均为 32 小节，使用分段 realizer 覆盖和 `apply_soundbox_mix: true`，依次生成伴奏、Lead 和分段 glue。Lead 由确定性 MIDI 夹具写入，Agent Core 从首个成功的 Lead 片段记录动机。

| 预设与覆盖 | 实音 LIL 违规 | CTnCTR | PCS | 近似 LUFS | 峰值 dBFS | 削波采样 | 副歌相对主歌 dB | Stem audit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `pop_ballad_band` · 主歌和声改用吉他指弹 realizer | 0 | 0.5833 | 0.7339 | −33.83 | −14.91 | 0 | +4.46 | 通过 |
| `acoustic_folk_idiom` · 副歌和声采用流行钢琴 comping，弦乐在前奏独奏入场 | 0 | 0.5455 | 0.7347 | −37.59 | −17.13 | 0 | +3.14 | 通过 |

两首 WAV 均有音频信号，五条 stem 均有可分析的信号。流行版弦乐低于目标电平。两首的 form audit 均提示 Lead 重复度和段落边界突变。报告为客观分析，试听由交付的 WAV 支持。

[test A18](../../tests/a18_v31_hybrid_arrangement_and_motif.test.ts) 在 `build/a18-v31/run-*/` 输出两份 WAV 和 `report.json`，其中包含 SHA-256、stem 读数和残留进程数。A17 和 A18 的固定哈希覆盖 V2.4.1、V2.5、V3.0-P1 和 V3.0-P2。
