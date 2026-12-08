# ADR-002｜无界面运行与双音频后端路线

- 状态：`ACCEPTED`
- 决策门：G1 / E00
- 日期：2026-11-27

## 背景

Engine 需要在无 X11/Wayland 的条件下持续编辑、保存、重开、离线渲染，并能在有音频服务时实时试听。Ardour 9.10 的 `luasession` 默认 Dummy，`headless/load_session.cc` 在 Linux 默认 `JACK/Pipewire`；两者不能被混为同一默认入口。

## 实测依据

- `docs/experiments/E00_ardour_source_analysis.md` §1：入口、Lua 绑定、`AudioEngine::set_backend()` 与生命周期。
- §2：Dummy/JACK backend、freewheel、Session export 与 backend 替换边界。
- §3：LV2 扫描/实例化、状态目录、a-fluidsynth Worker 保存恢复。
- `docs/experiments/E00_env_probe.md`：Fedora 43 依赖缺口、PipeWire 1.4.11 active、JACK 开发包缺失。

## 决策（提案）

### 运行形态与语言分工

1. **E01 首个 spike**：使用 `ardour-lua`/`luasession` 做无 GUI 脚本入口，显式选择 `None (Dummy)`，完成建 Session、挂音源、写入最小 MIDI、保存/重开和 SimpleExport 的最小闭环。脚本只作为实验控制面，不冻结公开 API。
2. **E02 首选常驻形态**：转为单写者的外置 C++ 控制适配层（路线 3），负责 `ARDOUR::init`、AudioEngine、Session 线程边界、对象到不透明引用的映射、结构化命令终态和落盘核对。适配层可复用 Lua bootstrap，但不把 Lua 全局对象直接暴露给外部客户端。
3. **Python**：仅做进程外独立客户端、环境探针、音频指标和负例回归；不直接导入 `libardour`，不承担实时音频线程。
4. **Lua**：保留为快速实验/批量脚本和必要的插件/导出调用；当前 `MyEventLoop::run()` 是 TODO，不能作为 E02 的并发终态保证。

### Dummy 与 PipeWire/JACK

- **离线路径**：Dummy backend（内部名 `Dummy`，`is_realtime() == false`）+ Session freewheel。Dummy 提供 Silence 设备和自己的 process thread，适合无声卡自动化和确定性导出。
- **实时路径**：JACK backend（Linux 名称 `JACK/Pipewire`）+ PipeWire JACK 兼容层，提供实时 process callback、transport start/stop 和设备连接。
- **同一 backend 内切换**：离线导出调用 Session export 的 non-realtime/freewheel，不重开 Session；导出完成后退出 freewheel。
- **Dummy ↔ JACK/PipeWire 切换**：不在运行中热替换。先保存并停止/关闭 Session，再 `drop_backend()`、`set_backend()`、`start()`，重新挂载 Session 并核对磁盘状态。若 E01 证明同进程切换不稳定，采用“一次任务一个 backend 进程”的保守模式。
- **GUI 边界**：源码显示 LV2 DSP/状态路径不强制 UI，但根 Waf 仍构建 GUI 子目录。E01 必须用 `DISPLAY`/`WAYLAND_DISPLAY` 未设置的真实构建和运行证明运行期无 GUI；本 ADR 不把该证明提前写成已通过。

## E01 最小端到端垂直切片前置清单

### 不执行安装的依赖清单

由 Fedora 43 Waf 检查项映射的最小候选命令（仅草案）：

```sh
sudo dnf install gcc-c++ python3 pkgconf-pkg-config boost-devel \
  glib2-devel glibmm2.4-devel libsigc++20-devel libxml2-devel \
  libsndfile-devel libcurl-devel libarchive-devel liblo-devel taglib-devel \
  vamp-plugin-sdk-devel rubberband-devel aubio-devel samplerate-devel \
  lv2-devel serd-devel sord-devel sratom-devel lilv-devel suil-devel \
  fftw-devel flac-devel libogg-devel fontconfig-devel \
  alsa-lib-devel jack-audio-connection-kit-devel \
  pipewire-jack-audio-connection-kit-devel readline-devel libltc-devel \
  cairomm-devel pango-devel pangomm-devel
```

