# Wave 2 协议与声明式工程

无参数运行保持 stdio JSONL；Wave 1 的 envelope、request_id 幂等、batch 部分成功语义和目录工程不变。新动作继续使用同一响应 envelope。`project_apply`、`sound_pack_apply` 需要已打开工程；CLI 直接读取文件，不创建/锁定/改写输入工程。

## 工程 Schema 与兼容性

引擎支持读取、写入和渲染 Schema `"1.0"` 与 `"2.0"`。新建工程默认使用 `"2.0"`。打开旧工程、保存、复制、创建检查点或执行 `project_dump` 都保留工程版本。Schema 1.0 沿用原有混音、Freeverb、限幅与尾音计算。未知版本会被拒绝。

Schema 2.0 支持版本化音源绑定和 `mix_buses` 路由。部分混音特性还要求最低桌面应用版本。字段、能力协商与兼容性规则见 [Schema 2.0 契约](../../contracts/engine-integration/PROJECT_2.md)和[混音扩展](../../contracts/engine-integration/MIX_V025.md)。

`project_apply` 省略 `schema_version` 时继承目标版本，`merge` 始终保留目标版本，并按目标版本校验字段。升级可先用 `project_dump` 导出完整声明，将根版本改为 `"2.0"`，再以 `replace` 提交。源工程的音色绑定须能核实，升级时才能补齐绑定快照。

## Sound Pack

`HME_SOUND_REGISTRY` 未设置或为空时，资源与组仅保存在进程内。设置后资源保存在指定文件，组保存在其同目录 `sound_packs.json`。所有跨文件读改写先获取 registry sidecar，再获取 packs sidecar；canonical 路径别名共享稳定锁。两目标相同、锁文件 symlink 或同 inode 别名会被拒绝。

Manifest 示例（SF2 资源声明可省略，省略时使用已有 registry）：

```json
{
  "pack_id": "folk",
  "name": "Folk",
  "version": "1.0",
  "tags": ["acoustic"],
  "sounds": [{"sound_id": "sf2.local", "path": "fonts/local.sf2"}],
  "roles": {
    "lead": {
      "sound_id": "sf2.local",
      "preset_id": "sf2.b0.p0",
      "midi_channel": 0,
      "default_gain_db": -9,
      "default_pan": 0,
      "fallback": {"sound_id": "sf2.fluidr3_gm", "preset_id": "gm.piano"}
    }
  }
}
```

- `sound_pack_import {path, pack_id?, allow_external_paths?:false, allowed_roots?:[dir,...]}` 接受 manifest 或含 `sound_pack.json` 的目录。相对 SF2 路径从 manifest 的真实父目录解析。外部路径须显式设置 `allow_external_paths:true`。如果请求提供允许根，或进程配置了 `HME_ALLOWED_SOUND_DIRS`，打开的资源须通过每一组已配置的根目录校验。环境变量也约束后续自定义 SF2 加载。已有相同 sound_id 只能复用同一路径。
- 若目录没有 manifest，必须显式提供 `pack_id`；最多深度 6 / 2000 条目，跳过 dotfile 与 symlink。返回 `candidates`、`unmapped`、`requires_role_confirmation:true`，组的 `roles` 留空。确认后用 update 提交映射。
- `sound_pack_create {pack_id,name?,version?,tags?,roles}`、`sound_pack_update {pack_id,...}`（提供的 roles 整体替换）；`sound_pack_delete/get {pack_id}`；`sound_pack_list {}`。
- `sound_pack_apply {pack_id,track_role_map?,apply_default_mix?:true}`：显式 map 为 **track_id → role**。省略时依次用轨道 role、名称小写精确匹配；所有 MIDI 轨都须匹配。先完整验证工作副本，再一次提交；绑定会同步重映射 Notes、CC 与 CC Automation 的 MIDI channel。bank 128 必须 channel 9，其他 bank 禁用 channel 9。
- `sound_pack_export {pack_id,name?,path?}`：反向导出角色、音色绑定、gain/pan；同 role 冲突明确报错。生成物仅包含可复用资源 ID，不复制 SF2，也不泄露宿主资源路径。

Import 先写有新增资源的 registry，再写 packs。第二步在替换前失败时，清理本次新增且未被已有 Pack 引用的资源。清理失败返回 `partial_import_cleanup_failed` 和 `residual_sound_ids`。有文件完成替换但目录同步失败时，返回 `partial_import_commit_uncertain`，包含目标 `pack_id`、写入阶段以及可确认的 `pack_visible`。经生命周期恢复后，用 `sound_pack_get` 和 registry 核对该次结果。

## 效果器、时间线和 Automation

`effect_attach {track_id,effect_id,parameters?,bypassed?}` / `effect_set {track_id,effect_id,parameter?,value?,parameters?,bypassed?}` / `effect_remove {track_id,effect_id}` / `effect_query {track_id,effect_id?}`。支持 `master`、`master_bus`。基础效果 ID 包括 `eq`、`reverb`、`compressor`（接受 `comp`）和 `limiter`。按 `effect_id` 挂接时，同类效果只能挂接一次。查询时省略 `effect_id` 返回整条效果链。Schema 2.0 的按槽位编辑、同链多个 EQ 和其他扩展见[混音契约](../../contracts/engine-integration/MIX_V025.md)。

