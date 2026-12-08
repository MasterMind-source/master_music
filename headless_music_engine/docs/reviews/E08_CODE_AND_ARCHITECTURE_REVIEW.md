# E08 Code & Architecture Review｜headless_music_engine

- 审查角色：独立资深系统与架构评审者（Adversarial Reviewer）
- 审查提交：`d125ebf`
- 工作区：`<workspace>/`
- 审查范围：`headless_music_engine/src` 全部 `.h/.cc`、`scripts/`、`examples/`、`tests/`、`contracts/principles.md`、`contracts/interface-index.md`、EIP-001、E08 交接文档、ADR-001~004
- 约束核验：本轮只新增本报告；未修改业务源码、测试、脚本、样例、契约或参考工程
- 实测方式：复用现有 `build/headless_engine`，所有工程和探针均在 `/tmp` 临时目录；探针脚本为 `/tmp/hme_review_probe.py`、`/tmp/hme_range_probe.py`、`/tmp/hme_jack_probe.py`

## 1. 总体结论与 R02 判定

**总体结论：`HOLD_FOR_HARDENING`。** E01–E08 已经证明了真实 Ardour 工程、MIDI/Audio、SF2/LV2、混音、JACK/PipeWire、离线渲染和崩溃恢复的若干垂直切片；稳定 `track_id`、结构化错误、单写者锁、公开响应不暴露 `route_pbd_id` 等基础设计值得保留。但当前 HEAD 仍存在联调前必须修复的协议和状态一致性缺陷：

1. `main()` 把 E05 操作分流到 `handle_e05()`，该路径绕过 `request_id` 缓存和操作日志；`batch` 递归调用普通 `handle()`，因此无法执行混音、效果器、分轨/MIDI 导出和传输操作。
2. 播放保护不是全量矩阵：在真实 JACK 播放期间，时间线、建轨、改名、删轨、WAV/MIDI 导出和 `save_as` 仍返回成功。
3. `discover` 实际只公布 7 项能力，而 `CAPABILITY_REGISTRY.md` 登记 11 项；消费方无法据发现结果判断 `engine.session.recovery`、`engine.timeline.tempo_meter`、`engine.audio.import`、`engine.track.crud` 是否可用。
4. 手写 JSON 子串解析器接受尾随垃圾、非法数值和嵌套字段碰撞，错误输入可被当作成功请求。
5. `session_summary` 的 Beat/Sample 范围算法错误，且只读 `mix_get` 会递增 `revision`。
6. 空 MIDI 轨 `sound_bind` 先替换插件再因无 Region 报错，实测失败后仍可继续编辑，说明失败不是原子的。

因此本报告不建议直接进入 R02 真实联调；应先完成 E08.1 加固和回归矩阵，重新生成 EIP-001/交接证据后再做人工复核。

## 2. 实测证据摘要

### 2.1 E05 分流、幂等和 batch

执行：

```text
python3 /tmp/hme_review_probe.py
```

关键结果：

- `batch` 中的 `mix_set` 返回 `error_code=unknown_operation`，`partial_failure=true`；同一批次的 `effect_attach` 未执行。
- 相同 `request_id="x"` 的两个 `mix_set`（先 `gain_db=-3`，后 `gain_db=-12`）都成功，最终增益为 `-12`。
- 相同 `request_id="ex1"` 的两个 `export_midi`（不同输出路径）都成功。
- 工程 `.headless_operations.jsonl` 只记录了普通 `handle()` 路径的请求，没有 E05 的 `mix_set`/`export_midi` 记录。

### 2.2 摘要范围与只读 revision

同一探针中，`create` 注入 8 个起点为 `0..7`、长度为 `1` 的 Note；`session_summary` 返回 `beat_range={"start":0,"end":1}`。调用只读 `mix_get` 前后，`revision` 从 `0` 变为 `1`。

执行：

```text
python3 /tmp/hme_range_probe.py
```

把 48,000 samples 的 AudioRegion 移到 `position_samples=24000` 后，`session_summary` 返回 `sample_range={"start":0,"end":48000}`，而公开 Region 实际位置/长度为 `24000/48000`，正确范围应为 `[24000,72000)`。

### 2.3 播放中写入/导出保护

执行：

```text
python3 /tmp/hme_jack_probe.py
```

该探针在 `HME_AUDIO_BACKEND=jack` 下成功启动并调用 `play`，随后真实检查了播放中的操作。结果包括：

- `timeline_set`、`track_create`、`track_rename`、`track_delete`：`status=succeeded`；
- `export_wav`、`export_midi`、`save_as`：`status=succeeded`；
- `midi_edit`、`save`：才返回 `error_code=edit_while_playing`。

这与 `INTEGRATION_READINESS.md` 所写的“播放期间编辑、保存和导出均拒绝”不一致。

### 2.4 解析器、空轨和多效果器

`/tmp/hme_review_probe.py` 还复现了：

- `{"meta":{"track_id":"trk-does-not-exist"},"track_id":"<真实ID>"}` 的 `mix_get` 被解析成缺失轨；键顺序换成真实 `track_id` 在前则成功。
- 带尾随 `trailing` 的 JSON、`gain_db:NaN`、`gain_db:1e999` 均返回成功，未被作为非法请求拒绝。

