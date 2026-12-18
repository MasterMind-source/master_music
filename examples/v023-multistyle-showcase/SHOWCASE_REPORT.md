# 从一句话到八轨混音

八个场景给出十份独立成品。DeepSeek 完成全部八题，GPT-6.3-Astra 另做管弦创作和客观混音两道同题。曲名链接指向试听，编号链接保留逐轮提示、请求和失败记录。[汇总数据](metrics.json) 可用于逐项核对。

## 十次入选运行

| 记录 | 试听 | 任务 | 模型 | 轮次 | 请求 | 用时（秒） | 轨 / 小节 | 音符 | BPM | 全长（秒） | LUFS | dBTP | 工程 |
|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|
| [01](01-minimal-piano-deepseek/run-summary.json) | [晨窗](01-minimal-piano-deepseek/preview.mp3) | 极简钢琴 | DeepSeek | 1 | 4 | 47.251 | 1 / 16 | 64 | 120 | 32.0 | -33.78 | -20.23 | [打开](01-minimal-piano-deepseek/project.mproj.json) |
| [02](02-lofi-hiphop-deepseek/run-summary.json) | [末班雨](02-lofi-hiphop-deepseek/preview.mp3) | Lo-Fi Hip-Hop | DeepSeek | 1 | 5 | 64.588 | 4 / 16 | 419 | 80 | 47.85 | -23.62 | -6.67 | [打开](02-lofi-hiphop-deepseek/project.mproj.json) |
| [03](03-synthwave-8bit-deepseek/run-summary.json) | [像素夜航](03-synthwave-8bit-deepseek/preview.mp3) | Synthwave × 8-bit | DeepSeek | 1 | 4 | 109.491 | 3 / 16 | 445 | 120 | 31.990104 | -25.92 | -12.71 | [打开](03-synthwave-8bit-deepseek/project.mproj.json) |
| [04](04-guofeng-pop-deepseek/run-summary.json) | [渡口春迟](04-guofeng-pop-deepseek/preview.mp3) | 中国风流行 | DeepSeek | 4 | 11 | 146.119 | 6 / 16 | 447 | 80 | 61.741083 | -20.99 | -7.39 | [打开](04-guofeng-pop-deepseek/project.mproj.json) |
| [05](05-jazz-bossa-deepseek/run-summary.json) | [海盐咖啡](05-jazz-bossa-deepseek/preview.mp3) | 爵士 Bossa Nova | DeepSeek | 4 | 8 | 105.750 | 5 / 16 | 744 | 112 | 34.285708 | -22.43 | -10.33 | [打开](05-jazz-bossa-deepseek/project.mproj.json) |
| [06A](06a-epic-orchestral-deepseek/run-summary.json) | [破晓之门](06a-epic-orchestral-deepseek/preview.mp3) | 史诗管弦 | DeepSeek | 4 | 8 | 133.880 | 6 / 16 | 436 | 96 | 58.530083 | -15.83 | -3.30 | [打开](06a-epic-orchestral-deepseek/project.mproj.json) |
| [06B](06b-epic-orchestral-astra/run-summary.json) | [破晓之门](06b-epic-orchestral-astra/preview.mp3) | 史诗管弦 | Astra | 4 | 8 | 125.312 | 6 / 16 | 253 | 96 | 55.325958 | -33.41 | -18.61 | [打开](06b-epic-orchestral-astra/project.mproj.json) |
| [07](07-pop-rock-targeted-edit-deepseek/run-summary.json) | [沿海公路](07-pop-rock-targeted-edit-deepseek/preview.mp3) | 流行摇滚改写 | DeepSeek | 2 | 4 | 64.090 | 4 / 16 | 628 | 120 | 32.0 | -22.42 | -9.22 | [打开](07-pop-rock-targeted-edit-deepseek/project.mproj.json) |
| [08A](08a-end-to-end-mix-deepseek/run-summary.json) | [潮汐来信](08a-end-to-end-mix-deepseek/02_mixed.mp3) | 客观混音 | DeepSeek | 2 | 4 | 87.857 | 8 / 20 | 636 | 108 | 52.536604 | -16.20 | -3.49 | [打开](08a-end-to-end-mix-deepseek/project.mproj.json) |
| [08B](08b-end-to-end-mix-astra/run-summary.json) | [潮汐来信](08b-end-to-end-mix-astra/02_mixed.mp3) | 客观混音 | Astra | 2 | 4 | 64.987 | 8 / 20 | 636 | 108 | 51.734187 | -18.64 | -5.85 | [打开](08b-end-to-end-mix-astra/project.mproj.json) |