基础 EQ 的六频段默认为 160/300/1000/2500/6000/9000 Hz，支持增益与启用控制。混响支持 blend、room_size（0.5–1）和 enable。压缩器支持 attack/release（ms）、ratio、threshold/makeup（dB）和 enable。Schema 2.0 还支持可配置 EQ 频率、Q 值与滤波类型，以及压缩器检测器高通。

Limiter 的参数为 enable（0–1，默认 1）、drive_db（0–18 dB，默认 0）、ceiling_db（−12–0 dB，默认 −1）和 release_ms（5–500 ms，默认 60）。有限数值自动限制在范围内。Limiter 在音轨或 Master 的其他效果和推子之后运行，立体声联动，处理延迟为 2.5 ms。0 dB 档使用略低于满刻度的浮点安全上限。

`timeline_set` 支持既有 bpm/meter 与以下可选地图；`project_apply.timeline` 使用相同数据。地图从 beat 0 开始并严格递增，末段恒速；meter 不改变物理时间。显式设单段 bpm/meter 会清除相应旧地图。

```json
{
  "tempo_map": [{"beat":0,"bpm":96,"curve":"step"}, {"beat":96,"bpm":96,"curve":"linear"}, {"beat":128,"bpm":72}],
  "meter_map": [{"beat":0,"numerator":4,"denominator":4}]
}
```

每轨 `automation` 为 lane 数组：`{parameter:"gain_db"|"pan"|"cc",controller?:11,channel?:0,points:[{beat,value,curve?:"linear"|"step"}]}`。points 非空、beat 非负且严格递增；curve 表示该点到下一点的方式，默认 linear。首点前保持静态 mix/CC，末点后保持末值。gain/pan 是**绝对值**，每 sample 在 beat 域插值；CC 在量化整数值切换处产生事件。gain/pan 各只允许一条 lane，CC 按 channel/controller 去重。Note/CC 的 Synth 发声仍有已知 64-sample 内部粒度。

`export_midi {path}` 写 SMF Format 1，PPQ=480。Conductor 含轨名、Tempo 和 Meter；线性 Tempo 每 1/8 拍离散化。每 MIDI 轨写名称、所有使用 channel 的 Bank/Program、Notes、CC 和连续 CC。相同 tick 按 Meta → Bank → Program → Note Off → CC → Note On 稳定排序，同类保留来源时间序。极短音符量化后为零长度、Tempo 超出 SMF 24-bit 微秒范围等情况明确拒绝，保留已有目标文件。

`sound_preview` 保留原探针；可选 `notes`、`bpm`、`tail_seconds`。有 notes 且未提供 duration_seconds 时按乐句末尾计算长度。新增 `metrics`，与 bundle 使用同一声学口径。

## 声明式工程与 Bundle

`project_apply {mode:"replace"|"merge",project:{...}}` 在工作副本全量校验后提交一次；替换前失败保持 revision、磁盘和内存工程。替换后目录同步失败返回 `save_verify_uncertain`，registry 或 packs 的单文件提交返回 `manifest_commit_uncertain`。不确定错误使用 `error_category:"uncertain"` 与 `retryable:true`。普通写入冻结，直到 `open`、`reopen` 或 `close` 持锁读回工程与注册状态。replace 从默认空工程开始，保留工程身份；merge 按 track_id 合并轨道，只替换显式给出的字段。Notes、CC、effects、automation、audio_regions 数组为整体替换；mix/master/timeline 对象按字段合并。显式 Note ID 保持稳定并检查全工程唯一；省略时自动分配。自动分配轨道 ID 避免现有序号冲突。

当 `discover.desktop_edit` 返回 `version: 1` 和 `undoable_project_merge: true` 时，调用方可显式请求一次可撤销的新增轨道事务。先从引擎的 `session_summary.revision` 读取当前版本。以下示例假设当前版本为 42，且工程为零轨。

```json
{"op":"project_apply","mode":"merge","record_undo":true,"expected_engine_revision":42,"project":{"tracks":[{"track_id":"trk-12","name":"Piano"}],"timeline":{"bpm":96}}}
```

- 省略 `record_undo` 或传 `false` 时沿用原语义，不检查 `expected_engine_revision`，不修改历史。开启时必须指定 `merge` 和匹配的引擎版本。工程对象只接受非空 `tracks`、可选的 `schema_version` 和 `timeline`。每轨须显式提供唯一且未占用的 ID。已有轨道时须省略 `timeline`。
- 一次提交只增加一个版本。用 `session_summary.edit_history` 中的首条新增轨 ID 调用 `desktop_edit` 的 `undo` 或 `redo`，并传当时的 `expected_revision`。此类历史的 `*_track_only` 为 `false`。撤销后即使工程已无轨道，重做仍使用原游标。冲突检查覆盖轨序、新增轨道的存在性与完整内容，以及本次显式指定的时间线。恢复保留 ID 分配高水位。
- 单侧快照上限为 8 MiB。合并后的撤销栈上限为 32 MiB 和 64 条，缩进格式的工程 JSON 上限为 16 MiB。超限时拒绝合并并保留全部历史。仅在持久化成功后清空重做分支。
- 历史只驻留内存。遇到 `save_verify_uncertain` 时先 `reopen`，再读取工程和版本核对结果。重开会清空撤销与重做历史。

