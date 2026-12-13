# 创作与曲式复核（EXPERIMENTAL）

Agent 按音乐意图组织动机、段落、声部和音色。绑定音色后可用 `music_inspect(view=sound_capabilities)` 查验可演奏范围与控制能力。按乐段写入后，可用 [MIDI 乐句复核](PHRASE_REVIEW.md)、曲式审计和渲染测量核对实际工程，再由 Agent 决定如何修订。

- Lite 空白工程可用 `music_project(action=set_timeline)` 设置 `meter_map`。首项从 beat 0 开始，与顶层拍号一致。后续按绝对拍位递增。
- `music_analyze(mode=midi, motif_pair=[...])` 比较同一工程的两段单旋律。每段给出 `track_id`、`start_bar` 和 `end_bar`，支持非相邻位置、跨轨和变拍。返回音程、轮廓、相对节奏与时值的比较。重叠音符或起音不足时报告对应状态。传入 `motif_pair` 时使用完整工程 MIDI 查询。
- `music_analyze(mode=form_audit, sections=[...])` 按实际工程报告段落活动、交接和写入覆盖情况。可提供同版 WAV 核对音频证据。每段使用名称或 ID 和零起算、右端不包含的小节范围。
- `section_flow` 给出各段的起音密度、声部占时、活动轨数和段间变化。`mean_velocity` 和 `velocity_span`（最大值减最小值）按段内新起音的所有 MIDI 音符统计。跨入该段的延音仅计入占时，无新起音时两个力度字段均为 `null`。
- `midi_after_sections` 记录审计范围后仍存在的新起音和跨界持音，可在整曲复核时定位尾段。
- `music_style` 与参考曲重编继续使用现有风格、曲式与配器能力。自由原创可直接使用工程写入、MIDI 回读和音频复核。

本次移除实验模式 `gestures`、`origins`、`develop`、`place`、`realization`、`sketch`，以及 `form_audit` 的 `sketch_ref` 路径。
