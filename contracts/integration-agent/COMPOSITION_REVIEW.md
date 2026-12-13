# 作曲与合奏证据增量（EXPERIMENTAL）

沿用 AIP 的会话、修订、失败、恢复和锁定约束。以下为开发版可选扩展，旧结果缺字段视为无证据。工程小节从零起，范围右开，拍位使用工程绝对四分音符拍。

- `music_project(action=set_timeline)` 在 Lite 空白工程可附 `meter_map`。首项从 beat 0 开始且与顶层 numerator、denominator 一致。后续按绝对 beat 严格递增，分母为二的幂。先核实宿主和目标，成功后回读。既有轨道不通过此扩展重排。
- `music_analyze(mode=midi)` 的 `phrase_review.voices` 可含 `interaction`。统计与主奏同时起音、主奏持音中进入和间隙进入，音程接近只作线索。可在未筛轨、未裁剪的同一请求附 `motif_pair`，按顺序给两个含 track_id、start_bar、end_bar 的对象。用实际拍号在同一修订比较不同声部或非相邻材料，返回 `motif_comparison`，缺音或复调不给单线条结论。禁止据此推断写入授权。
- `form_audit` 的 per_section 附实际拍位、跨界延续、去重起音密度与配器进退。无 WAV 不作音频判断。`stem_audit` 可传与 midi 相同的 phrase_roles 作为本次角色声明，分轨可附 `note_evidence`，标明测量窗口及映射异常。干声探测、同轨窗口信号与合奏遮蔽风险彼此独立，窗口有声不能证明某音已响。
- Agent 的复核建议只用于选择下一步。每段一次自动修订的预算针对建议流程，显式用户编辑按原契约处理。缺失、冲突或过期时回读，不自动重放写入。旧版四小节建议继续兼容，节奏取自素材。

分轨的 shared_band_evidence 选实际共同发声窗口中最长一段的首秒，时间相对请求起点。比较低于 250 Hz、250–4000 Hz 和高于 4000 Hz 的能量比例，各频段较小占比之和记为 overlap。声道求均值后无信号或缺少共同窗口时省略。这只是粗略频段重合，不能据此认定遮蔽或调整增益。note_evidence 比较每次起音至释放前最多 250 ms 的分轨峰值，门限 −60 dBFS。

## 写入前的材料对照和写入后的段落回读

- 只读 `music_analyze(mode=sketch, sketches=[…])` 接受 2 至 4 个候选。每个用等长的 `pitches`、`starts`、`lengths` 表示 2 至 64 个音。MIDI 整数 0 至 127，起点为候选内非负四分音符拍，严格递增，时值为正，两者上限均为 1024 拍。拒绝重叠。可附 `name`、1 至 32 个 `palette` 标签、独立从零计拍的 `continuation` 单线条。后者与首句使用相同约束。无需落谱或创建临时轨。
- `sketch_review.profiles` 含首句音程、音域、首次峰值位置、休止比例，有发展句时附 `development`。候选间 `pairs` 的下标从零起。按位置比较有向音程、上下行方向、以首末起音间隔归一的节奏和时值。未匹配的尾部计入分母。标签按集合计算交并比，不推断声学差异、可用性或匹配程度。Agent 自行核对音源目录及映射能力。
- `form_audit.section_flow` 按所给段序返回 MIDI 事实。同轨音符裁到段内求时间并集，跨界持音计入占时，同轨同时起音按一次计。每轨给出占时、每拍起音、非打击声部的音高中位数。段级给出平均同时活动轨数、共同休止比例与前后占时变化 `1 − Σmin / Σmax`。缺席轨占时为零，首段或并集为零返回 null。它们不代表真实响度、音色区别或听者意见。
- Integration 可附 `composition_review`，指出相似材料、共享音色或相邻段占时变化最小处和突变边界。模型依据本次意图决定保留、调整或待听。建议没有写权限，不能替代目标、锁、修订检查或试听。Desktop 只公开当前工程可用的项目操作，后端继续拒绝切换绑定工程。工程保存、技术复核和真人听评独立记录。
- `form_audit.midi_after_sections` 给出请求内最迟结束拍 `end_beat` 及其后还有音符的 `voices`。每项含轨道、界外新起音事件数 `attacks`、跨界持音事件数 `sustained` 与最后释放拍 `last_release`。起音恰落在界点归界外，恰在界点结束不计。局部审计可有后续乐段，全曲审计需核实是否漏掉结尾。没有自动截断、续写或延长导出的语义。

