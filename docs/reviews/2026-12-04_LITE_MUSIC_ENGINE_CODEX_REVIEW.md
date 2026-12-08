# 轻量级 Rust 音乐引擎方案独立技术评审

- 评审日期：2026-12-04
- 评审对象：`docs/architecture/V4_LITE_MUSIC_ENGINE_DESIGN.md`（DRAFT）
- 核对基线：EIP-001 v1.1、指定的 `headless_music_engine/src/` 实现、`music_integration/packages/core/engine-adapter.ts` 与相关测试
- 结论：**NO-GO（当前稿不应直接进入 Wave 1）**

## 1. 评审结论与核心摘要

当前方案把“实现 EIP-001”近似等同于“替换二进制后上层 83 个测试零修改通过”，但真实兼容面还包含 EIP 未完整描述的响应形状、精确错误码/状态、启动环境变量、曲目和 MIDI 序列化规则、输出目录结构以及旧引擎基于 Ardour 的音频能力。`EngineAdapter.start()` 固定注入 `ARDOUR_*`、`LD_LIBRARY_PATH`、`HME_AUDIO_BACKEND` 和 `HME_SOUND_REGISTRY`（`engine-adapter.ts:67-86`），所以“新引擎忽略这些变量”并不能保证现有测试或服务流程能工作。方案需先定义可执行的兼容配置文件和金样测试集。

Wave 1 同时承诺协议全量覆盖、SF2 合成与 28 个 GM 别名、三类 DSP、音频导入、WAV/SMF1、并发、幂等、性能指标，范围跨度过大，且若干底层选型尚无实证。建议将 Wave 1 定义为协议/工程/MIDI/渲染的最小闭环，先用明确限定的离线功能和固定测试音源证明正确性，再逐项纳入音源组与 DSP。

本次没有运行集成测试，也没有修改任何指定范围以外的文件。当前目录不含可识别的 Git 根目录。按仓库级规则先检查本地参考库，未发现 rustysynth、oxisynth 或 Ardour 插件 descriptor 的可用资料，本机 Cargo 缓存也没有这些 crate。因此 crate 当前维护状态、插件精确参数 descriptor 和与 FluidSynth 的实测音质差异无法在本环境独立确认。以下会将此证据缺口标明，并给出应在实现前执行的可复核验证门槛，不把推断表述成实测结论。

## 2. P0 阻塞项

### P0-1：把“兼容”收敛为逐 op 的线上契约与真实消费者金样

方案 §2.2、§9.1 的“100% 向后兼容”和“直接替换二进制跑现网集成测试”（设计 `:26`, `:52-55`, `:339-342`）没有列出响应 schema、边界行为及消费者断言。EIP 示例只覆盖部分字段（EIP `:36-56`, `:60-111`），不能作为唯一实现规范。

- `ping` 必须成功返回 `result.healthy` 和 `result.host`。`discover`/`capabilities` 的 `result` 必须含 `engine_version`、`protocol`、`backend`、11 个既有 `capability_id`、`sound_catalog`、`error_model` 等，且 `sound_catalog` 响应自身是 `{resources,host}`，而不是数组。旧实现见 `headless_engine.cc:826-832,957-960`。真实消费者取 `cat.resources` 并要求 SF2 至少 28 个 preset、`gm.drums_standard.midi_channel === 9`（`real_engine_mcp.test.ts:16-19`）。
- `session_summary` 的轨道字段不是泛化模型即可：MIDI 轨含 `sound_binding`（未绑定时为 `null`）、`note_count`、`cc_count`、`beat_range`；音频轨含 `audio_region_count`、`sample_range`。摘要还含 `revision`、`dirty`、`timeline` 和具有 `backend/realtime_available/state/position_samples/loop_enabled` 的 `transport`。见 `headless_engine.cc:801-824`。Integration 的 `TrackSummary` 依赖 `note_count`、`cc_count`、`notes`、`cc`、`beat_range` 与 `sound_binding`（`music_integration/packages/core/contracts.ts:9`），分析流程在全量 notes 不存在时退回计数（`checkpoints.ts:68,88`）。
- `inspect` 不等同摘要。轨道包含 `mix`、`effects`、MIDI 的 `notes`/`cc`，音频的 `audio_regions`，根级还包含 `host`、`resource_diagnostics`、`routing.master_bus`、`routing.track_outputs`、`transport` 与 `lock`。精确见 `headless_engine.cc:795-799`。保留 `routing.master_bus: "Master"` 与 destination 命名，不能只按新工程模型重构字段。
- `midi_query` 与 `midi_edit`/`midi_range_replace` 成功结果都在 `result.notes` 和 `result.cc` 返回数组，音符项目字段为 `note_id,pitch,start,length,velocity,channel`，CC 字段为 `controller,channel,beat,value`。见 `midi_edit.cc:150-176`、`headless_engine.cc:1014-1015`。设计应把稳定 `note_id` 和 `cc` 命名列入 schema。
- `sound_catalog` 的 preset ID、别名和资源 shape 是消费逻辑的一部分。旧 SF2 元数据解析实际生成 `sf2.b<bank>.p<program>`，GM 别名需要额外保证映射稳定，不能将二者混同（`sound_catalog.cc:130-148`）。

