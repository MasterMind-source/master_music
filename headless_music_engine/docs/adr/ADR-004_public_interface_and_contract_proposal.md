# ADR-004｜公开接口形态与契约提案

- 状态：`ACCEPTED`
- 决策门：G3 / E06
- 日期：2026-11-28

## 背景与问题

E01–E05 已经证明单工程单写者 Engine 可以通过本地 stdio JSONL 完成真实创建、编辑、音源绑定、混音、试听、保存重开和导出。G3 需要把这些能力描述成 Integration 可消费的公开边界，同时避免把 Ardour ABI、内部文件或 MCP 运行时耦合进 Engine。

## 实测依据

- `docs/experiments/E05_playback_mix_and_export.md`：混音、效果器、Dummy/JACK/PipeWire 播放、导出和播放中编辑边界。
- `docs/experiments/E06_public_api_and_client_experience.md`：发现、结构化摘要、批量、统一错误字段和独立客户端端到端证据。
- `tests/e01_client.py`–`tests/e06_client.py`：无显示环境下真实 Engine 回归；`tests/e06_client.py` 对公开响应做内部泄露审计。

## 决策（G3 已批准）

1. **Engine 内核继续提供轻量强类型本地 stdio JSONL 控制面**：一行一个 JSON 请求/响应，`request_id` 用于幂等重放；能力发现、摘要、批量和统一错误字段在同一控制面提供。
2. **Engine 不把 MCP、HTTP 或第三方 SDK 绑定进内核**：Integration 可在边界层将 EIP-001 适配为 MCP/HTTP/其他协议，同时保留 Engine 的本地可测试性和最小依赖面。
3. **公开对象只使用逻辑/不透明引用**：`session_id`、`track_id`、`region_id`、`sound_id`、`effect_id` 和相对 artifact 引用；不公开 Ardour 指针、`route_pbd_id`、宿主绝对路径或要求调用方读写 `.headless_*.json`。
4. **批量默认遇错停止**：`stop_on_error=true`，每步返回原始结构化响应，失败返回索引和恢复提示；Engine 不自动重放未知状态，调用方须先重新发现/摘要后恢复。

## 取舍与风险

- stdio JSONL 适合本机单写者和自动化验收，跨主机、多客户端并发和长连接复用需要 Integration 另行适配。
- 当前批量提供明确部分失败语义，尚未承诺跨任意 Ardour 操作的事务回滚；需要原子事务时应由后续提案定义可验证的操作子集。
- `PROPOSED` 不是稳定合同；必须完成 Engine 与 Integration 同版本真实联调、契约测试和变更审批后，才可进入后续生命周期状态。

## 待评审问题

- Integration 是否接受 stdio JSONL 作为 Engine 本地基线，以及首个适配层选择 MCP、HTTP 还是其他 RPC。
- 是否需要为批量增加显式 `atomic=true` 子集，或维持 stop-on-error 的逐步恢复模型。
- 公开 artifact 引用是否由 Integration 统一转换为其资源 URI。
