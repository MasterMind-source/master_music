# 桌面编曲编辑增量（PROPOSED）

本增量已在 Lite、Integration 和 Agent 开发版实现，尚未冻结为跨版本契约。现有 V2 顶层工具仍为十个。

- 先用 `music_inspect(view=discover)` 查看 `desktop_edit.version`。当前实现支持版本 1。Integration 在引擎启动时检查能力，旧 Lite 和 Ardour 接到这些新动作时返回 `desktop_edit_unavailable`。
- `music_inspect(view=clips,track_id)` 读取乐器轨的片段源。片段的 `start`、`length`、`source_offset` 以四分音符拍为单位。音符的 `start` 和 CC 的 `beat` 均相对于源。裁剪保留窗外事件。传统 MIDI 查询和导出仍按工程时间投影。
- `music_arrange(action=desktop_edit)` 需要 `track_id`、`session_id`、`operation_id`、`expected_revision`、`edit_action`。apply 使用 `edit_steps`，1 至 128 个步骤按顺序共同提交。undo、redo 传空数组。使用 Integration 返回的修订作为下一次写入条件。相同操作 ID 仅用于重试相同请求。
- 轨道步骤包括 track_rename、track_copy、track_delete、track_reorder（index 从 0 开始）。乐器片段支持 clip_create、clip_place、clip_copy、clip_split、clip_transfer、clip_delete。复制分配独立的轨道、片段和音符 ID。跨轨移动保留原有对象身份。
- clip_notes 的 notes 数组接受新增音符，以及带 note_id 和 action=update/delete 的操作。一次多选手势提交一个步骤。音高范围为 0–127，界面写入力度为 1–127。CC 不随音符力度修改。
- 音频导入使用 `action=import_audio` 与任务内的 media_ref，由桌面主进程复制用户选择的 WAV 或 FLAC 到任务目录。audio_place 的 position_samples、offset_samples、length_samples 均以工程采样率的**帧**计。audio_copy、audio_split 使用工程中的绝对帧位置。audio_delete 只移除片段引用。源文件保持不变。`music_inspect(view=audio_regions,waveform=true)` 返回每片段至多 256 个峰值。
- 撤销历史属于当前打开的工程会话，最多 64 项、32 MiB。摘要中的 edit_history.undo 和 redo 是下一次操作所属轨 ID，无可用记录时为 null。对已变更的相同轨道拒绝覆盖，轨道次序有依赖时也检查次序。批次失败不发布局部修改。过期修订或历史冲突须先读回，分别返回 stale_expected_revision 或 edit_conflict。
- 涉及受保护轨道的手动与模型请求均经同一锁检查。无法确定全部影响范围的撤销、重做和排序作保守处理。单写者文件锁仍由 Lite 持有。

旧轨的散装 MIDI 事件在 clips 查询中显示为只读视图 @legacy，首次事务编辑时分配持久片段 ID 并保留首次迁移备份。单个 apply 批次中，clip_id=@created 可引用紧邻上一步返回的 clip_id，用于同一修订中创建片段并写音。

## 选区相对力度（PROPOSED）

- `music_arrange(action=adjust_velocity)` 使用 `track_id`、`start_bar`、`end_bar`、`velocity_delta`、`expected_revision` 和 `operation_id`。小节按工程时间线解释为零基、右开区间，增量为 -126 至 126 的非零整数。支持该动作的引擎在 `desktop_edit` 能力下声明 `velocity_patch: true`，通过原有事务提交只含 ID 和力度的补丁。老式轨道的散装音符可直接更新，保留原有存储形态。
- 对所指乐器轨内完整落在区间里的可见音符修改力度，限幅至 1–127。保留从裁剪窗外延入的音和跨选区边界的音。多个片段一次提交，结果包含 `notes_changed`、`boundary_notes_skipped`、`notes_clamped` 和修订。没有实际变化时返回原修订。相同操作 ID 可重试原请求。
- 引擎可在 `edit_history` 摘要中声明 `undo_track_only`、`redo_track_only`。仅表示对应历史项只恢复其注明的音轨、且不改轨序。客户端以同工程、同修订的摘要核对该声明，再按整轨检查保护锁。缺少声明或无法核对时沿用保守保护。

## 贝斯选区重编与试听（PROPOSED）

