# E04｜多音源与插件资源体系实测

- 实验日期：2026-11-28
- 宿主：Fedora 原生环境，`env -u DISPLAY -u WAYLAND_DISPLAY`，GCC C++20，48 kHz Dummy backend
- Ardour：9.10，commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`
- 前置：E03 提交 `907d527` 已通过；控制面继续使用 ADR-003 的 stdio JSONL 单写者模型

## 一键命令

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY ./scripts/build_engine.sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e01_client.py --binary build/e01_slice
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e02_client.py --binary build/headless_engine
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e03_client.py --binary build/headless_engine
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e04_client.py --binary build/headless_engine
```

`tests/e04_client.py` 只通过逻辑 `sound_id`/`preset_id` 选择资源；宿主路径只在 Engine 内部目录解析。测试临时目录在退出后删除，不产生仓库音频产物。

## 宿主前置自检

Engine 启动后的 `ping`/`inspect` 返回 `host` 状态。实测值为：

```text
lv2_path_available=true
vamp_path_available=true
dummy_backend_available=true
```

`LV2_PATH` 同时扫描内置 `build/ardour-9.10/lib/ardour9/LV2` 与系统 `/usr/lib64/lv2`；缺少可用 `VAMP_PATH` 时导出在入口返回 `vamp_path_missing`，不让 Ardour 的 Vamp 断言成为未分类崩溃。

## 支持矩阵与许可证

| sound_id | 格式 | 加载器 | 许可证 | availability | 五连测 |
|---|---|---|---|---|---|
| `sf2.fluidr3_gm` | SF2 | 内置 `a-fluidsynth.lv2` | MIT（FluidR3 GM） | `available` | 通过 |
| `lv2.reasonablesynth` | 原生 LV2 | 内置 `reasonablesynth.lv2` | GPL-2.0-or-later | `available` | 通过 |
| `audio.user_material` | WAV/FLAC | Ardour 音频导入 | `caller-owned` | `available` | 通过（与 MIDI 共存） |
| `sf3.unsupported` | SF3 | 无 | unknown | `unsupported` | 未宣称支持 |
| `sfz.unsupported` | SFZ | 无 `sfizz` LV2 | unknown | `unsupported` | 未宣称支持 |

SF2 逻辑预设包括 `gm.piano`（bank 0/program 0）、`gm.acoustic_bass`（0/32）、`gm.string_ensemble`（0/48）和 `gm.synth_drum`（0/118）。预设切换写入 MIDI Patch Change，已有 MIDI Note 逐项保持不变。Reasonable Synth 的插件 TTL 明确声明不响应 Program Message，因此只登记 `native.default`，不伪造多预设能力。

## 五连测与音频量化

### SF2

发现 → 绑定 → `gm.piano` → 渲染 → 切换 `gm.string_ensemble` → 保存/关闭/重开 → 再渲染。两次渲染均为 48 kHz、192,000 帧，量化结果：

```text
piano:   peak=4765  rms=1022.124
strings: peak=5631  rms=1357.390
byte diff: 744830 / 768044 bytes
```

重开后检查 `sound_binding.preset_id=gm.string_ensemble`、MIDI 音符列表一致，重新渲染帧数一致且 RMS 在 15% 容差内。

### 原生 LV2

绑定 `lv2.reasonablesynth` 与 `native.default`，保存/关闭/重开后绑定恢复；渲染为 192,000 帧，`peak=2072`、`rms=700.768`，确认非静音。

### WAV/FLAC 与 MIDI 多轨

生成 48 kHz 正弦 WAV，导入独立 Audio 轨，与 MIDI 音源同工程保存重开并混合渲染。混合结果为 192,000 帧、`peak=13844`、`rms=4296.604`，确认音频轨与 MIDI 轨共存且非静音。

## 保存竞态专项

在同一真实工程中连续 10 轮执行：

```text
sound_bind/preset_set → save → close → open → inspect → export
```

每轮交替钢琴/弦乐，10 轮全部恢复预设并得到非静音 WAV；保存失败 0 次，状态丢失 0 次，`PRE_SAVE_COMMIT_REJECTED` 0 次，stderr 中 `SessionHandleRef` 警告 0 次。绑定状态写入工程旁的 `.headless_sound_bindings.json`，打开时仅对已发现的资源做内部状态核对，不向控制面返回宿主绝对路径。

## 缺失与降级

- 不存在的 `sound_id` 稳定返回 `sound_id_missing`。
- 已知资源的非法 `preset_id` 稳定返回 `preset_id_invalid`。
- 复制真实工程并将绑定改为 `plugin.missing`/`preset.invalid` 后，工程可正常打开；`inspect` 返回 `availability=missing`，MIDI 数据未改变。
- 旧工程若仍有 `a-fluidsynth` 但 SF2 已不可读，`inspect.resource_diagnostics` 返回 `missing_soundfont`；缺失乐器插件则返回 `missing_instrument`，均不泄露宿主绝对路径。
- SF3：本机未发现 SF3-capable 宿主插件或许可清晰资源，登记 `unsupported`。
- SFZ：本机未发现 `sfizz` LV2 与许可清晰 SFZ 资源，登记 `unsupported`。

## 结论

E04 逻辑资源抽象、SF2、原生 LV2、音频素材协同和插件保存竞态均通过真实客户端验收。SF3/SFZ 保持如实不支持状态，等待后续阶段重新探查；不引入 UDS/MCP、容器或 GUI 依赖。