**进入开发前要求：**从真实 C++ 引擎抓取每个操作成功、失败和边界响应的 JSONL 金样，结合 `music_integration` 83 项测试的二进制替换执行方式建立兼容矩阵。对测试确实依赖的隐式行为纳入 EIP 补充附件或新引擎兼容测试，不以手写“字段看起来相似”验收。

### P0-2：修订 MIDI 范围替换语义，不能只实现“半开区间”

方案 §5 `:200-202` 对音符概括为“仅删除 start 落在 `[start,end)` 的音符，跨左边界保留”，这与旧实现的完整行为不一致。

- 输入的替换音符必须完全在范围内，即 `note.start >= start` 且 `note.start + length <= end`，否则返回 `note_outside_range`。输入 CC 必须满足 `start <= beat < end`，否则 `invalid_cc_outside_range`。旧实现 `midi_edit.cc:216-245`。
- 删除既有音符以整个事件被该范围覆盖为条件，即 `first >= start` 且 `last <= end`，还必须防止同一底层 MIDI model 被多个 region view 重复引用时误删跨视图事件（`midi_edit.cc:287-334`）。因此“起音位于范围内就删除”不够精确，右边界跨出音符也应保留。
- CC 的清除只在请求包含 `cc` 或 `control_changes` 时触发；按 CC automation parameter（等价 `(controller, channel)`）删掉范围内点，保留范围外点和其他 channel/controller 的点。没有传 CC 时不能顺手清空 CC。CC 字段优先 `cc`，别名为 `control_changes`，事件时间接受 `beat` 或 `start`（`midi_edit.cc:226-246,296-314`）。
- 被删范围内的既有音符删除后，新音符再写入。相同 pitch/channel 的时值有重叠且 Ardour merge policy 非 relax 时，新增事件可能被跳过而不是硬塞入（`midi_edit.cc:316-360`）。返回的 `added/removed/updated` 是实际应用结果，不是请求数量。
- `music_integration` 上层自己做多轨写入及回滚。I06 回归明确要求越界新音符抛错且不产生重复音符（`i06_v22_remediation.test.ts:220-254`）；I09/I10/I11 测试覆盖保留范围外音符/CC、CC 按 channel 精准替换、失败后回滚（例如 `i09_v23a_review.test.ts:126-136,183-207`，`i10_arranger_and_jazz.test.ts:343-358,460-543`，`i11_generalized_arranger_and_learning.test.ts:345-353`）。

应将跨左边界、跨右边界、刚好触边、同音重叠、重复 region view、CC 缺省/显式空数组、多 channel/controller 全部写成旧引擎金样。特别是显式 `cc: []` 语义需以旧实现实测为准，不可臆定等同“未提供”。

### P0-3：协议必须复刻状态分类、错误码、请求 ID 和 batch 结构

