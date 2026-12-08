# E11 实验记录：多格式声明式音源管理底座与一键试音验活

- **日期**：2026-12-01
- **所属阶段**：V2.1 Phase 1（`headless_music_engine` 单仓演进）
- **状态**：`PASS`（`REGRESSION=PASS`，`E01–E09 + E08.2 + E11` 全量零回归）

## 1. 改造目标与范围

将既有硬编码的 `SoundCatalog` 升级为声明式、可自动化 CRUD、支持多格式（`sf2` / `sfz` / `lv2` / `audio`）且支持一键试音验活的音源管理体系，同时严格遵守：

1. **100% 向后兼容**：保留内置 `sf2.fluidr3_gm` 28 个 curated 预设名称与 ID 不变，既有 `E01–E09 + E08.2` 零破坏。
2. **零宿主内部信息泄露**：公开 JSON 响应绝不输出 `internal_path`、`/home/`、`/usr/`、`route_pbd_id` 或 `.headless_` 内部文件。
3. **诚实可用性与显式降级**：本机未安装 `sfizz` LV2 时，`.sfz` 诚实报告 `availability="unavailable"`；默认 `sound_bind` 严格拒绝，仅当显式传入 `allow_fallback: true` 且配置了可用 `fallback_sound_id` 时平滑切换并标注 `fallback_used: true`。

## 2. 核心实现清单

- `src/sound_catalog.h` & `src/sound_catalog.cc`
  - 扩展 `SoundResource`：`tags`、`fallback_sound_id`、`builtin`。
  - 纯 C++ RIFF/sfbk `pdta/phdr` 38 字节预设表自动解析器 `parse_sf2_presets()`：跳过末尾 `EOP` 哨兵，生成 `sf2.b{bank}.p{program}` 预设 ID，并将 `bank == 128` 自动映射为 `midi_channel = 9`、`category = "drums"`。
  - `HME_SOUND_REGISTRY` 声明式清单加载与 PID 隔离原子持久化（仅保存非 `builtin` 条目，不污染源码树）。
  - 完整 CRUD 与扫描/校验方法：`register_from_json`、`update_from_json`、`remove_sound`（内置条目受 `builtin_sound_protected` 保护）、`scan_sources`（递归扫描 `.sf2`/`.sfz` 与本机 LV2 乐器插件）、`validate_sound`。
- `src/headless_engine.cc`
  - 解除 `sf2.fluidr3_gm` 硬编码：在 `bind_sound`、`restore_sound_bindings`、`midi_edit` 延迟 PatchChange、`sound_preset_set` 中统一按 `resource->format == "sf2"` 处理，使任意自定义 `.sf2` 均可通过 `a-fluidsynth` 真实渲染与重开恢复。
  - `sound_bind` 支持 `allow_fallback`（默认 `false`），降级时自动处理预设兜底并显式返回 `fallback_used`、`requested_sound_id` 与解析后的 `sound_id`。
  - 新增 6 个公开 JSONL 操作：`sound_register`、`sound_update`、`sound_remove`、`sound_scan`、`sound_validate`、`sound_preview`。
  - `sound_preview`：无打开工程时在临时目录创建隔离会话，写入 4 音符旋律试音短句或 Ch10 鼓组节奏，渲染 48 kHz WAV 并用纯 C++ RIFF/WAVE 解析器返回 `sample_rate/channels/frames/peak/rms/clipped/non_silent`，结束后自动清理临时目录；当前已有打开工程时拒绝并返回 `SESSION_ALREADY_OPEN`，绝不破坏用户会话。
- `tests/e11_sound_registry_client.py` & `scripts/run_all_tests.sh`
  - 新增独立黑盒验收测试并接入全量回归脚本。

## 3. 验收与回归证据

执行命令：

```bash
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/run_all_tests.sh
```

关键结果：

| 验收项 | 实测结果 |
| :--- | :--- |
| 自定义 `.sf2` 自动 `phdr` 预设解析 | `parsed_presets = 189`（其中 `bank=128 / ch=9` 鼓组预设 `31` 个） |
| 清单持久化与进程重启恢复 | `HME_SOUND_REGISTRY` 原子落盘，重启新进程完整恢复，删除操作同步持久化 |
| 内置保护与冲突错误模型 | 删除/修改 `sf2.fluidr3_gm` 返回 `builtin_sound_protected`（`invalid_input`）；重复注册返回 `sound_exists`（`conflict`） |
| 多格式扫描与诚实可用性 | `sound_scan` 发现 `1` 个 `.sfz` + `2` 个本机 LV2 乐器；`.sfz` 诚实报告 `availability="unavailable"`（`sfizz LV2 loader not installed`） |
| 显式 Fallback 绑定 | 默认 `sound_bind` 拒绝（`sound_missing`）；`allow_fallback=true` 成功绑定 `sf2.fluidr3_gm` 并返回 `fallback_used=true` |
| 一键试音验活 `sound_preview` | 自定义 SF2 电钢 `rms=0.11936`、Ch10 鼓组 `rms=0.06579`、LV2 合成器 `rms=0.04458`、SFZ Fallback `rms=0.06075`（均 48 kHz、`non_silent=true`、`clipped=0`） |
| 自定义 SF2 全生命周期工程 | `create -> sound_bind -> midi_edit -> save -> close -> open -> export_wav`：`48000 Hz`、`rms=0.0465`、`peak=0.28687`、`clipped=0` |
| 隐私/内部信息脱敏 | 全部响应通过 `/home/`、`/usr/`、`route_pbd_id`、`.headless_`、`internal_path` 零泄露断言 |
| 全量回归与卫生红线 | `REGRESSION=PASS`（15 步全绿），`SESSION_HANDLE_REF_WARNINGS=0`，`ENGINE_PROCESSES_REMAINING=0`，`ENGINE_LOCK_FILES_REMAINING=0` |
