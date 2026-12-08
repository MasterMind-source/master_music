# 共享契约目录

`contracts/` 是三个 V2 子项目共同使用的根级规范入口，也是公开边界语义的权威来源。它不是第四个业务模块，不放生产实现，不要求成为独立 Git 仓库。

本目录只记录经过研究、提案和评审的跨项目约定。各子项目可以保留自己的内部类型、测试工具和实现；私有副本不能成为第二个公开权威来源。

## 当前状态

- R01 只形成待人工批准的 L0 架构原则，相关文档保持 `PROPOSED` 或 `DRAFT`。
- R01 不冻结具体协议、数据结构、Schema、错误码、语言、框架、容器或目录结构。
- L1 能力语义由实际项目研究提出；L2 可执行协议在原型和真实验证后再逐步形成。

## 目录

- [`principles.md`](principles.md)：L0 边界、所有权和协作原则。
- [`interface-index.md`](interface-index.md)：接口提案索引、能力登记和差异登记的轻量约定。
- [`engine-integration/`](engine-integration/README.md)：Engine ↔ Integration 边界提案入口。
- [`integration-agent/`](integration-agent/README.md)：Integration ↔ Agent Core 边界提案入口。
- [`shared-types/`](shared-types/README.md)：跨边界概念的研究性记录；不预设统一类型。
- [`examples/`](examples/README.md)：仅用于说明语义的例子；不代表可执行合同。
- [`changelog/`](changelog/README.md)：共享规范变更记录入口。

## 权威关系

根级契约目录解释公开边界；子项目内部文档解释内部实现。发生冲突时，先暂停受影响的跨项目变更，由提供方、消费方和根级协调者共同确认；未批准的提案不能被当作稳定接口使用。