Project 顶层字段包括 `schema_version`（`"1.0"` 或 `"2.0"`）、`name`、`sample_rate`、`timeline`、`master` 和 `tracks`。Schema 2.0 可声明 `mix_buses`。可用 `sounds:{alias:{sound_id,preset_id,midi_channel?}}` 复用 registry 绑定，再在轨道使用 `sound_ref`。可用 `sound_pack:{pack_id,track_role_map?,apply_default_mix?}` 或 `sound_pack_id` 原子套用已注册组。资源注册和导入通过 sound/sound_pack 操作完成。

Track 字段包括 `track_id`、`name`、`kind`（默认 `midi`）、`role`、`mix`、`sound_binding`（接受 `sound` 别名）、`sound_ref`、`notes`、`cc`、`pitch_bend`、`clips`、`effects`、`automation` 和 `audio_regions`。Schema 2.0 的分组路由还使用 `output_bus`。Note 为 `{note_id?,pitch,start,length,velocity?:96,channel?}`，CC 为 `{controller,beat,value,channel?}`。省略 channel 时使用绑定 channel 或 0。Master 平铺 `gain_db`、`pan`、`mute`、`solo`，并带 `effects` 数组。未知声明字段会报错。已保存的 `project.mproj.json` 也可直接作为 CLI 输入。

`project_dump {}` 返回 `result.project` 规范化声明；不含 session/revision/counter 或宿主绝对资源路径。音频区域保留 basename/source 与 hash、offset、长度等数据，移除 source_path；同会话重新 apply 时复用匹配区域的私有路径，在 CLI 中按输入文件父目录解析 source。跨机器复用须由调用方把 caller-owned 音频放在对应相对位置。

`render_bundle {out_dir,track_ids?:[id,...]|"all",start_beat?,end_beat?,start_samples?,end_samples?,tail_seconds?}` 默认输出 Master，也可同时输出指定 stem。beat 与 sample 范围互斥，采用半开区间，默认范围覆盖内容（最少 2 秒）。引擎按 8192 帧分块并保留合成器和效果器状态。Schema 1.0 按原有规则汇总可听轨道，Schema 2.0 按工程路由图计算 Group、Return 和 Master 路径。显式轨道 stem 使用独立轨道信号，不含 Master FX。FX 从 0 预热到裁剪区间，以保留中段导出的前序尾响。指定 `tail_seconds: 0` 可裁去范围之后的尾音。

非空 `track_ids` 数组还会缩小 Schema 2.0 的 Master 渲染范围。可通过 `source_track_ids` 和 `output_targets` 分别选择参与渲染的音轨与要导出的轨道或分组。使用这两个字段时省略 `track_ids`。见[分组路由与导出契约](../../contracts/engine-integration/MIX_V025.md)。

返回 `master`、`tracks`、content_samples、tail_samples 和 `suggested_mix_deltas`。指标含 peak_dbfs、rms_dbfs、active_ratio、clipping、silent、clipped_samples；50ms RMS 窗口高于 -60dBFS 算活跃，dBFS 数值下限 -120。suggested_gain_db 针对 peak -3、RMS -18 的保守建议，仅返回建议，不自动修改工程。WAV 用稳定、无穿越的 track_id 文件名，冲突明确拒绝。

## 产物和资源边界

导出保护工程、registry、packs 及所有 `.lock` 文件。路径校验与原子发布使用打开的父目录，输出目标为符号链接时返回 `invalid_protected_output`。每个 WAV 在 DSP 和指标校验全部完成后发布。DSP 产生 NaN 或 Inf 时返回 `non_finite_audio`，保留已有 WAV。普通有限浮点超幅保留并计入削波。

JSONL 请求、响应与持久化 JSON 限长 16 MiB，幂等缓存上限 32 MiB，单个 SF2 文件和共享字体缓存上限均为 512 MiB。绑定 SF2 的工程最高 96 kHz。WAV 按 RIFF 4 GiB 容量校验，渲染还预算预热帧、轨道、事件、解码量和总输出。超限以对应的结构化错误返回。

## 无状态 CLI

```text
music-engine render <project.mproj.json> -o <out_dir> [--stems all|id1,id2] [--midi] [--json-report]
music-engine pack import <dir_or_manifest> [--pack-id <id>] [--registry <path>]
music-engine pack list [--registry <path>]
music-engine validate <project.mproj.json>
```

CLI 始终输出机器可读 JSON（包括 `--json-report`），失败退出码 1；默认 stdio 不变。输入文件不会被修改，render 输出 master.wav、指定 stem、可选 project.mid；pack 的 registry 参数仅影响当前进程。目录扫描创建的空映射必须确认后才能套用。Manifest 外部路径的许可由 JSONL import 请求显式提供。
