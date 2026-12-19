# Schema 2.0 混音扩展 · Master Music 0.2.5

## 能力协商与工程往返

MCP v2 保持十个顶层工具。使用扩展前，调用方在 `discover` 或 `capabilities` 的 `result` 核对以下条件。

- `desktop_edit.version` 为整数 1，`desktop_edit.mix_v025_bus_auto_v1` 为 `true`。
- `capabilities[]` 中 `capability_id = "engine.mix.control"` 的项有 `availability: "available"`，同名布尔值 `mix_v025_bus_auto_v1` 也为 `true`。该项的 `mix_v025` 为 `{"schema_version":"2.0","minimum_app_version":"0.2.5"}`。

仅完整支持本规范时公布这两个标志。缺失、为假或不一致时禁用扩展，Integration 对扩展请求返回 `mix_v025_bus_auto_v1_required`，不得剥离字段后重试。沿用 [候选事务](CANDIDATE_MIX.md) 的信封和原子性。新工程字段仅用于 [Schema 2.0](PROJECT_2.md)，1.0 保留原行为，总线扩展返回 `unsupported_mix_buses`，效果扩展返回 `effect_requires_schema_2`。

`minimum_app_version` 取最终工程所有特性的最高要求。按轨道、Group、Return 和 Master 各自的完整插入链判断，旁通、停用、零值及显式默认值都计入。保存、checkpoint、候选提交、撤销和重做均按结果重算，移除最后一个高版本特性后可降低要求。

| 最高要求 | 触发条件 | `session_summary` / `inspect` | 原生工程 / `project_dump.project` |
|---|---|---|---|
| 0.2.0 基线 | 无下列扩展 | 省略 | 省略 |
| 0.2.1 | `saturation` | `"0.2.1"` | 省略 |
| 0.2.2 | 轨道 `mix.input_trim_db` 或压缩器 `parameters.blend` | `"0.2.2"` | `"0.2.2"` |
| 0.2.5 | 分组或 `output_bus`、显式 `spatial_mode`、同链多个 EQ、侧链 `target_slot`、发送或 Master 增益自动化 | `"0.2.5"` | `"0.2.5"` |

仅定位槽位、请求分轨、预览、读取计量或对导出副本衰减不提高工程版本。旧工程不补默认字段。声明式 `project_apply` 缺少标记时自动推导，显式标记必须是与合并或替换结果的落盘值相同的字符串，冲突返回 `unsupported_app_version`。不支持的工程不得覆盖。以下新增对象严格限制所列字段，数值须有限，未注明可空的字段拒绝 null。

## 单层分组

以下为声明式工程片段。根 `master` 保留原有静态推子与效果，`mix_buses.master` 存放自动化扩展。

```json
{
  "schema_version": "2.0",
  "minimum_app_version": "0.2.5",
  "tracks": [{"track_id":"v1","output_bus":"strings"},{"track_id":"v2","output_bus":"strings"}],
  "mix_buses": {
    "groups": [{"bus_id":"strings","gain_db":-2,"pan":0,"mute":false,"effects":[{"effect_id":"eq"},{"effect_id":"compressor"},{"effect_id":"eq"}]}],
    "returns": [{"bus_id":"space","effects":[{"effect_id":"reverb","spatial_mode":"room","parameters":{"blend":1}}]}],
    "sends": [{"track_id":"v1","bus_id":"space","gain_db":-18}],
    "send_automation": [{"source_id":"v1","bus_id":"space","points":[{"beat":8,"value":-18},{"beat":16,"value":-9,"curve":"step"}]}],
    "master": {"gain_automation":[{"beat":32,"value":0},{"beat":40,"value":-120}]}
  }
}
```

