# E05 播放、即时试听、混音与导出实测

日期：2026-11-28。验证入口：`env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e05_client.py --binary build/headless_engine`。

## 结果

独立客户端在真实 Ardour 9.10 工程上完成创建、混音读回、保存/关闭/重开、导出与后端控制。Dummy 后端拒绝实时试听并保持离线导出可用；显式 `HME_AUDIO_BACKEND=jack` 启动后 PipeWire/JACK 控制面可用。后端不在 Session 运行期间热替换。

## 混音量化

| 操作 | 实测值 | 结论 |
|---|---:|---|
| 基线 WAV RMS L/R | 1048.85 / 994.68 | 48 kHz、2 ch、192000 frames |
| 轨道从 -6.0206 dB 调到 -12 dB，RMS 比 | 0.50199 | 符合 0.5 倍幅度预期 |
| Pan=-1，RMS L/R | 1047.43 / 1.44 | 左侧能量集中 |
| Pan=+1，RMS L/R | 1.45 / 995.62 | 右侧能量集中，左右反转 |
| Mute 后 RMS L/R | 1.45 / 1.45 | 对应轨道不再贡献电平 |
| 混响激活/旁路字节差异 | 621057 bytes | 激活态与旁路态可量化区分 |

`mix_get`/`inspect` 以 dB（-120..+6）、Pan（-1..+1）、mute、solo 返回；主总线使用 `master`/`master_bus`，路由查询返回 Master 目标。效果器使用逻辑 `reverb`/`eq`/`compressor` ID 和 `room_size` 等语义参数，未暴露端口号或宿主绝对路径。

## 导出与 MIDI

- 整曲 WAV：192000 frames；范围 WAV（24000..72000 samples）：48000 frames；分轨 WAV：192000 frames。分轨导出采用目标音轨 solo 后渲染并恢复原状态。
- MIDI 标准 MThd/MTrk，PPQN=1920；独立解析得到 8 个音符，音高集合包含 60，首个排序事件 `(55, 13440, 1920, 104)`。
- 混音与效果器保存后彻底关闭进程、重开，`gain_db=-6.0206`、`pan=0`、混响旁路和 `room_size` 均一致读回。

## PipeWire/JACK 试听日志

在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下，使用显式 `HME_AUDIO_BACKEND=jack` 启动：`ping` 报告 `backend=JACK/Pipewire`、`dummy_backend_available=false`；连接 Master 输出到 PipeWire/JACK 物理播放端口并运行事件泵后，`play` 后 0.3–0.8 s 内播放头真实递增：`[30720, 36864, 43008, 48128, 54272]`（48 kHz）。`pause` 后两次读回均为 `54272`，`seek(12000)` 实测 `12000`；设置真实 Auto Loop `0..24000` 后 `inspect.transport` 回读 `loop_enabled=true`、边界 `0/24000`，位置样本为 `[6144, 10240, 15360, 20480, 576, 5696, 10816, 15936, 20032, 1152, 6272, 10368]`，确认跨边界回绕。默认 Dummy 的 `play` 返回 `realtime_backend_unavailable`。

隔离 `XDG_RUNTIME_DIR`（无 PipeWire/JACK 服务）时，入口预检在客户端超时前终止：进程返回 `rc=2`，stderr 为 `E03_FATAL=realtime_backend_unavailable`；同一构建下 Dummy 离线导出仍通过。

## 播放中编辑安全边界

| 操作 | 实测策略 |
|---|---|
| 音量、声像、静音、独奏 | `mix_set` 在播放请求状态拒绝 `edit_while_playing` |
| MIDI 音符修改 | `midi_edit`/批量/范围替换拒绝 `edit_while_playing` |
| 乐器/效果器切换 | E04 音源绑定和 E05 效果器挂接、参数、移除拒绝 `edit_while_playing` |
| 保存 | `save` 拒绝 `edit_while_playing`，停止后再保存 |
| 导出 | 播放请求状态拒绝离线导出，避免实时/离线并发 |

实现采用“显式后端启动 + 播放中拒绝写操作”的安全边界，没有宣称硬实时热修改能力。
