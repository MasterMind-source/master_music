# E00｜Ardour 9.10 源码分析与 G1 证据

- 实验日期：2026-11-27（Asia/Shanghai）
- Ardour：标签 `9.10`，commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`
- 参考源码：`headless_music_engine/reference/ardour/`
- 本文只记录实际阅读过的路径、符号和命令；未构建、未运行 Ardour，运行结论标为待 E01 验证。

## 1. 无界面入口与控制形态

### 1.1 已存在的原生入口

**`headless/load_session.cc`（`hardour`）**

- Linux 默认 `backend_name = "JACK/Pipewire"`（`:59-63`）。`load_session()` 创建 `AudioEngine`、`set_backend()`、`start()`，再创建 `Session` 并 `set_session`（`:68-91`）。
- 命令行参数只有版本、帮助、插件旁路/禁用、调试、client name、硬件优化和禁止连接端口（`:140-155`、`:158-226`）；没有建工程、结构化命令或状态查询通道。
- 主循环只等待 `CrossThreadChannel`，收到 SIGINT/SIGTERM 或 `Common/Quit` 后移除 Session、停引擎、`ARDOUR::cleanup()`（`:258-289`）。这证明它是可用的无 GUI Session loader/smoke runner，但不是完整 Engine 控制协议。

**`luasession/luasession.cc`（`ardour-lua`）**

- `init()` 调用 `ARDOUR::init(true, localedir)`，建立事件循环和 `SessionEvent` 线程池（`:144-164`）。
- `prepare_engine()` 在没有 backend 时明确选择 `"None (Dummy)"`（`:183-203`）；`start_engine()` 设置采样率后调用 `AudioEngine::start()`（`:206-221`）。
- `_create_session()` / `_load_session()` 完成建工程/读快照、采样率读取和 `new Session`（`:224-285`）；绑定给 Lua 的全局函数为 `create_session`、`load_session`、`close_session`、`sleep`、`quit` 和 `set_debug_options`（`:415-453`）。
- 非交互脚本在 `main()` 中通过 `lua->do_file()` 执行，随后关闭 Session、停引擎、`ARDOUR::cleanup()`（`:614-660`）。
- `MyEventLoop::run()` 的实现是空操作注释 `TODO process Events`（`:101-126`）。这意味着 Lua 是最短的实验入口，但不能把当前事件循环当成已经满足持续多轮、结构化状态与错误终态的生产控制面。

**`libardour` 生命周期**

- `AudioEngine` 构造函数立即 `discover_backends()`（`libs/ardour/audioengine.cc:83-121`）；backend 模块按 `*backend.so` 等模式从 backend search path 动态发现（`:865-909`）。
- `set_backend()` 找不到名称返回空指针；切换时先 `drop_backend()`，实例化目标 backend，再保存 `_backend`（`:993-1040`）。`drop_backend()` 会停止旧 backend、通知 Session `engine_halted()`、清理端口和 backend 对象（`:993-1013`）。
- `start()` 调用 backend `start()`；backend 非 realtime 时把 RT priority 设为 0，若已有 Session 则更新其 sample rate（`:1044-1101`）。

### 1.2 三条候选路线比较

| 路线 | 真实源码依据 | 持续运行/多轮编辑 | 引用与状态 | 终态/错误 | 构建复杂度 | 上游维护 | 结论 |
|---|---|---|---|---|---|---|---|
| 1. 复用 `luasession`/Lua | Lua 绑定与 create/load/close 位于 `luasession/luasession.cc:415-453`；`SimpleExport` 绑定在 `libs/ardour/luabindings.cc:1848-1855` | 可在单进程脚本中反复操作，但当前 `MyEventLoop::run()` 是 TODO，需自建泵/等待约定 | Lua 直接接触 Session/Route/Plugin 对象；稳定不透明 ID、结构化快照需外层封装 | Lua 错误可返回脚本状态，但当前入口没有持久化 command record | 最低：使用现成 `ardour-lua` | 中等：依赖 Lua bindings 的内部语义，升级时需回归脚本 | 作为 E01 spike/控制面原型首选 |
| 2. 直接链接 `libardour` 的精简 C++ 进程 | `headless/wscript` 链接 `libardour`，`load_session.cc` 已调用 `ARDOUR::init`/`AudioEngine`/`Session` | 最好：可明确拥有事件线程、Session 生命周期和单写者队列 | 可在适配层把 UUID/对象映射成不透明引用；结构化状态和错误可由 C++ 明确建模 | 最强，但要自行处理线程、异常、保存返回值和崩溃恢复 | 较高：依赖 Waf 生成的内部库和构建宏 | 高：`libardour` 内部符号/头文件变更会影响适配层 | 作为 E01/E02 稳定控制适配层方向 |
| 3. 原生入口 + 最小 C++ 扩展通道 | 现成 `luasession`/`headless` 作为 bootstrap，再接独立 C++ channel；无需先改上游 | 可保留原生 Session/backend 线程，扩展层串行化调用 | 扩展层可隐藏内部对象；需明确跨线程 dispatch 和引用失效 | 可统一 JSON/行协议或本地 IPC 的终态，仍需真实磁盘回读 | 中等：外部适配层 + 上游原生构建 | 低于 Fork；只有遇到阻塞再形成小补丁集 | G1 推荐的落地形态；先外置，不冻结上游 C++ patch |

### 1.3 对路线选择的含义

E00 不证明现有 Lua 入口已经支持生产级 Engine API，也不证明需要 Fork。推荐先用路线 1 做最小建工程/保存/导出 spike，同时把控制边界设计成路线 3 的独立 C++/Lua 适配层；只有 E01 的真实实验显示 Lua 事件泵、对象引用或错误终态无法满足，才在 E02 前提出最小补丁集。路线 2 的直接 C++ 链接应作为需要结构化状态和持续运行时的实现基础，而不是把 `headless/load_session.cc` 当成最终协议。

## 2. Dummy 离线与 JACK/PipeWire 实时双后端

### 2.1 源码事实

- Waf 选项是 `--with-backends`（`wscript:844-845`），默认路径先把 `dummy` 放入列表，再按平台/已探测库加入 `jack`、`pulseaudio`、Linux `alsa`；即使用户不列 dummy，配置也会补上 dummy（`wscript:1417-1443`）。
- Dummy 模块构建为 `dummy_audiobackend`（`libs/backends/dummy/wscript:11-29`）。`DummyAudioBackend::name()` 返回内部名 `"Dummy"`，`is_realtime()` 返回 `false`（`dummy_audiobackend.cc:109-119`）；默认采样率 48000、周期 1024（`:64-84`）。
- Dummy `_start()` 注册系统端口、调用 `engine.sample_rate_change`/`buffer_size_change`，启动自己的 process thread；`freewheel(bool)` 只切换 `_freewheeling` 标志并返回 0（`:408-478`）。它的设备枚举包含 `"Silence"`、各种测试信号和 Loopback，而不要求声卡（`:121-145`）。
- JACK backend 在 Linux 的名称为 `"JACK/Pipewire"`，`available()` 取决于 JACK connection handle，`is_realtime()` 调用 `jack_is_realtime`（`libs/backends/jack/jack_audiobackend.cc:97-124`）。`freewheel()` 映射到 `jack_set_freewheel`，实时 transport 映射到 `jack_transport_start/stop`（`:549-585`）。
- `AudioBackend` 接口明确规定 freewheel 是在保持端口连接时不等待设备、连续调用 `process_callback` 的模式；freewheel 期间物理端口不得使用（`libs/ardour/ardour/audio_backend.h:653-670`）。

### 2.2 离线导出路径

- `Session::start_audio_export(position, realtime, region_export)` 要求从非 process thread 调用；非 realtime 导出设置 `process_function` 后连接 Freewheel 信号并调用 `_engine.freewheel(true)`（`libs/ardour/session_export.cc:114-125`、`:219-249`）。
- `AudioEngine::freewheel()` 只是转发到当前 backend（`libs/ardour/audioengine.cc:1177-1187`）。因此离线导出不是另起一个“渲染器”，而是在当前已启动 Session/AudioEngine 上切换 freewheel。
- LV2 插件在 freewheel/export 时把 worker 设为同步（`libs/ardour/lv2_plugin.cc:3497-3528`），并把 `lv2:freeWheeling` 控制端口置为 1（`:2898-2904`）。这为离线确定性提供了源码依据，但插件本身的非确定性仍须 E01 实测。

### 2.3 切换策略与当前结论

1. **同一 Session 内离线/实时切换**：源码支持在 backend 不变时用 `Session::start_audio_export(..., realtime=false)` 进入 freewheel，结束后 `ExportHandler`/Session 退出 freewheel；这不要求重开 Session。Dummy 与 JACK/PipeWire 都实现 `freewheel()`，但只有 JACK/PipeWire 还承担实时物理端口和 transport。
2. **Dummy ↔ JACK/PipeWire backend 切换**：`AudioEngine::set_backend()` 会先 `drop_backend()`，而 `drop_backend()` 会停止旧 backend、通知现有 Session `engine_halted()` 并清掉端口。因此安全切换应在 E01/E02 设计为“保存/停止或关闭 Session → 替换 backend → 重新 start → 重新挂载/校验 Session”；不能把运行中的 backend 指针直接替换。
3. **无声卡环境**：Dummy 不创建物理声卡连接，源码提供 Silence 设备与非 realtime process thread；从代码路径看，Dummy 离线导出不需要 X11/Wayland。可是 9.10 的根 Waf 仍递归构建 `gtk2_ardour`（`wscript:403-407`），因此“运行期无 GUI”与“构建期不需要 GUI 依赖”必须分开，前者要到 E01 通过 `DISPLAY`/`WAYLAND_DISPLAY` 为空的真实构建运行验证后才能写成通过。
4. `headless/load_session.cc` 默认 Linux backend 是 JACK/PipeWire，而 `luasession` 的 `prepare_engine()` 默认是 Dummy；E01 应显式选择 backend，避免把两个入口的默认值混同。

## 3. 无 GUI 下插件与多音源宿主机制

### 3.1 LV2 扫描、实例化与 UI 边界

- `PluginManager::refresh()` 在核心层扫描 LADSPA、Lua DSP、LV2（`plugin_manager.cc:460-481`）；`lv2_refresh()` 调 `LV2PluginInfo::discover()` 并登记 plugin metadata（`:1105-1116`）。这些扫描路径不调用 GTK。
- `LV2Plugin` 实例化时通过 `lilv_plugin_instantiate()` 创建实例（`lv2_plugin.cc:717-728`），建立 URID、worker、state、atom buffer 等宿主 feature（`:623-710`）。
- UI 选择发生在实例化后的单独分支：只有在插件存在 UI 且编译启用了 SUIL 时，才按 X11/Gtk UI 类型选择；否则仅记录可用 UI 描述，不会因为没有 UI 而拒绝实例化（`lv2_plugin.cc:964-1029`）。E00 没有发现 `DISPLAY`/`WAYLAND_DISPLAY` 读取或强制打开窗口的核心路径。
- 状态接口在实例化时恢复默认 state（`:795-804`），在 Session 保存时把控制端口、LV2 state 目录和 `state.ttl` 写入工程（`lv2_plugin.cc:1495-1579`），重开时由 `set_state()` 根据 `state-dir` 读取 `state.ttl` 并 `lilv_state_restore()`（`:2335-2408`）。因此无 GUI 的“扫描/实例化/状态保存/恢复”在源码结构上是可能的；具体插件是否要求 GUI 线程仍须逐个实测。

### 3.2 SF2/SF3、SFZ、LV2、WAV/FLAC 的实际链条

| 格式/能力 | 源码证据 | E00 结论 |
|---|---|---|
| SF2 | `libs/plugins/a-fluidsynth.lv2/a-fluidsynth.cc:189-253` 的 `load_sf2()` 调 `fluid_synth_sfload()`；TTL 的可写属性叫 `urn:ardour:a-fluidsynth:sf2file`（`a-fluidsynth.ttl.in:20-42`） | 这是当前最清晰的无 GUI 真实音源链：MIDI → `a-fluidsynth.lv2` → 内置 FluidSynth → SF2。首个 E01 候选为 MIT `fluid-soundfont-gm`。 |
| SF3 | 内置 FluidSynth 的 `libs/fluidsynth/src/fluid_sffile.c` 注释明确写出可识别 SF2、SF3 或 DLS；`fluid_sfont.c`/`fluid_defsfont.c` 也有 SF3 压缩样本路径 | Ardour wrapper 仍以 `sf2file` 命名；没有 E00 运行证据证明 a-fluidsynth 的保存/重开/发声对 SF3 完整可用，暂列“源码可能支持、运行待验证”。 |
| SFZ | 在 `libs/ardour`、`headless`、`luasession` 的精确搜索 `rg -ni '\\bsfz\\b'` 只有测试 patch 名称命中，没有 SFZ loader/宿主类 | 不能把 SFZ 记为 Ardour 9.10 原生能力；需外部 LV2/SFZ 插件并在 E04 另行验证。 |
| 原生 LV2 | `PluginManager::lv2_refresh()` → `LV2PluginInfo::discover()`；`LV2Plugin` 通过 Lilv instantiate、ports、worker、state interface | 适合无 GUI 宿主研究；插件 UI 不等于插件 DSP，E01 应选无 UI 依赖的 instrument。 |
| WAV/FLAC | 根/核心 Waf 对 `sndfile` 为 mandatory，`gtk2_ardour/wscript` 对 `flac` 有检查；Session/AudioSource/Export 走 Ardour 音频源和 ExportHandler | 这是工程音频素材/导出链，不是音源插件。是否能在 headless Session 中完成导入、保存和 WAV 导出，交 E01 垂直切片。 |

### 3.3 状态保存竞态与 sfizz 风险

- Session 保存用 `save_state_lock` 防止不同线程并发保存，并先写临时文件再 `g_rename` 到 `.ardour`（`libs/ardour/session_state.cc:834-959`）。Route 序列化在 `_processor_lock` 读锁中逐个调用 processor `get_state()`（`libs/ardour/route.cc:2689-2714`）。
- LV2 state 保存会创建递增 `stateN/state.ttl`，以 `lilv_state_equals()` 避免无变化重复写；`set_state()` 读取该目录并在 Session loading 时调用 `latency_compute_run()`（`lv2_plugin.cc:1516-1578`、`:2402-2427`）。
- 内置 `a-fluidsynth.lv2` 对音色重载使用 LV2 Worker：`queue_reinit`/`reinit_in_progress` 防止重复排队，`work()` 在线程 worker 中 `load_sf2()`，`work_response()` 回到宿主线程恢复程序状态（`a-fluidsynth.cc:782-881`）；`restore()` 在已有重载排队时返回 `LV2_STATE_ERR_UNKNOWN`（`:948-1012`）。这解释了可观察的“状态不确定/重载竞态”边界。
- 本次源码中没有 sfizz 实现；搜索只会在测试 patch 名称或外部资源语境出现。不能把 V1 的 sfizz 保存竞态写成已由 9.10 解决。E04 必须对实际选定的 sfizz/LV2 插件做重复保存、强退、重开和发声回读。

## 4. E00 结论（供 G1 ADR）

1. Ardour 9.10 已提供足够的原生 headless bootstrap：`luasession` 适合最小脚本 spike，`libardour`/`AudioEngine`/`Session` 适合独立控制适配层；`headless/hardour` 本身不足以作为最终结构化协议。
2. Dummy 是无声卡、非 realtime、支持 freewheel 的离线基线；JACK/PipeWire 是需要服务/连接的 realtime 试听基线。两者共存于同一构建，但 backend 替换必须经过停止/保存/重挂载边界。
3. LV2 的 DSP/状态核心路径不依赖 GUI；GUI UI 选择是可选分支。内置 a-fluidsynth 给出许可清晰的 SF2 首条真实链，SF3 需验证，SFZ 无原生宿主证据。
4. 本轮没有足够证据冻结公开 API、稳定对象引用、错误码或跨项目协议；这些留到 G2/G3。
