# 从《潮汐来信》到第一份分轨交付

本教程适用于 [v0.2.3-beta](../README.md#下载与开始)（包版本 0.2.3）。先听一首，再写一段，最后交付自己的版本。只想离线练习时，跳过模型配置，直接打开每章的成品工程。文中的提示是便于练习的简写，完整对话、失败尝试和测量条件见[实测报告](../examples/v023-multistyle-showcase/SHOWCASE_REPORT.md)。

**打开练习文件**　把链接指向的原始 JSON 下载到单独的可写文件夹，文件名统一为 `project.mproj.json`。点「打开工程」，选中**包含它的目录**。每个版本各放一个目录，避免覆盖。打开后编辑的是副本，快照不带当时的聊天和撤销栈。截图取自实测作品副本，部分对话为末轮节选。

## 第 1 章 · 五分钟开箱

1. **启动。** 按[平台下载表](../README.md#下载与开始)安装后打开 Master Music。若安装版没有下面的示例入口，按[源码启动](../README.md#从源码启动)运行当前工作台。首次准备依赖的时间另计。
2. **听完整段落。** 从欢迎页或侧栏点「打开离线示例工程」。它会新建《潮汐来信》的独立副本并播放，无需账号。看时间线里 8 条轨如何在 20 小节内进出。试着静音「晚风 · 长笛」，听主旋律消失后电钢琴留下了多少空间，再取消静音。

![欢迎页底部的打开离线示例工程按钮](../examples/v023-multistyle-showcase/screenshots/welcome-offline-demo.png)

3. **选主题。** 依次点顶栏「极简」「深炭」「暖纸」「霓虹」，观察时间线网格和播放头一起换色。重启后首帧就采用上次选择，避免先闪白。后面三章分别展示霓虹、暖纸和深炭。
4. **需要 AI 再连接。** 点「连接 AI」或「设置 → 模型连接」。选供应商，核对协议和地址，在密钥栏填入自己的凭据，获取或填写模型 ID，点「保存并测试」。确认输入框旁的模型，测试可能计费。常规创作会发送文字与工程摘要，音频听审另行授权。[连接向导与排障](USER_MANUAL.md#2-连接模型与排查网络)

![极简主题下对照对话和多轨编排](../examples/v023-multistyle-showcase/screenshots/theme-light-workbench.png)

## 第 2 章 · 从一句话到四轮编曲

### 一轮写完，先听动机有没有回来

点「新建曲目」，在输入框下选「自由直写」（`direct`），发送下面这句话。等结果卡出现，点「直接播放」。先记住开头三个音，听末段如何重复或变形。

> 用内置大钢琴写 16 小节极简独奏《晨窗》，每小节约四个音，三音动机在留白中变化，最后渐弱。直接写入并保存。

每换一题都从空工程开始。下列三次入选运行均由 DeepSeek 一轮完成，平均密度和声部数量不同。单轮也可能包含多次工具调用。

| 练习 | 改写提示里的配器与动作 | 听完检查 |
| --- | --- | --- |
| 01 [晨窗](../examples/v023-multistyle-showcase/01-minimal-piano-deepseek/preview.mp3) | 大钢琴独奏，句间停顿 | [工程](../examples/v023-multistyle-showcase/01-minimal-piano-deepseek/project.mproj.json)共 64 音，找一句最长的留白 |
| 02 [末班雨](../examples/v023-multistyle-showcase/02-lofi-hiphop-deepseek/preview.mp3) | Lo-Fi 电钢七和弦、低音、微摇摆鼓点，中段变奏 | 打开[四轨工程](../examples/v023-multistyle-showcase/02-lofi-hiphop-deepseek/project.mproj.json)，独奏鼓再恢复合奏 |
| 03 [像素夜航](../examples/v023-multistyle-showcase/03-synthwave-8bit-deepseek/preview.mp3) | 方波主奏、脉动合成贝斯、电子鼓，中段变奏后回归 | 对照[三轨工程](../examples/v023-multistyle-showcase/03-synthwave-8bit-deepseek/project.mproj.json)找旋律回归点 |

![霓虹主题中的像素夜航与三个合成声部](../examples/v023-multistyle-showcase/screenshots/theme-neon-synthwave.png)

### 分四轮写，让每一轮都能单独验收

再建一首，选「引导追问」（`guided`）。以 04 [《渡口春迟》](../examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/preview.mp3)为例，按表逐轮发送，每次等上一轮结束。若误写了第一轮，先撤销并确认工程为空。

| 轮次 | 发送内容 | 核对 |
| --- | --- | --- |
| 1 | 春雨里等船的中国风抒情曲。先问我主奏和走向，暂不写入。 | 只有问题，仍为零轨 |
| 2 | 笛声领奏，先静后开。80 BPM，4/4，16 小节，分 4、4、8 小节。只铺钢琴分解和弦和暖弦，保存。 | 两轨铺底，副歌从第 9 小节开始 |
| 3 | 保留和声与长度，加五声笛子和拨弦回应，副歌展开开头动机。 | 四轨，主奏与回答错开 |
| 4 | 加贝斯和鼓，副歌再铺开，末两小节渐弱，给笛声留位置。 | 对照[六轨成品](../examples/v023-multistyle-showcase/04-guofeng-pop-deepseek/project.mproj.json)听收尾 |

换成 05 [《海盐咖啡》](../examples/v023-multistyle-showcase/05-jazz-bossa-deepseek/preview.mp3)，把第二轮改成 112 BPM 的尼龙吉他切分与电钢七、九和弦，第三轮加贝斯和拉丁打击乐，最后留给萨克斯问答。[查看四轮原文](../examples/v023-multistyle-showcase/05-jazz-bossa-deepseek/run-summary.json)

**06 同题对照**　按[《破晓之门》四轮提示](../examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/run-summary.json)分别写暗夜、攀登、破晓、远景，每段四小节。先降低较响的 [06A DeepSeek](../examples/v023-multistyle-showcase/06a-epic-orchestral-deepseek/preview.mp3)，再切换 [06B GPT-6.3-Astra](../examples/v023-multistyle-showcase/06b-epic-orchestral-astra/preview.mp3)。A 用长笛接圆号，共 436 音，B 用双簧管，共 253 音。注意听第 9 小节前后谁接过主题。两版都用 FluidR3 GM，每个模型只有一次入选样本。

## 第 3 章 · 导入采样，再只改副歌

**先在练习副本试采样。** 把播放头移到第 1 小节，点「导入采样」选一段有使用权的短音效。选中音频轨可向该轨添加，未选音频轨可新建。也可拖入 WAV、FLAC、MP3、OGG、M4A 或 AIFF。一次最多 64 个，MIDI 请单独拖。观察逐项结果，取消后已导入的片段仍在。文件须为普通本地文件，单个不超过 256 MiB，详细限制见[采样说明](USER_MANUAL.md#导入本地采样)。

**再练 MIDI。** 双击乐器轨片段进入钢琴卷帘，拖动一音上下改音高、左右改起拍，拖边缘改时长，在下方调力度。循环两小节听差别，点「撤销」恢复。录好的音频片段不能在这里直接改音符。

![暖纸主题的钢琴卷帘与下方力度栏](../examples/v023-multistyle-showcase/screenshots/theme-eyecare-pianoroll.png)

### 07《沿海公路》锁住主旋律和鼓

1. 把[原版快照](../examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/before.mproj.json)另存为练习目录中的 `project.mproj.json` 并打开。听[原版](../examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/before.mp3)，在轨头分别锁定主旋律和鼓组。
2. 设起止小节为 **9–16**，循环试听。发出“只改第 9–16 小节。贝斯加经过音和八度，吉他保留和声、加重弱拍切分。主歌、主旋律和鼓全部保留。”试听范围本身不会锁住其他小节。
3. 切回全曲，检查第 8 到第 9 小节的衔接。实测[改写版](../examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/preview.mp3)的吉他弱拍扫弦由 0 增至 32 次，区间外和锁轨无变化。[下载改写工程](../examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/project.mproj.json)
4. 保持同一会话，按实际写入组操作「撤销」（Undo）和「重做」（Redo）。[这次实测](../examples/v023-multistyle-showcase/07-pop-rock-targeted-edit-deepseek/run-summary.json)先撤吉他、再撤贝斯，反向重做两次后恢复改写内容。核对音符和听感，修订号会继续增长。

## 第 4 章 · 调音台、共享 Return 与 AI 混音

08A、08B 从同一份[八轨干声工程](../examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/original.mproj.json)出发。要复现起点，请另存这份快照。欢迎页示例已带共享混响。

![深炭主题下并排查看通道、发送、返回与主输出](../examples/v023-multistyle-showcase/screenshots/theme-dark-mixer.png)

1. **先听干声。** 取消独奏，设「全曲范围」，打开「调音台」。听长笛和电钢是否互相遮盖。练习手调时，在副本上先调输入 Trim，点「+ FX」用 EQ 清理重叠，再用压缩器收住突出的强音，少量加入软饱和。每加一项都旁通比较。
2. **建立共享空间。** 逐渐推高长笛的混响发送，再给电钢少量发送。短按 Return 的 M 比较空间变化，然后恢复。单轨发送控制它送入的量，Return 推子影响整条返回。
3. **从干声重新开始。** 点「让 AI 混音优化」，填入“突出长笛，理清低频，用 EQ、压缩和轻微饱和，分层发送到共享混响，留出真峰值余量”，点「开始混音」。本机先做分轨、遮蔽和母带预审计，只发送摘要与计量。完成后展开「宿主变更单」，逐项对照原版和混音。
4. **锁轨追问。** 锁长笛再要求微调伴奏。若提示共享返回冲突，点「填入建议」，检查草稿是否保留长笛、共享混响、所有相关发送来源及 Master，只调整无关的未锁轨，然后自行发送。系统不会自动解锁或重试。两组实测的锁定长笛均变化 0 字节。
5. **先等响，后听电平。** 在结果卡开「等响」，在同一位置来回切 A/B，点「单声道检查」听低频和主奏是否变薄。下表的等响文件是独立复测材料，播放器内的等响仅衰减较响一版。

| 运行 | 按顺序试听 | 原版与等响差 | 实际混音折叠 Mono 后 |
| --- | --- | ---: | ---: |
| 08A DeepSeek | [原版](../examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/01_original.mp3) → [等响](../examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/03_loudness_matched.mp3) → [实际混音](../examples/v023-multistyle-showcase/08a-end-to-end-mix-deepseek/02_mixed.mp3) | 0.00 LU | −1.33 LU |
| 08B Astra | [原版](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/01_original.mp3) → [等响](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/03_loudness_matched.mp3) → [实际混音](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/02_mixed.mp3) | 0.01 LU | −0.99 LU |

两组都测量解码后的前 2,133,333 帧（48 kHz），试听保留各自尾音。退出 A/B 后工程仍是已提交的混音版。要恢复原版，使用结果卡的「切换原版（撤销）」。

## 第 5 章 · 署名、导出音频与曲谱

打开 [08B 混音快照](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/project.mproj.json)。点顶栏曲名，输入「潮汐来信」，按 Enter 保存。点「歌曲信息」，填好作曲、编曲、艺人、风格等，再点「保存信息」。这些字段保存在当前曲目的 `song-meta.json`。分享前读一遍备注，删掉只给自己看的内容。

![顶栏编辑曲名与歌曲信息对话框](../examples/v023-multistyle-showcase/screenshots/song-meta-and-rename.png)

选「全曲范围」，清除临时独奏，点「导出 → 全选」。先确认小节和轨数。

![导出面板中的音轨选择、格式按钮、曲谱量化和资料包主混音格式](../examples/v023-multistyle-showcase/screenshots/export-dialog-v023.png)

- **要四种音频**，保持同一工程修订和范围，依次导出 WAV float32、FLAC 24-bit、MP3 320 kbps 和 M4A AAC（目标 256 kbps）。每次选择保存位置，等完成后再选下一种。WAV 原件不写标签。
- **要谱面**，从 1/16 量化开始，点「导出 MusicXML」得到 3.1 乐谱，点「导出 PDF 曲谱」生成 A4 分页谱。只选旋律轨可单独出谱。纯音频轨只显示说明。对照 [08B MusicXML](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.musicxml) 和 [10 页 PDF](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/score.pdf)检查第一小节和末页。
- **要一键交付**，选一种「资料包主混音格式」再点「导出作品资料包」。整曲全部音轨随工程、获准素材、音源依赖、MIDI、两份谱和简介一起交付。需要单发文字时点「导出歌曲简介」，对照[成品 Markdown](../examples/v023-multistyle-showcase/08b-end-to-end-mix-astra/delivery/歌曲简介.md)检查署名和全曲读数。

<p align="center"><img src="../examples/v023-multistyle-showcase/screenshots/score-pdf-preview.png" width="480" alt="潮汐来信 A4 PDF 首页"></p>

## 第 6 章 · 把副歌交给 DAW

1. 选第 9–16 小节，勾选要交接的轨，至少保留一条 MIDI 轨。点「导出 DAW 交接包」。只有音频时改选「导出分轨」。
2. 在 DAW 新建项目，按 `交接清单.json` 设置采样率，先从零点导入 `工程.mid` 和速度图，再把所有 WAV 拖到同一个零点。不要按原曲第 9 小节再次偏移。
3. 读清单的 `stems` 和 `returns`，用 `bus_id` 找到 `Return-01.wav` 等返回。对齐起点后检查帧数相同，短轨末尾补零，最长自然尾音保留。先独听普通轨，再逐条打开 Return。

| 遇到的问题 | 先做这个检查 |
| --- | --- |
| 声音变厚或回声叠加 | 先静音 DAW 的 MIDI 乐器回放，关掉重复混响。Return 已含效果和推子，可能带干声。非线性 Master 处理会让分轨求和与主混音不同。 |
| 少了一条返回 | 检查选中轨是否有有效发送、返回是否静音及全工程独奏状态。用同段主混音作参照。 |
| 换电脑缺音色 | 依照 `音源依赖.json` 准备有权使用的音源。资料包按白名单收集，不复制第三方音源库、聊天、技能或连接配置。 |
| 简介无 LUFS | 改名或修改后重新导出全曲、全部轨的主混音，再导简介，避免引用旧修订。 |

交付前，把资料包复制到新目录，通过「打开工程」选择包内的「工程」目录，复听开头、转段和尾音。还可查看[DAW 交接实例](benchmarks/daw-handoff-2026-12-12.md)或按[用户手册](USER_MANUAL.md)逐项排障。