空轨探针返回：

```text
sound_bind -> failed / midi_region_missing
midi_edit  -> succeeded
```

说明 `sound_bind` 的失败没有让轨道恢复到失败前状态。多效果器探针先挂 `reverb` 再挂 `eq`；`inspect` 的 `effects` 数组返回两个相同的 `eq` 对象，而单独 `effect_query` 仍能分别查询 `reverb` 与 `eq`。

## 3. 分级问题清单

### P0｜联调前必修

#### E08-P0-01｜E05 分流绕过统一入口、幂等、日志，batch 无法执行 E05

- **位置**：`headless_music_engine/src/headless_engine.cc:436-455,460-515,520-533`
- **现象与根因**：`main()` 在 `:533` 将 `mix_*`、`effect_*`、`export_midi`、`export_stem`、transport 等操作直接交给 `handle_e05()`。该函数参数中的 `request_id` 未使用（`:436`），不查 `completed_`，不写 `.headless_operations.jsonl`，也不把 E05 响应放入同一终态缓存。`batch` 在 `:468-483` 递归调用 `handle()`，而不是统一 dispatcher，因此 E05 操作在批量中落入 `unknown_operation`。
- **影响面**：公开契约规定的同一 `request_id` 重放语义失效；审计日志不完整；Integration 无法组合“编辑→混音→效果器→导出”；同一请求可能重复写工程或覆盖不同 artifact。
- **最小复现方式**：`python3 /tmp/hme_review_probe.py`；观察 batch 的 `mix_set` 为 `unknown_operation`，以及同一 `request_id="x"` 的两次不同增益均成功、`.headless_operations.jsonl` 无 E05 记录。
- **具体修复建议**：建立唯一 `dispatch(request)`，所有操作（含 E05）先做非空 `request_id` 校验，再查/写 `completed_` 和操作日志；`batch` 只调用该 dispatcher，并将每步的原始响应与显式 step `request_id` 统一落盘。为每类写操作增加“同 ID + 不同 body 必须返回第一次终态且不得产生第二次副作用”的回归测试。

#### E08-P0-02｜discover 能力集合与 11 项登记不一致

- **位置**：`src/headless_engine.cc:421-425`；`docs/CAPABILITY_REGISTRY.md:17-29`；根级 `contracts/engine-integration/EIP-001_headless_engine_core_capabilities.md:16-26`
- **现象与根因**：源码 `discover_json()` 只输出 `engine.session.lifecycle`、`engine.midi.edit`、`engine.mix.control`、`engine.sound.catalog_bind`、`engine.export.render`、`engine.transport.audition`、`engine.meta.discover_batch` 共 7 项。登记表明确登记 11 项，缺失 `engine.session.recovery`、`engine.timeline.tempo_meter`、`engine.track.crud`、`engine.audio.import`。EIP-001 的能力表又只有 8 个聚合域，三份口径不能互相推导。
- **影响面**：Integration 的 capability negotiation 会漏掉真实可调用能力；无法区分“未发现”“不可用”“未实现”；R02 首次联调的能力矩阵不可审计。
- **最小复现方式**：发送 `{"request_id":"d","op":"discover"}`，或运行 `python3 /tmp/hme_review_probe.py`，统计 `result.capabilities` 仅 7 个。
- **具体修复建议**：以一份版本化能力表作为唯一来源，明确 11 项原子能力与 EIP 聚合域的映射；`discover` 至少完整返回 11 项及 availability/限制；增加精确集合测试和版本快照测试，禁止文档与运行时各自维护列表。

#### E08-P0-03｜播放中保护矩阵不完整，多个真实写入和导出仍可执行

- **位置**：`src/headless_engine.cc:494-508`、`436-446`；播放状态字段在 `:199`、`441-444`
- **现象与根因**：仅 `midi_edit`（`:498`）、`save`（`:507`）和 E05 的 `mix_set/effect_*`（`:448-453`）检查 `transport_rolling()`/`transport_requested_playing_`。`timeline_set`、`track_create/rename/delete`、`audio_import/audio_move/audio_crop/audio_delete`、`export_wav`、`sound_bind`、`preset_set`、`save_as`、`export_stem`、`export_midi` 均缺保护。
- **影响面**：播放线程可能同时读取正在变更的 Route/Region/插件/导出快照；违反 EIP-001 并发前置条件，存在工程损坏、非确定导出和 Ardour 线程竞争风险。
- **最小复现方式**：`python3 /tmp/hme_jack_probe.py`。真实 JACK 播放期间 `timeline_set`、建轨、改名、删轨、`export_wav`、`export_midi`、`save_as` 均成功。
- **具体修复建议**：将“写操作/导出操作是否允许”的判定集中到 dispatcher 前置检查；明确 transport 控制操作例外；对每个公开写/导出 op 建立 JACK 播放矩阵，要求统一返回 `precondition/edit_while_playing`，并验证工程状态和 artifact 均不变化。

#### E08-P0-04｜手写 JSON 解析器不具备 JSON 语法和边界安全

