# E01｜最小端到端垂直切片实验证据

日期：2026-11-27  
状态：`HUMAN_REVIEW`  
基线：Ardour `9.10`，commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`

## 1. 边界与审批

G1 已接受 ADR-001/002。本轮只在 `headless_music_engine/` 内实现外置 C++ 原型；`reference/ardour/` 作为只读源码，仅复制到 `build/ardour-src-9.10/` 构建。未修改上游源码、未建立 Fork、未使用容器。`reference/ardour` 最终 `git status` 保持干净。

## 2. 原生构建

依赖补装使用 Fedora 原生命令（JACK 仅使用 PipeWire 兼容开发包）：

```bash
sudo dnf install -y boost-devel glibmm2.4-devel libsigc++20-devel libsndfile-devel \
  libcurl-devel libarchive-devel liblo-devel taglib-devel vamp-plugin-sdk-devel \
  rubberband-devel aubio-devel libsamplerate-devel lv2-devel serd-devel sord-devel \
  sratom-devel lilv-devel suil-devel fftw-devel flac-devel libogg-devel alsa-lib-devel \
  pipewire-jack-audio-connection-kit-devel libltc-devel cairomm-devel pangomm-devel \
  fluid-soundfont-gm libjpeg-turbo-devel libusb1-devel
```

隔离构建与安装：

```bash
cd <workspace>/headless_music_engine
./scripts/check_env.sh
./scripts/build.sh
```

等价的关键配置为：

```bash
env -u DISPLAY -u WAYLAND_DISPLAY ./waf configure \
  --with-backends=dummy,jack --no-lxvst --no-vst3 --no-lrdf \
  --prefix="$PWD/build/ardour-9.10"
env -u DISPLAY -u WAYLAND_DISPLAY ./waf build -j8
env -u DISPLAY -u WAYLAND_DISPLAY ./waf install
env -u DISPLAY -u WAYLAND_DISPLAY ./scripts/build_controller.sh
```

实测：`1852/1852`，`'build' finished successfully (7m22.587s)`；安装产物含 `ardour9-lua`、`libardour-9.10.0`、Dummy/JACK backend、`LV2/a-fluidsynth.lv2`。

无 GUI Lua 入口冒烟：`env -u DISPLAY -u WAYLAND_DISPLAY .../bin/ardour9-lua --version` 返回 `ardour-lua version 9.10.0`。垂直切片的 Session/MIDI/插件操作由本目录的外置 C++ 控制器完成，便于把保存、重开、导出终态作为进程退出码和独立客户端可观测结果；E02 再将其收敛为单写者控制面。

## 3. 运行与复现

所有运行均显式清空 `DISPLAY`、`WAYLAND_DISPLAY`，并设置安装前缀的运行时路径：

```bash
cd <workspace>/headless_music_engine
run="$PWD/build/e01-run-final2"
prefix="$PWD/build/ardour-9.10"; lib="$prefix/lib/ardour9"
runtime=(env -u DISPLAY -u WAYLAND_DISPLAY
  ARDOUR_DATA_PATH="$prefix/share/ardour9" ARDOUR_CONFIG_PATH="$prefix/etc"
  ARDOUR_DLL_PATH="$lib" LV2_PATH="$lib/LV2" VAMP_PATH="$lib/vamp"
  E01_ARDOUR_LOCALE="$prefix/share/ardour9/locale"
  LD_LIBRARY_PATH="$lib:${LD_LIBRARY_PATH:-}")
"${runtime[@]}" ./build/e01_slice create "$run" /usr/share/soundfonts/FluidR3_GM.sf2
"${runtime[@]}" ./build/e01_slice verify "$run"
"${runtime[@]}" ./build/e01_slice export "$run" "$run/export.wav"
```

`tests/e01_client.py` 是独立黑盒客户端，只调用 `build/e01_slice`，并重新执行 verify/export 及负例：

```bash
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e01_client.py
```

## 4. 真实回读与音频数据

保存后进程退出，第二个进程真实重开工程，输出：

```text
READBACK tracks=1 regions=1 notes=8 plugin=urn:ardour:a-fluidsynth
```

磁盘证据：`build/e01-run-final2/e01_slice.ardour`、`plugins/204/state1/state.ttl`；插件状态包含 `urn:ardour:a-fluidsynth:sf2file`，值为 `FluidR3_GM.sf2`。音符为 8 个确定的 MIDI 音高 `[60,64,67,72,67,64,60,55]`，每个 1 beat，力度 104。

独立 Python 量化结果（16-bit PCM、双声道）：

```json
{"channels": 2, "sample_rate": 48000, "frames": 192000,
 "duration_s": 4.0, "peak": 0.14532470703125,
 "rms": 0.031191868750241356, "clipped_samples": 0,
 "nonzero_samples": 383844}
```

WAV SHA-256：`f197ce35234e980419163ac3aa0b77bca50a75d6a7002b46a56e08eca6a3470e`。

## 5. 独立客户端负例

三项均稳定拒绝：

```text
missing_session: E01_ERROR=session_missing
missing_sf2:    E01_ERROR=sf2_missing
invalid_midi:   E01_ERROR=invalid_midi
```

缺失工程路径在外置入口前置校验阶段拒绝，未进入 Ardour 的慢路径；缺失 SF2 同样在创建前置校验阶段拒绝，越界音高 128 被参数校验拒绝。

## 6. 限制、风险与补丁门槛

- 构建期仍包含 Ardour GUI 子树，但运行期清空两个 GUI 环境变量后，创建、保存、重开与导出均成功；未触发“硬依赖 GUI”补丁门槛。
- `a-fluidsynth` 的 SF2 属性由 LV2 worker 异步应用，原型在保存前等待 500 ms；E02 需要改为可观测的 worker/保存终态。
- 原始 E01 verify 曾在 Session 删除时打印多条 `SessionHandleRef exists across session deletion!`；E02 在 `src/e01_slice.cc` 补齐 Route/Plugin/Region/Playlist 句柄释放后，当前 E01 回归已不再出现该诊断。
- `SimpleExport` 需要 `VAMP_PATH` 才能加载 loudness reader；原型显式设置该路径。使用 session-rate WAV preset 和 0.5 轨道增益得到无削波结果。
- Dummy/JACK 两种 backend 均编译成功；本轮未在真实 JACK/PipeWire 设备上做独立试听（E00 记录 `jack_lsp` 不可用），不宣称实时试听已验收。
- 构建错误、无 GUI 启动/加载/保存/导出阻塞、终态不可判定三类补丁触发条件均未满足；ADR-001/002 保持 `ACCEPTED`，不建立 patch queue。