旧引擎对 `NO_SESSION`、`SESSION_ALREADY_OPEN`、`ENGINE_BUSY`、`edit_while_playing` 返回 `status: rejected`，其他一般失败返回 `failed`（`headless_engine.cc:275-280`）。`EngineAdapter.call()` 对任意非 `succeeded` 都转成 IntegrationError，但保留错误类别和 code，业务测试及恢复流程进一步检查精确 code（`engine-adapter.ts:251-265`；例如 `i10_arranger_and_jazz.test.ts:214-222`）。新引擎不能把 rejected 全部扁平化成 failed，也不能把原有 code 改成新的分类字符串。

- 所有 JSONL 终态响应回显传入的 `request_id`；请求按行读取、响应逐行 JSON。adapter 有 request ID 精确关联和无 ID 旧 mock 兜底（`engine-adapter.ts:95-126,211-248`），契约和设计也要求所有结果回显（EIP `:36-52,118-122`）。
- 批次外层 `batch` 成功响应仍是 `status: succeeded`，部分失败体在 `result.partial_failure`、`result.failed_step_index`、`result.steps[i].response`；默认 `stop_on_error: true`，step 失败响应保留逐步 `status/error_code`，默认不是原子事务。旧实现 `headless_engine.cc:970-1004`。EIP `:54-56` 同样不承诺事务回滚。
- 方案增加 `atomic:true` 会把新增语义放入旧 op，且未定义嵌套 batch、step request_id 冲突、外部副作用（导出文件、音源 registry）回滚规则。这一扩展不应进入兼容核心。MVP 暂不实现 atomic，另开版本化扩展定义纯工程内事务边界。

### P0-4：解决环境变量、工作目录、路径与 registry 的兼容配置

`EngineAdapter` 对每个二进制路径构造 Ardour 运行时路径，覆盖 `ARDOUR_DATA_PATH/CONFIG_PATH/DLL_PATH`、`LV2_PATH`、`VAMP_PATH`、`E02_ARDOUR_LOCALE`、前置 `LD_LIBRARY_PATH`，并固定写入 `HME_AUDIO_BACKEND`、`HME_SOUND_REGISTRY`（`engine-adapter.ts:67-86`）。后端默认为 `dummy`。旧引擎仅在 `HME_AUDIO_BACKEND=jack` 时启用 JACK/PipeWire，并在进程启动时检查 runtime socket（`headless_engine.cc:330-349`）； registry 取 `HME_SOUND_REGISTRY` 指定路径（`sound_catalog.cc:226-230`）。因此需规定新引擎忽略无关 Ardour 变量，同时继续解释 dummy/jack 的旧语义与 registry 变量，否则上层无法发现原注册音源或会因无视变量而使用错误默认值。

相对路径基准也须定稿：adapter 使用 `spawn(binaryPath, [], {env,stdio})` 未传 `cwd`（`engine-adapter.ts:86`），旧 `create/open/save_as` 等路径以进程当前目录解析为绝对路径（`headless_engine.cc:1006-1007,1048`）；注册音源 `path` 使用进程当前目录（`sound_catalog.cc:531-533,565`），输出 artifact 又由 Integration sandbox 清理并检查（EIP `:42,141`）。新引擎需明确所有相对输入/输出仍相对于 inherited cwd，返回路径维持旧 artifact 相对化约束，不能使用新二进制目录或 project 文件目录作为隐式基准。

### P0-5：定义可替代二进制所需能力下限，不能以“M1 unsupported”与现网回归承诺并存

旧引擎把 WAV 导出和 `export_stem` 都依赖 `VAMP_PATH`，否则精确报 `vamp_path_missing`，且 Stem 接受 `track_id` 为 `master` 或 `master_bus` 并直接输出全混；普通轨则保存、清除及还原 solo/mute 状态，且为有 MIDI 音符的轨做冷启动静音重渲染兜底（`headless_engine.cc:848-892,1025-1037`）。`mix_get/mix_set/effect_*` 也接受 `master`/`master_bus`（`headless_engine.cc:935-941`）。方案要求二者都能对 master 做特殊处理，且明确写入兼容测试。音频导入是 EIP 已验证能力，不能只提供 SF2 音轨（EIP `:21-27`）。