- `music_arrange(action=preview_bass_range)` 以 `track_id`、`start_bar`、`end_bar` 和 `expected_revision` 为输入。可用 `chords` 指定每小节一个循环和弦，或沿用当前编曲蓝图覆盖选区的和声。首版支持固定拍号、最多 8 小节及 24 秒的已绑定贝斯轨片段。生成器本地运行。
- Lite 声明 `desktop_edit.range_preview` 后可在项目副本的内存状态上试跑同一个音符事务，并按相同采样范围渲染原版和候选主混音。试跑保留原工程的修订和撤销栈。选区内完整的可见音符可替换，跨界音符、隐藏事件、CC、混音及其他轨道受保护。
- `apply_bass_preview` 使用候选 ID、原始轨道和小节、预期修订及操作 ID。只提交该会话最近一次成功生成、且基线仍匹配的候选。应用使用同一音符事务和写入锁，可在编曲台撤回。桌面的应用入口由用户触发。
- `discard_bass_preview` 使用候选 ID，释放该会话对应的候选和临时试听产物。过期 ID 可重复舍弃。

## 参考资产和声与试听批注（PROPOSED）

- `list_reference_bundles(include_harmony_sources=true)` 追加可选和声来源摘要，原有清单字段继续有效。贝斯预览可传 `reference_harmony`，包含已确认资产的 `bundle_id`、`calibration_revision` 和零基 `start_bar`。目标选区长度决定读取的连续参考小节。手填和弦和参考和声二选一。
- 候选回执包含参考资产 ID、源哈希、校准版本、参考小节范围及所用的和弦。每个参考小节提供一个和弦，映射至对应的目标小节。未识别的和弦或不连续的小节返回可重选的提示。应用前再次核对资产有效性及和声依据。
- 桌面试听批注记录听到的 A/B 版本、工程修订、轨道和工程拍位，保存在当前创作的本机工作台数据中。用户可以定位播放位置或将批注带入对话草稿。批注操作与 MIDI 写入使用不同入口。

## A/B 响度与音量匹配（PROPOSED）

- `preview_bass_range` 的 `loudness` 以同一工程采样范围报告原版与候选的集成响度和真峰值。范围由 `start_sample`、`end_sample`、`sample_rate` 标识，采样区间右开。指标分别以 `integrated_lufs` 和 `true_peak_dbtp` 表示，不可用的值为 `null`。
- `status` 区分可用、静音、低于测量门限、不足一个 400 ms 响度块和测量不可用。两版数值都可用时，`match` 提供同一目标响度、−1 dBTP 参考上限和两版各自的衰减建议。预览文件仍保留各自的原始音量。桌面仅在用户开启匹配后将衰减作用于播放器。

## 长工程选区与 MIDI 分页（PROPOSED）

- `music_inspect(view=summary, track_name=...)` 从整个工程按完整名称查找，只返回匹配的轨道摘要、各轨在工程中的位置和匹配数。`view=clips` 可用 `include_notes=false` 读取几何信息，或用 `clip_id` 精确查找。
- Lite 声明 `desktop_edit.scoped_inspection` 后，`view=midi_events` 可读一条 MIDI 轨在指定半开小节或拍位范围内的音符或 CC。可用 `clip_id` 将范围收窄到片段内。回执包含轨道 ID、版本、实际拍位和小节、最多 16 项事件及 `page.next_offset`。续页沿用原范围、`session_id`、回执 `revision` 作为 `expected_revision` 以及下一偏移。
- 使用工程拍位返回与范围相交的音符，保留音符本身的起止；CC 按拍位纳入半开区间。片段的音符与 CC 先应用片段裁剪与放置规则。空交集以 `range_disjoint` 表示。
- 桌面对话快照附带选中对象与实际交集范围的简报，成功的 MIDI 分页回执可定位到编曲台。定位时核对当前轨道和片段是否存在。

## DAW 选区交接（PROPOSED）