- **位置**：`src/json_util.cc:20-29,31-55,57-80,82-101`
- **现象与根因**：`value_start()` 只用字符串 `find` 搜索首个同名文本，不识别 JSON 层级、字符串上下文或键边界；`json_number()` 只扫描字符集合并把 `std::stod` 的前缀解析当作完整值；所有函数不校验整行 JSON、重复键、尾随字符、非法转义和控制字符。`json_escape()`（`:7-17`）也未转义 `\b/\f` 及其他控制字符。
- **影响面**：键顺序、嵌套字段、特殊字符串、非法数字可改变目标对象或把非法请求变成成功；公开协议无法保证拒绝非法输入，错误响应与工程状态可能脱钩。
- **最小复现方式**：`python3 /tmp/hme_review_probe.py`：嵌套 `meta.track_id` 导致 `track_missing`；同一请求将真实 `track_id` 放前则成功；带尾随 `trailing`、`NaN`、`1e999` 的 `mix_set` 均返回 `succeeded`。
- **具体修复建议**：替换为已验证 JSON parser，或实现完整 tokenizer/AST（对象层级、重复键策略、UTF-8/转义、数值有限性、整行 EOF 校验）；所有数值显式 `std::isfinite`；拒绝 NaN/Inf、溢出、尾随垃圾和未知结构。加入键重排、嵌套碰撞、引号/反斜杠、控制字符、超大数值、截断 JSON、重复键测试。

#### E08-P0-05｜session_summary 范围错误，且只读 mix_get 修改 revision

- **位置**：`src/headless_engine.cc:389-419`、`src/headless_engine.cc:448`
- **现象与根因**：MIDI 摘要在 `:405-409` 分别取所有 Note 的最小 `start` 和最大 `length`，没有计算 `max(start+length)`；Audio 摘要在 `:411-415` 把最大位置与最大长度分开取 max，没有计算 `position+length`，也固定 `start=0`。`mix_get` 与 `mix_query` 在 `:448` 无条件 `++revision_`。
- **影响面**：Agent 依据摘要做时长、循环、导出范围和局部编辑时会得到错误边界；只读查询破坏 revision/审计语义，可能触发无意义脏状态判断。
- **最小复现方式**：`python3 /tmp/hme_review_probe.py` 观察 8 个 MIDI Note 的 `beat_range.end=1` 且 `mix_get` 使 revision `0→1`；`python3 /tmp/hme_range_probe.py` 将 AudioRegion 移到 24000 后仍得 `sample_range=0..48000`。
- **具体修复建议**：直接从 Ardour Region/Note 对象计算 `min(position+note_time)`、`max(position+note_end)` 与 `min(region.position)`、`max(position+length)`；空集合返回明确 null/empty 语义；所有 `*_get/query/session_summary/inspect/discover` 禁止递增 revision 或写持久化状态。加入多 Region、非零位置、空轨、跨 Region 和只读前后 revision 不变测试。

#### E08-P0-06｜空 MIDI 轨 sound_bind 失败且可能留下部分副作用

- **位置**：`src/headless_engine.cc:320-340`，尤其 `:329-337`
- **现象与根因**：`bind_sound()` 先加载插件并 `replace_processor/add_processor`（`:329-333`），随后 SF2 预设调用 `add_patch_change()`（`:337`）；该函数要求已有 MIDI Region（`:273-288`）。空轨因此返回 `midi_region_missing`，但插件替换没有事务回滚。
- **影响面**：登记表声称可对 MIDI 轨绑定逻辑音源，但刚创建的空 MIDI 轨不能绑定；失败响应可能已改变插件链，重试/保存后出现“绑定文件、插件状态、Patch Change”不一致。
- **最小复现方式**：在临时工程中 `create` → `track_create(kind=midi,name=Empty)` → `sound_bind(sf2.fluidr3_gm,gm.piano)`；`sound_bind` 返回 `midi_region_missing`，随后对同轨 `midi_edit` 却成功。
- **具体修复建议**：先确保目标轨存在可写 Region（或把 Patch Change 延迟到首个 MIDI 写入），再原子提交插件替换和 binding；任何异常都恢复原 Processor、binding 文件和 dirty/revision。新增“空轨先 bind 再写 Note、失败后 inspect 与保存重开一致”的回归测试。

### P1｜强烈建议修

#### E08-P1-01｜export_stem 缺 Vamp/播放前置检查，solo 恢复不是全局事务

- **位置**：`src/headless_engine.cc:439`；对照 `:502` 的 `export_wav` Vamp 检查
- **现象与根因**：`export_stem` 直接设置目标 Route 的 solo 并执行 `SimpleExport`，没有检查 `g_host.vamp_path_available`、播放状态或输出范围；只保存并恢复被选 Route 的 `self_soloed`，没有快照其他已有 solo 状态，也没有 RAII 守卫覆盖可能抛出的异常。
- **影响面**：无 Vamp 时错误码不稳定；播放期间可导出；多轨已有 solo 时会改变监听/渲染语义；异常路径可能把目标轨永久留在 solo 状态。
- **最小复现方式**：源码路径 `:439` 与 `export_wav :502` 的分支对照即可静态复现；在 JACK 播放后调用 `export_stem`，或在两条轨先 `mix_set(solo=true)` 再导出并比较导出前后 `inspect.transport/tracks.mix.solo`。
- **具体修复建议**：统一使用导出前置检查；对所有 Route 保存 `solo/mute` 快照，用 scope guard 在成功、失败、异常、取消路径恢复；分轨导出用明确的临时 solo 集合，不依赖 Ardour 隐式 solo 传播。加入无 Vamp、播放中、已有多轨 solo、导出失败后的状态回归。