另外旧 `create` 接受目录形式工程路径并校验父目录、可用模板与 `sound_id/sf2` 输入（`headless_engine.cc:1006`）；打开已有目录并从工程与 sidecar 恢复稳定 track identity、sound binding（`headless_engine.cc:385-406,1007,779-780`）。设计 `.mproj.json` 的文件/目录双模式需要规定转换规则及 track_id 稳定性，否则 `save/reopen`、sandbox 注册与上层 revision/readback 将失配。

## 3. P1 重要改进建议

### P1-1：SF2 crate 选择应先做同一套金样对照，再冻结实现

方案 §3 `:65` 对两 crate 的对比仍是待核实描述。就架构路线而言，**暂定优先评估 OxiSynth**：FluidSynth 移植路线理论上更便于与现有 FluidSynth 参考行为逐项对照，也更可能提供熟悉的设置项；但这不是本机源码核实或听感结论。`rustysynth` 的纯 Rust、较小依赖面可能更适合单二进制，但不得由“能发声/支持 CC API”推断为完整复现 SF2 modulator、voice stealing、效果器开关和 FluidSynth 电平。暂时不应在设计中锁死 crate、fork 或精确性能结论。

由于可用本地资料和 crate 缓存均未包含二者源码，以下矩阵中的两者能力状态均为**待实测**。方案应将下列验证做成 crate 选型 spike，固定 crate 版本/commit、测试字体、参数和参考 FluidSynth 版本，保存 PCM/WAV 结果与误差指标：

| 验收维度 | 验证方法 | 通过条件建议 |
|---|---|---|
| SF2 preset/ch9 | 使用多 bank SF2；逐项列出 bank/program，通道 9 发鼓音符，核对映射与音高 | bank 0..16383 / program 0..127 映射无混淆；GM 鼓组 channel 9 可单独绑定 |
| CC11/64/1 | 固定 sustain 和连续 CC 曲线，分别比较关闭、启用及边界 0/127 的音频包络/延音 | CC11 影响 expression，64 影响 sustain，1 影响轮子调制；无 CC 时状态确定 |
| Pitch bend | 中央值、极值、半音音程范围测试并比较参考合成器 | 事件范围、bend sensitivity 和复位一致，差异有明确定义 |
| SF2 modulators | 挑选含 velocity、key range、CC、pitch、envelope/filter modulator 的字体预设 | 关键 modulator 被执行，或将不支持项列为不兼容限制并阻止宣称完整 SF2 |
| 复音与资源 | 持续超过配置 polyphony 的声部、释放尾音、重复 note-on/off | voice stealing 可预测、无卡音；上限可设，CPU/RAM 有基准 |
| 内置 FX | 对同一短干声关闭 synth reverb/chorus，另测启用状态 | 明确可关闭且无隐性湿声；效果由引擎 DSP 单独管理 |
| 声音与电平 | 相同字体、采样率、事件、增益、FX 状态导出 FluidSynth 和 crate WAV | 对齐时长和事件；报告 peak/RMS、波形相关性、频谱差及 ABX/盲听，不承诺零差异 |
| 依赖与构建 | `cargo tree -e features`、干净容器 release build、二进制 `ldd`/运行检查 | 无运行时 C/C++ 动态依赖；记录构建耗时、体积、许可证与 MSRV |

CC 规格行为常由字体 modulator 和合成器实现共同决定，不能仅看 API 是否暴露 `control_change`。选定版本后把这个测试矩阵收敛为固定回归 fixture。其余候选如 `fluidsynth` 绑定可作为听感参照而非默认分发依赖，`synthrs` 等候选同样需通过完整矩阵，不能只按 crate 名称推断适配度。

### P1-2：Sound Pack 建议独立 manifest、单一资源注册真源和显式安全边界

建议 Sound Pack 独立存入 `sound_packs.json`，不要把角色、版本、tag 和 preset 映射混入 `sound_registry.json`。旧 registry 拥有音源资源事实，如 path/format/presets/availability，`sound_packs` 只持有资源 ID 引用、角色配置和校准；导入时先注册/验证资源，再原子提交 pack，跨两个文件无法假装成一个原子事务。若第二步失败，应删除本次新建且未被引用资源，或留有明确可恢复导入状态。方案 `:219,244-287,290-299` 目前未定义这一失败窗口。

