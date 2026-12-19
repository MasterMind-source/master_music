# 候选事务与原子复合混音

`discover().desktop_edit.version` 固定为 1，并通过 `sound_catalog_v2`、`mix_buses_v1`、`undoable_transaction_group` 等能力位协商支持范围；能力缺失时禁用对应调用（含候选听音优化）。对外沿用十个顶层 MCP 工具。

[混音扩展 0.2.5](MIX_V025.md) 通过 `mix_v025_bus_auto_v1` 协商分组、效果槽、发送与 Master 自动化、`txn_preview_render` 和 `suggested_master_trim_db`。下述最低版本按各特性单独使用时的要求列出，组合时取最高值。

共享请求信封含 task_id、session_generation、operation_id、expected_revision（Engine 的 engine_revision）、project_revision（Integration 校验）。幂等签名覆盖信封、动作、可信宿主 txn_id、candidate_revision 及规范化完整载荷的 SHA-256。同操作同签名重放结果，异签名拒绝。主视图事务字段为空。

- txn_begin 返回 txn_id、candidate_revision、catalog_revision，冻结资源摘要和预设身份。候选读写、内部回读、batch、PTC、缓存与记忆独立路由，失效 ID 拒绝。只允许递归可回滚白名单，禁改共享库、save、checkpoint 写入与恢复、undo/redo、生命周期及外部副作用。候选成功仅 staged 且只递增候选修订。普通候选操作失败或取消中止 ACTIVE。宿主只读试听 `txn_preview_render` 即使失败或取消也保留 ACTIVE。
- desktop_edit 的 action 为 mix_composite，载荷示例如下。
```json
{"tracks":[{"track_id":"t1","mix":{"gain_db":-3},"effects":[]}],"sends":[{"track_id":"t1","bus_id":"room","gain_db":-12}],"returns":[{"bus_id":"room","effects":[]}],"sidechains":[],"master":{"effects":[]},"dsp":{}}
```
  省略项保持原值，列表为对应范围完整替换。风格混音使用同一原语。一次克隆，校验 [2.0](PROJECT_2.md) 全图、预算和全部受影响轨道锁，失败零修改，整体一次提交。
- txn_commit 在同一写队列原子复验代际、双修订、候选修订、锁和[音源](SOUND_V2.md)目录修订、摘要及预设，漂移拒绝。ACTIVE → COMMITTING → COMMITTED 或 UNCERTAIN。持久化操作身份和摘要，只有成功提交返回保存回执。txn_abort 仅从 ACTIVE 到 ABORTED，手写先中止 ACTIVE。提交中断连不得推断回滚，冻结并 reopen 核盘，提交后 abort 不回滚。
- 单个 group_id 覆盖完整业务状态与记忆，含无轨道、轨序、绑定、总线、FX、自动化及时间线。比对排除 revision、dirty 和 ID 高水位，恢复只增不减，无变化空操作。写前限制双侧各 8 MiB、累计 32 MiB、64 条、pretty JSON 16 MiB，拒绝不动两栈。工程与记忆部分成功冻结对账。

## 软饱和效果与提交验峰

- `desktop_edit.version` 保持 1，`saturation_fx_v1: true` 表示支持 Schema 2.0 的 `saturation`。轨道、Return 和 Master 均可插入。含该效果的工程最低需要 Master Music 0.2.1，即使旁通也一样。0.2.0 拒开且不得覆盖，Schema 1.0 禁用。
- 参数范围及默认值为 `drive_db` 0～12（6）、`tone_db` −6～6（0）、`output_db` −24～12（0）、`blend` 0～1（1）、`enable` 0～1（1）。启用且有湿声时延迟 32 帧。检测源补偿压缩器前的插入延迟，推子自动化补偿推子前全部插入延迟，最终输出再叠加限幅器延迟。
- 可信宿主可在 `txn_commit` 传入 `verify_true_peak_before_commit: true`。引擎在落盘前计量完整候选 Master，含自然尾音。真峰值 ≥ −0.3 dBTP、尾音被截断、计量失败或缺少有限读数均返回 `true_peak_rejected`。该确定性拒交保留磁盘、主工程和历史两栈，桌面清除待提交记录。未传时沿用原提交行为。
- 实时 `locked_tracks` 由宿主传递，适用于普通写入、分组提交及两类撤销和重做。引擎比较前后路由，保护侧链目标和共享 Return 使用者。Master 和 Solo 变更为全局影响，普通 Master 求和不向其他轨反向传播。