## 2026-12-13 补充

- 候选允许附 `companion`，与主题共享起拍坐标，数组约束同主题。中间件在 `sketch_review.profiles[].interaction` 分别统计同起、持音中进入、空隙进入（含主题前）、末次释放及之后进入的次数。没有这条线时省略。此证据不为构想打分、不排序，也不比较其他任务的历史。
- `form_audit.sections` 优先用明确的 `name`。仅提供 `id` 或 `section_id` 时复用该标识作名称，不能省略三个字段，也不补写段落。段界仍须调用者提供。
- `music_sound(action=catalog)` 的大型目录保留原列表，另带 `index_columns / preset_index`，至多 256 条，截断时给出剩余数和搜索入口。Agent 只做上下文裁剪。建轨回执及摘要的 `role_hint` 复用 Integration 的角色判断，独立于工程角色。明确角色映射优先，未识别且可能受角色锁约束时保守阻止写入。临时交接用本次 `phrase_roles`，不改变持久角色或锁。

## 构思与落谱对照提案（EXPERIMENTAL，2026-12-13）

沿用 music_analyze。sketch 的候选逐项带 sketch_ref。realization 接受一个当前会话 sketch_ref 及已写的 sections，每段用 name、start_bar、end_bar、lead_track_id，可附 companion_track_id 和绝对 entry_beat。仅返回本次工程与修订的 realization_review。重复读取不推进修订、锁、写入预算或撤回历史。不得用失效引用代指另一构思。结果供 Agent 自主决策。

### 实现与限制

- 工程已打开时，成功的 `sketch_review.profiles[]` 各含 `sketch_ref`。引用绑定当前服务实例、会话、内容及候选位置。最近 32 项保存在中间件内存中。正常落谱后仍可引用，切换工程、重开、关闭或淘汰后请求返回 `sketch_ref_unavailable`。只能由调用者重新提交原始构思，禁止自动代用当前成品。无会话可进行原有的候选间比较。
- 草案可附 `turn`，按需声明 `layers / attacks / rest` 的 `increase / decrease` 和布尔 `handoff`。分别代表平均同时活动轨数、每拍去重起音数、共同休止占比和主奏轨 ID 变化。缺失不推断目标。按本次请求提供的 1–32 段升序非重叠范围回读，范围左闭右开。分段从零计小节，实际拍位由工程拍号图换算。主奏、伴奏必须是不同的现有 MIDI 轨。
- `realization_review.sections[]` 保留段界和主奏。比较入口取段首或显式 `entry_beat`，不含入口前已经起奏的音。以主题音数截取前缀，按对应草案音数比较 `theme / continuation`，紧接主题的材料另与两者比较为 `following_vs_theme / following_vs_continuation`。时值和节奏按首末起音跨度归一，按位置精确比对，轻微演奏变化也可能降低一致率。短缺和重叠分别报告 `insufficient_attacks / overlapping_notes`。实际起音偏移另见 `entry_shift`。不搜索最优片段，不判定偏离好坏。
- 有计划伴奏线、明确伴奏轨和可比主题时，`companion.planned / actual` 比较同一相对时间窗内的进入次数，同轨同刻只计一次。窗口最晚到计划两线末尾，受段尾和下一句入口限制，缩短时给出 `window_shortened`。段级占时分析仍覆盖完整段落。主线有起音的前后段给出 `change`，不连续时 `adjacent=false`。只在调用方标记 `check_turn=true` 的段核对其与前一列出段的方向，返回 `turn_check.planned / observed / differences`，未声明或不足时分别给出 `undeclared / insufficient_evidence`。底层段级数据保留三位小数，方向相符不等同于音频动态显著。
- 查询不应用修改，沿用 session_id 和 expected_revision 纠错。模型通过既有编辑工具落实调整。参见 [Integration 比较实现](../../music_integration/packages/core/realization.ts)、[服务回归](../../music_integration/tests/realization.test.ts)和 [Core 回执保留测试](../../music_agent_core/tests/phrase-loop.test.ts)。