- 路径解析应以 manifest 所在目录为根。规范化并 `canonicalize` 后检查最终目标仍在允许根目录内；处理 `..`、绝对路径、symlink、大小写/编码边界，并明确允许用户显式引用根外资源的授权字段。只检查字符串前缀无法防 symlink 穿越。
- 使用单独的 registry 锁与 packs 锁，锁定稳定 sidecar lock 文件，不锁会被 rename 替换的 manifest inode。导入/套用时规定锁顺序，避免死锁。`temp + fsync + rename` 后还需 fsync 父目录；并发更新读-改-写必须在锁内重新读取最新版本，不能“两个进程各自成功但后写覆盖前写”。工程级 lock 与 registry 锁目的不同，不能共用 `.music_engine.lock` 保护全局目录（设计 `:214-219`）。
- 自动建组只是一种导入助手。要求用户显式选择目录和 pack_id，限制深度/条目数、跳过 dotfile 与 symlink、检测 slug 重复、缓存完整 SF2 preset 清单。目录扫描只能按 GM program、SF2 bank/category 元数据做**建议映射**，不得仅靠文件名或 preset 名自动做高置信角色分类；不确定项归为未映射并返回诊断。旧扫描自身已设置最大深度 6、最大条目 2000、跳过 symlink/dotfile（`sound_catalog.cc:588-629`），新实现至少保留这些保护。
- `sound_pack_apply` 的“原子一次调用”要界定失败保证。建议先在副本完整验证所有目标轨道、音源和混音参数，再一次提交工程状态；不能绑定前两轨后第三轨失败。预设 channel 9 与轨道绑定 channel、鼓组 bank 128 之间的规则也须明确。
- 上层保持 `music_sound` v2 10 工具不增加工具数是合理边界（设计 `:47,363`）。将新 action 合并进现有 `music_sound` schema，并通过一次 `sound_pack_apply` engine op 暴露；不要把 pack CRUD 暴露成额外 MCP 工具。Wave 3 再以兼容功能测试验证，不应成为 Wave 1 阻塞条件。

### P1-3：Ardour 效果器参数不能根据参数名推导归一化范围

方案 §8.1 `:326-329` 将 `reverb.blend`、`room_size` 规定成 0..1，将 `compressor.ratio` 规定成 1..20，并称与 Ardour 对齐。现有桥接代码没有这些范围常量。它通过插件实际 `ParameterDescriptor.lower/upper` 做校验并直接写入值（`mix_control.cc:130-137`），然后按 label 映射 `blend`、`room_size`、`threshold`、`ratio` 等语义名（`:87-105`）。因此 0..1 与 1..20 目前没有从本仓 C++ 证据得到证明，尤其 threshold/makeup/attack/release 的单位和值域更不应按猜测定义。这个环境缺少 Ardour 9.10 插件 TTL/源代码和运行时 descriptor，不能报告“真实范围已核实”。

Wave 1 开始前应从实际 `a-reverb`、`a-comp`、`a-eq` 运行时通过 `get_parameter_descriptor` 导出 label、lower、upper、normal、unit、default，并核对插件 TTL。验证需同时记录默认值、值域端点、对数/归一化标志和听感语义。公开 EIP 继续用物理单位或有名义值，内部按明确映射换算，不应把宿主插件归一化值泄漏成协议单位。

此外方案的效果器顺序表述自相矛盾：示意链称 EQ → Compressor → Reverb 并称“按挂接顺序”，而旧实现将 effect attach 插入 `PreFader`，实际先后由插入/既有链决定（`mix_control.cc:108-122`）。新引擎需保存明确 chain order，并在序列化和查询中稳定回显。还需确定轨道 Stem 是否包含 post-fader/master FX；建议 track stem 只渲染目标轨自己的效果、master FX 仅进入 master render，并与旧行为做音频金样比较。

### P1-4：音频导入需定义格式、重采样与 caller-owned 文件生命周期

