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
