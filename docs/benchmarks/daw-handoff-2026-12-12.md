# 《敲门》选区交接验收

使用 REAPER 7.86 Linux x86-64。核对官网 SHA-256 后解包运行，使用独立配置目录。取仓库《敲门》工程的第 3–5 小节，分别导出原时间线和一个用于验收变速、变拍的工程副本。两份工程均保持原轨、片段、音符与 CC。 [REAPER 下载及校验值](https://www.reaper.fm/download.php?hashes=1) · [《敲门》工程](../../examples/knock-fate-showcase/project/project.mproj.json)

## 修复前与新增入口

原有「导出 MIDI」是整曲。第 3–5 小节的七份 WAV 分轨各长 6 秒，从选区首点开始。整曲 MIDI 在 REAPER 为约 24 秒，所需区段从 4 秒开始。两种文件直接放到同一原点会错开 4 秒。分轨文件名当时仅有 `Stem-1.wav` 等序号。

新增「导出 DAW 交接包」，将同一工程修订的选区 MIDI 和按序号加轨名的 WAV 放入同一目录，统一从选区首点起算。`交接清单.json` 记录原工程的修订、小节、采样帧范围、采样率及各 WAV 对应的轨名。整曲 MIDI 仍有独立入口。选区 MIDI 写入起始速度和拍号，保留区间内的音符与 CC，裁齐跨界音符，并带上起点前仍生效的 CC 状态。

## 宿主读回

在 REAPER 的第 1 小节导入 MIDI，勾选「Expand MIDI tracks」和「Import MIDI tempo map」。将全部 WAV 放到项目 0 秒处的各自新轨上，使用原速。脚本通过 ReaScript 读回实际导入的轨名、音符、CC11、节拍和媒体位置，然后另存验证工程。 [ReaScript API](https://www.reaper.fm/sdk/reascript/reascripthelp.html)

| 场景 | 导入速度与拍号 | MIDI / WAV 轨数 | MIDI 音符 / CC11 | WAV（48 kHz 帧） | MIDI 与 WAV 尾端差（帧） |
| --- | --- | ---: | ---: | ---: | ---: |
| 原工程 | 120 BPM，4/4 | 7 / 7 | 83 / 13 | 288,000 | 0 |
| 变速变拍副本 | 108 → 96 → 144 BPM，4/4 → 3/4 | 7 / 7 | 69 / 7 | 256,667 | 0.20 |

两组的七个 MIDI 轨名均与原工程一致。七条 WAV 均以 0 秒放置，源偏移为 0、播放速率为 1，组内等长。音高、力度和 CC11 值一致。与从原工程拍位重算的结果相比，音符起止在原工程样本中最大相差 1 个 SMF tick，变速变拍样本为 0。交接包创建分别耗时 492 和 439 ms。从启动 REAPER 到导入并保存验收工程分别耗时 4.72 和 4.21 秒。

两组宿主验收采用离散速度变化。SMF 的线性速度段以离散事件近似。MIDI 音轨在目标宿主需要分配音源。源工程的混音及效果由渲染分轨承载。其他 DAW 和可编辑的插件、路由及混音自动化交接仍待实测。

## 复跑

在 Linux x86-64 上使用 `xvfb-run` 和 `xdotool`。从仓库根目录执行，传入已校验的 REAPER 二进制和新输出目录。脚本使用工程副本，输出导出包、REAPER 验证工程、逐事件读回表和 `metrics.json`。 [交接脚本](../../music_desktop/scripts/benchmark-daw-handoff.mjs)

```sh
cargo build --release --locked --manifest-path music_engine/Cargo.toml
npm --prefix music_desktop run resources
node music_desktop/scripts/benchmark-daw-handoff.mjs /path/to/reaper music_desktop/build/daw-handoff-trial
```
