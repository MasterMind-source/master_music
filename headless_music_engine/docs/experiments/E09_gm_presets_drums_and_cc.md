# E09 实验报告｜多乐器 GM 预设、Channel 10 鼓组与基础 MIDI CC 表情

- 状态：`PASS`（`independently-tested`，待 `HUMAN_REVIEW`）
- 验证日期：2026-11-30
- 引擎二进制：`build/headless_engine`（Ardour 9.10 Dummy 模式，无图形会话变量）
- 验证入口：[`tests/e09_client.py`](../../tests/e09_client.py)（已接入 [`scripts/run_all_tests.sh`](../../scripts/run_all_tests.sh)）

## 1. 交付能力摘要

1. **28 个 `sf2.fluidr3_gm` 逻辑预设目录**：
   - 保留原有 `gm.piano`、`gm.acoustic_bass`、`gm.string_ensemble`、`gm.synth_drum`，扩展覆盖 Keys（5）、Guitar（4）、Bass（4）、Strings（5）、Brass（2）、Woodwind（2）、Synth（3）及 GM Drums（3：`gm.drums_standard`、`gm.drums_room`、`gm.drums_electronic`），每个预设公布 `preset_id`、`label`、`category`、`bank`、`program`、`midi_channel`。
2. **Channel 10 鼓组与延迟 PatchChange 闭环**：
   - 鼓组预设使用 `bank=128, midi_channel=9`（MIDI Channel 10）；`sound_bind` 先于 `midi_edit` 执行时，首次写入 MIDI 区域后立即补落 beat 0 的 PatchChange，避免回退成大钢琴；`save → close → open` 完整恢复 `sound_binding`、`midi_channel` 与音色。
3. **基础 MIDI CC 表情事件**：
   - `midi_edit` 与 `midi_range_replace` 支持 `cc` / `control_changes`（`controller` 0–127、`value` 0–127、有限非负 `beat`/`start`、可选 `channel` 默认跟随轨绑定通道），直接写入 Ardour `MidiCCAutomation` 的 `[0.0, 127.0]` 原始值域；CC64–CC69 开关踏板采用 `Discrete` 插值；`midi_range_replace` 严格替换 `[start, end)` 半开区间内 CC 并保留区间外 CC；`inspect`、`midi_query` 返回 `cc`，`session_summary` 返回 `cc_count`。

## 2. 真实声学与持久化实测结果

| 验证项 | 实测结果 | 证据摘要 |
|---|---|---|
| `sound_catalog` 预设数与脱敏 | `PASS` | `sf2.fluidr3_gm` 返回 28 个预设，含 3 套 Channel 10 鼓组，0 处宿主路径泄露 |
| 四音色声学分化 | `PASS` | `piano:b67a67170dd1`、`bass:b3b482ec2af7`、`strings:1c3500d13cbb`、`drums:40e87ffb0bfd`（48 kHz、非静音、0 削波、4 哈希两两不同） |
| CC64 延音踏板声学对比 | `PASS` | 尾音窗口 `[1.0s, 2.5s]` RMS：无踏板 `0.000108` vs CC64 踏板 `0.014337`（提升约 132×） |
| CC 范围替换与重开恢复 | `PASS` | `[4, 8)` 替换精确保留 `0.0/2.0/8.0` 处 CC；非法 CC 返回 `invalid_input`；`save → close → open` 后 `cc_count=4` 与绑定完整恢复 |
| 4 轨 8 小节真实乐队示范曲 | `PASS` | `build/e09_demo/e09_band_mix.wav`（108 BPM、4/4、48 kHz、18.528s、RMS `0.06718`、Peak `0.40634`、0 削波、SHA `68b225a16670`） |

## 3. 边界与安全核验

- `reference/ardour/` 可写文件数 = 0
- `SessionHandleRef` 警告数 = 0
- 残留 `headless_engine` 进程与锁文件数 = 0
- `EIP-001` 仍保持 `PROPOSED`，全部能力登记保持 `independently-tested`
