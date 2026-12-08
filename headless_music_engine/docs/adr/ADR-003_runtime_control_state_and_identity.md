# ADR-003｜运行模型、控制状态与稳定身份

- 状态：`ACCEPTED`
- 决策门：G2 / E02
- 日期：2026-11-27

## 背景与问题

E01 的一次性 C++ 命令能够真实创建、保存、重开 Ardour 工程，但每次操作都要重新启动进程，且保存前存在固定 500 ms 等待和 `SessionHandleRef` 生命周期告警。E02 需要一个可持续接受命令的本地运行单元，并让每个写操作都有可核对的终态、单写者保护、崩溃恢复检查和跨重开的不透明对象引用。

## 实测依据

- `docs/experiments/E01_vertical_slice.md`：Ardour 9.10 commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c` 的无 GUI Dummy、真实插件、保存重开和 WAV 证据。
- `docs/experiments/E02_lifecycle_and_recovery.md`：`tests/e02_client.py` 在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下完成十轮生命周期、并发冲突、幂等重放和 `SIGKILL` 恢复。
- `src/headless_engine.cc`：外置 `libardour` C++ 进程；没有修改 `reference/ardour`，没有引入容器。

## 决策（供 G2 人工确认）

1. **进程与会话**：一个常驻进程持有一个 Ardour `Session`，控制面采用 stdio JSONL。核心业务层 (`EngineCore`) 与行式传输解析分离；`ping`、`create`、`open`、`inspect`、`modify`、`save`、`save_as`、`snapshot`、`close`、`reopen`、`shutdown` 在同一进程内连续执行。默认 Dummy 后端用于无 GUI 自动化。
2. **命令终态**：请求必须带 `request_id` 和 `op`。成功返回 `status=succeeded`；前置条件或锁冲突返回 `rejected`；执行失败、保存核对失败或 worker 超时返回 `failed`，并携带 `error_code`。已完成的 `request_id` 在当前进程内重放时返回同一 JSON 终态；终态追加到工程 `.headless_operations.jsonl`。
3. **worker 与保存**：SF2 设置后最多观察 3 秒的插件属性；若插件只在序列化时发布状态，则继续执行保存并核对 `.ardour`/`state.ttl` 中的音源文件名。观察和磁盘核对都失败时返回 `sf2_worker_timeout` 或 `save_verify_uncertain`，不把不确定状态报告为成功。
4. **单写者与恢复**：工程目录旁的 `.basename.headless_engine.lock` 使用原子创建。活锁返回 `rejected/ENGINE_BUSY`；陈旧锁按 PID 可见性清理，并在 `open`/`reopen` 返回 `recovered=true`。写操作前写 `.headless_active_op.json`，重开只核对磁盘 `.ardour` 与脏标志，不自动重放未终结命令。`save` 先写 `.headless_backup.ardour` 并检查保存后的文件存在和大小。
5. **稳定身份**：`.headless_identity.json` 保存 `session_id`、单调 `revision` 和 `route_pbd_id ↔ track_id` 映射。`track_id` 由 Session 身份与 Ardour Route 不可变 `PBD::ID` 生成，不再包含轨道名称；因此重命名、保存、关闭、重新打开都保持不变。Ardour 的 `Session*`、`Route`、`Plugin` 指针不出现在控制面。Session 删除前释放所有外置 shared handle，E02/E03 回归未再出现 `SessionHandleRef exists across session deletion!`。

## 错误分类与边界

错误码包括 `invalid_request`、`invalid_input`、`session_missing`、`sf2_missing`、`NO_SESSION`、`SESSION_ALREADY_OPEN`、`ENGINE_BUSY`、`invalid_gain`、`save_verify_uncertain` 和 `sf2_worker_timeout`。协议仍是 Engine 内部控制面；MCP、跨项目公开字段和多工程并行策略留到 G3 提案。

## 风险与回退

- 当前锁是单机文件锁，PID 复用、宿主强制关机和网络文件系统语义尚未覆盖；触发时应改为 OS 锁或独立 supervisor。
- `libardour` 仍是 Ardour 9.10 的内部 ABI，升级基线需要重新跑 E01/E02 全套真实测试。
- 若 stdio 不足以承载未来多客户端并发，可在不改变 `EngineCore` 终态/身份语义的前提下替换为 Unix Domain Socket；不得把内部 JSONL 直接当作 G3 公开契约。

## G2 人工审批记录（2026-11-27）

- [批准 1] 接受 `stdio JSONL` 作为 E02–E05 内部控制面基线，保持 `EngineCore` 与传输层解耦；G3 前不新增 Unix Domain Socket 适配层。
- [批准 2] 接受当前本机工程级单写者锁与崩溃恢复边界；后续需要时可平滑升级为 `flock`，当前不阻塞 E03。
- [必须修订] 第 5 条已改为基于 Ardour `Route::id()` / `PBD::ID` 的稳定轨道身份，并在 `.headless_identity.json` 持久化映射；E03 的重命名、保存、关闭、重开实测确认 `track_id` 不漂移。

审批结论：G2 接受 ADR-003，允许启动 E03；stdio、锁边界和稳定身份规则在 E03–E05 内作为内部基线执行。
