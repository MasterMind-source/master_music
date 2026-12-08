# E08｜Integration Readiness（Engine → music_integration）

状态：`READY_FOR_R02_REVIEW`（Engine 独立证据已完成；尚未完成跨项目联调）
提案：根级 [`EIP-001_headless_engine_core_capabilities.md`](../../contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md)，状态保持 `PROPOSED`
协议草案：`stdio-jsonl/0.1`
Engine 仓库：`<workspace>/headless_music_engine/`

这份文档是 Integration 首次真实联调的操作入口。消费方只需要本文件、根级 EIP-001 和公开 JSONL 报文；不得读取 Engine C++、Ardour XML、`.headless_*` 文件、`build/` 私有工程目录或宿主绝对音源路径。当前所有能力仍是 `independently-tested`，没有宣布 `integration-verified`。

## 1. 最小宿主与隔离运行

### 1.1 前置条件

- Fedora 原生环境（当前证据：Fedora，Ardour 9.10 commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`）。
- `bash`、`g++`、`pkg-config`、Python 3 和标准库 `wave`；构建依赖由 `scripts/check_env.sh` 检查。
- `headless_music_engine/reference/ardour/` 已存在并保持只读；`reference/ardour` 来源、版本和许可证见 E00 报告。
- LV2 搜索路径可发现已验证资源：FluidR3 GM SF2（MIT）和 Reasonable Synth（GPL-2.0-or-later）。离线 WAV 导出还必须有 Engine bundled Vamp 路径。
- 实时试听另需在**启动前**可用的 JACK/PipeWire 和有效 `XDG_RUNTIME_DIR`；Dummy 模式不需要声卡，适合回归和离线导出。

### 1.2 构建

在 Engine 根目录执行；构建命令均清除图形会话变量：

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build.sh
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_controller.sh
env -u DISPLAY -u WAYLAND_DISPLAY bash scripts/build_engine.sh
```

`build/headless_engine` 是常驻 stdio JSONL Engine；`build/e01_slice` 仅用于 E01 历史切片回归。不要把 `build/`、音频、临时工程或 `__pycache__/` 加入提交。

### 1.3 启动、健康检查与优雅停止

Engine 从 stdin 读一行一个 JSON 请求，从 stdout 写一行一个 JSON 响应；stderr 仅用于诊断。Dummy（默认）启动示例：

```sh
cd <workspace>/headless_music_engine
printf '%s\n' \
  '{"request_id":"health-1","op":"ping"}' \
  '{"request_id":"health-2","op":"discover"}' \
  '{"request_id":"health-3","op":"shutdown"}' \
  | env -u DISPLAY -u WAYLAND_DISPLAY build/headless_engine
```

健康检查必须确认 `ping.result.healthy=true`；`discover.result.protocol` 应为 `{"name":"stdio-jsonl","draft_version":"0.1"}`，并检查 `backend`、`sound_catalog` 与每项能力的 `availability`。优雅停止使用 `{"request_id":"...","op":"shutdown"}`，收到 `status=succeeded` 后等待进程退出。`examples/reference_client.py` 已封装超时、环境变量和 shutdown。

实时试听必须在启动前选择后端，不能对运行中的进程热替换：

```sh
HME_AUDIO_BACKEND=jack env -u DISPLAY -u WAYLAND_DISPLAY build/headless_engine
```

若 JACK/PipeWire 不可用，进程启动或 `play` 返回 `realtime_backend_unavailable`；不要把 Dummy 的 unavailable 当作 Engine 崩溃。

### 1.4 隔离测试工作目录

每次联调使用独立临时根目录，工程目录、导出 artifact 和日志都放在该目录内；不要复用其他进程正在打开的工程：

```sh
work=$(mktemp -d "${TMPDIR:-/tmp}/hme-r02.XXXXXX")
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/project" "$work/out"
```

