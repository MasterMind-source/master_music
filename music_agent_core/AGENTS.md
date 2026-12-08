# Music Agent Core 开发约定

- 先读根级 [`contracts/README.md`](../contracts/README.md)、[`contracts/principles.md`](../contracts/principles.md) 和本项目 [`docs/DEVELOPMENT_HANDOFF.md`](docs/DEVELOPMENT_HANDOFF.md)。
- 默认只修改 `music_agent_core/`；跨项目公开契约通过根级提案和协调变更，不直接改其他项目内部文件。
- 项目负责用户意图、任务、音乐规划、创作与修订决策、反馈和设计记录；通过公开能力调用外部系统。
- 模型无关不意味着模型质量或行为一致；不直接依赖 Ardour 或 Engine 内部实现。
- V1 `archive/v1/` 只读参考；禁止修改 V1、外部音源/插件、Podman 存储和 R00 staging。
- 本项目阶段使用 A 系列；尚未批准前不把研究结论标成稳定接口。