- Lite 声明 `midi_export.range` 后，`music_audition_render(action=export_midi)` 可按半开范围导出 SMF 1。交接包用工程小节作为范围，MIDI 以选区起点为零拍，分轨以同一起点为零帧。暂无选区能力的引擎返回 `midi_range_export_unavailable`，无范围的整曲导出继续可用。
- MIDI 在零拍写入起点生效的速度、拍号和已有 CC 状态，保留区间内的事件。跨界音符裁至边界。已按下的踏板在区间末尾释放。速度线性变化仍按 SMF 的离散速度事件近似。
- 交接包在同一工程修订上读取分轨和 MIDI，另存 `交接清单.json`。清单包含源工程范围和轨名映射，文件名使用序号避免同名覆盖。导出过程保持工程修订和历史不变。

Lite 声明 `desktop_edit.undoable_midi_range` 后，`music_revise(action=range_replace)` 通过同一轨道撤回历史提交。散装 MIDI 保留原有音符、CC 编辑语义。片段轨支持仅替换非空音符候选，保留 CC、片段不可见内容与跨边界音符。撤回仍需按整个目标轨核对锁和历史冲突。

2026-12-13 增量。clip_notes 传 note_id 时必须明确 action，更新需提供完整的 pitch、start、length、velocity。缺少动作返回 ambiguous_note_action，不得将 ID 更新误作追加。撤回和重做携带明确 expected_revision 时按历史头去重，同一修订重复请求仍受保护。

## 受控 MIDI 导入（PROPOSED）

继续使用十工具配置。以下两个 `music_arrange` 动作均须独立调用，禁止放进任意层级的 `music_batch`。要求打开 Lite 工程，且 `desktop_edit.version` 为 1、`undoable_project_merge` 为 true。

1. 可信宿主用 Integration 导出的 `new MidiStagingStore(taskRoot, engineBinary).stageFile(selectedPath)` 暂存用户选定的 .mid 或 .midi。任务根目录须与该任务 MCP 的 WORKSPACE 一致。每份文件上限 16 MiB。宿主仅传递返回的 `staged_ref`（UUID v4）和 `source_sha256`（64 位小写十六进制）。取消时宿主可用原引用调用 `discard`。MCP 不接受来源路径。
2. 只读动作 `preview_midi` 接收上述两项，可选 `track_indexes`（按提交顺序排列、零基、不重复，默认选择所有含音符、CC 或弯音的逻辑轨）、`timeline_policy`（默认 `keep`）和 `trim_leading_silence`（默认 false，开启后以文件首音为零拍）。返回 `logical_tracks`、两张时间图及点数、源前导静音、原始网格对齐统计、预检令牌 `preview_id`、`expected_revision` 和生效的选项。每张图最多 128 点，起点为零，之后严格递增。已有轨道时仅允许 `keep`，空工程也可用 `apply` 同时采用两张图。导入后总轨数最多 64。
3. 每轨使用首音对应的 GM 程序，缺省为 0。旋律匹配可用 SF2 的 bank 0，通道 9 匹配 bank 128 的相同程序，缺失时仅尝试该鼓库标准套件。无法绑定的选轨列在 `missing_instrument_indexes`，提交前须补齐音源或调整选轨。改变来源、选轨、选项、音色或工程修订后重新预检。未提交的令牌仅在本次服务进程有效。
4. 写动作 `import_midi` 原样带回来源、令牌、选轨、选项及 `expected_revision`，新增 UUID v4 的 `import_id`。如使用 `operation_id`，每次新导入另取新值。Integration 独立读取 Engine 修订，以一次可撤销 merge 新增所有选轨，首轨 ID 用作撤销和重做游标。成功回执含 `track_ids`、`source_revision`、当前 `revision`、轨道和时间线摘要。对账成功后清理暂存，`cleanup_pending` 为 true 时可用原请求重试清理。
5. 丢响应时沿用原请求全部业务参数。若返回 `uncertain`，保留暂存并重新打开工程再核对，重开会清空内存历史。进入新会话后使用当前会话 ID。已撤销的导入必须重新暂存、预检并生成新 UUID。

MIDI 和参考曲选轨共用工程级持久回执。新回执使用 `digestVersion: 2`，核对音符、CC 顺序、弯音、音色绑定及混音，写入时间线时同时核对速度图和拍号图。无版本号和版本 1 的回执继续按原摘要算法读取。操作缓存仅检查请求是否一致，每次重放都核对当前工程中的轨道和摘要。

## 0.2.2 批次 1B · 混音与审计

