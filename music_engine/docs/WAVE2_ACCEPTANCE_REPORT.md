# Wave 2 验收报告

日期：2026-12-04。基线：`159976d`。

## 结论

**PASS（本轮 Wave 2 范围）**。47 项 Rust 测试全绿，Wave 1 的 19 项核心测试与 9 项 `HME_BINARY` 真引擎集成全部通过；四个本地 SF2、32 小节民谣及 24 小节 3/4 华尔兹完成真实 JSONL/CLI 渲染、SMF1 导出和独立 WAV 测量。

实现全部位于 `music_engine/`。实现前在干净基线创建带说明恢复标签 `wave2-baseline-159976d`；未修改权威设计、Wave 0 或三个既有子仓。

## 交付范围

- Sound Pack：独立 `sound_packs.json`、canonical 双 sidecar 锁、固定 registry → packs 顺序、持锁重读与 fsync 原子替换；Manifest 防逃逸、两阶段导入与失败清理、目录候选及未映射诊断、CRUD、完整预检后原子套用、反向导出。资源删除/更新保护 Pack 引用。
- DSP：六段 Biquad EQ、按采样率缩放的立体声 Freeverb 网络、立体声关联 RMS/Peak 软拐点压缩器；公开参数 default/min/max 逐项对齐 Wave 0 TTL，响应形状对齐 06 金样。链顺序、bypass、enable、remove 与 Master 别名持久化；stem 只包含轨级 FX。
- 表现力：解析 Tempo 积分/反函数、Meter Map、逐 sample 的 gain/pan Automation 与整数 CC 切换；PPQ=480 的 SMF1、Conductor、Bank/Program、Notes/CC、确定性排序和原子导出。
- Agent/CLI：原子 `project_apply` replace/merge、无宿主绝对路径的 `project_dump`、并发 `render_bundle` 与声学/混音建议；无参数继续 stdio，新增 render/validate/pack import/list。增强 preview 保持旧探针兼容。
- 协议与完整字段说明见 `docs/WAVE2_PROTOCOL.md`；复现实测脚本为 `scripts/wave2_e2e.py`。运行时未新增 crate；`midly = 0.5.3` 仅作为 dev-dependency 独立重读验证，已锁定 Cargo.lock。

## 构建与验证

| 命令 / 项目 | 结果 |
|---|---|
| `cargo test --locked` | **47 PASS / 0 FAIL**；分组 6 / 7 / 6 / 2 / 4 / 0 / 7 / 8 / 7（含 support 0）。 |
| `cargo fmt --check --all`、`git diff --check` | 退出码 0。 |
| `python3 -m py_compile scripts/wave2_e2e.py` | 退出码 0。 |
| `cargo build --release --locked` | 退出码 0；最终构建 **5.601 s**；依赖/编译缓存已存在，不作为冷编译基准。 |
| Release 二进制 | **3,170,576 bytes**，ELF x86-64 PIE，stripped。 |
| `ldd target/release/music-engine` | 仅标准 `libgcc_s.so.1`、`libm.so.6`、`libc.so.6`、动态加载器及 vdso；**零非标准动态库依赖**。 |
| `python3 scripts/integration_lane.py` | **9 PASS / 0 FAIL / 0 SKIP**，退出码 0；隔离副本执行，原 `music_integration` 源码不变。 |
| `python3 scripts/wave2_e2e.py` | 退出码 0；四 SF2、两作品、每作品 Master + 6 stems、SMF1 与 CLI 一致性全部通过。 |

实际验收 Release SHA-256：

```text
97548bf989f9f078cfdfd7aa9c00475b385401cf914a4af7186a54f092d75b4b
```

依赖下载仅使用本任务明确沿用的 crates.io 权限，新增 midly 0.5.3；未联网搜索或更新 Git 仓库。既有 vendored hound 的弃用告警保留，没有修改 vendor。

## 针对性测试证据