`hound` 适合 WAV，不提供 FLAC 解码；`symphonia` 与 `claxon` 的选择影响支持的 WAV 编码、FLAC 位深/通道/元数据和构建功能。方案 §3 `:68` 与 §8 `:314-318` 没有规定：输入是否支持 PCM/float、非整数采样率、单声道到立体声策略、NaN/超幅处理、重采样质量、插值延迟补偿、源文件变更/丢失检测、导入是引用 caller-owned 文件还是复制到工程。EIP 要求 WAV/FLAC 导入并由调用方拥有素材（EIP `:21-27,118`）。

建议使用 `symphonia` 作为统一格式解码候选，再明确选用高质量 polyphase/sinc resampler，记录源采样率/帧数/校验值并在 project 里保留引用；若引擎要复制素材，必须明示所有权变化。加入 44.1→48k、96→48k、mono/stereo、24-bit PCM、float、FLAC、长度与时间线 sample placement 的 WAV fixture。重采样测试比较帧数和通带/阻带，避免仅验证文件“能打开”。

### P1-5：64-sample block 不能保证全局亚毫秒事件精度

64 sample 在 48 kHz 时为 1.333 ms（设计 `:323-325`），所以“精度达到亚毫秒级”数学上不成立。调度误差若只能在 block 边界处理，最大量化偏移接近一个 block。可以保留 64-sample 合成调用以提高效率，但必须在 block 内按 sample offset 切分事件/automation 段或向 synth 传递 sample offset，并通过 impulse/CC 自动化测试测实际最大误差。MIDI 量化到 PPQ 480 时，tempo 120 下 tick 约 1.04 ms，也需要说明音符起点转换和渲染采样定位的精度预算。

自动 tail 1.5 s 不能同时满足“导出区间精确采样数”。设计 `:325` 已建议 `tail_seconds:0` 作对齐基准，进一步应把 artifact 的主体区间帧数与可选 tail 分开返回，防止消费者把含 tail 的 stem 与区间样本数混淆。`active_ratio`、silent/clipping、peak/RMS 也应定义统计窗口、声道聚合和 float 超 0 dBFS 处理。

### P1-6：Tempo Map 和 SMF1 导出需先定时间数学与事件规则

方案 §5/§8 描述多段 tempo map 与线性变速，但未定义 `curve:"linear"` 是 BPM 对 beat 线性，还是 microseconds-per-quarter 线性；两者积分不同。若 BPM 随拍线性变化，`t(b)=∫60/BPM(b) db`，不是将区间两端常 BPM 简单累加。实现应定义合法 map（beat 从 0 起、严格递增、最后段延伸规则、step/linear 插值）并用解析积分或有误差界的数值积分统一实现 beat→sample 与反求。Meter 变化影响小节编号但不影响物理时间，二者不可混算。

SMF1 的 tempo meta event 是整数微秒/四分音符，格式 1 的 tempo/meter 通常放在 conductor track；需要规定 PPQ、microseconds 四舍五入、同 tick 多事件顺序（tempo/meter、bank select、program change、note-off、note-on、CC）、音符结束 tick、0 tick 及超长 delta 拆分。测试必须对变速边界前后 beat/sample 往返误差、真实 DAW 导入的时长与拍号、SMF1 重读结果进行核对。当前 Wave 1 纳入这些能力会显著增大时间线风险，建议延后多段地图和连续 automation。

## 4. P2 可选优化

