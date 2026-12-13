# 真实模型跨风格实测：5 曲风 × 双模型 · 10 首 3 分钟完整作品

本目录归档了 Master Music **引导创作模式（Guided Mode）** 的大规模真实模型对照实测结果：在 5 种差异鲜明的音乐风格下，分别使用 **DeepSeek Flash** 与 **GPT-6.2-Sol（`effort: "high"`）**，各完成至少 3 轮自然语言对话并独立输出 **10 首约 3 分钟的完整编曲作品**。

所有作品均由 Master Music 内置 Agent 通过标准工具链自主编曲、配器、挂接效果器并经 Rust Lite 引擎离线渲染导出，未通过任何外部脚本补写音符或外部混音。

- **原始结构化指标**：[`summary.json`](summary.json)
- **交互模式**：全部采用 **Guided 引导模式**（第 1 轮先追问并解释音乐决策、不提前改工程；第 2 轮按确认方案整曲编配；第 3 轮及以上复核与微调）
- **实测覆盖**：
  - 10/10 首在第 1 轮严格遵守“先澄清再动笔”
  - 10/10 首时长稳定落在 **2:55–3:06**，结构完整（起承转合 / 奏鸣曲式 / 主副桥尾声）
  - 10/10 首 **0 削波（True Peak < 0 dBTP）**，全部挂载对应风格的专配 SF2 音色与轨内效果链

---

## 10 首成品总表与试听 / 对话记录

| # | 风格 | 模型 | 轮次 | 时长 | 小节 / BPM | 轨 / 音符 / CC | 挂效轨 | LUFS / 峰值 / LRA | 试听与完整记录 |
|---:|---|---|---:|---:|---:|---:|---:|---:|---|
| 1 | **莫扎特风格钢琴曲** | DeepSeek Flash | 3 | `03:05.81` | 96 / 124 | 2 / 1441 / 632 | 2/2 | `-28.48` / `-12.95` / `4.30` | [MP3](audio/01_mozart_piano__deepseek.mp3) · [MIDI](midi/01_mozart_piano__deepseek.mid) · [完整对话](dialogues/01_mozart_piano__deepseek.md) |
| 2 | **莫扎特风格钢琴曲** | GPT-6.2-Sol | 3 | `03:01.94` | 94 / 124 | 2 / 1381 / 158 | 2/2 | `-25.86` / `-6.70` / `8.10` | [MP3](audio/01_mozart_piano__gpt.mp3) · [MIDI](midi/01_mozart_piano__gpt.mid) · [完整对话](dialogues/01_mozart_piano__gpt.md) |
| 3 | **中国古典乐曲混合演奏** | DeepSeek Flash | 3 | `03:01.46` | 62 / 82 | 13 / 876 / 177 | 13/13 | `-26.10` / `-9.18` / `20.90` | [MP3](audio/02_chinese_classical__deepseek.mp3) · [MIDI](midi/02_chinese_classical__deepseek.mid) · [完整对话](dialogues/02_chinese_classical__deepseek.md) |
| 4 | **中国古典乐曲混合演奏** | GPT-6.2-Sol | 3 | `02:55.61` | 60 / 82 | 12 / 630 / 398 | 12/12 | `-21.42` / `-6.22` / `18.30` | [MP3](audio/02_chinese_classical__gpt.mp3) · [MIDI](midi/02_chinese_classical__gpt.mid) · [完整对话](dialogues/02_chinese_classical__gpt.md) |
| 5 | **中国流行抒情乐曲伴奏** | DeepSeek Flash | 3 | `03:06.67` | 56 / 72 | 6 / 1970 / 164 | 6/6 | `-20.86` / `-2.23` / `12.70` | [MP3](audio/03_chinese_pop_ballad__deepseek.mp3) · [MIDI](midi/03_chinese_pop_ballad__deepseek.mid) · [完整对话](dialogues/03_chinese_pop_ballad__deepseek.md) |
| 6 | **中国流行抒情乐曲伴奏** | GPT-6.2-Sol | 4 | `03:06.67` | 56 / 72 | 6 / 920 / 176 | 5/6 | `-30.30` / `-11.99` / `9.80` | [MP3](audio/03_chinese_pop_ballad__gpt.mp3) · [MIDI](midi/03_chinese_pop_ballad__gpt.mid) · [完整对话](dialogues/03_chinese_pop_ballad__gpt.md) |
| 7 | **中国吉他民谣乐曲伴奏** | DeepSeek Flash | 3 | `03:02.86` | 64 / 84 | 7 / 1724 / 90 | 7/7 | `-24.35` / `-5.79` / `11.20` | [MP3](audio/04_chinese_guitar_folk__deepseek.mp3) · [MIDI](midi/04_chinese_guitar_folk__deepseek.mid) · [完整对话](dialogues/04_chinese_guitar_folk__deepseek.md) |
| 8 | **中国吉他民谣乐曲伴奏** | GPT-6.2-Sol | 3 | `03:02.86` | 64 / 84 | 6 / 1146 / 62 | 5/6 | `-27.34` / `-10.41` / `6.60` | [MP3](audio/04_chinese_guitar_folk__gpt.mp3) · [MIDI](midi/04_chinese_guitar_folk__gpt.mid) · [完整对话](dialogues/04_chinese_guitar_folk__gpt.md) |
| 9 | **K-Pop 风格乐曲伴奏** | DeepSeek Flash | 3 | `02:58.06` | 92 / 124 | 8 / 4967 / 122 | 7/8 | `-22.64` / `-1.83` / `6.70` | [MP3](audio/05_kpop_backing__deepseek.mp3) · [MIDI](midi/05_kpop_backing__deepseek.mid) · [完整对话](dialogues/05_kpop_backing__deepseek.md) |
| 10 | **K-Pop 风格乐曲伴奏** | GPT-6.2-Sol | 3 | `02:58.06` | 92 / 124 | 11 / 3442 / 557 | 11/11 | `-25.34` / `-6.57` / `8.10` | [MP3](audio/05_kpop_backing__gpt.mp3) · [MIDI](midi/05_kpop_backing__gpt.mid) · [完整对话](dialogues/05_kpop_backing__gpt.md) |

