# E00｜Ardour 源码基线

- 实验日期：2026-11-27（Asia/Shanghai）
- 工作区：`<workspace>/`
- 参考目录：`headless_music_engine/reference/ardour/`
- 获取命令：

  ```sh
  git clone --depth 1 --branch 9.10 https://github.com/Ardour/ardour.git headless_music_engine/reference/ardour
  git -C headless_music_engine/reference/ardour fetch --depth 1 origin refs/tags/9.10:refs/tags/9.10
  git -C headless_music_engine/reference/ardour checkout --detach 9.10
  ```

## 可复现身份

| 项目 | 实际结果 |
|---|---|
| 官方仓库 URL | `https://github.com/Ardour/ardour.git` |
| 检出标签 | `9.10`（detached HEAD） |
| 完整 commit SHA | `820eaaa7f53daab5c4e48831018dc4bbd6ff625c` |
| `git describe --tags --always --dirty` | `9.10` |
| commit 日期 | 2026-11-09 19:13:40 -0700 |
| commit 摘要 | `fix save/restore of ScaleProvider state (routes only for now)` |
| clone 状态 | `git status --short` 无输出；`git rev-parse --is-shallow-repository` 为 `true` |
| 子模块 | 无 `.gitmodules`；`git submodule status` 无输出 |

本轮还执行了：

```sh
git ls-remote --tags --refs https://github.com/Ardour/ardour.git \
  | sed -E 's#.*refs/tags/##' | rg '^[0-9]+\\.[0-9]+$' | sort -V | tail -20
```

输出的数字稳定标签最高为 `9.10`，因此本轮选择 9.10 而不是会漂移的 `master`。这是“当前探针可见的最高数字稳定标签”的选择，不代表未来版本冻结。

## 许可证与内置组件

- 根目录 [`COPYING`](../../reference/ardour/COPYING) 明确写出 Ardour 为 GPL v2.0 or later，并包含插件 API 交互的许可说明。
- 没有 Git 子模块；仓库把若干依赖以内置目录编译。已实际检查的许可文件包括：
  - `libs/fluidsynth/README`：内置裁剪版 FluidSynth，LGPL-2+，用于自包含 `a-fluidsynth.lv2` 和 `libardour`。
  - `libs/pbd/COPYING`、`libs/midi++2/COPYING`、`libs/audiographer/COPYING`、`libs/gtkmm2ext/COPYING`、`libs/qm-dsp/COPYING`：GPL v2 or later 文本。
  - `libs/vst3/LICENSE.txt`：Steinberg VST3 License 或 GPLv3 二选一，仅适用于引用该许可证的 VST3 SDK 文件。
  - `libs/staffpad/README`：来自 Audacity 的 StaffPad 代码，GPL v2 or later（另有文件例外说明）。
- 许可清晰的 SF2 测试资源不能从 Ardour 源码本身推定；Fedora 仓库探针找到 `fluid-soundfont-gm`，其 RPM 元数据为 MIT，见 `E00_env_probe.md`。安装前仍须人工确认发行与资源路径。

## 版本基线理由

1. 9.10 是本次远端标签探针中最高的数字稳定标签，标签和完整 SHA 可复现。
2. 9.10 的源码同时提供现成 `headless` 与 `luasession` 前端，以及可动态发现的 backend 模块，适合先做外部控制层研究。
3. 选择稳定标签而非 `master`，避免 E01 期间 API、Session 文件格式和 backend 行为随提交漂移；升级应通过新的 ADR 和重新探针完成。
4. 本次只读 clone 未构建，不能把 Fedora 43/GCC 15/Clang 21 的兼容性写成已验证事实；该问题交给 E01 的真实构建与运行验收。

## 关键源码索引（供 E00 分析复核）

- 构建子目录和前端：`wscript:343-413`（`libs/ardour`、`libs/backends`、`gtk2_ardour`、`headless`、`luasession`）。
- Headless 入口：`headless/load_session.cc:158-289`。
- Lua 入口及生命周期：`luasession/luasession.cc:144-181`、`:183-285`、`:408-453`、`:566-660`。
- Backend 发现/切换/启动：`libs/ardour/audioengine.cc:865-1040`、`:1044-1105`。
- Dummy backend：`libs/backends/dummy/dummy_audiobackend.cc:109-119`、`:408-478`。
- JACK/PipeWire backend：`libs/backends/jack/jack_audiobackend.cc:97-124`、`:482-585`。
- LV2 扫描/实例化/状态：`libs/ardour/plugin_manager.cc:460-481`、`:1105-1116`；`libs/ardour/lv2_plugin.cc:717-742`、`:964-1047`、`:1495-1579`、`:2335-2429`。
- 内置 FluidSynth LV2：`libs/plugins/a-fluidsynth.lv2/a-fluidsynth.cc:189-253`、`:782-1012`；TTL 声明 `libs/plugins/a-fluidsynth.lv2/a-fluidsynth.ttl.in:20-42`。内置 FluidSynth 源码的 `fluid_sffile.c` 明确提到 SF2/SF3 解析，但 `a-fluidsynth` 的公开 LV2 属性名仍是 `sf2file`；SF3 是否在该宿主路径完成保存重开需 E01/E04 实测。