## 输入增益与并行压缩

使用新参数前检查 `discover().desktop_edit.mix_v022_fx_v1` 和 `engine.mix.control` 中的同名布尔值。两处均为 `true`，`desktop_edit.version` 仍为 1。仅 Schema 2.0 支持以下参数。

- `music_mix.update` 的 `input_trim_db` 对应 `mix_set.input_trim_db` 和 `mix_composite.tracks[].mix.input_trim_db`。仅限普通轨道，范围为 −24 至 +24 dB。合成及输入 PDC 对齐后、插入效果前生效。省略时保留原值，工程中缺省时跳过乘法。
- `compressor.parameters.blend` 是 0 至 1 的线性湿声比例。湿声含 makeup，缺省或 1 沿用完整湿声路径，0 保留原输入。两端都不增加延迟。轨道、Return、Master 均支持。Schema 2.0 可通过完整 `effects` 列表设置多个压缩器或限幅器。旧接口对同类多实例使用完整列表替换，按 ID 的单效果编辑定位首个实例。协商 0.2.5 扩展后可按 `(node_id, slot)` 定位。
- 显式提供任一新字段（含 0、1、旁通、停用）时，原生工程和声明式 dump 标记 `minimum_app_version: "0.2.2"`。旧版 0.2.1 拒开。旧工程保持原序列化，`session_summary` 和 `inspect` 可回读所需版本，仅含 saturation 时仍为 0.2.1。其他效果已有的 blend 不触发升级。

### 离线增益衰减

`export_wav`、`render_wav`、`export_stem`、`render_bundle` 的 `result`（CLI render 的报告）可含顶层 `gr_stats`。以下 JSON Schema 约束此可选字段，保留其他导出字段。无对应实例或 Schema 1.0 时省略。Bundle 对同一个实例只报告一次，原 `metrics.active_ratio` 等指标保持独立。

```json
{
  "type": "object",
  "properties": {
    "gr_stats": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["node_id", "effect_id", "slot", "peak_gr_db", "avg_gr_db"],
        "properties": {
          "node_id": {"type": "string", "minLength": 1},
          "effect_id": {"enum": ["compressor", "limiter"]},
          "slot": {"type": "integer", "minimum": 0},
          "peak_gr_db": {"type": "number", "minimum": 0},
          "avg_gr_db": {"type": "number", "minimum": 0}
        }
      }
    }
  }
}
```

- `node_id` 取轨道原始 `track_id`、`return:<bus_id>`、`master` 或扩展分组的 `group:<bus_id>`。以节点和原始 `effects` 数组的零基 `slot` 识别实例，包含旁通槽位。限幅器无论位于哪个槽位，均在推子后按列表相对顺序执行。
- 每帧统计一次立体声联动的正衰减 dB，`peak_gr_db >= avg_gr_db >= 0`。峰值取最大值，均值为整段输出窗内每帧衰减 dB 的算术平均，含零衰减帧和实际导出的尾音。每个处理器按自身累计延迟对齐到 `[start_samples, end_samples + tail_samples)`。排除预滚、补偿填充和仅供检测的轨道及私有 Return 分支。
- 压缩器取软膝与 attack/release 平滑后的衰减 R，排除 makeup。部分湿声比例 b 的有效衰减为 `-20 log10(1 - b + b × 10^(-R/20))`。限幅器取实际施加的平滑增益与输出软膝增益乘积 g 的 `-20 log10(g)`，排除 drive。旁通、停用、压缩器全干和未触发时均计零。