#### E08-P1-02｜MIDI range_replace 坐标、Region 长度和异常清理不完整

- **位置**：`src/midi_edit.cc:107-123,125-143`
- **现象与根因**：范围替换新增 Note 时直接把绝对 `n.start` 写成 Region 内部时间（`:121-122`），没有减去非零 Region position；范围分支从不扩展 Region 长度，只有普通批量分支在 `:141-142` 做 `max_end` 扩展。两个分支在 `new_note_diff_command()` 后遇到 `note_missing`、`apply_diff` 异常时都没有 RAII 删除（`:112,125,140`），存在泄漏。
- **影响面**：非零起点 Region 的 Note 会漂移；新增 Note 可能落在 Region 外而被截断/重开丢失；长时间错误输入或 Ardour 异常会积累堆内存泄漏。
- **最小复现方式**：构造非零位置 MIDI Region 后执行 `midi_range_replace`；在范围末端写入超出原 Region 长度的 Note 并保存重开；对同一批次提交一个不存在 `note_id` 的 update，观察异常路径。
- **具体修复建议**：统一定义公开坐标为绝对 Beat，写入前减去 Region position；范围新增后扩展到最大绝对 end；使用智能指针/作用域命令对象，并在 commit 成功后转移所有权；增加非零 Region、跨边界、长度扩展、异常回滚和重复执行测试。

#### E08-P1-03｜多效果器 inspect 返回错误对象，mix_handle 存在空指针风险

- **位置**：`src/headless_engine.cc:386`；`src/mix_control.cc:74-84,138-145,154-160`
- **现象与根因**：`inspect_json()` 遍历每个 Processor，却对每次都调用不带 `effect_id` 的 `effect_query(*route)`（`:386`）；`find_effect()` 在无 id 时返回最后一个匹配效果器，所以同轨挂多个效果器会重复最后一个。`mix_handle()` 对 gain/pan/mute/solo 控件直接解引用（`:157-159`），没有像 `route_mix_json()` 那样检查空控件。
- **影响面**：多效果器状态在公开摘要中不可恢复；某些 Ardour Route/Master 控件缺失时可能崩溃或异常终止。
- **最小复现方式**：`python3` 临时探针先 `effect_attach(reverb)`、再 `effect_attach(eq)`、再 `inspect`；实测 `effects` 数组两项都为 `eq`。对没有 pan 控件的 Route 调用 `mix_set(pan=...)` 可触发空指针路径。
- **具体修复建议**：遍历时为每个 `PluginInsert` 生成稳定 effect identity 并按该 insert 查询；显式处理同类型多实例；所有控制器先判空并返回 `*_unavailable`，禁止裸解引用。加入同轨两种/同种效果器、Master Route、缺失控件的回归。

#### E08-P1-04｜LockFile 存在 PID 复用和竞争窗口，atomic 写入没有耐久性保证

- **位置**：`src/headless_engine.cc:66,141-157,205-238,355-357`
- **现象与根因**：锁只写 PID；`alive()` 仅 `kill(pid,0)`（`:143`），无法区分 PID 复用，也把 `EPERM` 当作非存活；读 PID、判断退出、删除陈旧锁之间存在 TOCTOU（`:146-152`）。`write_text_atomic()` 仅写临时文件、flush、rename（`:66`），没有检查 write/flush/rename 错误、`fsync` 文件或目录；操作日志 append 也不检查错误或 flush（`:357`）。
- **影响面**：异常关机、网络/overlay 文件系统或 PID 复用时可能双写同一工程；元数据/active-op/identity 可能出现零长度或旧版本，恢复判断不可靠。
- **最小复现方式**：并发启动两个进程对同一临时工程反复 `open`，并在 `write_text_atomic` 期间强杀；另以一个已退出但 PID 被复用的伪锁文件启动 Engine，观察 `recovered/ENGINE_BUSY` 判定。
- **具体修复建议**：优先使用 `flock`/`fcntl` OS 锁并保留 owner metadata（PID+start time+hostname）；陈旧锁清理必须原子验证 owner；原子写入后 `fsync(fd)`、`rename`、`fsync(parent_dir)` 并检查所有错误；日志采用明确 flush/错误状态。加入并发、SIGKILL、磁盘满/只读目录和 PID 复用模拟测试。

#### E08-P1-05｜artifact/source 相对路径可能逃逸为 `..`，不满足安全的公开 artifact 引用

