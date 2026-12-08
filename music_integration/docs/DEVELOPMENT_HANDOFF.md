# Music Integration｜开发交接

面向没有此前对话上下文的新开发会话。工作区根目录为 `/home/master/data/workspace/develop/msater_music/`，本项目目录为 `music_integration/`。

## 定位与已确定方向

本项目提供可扩展的音乐能力集成层，负责能力注册、发现、适配、转换和可复用工作流，可连接 Engine、分析工具、其他音乐工具和未来专用模型。具体技术路线待 I 系列研究，不预先规定协议、框架、SDK、容器或目录结构。

Integration 不接管 Engine 的真实工程状态，不替 Agent Core 作用户意图、音乐规划或审美决策。它可以组合能力，但组合结果仍需有边界、限制和证据。

## 必读入口

- 根级共享规范：[`contracts/README.md`](../../contracts/README.md)、[`contracts/principles.md`](../../contracts/principles.md)、[`contracts/interface-index.md`](../../contracts/interface-index.md)。
- 本项目约定：[`../AGENTS.md`](../AGENTS.md)。
- R00 状态：[`../../docs/R00_归档验证与回滚报告.md`](../../docs/R00_归档验证与回滚报告.md)，结论为 `R00_STATUS=PARTIAL`；该风险和证据保持不变。
- V1 参考：[`../../archive/v1/`](../../archive/v1/)，只读、非 V2 技术基线，不要求向后兼容。

## 独立研究与验收

后续 I 系列会话研究音乐能力集成和扩展机制，比较候选方案及限制，不把一个工具或协议提前定为必选。独立验收使用模拟提供者和测试客户端，验证注册、发现、适配、转换、组合、失败和状态不确定语义；模拟不能替代真实提供者联调。

## 能力匹配与接口协作

Integration 负责汇总 Engine 能力供给与 Agent Core 能力需求，逐项标记 `direct-match`、`composed`、`semantic-conversion`、`unsupported` 或 `needs-validation`，不得把不可用能力伪装成可用。登记状态区分规划、已实现、独立实测和联调验证。

主要边界是 Engine ↔ Integration 与 Integration ↔ Agent Core。两组提案入口分别是 [`../../contracts/engine-integration/README.md`](../../contracts/engine-integration/README.md) 和 [`../../contracts/integration-agent/README.md`](../../contracts/integration-agent/README.md)，索引在 [`../../contracts/interface-index.md`](../../contracts/interface-index.md)。涉及双方的变更须由提供方和消费方评审；稳定接口不得单方破坏性修改，冲突交根级协调和用户决策。

## 修改范围与阶段

默认只修改 `music_integration/`。共享规范、根级架构或其他项目的修改必须先形成提案并协调，禁止并行会话无协调覆盖。Integration 后续阶段使用 **I 系列**。

建议的下一阶段为 **I00 音乐能力集成与扩展机制研究**。启动前提是人工批准 R01；本轮不执行 I00，不拉取源码、不安装依赖、不写生产代码、不启动服务、不进行真实联调。