模型标识为 `deepseek-flash` 和 `gpt-6.3-astra`，协议均为 `openai-completions`。用时合计入选用户轮，含工具执行。全长为含尾音的源 WAV 秒数。01–06B 采用摘要顶层引擎读数，07 采用改写版 WAV 复测，08 采用下表共同窗口的 MP3 解码值。计量方法与尾音范围影响读数，跨组数值不宜直接排序。

## 从直出到分轮编排

01–03 的入选成品都从空工程开始，一轮直出，没有人工补写。04–06B 均用四轮 Guided，第一轮先提问，工程仍为零轨，后三轮逐步写入声部。

《破晓之门》两次使用相同的四轮提示，均为 96 BPM、16 小节、六轨。06A 用长笛衔接圆号，平均每小节 27.25 个音符，LRA 17.32 LU。06B 以双簧管承担木管声部，平均 15.812 个音符，LRA 16.34 LU。两版输出电平差异较大，比较配器时建议先调平音量。

## 07 · 只重写副歌

对照[改写前试听](07-pop-rock-targeted-edit-deepseek/before.mp3)和[改写后试听](07-pop-rock-targeted-edit-deepseek/preview.mp3)。第 9–16 小节，贝斯从 64 音改为 63 音，音高种类从 9 增至 12。吉他从 128 音增至 192 音，弱拍扫弦从 0 增至 32 次。锁定的主旋律和鼓组均变化 0 字节，区间外零变化。

同一存活引擎内先撤销吉他和贝斯，再重做贝斯和吉他。两次 Undo 后 r24 的业务内容哈希与[原工程](07-pop-rock-targeted-edit-deepseek/before.mproj.json) r19 一致，两次 Redo 后 r26 与改写版 r22 一致。检查排除了修订计数等历史字段，全程未重放。

## 08 · 同一首《潮汐来信》的两次混音

两组共用八轨干声工程、两轮提示和同一份首轮预审计输入。先做全曲混音，再锁定长笛追问。两组编曲均保持不变，追问前后长笛整轨各变化 0 字节，锁定路由未改动。08A 用了 8 个 EQ、4 个压缩、2 个饱和和 6 路发送。08B 用了 8 个 EQ、3 个压缩、1 个饱和、3 个 M/S 宽度处理和 7 路发送。两版均有两个共享返回。

先比较原版和等响版，再听实际混音电平。下表截取解码后的前 2,133,333 帧（48 kHz，44.444437 秒）。相关性为左右声道 Pearson 系数。Mono 将左右声道平均后复制到双声道，差值为折叠后响度减原立体声响度。

| 试听 | LUFS | dBTP | LRA（LU） | 左右相关性 | Mono LUFS | Mono 差（LU） |
|---|---:|---:|---:|---:|---:|---:|
| [08A 原版](08a-end-to-end-mix-deepseek/01_original.mp3) | -15.56 | -1.72 | 5.6 | 0.684112 | -16.45 | -0.89 |
| [08A 混音](08a-end-to-end-mix-deepseek/02_mixed.mp3) | -16.20 | -3.49 | 8.4 | 0.548074 | -17.53 | -1.33 |
| [08A 等响](08a-end-to-end-mix-deepseek/03_loudness_matched.mp3) | -15.56 | -2.82 | 8.5 | 0.548095 | -16.89 | -1.33 |
| [08B 原版](08b-end-to-end-mix-astra/01_original.mp3) | -15.56 | -1.72 | 5.6 | 0.684112 | -16.45 | -0.89 |
| [08B 混音](08b-end-to-end-mix-astra/02_mixed.mp3) | -18.64 | -5.85 | 8.0 | 0.649050 | -19.63 | -0.99 |
| [08B 等响](08b-end-to-end-mix-astra/03_loudness_matched.mp3) | -15.57 | -2.81 | 7.9 | 0.649048 | -16.55 | -0.98 |

08A 增益补偿 +0.64 dB，等响复测差 **0.00 LU**。08B 补偿 +3.08 dB，差 **0.01 LU**。两版均低于 0.2 LU。共同窗口排除了不同长度的效果尾音，试听文件保留完整尾音。

## 两套完整交付