| 分类 | 覆盖 |
|---|---|
| Wave 1 核心 19 项 | 生命周期/锁/幂等/批处理、MIDI 精确范围合同、旧集成等价 fixture、SF2/音频/干声/尾长/路径脱敏；原 effect/export unavailable 用例更新为正式可用。 |
| Pack 事务与安全 | 8 进程通过真实目录与 symlink 目录别名并发导入，无丢更新；双锁 canonical 同目标及 hardlink inode 别名防死锁；`..`/symlink 逃逸拒绝、显式外部授权、深度 6、2000 条目、dotfile/链接跳过；第二阶段落盘失败恢复、rename 后同步失败保留引用、清理失败残余 ID 诊断；套用失败零修改、增益/声像/鼓通道、导出重导入、资源引用保护及 SF2 预设变更再校验。 |
| DSP 参数与声学 | 每个公开参数从只读 Wave 0 TTL 读取 default/min/max，边界可用、越界拒绝；金样效果对象数值等价；1 kHz EQ +12 dB 对 50 Hz 参考振幅比 >3.7、master -6 dB 比值误差 <1e-5；0.8 常值信号在 -18 dB threshold 压缩后的稳态 RMS <0.25；混响具立体声差异与衰减尾响；改变链顺序影响压缩结果；bypass 等同干声；Master FX 不污染 stem，中段截取保留 Master 混响预热。 |
| Tempo / Automation | step、下降 linear 和近常速分支解析积分；8–24 beat 段积分按 ln(2) 闭式值校验；8/44.1/48/192 kHz 从 sample 反算 beat 再积分误差 <1e-6 sample（要求 <1），四舍五入后 sample 完全一致；非法/重复/非零起点地图回滚。gain/pan 在非块边界 sample 1/31/32/63/64/6013/11999 的误差 <1e-7；重复 lane/非法点整笔拒绝。 |
| SMF1 | midly 独立重读 Format 1 / PPQ 480 / Conductor / Meter / 多 MIDI 轨 / channel 9；线性 Tempo 每 1/8 拍产生 17 个事件；Note Off → CC → Note On、Bank CC → Program、量化同 tick Tempo 时间序；重复导出字节一致；零 tick 音符失败保留原文件且无 tmp。 |
| Agent / CLI / preview | replace/merge、稀疏 Note ID 往返与重复 ID 拒绝、未知/非法字段原子拒绝、重新打开持久化、音频路径脱敏；Bundle 与单 stem 完全一致，非法目标不创建输出；CLI 进程退出码/参数错误/指定 stem/SMF/registry；自定义 preview 乐句与 tail metrics、旧探针帧长不变。 |

Wave 1 真引擎 9 项：I01/I02 2 项，I03、I09 MCP profiles、I10、I11、I12 calibration、I13、J2 JACK 启动拒绝各 1 项。所有集成结果记录的 binary SHA-256 均与以上最终 Release 相同。

## 四 SF2、多曲目真实 E2E

音源身份（只读取本机既有文件，不复制进 Git）：

| 文件 | Bytes | SHA-256 |
|---|---:|---|
| `generaluser_gs.sf2` | 31,281,186 | `f45b6b4a68b6bf3d792fcbb6d7de24dc701a0f89c5900a21ef3aaece993b839a` |
| `symphony_hall_bank.sf2` | 28,013,272 | `8d546a69f862f53b67bec3aa650cb87cd784f3a5dfe173f0158cf5683fe90357` |
| `salamander_grand_piano.sf2` | 25,265,244 | `f0c8cb73b87e1b3b1a190e9e37ace4668fb4fcfa381f94aac00178b72e68fca4` |
| `jrhodes3_1977_mark1.sf2` | 79,004,270 | `c52d2b61900c64b045e657c08e8acfee6007a09fc4ba63e38407063a05536d60` |

Manifest 显式选择 GeneralUser bank 0 program 24/32 与 bank 128 program 0（guitar/bass/drums），Symphony bank 0 program 48（strings），Salamander 和 jRhodes bank 0 program 0。通过 `sound_pack_import` 注册四资源并建组 → `create` → `project_apply` → `sound_pack_apply` → `project_apply` 加 Outro 绝对 gain fade → `project_dump` → `render_bundle` + `export_midi` → 无状态 CLI render/SMF。

所有轨道使用轻度 reverb blend 0.08/0.12、room_size 0.65；Master 使用 threshold -14 dB、ratio 1.8、attack 20 ms、release 150 ms 的压缩器。最后四小节 BPM 随 beat 线性下降到起始的 72%，并有 gain/CC 淡出。根据首次分轨测量校准 Pack 默认 gain，未对导出的 WAV 事后归一化。

