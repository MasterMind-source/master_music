# 乐句连续性与 Agent Core 精简

2026-12-13。承接[作曲与编曲对照](COMPOSITION_AND_ARRANGEMENT_PLAN.md)。先复现、迁移，再以同一份工程和独立新作分别验证。沿用十工具协议和实验接口。

## 职责和实施顺序

| 责任人 | 承担 | 不承担 |
|---|---|---|
| Agent Core | 理解委托，构思旋律、和声、配器和发展，选择材料与演奏意图，结合回执决定保留、修订或待听，管理授权与修订预算 | 音符变换算法、预设索引、响度算式、检测阈值、筛选段落的数值运算 |
| Integration | 音源目录与能力、材料比较、分段及声部测量、演奏连接与动机变换候选、混音候选、限定范围执行和保护回执 | 代替模型选曲、决定风格、自动套用候选或保存第二份工程状态 |
| Engine | 唯一工程、渲染与撤回历史，提供事件和实际音频 | 审美评价 |
| Desktop | 任务、选区、交互、回放、保存及恢复，装载共享 Agent 指令 | 独立编写创作策略 |

1. 移走 Agent 内部的音高重排、回应节奏、尾句变形和增益计算。兼容旧回包，缺少候选时不在上层重新构造。移走目录索引构造和比较统计。精简指令，保留自主作曲及按证据复查，禁止靠指定预设、固定乐段数或随机化制造差异。
2. 复算 28 首中可比较的主线 MIDI 和分轨。分离音符释放空隙、分轨实际衰减、合奏静默和设备卡顿。短间隙不必一律连接，保护断奏、换气、长休止、重复音和不明复调。
3. 复用联合回读和受保护的局部编辑。模型选定轨道、范围和连贯意图，中间件计算保守的时值变化，默认不改起音、力度、音高、CC、混音及其他轨。使用同一工程及修订，拒绝过期或越界写入，验证去重、撤回与重做。
4. 同一作品只在副本执行公开能力，脚本只负责调用、渲染和校验。对照冻结原谱、同版本重渲染与调整版。另用原提示、独立空工程、ww 与 gpt-6.2-sol 在 Electron 运行五次，模型自主作曲、编曲与混音，不补谱。记录真实失败和未覆盖项。
5. 按顺序执行 make test、make test-desktop。试听和技术数据分开记录。收敛第一候选偏好需要比较最终实际写入的材料。合奏连贯性、力度、节奏和和声的表达价值由听评判断。

## 验收口径

比较相邻起音距离不超过 1.5 个四分音符拍的片段，记录 MIDI 间隔和下一起音前 40 ms RMS。100 ms 与 −60 dBFS 只用于复现旧测量，不作为生成目标。检验段内、跨小节及跨段的变化，排除变更范围外的副作用。旧版 28 首的第一候选命中 23 首，第一主题轨使用长笛或单簧管的 20 首有 851 个邻接，590 个空隙超过 100 ms。声明主奏交接后仍应区别主题轨和当段主奏。

## 2026-12-13 实施结果

[试听对照与全部新作](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/试听对照.html) · [逐次验收表](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/验收与试听.md) · [工程、分轨、MIDI 与原始运行记录](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/工程与分轨.zip)

### 先复现再分层