- 声明 `cold start <20 ms` 前注明测量定义（进程启动到 ping/discover 完成、是否包含首次 SF2 加载、文件系统冷热缓存、机器和采样数）。冷启动与 32 小节 5 轨全混/分轨 `<2s` 需提供固定 CI 主机基线。多轨 Rayon 并行还要限制并发 synth 实例与总内存，SF2 共享字体不代表声音引擎实例可并发共享。
- `request_id` LRU 4096 只能提供有界进程内幂等。若淘汰后重放可能再次执行写操作，且 `request_id` 同时作为写操作日志 ID，必须定义过期语义、ID 冲突/同 ID 不同 body 的行为、batch 外层/内层缓存。安全的初版可保留当前进程生命周期内的有限缓存并在命中时校验请求摘要。
- `.mproj.json` 的 schema version、未知字段、旧版本迁移、整数/浮点精度、NaN/Infinity 拒绝、损坏文件恢复和原子写入父目录 fsync 需补充 schema 约束。`Arc<Project>` 快照只说明内存切换，不代表磁盘 save 与 sound registry 的跨文件事务已经原子。
- 声学质量应先固定 FluidSynth 与现引擎的同源、同参数、同 MIDI fixture 的参考导出。比较全混和各 stem 的采样长度、Peak/RMS、静音比例、剪切、频谱/波形误差，并保留 blind listening 样本。不要用“±3~6 dB 可接受”作为目标区间，应将差异按具体 preset、CC、effects 情况定位并制定可接受误差。

## 5. 对方案第 11 节六个开放问题的逐条回答

### 1. SF2 crate 选型

暂定先做 OxiSynth spike，再与 rustysynth 和 FluidSynth 参考对照。基于 FluidSynth 移植的路线，OxiSynth更适合作为“行为接近旧实现”的首测候选，但当前没有本地 crate 源码/测试或维护状态证据，不能据此签字定版或宣称 CC11/64/1、pitch bend、鼓组、复音、modulator、FX 开关已经完整。两者均须用 P1-1 矩阵实测；未过 CC11/64、鼓组和关闭内置 reverb/chorus 的候选不进入 MVP。

### 2. 协议兼容性盲区

存在且影响面广。字段 shape 见 P0-1；`master` 与 `master_bus` 同时用于 `export_stem`、mix/effect route 查询和控制（`headless_engine.cc:852-854,935-941`）；`sound_catalog` 需 `{resources,host}`（`:959`）；错误 `status` 必须区分 rejected/failed（`:275-280`）；relative path 基于 inherited cwd，环境注入见 P0-4。另有稳定 track ID、MIDI note ID、音源 binding sidecar 恢复（`headless_engine.cc:385-416`）、支持真实 `sound_id` GM 别名、MIDI summary 统计、WAV/VAMP 能力条件等约束。EIP 单独不能证明 83/83。

### 3. 跨边界音符与 CC 保护

请求 note 必须完全落在 `[start,end]` 的允许时值范围内，即起点含左边界、终点可等于右边界；超出返回 `note_outside_range`。旧音符只有整个区间满足 `start<=note.start && note.end<=end` 才删，因而跨任一边界均保留。输入 CC 采用 `[start,end)`；只在 CC 字段参与替换时清理目标参数/通道范围内点。新增重叠音符可能按 merge policy 跳过，返回计数反映实际落盘结果。精准实现见 `midi_edit.cc:216-245,296-334,337-399`。需将以上边界全数纳入契约测试。

### 4. batch 原子模式与旧 partial_failure

默认非原子 + 可选 atomic 的语义组合对实现和测试都有明显复杂度，且“全回滚”无法自然涵盖 WAV artifact、全局 registry 和外部音频文件。旧协议明确不承诺通用事务回滚（EIP `:54-56`），实际实现按 step 执行并把 partial_failure 放在成功 batch 的 result 中（`headless_engine.cc:970-1004`）。建议兼容核心只实现旧行为，去掉本轮 `atomic:true`；若之后确有需求，仅对纯工程内可复制状态定义新版本原子事务，并先规定不可逆 side effect 的拒绝规则。

### 5. Sound Pack 存储、registry 和安全

选独立 `sound_packs.json`，让 pack 引用 registry 中的资源 ID。两者通过锁定 sidecar、锁内重新读取、临时文件写入/校验/fsync/rename/父目录 fsync 独立持久化；跨文件写入提供可恢复步骤，不能声称天然原子。路径以 manifest 父目录解析并校验 canonical path 与允许根，按需显式声明外部路径。扫描边界沿用 depth 6、2000 entries、跳过 symlink/dotfile。目录建组只做候选分类并暴露置信度/未映射结果，不能静默绑定。Integration 暂维持 v2 10 工具，通过 `music_sound` action 接入。

### 6. 听感与声学一致性风险

