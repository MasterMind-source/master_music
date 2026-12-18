# Master Music 安装包与素材来源

[下载表](../README.md#下载与开始)对应 [发布清单](../scripts/release_assets.py)中的 `v0.2.4`，四个平台安装包的版本均为 `0.2.4`。混音功能见[图文手册](USER_MANUAL.md#4-编曲混音与导出)。安装包版本、工程最低版本和工程 Schema 分别核对。

## 核对安装包与运行资源

- 下载后按发布页的 `SHA256SUMS.txt` 核对安装包文件本身。GitHub Actions 外层归档摘要只用于传输校验。Windows CI 归档另含 `windows-manifest.json`，记录文件名、版本、架构、AppId、安装包和运行时清单的 SHA-256。
- 桌面运行时使用 [Electron 44.12.2](https://github.com/electron/electron/releases/tag/v44.12.2)，版本见[桌面依赖](../music_desktop/package.json)。安装后的 `resources/runtime/runtime-manifest.json` 记录运行资源、技能摘要与 JavaScript 组件。
- [官方技能摘要清单](../music_desktop/scripts/skill-resources.mjs)为 0.2.0 至 0.2.4 的每个版本分别固定 20 份技能。0.2.4 更新了 [C-Pop 抒情](../music_agent_core/skills/cpop-ballad/SKILL.md)和 [K-Pop 电子](../music_agent_core/skills/kpop-electronic/SKILL.md)两份技能的摘要。下方 10 份参考曲风的原始 MIDI 摘要与技能文件摘要用途不同。
- Windows 的[原位升级示例](../music_desktop/README.md#测试与打包)覆盖 0.2.2 到 0.2.4。验收时按版本核对技能，检查 Schema 1.0 夹具和含效果器、发送、返回和锁轨的 2.0 工程能否重开并离线渲染出非静音音频，同时比对工程和 `music_invariants.json` 的长度和摘要。

## 工程兼容性

新工程仍使用 Schema 2.0。交接工程前，请按**已写入的字段**核对 `minimum_app_version`。协作者还在用旧版时，先保留原工程副本，或交付[同起点的 MIDI 和分轨](USER_MANUAL.md#导出当前工程)。

| 工程内容 | 最低应用版本与限制 |
| --- | --- |
| [软饱和](../contracts/engine-integration/CANDIDATE_MIX.md#021-批次-3-增量) `saturation`，未使用新版输入增益或并行压缩 | 最低 0.2.1，旁通也一样。0.2.0 拒绝打开且不覆盖原文件。 |
| [输入增益或并行压缩](../contracts/engine-integration/CANDIDATE_MIX.md#022-批次-1a) | 显式写入音轨 `input_trim_db` 或压缩器 `blend` 后最低 0.2.2。即使写入 0 dB、全湿或处于旁通状态，0.2.1 仍会拒开。其他效果原有的 `blend` 不触发这一要求。 |

Schema 1.0 禁用软饱和及上述两个新字段。新调音台的[效果器编辑](USER_MANUAL.md#效果器与信号流)、[离线 GR 统计](../contracts/engine-integration/CANDIDATE_MIX.md#离线增益衰减)与[混音结果试听](USER_MANUAL.md#试听和撤销)使用本地引擎和桌面播放器。AI 混音优化发送摘要与计量，不发送音频。[提交前的真峰值检查](../contracts/integration-agent/DESKTOP_EDITS.md#022-批次-2--ai-混音优化回执)覆盖全曲及完整自然尾音，要求 `< -0.3 dBTP`。

## Rust Lite 引擎（LGPL-2.1-or-later）

随包引擎由本仓库的 [music_engine](../music_engine/) 构建，许可见 [Cargo.toml](../music_engine/Cargo.toml)。运行时清单按平台记录可执行文件的 SHA-256。

## Windows 随包 FFmpeg 与 FFprobe（GPLv3）

Linux 安装包（Fedora RPM / Debian DEB）通过系统软件包依赖提供 FFmpeg。macOS 可通过 Homebrew 或系统环境提供 FFmpeg。Windows 安装包附带 FFmpeg 和 FFprobe 的 GPLv3 静态构建 `N-129786-g3166f4523b-20261210`，许可随解码器保存。可查阅 [FFmpeg 对应源码](https://github.com/FFmpeg/FFmpeg/tree/3166f4523bb7c31e18fdcc498d41fc5c284a21ab)、[固定版本的构建脚本与依赖来源](https://github.com/FFmpeg-Builds/FFmpeg-Builds/tree/572b5a81cf03f3b5cee8763e21d8bac1201edf0b)和[上游 Windows 原始构建](https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/tag/autobuild-2026-12-10-15-30)。构建脚本的 `download.sh` 与 `scripts.d/` 提供依赖源码下载方式，可在[对应构建记录](https://github.com/FFmpeg-Builds/FFmpeg-Builds/actions/runs/48561951709)中查看上游归档。

## 随包 FluidR3 GM（SF2）

Frank Wen 的 [Fluid SoundFont 3.1](https://github.com/pianobooster/fluid-soundfont/releases/tag/v3.1) 使用 MIT 许可，随包保留[版权和许可全文](../music_desktop/licenses/FluidR3.txt)。[打包校验](../scripts/soundfont.mjs)分别核对以下两项。

| 文件 | SHA-256 |
| --- | --- |
| [FluidR3_GM.sf2](https://github.com/pianobooster/fluid-soundfont/releases/download/v3.1/FluidR3_GM.sf2)，148398306 B | `74594e8f4250680adf590507a306655a299935343583256f3b722c48a1bc1cb0` |
| FluidR3.txt，换行统一为 LF | `2c32fec804c1a8e98975931a3f01f93e334854ac430fad0a1251086f729fd6d6` |

## 源码新增的示例与曲谱依赖

下列资源对应当前开发源码。下载版以发布清单及包内的运行时清单为准。

| 资源 | 来源与用途 | 核验 |
| --- | --- | --- |
| [tide-letter.mproj.json](../music_desktop/assets/tide-letter.mproj.json)，57,590 B | 仓内《潮汐来信》离线示例。8 条 MIDI 轨、20 小节，仅绑定随包 FluidR3 GM，带共享混响，无外部音频。 | [资源脚本](../music_desktop/scripts/resources.mjs)复制到运行时并登记大小和 SHA-256。`1195fad21bda2825e81baf9ec58ffa52fb041ca96127adedede779788f96f776` |
| [@xmldom/xmldom 0.9.12](https://registry.npmjs.org/@xmldom/xmldom/-/xmldom-0.9.12.tgz) | MIT。[桌面构建依赖](../music_desktop/package.json)，[排谱模块](../music_desktop/src/score-pages.ts)用它读取本机生成的 MusicXML 3.1 并排版静态 SVG，再由 Electron 隔离打印 A4 PDF。 | [锁文件](../music_desktop/package-lock.json)中的 npm 完整性摘要为 `sha512-5AXjrcMClTryPe9LgZrygpB1lj7s0S9E0+W+AHaVKAVyHanafK86iPSvG5xHVSp/jC+VH1UXu0TAEmY279xH7A==` |

[示例回归](../music_desktop/tests/offline-example.test.cjs)逐字节核对原件与清单并渲染各段。[实测图库与作品](../examples/v023-multistyle-showcase/SHOWCASE_REPORT.md)保留不同编曲和混音快照，08 的干声起点与随包混响示例有区别。作品资料包只列音源依赖，接收方需自行准备相应音源。

## 10 份参考曲风技能（H8）

2026-12-16 逐曲核对。发行内容仅有汇总统计和原创写作建议。原始 MIDI、谱面、逐小节和声草稿和音符序列均不随包分发。[白名单](../music_desktop/scripts/skill-resources.mjs)固定全部 20 份技能文件的 SHA-256，区别于下表的下载摘要。

### 三层依据

- **作品**按[作曲家生卒资料](https://www.mutopiaproject.org/composers.html)及所列出版记录核对。作者均已去世逾 70 年，表中旧版均于 1912 年或以前出版。PD 表示公有领域。对早期出版物按美国[版权期限说明](https://www.copyright.gov/circs/circ15a.pdf)核对，即使计满 95 年也已届满。其他地区适用当地期限。
- **编配与版本**逐项列出曲目页 Source 对应的旧版及特别编订者。各页 Copyright 均为 Public Domain，新制谱贡献按 [Mutopia 的公有领域声明](https://www.mutopiaproject.org/legal.html#publicdomain)核对。歌曲只统计器乐及声部 MIDI，不采用歌词。
- **MIDI 序列**按[站点列明的 MIDI 发行范围](https://www.mutopiaproject.org/)和各曲目页同一 PD 声明下的 MIDI file 直链核对。下列均为 LilyPond 制谱回放，文件内生成器版本与页载版本相符，无冲突版权事件。表中列出维护者及生成器版本。许可依据来自页面，文件内元数据仅用于交叉核对。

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

### 统计复算

按上表下载至仓库根目录下的 `.tmp/batch7-midis/<编号>.mid`，以原始字节核对摘要。用仓库已安装的 tsx 运行[离线统计脚本](../music_integration/scripts/reference-stats.ts)，核完清除临时 MIDI。

```sh
music_integration/node_modules/.bin/tsx music_integration/scripts/reference-stats.ts .tmp/batch7-midis/*.mid
```

脚本调用 [parseMidiBuffer](../music_integration/packages/core/midi-io.ts) 和 [extractMidiReference、validateMidiReference](../music_integration/packages/core/midi-reference.ts)，校准 revision 0，无覆盖、无裁头。初速以四分音符计，拍号按首次出现顺序去重。按起音到释音的左闭右开区间统计并发峰值，密度为音数除以从零到最后释音的四分音符数。三段按这段拍长等分，分别计起音数。

偏拍为起点不在整四分拍上的音，跨拍为其中持续超过下一整拍的音，分母均为总音数。跨拍只作切分的近似指标，受弱起、复拍与网格偏移影响。三和弦率为候选非 `N` 的小节比例，不代表实际和声标注。比例保留一位小数，速度与密度最多两位。

| 编号 | 初速 / 拍号 | 小节 / 音数 | 音高 / 力度 | 峰值 / 密度 | 偏拍 / 跨拍 % | 三和弦 % | 三段起音 |
| --- | --- | --- | --- | --- | --- | --- | --- |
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