1. 旧作 20 条可比主线的 851 组邻接中，590 组空隙超过 100 ms，跨小节 198 组中有 160 组。下一音前主奏接近无声 714 组，合奏仅 26 组。主线音尾提前结束足以解释其中一部分断续感。没有证据将其他情况归因于设备、模型连接或音源缺失。[旧作复算](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/复现间隙.json)
2. 原先 Agent 与 Integration 重复按预设猜角色。Agent 还自己重排音符、生成节奏回应、调整尾句、换算增益、整理目录及比较乐段。现由 Integration 的 [phrase-options](../music_integration/packages/core/phrase-options.ts)、[phrase-connection](../music_integration/packages/core/phrase-connection.ts)、[balance-option](../music_integration/packages/core/balance-option.ts)、[composition-review](../music_integration/packages/core/composition-review.ts)、[sound-capabilities](../music_integration/packages/core/sound-capabilities.ts) 和既有声部推断提供可选证据。旧回包缺少算法结果时不在 Core 重算。建轨、摘要用 role_hint 传达推断，入口按既有角色映射和锁检查。无法排除角色锁时阻止写入。
3. [Core 乐句循环](../music_agent_core/packages/music-domain/src/phrase-loop.ts)处理会话、修订、范围、保留和复查预算，保留旧协议的动作名。模型选择意图、声部、发展和具体处理。桌面与命令行共享[创作指令](../music_agent_core/packages/music-domain/src/composition-guidance.ts)。仍有历史编排器的进度状态、工具模式声明和无显式段界时的观察窗口。此次未整体重写旧编排工作流。Engine 独占工程和历史，沿用十工具与[实验契约](../contracts/integration-agent/PHRASE_REVIEW.md)。
4. 第一批出现内容相同的音高前缀，显示偏好在草案阶段已经形成。原来的音色标签与单线条比较无法观察声部是否真的交错。新增 companion 让模型提交关键伴奏线，中间件统计同起、持音中进入、空隙和末次释放后的进入。没有强制选择第几个构想。首批还出现 form_audit 只有 id 或 section_id 时失败，已接受明确别名，未提供任何标识仍拒绝。02 的原参数在保存副本[只读复验](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/live/song-2/delivery/离线补查.json)通过。详见[作曲证据](../contracts/integration-agent/COMPOSITION_REVIEW.md)。

### 同一作品验证

先冻结旧工程并按哈希校验。各自建立未处理与连接副本。复用 music_revise 的 connect_phrase，由中间件计算时值。对照覆盖明确授权的整条主线，用于隔离技术效果，不能算成模型自主采用。所有原混音与未处理版重渲染的 SHA-256 相同。

|旧作|全轨延长数|近邻组|空隙超过 100 ms|中位数 ms|主奏接近无声|
|---|---:|---:|---:|---:|---:|
|[22](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/compare/22/AB.json)|46|34|33 → 7|239.36 → 39.23|34 → 15|
|[26](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/compare/26/AB.json)|28|32|22 → 5|173.08 → 26.89|32 → 6|
|[29](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/compare/29/AB.json)|50|43|37 → 11|228.26 → 44.84|37 → 11|

- 长空隙合计 92 → 23，跨小节 22 → 6。主奏接近无声 103 → 32，合奏 3 → 1。原谱音高、起音、力度、CC、混音、时间线及其他 11 条分轨不变。首次逐值比较发现重存序列化误差，最大约 1.42×10⁻¹⁴ 拍，拍位容差用 10⁻¹⁰。音符 ID 可因范围替换重建。七项保护、同操作回放、过期请求拒绝、撤回与重做已核验。没有自动降伴奏。
- 此方法没有按采样包络生成演奏法，重复音、断奏、明显休止、复调或多通道会保守跳过。仅凭空隙缩短无法排除粘连、少了呼吸、伴奏抢拍等听感问题。对照未检验同一首歌重新作曲后的审美偏好。

### 真实创作与负面证据

沿用原始提示，每次一轮用户委托。Electron 独立空工程，ww 仅使用 gpt-6.2-sol。只提供临时工程上下文。13 次均保存并重开，桌面选段播放到结束。原文、工具程序、回执、修订和差错见[逐次记录](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/验收与试听.md)。脚本未替 Agent 编曲、生成音符或补做混音。

