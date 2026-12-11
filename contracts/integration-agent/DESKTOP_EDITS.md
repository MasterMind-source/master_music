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