---

## 按风格听感对照

1. **莫扎特风格钢琴曲（奏鸣曲快板 · 约 3:02–3:06）**
   - **GPT-6.2-Sol** 古典语汇尤为地道，阿尔贝蒂低音清晰、转调与强弱对比自然（LRA `8.10 LU`），尾声跑动干净。
   - **DeepSeek Flash** 接近 K.545 奏鸣曲气质，踏板与表情 CC 写入细腻（632 条），整体流畅但强弱起伏相对平缓。
2. **中国古典乐曲混合演奏（民乐 + 交响 · 约 2:56–3:01）**
   - 两版均调用真实曲笛（`pts_qudi`）、北箫（`pts_beixiao`）、扬琴（`pts_khim`）并与西洋弦乐团、中国打击乐交织，形成从空灵引子、声部对答到管弦高潮再静谧收束的完整画面感（LRA `18.3–20.9 LU`）。
3. **中国流行抒情乐曲伴奏（72 BPM 华语抒情 · 3:06）**
   - **DeepSeek Flash** 编配饱满、副歌真鼓与弦乐推力足（1970 音符，`-20.86 LUFS`），同时保留了清晰的人声中频空间。
   - **GPT-6.2-Sol** 钢琴、木吉他与 Rhodes 质感清透克制，但整体电平偏轻（`-30.30 LUFS`）。
4. **中国吉他民谣乐曲伴奏（钢弦木吉他民谣，非民族音乐 · 3:02）**
   - 两版均准确规避民乐音色，以 Seagull 钢弦木吉他、箱鼓/沙锤、贝斯与大提琴为核心。DeepSeek 主副歌分解与扫弦反差更明显；GPT 双木吉他指弹对位细腻通透。
5. **K-Pop 风格乐曲伴奏（124 BPM 现代舞曲 · 2:58）**
   - 两版均完整切换至 TR-808、Italo 鼓/贝斯、Sub Bass、Dance Piano、Galaxy Pad 与 Fantasy Bells 等 8 套电子音色。DeepSeek 音符密度与 Hook 能量高（4967 音符）；GPT 在 11 轨编排与 557 条 CC 自动化下，停拍、Snare Build-up 与 Breakbeat 段落切换极具现代制作感。

---

## 补充音源清单（按曲风配置）

除内置 `FluidR3_GM.sf2` 外，本轮实测按各曲风需求从开放音源库补充了专业 SF2 音色包：

- **古典钢琴 / 管弦**：MuseScore General、GeneralUser GS、Symphony Hall Bank、Neo Orchestra CC0
- **中国传统乐器**：曲笛（`pts_qudi`）、北箫（`pts_beixiao`）、扬琴（`pts_khim`）
- **原声流行 / 吉他民谣**：FreePats Seagull 钢弦木吉他、1977 Rhodes Mark I 电钢、AVL Black Pearl 真鼓组、AVL Buskman's Holiday 原声箱鼓打击乐
- **K-Pop 电子音色**：TR-808 鼓机、Italo Disco 鼓组与贝斯、Mortiflix Deep Bass、VCSL Dance Piano、Galaxy Pad、MIDI Grand Pad、Fantasy Bells

---

## 实测结论与随之落地的 0.1.2 工程修复

- **风格同质化问题已显著打破**：配合重构后的轻量编曲引导与 Guided 追问模式，不同风格之间的织体、音色、曲式和动态区分度极高。
- **双模型互补**：DeepSeek Flash 响应快（3–5 分钟/首）、流行律动与响度更饱满；GPT-6.2-Sol（12–25 分钟/首）在古典织体、多声部对位与细腻动态上优势明显。
- **暴露问题已在 `0.1.2` 同步修复**：
  1. 针对 2–3 轮长工具历史下 DeepSeek 第 3 轮触发 `model_output_limit` 的问题，补充了短轮次高占用时的历史工具载荷自动折叠与 1 轮保底压缩。
  2. 将 `music_program`（PTC）输出上限由 16 KiB 提升至 24 KiB 并给出精简摘要提示。
  3. 为开放音源下载器补充标准 `HTTPS_PROXY` / `NO_PROXY` 代理隧道支持（保留直连公网 IP 校验与目标 TLS 证书验证），解决透明代理环境下载音源失败的问题。
