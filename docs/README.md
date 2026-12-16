# Master Music 文档入口

当前创作流程按乐段写入并用 MIDI、曲式及音频证据迭代。
见[创作与曲式复核](../contracts/integration-agent/COMPOSITION_REVIEW.md)和[MIDI 乐句复核](../contracts/integration-agent/PHRASE_REVIEW.md)。
显式风格应用与参考曲重编继续沿用现有入口。

历史方案见[初始构思的形成与趋同](FORMATION_PLAN.md)、[候选发展与整曲覆盖](DEVELOPMENT_AND_COMPLETION_PLAN.md)、[独立选材与曲式配器](INDEPENDENT_SELECTION_PLAN.md)、[初始构思形成与选材对照](ORIGINS_AND_SELECTION_PLAN.md)及[原始构思、实际落谱和曲式发展](INTENT_AND_FORM_PLAN.md)。

前一轮见[乐句连续性与 Agent Core 精简](PHRASING_AND_CORE_PLAN.md)。

- [`DAILY_USAGE_GUIDE.md`](DAILY_USAGE_GUIDE.md)：**日常使用与运维手册**（`MASTER_MUSIC` TUI 工作台、音频阅读、反推与社区扒谱引擎挂载）。
- [`architecture/`](architecture/)：三层架构边界、V3.1–V3.7 及 V4 Lite 引擎设计定稿。
- [参考曲资产与校准](../contracts/integration-agent/V39_reference_workflow.md)和[重编曲与参考响度](../contracts/integration-agent/V40_learned_arrangement_balance.md)记录后续跨层实现。[项目首页](../README.md)列出当前桌面能力和启动方式。
- [开源参考与创作工作台优化计划](OPEN_SOURCE_ADOPTION_PLAN.md)记录局部编辑、参考曲重编、试听反馈和 DAW 交接的实施顺序与验收条件。
- [创作稳定性与通用编曲优化策略](ARRANGEMENT_AND_STABILITY_PLAN.md)从《蓝调时分》的实测问题出发，划分音源索引、声部协调与 Agent 复核的职责和验收范围。
- [作曲、曲式与多声部协同优化计划](COMPOSITION_AND_ARRANGEMENT_PLAN.md)含首轮实现、真实创作和待听项目，按发声、构思、曲式、动机、合奏和复核拆分 Agent Core 与中间件的工作。

## 桌面工作台

- [桌面图文用户手册](USER_MANUAL.md)覆盖安装、模型接入、编曲、混音、听审与故障排查。
- [五层可迁移架构](architecture/TRANSFERABLE_ARCHITECTURE.md)记录设计目标、确定性边界、任务状态与恢复权威。
- [桌面开发指南](../music_desktop/README.md)介绍源码启动、工程备份和打包验收。

- [跨平台技术栈](architecture/DESKTOP_GUI_TECH_STACK.md)覆盖桌面进程、现有三层能力复用、音频播放、平台移植与安装验收。
- [布局与视觉设计](architecture/DESKTOP_GUI_LAYOUT.md)包含专业编曲软件官方手册的参考依据和四张状态图，覆盖 Codex 式聊天、侧栏建轨选乐器、多轨时间线、钢琴卷帘与力度编辑。
- [桌面 GUI 开发执行步骤](DESKTOP_GUI_DEVELOPMENT_PLAN.md)从 S01 开始，逐项记录代码入口、实现动作、测试命令、完成条件和续接位置。
