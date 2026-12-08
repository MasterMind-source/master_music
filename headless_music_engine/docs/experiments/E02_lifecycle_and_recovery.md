# E02｜生命周期、终态与崩溃恢复实验证据

日期：2026-11-27  
状态：`HUMAN_REVIEW`（G2）  
基线：Ardour `9.10`，commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`

## 1. 实验边界

本轮仅修改 `headless_music_engine/`（并更新 `prompt/engine/README.md` 的阶段状态），直接链接 E01 已验证的外置 `libardour`。`reference/ardour/` 保持只读干净，未修改 `archive/v1/`、根级 `contracts/`、`music_integration/`、`music_agent_core/`，未使用 Podman/Docker。

## 2. 一键构建与测试

```bash
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY ./scripts/build_engine.sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e01_client.py
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e02_client.py
```

实测结果：

- `build_engine.sh` 成功生成 `build/headless_engine`。
- E01 独立客户端返回 0，真实回读 `tracks=1 regions=1 notes=8 plugin=urn:ardour:a-fluidsynth`，WAV 为 48 kHz、双声道、192000 frames；缺失工程、缺失 SF2、非法 MIDI 三项负例均稳定拒绝。
- E02 独立客户端返回 `{"status":"PASS"}`，所有进程均在 `DISPLAY`/`WAYLAND_DISPLAY` 清空的环境运行。

## 3. 持续运行与命令终态

`build/headless_engine` 是常驻 C++ 进程，stdio 每行接收 JSON 请求并返回一行 JSON 终态；Ardour/PBD 的诊断输出被隔离，不污染控制流。请求包含 `request_id`，已完成请求在同一进程内重放返回相同响应；每个终态追加到工程 `.headless_operations.jsonl`。写操作在 `.headless_active_op.json` 中标记，完成或失败后清除。

覆盖的前置和非法路径包括：未打开工程执行 `save` 返回 `rejected/NO_SESSION`；非法增益、缺失工程和缺失音源在入口层快速拒绝；活锁冲突返回 `rejected/ENGINE_BUSY`。`save` 会创建 `.headless_backup.ardour`，并核对保存后 `.ardour` 文件存在且非空。

## 4. 十轮连续重开压测

`tests/e02_client.py` 对同一真实工程执行：初次 `create`，随后十轮 `modify → save → close → open → inspect`。每轮保存后的 revision 为：

```text
[2, 4, 6, 8, 10, 12, 14, 16, 18, 20]
```

十轮均返回成功，`session_id=sess-d3c55715a29f0cd4` 与 `track_id=trk-82e7ad26eb8b4122` 全程不变，`inspect.dirty=false`，无锁残留、无引擎进程泄漏或 `SessionHandleRef exists across session deletion!` 输出。重复 `request_id` 探针返回逐字一致响应。

## 5. 并发冲突与 SIGKILL 恢复

- **并发冲突**：第一个引擎持有工程旁锁，第二个独立引擎尝试 `open`，得到 `status=rejected,error_code=ENGINE_BUSY`；第一个优雅关闭后锁被删除。
- **强杀恢复**：引擎打开工程并执行一次修改后由客户端发送 `SIGKILL`。相邻锁文件保留；新进程 `open` 检测 PID 已失效，清理陈旧锁并返回 `recovered=true`，随后 `inspect` 返回相同 `session_id` 且 `dirty=false`。新进程关闭后锁清理完成，磁盘工程可再次打开。
- **保存后另存与快照冒烟**：独立命令序列成功执行 `snapshot → save_as → inspect → close`；另存工程保持相同 `session_id` 和稳定 `track_id`。

## 6. worker 与引用生命周期

E01 的固定 500 ms 盲等已移除。E02 对 `a-fluidsynth` 属性最多观察 3 秒，随后以真实保存结果和插件 `state.ttl` 文件核对；观察与磁盘核对均失败时分别返回 `sf2_worker_timeout` 或 `save_verify_uncertain`。E02 代码在 Session 删除前清空 Route、Plugin、GainControl、Playlist 等外置 shared handle；E02 十轮重开与 E01 回归日志均未出现 `SessionHandleRef exists across session deletion!`。

## 7. 已知限制

- 当前控制面仅为 Engine 内部 stdio JSONL，不冻结 MCP 或跨项目公开契约。
- 单写者锁是本机相邻文件锁；PID 复用、网络文件系统和宿主断电语义留待后续评估。
- 自动化验证使用 Dummy 后端；真实 PipeWire/JACK 试听不在 E02 退出判据内。