- `mix_buses.groups[]` 最多 16 个组。每组必填 `bus_id`（非空白字符串，最多 128 个 UTF-8 字节）和 `effects` 数组（可空）。可选 `gain_db` 为 −120 至 +6，`pan` 为 −1 至 +1，默认均为 0，`mute` 为布尔值，默认 false。组 ID 全局唯一，不得与轨道、显式或隐式 Return、`master`、`master_bus` 重名。非法定义返回 `invalid_group`，结构错误或数量超限返回 `invalid_mix_buses`。
- `tracks[].output_bus` 是一个组的原始 `bus_id`，省略时直达 Master。指定组后，`Track → Group → Master` **替换**该轨的 `Track → Master`，每轨只有一条主输出。无效引用返回 `invalid_output_bus`。组只能接收普通轨，直接送往 Master。禁止嵌套、组输入微调、组独奏、组自动化或把组用作 Send、侧链的任一端。组内未知字段返回 `invalid_mix_buses`，非法发送和侧链分别返回 `invalid_send`、`invalid_sidechain`。
- 保持成员推子后发送，组推子不改变发送量。组静音切断成员通向主混音的干声和所有湿声发送。成员独奏保留所属组路径，其余成员仍按全局独奏规则过滤。共享 Return 保留其他有声来源。仅供检测的输入不得重新引入可听边。
- 对编辑前后两张图双向检查锁，覆盖换组前后的成员、组处理和共享依赖，冲突返回 `locked_scope`。统一检查环路、稳定求和、全路径延迟补偿和 128 MiB 状态预算，分别沿用 `mix_cycle`、`effect_state_memory_budget_exceeded`。组效果的 `gr_stats[].node_id` 为 `group:<bus_id>`，统计窗口与 [离线增益衰减](CANDIDATE_MIX.md) 一致。
- `desktop_edit` 的 `action = "mix_composite"` 使用 `payload.groups` 完整替换组表，`payload.tracks[].output_bus` 修改成员关系，显式 null 恢复直达。删除组时须在同一请求内解除或改派全部引用。声明式 replace 缺省时直达，merge 按轨道保留未传字段，显式 null 同样解除。保存和 dump 省略已解除的字段。摘要及检查回读成员的 `output_bus` 和 `mix_buses`，`inspect.routing.track_outputs[].destination` 对成员为 `group:<bus_id>`，直达仍为 `Master`。

## 分轨交付

`render_bundle` 沿用 `out_dir`、半开时间窗及 `tail_seconds`。旧 `track_ids` 省略或为 `[]` 时仅输出完整 Master，`"all"` 时另输出所有轨道，2.0 非空数组同时限制 Master 的来源和轨道分轨。保留原响应字段。

```json
{"op":"render_bundle","request_id":"stems","out_dir":"stems","source_track_ids":["v1","v2"],"output_targets":{"track_ids":["v1"],"group_ids":["strings"]}}
```

- 新请求可独立提供 `source_track_ids` 和 `output_targets`，均不可与顶层 `track_ids` 混用。`source_track_ids` 为非空、不重复的普通轨 ID 数组，省略表示全部轨道。先按全工程判断独奏，再按来源过滤 Master、组和湿声。来源之外的检测信号只参与侧链。
- 始终输出 Master。`output_targets` 为对象，可选 `track_ids`、`group_ids` 均为不重复的原始 ID 数组，省略视为空。轨道目标须属于来源集合，组目标须存在，未选中任何成员时该组输出静音。选取目标不改变来源。混用或非法来源返回 `invalid_track_ids`，非法目标返回 `invalid_output_targets`。
- `result.tracks[]` 保留 `track_id, artifact, metrics`。成员干分轨取本轨插入、推子、声像及限幅之后的信号，沿用显式分轨忽略静音与独奏的行为，排除组、共享湿声及 Master 处理。`result.groups[]` 仅在请求组时返回，每项含 `bus_id, node_id, artifact, metrics`（前三者为字符串，计量对象与轨道相同），`node_id` 为 `group:<bus_id>`。组输出包含所选可听成员及组处理，位于 Master 前，排除 Return。两类分别按请求顺序返回，时间起点、PDC 裁剪与尾长对齐。交接时同一声部选用成员或组印轨，叠加会重复计入，非线性组处理无法靠成员求和重现。
- 最多 64 条源轨参与处理（含检测依赖）。旧上限为 1 个 Master 加 64 条分轨。新上限为 **81 个文件**，按 `1 + 轨道目标数 + 组目标数` 计，最多 64 条轨、16 个组。例如 64 条轨、1 个组和 Master 共 66 个文件，允许一次输出。所有 WAV 含文件头合计不超过 4,294,967,295 字节。数量、工作量或字节超限返回 `render_budget_exceeded`，每个输出还计入写入和计量内存。组文件名为 `group_<安全化 bus_id>.wav`，安全化时逐字符保留 ASCII 字母、数字、连字符和下划线，其余替换为下划线。文件名冲突返回 `invalid_track_filename_collision`。失败不得发布部分文件。

## 混响与效果槽

`reverb` 可在效果对象上提供字符串 `spatial_mode`，与 `parameters` 同级，仅接受 `"plate"`、`"room"`、`"hall"`。2.0 缺省时使用原板式混响，结果逐样本与原实现一致，序列化保持缺省。显式 `"plate"` 同声但保留字段。1.0 继续使用原 Freeverb。`parameters` 只接受数字。模式未知、放入参数表或用于其他效果均返回 `effect_parameter_invalid`。

