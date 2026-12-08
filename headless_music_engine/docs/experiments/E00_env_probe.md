# E00｜Fedora 43 原生构建与运行环境探针

- 实验日期：2026-11-27（Asia/Shanghai）
- Ardour 基线：9.10 / `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`
- 原则：只读探查；没有执行 `dnf install`，没有修改 PipeWire/JACK 配置，也没有运行构建。

## 宿主与工具实际输出

执行：

```sh
cat /etc/os-release
uname -a
gcc --version | head -2
g++ --version | head -2
clang --version | head -2
python3 --version
pkg-config --version
dnf --version | head -2
git --version
headless_music_engine/reference/ardour/waf --version
```

关键输出：

```text
NAME="Fedora Linux"
VERSION="43 (Workstation Edition)"
VERSION_ID=43
Linux fedora 6.19.12-200.fc43.x86_64 ... x86_64
 gcc (GCC) 15.2.1 20260123 (Red Hat 15.2.1-7)
 clang version 21.1.8 (Fedora 21.1.8-4.fc43)
Python 3.14.5
2.3.0
dnf5 version 5.2.18.0
git version 2.53.0
waf 2.0.26 (0fb985ce1932c6f3e7533f435e4ee209d673776e)
```

系统中没有名为 `waf` 的 PATH 命令，但 Ardour 仓库自带可执行 `./waf`；E01 应使用仓库内版本。

## `pkg-config` 与 RPM 已安装状态

探针命令：

```sh
for p in glib-2.0 glibmm-2.4 gtk+-2.0 gtkmm-2.4 lilv-0 serd-0 sord-0 sratom-0 suil-0 aubio vamp vamp-hostsdk sndfile fftw3f jack pipewire-0.3 libpipewire-0.3 libpulse alsa fluidsynth sfizz; do
  if pkg-config --exists "$p"; then printf '%-25s yes ' "$p"; pkg-config --modversion "$p"; else printf '%-25s no\\n' "$p"; fi
done
rpm -q waf pkgconf-pkg-config glibmm24-devel gtkmm24-devel lilv-devel serd-devel sord-devel sratom-devel suil-devel aubio-devel vamp-devel libsndfile-devel fftw-devel jack-audio-connection-kit-devel pipewire-jack-audio-connection-kit-devel pipewire-devel alsa-lib-devel fluidsynth fluidsynth-libs sfizz
```

实际结果（版本为实际 `pkg-config` 输出）：

| 检查项 | 结果 |
|---|---|
| `glib-2.0` | 已安装，2.86.5 |
| `libpulse` | 已安装，17.0 |
| `fontconfig`/`x11`/`pangoft2`/`pangocairo`/`libxml-2.0` | 已安装（本轮单独补探） |
| `glibmm-2.4`、`giomm-2.4`、`sndfile`、`libcurl`、`libarchive`、`liblo`、`taglib`、`vamp-sdk`、`vamp-hostsdk`、`rubberband`、`alsa`、`fftw3f`、`flac`、`ogg`、`aubio`、`samplerate`、`sigc++-2.0`、`lv2`、`serd-0`、`sord-0`、`sratom-0`、`lilv-0`、`cairomm-1.0`、`ltc`、`fluidsynth` | 未找到 |
| `pipewire-0.3`/`libpipewire-0.3` | `pkg-config` 名称未找到；运行时服务存在，见下文 |
| `sfizz` | 未找到 |
| RPM `pkgconf-pkg-config` | 已安装 2.3.0-3.fc43 |
| 其余列出的 `*-devel`、`fluidsynth`、`sfizz` | 未安装 |

Ardour 9.10 的实际 Waf 检查项来自：

- 根 `wscript:1167-1194`：Boost >=1.68、ALSA、GLib/GThread、Glibmm、sndfile、GioMM、curl、archive、liblo、taglib、Vamp SDK/host SDK、Rubber Band。
- `libs/ardour/wscript:300-330`：aubio、libxml、samplerate、sigc++、LV2、Serd、Sord、Sratom、Lilv。
- `gtk2_ardour/wscript:506-515`：fftw3f、flac、gthread、ogg、fontconfig，X11/PangoFT2 为可选检查。
- `libs/canvas/wscript:66-67`、`libs/widgets/wscript:54-55`、`libs/waveview/wscript:28`：cairomm、pangocairo、sigc++、fftw3f 等。

## Fedora 仓库可用候选（只读 `dnf repoquery`）

探针命令：

```sh
dnf -q repoquery --available --latest-limit=1 \
  --qf '%{name} %{evr} %{arch}' \
  glibmm2.4-devel gtkmm2.4-devel lilv-devel serd-devel sord-devel \
  sratom-devel suil-devel aubio-devel vamp-plugin-sdk-devel \
  libsndfile-devel fftw-devel jack-audio-connection-kit-devel \
  pipewire-jack-audio-connection-kit-devel pipewire-devel alsa-lib-devel \
  fluidsynth fluidsynth-devel liblo-devel libarchive-devel taglib-devel \
  rubberband-devel libcurl-devel libusb1-devel readline-devel boost-devel \
  libltc-devel cairomm-devel pango-devel pangomm-devel
```

仓库实际返回的 x86_64 候选（版本取探针当天的 latest）：