- **位置**：`src/headless_engine.cc:100-107`；`src/audio_import.cc:32-39`
- **现象与根因**：`public_artifact_path()` 和 AudioRegion `source` 都以 `current_path()` 为基准调用 `fs::relative`，对 `/tmp` 或工程外输出返回多级 `../../..`，而不是工程内受控 artifact token。
- **影响面**：消费方可见宿主目录拓扑；`artifact` 不是稳定、可验证的相对资源引用，Integration 可能误把 `..` 路径拼接到资源根目录。
- **最小复现方式**：`/tmp/hme_review_probe.py` 导出到 `/tmp/...`，响应出现 `"artifact":"../../../../../../../tmp/..."`；`/tmp/hme_range_probe.py` 的 AudioRegion `source` 同样出现 `../../.../tmp/...`。
- **具体修复建议**：定义 artifact 根目录和不透明相对 URI（例如 `artifacts/<id>/<basename>`），拒绝输出包含 `..` 的路径；AudioRegion source 仅返回工程内相对路径或 region/source ID。增加工程外绝对路径、符号链接和特殊文件名测试。

#### E08-P1-06｜create 的通用语义被 E02 演示轨和固定 SF2 耦合

- **位置**：`src/headless_engine.cc:253-258,363-367,490`
- **现象与根因**：`create` 总是创建名为 `E02 MIDI` 的 MIDI 轨、注入 8 个演示 Note、绑定 FluidSynth 并把增益设为 `0.5`；即使调用方只想创建空工程，也必须提供可用 SF2。
- **影响面**：通用 Engine 的 lifecycle 与演示 fixture 混在一起；Integration 无法创建空工程/空轨再按工作流绑定不同音源；摘要、初始 revision 和渲染结果依赖 E02 历史样例。
- **最小复现方式**：发送 `create` 后立即 `inspect`；实测首轨为 `E02 MIDI`，包含 8 个 Note，`revision=0`。不提供 `sf2`/`sound_id` 则返回 `invalid_input`/`sound_missing`。
- **具体修复建议**：将 `create` 设计为空工程或显式 `template_id`；演示短语放入测试 fixture/样例；音源绑定作为独立操作。若为兼容保留旧行为，至少在 discover/协议版本中明确 `create_template` 语义并增加空工程路径。

#### E08-P1-07｜request_id、版本和错误终态口径仍不严密

- **位置**：`src/headless_engine.cc:423,460-461,514-515,533`
- **现象与根因**：`main()` 只检查 `request_id` 字段是否为字符串，空字符串会进入正常处理；`handle()` 对空 ID 跳过缓存与日志。`discover` 固定返回 `engine_version=headless-music-engine-e06`（`:423`），与 E08 交接材料不一致。播放保护错误在 `:514` 只把 `ENGINE_BUSY/SESSION_ALREADY_OPEN/NO_SESSION` 标为 `rejected`，`edit_while_playing` 返回 `failed`，而文档统一称“拒绝”。
- **影响面**：空 ID 请求无法审计/幂等；客户端无法用版本判断 E08 能力；适配层必须猜测播放保护的 status 语义。
- **最小复现方式**：发送 `{"request_id":"","op":"ping"}`，观察成功且不写操作日志；发送 `midi_edit`/`save` 在播放中，观察 `status=failed,error_category=precondition`。
- **具体修复建议**：`request_id` 为空、重复字段或过长时直接 `invalid_request`；统一生成/校验 Engine 版本并与协议快照绑定；明确 precondition 是 `rejected` 还是 `failed`，在 EIP、README、测试和所有操作中保持一致。

#### E08-P1-08｜Session/Ardour 线程边界没有显式串行化

- **位置**：`src/headless_engine.cc:183-199,216-218,359-375,524-531`
- **现象与根因**：主线程读 stdin 并直接调用 `EngineCore`，另起 event-pump 线程运行 GLib MainContext；没有 EngineCore/session mutex 或明确“所有 Ardour API 必须在哪一线程执行”的约束。`load_identity()` 在 `open_impl()` 构造新 Session 之前调用 `AudioEngine::reconnect_ports(session_.get())`（`:216-218`、`:361-368`），生命周期顺序依赖底层实现容错。
- **影响面**：E05 分流、导出、插件 worker 和 Session reset 可能交错；关闭/重开期间存在 use-after-free、死锁或再次出现 `SessionHandleRef` 诊断的风险。
- **最小复现方式**：JACK 模式下高频交替发送 `open/reopen/close/inspect/export`，并同时触发插件/GLib 事件；观察 stderr、进程退出码和工程一致性。
- **具体修复建议**：采用单一 Engine worker 线程串行执行所有 Session/Ardour 操作，stdin 线程只做解析和排队；或为 EngineCore 建立明确互斥和关闭屏障。把 `reconnect_ports` 移到 Session 构造后；增加并发 close/reopen/export、插件 worker、SIGTERM/SIGKILL 回归。

#### E08-P1-09｜现有测试形成“已验证”自证循环，关键盲区未覆盖