```json
{"op":"effect_set","request_id":"eq-b","node_id":"group:strings","slot":2,"effect_id":"eq","parameters":{"band1_gain":-1.5}}
```

- `effect_query`、`effect_set`、`effect_remove`、`effect_attach` 共享 `(node_id, slot)`。节点为原始轨道 ID、`group:<bus_id>`、`return:<bus_id>` 或 `master`。用实际节点全集解析，无匹配或歧义返回 `invalid_node_id`。新格式必须同时传入节点和槽号，缺项分别返回 `invalid_node_id`、`invalid_effect_slot`。与旧 `track_id` 混用返回 `invalid_node_id`。创建组时也检查其带前缀身份与现有轨道不冲突。
- `slot` 是当前修订的原始 `effects[]` 零基整数索引，旁通、停用及推子后限幅器均占位。定址查询可选 `effect_id`，写入必填。set/remove 及定址查询须命中，附带的类型必须与规范化 ID 一致，越界、非整数或不匹配返回 `invalid_effect_slot`。attach 仅在 `slot = effects.length` 追加，其他位置返回 `invalid_effect_slot`。attach 和 set 的效果字段为顶层 `effect_id`、可选 `parameters`、`bypassed` 和仅限混响的 `spatial_mode`，set 省略的属性保持原值。成功回执在原 `result` 内增加 `node_id` 和本次操作的 `slot`。删除后重新读取槽位。
- 旧 `track_id` 调用不带槽位时维持原有查全链、按类型取首个实例和重复 attach 拒绝行为。`mix_composite.tracks[].effect` 与 `mix_composite.master.effect` 的节点由外层确定，可传相同的 `slot` 和 `spatial_mode`。组和 Return 在复合编辑中使用完整列表。2.0 同链可重复 `eq`、`compressor`、`limiter`，其余类型重复返回 `effect_exists`。
- `mix_buses.sidechains[]` 仍用原始 `source_id`、`target_id`，可选零基整数 `target_slot` 绑定目标压缩器。省略时保留旧的整节点检测语义。同一目标不可混用整节点和定槽绑定，每个目标槽最多一条边，整节点模式每节点最多一条边，工程仍最多 81 条侧链。无压缩器返回 `sidechain_requires_compressor`，冲突或指向其他效果返回 `invalid_sidechain`。
- 删除单槽只删除指向该槽的绑定，后续槽号减一。旧整节点绑定在最后一个压缩器移除时才清除。完整换链时若定槽绑定受结构变化影响，须同传最终 `sidechains`，按最终槽位整体验证，缺失或悬空返回 `invalid_sidechain`。不得静默转绑或清除其他压缩器的检测源。

## 发送与 Master 增益

- `mix_buses.send_automation[]` 每项必填 `source_id`、`bus_id`、`points`。字符串对 `(source_id, bus_id)` 唯一，最多 512 条。来源是轨道或 Return，目标是 Return。与 `sends[].track_id`（旧别名 `source_id`）及 `sends[].bus_id` 匹配。重排发送不改变绑定。删边时同步删除其曲线，显式提供孤立或重复曲线返回 `invalid_automation`。只调节该推子后发送的 `gain_db`。
- `mix_buses.master.gain_automation` 为单条点数组，控制根 `master.gain_db` 所在的 Master 推子，作用于包含组和所有湿声尾音的总和，位于 Master 限幅之前。
- 两种非空点数组均含 1 至 8192 个点。每点必填非负、严格递增的 `beat` 和 −120 至 +6 dB 的绝对 `value`。可选 `curve` 为 `linear`（默认，按拍在 dB 域线性插值）或 `step`（保持到下一点）。首点前取静态增益，末点后保持末值。按补偿后的工程拍位逐样本求值，区间渲染不重置曲线。非法曲线返回 `invalid_automation`。
- `mix_composite` 对应 `payload.send_automation` 和 `payload.master.gain_automation`。这两项与 `payload.groups` 均为省略保留、数组完整替换、空数组清除。清除后工程和 dump 省略对应新键。
- 自动估尾沿可听路径覆盖发送变化、组和 Return 衰减及 Master 淡出或增益回升，至少覆盖内容结束后最后一个相关自动化点和自然尾音两者较晚者。自动尾音上限 60 秒，超限报告 `tail_truncated: true`，显式 `tail_seconds: 0` 保持精确窗口。

