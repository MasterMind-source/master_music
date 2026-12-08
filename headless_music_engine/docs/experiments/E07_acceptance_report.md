# E07 长程稳定性与完整音乐作品验收

日期：2026-11-28  
宿主：Fedora 原生环境；Ardour 9.10 commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`。  
执行边界：`env -u DISPLAY -u WAYLAND_DISPLAY`；独立客户端只导入 [`examples/reference_client.py`](../../examples/reference_client.py)，不读取 Ardour XML 或 `.headless_*` 私有文件。

可复现命令：

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_engine.sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/acceptance/e07_one_minute_piece.py --binary build/headless_engine
```

自动化原始证据：`build/e07_acceptance/e07_technical_evidence.json`（生成目录整体被 Git 忽略）。

## 1. 自动化技术验收指标

### 1.1 作品与公开能力路径

- 120 BPM、4/4、32 小节、128 拍；导出范围为 3,072,000 samples，即 64.000000 秒。
- 6 条轨道：Piano、Strings、Bass、Drums、Synth、Audio 1（Ardour 对 Audio 名称自动加序号，稳定 `track_id` 未漂移）。
- 音源机制：`sf2.fluidr3_gm`（GM Piano/String Ensemble/Acoustic Bass/Synth Drum）、`lv2.reasonablesynth`（副旋律）和 caller-owned WAV 音频素材（MIT、GPL-2.0-or-later、caller-owned）。
- 连续修订：Strings 第 9–16 小节范围替换并逐音符检查非目标小节/其他轨道；Piano `gm.piano → gm.string_ensemble` 导出字节差异 `7,066,090`；6 轨音量/声像分离并在 Piano 挂接 `reverb`、`room_size=0.72`。

### 1.2 成品与分轨 WAV

所有文件均为立体声、48,000 Hz、16-bit、3,072,000 frames、64.000000 秒，`clipped_samples=0`。

| 文件（本地绝对路径） | Peak dBFS | RMS dBFS | 削波数 |
|---|---:|---:|---:|
| `<workspace>/headless_music_engine/build/e07_acceptance/e07_final_mix.wav` | -10.940 | -27.398 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_piano.wav` | -27.587 | -52.563 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_strings.wav` | -21.500 | -38.341 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_bass.wav` | -20.869 | -31.592 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_drums.wav` | -14.591 | -30.207 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_synth.wav` | -35.693 | -47.056 | 0 |
| `<workspace>/headless_music_engine/build/e07_acceptance/stem_audio.wav` | -38.713 | -46.715 | 0 |

标准 MIDI：`<workspace>/headless_music_engine/build/e07_acceptance/e07_final.mid`（SMF 导出）。

### 1.3 两次硬重启全量 Diff

- 第 1 次：保存 → 进程退出 → 新进程 `open`；BPM/拍号、6 条轨、稳定 `track_id`、全部 MIDI 音符、音源/预设、混音、效果器全量公开状态 Diff：`[]`。
- 第 2 次：保存 → 进程退出 → 新进程 `open`；同一组字段 Diff：`[]`。
- 第二次恢复后继续修改 Piano 第 25–32 小节尾声并保存，再执行最终导出。

### 1.4 JACK/PipeWire 即时试听

使用显式 `HME_AUDIO_BACKEND=jack` 打开已保存工程：播放位置递增 `[9216, 21504, 33792, 45056, 57344, 69632, 81920, 93184, 105472, 117760]`；seek 回读位置 `117760`；Loop `0..24000` 样本回读并实际回绕，观测位置 `[3072, 9216, 14336, 20480, 1600, 7744, 13888, 19008, 1152, 7296, 12416, 18560]`；随后关闭 Loop、停止并优雅退出。Dummy 后端的实时播放拒绝仍返回 `realtime_backend_unavailable`。

### 1.5 故障注入与恢复

| 注入项 | 结果 |
|---|---|
| 非法音高、空范围、缺失音源、非法预设 | `PASS`；结构化错误稳定返回，公开状态与注入前一致 |
| 双引擎并发打开同一工程 | `PASS`；第二进程返回 `ENGINE_BUSY`，锁可释放 |
| 写入间隔 `SIGKILL` 后重开 | `PASS`；`recovered=true`，工程可读，轨道集合完整，无僵尸进程 |
| 进程 stderr `SessionHandleRef` 审计 | `PASS`；0 条告警 |

发现并修复的真实引擎稳定性 Bug：无。首次运行中发现的是验收脚本把默认首轨名误当作 `Piano` 的客户端索引错误，已改为通过公开 `track_rename` 修正；未改变引擎实现，也未覆盖首轮失败证据。

## 2. 音乐结构与人工试听留白区

作品按 A（1–8 小节）–B（9–16 小节）–A'（17–24 小节）–尾声（25–32 小节）编排：钢琴和弦分解、弦乐长音、低音四分音符、合成鼓律动、Reasonable Synth 上行/回落副旋律与低电平音频 Pad 共同覆盖全曲。该段落与配器描述来自脚本生成规则，不代表人工听感评价。

```text
HUMAN_LISTENING_COMPLETED=NO
人工试听反馈：
（留白，交由人工直接试听上述成品 WAV 与分轨后填写。）
```

## 3. 结论

自动化技术验收达到 E07 要求；`HUMAN_LISTENING_COMPLETED=NO` 明确保留人工听感空白。E07 技术验收已获批准并进入 E08，E08 交接完成后再次停在 `HUMAN_REVIEW`，等待根级 R02 联调协调；本报告不宣称人工试听或跨项目联调已完成。