- **位置**：`tests/e05_client.py:76-109`、`tests/e06_client.py:49-96`、`tests/e03_client.py:53-97`、`tests/e04_client.py:130-203`、`tests/acceptance/e07_one_minute_piece.py:224-332`、`examples/contract_samples/run_contract_samples.py:28-99`
- **现象与根因**：测试大量验证单路径成功和固定 fixture：E06 的 batch 只含 MIDI/`sound_bind`（`:50-60`），没有混音/效果器/导出；E05 只挂一个 `reverb`（`:84-86`），未测同轨多效果器、已有 solo、失败恢复；JACK 分支只测 mix/midi/save 的播放中拒绝（`:96-101`），未覆盖时间线、轨 CRUD、Audio、sound bind、三种导出和 `save_as`；`examples/contract_samples/minimal_r02.py:42-81` 是单一 happy path；没有键序打乱、嵌套碰撞、非法 JSON、NaN/Inf、超大数；空轨先绑音源从未出现；状态不确定使用固定 JSON fixture（`examples/contract_samples/run_contract_samples.py:95-99`），不是存储故障实测。
- **影响面**：当前“11 项 independently-tested”和“一键回归 PASS”不能证明 EIP-001 的完整行为；缺陷正好落在未覆盖的组合边界。
- **最小复现方式**：对上述测试脚本逐项加入本报告的 `/tmp` 请求即可观察现有断言不会失败；原测试仍可通过而真实契约路径失败。
- **具体修复建议**：把回归矩阵按 `operation × transport_state × backend × request_id × failure_phase` 建表；增加 E05 batch、全部播放中保护、解析器 fuzz、空轨 bind、双效果器、solo/异常导出、真实磁盘不确定态和 artifact 边界测试；仅在运行时能力集合与测试集合完全对齐后保留 `independently-tested` 声明。

### P2｜后续优化

#### E08-P2-01｜`headless_engine.cc` 仍是高耦合单体，后续演进成本高

- **位置**：`src/headless_engine.cc:62-537`
- **现象与根因**：同一编译单元同时承担传输解析、JSON 序列化、错误模型、锁/恢复、Session 生命周期、轨道身份、音源绑定、摘要、发现、batch、E05 分流、导出和 transport。新增操作需要修改长串 `if/else`、多个缓存/日志/保护分支，已直接造成 `handle()` 与 `handle_e05()` 语义漂移。
- **影响面**：维护者难以证明“所有公开操作都经过同一前置检查”；向 `music_integration` 演进时很容易出现字段/错误/幂等回归。
- **最小复现方式**：新增一个操作或把现有 E05 操作加入 batch，需要同时修改 `main()`、`handle_e05()`、`handle()`、错误映射、日志和测试；当前没有编译期注册表阻止遗漏。
- **具体修复建议**：拆分 `protocol/dispatcher`、`session/lifecycle`、`edit_guard`、`summary`、`catalog`、`render`、`recovery` 模块；用操作描述表生成入口、能力发现和保护矩阵；为公开响应建立 schema/contract fixture。

#### E08-P2-02｜错误与响应 schema 缺少机器可验证的版本化快照

- **位置**：`src/headless_engine.cc:110-138,421-425`；EIP-001 `:39-51,117`
- **现象与根因**：错误码、分类、恢复提示和能力数组由手写字符串拼接；文档中的字段集合与运行时没有自动校验，新增字段/别名可能只在某个分流可见。
- **影响面**：Integration 适配器无法在构建时发现破坏性变更；错误恢复提示容易漂移。
- **最小复现方式**：比较 `discover.error_model`、普通 `handle()` 错误与 `handle_e05()` 错误的字段集合；E05 缺少日志/缓存即是同一 schema 漂移的表现。
- **具体修复建议**：保留稳定错误表和 JSON schema fixture，在独立黑盒测试中逐操作核对字段/枚举/版本；由能力表生成 `discover` 与文档快照。

#### E08-P2-03｜读操作仍可能写内部元数据，纯查询边界不清晰

- **位置**：`src/headless_engine.cc:240-245,372-375`
- **现象与根因**：`inspect/session_summary` 通过 `ensure_track_identity()` 发现新 Route 时会 `persist_identity()`；这使公开只读查询可能改变工程旁元数据。
- **影响面**：只读请求的审计、revision、崩溃恢复和文件监控结果不再纯粹；并发读者可能竞争元数据写入。
- **最小复现方式**：删除临时工程 `.headless_identity.json` 后仅发送 `inspect`，比较查询前后文件时间戳和内容。
- **具体修复建议**：在打开/创建/显式写操作阶段完成 identity 物化；查询只读内存快照，或明确把 metadata materialization 作为可审计写操作。

## 4. 按六个审查维度的结论

### 维度 A｜协议与契约一致性

- E05 分流、batch、幂等和日志问题见 `E08-P0-01`；这是当前最大协议断裂。
- 能力发现 7/11 不一致见 `E08-P0-02`；版本 `headless-music-engine-e06` 与 E08 交接口径漂移见 `E08-P1-07`。
- `session_summary` Beat/Sample 范围和只读 revision 见 `E08-P0-05`。
- `public_artifact_path`/AudioRegion source 产生 `..` 路径见 `E08-P1-05`。
- 错误分类表覆盖大多数现有错误码，但 status 语义和 E05 终态统一性仍不足，见 `E08-P1-07`、`E08-P2-02`。

### 维度 B｜输入解析与边界健壮性

`json_util.cc` 是未经语法验证的 substring parser，已通过键序/嵌套碰撞、尾随垃圾、NaN/Inf 实测反例。该实现不适合作为公开协议边界，必须在 R02 前替换或完整重写，见 `E08-P0-04`。

### 维度 C｜并发、播放保护与崩溃/异常安全

