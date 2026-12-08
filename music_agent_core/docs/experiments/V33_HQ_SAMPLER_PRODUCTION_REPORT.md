# V3.3 全密度混合 Sound Pack 与 Master Limiter

2026 年 12 月 6 日 11:07 UTC，两首均通过真实 LLM 技术验收。运行使用 `gpt-6.1-sol`、`music_integration@d87a52c`、`music_engine@a6650d9` 的 Lite release 二进制，以及隔离 Pi 的 10 个 V2 工具。模型先委托伴奏并写副歌动机，再发展其他段落的 Lead 和弦乐。两首均采用 `band_glued`，启用 Soundbox 混音并选用 `v32_glued`。绑定后校准五轨绝对推子，Lead、Harmony、Strings 共挂载三路混响。

| 曲目 | 曲式与速度 | 48 kHz 双声道 WAV | SMF Type 1 MIDI |
| --- | --- | --- | --- |
| 流行抒情 | `compact_6part`，32 小节，C 调，76 BPM | [WAV](../../build/v33_hq_sampler_production/song1_pop_ballad_v33_hq.wav) | [MIDI](../../build/v33_hq_sampler_production/song1_pop_ballad_v33_hq.mid) |
| Lo-Fi 爵士 | `compact_6part`，32 小节，F 调，86 BPM | [WAV](../../build/v33_hq_sampler_production/song2_jazz_lofi_v33_hq.wav) | [MIDI](../../build/v33_hq_sampler_production/song2_jazz_lofi_v33_hq.mid) |

## 实际绑定

两首各绑定五轨，音色目录、工程读回与校准探针一致，且全部为 `used_fallback: false`。包内文件及采样来源见 Wave 1 清单。 [流行抒情包](../../build/hq_sound_packs/hq_pop_ballad_pack/sound_pack.json) · [Lo-Fi 爵士包](../../build/hq_sound_packs/hq_jazz_lofi_pack/sound_pack.json) · [Wave 1 验证清单](../../build/hq_sound_packs/manifest_report.json)

| 轨道 | 流行抒情 | Lo-Fi 爵士 |
| --- | --- | --- |
| Drums | `wavkit` · Virtuosity Acoustic Drums，Versilian Studios / Karoryfer Samples / Austin McMahon | `wavkit` · Virtuosity Acoustic Drums |
| Bass | `sfz` · D. Smolken 的 Rubner Upright Bass Pizzicato | `sfz` · Rubner Upright Bass Pizzicato |
| Harmony | `sfz` · FreePats Spanish Classical Guitar，Roberto | `sf2` · jRhodes3 1977 Mark I，79 MB |
| Lead | `sfz` · Salamander Grand Piano V3，Alexander Holm | `sfz` · VSCO2 CE Flute Sustain Non-Vibrato，Versilian Studios |
| Strings | `sf2` · Symphony Hall PC88 Slow Strings，Bank 0 / Program 49 | `sf2` · Symphony Hall PC88 Slow Strings，Bank 0 / Program 49 |

两首均按 `generic_seam` 的完整伴奏密度渲染。导出 MIDI 复核显示，流行抒情的指弹吉他由 104 恢复至 200 个音符，爵士 Swing Ride（MIDI 51）由 8 恢复至 130 击，其中 56 击在非整数拍。两首各有 7 个 WavKit 低音通鼓音符从未采样键位 41、43 映射至 45，保留力度、时值和位置。

两首均从保存的工程核验 `v32_glued` 混音。Bass EQ 的 `low_gain` 为 −1.5 dB，`band1_gain` 为 −1.0 dB。母带先经过压缩器，再经过纯 Rust 前视限幅器，驱动 +5.5 dB，限幅上限 −1.0 dBFS，释放 60 ms。第二遍 Master trim 仍以 −1.0 dBFS 为目标，增益上限 +6.0 dB。

四处转场均以零基小节计。第 4 小节前用 Harmony CC11 渐强，第 12、16 小节前用鼓组过门，第 24 小节前用 Strings CC11 渐弱。弦乐仅在预副歌与副歌发声。

## V3.3 同音色包 A/B 实测

各轮由模型独立创作，响度差反映整轮制作中编曲和混音的共同变化。 [旧版 A/B 备份](../../build/v33_before_full_density_limiter/) · [本轮原始审计与 SHA-256](../../build/v33_hq_sampler_production/report.json)

| 指标 | 流行抒情旧版 | 流行抒情全密度 | Lo-Fi 爵士旧版 | Lo-Fi 爵士全密度 |
| --- | ---: | ---: | ---: | ---: |
| EBU R128 综合响度（LUFS） | −25.8 | **−21.1（+4.7 LU）** | −24.6 | **−19.5（+5.1 LU）** |
| 样本峰值（dBFS） | −1.00 | −1.00 | −1.00 | −1.00 |
| EBU R128 真峰值（dBTP） | −1.0 | −1.0 | −1.0 | −1.0 |
| 削波采样 | 0 | 0 | 0 | 0 |
| 实际 LIL 警告 | 0 | 0 | 0 | 0 |
| `abrupt_section_boundary` | 0 | 0 | 0 | 0 |
| `low_end_heavy`（低频能量占比） | 有（67.39%） | 已消除（61.77%） | 无（49.83%） | 无（56.34%） |
| CTnCTR | 0.7922 | 0.6892 | 0.7162 | 0.7209 |
| PCS | 0.8282 | 0.8210 | 0.7012 | 0.7049 |
| 副歌相对主歌（dB） | +1.51 | +1.37 | +3.41 | +2.18 |
| 全曲 Strings / Lead / Harmony 有效 RMS（dBFS） | −46.15 / −29.90 / −37.32 | −45.07 / −30.74 / −35.61 | −44.17 / −29.05 / −31.60 | −44.17 / −29.47 / −31.60 |
| 副歌 Strings / Lead / Harmony 有效 RMS（dBFS） | −44.84 / −28.67 / −37.63 | −43.68 / −30.01 / −37.63 | −43.06 / −28.11 / −36.19 | −43.06 / −29.11 / −36.19 |

两首第一遍样本峰值均为 −1.00 dBFS，第二遍均微调 −0.005 dB，为读数舍入预留余量。两遍均无削波，两首导出安全检查均通过。爵士长笛为无叠音单旋律，实测 MIDI 72–88（C5–E6），每个四小节乐句窗口至少留白两拍。两首弦乐全曲与副歌的有效 RMS 均低于 Lead 和 Harmony。音质与转场听感仍待人工试听。

`npm run check` 通过 TypeScript 检查、125 项测试和 7 个契约样例。生产与回归均实测 `HOST_PI_SNAPSHOT_DIFF=0`、`REFERENCE_PI_WRITABLE_FILES=0`、`RESIDUAL_PROCESSES=0`。本轮与 A/B 备份的 WAV、MIDI 各四个文件的 SHA-256 均与各自审计报告一致。 [生产入口](../../scripts/run_v33_hq_sampler_production.ts)