## 相对构思与选材提案（EXPERIMENTAL，2026-12-13）

增量沿用只读 music_analyze。origins 接收尚未落入绝对音域的候选，输出本次会话的材料对照与引用。place 接受已选择的引用、音域和时间单位及取舍理由，精确换算，并返回已有 realization 可用的 sketch_ref。不会创建轨道、写音符、选预设或排序决策。旧 sketch 路径仍可独立使用。

### 接口与证据范围

- `mode=origins` 要求当前工程已打开。`origins` 为 2–4 个具备不同 `name` 的对象。每项含 `idea`、`color`、`theme`、`continuation`、`companion`，可选与 sketch 相同的 `turn`。三线均为 2–64 个顺序事件，每线至少两音。事件为 `[offset, span]`，offset 为相对同一基准的整数半音差（±127），空值 null 表示休止。span 为正数，最大 1024。主题与伴奏共用时间原点，发展句单独从零开始。
- `origin_review.profiles[]` 返回标识与声明、三线共同可映射的 MIDI 基准范围、主题进入、主题和发展句长度、音程、发展、伴奏起音位置计数和后句相对前句的起音速率。长度与速率含尾休止，伴奏位置以主题末音释放为界。`development_links.theme / companion` 分别对照发展句。最长连续同向同大小音程片段用零基音符索引 from 和 into、音程数 intervals、移调半音 transpose 和归一化节奏一致率 rhythm 表示。同长取来源位置最早、再取发展句位置最早。一个音程不足以判断节奏，rhythm 为 null。无共同音程则链接为 null。
- `pairs` 的 left / right 为名称。`shared_opening_intervals` 是相同有向音程前缀长度。`shared_opening_steps` 把各自第一次起音间隔作为单位，首项必同，只有再往后的匹配才提供比例证据。另报整句轮廓和节奏一致率、互动计数是否相同、双方都声明时的转折字段是否相同。相同计数不代表相同演奏。均无推荐分和默认胜者。
- `origin_ref` 按会话和材料内容生成，候选换位不影响引用。中间件内存最多保留 32 个，工程关闭、切换或服务重启后需重交材料。`mode=place` 显式传入 `origin_ref`、`root_pitch`（整数 0–127）、`unit_beats`（正值，至多 1024）与非空 `choice_reason`（至多 1024 字符）。`placement` 回显取舍，给出换算的 `sketch` 和 `sketch_ref`。只对发声事件输出数组，独立尾休止不产生音符。越域、末音释放超过 1024 拍、引用不可用均拒绝，不折八度或替补。引用与乐器实际可奏性分别验证。
- 两个模式沿用会话、修订校验，不写入工程和撤回栈，不能与已写乐段、指定轨或绝对草案混用。Agent 决定是否及如何落谱，后续仍用既有 `realization` 与写入契约。实现与回归见 [相对材料](../../music_integration/packages/core/origins.ts) 和 [服务测试](../../music_integration/tests/origins.test.ts)。

## 选材与声部路径增量（EXPERIMENTAL，2026-12-13）

在只读 origins 返回中提供去标题、去作者解释、引用可追溯的独立比较视图。可选的分段路径由 Agent 提出，中间件只核对跨度与声部关系，沿用 place 和 realization，不产生写入、不指定选择。