- 全操作保护矩阵不成立，JACK 实测证明多个写/导出在播放中成功，见 `E08-P0-03`。
- `export_stem` 的 Vamp 前置、solo 全局恢复和异常守卫缺失，见 `E08-P1-01`。
- PID 锁和落盘缺少 OS 级/耐久性保证，见 `E08-P1-04`。
- stdin 线程与 GLib/Ardour 线程边界未明确，见 `E08-P1-08`。

### 维度 D｜音乐编辑、音源与 Ardour 生命周期

- `midi_edit.cc` 的 range_replace 长度、非零 Region 坐标和命令对象异常清理不完整，见 `E08-P1-02`。
- 空 MIDI 轨先 bind 再写 Note 失败且非原子，见 `E08-P0-06`。
- `create` 默认 E02 8 Note 演示轨不应成为通用 Engine 语义，见 `E08-P1-06`。
- 多效果器 inspect 和 mix 控件空指针风险见 `E08-P1-03`。
- 现有 E02/E03/E04/E07 回归没有 `SessionHandleRef` 警告，稳定 identity 和 close/reset 方向应保留；线程串行边界仍需补强，见 `E08-P1-08`。

### 维度 E｜测试覆盖与自证循环

E01–E07 和契约样例真实驱动了工程与产物，证明基础垂直切片；但其断言主要覆盖成功路径、单效果器、起点为零的 Region、填充后的 MIDI 轨和固定不确定态 fixture，未覆盖本报告列出的组合边界。详细盲区及新增测试建议见 `E08-P1-09`。

### 维度 F｜可维护性与 R02 联调就绪度

公开入口、业务状态和 Ardour 生命周期集中在一个 `EngineCore` 单体中；E05 特殊入口已经造成保护、幂等、日志和 batch 漂移。当前代码可继续作为研究原型，但不具备“联调前稳定边界”的可证明性。

**明确评审结论：`READY_FOR_R02 = HOLD_FOR_HARDENING`。** 完成至少全部 P0、并对 P1-01/P1-02/P1-03/P1-04/P1-08 形成回归证据后，才可重新申请 `CONDITIONAL_GO` 复核。

## 5. 已确认做得好、应保留的设计点

1. **稳定不透明轨道身份**：`ensure_track_identity()` 基于 Ardour Route ID 和 Session token 生成 `trk-*`，并持久化映射（`src/headless_engine.cc:205-245`）；E02/E03/E07 验证重命名、保存、关闭、重开后 ID 不漂移。
2. **公开面不暴露 route_pbd_id**：`inspect`/routing 返回 `track_id` 和逻辑 destination；E05/E06/E07 的内部泄露断言覆盖了 `route_pbd_id`、绝对宿主路径等关键标记。
3. **结构化错误模型方向正确**：`error_category/retryable/recovery_hint` 集中在 `:110-138` 生成，错误恢复提示大体能对应前置失败、不可用、冲突和 uncertain；E06/契约样例已验证多类错误。
4. **单写者和恢复意图清晰**：工程旁锁、`.headless_active_op.json`、identity、backup 和 `recovered` 字段形成了可理解的恢复骨架；E02/E07 的并发冲突与 SIGKILL reopen 证据有价值。
5. **后端显式选择**：`Runtime` 在启动时选择 Dummy 或 JACK/PipeWire（`:159-180`），没有运行中热切换；Dummy 的实时不可用与离线导出边界在 discover 中可见。
6. **资源目录显式报告 unavailable/unsupported**：`SoundCatalog::discover()`（`src/sound_catalog.cc:51-125`）对 SF3/SFZ 明确标记 `unsupported`，并公开许可证、preset 和 reason；没有把不可用资源伪装成可用。
7. **MIDI 局部范围保护的基本方向正确**：范围替换只删除完全落在范围内的 Note（`src/midi_edit.cc:107-119`），跨边界 Note 保留；E03/E06/E07 对其他轨道和范围外 Note 有实测。
8. **真实黑盒客户端而非内部 mock**：`examples/reference_client.py`、`minimal_r02.py`、E01–E07 使用 stdio JSONL 驱动真实 Engine、真实 Session 和真实 WAV/MIDI 产物；这部分证据链应继续保留。
9. **SessionHandleRef 清理纪律已有成果**：`close_impl()` 释放 Session，测试在 stderr 中检查 `SessionHandleRef`；当前一键回归的目标是零告警，这个门槛应继续保留。

## 6. E08.1 加固修复建议清单（按优先级）

### P0

1. **统一 dispatcher**：取消 `handle_e05()` 旁路；所有 op 共享 request 校验、能力前置、播放保护、幂等缓存、操作日志和错误包装；batch 覆盖 mix/effect/export/transport。
2. **严格 JSON 边界**：使用成熟 parser 或完整 tokenizer；拒绝非法 JSON、重复/碰撞键、尾随字符、NaN/Inf、溢出、非法转义和控制字符。
3. **能力表单一来源**：11 项 registry 能力、EIP 聚合能力、availability、版本和 limitations 由同一数据表生成 `discover`、契约快照和测试。
4. **全量播放保护矩阵**：为 `timeline_set/track_*/midi_*/audio_*/sound_*/preset_*/mix_set/effect_*/save/save_as/snapshot/export_*` 统一加 guard；JACK 播放期间每个操作均验证拒绝且无副作用。
5. **修正摘要范围和只读纯度**：用 Region/Note 对象计算绝对范围，修复空集合；`mix_get/query` 和所有查询不递增 revision、不落盘。
6. **原子 sound_bind**：空轨先创建合法 Region 或延迟 Patch Change；插件、binding、revision、dirty 状态必须具备回滚；新增“空轨 bind→写 Note→保存重开”测试。

