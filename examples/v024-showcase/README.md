# 十首作品，十份可编辑工程

从[一轨钢琴](t06/final.mp3)到[十二轨管弦乐](t07/final.mp3)，以下十首作品均在 Master Music v0.2.4 桌面端使用 `deepseek-flash` 创作。想听同一份乐谱如何通过混音改变空间层次，可以先对比《山谷木屋》的[干声](t10/pre_mix.mp3)与[混音](t10/post_mix.mp3)。

[作品参数](#作品参数) · [版本对照](#版本对照) · [说明与边界](#说明与边界) · [操作手册](../../docs/USER_MANUAL.md)

## 作品索引

点击曲名试听成品 MP3。下载工程时保留文件名 `project.mproj.json` 并每首单独放在一个目录，在桌面端点「打开工程」选择该目录，确认随包 FluidR3 GM 绑定后选择「全曲范围」重新渲染即可。对话记录包含用户输入与可见回复节选，各项数值以参数表为准。

| 成品 MP3 | 风格与交互 | 用户原话与对话记录 | 工程与桌面截图 |
| --- | --- | --- | --- |
| [01 破晓冲刺](t01/final.mp3) | 流行摇滚纯器乐 · 自由直写 direct | [“桥段稍微收一下再推上最后高潮”](t01/conversation.json) | [工程](t01/project.mproj.json) · [编曲](t01/screenshots/arrange.png) · [调音台](t01/screenshots/mixer.png) |
| [02 都市霓虹](t02/final.mp3) | 复古都市电子乐 · 引导追问 guided | [“编制精炼点别堆太多乐器”](t02/conversation.json) | [工程](t02/project.mproj.json) · [编曲](t02/screenshots/arrange.png) · [调音台](t02/screenshots/mixer.png) |
| [03 晴空单车](t03/final.mp3) | 原声室内流行 · 蓝图 7/11 项 | [“清脆原声木吉他与长笛交替”](t03/conversation.json) | [工程](t03/project.mproj.json) · [编曲](t03/screenshots/arrange.png) · [调音台](t03/screenshots/mixer.png) |
| [04 雨后晴空](t04/turn3_run3.mp3) | 轻快器乐 · 直写＋两轮口语精修 | [“给伴奏和主旋律加上自然的强弱呼吸和微律动”](t04/conversation.json) | [工程](t04/project.mproj.json) · [编曲](t04/screenshots/arrange.png) · [调音台](t04/screenshots/mixer.png) |
| [05 长安月下](t05/final.mp3) | 新国风纯器乐 · 自由直写 direct | [“只留笛声和几粒拨弦”](t05/conversation.json) | [工程](t05/project.mproj.json) · [编曲](t05/screenshots/arrange.png) · [调音台](t05/screenshots/mixer.png) |
| [06 冬夜前奏曲](t06/final.mp3) | 浪漫派钢琴独奏 · 蓝图 11/11 项 | [“只用一轨钢琴，双手同轨”](t06/conversation.json) | [工程](t06/project.mproj.json) · [编曲](t06/screenshots/arrange.png) · [卷帘](t06/screenshots/piano.png) |
| [07 星港启航](t07/final.mp3) | 科幻管弦电影配乐 · 引导追问 guided | [“高潮前绷紧一点，舰队冲出去时再放开”](t07/conversation.json) | [工程](t07/project.mproj.json) · [编曲](t07/screenshots/arrange.png) · [调音台](t07/screenshots/mixer.png) |
| [08 午后林荫道](t08/final.mp3) | 轻爵士室内三重奏 / Bossa Nova · 自由直写 direct | [“电钢琴唱一句，吉他接半句”](t08/conversation.json) | [工程](t08/project.mproj.json) · [编曲](t08/screenshots/arrange.png) · [调音台](t08/screenshots/mixer.png) |
| [09 霓虹午夜疾驰](t09/turn2.mp3) | 电子舞曲 / Synthwave · 直写＋口语精修 | [“突然留半拍空，再一起落下来”](t09/conversation.json) | [工程](t09/project.mproj.json) · [编曲](t09/screenshots/arrange.png) · [调音台](t09/screenshots/mixer.png) |
| [10 山谷木屋](t10/post_mix.mp3) | 原声民谣室内乐 · 直写＋聊天 AI 混音 | [“只动混音”](t10/conversation.json) | [工程](t10/project.mproj.json) · [编曲](t10/screenshots/arrange.png) · [调音台](t10/screenshots/mixer.png) |

## 作品参数

| 曲目 | BPM | 轨 | 音符 | Prompt Cache | 耗时 s | 音频 s | LUFS | 真峰 dBTP | 全曲 LRA (LU) | 主体 LRA (LU) | 主体小节 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 01 破晓冲刺 | 128 | 7 | 3282 | 94.242% | 147.805 | 137.459 | -16.45 | -2.58 | 11.0 | 7.8 | 9–61 |
| 02 都市霓虹 | 106 | 4 | 1423 | 97.119% | 68.790 | 83.704 | -18.43 | -1.71 | 9.2 | 1.8 | 5–28 |
| 03 晴空单车 | 102 | 5 | 1921 | 98.170% | 267.591 | 144.626 | -16.21 | -1.42 | 7.4 | 5.6 | 8–50 |
| 04 雨后晴空 | 111 | 6 | 860 | 89.671% | 327.428 | 80.504 | -15.17 | -1.58 | 19.3 | 20.1 | 5–28 |
| 05 长安月下 | 100 | 8 | 2088 | 94.659% | 278.350 | 213.726 | -18.17 | -2.25 | 22.4 | 21.2 | 11–74 |
| 06 冬夜前奏曲 | 72 | 1 | 386 | 98.606% | 112.946 | 98.271 | -25.44 | -6.61 | 14.3 | 13.2 | 5–32 |
| 07 星港启航 | 72 | 12 | 1495 | 98.245% | 178.022 | 145.455 | -18.05 | -2.85 | 23.7 | 14.2 | 6–35 |
| 08 午后林荫道 | 116 | 3 | 786 | 98.394% | 182.895 | 74.293 | -20.05 | -6.49 | 3.5 | 3.3 | 5–28 |
| 09 霓虹午夜疾驰 | 124 | 5 | 2436 | 88.107% | 219.900 | 90.838 | -14.93 | -4.00 | 5.8 | 5.1 | 6–35 |
| 10 山谷木屋 | 88 | 7 | 930 | 95.975% | 307.441 | 96.475 | -19.93 | -7.11 | 6.4 | 6.4 | 5–29 |

[逐轮指标与测量方法](all_10_metrics.json) · [MP3 校验与解码参数](mp3_verification.json)

- **耗时与缓存**　耗时为入选对话各轮从提交到完成的秒数之和，不含手工操作与单独导出；缓存命中率为各轮缓存读取 token 总和除以输入 token 总和。蓝图通过自由直写提交，03 填写 7 项，06 填满 11 项。
- **响度与编码**　表中数据基于含自然尾音的桌面原始 WAV（EBU R128 计量），十首交付版均为零削波样本。展示音频统一提供 48 kHz 双声道、256 kbps CBR MP3，不额外调整增益。
- **主体窗口**　按末音确定总小节数，首尾各去掉总小节数的 1/8（向下取整），用以区分前奏/尾声淡出与主干段落的动态起伏。

## 版本对照

三组对照均保留原始交付电平，后版直接复用成品。比较听感偏好时，建议先适当降低较响一版的音量以匹配响度。

| 曲目 | 改前 | 改后 | 对照重点 |
| --- | --- | --- | --- |
| 04 雨后晴空 | [首轮](t04/turn1.mp3) | [第三轮](t04/turn3_run3.mp3) | 104 → 111 BPM，主歌减配后再听长笛进入副歌与微律动变化 |
| 09 霓虹午夜疾驰 | [首轮](t09/turn1.mp3) · [原工程](t09/turn1/project.mproj.json) | [第二轮](t09/turn2.mp3) | 两次 Drop 前半拍留空，比较落点、合成器声场宽度与[低频处理](t09/mixer_diff.json) |
| 10 山谷木屋 | [干声](t10/pre_mix.mp3) · [原工程](t10/pre_mix/project.mproj.json) | [聊天混音](t10/post_mix.mp3) | 单簧管居中、吉他与钢琴分列两侧，对照[混音差异](t10/mixer_diff.json)的逐轨发送 |

![《山谷木屋》完成聊天混音后的调音台](t10/screenshots/mixer.png)

## 说明与边界

**听审范围**：01–04 已完成人工试听；05–10 已完成自动响度/谱面计量与桌面重开核验，尚未作人工听感验收。重开已保存的 `.mproj.json` 可复现相同声音；重新向模型发送相同提示词会生成不同编曲。

- **04 雨后晴空**　在两轮口语精修后执行六轨人性化处理，微时移零丢音；总音符数从首轮 899 降至终版 860，源于用户主动要求主歌减配。
- **05 长安月下**　竹笛、古筝、琵琶声部由随包 FluidR3 GM 通用音色近似模拟，可在桌面端替换为专业民乐 SF2/SFZ 音源。
- **07 星港启航**　12 轨管弦高潮的原始自动导出真峰值达到 **+3.65 dBTP**；交付版仅在调音台将 Master 推子拉低至 **−6.5 dB** 后重新导出，终版真峰为 **−2.85 dBTP**、零削波。
- **10 山谷木屋**　独立 AI 混音弹窗两次候选因校验未通过被原子拒交，[原混音](t10/pre_mixer.json)与[拒交后快照](t10/after_rejection_mixer.json)工程一致、零损坏；随后在同一对话中用一轮自然聊天完成七轨 EQ、压缩、声像与共享 `cabin_hall` 混响发送，[混音后快照](t10/post_mixer.json)重开一致，全部 930 个音符逐音不变。
