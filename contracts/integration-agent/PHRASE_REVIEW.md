# AIP-PHRASE-01 · 联合乐句复核

2026-12-13 · EXPERIMENTAL · 修订 4。Integration 提供测量、候选及范围执行，Agent Core 选择意图和范围。沿用 V2 的 `music_analyze` 和 `music_revise`。

## 语义与边界

- `mode=midi` 或 `form_audit` 的成功结果可含 `phrase_review`。沿用原请求的工程、轨道与范围，跨轨复核需省略 `track_id`。返回 `session_id`、`revision`、`evidence_layer=heuristic`、`status`。这份判断仅针对 MIDI，不证明音频实际可闻。
- `compared` 时，`start_bar / split_bar / end_bar` 为零基、右端不含的相邻乐句，`end_beat` 和音符位置使用工程绝对四分音符拍。只在恒定拍号且能识别单条主旋律时比较。按段扫描最多 16 个有旋律的窗口，优先返回首处完全重复，其次是首处近重复，再看节奏型重复，最后返回首对可比较乐句。8 小节按 4+4，4–7 小节取前 2+2。每句至少两次起音。
- `lead_track_id`、`backing_track_ids` 标出相关声部，伴奏 ID 最多 8 条，含贝斯、和声、弦乐，鼓不参与。以每拍 16 格比较音高、相对起拍、时值，忽略力度。完全一致标为 `repeat`。另按同音高、相对起拍误差不超过 1/8 拍一对一匹配，忽略时值。`matched_attacks` 是匹配数，`compared_attacks` 取较长音符序列的数量。后者至少为 4 且匹配比例达到 75% 时，非完全重复的乐句标为 `near_repeat`。其余乐句若开头两音匹配标为 `varied_return`，否则为 `different`。另给出 `same_ending`。重复时可附上未跨界、无叠音的末两个音符 `ending`。
- `backing_attacks / shared_attacks` 统计去重起音时刻及与主旋律重合的次数。`rests / answered_rests` 统计旋律释放后至少 1.5 拍的空隙及其中有伴奏新起音的空隙数。可附第二句未回应的首个 `open_rest`。`near_lead_notes / near_lead_track_ids` 表示与第二句旋律相距不超过两半音且重叠至少半拍的非贝斯伴奏音符数和相关轨道。齐奏、挂留和留白可出于创作意图。
- 证据不足返回 `missing_lead / multiple_leads / variable_meter / insufficient_phrases`。输入校验、执行错误和不确定写入继续走原工具的错误与恢复路径。缺字段、读回失败或工程与修订不符时，Agent 不据此提出具体改动，不重发原写入。旧消费者可忽略扩展字段。

## 旋律发展与混音建议

- `repeated_pattern` 独立于音高关系。对于 4+4 小节，在两句中各有至少 3 小节的起音数、首音所在四分之一区间、末次起音所在半小节一致时，报告共同节奏型和出现小节数。每个小节至少要有 2 次起音。这个提示不表示有意反复的钩子必须重写。
- 当答句每小节是独立单声部，伴奏含至少 2 个音级，合并旋律音级后能识别大或小三和弦时，可携带四小节 `answer_context`。Integration 可从符合条件的同通道素材生成 `options.development`，Agent 经范围检查后以 `development_idea` 展示，起音数量可能与原谱不同。它只供核对和试听，不代表整段覆盖授权。跨小节音符、复调、变拍及受锁目标不得据此替换。

- 完全重复或近重复的 4+4 乐句可返回 `development_bars`。仅给出第二句中间两个小节中各有 3–8 个单声部音符、无跨界、旋律音级包含在该小节伴奏 2–4 个音级内的素材。这个音级集合不能代替逐拍和弦确认。Agent 的 `develop_phrase` 可附 `development_idea`，在现有音域内变化走向和节奏。锁定时不向模型转交旋律候选。调用方应核对实际和声、保留其他音符与 CC。
- `stem_audit` 的 `ensemble_balance` 用同一时段的已渲染分轨文件作比较。仅对未筛轨、非独奏、有单一可闻主奏且伴奏与之有可比较发声窗口的场景启用。已识别的贝斯、和声、弦乐、鼓按原增益逐样本相加，最多 16 轨。两组分别通过 FFmpeg loudnorm 输入统计测量。记录 `lead_lufs`、`backing_lufs`、`backing_minus_lead_lu`、伴奏真峰值及分组轨道 ID。不含未识别的音轨及总线动态处理。无可用解码器、静音、时长不足或超出轨数时，不虚构响度值。
- 成功测量后优先以整组结果判断。需要突出伴奏时，Integration 的 `balance_option` 经 Agent 检查修订与整组锁后，通过 `backing_balance.candidates` 给出一组同幅调整后的绝对推子值，试听参考为伴奏较主旋律高 1 LU。增幅受所有声部、总线余量和伴奏真峰值共同限制。任一目标受锁、静音或独奏时不提供整组调整，不自动写入。不与分轨建议叠加。
- `stem_audit` 保留原测量值，并为已渲染的分轨提供 `target_relative_rms_db`、`volume_db`、`muted`、`solo_active`。没有可用整组测量时，Integration 在同一工程修订下按共同发声窗口比较，目标差距至少 3 dB 时，最多给一个 `backing_balance.candidate`。其 `audition_volume_db` 是整轨推子绝对值。建议增幅最多 6 dB，推子上限 +6 dB，按当前分轨峰值与总线峰值分别预留 3 和 2 dB。余量不足 1 dB 时不建议增加。没有共同发声证据、静音、独奏或目标轨任意区间受锁时不建议。此估计无法保证调节后的叠加峰值，须按授权试听并重测，禁止将增量重复叠加。