### P1

7. **修复 MIDI range_replace**：统一绝对/Region 坐标、扩展 Region 长度、使用 RAII 管理 diff command；加入非零起点和异常回滚回归。
8. **加固 export_stem**：Vamp/播放/范围前置检查；全轨 solo 快照 + scope guard；覆盖多轨已有 solo、导出失败和异常退出。
9. **替换 LockFile/落盘方案**：`flock/fcntl` 或等价 OS 锁，PID start-time owner metadata，fsync 文件和目录，检查所有 IO 错误；增加竞争、SIGKILL、只读/满盘测试。
10. **修复效果器实例模型与控件判空**：每个 Processor 有稳定 effect instance ID；inspect 按实例查询；mix 控件缺失返回结构化 unavailable，不裸解引用。
11. **拆分 create fixture**：默认创建空工程；E02 8 Note 作为显式模板或测试 fixture；允许空 MIDI/Audio 轨自然进入后续工作流。
12. **统一 request/version/status**：非空 request_id、长度/字符集/重复键规则；更新 Engine version；在 EIP、INTEGRATION_READINESS、客户端和测试中固定 precondition status 语义。
13. **封装 artifact URI**：所有输出和 source 只返回工程内相对 artifact 或不透明资源 ID，拒绝 `..` 和宿主目录拓扑。
14. **明确线程模型**：stdin 线程只解析/排队，单 worker 串行执行 Ardour Session；Session 构造后再 reconnect ports；补充并发 close/reopen/export 和插件 worker 回归。
15. **扩展测试矩阵**：新增 E05 batch、E05 幂等/日志、键序/嵌套 JSON、全部播放保护、同轨双效果器、空轨 bind、非零 Region、真实存储不确定态、solo 恢复和 artifact 边界测试。

### P2

16. **模块化 `headless_engine.cc`**：拆分协议、dispatcher、lifecycle/recovery、summary、edit guard、render、catalog；操作注册表驱动入口和 discover。
17. **契约 schema/快照**：对成功/失败/uncertain/partial batch 建立可机器校验的 JSON fixtures，CI 比对字段集合、错误枚举和版本。
18. **纯读模型**：打开/创建阶段完成 identity materialization；查询只读内存快照，或把 metadata materialization 明确为可审计写操作。

## 7. 评审汇总

```text
REVIEW_STATUS=PASS
R02_READINESS=HOLD_FOR_HARDENING
P0_COUNT=6
P1_COUNT=9
P2_COUNT=3
SOURCE_CODE_MODIFIED=NO
BOUNDARY_SAFETY=PASS
NEXT_STAGE=HUMAN_REVIEW
```

## E08.1 逐项修复核验表

| 缺陷 | 修复提交/实现 | 验证用例 | 复审结论 |
|---|---|---|---|
| E08-P0-01 | E08.1 commit unified `handle` dispatcher | `tests/e08_hardening_client.py`, batch/idempotency checks | fixed |
| E08-P0-02 | E08.1 commit versioned 11-entry capability table | discover exact-set assertion | fixed |
| E08-P0-03 | E08.1 commit centralized playback mutation guard | E08 hardening matrix and JACK regression | fixed |
| E08-P0-04 | E08.1 commit recursive descent RFC 8259 parser | malformed JSON, duplicate keys, numeric boundaries | fixed |
| E08-P0-05 | E08.1 commit object-based absolute summary ranges; read-only identity purity | summary and revision/mtime checks | fixed |
| E08-P0-06 | E08.1 commit deferred patch change and processor rollback | empty MIDI bind flow | fixed |
| E08-P1-01 | E08.1 commit Vamp/range checks and all-track solo scope guard | stem export adversarial case | fixed |
| E08-P1-02 | E08.1 commit region-relative MIDI writes, range extension, RAII commands | non-zero region and reopen case | fixed |
| E08-P1-03 | E08.1 commit per-instance effect inspection and control null checks | multi-effect inspect/mix checks | fixed |
| E08-P1-04 | E08.1 commit flock owner lock and durable atomic writes/log flush | lock and operation log checks | fixed |
| E08-P1-05 | E08.1 commit filename-only public artifact/source references | boundary safety scan | fixed |
| E08-P1-06 | E08.1 commit clean bare create with explicit legacy demo opt-in | clean create flow | fixed |
| E08-P1-07 | E08.1 commit request/status/version semantics | invalid request and precondition checks | fixed |
| E08-P1-08 | E08.1 commit post-Session JACK reconnect and guarded pump lifecycle | build and JACK regression | fixed |
| E08-P1-09 | E08.1 commit; `tests/e08_hardening_client.py` integrated in `run_all_tests.sh` | full regression command | fixed |

复审结论：E08.1 加固项已完成，提案仍保持 `PROPOSED`，最终 R02 状态等待人工复核。
