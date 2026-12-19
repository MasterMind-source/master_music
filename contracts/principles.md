# 架构边界原则

## 1. 三层职责边界

| 模块 | 负责 | 不负责 |
| --- | --- | --- |
| **Music Engine**（`music_engine`） | 公开的音乐工程操作能力；真实工程、音轨、音源绑定、DSP 渲染与持久化生命周期 | 创作意图、模型决策、任务规划和音乐审美判断 |
| **Music Integration**（`music_integration`） | 能力注册、发现、适配、转换及可复用音乐工作流（MCP 10 工具、参考分析、MIDI 变换、交付导出） | 接管引擎的真实工程状态；替创作者或模型做音乐审美决定 |
| **Music Agent Core & Desktop**（`music_agent_core` / `music_desktop`） | 用户意图、交互工作区、创作规划、局部修订保护、反馈与会话管理 | 直接依赖引擎内部实现；绑定单一云端模型 |

“模型无关”指架构不将特定模型写死为运行前提，而非承诺不同模型的音乐输出一致。

## 2. 依赖方向

业务调用沿单向分层推进：`Desktop / Agent Core → Integration (MCP) → Engine (JSONL)`，结果沿原路径返回。Engine 可独立作为无头命令行或服务运行，Integration 可独立提供 MCP 能力。各模块之间不直接导入内部私有模块或共享可写内部状态。

## 3. 状态所有权与跨边界引用

- 真实工程、音轨、音源绑定、执行状态与持久化由 **Engine** 所有。
- 能力适配、工作流编排与跨层转换由 **Integration** 所有。
- 用户会话、任务记忆、保护锁与工作台界面状态由 **Desktop / Agent Core** 所有。
- 跨边界交互通过稳定 ID（`track_id`、`clip_id`、`note_id`、`sound_id`）、双修订号（`project_revision` / `engine_revision`）与显式声明的能力位协商，避免隐式耦合内部文件路径或内存对象。