### 匿名材料与分段复核

- 兼容原始 `origins`。仍须明确给出 2–4 项和每项的三条材料线。新增允许省略 `name / idea / color`。缺省名由会话和内容摘要生成，供旧版成对比较和回执识别使用。缺数组报 `origins_required`，同名冲突仍会拒绝。引用只定位材料，不表达次序或倾向。
- 可选 `arc` 为 1–32 个数组。每行首项是相对小节长度，余项为这段会出现的不同声部编号。均为 1–65535 的整数，每段最多 64 个编号，跨段复用同一编号表示同一声部。只有长度的行表示此段计划全体休止。长度不是起止位置，编号不是乐器编号或工程轨 ID。只用于分析，不写入时间线。
- `origin_review.independent` 用白名单保留三条相对材料线、基准范围、音程、互动、发展来源、起音速率比、计划转折、声部路径和 `origin_ref`，不含文字标题、作者说明、颜色标签、原始序号或命名配对。展示顺序仍是传入顺序。隐藏作者信息与交换顺序是两个独立变量。正常评选不自动换序。
- 仅对无历史、无已知写入和恢复任务的空白工程，Desktop 发送独立评选请求时保留原始委托、工具、约束、工程快照及匿名卡片。必须是单独的 origins 调用。允许此前同修订、单独且明确为 invalid_input 的 origins 失败，保留错误码。其他工具、已成功提案、插入用户输入、未知错误或多工具调用沿原请求路径。窗口、持久化历史、后续模型请求保留实际对话。计时记录 `independentSelection` 标明本次是否隔离，不记录内容。复用本轮模型连接，未添加独立后台 Agent。
- `placement.sketch.arc` 保留所选方案。已有 `realization` 回读的 `realization_review.path_check` 按输入范围与首段的**小节**长度比（四位小数）、活动轨数、进入数和退出数分别列出 planned、observed 和 differences。比较左闭右开区间内实际 MIDI 占时，包括跨界延音。只对从零开始的连续分段按索引对齐，部分段返回 prefix 和 remaining，段数相同为 complete，无法对齐为 unaligned。complete 表示给定段数一致，不代表全曲无越界。未声明路径时不生成检查项。无声部到轨 ID 的映射，不据此推断具体乐器身份、音频可闻性或审美优劣。
- 见[分段分析](../../music_integration/packages/core/voice-path.ts)、[落谱对照](../../music_integration/packages/core/realization.ts)、[桌面请求测试](../../music_desktop/tests/context-lifecycle.test.cjs)。状态仍为 EXPERIMENTAL。

## 候选发展与整曲覆盖提案（EXPERIMENTAL，2026-12-13）

在只读 music_analyze 增加 develop 批量推演，携带原引用、收束、声部路径和可选音色需求。place 可附完整主题音程交叉核对，realization 增加范围、活动与收束证据。兼容无推演的现有调用，不新增写入或审美门槛。

### 调用与解释