|阶段|主题音高完整前缀与草案命中|预设集合两两平均交并比|能量偏平 / 配器静态提示|主线超过 100 ms / 邻接|
|---|---|---:|---|---|
|01–05 迁移及连接|第一项 5|0.428|4 / 4|42 / 260|
|06–10 加入伴奏线比较|第一项 3，未命中 2|0.228|2 / 1|34 / 318|
|11–13 最终版本|第二项 3|0.359|3 / 2|8 / 171|

按声明主题轨的音高前缀计。05 排除提前起奏的装饰音，08 排除引子，09、12 用第二轨。12 的轻微重叠导致单线条比较器弃判，只计音高。主线邻接只看该轨，不按交接重新拼合，不等同于前述连接算法的候选数。分组同时改变多个因素，不能据此证明因果。

- 02、03、04、07、08 前五音均为 69、72、76、74、71，07 和 08 连前八音都相同。11–13 实际采纳第二项，但三次都把独奏与问答对照，都采用切分或错拍问答，主题均以上行纯四度开头。三首都含钢琴和大提琴。提示引导改变了选材行为，仍有共同的创作惯性。三批合计 9 首能量偏平，7 首配器静态，2 首段界突变。保留 12 的 6/8 拍实例。曲式与配器的主观听评未完成。
- [07](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/live/song-7/真实运行记录.json)根据回读发现约 128–191 ms 的句内间隔，对双簧管、单簧管、双簧管分段传入换气点，三次成功连接从 r21 到 r24。随后的 verify 程序被 ptc_program_limit 拒绝，未执行。后续分轨和曲式审计成功。保存副本[只读补查](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/live/song-7/delivery/离线补查.json)中三段的间隔中位数为 27、29、27 ms，剩余五个潜在位置全部在原保护列表内。其余 12 首未自主调用连接。不能把这次局改记为模型自主闭环成功。06 使用内置编曲，未出现独立 music_mix，09 实时后端不可用。其余 12 首各有成功的显式混音调用。
- 167 次逻辑请求，170 次 HTTP，03 和 08 各一次首响应超时，10 一次请求失败，重试后完成。853 个工具事件，769 次叶调用，21 次叶失败，483 个有修订更新的事件。Desktop 自动纠正队列为零。出现程序输出超限、程序数耗尽、草案重叠、参数、会话、旧修订、重复写入保护、非法增益和部分失败。外层与内层不可叠加。[分类与原始计数](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/验收统计.json)
- 79 轨、8148 音，导出 MIDI 数量相符，最大起拍差约 0.524 tick。2893 个逐轨去重的音源组合均经隔离探测，未检出静默、未验证项或混音削波。13 首声明终点后未发现遗留 MIDI。分轨与整曲可播放不保证每个音在合奏里清楚。13 个窗口均正常退出，未再次复现历史 143，其来源仍未查明。

### 回归与续接

首次运行所有测试用例通过后，末尾进程差集报告 1 个新增引擎。当时另有创作及导出活动，不能由此确定具体进程归属。保留[首次日志](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/make-test.log)，没有清理用户进程或放宽断言。错开导出启动时段后依次完成 [make test](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/verified/make-test.log) 和 [make test-desktop](/home/master/.codex-desktop/visualizations/2026/12/12/01a26aef-22d3-70b3-ae82-1871eb14b1f4/phrasing/verified/make-test-desktop.log)，均退出 0。Engine 99、Integration 238、Agent 236、Desktop 102 通过，残留为零。跳过 Integration 的 PipeWire、Ardour 和 JACK 三项及 Desktop 六项可选联网场景。真实创作不替代这些特定测试。另用 Electron 验证三组试听同位置切换及新作播放互斥。

下一步先在中间件复用当前乐段的只读回执提供修订前后差异，避免额外程序额度阻断复查。对同一任务内的候选与实际落谱进一步比较发展句、主伴节奏和过门，先检查第二候选是否又形成单一策略。禁止按候选位置或稀有度选材，不跨任务携带其他工程素材。请在盲听中分别评价主题辨识、呼吸、转折和配器，保留原版更好的反例。
