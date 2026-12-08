# E06 公开 API 与参考客户端实测

日期：2026-11-28。宿主：Fedora 原生环境；Ardour 9.10 commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`；控制面在 `env -u DISPLAY -u WAYLAND_DISPLAY` 下运行。

## 前置条件与命令

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_engine.sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e06_client.py --binary build/headless_engine
```

参考客户端 [`examples/reference_client.py`](../../examples/reference_client.py) 只启动 `build/headless_engine` 并通过公开 stdio JSONL 调用；没有导入 Engine C++ 模块、读取 Ardour 工程 XML 或访问 `.headless_*.json`。

## 实际结果

`tests/e06_client.py` 输出：

```json
{"evidence":{"batch_partial_failure":1,"batch_success":5,"discovery":{"engine_version":"headless-music-engine-e06","sound_count":5},"error_recovery":{"execution_failed":"inspect_the_error_and_retry_only_after_the_precondition_is_resolved","unavailable":"call_discover_or_sound_catalog_and_choose_an_available_sound"},"local_range_edit":true,"persistence_and_export":{"frames":192000,"rate":48000},"summary":{"note_count":6,"tracks":3}},"status":"PASS"}
```

覆盖路径：

1. `discover` 返回协议草案版本、Dummy 后端实时试听 `unavailable`、离线导出状态、逻辑音源与效果器限制；`capabilities` 与 `engine.meta.discover_batch` 真实可用性一致。
2. 创建真实工程，创建三条 MIDI 轨，在一个 `batch` 中写入三轨音符并绑定两个 GM 预设；返回五个逐步成功响应，随后用 `midi_range_replace` 完成局部范围修订。
3. 故意在第二步发送音高 128；批量保持 `stop_on_error=true`，返回 `partial_failure=true`、`failed_step_index=1`、逐步错误和恢复提示；随后用公开 `midi_edit` 修复。
4. 调整音量/声像、挂接混响并设置 `room_size`；`session_summary` 一次返回 BPM/拍号、脏状态、透明 `track_id`、绑定、混音/效果器、音符数、beat 范围字段和传输状态。
5. 故意绑定 `sfz.unsupported`，收到 `unavailable`、`retryable=false` 和可操作 `recovery_hint`；保存、关闭、重开后回读混音，导出 48 kHz / 192000 frames WAV。
6. 全程 stderr 无 `SessionHandleRef`。

## 统一错误模型

失败响应保留 E01–E05 的 `status`/`error_code`，并追加 `error_category`（`precondition`、`unavailable`、`invalid_input`、`conflict`、`execution_failed`、`uncertain`）、`retryable` 和 `recovery_hint`。旧客户端只依赖旧字段时仍可回归；新客户端可按分类恢复。

## 内部泄露审计

`tests/e06_client.py` 对 `discover`、`session_summary`、批量逐步响应、错误响应以及导出返回做序列化扫描，拒绝 `route_pbd_id`、`.headless_`、`/usr/`、`/home/`。音频区域和导出 artifact 返回相对引用；音源目录只返回逻辑 `sound_id`、插件 URI、许可证和 availability。Engine 内部仍可使用绝对路径完成加载与渲染，但不把它们写入公开响应。

## 失败与边界

- Dummy 后端的实时试听被明确拒绝；JACK/PipeWire 仍须在进程启动前可用，不能热切换。
- `batch` 的 stop-on-error 不是任意 Ardour 操作的事务回滚；失败后调用方应先重新读取 `session_summary`，再按恢复提示继续。
- `session_summary` 的 beat 范围字段已纳入协议形状；复杂 tempo map、MIDI CC/弯音和自动化包络仍超出首批能力。

## 对 G3 的结论

E06 核心能力达到 `independently-tested`。向根级提交 [`EIP-001`](../../../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md)（状态 `PROPOSED`）和 [`ADR-004`](../adr/ADR-004_public_interface_and_contract_proposal.md)；停在 `HUMAN_REVIEW`，不启动 E07。