一个 Engine 进程只打开一个工程；同一工程的第二个写者会得到 `status=rejected,error_code=ENGINE_BUSY`。测试结束必须先 `close`（若工程已打开）再 `shutdown`，并确认没有 Engine 进程、`.headless_*.lock` 或 `.headless_active_op.json` 残留。

## 2. R02 首次最小真实联调

### 2.1 可执行命令

这是建议门槛“创建工程 → 写短 MIDI → 绑定逻辑音源 → 回读摘要 → 保存重开 → 离线导出 WAV”的真实 Engine 场景：

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY \
  python3 examples/contract_samples/minimal_r02.py --binary build/headless_engine
```

脚本只使用 [`examples/reference_client.py`](../examples/reference_client.py) 的黑盒 stdio 客户端，创建临时工程并在退出时删除。它会断言：`ping`/`discover` 健康、3 个 Note 的范围替换、`sf2.fluidr3_gm` + `gm.piano` 绑定、保存后关闭重开摘要仍为 3 个 Note、48 kHz/96,000 帧 WAV 存在且非空，并检查 stderr 没有 `SessionHandleRef`。

### 2.2 实际报文序列

下面是该脚本一次成功运行输出中使用的完整操作顺序。`request_id`、`session_id`、`track_id`、临时路径和 `artifact` 每次动态生成；字段、状态和错误语义来自真实报文：

```jsonl
{"request_id":"r02-1","op":"ping"}
{"status":"succeeded","op":"ping","result":{"healthy":true,"host":{"dummy_backend_available":true,"lv2_path_available":true,"vamp_path_available":true}}}
{"request_id":"r02-2","op":"discover"}
{"status":"succeeded","op":"discover","result":{"engine_version":"headless-music-engine-e08.1","protocol":{"name":"stdio-jsonl","draft_version":"0.1"},"backend":{"mode":"Dummy","realtime_audition":{"availability":"unavailable"},"offline_export":{"availability":"available"}},"capabilities":[{"capability_id":"engine.session.lifecycle","availability":"available"},{"capability_id":"engine.midi.edit","availability":"available"},{"capability_id":"engine.sound.catalog_bind","availability":"available"},{"capability_id":"engine.export.render","availability":"available"}]}}
{"request_id":"r02-3","op":"create","path":"/tmp/hme-r02-XXXXXX/r02-project","sound_id":"sf2.fluidr3_gm"}
{"status":"succeeded","op":"create","result":{"session_id":"sess-…","recovered":false}}
{"request_id":"r02-4","op":"inspect"}
{"status":"succeeded","op":"inspect","result":{"session_id":"sess-…","tracks":[{"track_id":"trk-…","kind":"midi","sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}}]}}
{"request_id":"r02-5","op":"midi_range_replace","track_id":"trk-…","start":0,"end":8,"notes":[{"pitch":60,"start":0,"length":1,"velocity":96},{"pitch":64,"start":1,"length":1,"velocity":96},{"pitch":67,"start":2,"length":2,"velocity":96}]}
{"status":"succeeded","op":"midi_range_replace","result":{"added":3,"updated":0,"removed":8,"notes":[{"pitch":60,"start":0,"length":1,"velocity":96},{"pitch":64,"start":1,"length":1,"velocity":96},{"pitch":67,"start":2,"length":2,"velocity":96}]}}
{"request_id":"r02-6","op":"sound_bind","track_id":"trk-…","sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}
{"status":"succeeded","op":"sound_bind","result":{"track_id":"trk-…","binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano","availability":"available"}}}
{"request_id":"r02-7","op":"session_summary"}
{"status":"succeeded","op":"session_summary","result":{"dirty":true,"timeline":{"bpm":120,"numerator":4,"denominator":4},"tracks":[{"track_id":"trk-…","kind":"midi","note_count":3,"beat_range":{"start":0,"end":2},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}}]}}
{"request_id":"r02-8","op":"save"}
{"status":"succeeded","op":"save","result":{"revision":3}}
{"request_id":"r02-9","op":"close"}
{"status":"succeeded","op":"close","result":{"closed":true}}
{"request_id":"r02-10","op":"open","path":"/tmp/hme-r02-XXXXXX/r02-project"}
{"status":"succeeded","op":"open","result":{"session_id":"sess-…","recovered":false}}
{"request_id":"r02-11","op":"session_summary"}
{"status":"succeeded","op":"session_summary","result":{"dirty":false,"tracks":[{"track_id":"trk-…","note_count":3,"beat_range":{"start":0,"end":2},"sound_binding":{"sound_id":"sf2.fluidr3_gm","preset_id":"gm.piano"}}]}}
{"request_id":"r02-12","op":"export_wav","path":"/tmp/hme-r02-XXXXXX/r02-render.wav","start_samples":0,"end_samples":96000}
{"status":"succeeded","op":"export_wav","result":{"artifact":"../../…/r02-render.wav","start_samples":0,"end_samples":96000}}
{"request_id":"r02-13","op":"shutdown"}
{"status":"succeeded","op":"shutdown","result":{"stopped":true}}
```

`minimal_r02.py` 会在 `finally` 中调用 shutdown；文档中的最后一条报文用于说明优雅停止，脚本实际输出的 trace 包含到 `export_wav`，并在客户端 close 时完成 shutdown。

## 3. 七类契约核对样例

执行全部样例：

```sh
cd <workspace>/headless_music_engine
env -u DISPLAY -u WAYLAND_DISPLAY \
  python3 examples/contract_samples/run_contract_samples.py --binary build/headless_engine
```

脚本为真实黑盒检查；只有“状态不确定”使用固定 JSON fixture，因为在正常回归中注入真实磁盘故障既不安全也不确定。七类路径和核对点如下：

| 路径 | 可执行触发 | 期望报文/核对 |
|---|---|---|
| 成功 | `ping`、`create`、`inspect` | `status=succeeded`，健康与公开摘要可读 |
| 无能力/前置不满足 | Dummy 下 `play` | `status=failed,error_code=realtime_backend_unavailable,error_category=unavailable,retryable=true` |
| 非法输入 | `midi_edit` 的 `pitch=128` | `status=failed,error_category=invalid_input,retryable=false`，工程不变 |
| 执行失败 | `mix_get` 缺失 `track_id` | `error_code=track_missing,error_category=execution_failed` |
| 状态不确定 | `examples/contract_samples/uncertain_save_response.json` | `save_verify_uncertain`；先 `open`/`session_summary` 核对磁盘，禁止盲目重放 |
| 并发冲突 | 第二个 Engine `open` 同一工程 | `status=rejected,error_code=ENGINE_BUSY,error_category=conflict,retryable=true` |
| 局部范围保护 | `midi_range_replace` `[2,4)` | 范围外 Note 的公开字段逐条相等，目标范围只出现新 Note |

固定不确定态样例：

```json
{"status":"failed","op":"save","error_code":"save_verify_uncertain","error_category":"uncertain","retryable":true,"recovery_hint":"reopen_and_inspect_disk_state_before_retrying"}
```

这些报文可直接作为 Integration Mock/适配层的输入；Mock 只能验证适配语义，不能替代本文件中真实 Engine 的回归命令。

## 4. 已知限制与性能特征

- **音源/插件**：`sf2.fluidr3_gm`、`lv2.reasonablesynth` 与 caller-owned WAV 已实测；SF3/SFZ 明确 `unsupported`。资源目录只返回逻辑 ID、许可证和 availability。
- **后端**：启动时选择 Dummy 或 JACK/PipeWire，运行中不切换；Dummy 的 `play` 不可用但离线导出可用。JACK/PipeWire 试听受宿主设备、`XDG_RUNTIME_DIR` 和权限影响。
- **写入边界**：播放期间编辑、混音、效果器、保存和导出均拒绝；单进程单工程单写者；`ENGINE_BUSY` 需要等待另一进程退出后重试。
- **时间线/MIDI**：首批只支持起点常数 BPM/拍号和 Note 字段；CC、弯音、踏板、复杂 tie、复杂 tempo map 不在协议内；范围替换对跨边界长音符采用保留策略。
- **导出**：WAV/MIDI 导出为离线操作，依赖 Vamp；输出采样率由工程（当前证据 48 kHz）决定。E07 真实 6 轨作品导出 3,072,000 帧（64 秒），R02 最小样例导出 96,000 帧（2 秒）。
- **批量**：`batch` 默认 `stop_on_error=true`，部分成功保留已完成步骤，不承诺跨任意操作的事务回滚；调用方使用失败索引与 recovery hint 恢复。
- **协议成熟度**：EIP-001 和 `stdio-jsonl/0.1` 都是提案草案；新增字段可忽略，破坏性变更需要递增版本和重新实测；当前不能宣称 Stable 或 integration-verified。

## 5. 常见故障排查

| 症状 | 检查与处理 |
|---|---|
| `realtime_backend_unavailable` | 确认是否在 Dummy 下调用 `play`；若需试听，退出进程后以 `HME_AUDIO_BACKEND=jack` 重启并检查 JACK/PipeWire 与 `XDG_RUNTIME_DIR`。 |
| `vamp_path_missing` 或导出失败 | 先 `discover` 查看 `offline_export.availability`；使用 `reference_client.py` 的 bundled `VAMP_PATH` 环境，勿从消费方硬编码宿主路径。 |
| `ENGINE_BUSY` | 找出仍持有该工程的 Engine，先优雅 `close`/`shutdown`；确认锁文件释放后再重试。不要同时写同一工程。 |
| `sound_missing`/`sound_unsupported`/`preset_id_invalid` | 先读 `discover.sound_catalog`，只选择 `availability=available` 且存在的 `sound_id/preset_id`；SF3/SFZ 当前不可用。 |
| `NO_SESSION`/`session_missing` | 先 `ping`/`discover`，再用隔离绝对路径 `create` 或 `open`；工程父目录必须先存在。 |
| `save_verify_uncertain` | 不重放写请求；按 recovery hint 新进程 `open`，读取 `session_summary`/`inspect` 后再决定是否继续。 |
| stderr 出现 `SessionHandleRef` | 视为回归失败；保留日志并运行 `scripts/run_all_tests.sh`，正常基线必须为 0 条。 |
| 样例导入 `examples` 失败 | 从 Engine 根目录执行，或使用样例已加入的项目根路径 bootstrap；不要把 Engine 内部模块复制到 Integration。 |

## 6. 交接边界与联合评审未决项

Engine 本轮只交付公开能力、报文样例、限制、独立回归和证据路径；没有修改 `music_integration/`、`music_agent_core/` 或任何历史验收报告，也没有声称跨项目联调完成。R02 联合评审至少需要确认：

1. Integration 是否接受 `stdio-jsonl/0.1` 作为本地控制面，并由适配层决定 MCP/HTTP/其他 RPC。
2. `batch` 是否需要可验证的 `atomic=true` 子集，还是保持 stop-on-error 与显式恢复。
3. 相对 `artifact` 是否要由 Integration 转换成统一资源 URI，以及资源生命周期归属。
4. `session_summary` 的 beat/sample 范围和复杂 tempo map 扩展是否满足首个 Agent 工作流。
5. 首轮真实联调矩阵选择哪些能力；何时、依据什么共同证据允许提案从 `PROPOSED` 晋升为 `DRAFT`/`EXPERIMENTAL`。
6. 由谁维护协议版本快照、兼容性测试和跨项目变更记录。

联合评审完成前，状态保持 `HUMAN_REVIEW`。

## E08.1 标准空工程流程

`create(path)` 创建干净空工程；随后执行 `track_create` → `sound_bind` → `midi_edit` → `save` → `close` → `open` → `export_wav`。播放期间所有写操作与导出统一返回 `rejected/edit_while_playing`。