```text
glibmm2.4-devel 2.66.10-1.fc43
gtkmm2.4-devel 2.24.5-23.fc43
lilv-devel 0.26.4-1.fc43
serd-devel 0.32.8-1.fc43
sord-devel 0.16.22-1.fc43
sratom-devel 0.6.22-1.fc43
suil-devel 0.10.20-4.fc43
aubio-devel 0.4.9-30.fc43
vamp-plugin-sdk-devel 2.10-3.fc42
libsndfile-devel 1.2.2-10.fc43
fftw-devel 3.3.10-16.fc43
jack-audio-connection-kit-devel 1.9.22-10.fc43
pipewire-jack-audio-connection-kit-devel 1.4.11-1.fc43
pipewire-devel 1.4.11-1.fc43
alsa-lib-devel 1.2.16.1-1.fc43
fluidsynth 2.6.1-1.fc43
fluidsynth-devel 2.6.1-1.fc43
liblo-devel 0.32-5.fc43
libarchive-devel 3.8.4-1.fc43
taglib-devel 1.13.1-6.fc43
rubberband-devel 4.0.0-4.fc43
libcurl-devel 8.15.0-12.fc43
libusb1-devel 1.0.30-1.fc43
readline-devel 8.3-2.fc43
boost-devel 1.83.0-17.fc43
libltc-devel 1.3.2-9.fc43
cairomm-devel 1.14.6-1.fc43
```

`sfizz` 没有从已启用 Fedora 43/RPM Fusion 查询到候选；不能把它列为 E01 的已可用音源。

音源候选探针：

```sh
dnf -q repoquery --available --latest-limit=1 \
  --qf '%{name} %{evr} %{arch} license=%{license} url=%{url}' \
  fluidsynth fluid-soundfont-gm lv2-mdaEPiano
```

实际结果包含：

```text
fluidsynth 2.6.1-1.fc43 x86_64 license=LGPL-2.1-or-later
fluid-soundfont-gm 3.1-35.fc43 noarch license=MIT
lv2-mdaEPiano 0-0.33.git9db45842.fc43 x86_64 license=GPL-3.0-or-later
```

优先候选是 Fedora 的 `fluid-soundfont-gm`（MIT）配合 Ardour 内置 GPL `a-fluidsynth.lv2`；`lv2-mdaEPiano` 可作为第二个 LV2 负例/候选，须在 E01 实际加载前确认其打包文件路径和发声。

## PipeWire / JACK 运行时现状

探针命令：

```sh
systemctl --user is-active pipewire pipewire-pulse wireplumber
pw-cli info 0
pactl info
jack_lsp
```

实际输出摘要：

```text
active
active
active
PipeWire:Interface:Core/4 ... version: "1.4.11"
Default Sample Specification: float32le 2ch 48000Hz
Server Name: PulseAudio (on PipeWire 1.4.11)
/usr/bin/bash: jack_lsp: command not found
```

结论：PipeWire、pipewire-pulse、WirePlumber 都 active，PipeWire JACK 兼容开发包尚未安装，原生 `jack_lsp` 客户端也不存在。运行时服务存在不等于 Ardour JACK backend 已构建可用。

## Fedora 依赖分层与最小安装命令草案（不执行）

源码没有 `--no-gui` 选项；根 `wscript:403-407` 总是递归 `gtk2_ardour`、`headless`、`luasession`、`session_utils`。因此即使目标是 headless，当前上游 Waf 仍会构建 GUI 相关子目录；只能把 X11/Pango 的运行时使用与构建期依赖分开，不能从源码断言 GUI 依赖可完全裁剪。

**Headless/核心与 Dummy/JACK 所需的候选包（由 Waf 检查项映射，仍须 E01 构建验证）：**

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

- `fluidsynth`/`fluidsynth-devel` 默认由仓库内 `libs/fluidsynth` 提供；只有选择 `--use-external-libs` 才需要 Fedora 外部包。`libusb1-devel`、`lrdf-devel`、`cppunit`、X11/PangoFT2 等按配置/测试选项再补。
- `gtkmm2.4-devel` 在 Fedora 有候选，但 9.10 根构建使用仓库内 `libs/tk/*`/YTK；是否仍被本机配置间接需要，交给 E01 `./waf configure` 的真实输出，不在 E00 擅自安装。
- 音源测试资源（不属于构建依赖）可单独准备：

  ```sh
  sudo dnf install fluid-soundfont-gm
  rpm -ql fluid-soundfont-gm | rg '\\.(sf2|sf3)$'
  ```

  以上命令只写入 E01 前置清单，本轮未执行。

## 当前探针结论

1. Fedora 43/GCC 15/Clang 21 与 PipeWire 1.4.11 的版本信息已记录，但 Ardour 尚未配置或编译，兼容性仍是待 E01 实测项。
2. 运行时已有 PipeWire，但 JACK backend 的开发包和客户端缺失；Dummy backend 不依赖声卡，适合作为 E01 首个离线路径。
3. 许可清晰的第一音源候选为 MIT `fluid-soundfont-gm` + Ardour 内置 `a-fluidsynth.lv2`。sfizz、SFZ、SF3 不应在 E00 记为已可用。
4. 没有安装任何系统包，也没有修改音频守护进程配置。
