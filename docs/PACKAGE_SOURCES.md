# Master Music 安装包与素材来源

按[下载表](../README.md#下载与开始)选择已发布的 `0.2.7` 安装包，再按本页核对安装文件、运行资源与许可。v0.3 的人声处理组件见 [WORLD](#world-人声精修组件)。迁移工程时，请另查[工程兼容性](#工程兼容性)。

## 核对安装包与运行资源

- 下载后请按发布页的 `SHA256SUMS.txt` 核对安装包。Windows 的打包清单 `windows-manifest.json` 记录文件名、版本、架构、AppId、安装包与运行时清单的 SHA-256。
- 桌面运行时使用 [Electron 44.12.2](https://github.com/electron/electron/releases/tag/v44.12.2)，依赖清单见[桌面配置](../music_desktop/package.json)。安装目录中的 `resources/runtime/runtime-manifest.json` 记录了运行资源、技能摘要与 JavaScript 组件。
- [官方技能摘要清单](../music_desktop/scripts/skill-resources.mjs)固定 20 份内置官方技能的 SHA-256（其中 `v0.2.4` 更新了 [C-Pop 抒情](../music_agent_core/skills/cpop-ballad/SKILL.md)和 [K-Pop 电子](../music_agent_core/skills/kpop-electronic/SKILL.md)两份技能）。下方 10 份参考曲风的原始 MIDI 摘要与技能文件摘要用途不同。
- Fedora Linux CI 验证 Fedora 43 x86_64 RPM 的完整性及包内文件。v0.3 人声运行时的检查覆盖引擎、运行时清单和 `WORLD-LICENSE.txt`。见 [CI 配置](../.github/workflows/ci.yml)。

## 工程兼容性

新工程默认使用 Schema 2.0，引擎仍可读取、保存和渲染 Schema 1.0 工程，语义见[工程格式契约](../contracts/engine-integration/PROJECT_2.md)。分享或迁移工程前，请按已写入的特性核对 `minimum_app_version`。协作者可从[DAW 交接包](USER_MANUAL.md#daw-交接包与分轨)取得同起点对齐的 MIDI 和分轨。

| 工程特性 | 最低应用版本与限制 |
| --- | --- |
| [软饱和](../contracts/engine-integration/CANDIDATE_MIX.md#软饱和效果与提交验峰) `saturation`（未使用输入增益或并行压缩） | 最低 `0.2.1`（即使处于旁通状态）。`0.2.0` 拒绝打开且不覆盖原文件。 |
| [输入增益或并行压缩](../contracts/engine-integration/CANDIDATE_MIX.md#输入增益与并行压缩) | 显式写入音轨 `input_trim_db` 或压缩器 `blend` 后最低 `0.2.2`（即使值为 0 dB、全湿或旁通）。其他效果原有的 `blend` 不触发此要求。 |
| [混音扩展](../contracts/engine-integration/MIX_V025.md) | 保存分组路由、显式混响模式、同链多个 EQ、按槽位绑定的侧链、发送或 Master 增益自动化时最低为 `0.2.5`。仅试听或衰减导出副本不会提高工程版本。 |
| [音频片段包络和人声精修](USER_MANUAL.md#人声录制与精修) | 保存片段增益及淡化包络、人声音高和时序编辑，或人声降噪和去齿音效果时，按已保存的特性要求 `0.3.0`。 |

Schema 1.0 不支持表中扩展。调音台[效果器编辑](USER_MANUAL.md#效果器和信号流)、[离线 GR 统计](../contracts/engine-integration/CANDIDATE_MIX.md#离线增益衰减)与[混音对比试听](USER_MANUAL.md#ai-混音预览与撤销)均在本地运行。独立 AI 混音不上传音频，[提交前的真峰值校验](../contracts/integration-agent/DESKTOP_EDITS.md#ai-混音优化回执)覆盖全曲及完整自然尾音，要求严格低于 `−0.3 dBTP`。

## Rust 音频引擎（LGPL-2.1-or-later）

随包引擎由本仓库的 [music_engine](../music_engine/) 构建，许可见 [Cargo.toml](../music_engine/Cargo.toml)。运行时清单按平台记录可执行文件的 SHA-256。

## WORLD 人声精修组件

v0.3 引擎内置上游 [mmorise/World](https://github.com/mmorise/World) 的 WORLD，采用 Modified BSD License。源码随库保存在 `music_engine/vendor/world/`，许可全文为其中的 `LICENSE.txt`。二进制安装包在 `resources/runtime/` 中分发 `WORLD-LICENSE.txt`，运行时清单记录该许可文件的摘要。

WORLD 用于录音室级人声音高和时序校正及渲染，清音辅音直通。人声分析、实时拖动预听、降噪、去齿音及混音同样由经典 DSP 在本机执行，不需要本地神经网络。见[引擎人声处理说明](../music_engine/README.md#vocal-production)。

## Windows 随包 FFmpeg 与 FFprobe（GPLv3）

Linux 安装包（Fedora RPM / Debian DEB）通过系统软件包依赖提供 FFmpeg；macOS 可通过 Homebrew 或系统环境提供 FFmpeg。Windows 安装包附带 FFmpeg 和 FFprobe 的 GPLv3 静态构建 `N-129786-g3166f4523b-20261210`，许可随解码器一并保存。对应来源见 [FFmpeg 源码](https://github.com/FFmpeg/FFmpeg/tree/3166f4523bb7c31e18fdcc498d41fc5c284a21ab)、[固定版本构建脚本与依赖](https://github.com/FFmpeg-Builds/FFmpeg-Builds/tree/572b5a81cf03f3b5cee8763e21d8bac1201edf0b)、[上游 Windows 构建发布](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-12-10-15-30)与[上游构建归档](https://github.com/FFmpeg-Builds/FFmpeg-Builds/actions/runs/48561951709)。

## 随包 FluidR3 GM（SF2）

Frank Wen 的 [Fluid SoundFont 3.1](https://github.com/pianobooster/fluid-soundfont/releases/tag/v3.1) 采用 MIT 许可，随包保留[版权与许可全文](../music_desktop/licenses/FluidR3.txt)。[校验脚本](../scripts/soundfont.mjs)核对以下两项摘要：

| 文件 | SHA-256 |
| --- | --- |
| [FluidR3_GM.sf2](https://github.com/pianobooster/fluid-soundfont/releases/download/v3.1/FluidR3_GM.sf2)，148,398,306 B | `74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0` |
| FluidR3.txt（LF 换行） | `2c32fec804c1a8e98975931a3f01f93e334854ac430fad0a1251086f729fd6d6` |

## 随包工程资源与曲谱排版依赖

| 资源 | 来源与用途 | 核验 |
| --- | --- | --- |
| [tide-letter.mproj.json](../music_desktop/assets/tide-letter.mproj.json)，57,590 B | 随包资源《潮汐来信》工程。8 条 MIDI 轨、20 小节，仅绑定随包 FluidR3 GM，含共享混响，无外部音频。 | [资源脚本](../music_desktop/scripts/resources.mjs)打包时登记大小与 SHA-256：`1195fad21bda2825e81baf9ec58ffa52fb041ca96127adedede779788f96f776` |
| [@xmldom/xmldom 0.9.12](https://registry.npmjs.org/@xmldom/xmldom/-/xmldom-0.9.12.tgz) | MIT。[桌面依赖](../music_desktop/package.json)，[排谱模块](../music_desktop/src/score-pages.ts)用于读取本机生成的 MusicXML 3.1 并排版静态 SVG，再由 Electron 隔离打印 A4 PDF。 | [锁文件](../music_desktop/package-lock.json)完整性摘要：`sha512-5AXjrcMClTryPe9LgZrygpB1lj7s0S9E0+W+AHaVKAVyHanafK86iPSvG5xHVSp/jC+VH1UXu0TAEmY279xH7A==` |

可下载的完整作品与工程见[十首作品展区](../examples/v024-showcase/README.md)。导出的作品资料包仅列出音源依赖清单，接收方需自行准备第三方音源。

## 10 份参考曲风技能的公有领域溯源

以下 10 份参考曲风技能仅包含汇总统计特征与原创写作建议，**不随包分发**原始 MIDI、谱面、逐小节和声草稿或音符序列。[技能清单](../music_desktop/scripts/skill-resources.mjs)固定全部 20 份技能文件的 SHA-256，与下表的原始 MIDI 下载摘要分别管理。

### 三层版权核对依据

- **作品**：按[作曲家生卒资料](https://www.mutopiaproject.org/composers.html)及出版记录核对。作者均已去世逾 70 年，所引旧版均于 1912 年或以前出版（PD 表示公有领域；按美国[版权期限说明](https://www.copyright.gov/circs/circ15a.pdf)亦已届满，其他地区适用当地法律）。
- **编配与版本**：逐项核对曲目页 Source 对应的旧版及编订者，各页 Copyright 均为 Public Domain，新制谱贡献按 [Mutopia 公有领域声明](https://www.mutopiaproject.org/legal.html#publicdomain)核对；声乐作品仅统计器乐与声部 MIDI，不包含歌词。
- **MIDI 序列**：均来自 [Mutopia Project](https://www.mutopiaproject.org/) 同一公有领域声明下的 LilyPond 制谱回放直链，文件内元数据与页面维护者及生成器版本一致，无冲突版权声明。

| 曲目及许可页 | 作品（卒年） | 编配与版本 | MIDI 序列 |
| --- | --- | --- | --- |
| [#185 Haydn, Sonata Hob. XVI:27, I](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=185) | F. J. Haydn（1809）PD | C. F. Peters, 1880s，PD | Bas Wassink，2.16.1，PD |
| [#424 Mozart, Fugue KV 153/375f](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=424) | W. A. Mozart（1791）PD | Breitkopf und Härtel (1878-1887)，PD | Maurizio Tomasi，2.18.2，PD |
| [#1777 Debussy, Première Arabesque](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=1777) | C. Debussy（1918）PD | Durand et Fils (1904)，PD | Keith OHara，2.12.3，PD |
| [#914 Chopin, Étude Op. 10/1](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=914) | F. F. Chopin（1849）PD | Peters, Herrmann Scholtz, 1900b，PD | Roland Goretzki，2.10.13，PD |
| [#504 Schumann, Träumerei, Op. 15/7](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=504) | R. Schumann（1856）PD | Leichte Stucke, 1900，PD | Ying-Chun Liu，2.6.4，PD |
| [#1780 Bach, Toccata and Fugue BWV 565](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=1780) | J. S. Bach（1750）PD | Bach-Gesellschaft Ausgabe, 1867，PD | Anonymous，2.14.2，PD |
| [#2209 Carcassi, Preludes in Progressive Keys, Op. 59](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=2209) | M. Carcassi（1853）PD | Bryn Mawr: Oliver Ditson Company, 1906，编订 G. C. Santisteban，PD | Jeffrey Olson，2.18.2，PD |
| [#1380 Mozart, Symphony 25 KV 183, I](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=1380) | W. A. Mozart（1791）PD | Breitkopf and Hartel (1880)，PD | Stelios Samelis，2.10.33，PD |
| [#2046 Schumann, Freisinn, Op. 25/2](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=2046) | R. Schumann（1856）PD | Robert Schumanns Werke, Serie XIII: Für eine Singstimme, mit Begleitung des Pianoforte. Leipzig: Breitkopf & Härtel, 1881-1912. Plate R.S. 120，PD | Achim Kern，2.18.2，PD |
| [#522 Haydn, Austria](https://www.mutopiaproject.org/cgibin/piece-info.cgi?id=522) | F. J. Haydn（1809）PD | Book of Common Praise, 1908, number 280，PD | Peter Chubb，2.4.2，PD |

### 逐文件下载与摘要

| 技能 | 原始 MIDI 直链 | SHA-256 |
| --- | --- | --- |
| [ref-piano-classical-sonata](../music_agent_core/skills/ref-piano-classical-sonata/SKILL.md) | [#185](https://www.mutopiaproject.org/ftp/HaydnFJ/HOB-XVI-27/hob-xvi-27-i-allegro-con-brio/hob-xvi-27-i-allegro-con-brio.mid) | `2f1eb6005ff4d15b39791df25612c574b02c9dd40865781c8919cd946f3e1e24` |
| [ref-piano-fugue-counterpoint](../music_agent_core/skills/ref-piano-fugue-counterpoint/SKILL.md) | [#424](https://www.mutopiaproject.org/ftp/MozartWA/KV153/k153/k153.mid) | `11ac88d38c2977212cd7dc29efec85f29c575aa1b736a9122aae27fc513f8d7d` |
| [ref-piano-impressionist-color](../music_agent_core/skills/ref-piano-impressionist-color/SKILL.md) | [#1777](https://www.mutopiaproject.org/ftp/DebussyC/L66/debussy_Arabesque_1/debussy_Arabesque_1.mid) | `6732dc10799ec0af47d19d9095562d0671864a750129e0279901def169a34757` |
| [ref-piano-romantic-etude](../music_agent_core/skills/ref-piano-romantic-etude/SKILL.md) | [#914](https://www.mutopiaproject.org/ftp/ChopinFF/O10/chp-10-01/chp-10-01.mid) | `42c52ece86795168636b3bbd387393fba9759214498a20b39308c848f8e49f03` |
| [ref-piano-romantic-miniature](../music_agent_core/skills/ref-piano-romantic-miniature/SKILL.md) | [#504](https://www.mutopiaproject.org/ftp/SchumannR/O15/SchumannOp15No07/SchumannOp15No07.mid) | `6e0045d5783ff28dedcf05813074fe407ca3846e5e2a7246f2793ac5614e4851` |
| [ref-genre-baroque-organ](../music_agent_core/skills/ref-genre-baroque-organ/SKILL.md) | [#1780](https://www.mutopiaproject.org/ftp/BachJS/BWV565/ToccataFugue/ToccataFugue.mid) | `1aabd00967aded08d6633482c211af46f679d97f01cfeaca43c83a59dfeeeb6b` |
| [ref-genre-classical-guitar](../music_agent_core/skills/ref-genre-classical-guitar/SKILL.md) | [#2209](https://www.mutopiaproject.org/ftp/CarcassiM/O59/CarcassiMethodPreludes/CarcassiMethodPreludes.mid) | `41789be0611721ae7314fff80e100cab5a42e1ef029025709b148b2e37961056` |
| [ref-genre-classical-orchestra](../music_agent_core/skills/ref-genre-classical-orchestra/SKILL.md) | [#1380](https://www.mutopiaproject.org/ftp/MozartWA/KV183/Symphony25_1/Symphony25_1.mid) | `36bcc5b01a15e5c478ea1298ea93fe92b6bba6106ceeea29a2c3ab6921bca092` |
| [ref-genre-romantic-lied](../music_agent_core/skills/ref-genre-romantic-lied/SKILL.md) | [#2046](https://www.mutopiaproject.org/ftp/SchumannR/O25/02_Freisinn/02_Freisinn.mid) | `32d7a2ef76df3974140fdd8f0332a2b2c922984f3848cf645004fc5a7a31c9e0` |
| [ref-genre-satb-hymn](../music_agent_core/skills/ref-genre-satb-hymn/SKILL.md) | [#522](https://www.mutopiaproject.org/ftp/HaydnFJ/Austria/Austria.mid) | `5bb7cd104ee5e1532860b922c62862458d869db90e3af84aa9f5e17c061b9867` |

### 统计特征复算方法

按上表下载至 `reference-midis/` 目录并核对 SHA-256 后，可用[离线统计脚本](../music_integration/scripts/reference-stats.ts)复算各技能中的汇总统计特征（核对完成后清除临时 MIDI）：

```sh
music_integration/node_modules/.bin/tsx music_integration/scripts/reference-stats.ts reference-midis/*.mid
```

脚本调用 [parseMidiBuffer](../music_integration/packages/core/midi-io.ts) 与 [extractMidiReference / validateMidiReference](../music_integration/packages/core/midi-reference.ts)。初速以四分音符计，并发峰值按左闭右开音符区间统计，密度为音数除以从零到末音释音的四分音符数，三段起音按总拍长三等分统计，偏拍与跨拍比例均以总音数为分母，三和弦率为候选非 `N` 的小节占比。

| 编号 | 初速 / 拍号 | 小节 / 音数 | 音高 / 力度 | 峰值 / 密度 | 偏拍 / 跨拍 % | 三和弦 % | 三段起音 |
| --- | --- | --- | --- | --- | --- | ---: | --- |
| 185 | 120 · 2/4 | 143 / 1475 | 35–86 / 90 | 5 / 5.17 | 68 / 6.8 | 74.8 | 453 / 506 / 516 |
| 424 | 110 · 4/4 | 67 / 1021 | 36–87 / 90 | 3 / 3.86 | 93.5 / 58.7 | 74.6 | 318 / 384 / 319 |
| 1777 | 144 · 4/4、2/4 | 107 / 1448 | 28–92 / 90 | 7 / 3.42 | 44.2 / 1.3 | 87.9 | 487 / 457 / 504 |
| 914 | 176 · 4/4 | 79 / 1337 | 24–101 / 127 | 3 / 4.23 | 69.6 / 0.3 | 83.5 | 454 / 453 / 430 |
| 504 | 60 · 4/4 | 25 / 339 | 34–82 / 127 | 7 / 3.49 | 38.1 / 4.1 | 100 | 109 / 115 / 115 |
| 1780 | 60 · 4/4 | 143 / 3651 | 36–84 / 90 | 9 / 6.38 | 69.1 / 0.8 | 75.5 | 1365 / 1106 / 1180 |
| 2209 | 90 · 4/4、6/8、3/4、12/8 | 161 / 1780 | 40–76 / 90–123 | 4 / 2.8 | 68.1 / 1.7 | 82 | 626 / 607 / 547 |
| 1380 | 152 · 4/4 | 414 / 9639 | 39–88 / 127 | 13 / 5.83 | 33.1 / 6.9 | 78.3 | 3229 / 3183 / 3227 |
| 2046 | 100 · 4/4 | 34 / 880 | 32–75 / 46–123 | 8 / 6.47 | 25.1 / 0 | 100 | 311 / 271 / 298 |
| 522 | 160 · 4/2 | 12 / 346 | 42–79 / 127 | 9 / 3.6 | 0 / 0 | 91.7 | 111 / 113 / 122 |