默认不用外部 FluidSynth：9.10 根 Waf 包含 `libs/fluidsynth`。若选择 `--use-external-libs`，再加 `fluidsynth-devel`。音源资源单独准备：

```sh
sudo dnf install fluid-soundfont-gm
rpm -ql fluid-soundfont-gm | rg '\\.(sf2|sf3)$'
```

本轮没有执行上述命令。

### 构建命令草案

```sh
cd <workspace>/headless_music_engine/reference/ardour
./waf configure --with-backends=dummy,jack --no-lxvst --no-vst3 --no-lrdf \
  --prefix="$PWD/../../build/ardour-9.10"
./waf build -j"$(nproc)"
```

`--with-backends=dummy,jack` 使用源码支持的 backend 名称；JACK/PipeWire 仍需系统 `jack`/PipeWire JACK 开发包。实际 configure 输出是 E01 的第一道证据，不得用本草案替代。

### 正向验证

在隔离工程目录、无 GUI 环境变量下：

1. `ardour-lua` 启动并显式使用 Dummy；创建 48 kHz Session 和一条 MIDI 轨。
2. 加载内置 `a-fluidsynth.lv2`，绑定 Fedora MIT `fluid-soundfont-gm` 的 SF2；写入至少一个音符/一个小节。
3. 保存、彻底退出、重开；回读音符、轨道、插件和 SF2 状态。
4. 用 `SimpleExport`/Session export 生成 WAV；用独立 Python 客户端检查文件存在、采样率/时长、峰值与非静音。
5. 在 PipeWire/JACK backend 可用时，单独打开同一工程做播放/暂停/停止/定位；记录与 Dummy 的差异。

### 负向与边界验证

- 未打开 Session 时调用写入/导出；应得到明确失败且不产生悬空成功状态。
- SF2 路径不存在、插件缺失或 backend 不可用；应拒绝或显式降级，不能静默写入“可发声”状态。
- 非法 MIDI 音高/力度/时间范围、无效对象引用；应稳定拒绝并保持非目标内容不变。
- 保存中途强退/重复保存/重开；核对 `.ardour` 与插件 `stateN/state.ttl`，区分成功、失败和状态不确定。
- `DISPLAY`、`WAYLAND_DISPLAY` 均为空时重复正向路径；确认运行期没有 GUI 依赖。该项必须由真实构建和独立客户端完成。

## 风险与回退

- PipeWire 服务 active 不代表 JACK backend 已构建；当前 `jack_lsp` 不存在，E01 先保证 Dummy 线，再补实时线。
- LV2 外部插件可能创建 UI 或在非 GUI 线程假设上失败；首个音源固定为内置 a-fluidsynth，sfizz/SFZ/SF3 延后到 E04。
- backend 替换会触发 `Session::engine_halted()` 和端口清理；若同进程切换造成状态不确定，回退到单 backend 进程生命周期。
- E01 未完成真实构建、发声、保存重开和非静音 WAV 证据前，不得把任何能力从 `planned` 晋升。

## G1 人工审批记录（2026-11-27）

- [批准 2] 接受“E01 先用 `ardour-lua`/`luasession` 跑通最小垂直切片 Spike，E02 演进为外置单写者 C++ 控制适配层；当前不 Fork、不修改上游源码”的路线。
- [批准 3] 接受 Dummy 作为无声卡离线自动化默认后端、JACK/PipeWire 作为实时试听后端，后端切换以 Session 保存/停止/重挂载为边界；首个音源采用内置 `a-fluidsynth.lv2` + Fedora MIT `fluid-soundfont-gm`，SF3/SFZ 延后至 E04 实测。
- [批准 4] 仅当 E01/E02 实测证明构建、无 GUI 启动/加载/保存/导出或终态判定存在硬阻塞时，才允许提出最小上游补丁队列；不得直接修改只读 `reference/ardour/`。

审批结论：G1 对 ADR-002 的上述决策全部接受，允许启动 E01；本轮尚未达到补丁触发门槛。