## 宿主候选试听

可信宿主通过专用 JSONL 操作 `txn_preview_render` 读取 ACTIVE 候选 Master。仅允许宿主直接调用，禁止模型工具、普通导出转发和 `batch` 嵌套。宿主掌握事务绑定和临时音频目录，调用方不能用载荷字段声明可信身份或指定输出路径。

```json
{"op":"txn_preview_render","request_id":"listen-4","task_id":"song","session_generation":"g1","operation_id":"listen-b","expected_revision":7,"project_revision":3,"txn_id":"candidate-b","candidate_revision":4,"start_beat":8,"end_beat":24,"tail_seconds":0}
```

- 必填 `op`、`request_id`、`task_id`、`session_generation`、`operation_id`、`expected_revision`、`project_revision`、`txn_id`、`candidate_revision`。ID 和代际为不超过 1024 个 UTF-8 字节的非空白字符串，修订为非负安全整数。可选 `engine_revision` 须等于 `expected_revision`。窗口可省略（全曲加自然尾音），或按 `render_wav` 用互斥的拍区间 `[start_beat, end_beat)` 或采样区间 `[start_samples, end_samples)`，可选 `tail_seconds` 为 0 至 60。可选 `export_job_id` 为取消用 UUID。
- 成功的 `result` 必含 `state: "ACTIVE"`、原 `txn_id`、`candidate_revision`、相对临时 WAV 名 `artifact`、`audio_digest`、`start_samples`、`end_samples`、`content_samples`、`tail_samples`、`ebu_r128`，可含 `gr_stats`、`tail_truncated` 和下述衰减建议。`audio_digest` 是完整返回 WAV 字节的独立 SHA-256（64 个小写十六进制字符）。以事务 ID、候选修订和音频摘要共同标识试听结果。
- 每次读取或重放前复验 ACTIVE、事务绑定、双修订、候选修订和冻结的音源身份。重放仅限同一候选、同修订和同一完整请求签名，须验证临时文件摘要。禁止读写已提交工程的渲染缓存或重放记录。候选变化或结束即作废旧试听并回收文件。试听不改工程、历史、锁或修订，成功、拒绝、错误、取消及过期请求均不得中止 ACTIVE。失败清理本次临时输出，普通候选写入和导出限制不变。

| 拒绝原因 | `error_code` |
|---|---|
| 非宿主或嵌套调用、任务绑定字段无效 | `candidate_operation_forbidden`、`invalid_transaction_binding` |
| 请求 ID 无效、主视图修订字段无效 | `invalid_request_id`、`invalid_revision` |
| 无 ACTIVE 或事务 ID 缺失或不符、候选修订缺失或过期 | `invalid_txn_id`、`stale_candidate_revision` |
| 任务或代际不符、主视图任一修订漂移 | `session_generation_mismatch`、`stale_expected_revision` |
| 目录或资源漂移、主工程待核对、同操作异签名 | `sound_catalog_drift`、`state_uncertain`、`request_id_payload_mismatch` |
| 窗口、尾长、取消 ID 非法，或渲染取消 | `invalid_range`、`invalid_duration`、`invalid_export_job_id`、`render_cancelled` |

## 离线计量与安全衰减

`export_wav`、`render_wav`、`render_bundle`、`txn_preview_render` 的 Master 真峰值取 `result.ebu_r128.true_peak_dbtp`，Bundle 取 `result.master.metrics.ebu_r128.true_peak_dbtp`。有限读数 P ≥ −0.3 dBTP 时在 **`result.suggested_master_trim_db`** 返回额外衰减 `−0.4 − P` dB，留 0.1 dB 余量。例如 +3.65 dBTP 时建议 −4.05 dB。低于门限、无有限读数或仅导出分轨时省略。沿用原 `suggested_gain_db` 与 `suggested_mix_deltas` 的含义。

上述操作可选顶层 `master_trim_db`，为 −120 至 0 的有限 dB 数，非法返回 `invalid_master_trim_db`。缺省或 0 跳过乘法。仅对本次 Master 输出在自动化和最终限幅之后、写入和计量之前施加恒定衰减，覆盖整段尾音。自动化不能覆盖该值，分轨、工程和候选不变。建议依据本次实际输出计算，不自动衰减或压限。采用建议后须重新渲染计量。试听或导出衰减不能替代 `txn_commit` 的原候选全尾验峰，沿用 `true_peak_rejected` 和严格小于 −0.3 dBTP 的门限。