1. 保留原 origins。新模式 develop 接收 2–4 项 developments。每项传同会话不同 origin_ref、按原相对单位写的 arrival、完整 arc，可选 palette（1–64 个音色需求标签）。不替调用者生成结尾。复用原三线，验证新增线至少两音。重算共同可用基准音域，四线都受时长限制。只缓存本次对照后的构思，先前引用按原规则保留。返回的 origin_review.independent 每项有新 origin_ref、来源 source_ref、arrival 和 arrival_links，后者分别从主题、发展句和伴奏寻找最长有向音程片段。没有联系也可选择。引用在同会话内与请求顺序无关。
2. origin_review.contrasts 用 left_ref / right_ref 标记配对。same_path 比较相对段长及活动、进入、退出的数量序列，不保证声部身份相同。palette_overlap 是标签去重集合的交并比，缺任一集合时省略。它不推断近义、音色可用性、听感相似或绑定。独立评选只看数值对照、材料和当前引用，不携带音色标签与原引用。推演与评价各用一次现有模型请求。Desktop 只在上一阶段全体原引用都获得一次推演、无跨修订且满足原隔离条件时投影第二次。缺案、额外调用、干预等回退完整历史。单独调用服务允许比较子集，不能据此声称已覆盖所有原案。
3. place 传推演后的 origin_ref，可带 choice_intervals，为主题相邻发声音符间完整有向半音差。核对相等返回 placement.choice_check=matched，缺省为 undeclared，冲突报 invalid_input / choice_intervals_mismatch，不产生落位引用，不猜测自然语言。相同音程不同节奏仍需由模型分辨。sketch 保留 origin_ref 以及换算后的 arrival 和声明的 palette。不能用对照正确替代实际工程回读。
4. realization 和显式传 sketch_ref 的 form_audit 复用同次 MIDI 分析，返回 realization_review。后者未逐段指定主奏时只给引用、路径和覆盖数据。coverage.status 区分 undeclared、unaligned、prefix、missing_activity、covered。remaining_sections 仅在可对齐时给出。empty_planned_bars 为承诺有活动而实际无占时的段首小节号，缺活动优先于 prefix。sustained_only_bars 为有占时但无新起音的段首，last_release 为全工程最迟 MIDI 释放拍位，after_sections 独立给出界外起音和延音。covered 只说明段数对齐且要求活动的各段有 MIDI 占时，不保证段长、分工、尾音边界、实际可闻或音乐完整。
5. arrival 按最终列出段的主奏、显式入口之后的末 N 音比较，N 为所选收束发声音符数。未对齐末段标 unlocated，不会搜索其他轨道或把未出现的音算作命中。沿用原始比较的不足、重叠与移调语义。主题、收束、工程保存和人工试听是独立证据。

## 构思形成（EXPERIMENTAL，2026-12-13）

1. music_analyze 新增只读 mode=gestures。gestures 接受 2–4 份匿名材料，每案只含 theme、companion 和可选的 arc。两线共用一个时钟，各有 2–64 个事件、至少两个发声。每个事件为方向与正时长（≤1024），可整条平铺或用二元组，不混用、不补缺。null 为休止，首次发声为 0，此后 -1、0、1 表示相对上一个发声的下行、同音、上行。arc 仍是相对段长及活动声部编号。此表示不约定音程大小、调高、拍号、轨数或真实声部分工。
2. origin_review.gestures 返回成对事件、gesture_ref 和 motion。onset_order 按两线较长总时长归一、保留六位小数，T/C/= 分别代表主题、伙伴、同时起音。overlap 和 shared_rest 为共同发声与共同休止时长占比，计入首尾休止及短线结束后的空白。这里度量书写时值，不含踏板、混响和音源包络。contrasts[].movement 独立比较两线方向序列、归一的起止位置序列、起音次序。双方有 arc 时再比较相对段长和各声部活动段序列的多重集，保留回归与替换差异，忽略编号。相等是逐项相等，无加权总分。
3. origins 可带 gesture_ref。profiles 与 independent 返回 motion，有来源时另带 gesture_check，核对同案运动草图与实际半音材料。develop 复用原副本，再核对发展后的路径。比较不代选，不据此改谱。引用限本会话，缓存最近提交的 32 份不同材料，关闭或切换后失效。过期报 precondition / gesture_ref_unavailable，可重提原草图。方向语义错误报 invalid_input / gesture_direction_required。沿用 expected_revision 校验，无工程修订或撤回记录。
4. 空白创作可多一次单独请求。Desktop 仅在单次分析、同修订、相邻步骤一一对应时继续投影，显示当前可用引用、匿名材料和对照证据。早前同阶段参数错误仅保留结构化错误码和修订。混合调用、缺引用或错序保留常规上下文。持久历史完整。直接 origins 路径继续可用。