| 作品 | 长度 / 音符 | Tempo | JSONL Bundle | CLI render + SMF | Frames（含 tail） | 峰值 RSS |
|---|---|---|---:|---:|---:|---:|
| folk32 | 32 小节，4/4，832 notes | 88 → 63.36 BPM | 2.689 s | 2.262 s | 4,351,800 | 507,104 KiB |
| waltz24 | 24 小节，3/4，528 notes | 108 → 77.76 BPM | 1.037 s | 1.157 s | 2,047,433 | 507,104 KiB |

48 kHz stereo Float32；Bundle 显式 tail 1.5 s = 72,000 samples。下表含该尾长，Peak/RMS 为 dBFS，Active 为 50ms RMS > -60dBFS 的窗口比例。独立 scipy/numpy 重新读取实际 WAV，与引擎 metrics 的 Peak/RMS 差 <1e-5 dB，Active 与 clipping 完全一致。

| 作品 | 轨道 | Peak | RMS | Active | Clipping |
|---|---|---:|---:|---:|---|
| folk32 | master | -7.240 | -24.837 | 98.40% | NO |
| folk32 | guitar | -13.653 | -28.323 | 98.35% | NO |
| folk32 | bass | -13.436 | -29.863 | 63.23% | NO |
| folk32 | drums | -13.895 | -36.419 | 39.03% | NO |
| folk32 | strings | -14.056 | -30.220 | 98.35% | NO |
| folk32 | piano | -11.593 | -30.464 | 67.09% | NO |
| folk32 | rhodes | -16.407 | -30.183 | 84.79% | NO |
| waltz24 | master | -6.590 | -23.925 | 96.72% | NO |
| waltz24 | guitar | -13.618 | -27.798 | 96.60% | NO |
| waltz24 | bass | -13.253 | -28.100 | 90.75% | NO |
| waltz24 | drums | -13.897 | -34.502 | 52.81% | NO |
| waltz24 | strings | -14.384 | -30.396 | 96.60% | NO |
| waltz24 | piano | -11.519 | -28.600 | 90.87% | NO |
| waltz24 | rhodes | -16.351 | -29.437 | 87.47% | NO |

两作品全部 14 个 Master/stem 均非静音、无削波。打击乐/低音有设计上的休止与稀疏事件，Active 不要求与持续音相同。这里的“可听度”是电平、窗口活跃和非静音统计，不等同人工主观听感评审。

CLI 默认尾长为 0，因此其 RMS 与含 1.5 s tail 的 Bundle 略有差异；另按 CLI 的确切 `[0,end_samples)` 范围重新 JSONL 渲染，**每作品 7 个 WAV 逐字节相同**；JSONL 与 CLI 的 SMF 也逐字节相同。

- folk32：SMF1 7 tracks、8,935 bytes；含 tail 的 Master WAV SHA-256 `92e222cf887d2e56d0241175641698f3429c5c29bbfee6c94591b9badd88c1e9`。
- waltz24：SMF1 7 tracks、5,925 bytes；含 tail 的 Master WAV SHA-256 `b7ecc2c9a173f0f8887e4264a258b00ae1fd74b779ff4c6f75a54de1322345d3`。

## 验收边界与只读范围

参数边界与协议响应严格对齐本轮指定的静态 TTL/06 金样；原生 Freeverb/Biquad/软拐点算法未声明与 Ardour LV2 逐样本声学等价。本轮未启动 Ardour、未做人工盲听或实时 JACK/PipeWire 播放，实时 transport 继续返回既有 unavailable。OxiSynth 的内部 MIDI 调度仍为已知 64-sample 粒度；gain/pan Automation 本身逐 sample。

`project_dump` 不含宿主绝对路径；caller-owned 音频跨机器复用需由调用方按相对 source 放置素材。SMF 对超出 24-bit Tempo 或量化为零 tick 的音符明确报错。Bundle 的 WAV 分别原子写入，不宣称多个输出文件共同构成磁盘事务。

- 项目根 `docs/` 与 `music_engine/wave0/` 共 **490 个只读文件**按实现前 SHA-256 基线核对：零新增/删除/内容修改。
- `headless_music_engine`、`music_integration`、`music_agent_core` 的 `git status --short` 均为空；Integration 在本仓忽略目录的隔离副本运行。
- 未读取/修改或启动宿主 Pi。无提交、推送或部署到其他仓库。
- 大 WAV、临时工程、测试构建与隔离集成副本在交付前清理；保留验收 Release 可执行文件。报告、协议说明、源代码、测试、测量脚本与 Cargo.lock 在本仓一并提交，随后实查工作树为空。
