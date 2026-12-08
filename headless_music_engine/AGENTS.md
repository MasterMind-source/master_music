# Headless Music Engine 开发约定

- 先读根级 [`contracts/README.md`](../contracts/README.md)、[`contracts/principles.md`](../contracts/principles.md) 和本项目 [`docs/DEVELOPMENT_HANDOFF.md`](docs/DEVELOPMENT_HANDOFF.md)。
- 默认只修改 `headless_music_engine/`；跨项目公开契约通过根级提案和协调变更，不直接改其他项目内部文件。
- 项目负责真实音乐工程及其生命周期，不负责用户意图、Agent 规划或模型决策。
- 不直接导入 Integration 或 Agent Core 内部模块，不依赖其内部文件、数据库或可写共享状态。
- V1 `archive/v1/` 只读参考；禁止修改 V1、外部音源/插件、Podman 存储和 R00 staging。
- 本项目阶段使用 E 系列；尚未批准前不把研究结论标成稳定接口。