沿用十个 V2 工具。`music_inspect(view="summary")` 的 `mix_v022_fx_v1` 汇总引擎的两处声明。写入轨道 `input_trim_db` 或压缩器 `blend` 还要求工程为 2.0，范围及槽位语义见[引擎混音契约](../engine-integration/CANDIDATE_MIX.md)。

- `music_analyze(mode="stem_audit")` 在顶层、`master_audio` 和 `stems[]` 标注 `render_tail_mode`。`zero_tail` 指仅计量请求区间，尾音追加为零。无法指定尾音的旧提供方标为 `engine_default`。两者都不能用作完整提交验峰。普通音频导出区分 `natural_tail`、`truncated_tail` 和 `engine_default`。提交时由引擎独立计量完整候选 Master。
- `stems[].ebu_r128` 保留引擎返回的 `integrated_lufs`、`lra_lu`、`true_peak_dbtp`、`rms_dbfs`。Schema 1.0、未渲染或缺计量的分轨显式返回 `null`。旧工程仍保留 Master 计量。顶层 `gr_stats` 来自 Master 渲染，`stems[].gr_stats` 来自各自分轨渲染，无实例则省略。不要合并累加。
- `master_audio` 和已分析的 `stems[]` 在相对比例 `spectrum_bands` 旁增加 `spectrum_bands_dbfs`。频段依次为 `sub/low/low_mid/mid/presence/air`，边界为 20、80、250、800、2000、6000、20000 Hz。沿用原分析窗口，单边 FFT 能量按 FFT 长度、实际 Hann 窗平方和、通道数及分析帧数归一化，按功率换算，最低 −120 dBFS。`spectral_tilt_db` 取 `10 log10((presence + air) / (sub + low))`，使用取整及限幅前的线性功率，任一侧为零时为 `null`。旧字段保持兼容。
- 候选中的 `music_batch` 执行失败返回 `error_code="candidate_step_failed"` 并中止整个候选。`details.failed_step_index` 是外层零基索引，`step_path` 为由外到内的零基索引数组，`original_error_code` 为叶步骤错误码，`field_path` 为首个校验字段相对叶参数的路径，`validation_details` 保留脱敏后的原始明细。没有校验明细时省略对应字段。预检拒绝保留原错误码。普通批次仍按 `stop_on_error` 执行，首次失败的同组字段放在结果顶层，所有步骤响应仍可在 `steps[]` 中查看。

## 0.2.2 批次 2 · AI 混音优化回执

桌面继续调用 `optimizeMix(id, pick, note, revision)`。接口只返回宿主确认的结果，失败沿用现有错误通道。模型只可使用 `music_inspect`、`music_mix`、递归受限的 `music_batch` 和本地只读 `music_skill`，关闭 PTC。十个 MCP 工具及引擎 RPC 集合保持不变。

宿主在候选事务前读取全量调音台、预跑 `stem_audit` 和单独计量全尾音原版。模型只接收客观审计摘要、当前混音、用户方向、锁轨及可用参考音频特征。审计摘要序列化后最多 6144 UTF-8 字节。`omitted_count` 只数未纳入的分轨（含 Return），`omitted_pair_count` 数省略的热点对，`gr_omitted_count` 数当前读数省略的处理器实例。零尾音分析与提交验峰相互独立。提交固定要求引擎对含自然尾音的候选执行 `verify_true_peak_before_commit: true`，真峰值须低于 −0.3 dBTP。

### 批次 3 消费的 MixResult