| 成品 | 音频 | 乐谱 | 资料 | 核验 |
|---|---|---|---|---|
| 06A 破晓之门 | [MP3](06a-epic-orchestral-deepseek/delivery/export_320k.mp3) · [M4A](06a-epic-orchestral-deepseek/delivery/export.m4a) | [MusicXML](06a-epic-orchestral-deepseek/delivery/score.musicxml) · [PDF 6 页](06a-epic-orchestral-deepseek/delivery/score.pdf) · [MIDI](06a-epic-orchestral-deepseek/delivery/工程.mid) | [简介](06a-epic-orchestral-deepseek/delivery/歌曲简介.md) · [歌曲信息](06a-epic-orchestral-deepseek/delivery/song-meta.json) · [音源](06a-epic-orchestral-deepseek/delivery/音源依赖.json) | [清单与哈希](06a-epic-orchestral-deepseek/delivery/delivery-manifest.json) |
| 08B 潮汐来信 | [MP3](08b-end-to-end-mix-astra/delivery/export_320k.mp3) · [M4A](08b-end-to-end-mix-astra/delivery/export.m4a) | [MusicXML](08b-end-to-end-mix-astra/delivery/score.musicxml) · [PDF 10 页](08b-end-to-end-mix-astra/delivery/score.pdf) · [MIDI](08b-end-to-end-mix-astra/delivery/工程.mid) | [简介](08b-end-to-end-mix-astra/delivery/歌曲简介.md) · [歌曲信息](08b-end-to-end-mix-astra/delivery/song-meta.json) · [音源](08b-end-to-end-mix-astra/delivery/音源依赖.json) | [清单与哈希](08b-end-to-end-mix-astra/delivery/delivery-manifest.json) |

两次均由隔离的 Electron 主进程调用正式导出链路。四格式均为 48 kHz 立体声。MP3 为 320 kbps，AAC-LC 目标 256 kbps，两版实测平均码率分别为 225.750 和 237.363 kbps。WAV float32 和 FLAC 24-bit 原件仅本地留存。桌面原生 WAV 不写标签，另存 ID3 中文标签副本并核对 PCM 完全一致。其余三格式均直接回读原生中文标签。

MusicXML 3.1 按 1/16 量化，逐声部核验小节编号与时值。独立沙箱禁用脚本打印 A4，逐页提取中文并栅格核验首页。两份简介均取改名后的同一会话修订 r2 全曲主混音。快照持久化修订分别从 25 到 26、从 3 到 4。06A 正式交付取完整 16 小节，比原试听的最后事件边界多 3,000 帧。

每份白名单资料包包含 M4A、MIDI、两种曲谱、简介、音源清单及工程，共七项。复制到新目录后离线重开，按相同拍区间用 release 引擎渲染，WAV 与桌面原件 SHA-256 一致。公开目录仅保留选件与原包清单，原始工程见上表。

## 历史尝试与边界

含历史在内共 20 条尝试记录、108 次 HTTP 请求，状态均为 200，其中 6 次流式回复中断。入选十次合计 60 次请求。重开任务与调整提示均单独计入历史。

- 01、02 各前两次均触发 `input_tokens_exceeded`，调整提示后在新环境第三次完成。01 从 24 小节缩至 16 小节。02 第二次另有一次 `music_inspect` 错误。
- 03 成功轮内有两次 `music_program` 和一次 `music_inspect` 错误。04 第二轮有两次 `music_program` 和一次 `music_revise` 错误，均在该轮内恢复。05、06A、06B 一次完成。
- 07 前两次各有一次 `music_program` 错误及一次输入超限，分别中断在第一、第二轮。原先的续接与历史重放由第三次完整连续运行取代。累计 19 次请求、170.835 秒。
- 08A 首次两次候选因 `invalid_mix_request` 在发送前被拒。第二次两次 `session_mismatch`。第三次追问两次 `locked_scope_violation`，候选均未提交，缺少进一步冲突详情。第四次续接第三次，第五次从头连续完成。累计 12 次请求、300.896 秒。首次混音编码解码后多 18 帧，混音与等响版改用原生 LAME 3.100 后帧数吻合。08B 一次完成。

每个模型在同题下仅各取一个成品，无法推断模型的一般优劣。混音首轮提示只列出七条分轨，保留完整总线计量。全部工程仅使用内置 FluidR3 GM，中国风与管弦音色受通用采样限制。客观响度、动态和相关性也不能替代听感评价。

## 桌面与曲谱图集

截图由隔离桌面加载作品副本采集，编曲对话取原运行末轮节选。顶栏为重开后的会话修订，历史回复保留创作时的编号。

[导出](screenshots/export-dialog-v023.png) · [08B 曲谱首页](screenshots/score-pdf-preview.png) · [曲名与歌曲信息](screenshots/song-meta-and-rename.png) · [深炭调音台](screenshots/theme-dark-mixer.png) · [暖纸钢琴卷帘](screenshots/theme-eyecare-pianoroll.png) · [极简工作台](screenshots/theme-light-workbench.png) · [霓虹合成器](screenshots/theme-neon-synthwave.png) · [离线示例入口](screenshots/welcome-offline-demo.png)
