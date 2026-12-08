# Integration ↔ Agent Core 边界

状态：`PROPOSED`。本页是 Integration 提供可发现、可适配能力，Agent Core 消费公开能力时的提案入口，不是已经冻结的协议。

## 边界目的

Integration 暴露能力语义、限制、适配和组合结果；Agent Core 负责用户意图、音乐规划、创作与修订决策、反馈和设计记录。Agent Core 不应依赖 Engine 或 Ardour 的内部实现。

## 提案记录位置

后续提案可在本目录新增 Markdown 文件，并在 [`../interface-index.md`](../interface-index.md) 登记。每份提案遵循接口提案最小记录，明确能力不可用、输入非法、执行失败和状态不确定时的语义。

## R01 待研究

- Agent 场景如何表达能力需求、保护范围、优先级和预期结果。
- Integration 如何区分直接匹配、组合封装、语义转换、暂不支持和待验证。
- 反馈、设计记录和外部执行结果如何保持各自所有权。
- 模拟 Integration 与真实能力联调之间的证据边界。