| 字段 | 显示与交互 |
| --- | --- |
| `revision`、`group_id?`、`no_op` | 仅非空提交有分组。撤销或重做前仍须核对当前工程修订与 undo/redo 栈顶分组。空提交的变化数组为空，计量沿用原版。 |
| `before`、`after?` | 两个全曲 Master 读数使用 `integrated_lufs`、`lra_lu`、`true_peak_dbtp`、`render_tail_mode`、可选 `gr_stats[]`。按 `node_id` 和零基 `slot` 定位同类实例，展示 `effect_id`、`peak_gr_db` 和 `avg_gr_db`。缺项显示“不可用”。提交成功后复测失败仍有回执，省略 `after`。 |
| `touched_track_ids` | 按工程轨序列出直接改变参数、发送或混音自动化的普通轨道。共享通道单独列示。 |
| `changes[]` | 每条含 `target`（`track/return/master/routing`）、`id`、`field`、`before`、`after`。字段包括 `input_trim_db/volume_db/pan/mute/solo/effects/sends/automation/bus/sidechains/dsp`。FX、发送、侧链和自动化保留完整有序列表。Return 增删用 `bus` 表示，缺省侧为 `null`。缺省 Trim 与显式 0 分开记录。 |
| `reason`、`reason_source` | `model` 表示末条模型说明，`host` 表示缺少说明或空提交时的宿主事实摘要。前端以纯文本展示，只用 `changes` 判定实际变更。 |
| `locked_track_ids`、`limitations[]` | 展示跳过的锁轨、单轨鼓组处理限制和提交后读取异常。主视图回读失败时使用同一写队列内最终候选快照，且仅在确认提交后返回。 |

混音预审计直接走宿主 MCP 客户端，绕开工程记忆同步、一般对话和角色缓存写入。候选保留实时锁与读写预检。混音专用的 `.mix-commit.json` 只存引擎提交身份，供重开核验。提交结果不确定时保留原有待对账日志，冻结写入，重开后核对磁盘，不重放混音。

## 0.2.2 批次 3A · 调音台与短期试听

调用 `window.desktop.mixerEdit(taskId, edit, revision)`，成功后刷新 `summary`。每个编辑都带 `target`（`track/return/master`）和通道 `id`（Master 固定为 `master`），经一次公开 `music_mix/mix_composite` 提交。保留无 action 的 `gain_db` 和 `effect` 调用。新操作按当前 `effects[]` 的零基 `index` 定位，可分别编辑多个压缩器。

| action | 附加字段与约束 |
| --- | --- |
| `add` | `effect: { effect_id, parameters?, bypassed? }`，可选 `index`。默认插在首个 Limiter 之前，Limiter 只能追加到链末。 |
| `remove`、`move` | `index`。删除压缩器会同时清除指向该通道的侧链。移动另传 `direction: "up"或"down"`，禁止移动或跨过推子后的 Limiter。 |
| `bypass`、`parameters` | `index`，分别传 `bypassed: boolean` 或要合并的 `parameters`。Chorus 支持 `rate_hz/depth_ms/feedback/width/blend`，Delay 用 `hp_freq/lp_freq`（也接受 `hp_hz/lp_hz`），Compressor 支持 `blend` 0–1。 |
| `sidechain` | 目标须有压缩器。`source_id` 传音轨或 Return ID，传 `null` 解除。侧链作用于目标通道，由引擎检查路由环。 |
| `trim`、`pan`、`mute` | 普通轨 `input_trim_db` 为 −24 至 +24。Return 使用 `pan` −1 至 1 或 `mute` 布尔值。 |

整轨锁沿用 `lockScope(taskId, {target: track_id, start_bar: 0, end_bar: 512, reason: "混音锁"})` 与 `unlockScope(taskId, scope_id)`。仅解开对应整轨锁，保留其他范围锁。

- `optimizeMix` 的 `MixResult.before_audio/after_audio` 是可选的普通媒体 URL。两个全尾音读数仍在 `before/after`。空提交复用同一次渲染。若复测失败或无法签发，查看 `limitations`。
- `alignment.enabled` 为真时，`target_lufs` 取较低读数，`before_gain_db/after_gain_db` 均非正。播放器音量可乘以 `10 ** (gain_db / 20)`。任一读数缺失或非有限则禁用，目标为 `null`，两侧增益归零。
- `previewStatus(taskId, url)` 返回 `ready` 或 `preview_expired`。`monoCheck(taskId, url)` 从该任务的普通双声道 WAV 生成单声道，返回 `{status:"ready", url}` 或 `{status:"preview_expired"}`。每个任务共用 3 个普通 URL，有效期 1 小时。过期、淘汰或释放时只停用相关试听，分组历史操作独立可用。
- `eqCurve(effect, summary.timeline.sample_rate, bypassedBands?)(hz)` 返回 dB。可选单段旁通列表使用 `low/band1/band2/band3/band4/high/hp/lp`，仅影响只读曲线。整效果旁通遵循 `bypassed` 或 `enable < 0.5`。
