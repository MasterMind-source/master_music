# AIP-PHRASE-01 · MIDI 乐句复核（EXPERIMENTAL）

`music_analyze(mode=midi)` 从当前工程返回带 `session_id`、`revision` 的 `phrase_review`。窗口可用小节或拍位指定，零起算、右端不包含。`phrase_roles` 可显式指派 `lead`、`response`、`harmony`、`bass`、`rhythm` 或 `unassigned`。声部事实支持变拍，包括起音、跨小节时值、连奏空隙、主奏交接和声部互动。具备可比材料时，额外返回重复、近重复、移调、留白与应答的证据。

`voices` 最多返回 16 轨，优先保留窗口内发声轨。每轨新增以下字段。

- `velocity` 按窗口内新起音统计 `min`、`max`、`mean`、总体标准差 `stddev` 和 `distinct_values`（不同力度值的数量）。无样本为 `null`，单样本标准差为 0。打击乐同样统计力度。
- `cc_summary` 对窗口内新 CC 事件按控制器编号汇总 `count`、`min`、`max`。按事件数降序取前 8 个，平手按控制器编号升序。空数组表示窗口内无新 CC 事件，窗口前的控制器状态未知。
- `register_overlap` 每对只列一次，整份报告最多 4 对。有主奏时优先比较涉及主奏的配对，按音域重叠拍数和共同发声拍数排序。按共同发声时段统计两轨即时音高范围的交集与并集比例，并按时长加权得到 `overlap_ratio`。两轨即时中位音高的绝对差也按共同发声时长取中位数，得到 `median_pitch_delta`（半音）。报告附带 `shared_beats` 和 `overlapping_beats`。计算包含窗口内实际发声的延音，并按音符通道排除打击乐，支持混合通道轨。

`harmonic_clashes` 在通用结果中定位不同 MIDI 轨之间相距 1、11 或 13 半音的同时发声音符，支持无主奏、多主奏和变拍。排除纯鼓轨与通道 9，保留混合轨的有音高声部。音符交集裁切到查询窗口，包含跨入窗口的持音。仅纳入原始重叠时长至少 0.25 拍的配对，按重叠时长降序去重取前 8 条，每条包含 `beat`、`overlap_beats`、`interval_semitones`、`tracks` 和 `pitches`，轨 ID 与音高一一对应。扫描最多访问 100,000 个候选。结果基于 MIDI 音符区间，未计 CC64 延音或混响尾音，也不作审美判定。

Agent 可在确认写入推进修订后，针对实际写入范围最多发起一次有界 MIDI 回读。优先使用写入回执的 `written_range` 或其他明确写入范围，默认上限为 16 小节。变拍工程只有拍位可用时，上限为 64 拍。回读报告与当前会话及修订匹配时才附到成功回执，可附带 `locked_tracks`。回读失败时保留成功回执。显式 MIDI 分析直接返回其查询结果，Agent 依据证据和用户意图决定后续动作。

## 发声与连接复核

- `stem_audit` 可返回已渲染的分轨发声量与 `ensemble_balance`，以同一窗口的主奏和伴奏测量值作比较。Integration 的 `balance_option` 通过当前会话、修订和整组锁检查后，以 `backing_balance` 提供可选试听提示。仅在伴奏低于主奏超过 4 LU 或高于主奏超过 3 LU 时提示。分轨和伴奏组分别报告基于渲染峰值与推子范围的保守增益余量 `max_safe_boost_db` 和 `max_safe_backing_boost_db`。任一候选轨受锁时，整组候选均省略。
- `voices[].connection` 汇总可测单线条的 `adjacent`、`across_bar`、`eligible`、`median_gap_ms` 和样例拍位。它描述 MIDI 音符间隙。
- `music_revise(action=connect_phrase)` 使用明确的 MIDI 轨 ID、当前 `expected_revision` 和一组完整的小节或拍位范围。可通过 `breath_after` 指定须保留释放的音符绝对起拍。写入沿用操作 ID、会话校验、范围保护和撤回回执。

## 层级边界

- **Agent Core** 负责音乐意图、安全约束与锁、创作记忆。
- **Agent Loop / Desktop** 负责交互模式、默认 effort、PTC 编排与恢复。
- **Integration Middleware** 负责客观测量、能力探测和原子工具执行。可提供基于测量的试听提示，审美决策归 Agent Core。
- **Engine** 维护工程真实状态并执行 DSP 渲染。