## 决策与验收

Agent 在当前执行器内保留至多 256 组按工程和声明乐段（缺失时按观察范围）记录的建议，交接主奏不重置。一次相关写入或批次至多补一次只读分析，不推进全曲审计门控。例：主旋律锁定且两句完全重复，`phrase_decision.action=vary_backing` 只列未锁定的伴奏。未锁定也须遵循用户意图与确认范围。`ending_idea` 只是一对可供试听的建议音符，不能作为整段替换负载。相同声部复核后给出 `compare_and_audition`。Engine 持有实际工程，建议不更改修订、锁或撤回历史。

证据见 [Integration 夹具](../../music_integration/tests/phrase-response.test.ts)、[执行器回归](../../music_agent_core/tests/phrase-loop.test.ts) 和 [桌面会话](../../music_desktop/tests/context-lifecycle.test.cjs)。跨拍号、跨段动机、多主奏与用户试听偏好留待验证。

## 乐段角色和节奏证据（EXPERIMENTAL）

`music_analyze(mode=midi)` 可传 `phrase_roles`，按轨 ID 为当前范围声明 `lead / response / harmony / bass / rhythm / unassigned`。按乐段重复查询可表达主奏交接。声明只覆盖本次分析，工程角色和锁定不变。无法辨认主奏时仍报告各轨客观证据。

`phrase_review.voices` 按轨提供去重起音、时值集中、相同小节起音形状、音域、跨小节延音与数处拍位。可选 `lead_handoffs` 表示参与乐句的主奏轨发生交接。变拍仍保守退出旧版成对旋律判断，轨道节奏证据使用实际小节线。可用 `phrase_intent=preserve` 声明有意保留，或用 `phrase_intent=verify` 复查后待试听。

`transposed_by` 只在两句保留全部起音和时值且整体移调时给出半音差，留给 Agent 判断是模进还是需要发展。`music_arrange(action=apply_arranger_stage)` 可用 `lead_context_track_ids` 选择当前乐段供伴奏参考的主奏，空数组表示有意无主奏。该列表只供读取，所列轨道从写入目标排除。

## 连接与范围执行（修订 4）

- `phrase_review.voices[].connection` 是当前选择中单线条的 MIDI 证据。可测时有 `adjacent / across_bar / eligible / median_gap_ms / examples`。邻接统计先排除局部显著停顿，候选还排除短奏、重复音及无需延长的音。复调、混合通道、打击通道或事件不足时无候选。这里没有测量音频起音或采样释放包络。
- `music_revise(action=connect_phrase)` 要求明确的 MIDI 轨 ID、当前 `expected_revision` 和一组完整的 `start_bar/end_bar` 或 `start_beat/end_beat`，沿用操作 ID 和会话校验。可传 `breath_after` 指定须保留释放的音符绝对起拍，最多 128 个。每项须在所选范围内唯一匹配，容差 1/1920 拍。不得附带替换音符或 CC。跨界音符、不可撤回的宿主拒绝写入。
- Integration 用真实速度图、局部起音间距、音程和原占时计算目标释放，仅延长符合意图的音，保留音间分隔。无变更返回 `no_op_reason`。写入复用受保护的 MIDI 范围替换，返回 `range / changed_notes / changes`（前 32 个，按起拍及音高定位）和保护、撤回、修订回执。区内事件 ID 可能重建，编辑后回读当前工程。每个乐段默认一次自动建议，显式修订后以 `phrase_intent=verify` 复查。没有自动连接、自动降伴奏或审美合格语义。
- `options.development / options.ending`、`response_overlap / close_register / shared_attack_pressure` 与分轨 `balance_option` 由中间件提供。旧回包不在 Agent 内补算。诊断不改变锁、修订或历史。参见[执行与撤回测试](../../music_integration/tests/phrase-connection.test.ts)和[只读候选测试](../../music_integration/tests/phrase-options.test.ts)。
