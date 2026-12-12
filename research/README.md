# MASTER_MUSIC 同类项目调研

调研日期为 2026-12-12。MASTER_MUSIC 基线为 `adb15c19347548777f904c2a3b1cd322b02e6f30`。对外部项目做了定点源码走读，另对同一份 WAV 运行了 MASTER_MUSIC、medit 和 FFmpeg 的分析函数或命令。

## 是否在重复造轮子

**通用能力重叠很多，整套产品仍有继续做的理由。** “本地 DAW + MCP + 可编辑 MIDI + 自然语言改工程”已经有直接实现。若目标是让 AI 使用专业混音、录音和插件，现成宿主加 ReaperMCP 能覆盖更多日常任务。若目标是让创作者把参考曲变成可复用的编配依据，锁住主旋律或表情控制，只重编指定伴奏，并在同一个工程中试听、手改与回滚，MASTER_MUSIC 已经有值得继续打磨的基础。

**保留自有的工程与离线试听内核，差异化投入放在参考重编和精确修订。** 把录音、实时插件和复杂路由的需求优先放到成熟 DAW 交接中验证。逐个场景判断是否需要自建后端。中西民乐编配适合作为首个展示方向。《敲门》已经有多轮对话、7 轨工程和胡琴表情精修，但示例使用了 GM 代用音色，且说明的是对话编创链路，参考音频提取到重编的完整链路仍需单独做成可复现案例。 [《敲门》创作实录](../examples/knock-fate-showcase/README.md#版本演进音频一览) · [参考曲资产契约](../contracts/integration-agent/V39_reference_workflow.md) · [重编曲与参考电平契约](../contracts/integration-agent/V40_learned_arrangement_balance.md)

## 参考项目与源码快照

四份浅克隆位于本目录的 `sources/`，按下表提交核对。该目录中的第三方代码由本地忽略规则排除，调研文档可以随项目提交。IteraSong 论文与公开检索未找到可克隆的实现仓库。

| 项目 | 快照与许可 | 对 MASTER_MUSIC 的价值 |
| --- | --- | --- |
| **medit**，`sources/medit/` | `f27f7a0`，MIT。PyPI 版本为 0.4.0。 | 最直接的产品对照。Web UI 与 MCP 落到同一套工程操作，Store 管理撤销和事务。MCP 还把渲染结果转成集成响度、真峰值、频带和诊断建议，并有录音、人声处理和可选生成链。优先参考它怎样把测量接回编辑，用来缩短试听、诊断、修改之间的距离。 [固定快照](https://github.com/metiutek/editormusic-ai/tree/f27f7a0f3996cbcf937447d99227c72bccb2924d) · [工程操作与撤销](https://github.com/metiutek/editormusic-ai/blob/f27f7a0f3996cbcf937447d99227c72bccb2924d/backend/medit/store.py#L272-L371) · [PyPI](https://pypi.org/project/medit-mcp/0.4.0/) |
| **ATRI_AGENT**，`sources/ATRI_AGENT/` | `d5839d7`，AGPL-3.0。 | Agent 直接读取和编辑 MIDI、CC、自动化，Rust Host 支持实时音频与 VST3。VST3 Bridge 能获取宿主 transport 等上下文。Studio One 的工程协作路径依赖 DAWproject 快照和宿主导出辅助，源码说明 Windows 辅助受菜单、快捷键与窗口状态影响。可借鉴分页查询、MIDI 差异和明确的宿主能力声明。 [固定快照](https://github.com/Tz-WIND/ATRI_AGENT/tree/d5839d7eb6d20a21000041c6e99f104020cd1ad5) · [宿主快照流程](https://github.com/Tz-WIND/ATRI_AGENT/blob/d5839d7eb6d20a21000041c6e99f104020cd1ad5/tools/host_dawproject/README.md) |
| **ismail**，`sources/ismail/` | `711e7bc`，MIT。 | 从代码和符号描述生成音乐，把渲染转成 Agent 可读的文本报告，再生成任务所需的交互界面。源码已有带播放时间、小节和文本标注的试听反馈，也支持按目的发现操作。适合借鉴“在听到的地方标一下”“盲听原版和候选版”“点报告跳到小节”。这些交互可以放进现有时间线。 [固定快照](https://github.com/newsbubbles/ismail/tree/711e7bc4319b383390cb1c6f1063f1378b00eaf3) · [试听批注实现](https://github.com/newsbubbles/ismail/blob/711e7bc4319b383390cb1c6f1063f1378b00eaf3/ismail/api_feedback.py#L524-L550) |
| **IteraSong** | arXiv v1，依据论文。 | 全局、轨道、段落、音符四层，按确定性编辑和生成性编辑定义动作，成功后提交版本并记录历史。论文的任务完成率为 145/160（90.63%，含 20 个观察任务），写操作为 125/140（89.29%），无效拒绝为 40/40，状态一致性为 200/200。论文将 15 次未完成的写操作归因于 3 次目标绑定错误和 12 次后续依赖失败。可直接借鉴作用域消歧与多轮评测方法。实验使用 Qwen-Max 和五首从同一流程生成的流行乐工程，感知质量待评估。 [论文与评测附录](https://arxiv.org/html/2611.29225v1#A1) |
| **ReaperMCP**，`sources/Reaper-MCP/` | `525b62c`，Apache-2.0，版本 0.8.3。 | REAPER 运行 Lua ReaScript，Python MCP 通过本地文件 IPC 调用。项目公布完整工具表有 181 项，并按编曲、混音等任务裁剪工具。可借鉴宿主适配、按需披露工具和撤销分组。选这条路线会把工作流绑定到运行中的 REAPER、工程对象与可用插件。 [固定快照](https://github.com/xDarkzx/Reaper-MCP/tree/525b62cab7b31f57920bd904f4c4b85627ff0aa2) · [工具配置实现](https://github.com/xDarkzx/Reaper-MCP/blob/525b62cab7b31f57920bd904f4c4b85627ff0aa2/reaper_mcp/tool_registry.py#L78-L111) · [PyPI](https://pypi.org/project/xdarkzx-reaper-mcp/0.8.3/) |

许可证取自对应快照。MASTER_MUSIC 的 Lite 标注 LGPL-2.1-or-later，根目录基线未见统一许可证。本次参考源码独立存放。将来如要复用代码，应按具体模块和分发方式核对授权，尤其是 ATRI_AGENT 和随包分发的音源。 [Lite 包元数据](../music_engine/Cargo.toml) · [当前安装包组件来源](../docs/PACKAGE_SOURCES.md)

## 当前设计的利与弊

| 设计 | 当前收益 | 代价和边界 |
| --- | --- | --- |
| **Lite 掌握工程状态，Integration 适配，Agent 负责意图** | GUI 和 Agent 已共享 Integration 工具与引擎能力。工程可存取，支持限定范围的试听、MIDI 和分轨导出。无模型也可手动编曲。 [桌面会话与工具调用](../music_desktop/src/backend-entry.ts#L118) · [MCP 服务入口](../music_integration/packages/mcp-server/index.ts) | 一个编辑在桌面会话、Integration 与 Lite 间流转，尤其是重开后的两个修订计数器需要分别校验。继续沿现有链路收敛编辑语义能降低适配成本。增加引擎前，需要明确共同能力以及每种宿主的降级行为。 [双修订检查](../music_integration/packages/mcp-server/tools.ts#L2322-L2329) |
| **可撤销编辑、保护和重编回读** | `desktop_edit` 能以修订条件一次提交 1–128 个步骤。已有轨道保护、会话内撤销重做、独立检查点。重编提交后回读对照受保护轨，失败时尝试恢复。 [桌面编辑契约](../contracts/integration-agent/DESKTOP_EDITS.md#L5-L14) · [重编回读与恢复](../music_integration/packages/mcp-server/tools.ts#L1958-L2009) | 原子编辑、通用 `music_batch` 与持久检查点语义各异。通用批次允许部分成功，会话内撤销上限为 64 项、32 MiB。多步生成若直接连调通用工具，用户可能要做多次撤回或使用检查点。 [通用批次执行](../music_integration/packages/mcp-server/tools.ts#L3839-L3877) |
| **参考曲变成可追溯资产，按乐器角色重编** | 已有源哈希、校准版本、拍位网格、置信度、曲式与转录骨架。参考曲证据可用于选音色、配器及声部相对电平。保护旋律后重做伴奏比单次生成更适合反复修改。 [参考曲资产与降级](../contracts/integration-agent/V39_reference_workflow.md#L5-L22) · [真实 Lite 分轨校准测试](../music_integration/tests/v40-style-fusion-rearrange.test.ts#L389) | 低置信度扒谱需要校准或确认，固定 BPM MIDI 会丢掉参考录音的实际速度曲线。完整资产流程有 TUI 命令，桌面能添加参考音频并由 Agent 调工具，仍值得做成清楚的可操作流程。 [桌面参考音频入口](../music_desktop/src/backend-entry.ts#L945) · [转录后端与就绪检查](../docs/DAILY_USAGE_GUIDE.md#L50-L52) |
| **离线先渲染，再试听** | 在同一渲染链路试听和导出可减少声音语义差异。桌面按修订和范围缓存，渲染完成后再次检查修订，防止播放编辑前的版本。 [桌面试听实现](../music_desktop/src/backend-entry.ts#L610-L664) | 工程编辑后会清理试听缓存，首次试听需等渲染。实时输入监听、插件宿主和低延迟多轨播放是另一套成本。Electron 和随包工具也使预览版 Windows / Fedora 安装包约 400 / 244 MiB。 [实时能力边界](../docs/architecture/DESKTOP_GUI_TECH_STACK.md#L95) · [安装包记录](../README.md#下载与安装) |

## 可复现的效果

### 同一音频的响度测量

使用仓库内《敲门》终版 WAV，48 kHz、双声道、26 秒，对同一文件测量。MASTER_MUSIC 调用 `analyzeWavBuffer`，medit 调用固定快照的 `medit.analyze.stats`，第三组使用 FFmpeg 7.1.2 的 `ebur128=peak=true`。

| 测量项 | MASTER_MUSIC | medit | FFmpeg |
| --- | ---: | ---: | ---: |
| 集成响度 | −22.26，`approx_lufs` | −18.21 LUFS | −18.2 LUFS |
| 采样峰值 | −1.26 dBFS | −1.26 dBFS |  |
| 真峰值 |  | −1.24 dBTP | 约 −1.2 dBTP |
| 削波样本 | 0 | 0 |  |

本项目此处的近似值由 RMS 减 0.691 得出，和 medit 的集成响度在此样本相差 **4.05 LU**。若 Agent 把近似值用于目标响度增益计算，会多估约 4 dB 的增益需求，而原片真峰值已约为 −1.2 dBTP。此处比较的是测量实现，素材只有一段，声音审美和各项目的渲染器质量需另做对照。 [原始 WAV](../examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav) · [本项目计算实现](../music_integration/packages/core/analysis.ts#L337-L352) · [medit 集成响度与真峰值实现](https://github.com/metiutek/editormusic-ai/blob/f27f7a0f3996cbcf937447d99227c72bccb2924d/backend/medit/analyze.py#L60-L101)

复跑命令均从仓库根目录执行。medit 的测量使用 Python 3.14、NumPy 2.5.5、SciPy 1.18.1、SoundFile 0.14.0。

```sh
./music_integration/node_modules/.bin/tsx -e 'import {readFileSync} from "node:fs"; import {analyzeWavBuffer} from "./music_integration/packages/core/analysis.ts"; const x=analyzeWavBuffer(readFileSync("examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav")); console.log(x.approx_lufs, x.peak_dbfs, x.clipped_samples)'
PYTHONPATH=research/sources/medit/backend python -c 'import soundfile as sf; from medit.analyze import stats; x,sr=sf.read("examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav",always_2d=True); print(stats(x.T,sr))'
ffmpeg -hide_banner -nostats -i examples/knock-fate-showcase/audio/knock-huqin-expression-extended.wav -af ebur128=peak=true -f null -
```

### 现有模型编排基线

仓库 2026-12-11 的程序化工具调用（PTC）实验中，依赖读回结果的多轨操作中位数从 16.4 秒降至 7.8 秒，平均输入 token 从 22,324 降至 5,931，两组各 3 例。写后 503 场景则从 12.2 秒升至 17.5 秒，两组均完成且只写入一次。单轨样本未调用 PTC。可先把 PTC 用于有条件、有中间结果的场景，再优化恢复时的额外查询。 [现有 PTC 数据、测试口径与样本](../docs/benchmarks/ptc-ab-2026-12-11.md#对比结果)

### 本次本地回归

`make test` 通过。Lite 引擎 99 项、Integration 202 项、Agent Core 220 项通过，另通过契约样例和离线长会话验收。Integration 有 3 项因缺少 Ardour 或实时音频后端而跳过。桌面类型检查通过。本次外部动态验证限于 medit 的音频分析函数，其余外部能力来自固定快照的源码或论文。 [离线回归入口](../scripts/test_all.sh) · [桌面脚本](../music_desktop/package.json)

## 优化顺序与验收方式

| 优先级 | 改动 | 预期效果及验证 |
| --- | --- | --- |
| **P0 · 精确编辑** | 在已有工具里统一目标解析。Agent 写入前拿到明确的轨道、段落、片段或音符 ID 和小节范围，重名或跨范围时显示候选。为代表性动作返回受影响范围、版本及可撤销回执。复用 `desktop_edit`、局部 MIDI 写入和现有重编事务。 | 用同一工程连续做“只改副歌 2 的贝斯”“给第 5–6 小节的胡琴延长 CC11 渐强”“撤回此轮”“编辑过期选区”。检查目标内变化、目标外音符和 CC 的语义哈希、过期写入拒绝和可回滚性。区分目标解析错误和它造成的后续失败。 |
| **P0 · 桌面参考重编** | 把参考资产流程接成一个入口，从导入音频、校准拍位/调性、确认置信度，到锁主旋律、生成两个候选、同范围 A/B、接受其中一个。沿用 ReferenceBundle 和检查点。 | 用流行、带速度变化的原声、民乐混搭各建一个固定夹具。记录首次候选耗时、人工校准次数、保留轨哈希及恢复成功率。音色与编配偏好用同响度盲听评估。 |
| **P1 · 测量驱动的试听** | 在现有音频分析中增加明确命名的集成 LUFS、真峰值和有效测量范围，先用 FFmpeg 已有路径做原型。保留 RMS 供声部相对平衡使用。Agent 回执显示本轮修改和区间测量，点击可跳到小节。 | 用安静片段、静音尾段、瞬态与多个采样率做金样。以 FFmpeg 的数值作为对照，建议集成响度差 ≤0.2 LU、真峰值差 ≤0.3 dB，另记录从修改到可播放的 p50/p95。用前后相同区间复验诊断与修改。 |
| **P1 · 按任务缩小工具上下文** | 选轨改单参数走直接工具。多轨条件操作保留 PTC。给 Agent 优先提供当前选区、压缩的可用动作和已确认写入回执，恢复时利用这些回执，按需加载编曲、分析等动作。 | 固定模型和提示，覆盖单轨、多轨、503 恢复。比较完成率、重复写入、模型往返、输入 token、p50/p95。延续现有实验的目标轨和对照轨回读。 |
| **P2 · DAW 交接** | 先验证现成的 MIDI 与对齐分轨能否满足交付，追加必要的曲速、拍号和交接说明。若实际用户需要保留更多混音和自动化信息，再评估 DAWproject 单向导出或小范围 ReaperMCP 适配。 | 用同一工程在目标宿主做一次交接。核对小节起点、拍号/速度、分轨对齐、轨名、MIDI CC 与人工补救时间。以交接损失来判断是否值得做原生宿主适配。 [DAWproject 格式](https://github.com/bitwig/dawproject) · [REAPER 能力](https://www.reaper.fm/) |

推荐第一阶段以“参考曲 → 锁旋律 → 局部重编 → A/B → 继续手改或撤回”作为发布验收。与 medit 比同样任务的操作次数、完成率和试听体验，与 IteraSong 对齐作用域检查的思路。当前差异化是有源码和回归支撑的方向，跨产品的成功率与音质排名还需要统一场景的对照实测。