风险真实且没有当前量化基线。旧引擎 SF2 走 Ardour ACE Fluid Synth LV2（`sound_catalog.cc:233-247`，`headless_engine.cc:420`）；DSP parameter 真值来自实际 LV2 descriptor（`mix_control.cc:130-137`），本机没有这些 descriptor，因此方案中的部分范围必须先核实。应建立同一 SF2/MIDI/tempo/sample rate/CC/gain/effect preset 的 FluidSynth 参考 WAV，客观报告峰值、RMS、时长、活动比、裁切、频谱差与 stem 对齐，并做盲听。目标设为可解释的误差阈值，而不是凭空接受 ±3~6 dB。波次中先验证无 FX 原始合成电平，再按 EQ、compressor、reverb 逐一启用，隔离电平偏差来源。

## 6. 建议修订后的 Wave 1 最小验收清单

1. **协议兼容基线**：确认所有旧 op 的支持/unsupported 行为；对 discover、ping、session_summary、inspect、sound_catalog、midi_query、成功/错误 envelope 和 `batch` 保存金样；逐项核对 `request_id`、`status`、精确 `error_code`、`master`/`master_bus`、artifact 相对路径、rejected/failed 和环境变量行为。
2. **最小工程生命周期**：JSONL 启动、create/open、稳定 session_id/track_id、MIDI 与音频轨 CRUD、summary/inspect、save/close/reopen。验证目录工程兼容与 `.mproj.json` 映射、失败不污染状态、相同工程多进程锁冲突返回旧语义。
3. **MIDI 合同**：支持旧字段及 alias；实现 note id、CC controller/channel、默认 binding channel、`[start,end)`、跨左/右边界保护、重叠音符行为、实际增删计数。针对旧引擎构建逐项差分 fixture，并覆盖上层 I06/I09/I10/I11 中相关回归。
4. **Sound Catalog 核心**：先保证现用 SF2 资源注册路径、资源 shape、28 个上层使用的 curated GM preset ID 和 channel 9 鼓组；稳定读取/写入 `HME_SOUND_REGISTRY`。若 crate 选型或音源加载未通过 P1-1 矩阵，不承诺 Wave 1 端到端 SF2 渲染。
5. **WAV 和 Stem**：导出 WAV、区间、单轨、多轨及 `master`/`master_bus`。先无 FX 完成全混和 stem 帧对齐与静音/电平回归；支持 Wave 1 所承诺的 caller-owned WAV/FLAC 导入或明确修订 EIP/Wave 计划并取消“全量兼容”声明。错误时 artifact 不留半成品。
6. **batch 与幂等**：保持 `stop_on_error:true` 默认、逐 step 请求 ID/响应、partial_failure 与 failed index；验证重复 request_id 一致回放及不同 body 重用 ID 的定义。不在首波引入 atomic 模式。
7. **音频合成及基础性能**：选定并锁定 crate 和 SF2 fixture；验证 CC11/64/1、pitch bend、channel 9 drums、内置 FX 关闭、polyphony 上限与 tail；以固定宿主报告启动、首字体加载、32 小节 5 轨全混/分轨的 p50/p95，目标暂记为 benchmark 目标而非兼容前提。
8. **验收交付**：在不改 `music_integration` 源码的条件下，把 `HME_BINARY` 指向新 binary 执行约定的 83 项测试，记录测试数、失败栈和环境；同时执行旧/新引擎同一 golden corpus 的 JSON diff 和 WAV 指标对照。只有此项实测后才能宣称零修改兼容。DSP 参数 descriptor、Sound Pack、安全并发、Tempo Map、SMF1 和额外 Agent op 移到后续增量验收。

### 评审范围与证据限制

本报告基于指定方案、EIP、引擎源码和 `music_integration` 指定上层入口/测试的只读核对。没有运行 83 项测试或音频对照。测试目录中的部分用例是 mock/纯逻辑测试，并不都启动真实引擎，因此需以替换 `HME_BINARY` 后真实运行结果来确认实际失败数。当前本机缺少两种 Rust synth crate 和 Ardour LV2 参数源资料，相关结论保持待验证，不视为审查通过。
