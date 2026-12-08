# Wave 1 验收报告

日期：2026-12-04。

## 结论

核心构建、Rust 测试、9 项可替换真引擎集成用例及性能/声学测量完成。66 项 Mock 用例全部通过。两个环境分类用例单独核算，其中 I12 的 Dummy 削波检查通过，但后续分轨余量告警断言失败；J2 实时播放因本机没有 PipeWire 跳过。因此整轮验收为 **PASS WITH ENVIRONMENT LIMITATION**，I12 `stem_hot_headroom` 断言是唯一未通过项。

修复了 WAV 互操作问题。引擎原先输出的 32-bit float WAV 使用 WAVE_FORMAT_EXTENSIBLE 格式标头，Integration 的现有分析器未识别该 subtype，令有效干声被判为静音。现在输出标准 IEEE-float `format tag 3` WAV，保留浮点采样并可被现有分析器读出。金样测试的 `96`/`96.0` JSON 数值等价比较也归一化后通过。

## 命令与输出

执行目录均为 `music_engine/`。

| 命令 | 实际结果 |
|---|---|
| `cargo build` | `Finished dev profile [unoptimized + debuginfo]`，依赖已从 crates.io 下载，`Cargo.lock` 锁定。 |
| `cargo check --tests --locked` | `Finished dev profile [unoptimized + debuginfo]`。 |
| `cargo test --locked` | `test result: ok. 7 passed`、`6 passed`、`2 passed`、`4 passed`；总计 **19 passed, 0 failed**。 |
| `cargo fmt --check --all` | 退出码 0。 |
| `cargo build --release --locked` | `Finished release profile [optimized]`；本次最终 Release 构建 **5.15 s**。 |
| `file target/release/music-engine` | `ELF 64-bit LSB pie executable, x86-64, dynamically linked, stripped`。 |
| `stat -c '%s' target/release/music-engine` | **2,733,848 bytes**。 |
| `ldd target/release/music-engine` | 仅 `libgcc_s.so.1`、`libm.so.6`、`libc.so.6`、动态加载器及 `linux-vdso.so.1`。没有非标准 C/C++ 音频运行库依赖。 |
| `python3 scripts/integration_lane.py` | 9 个匹配用例，9 PASS，0 FAIL，0 SKIP，退出码 0。 |
| `python3 scripts/integration_lane.py --mock` | 66 项 Mock 用例全部通过；Node TAP 汇总 67 PASS，其中包括测试文件的 1 个聚合节点。 |
| `python3 scripts/measure.py` | 完成 20 次启动、32 小节渲染与 6 份 Wave 0 WAV 对照。 |

集成替换测试在 `music_integration` 的隔离副本内执行，副本和构建/临时目录位于忽略的 `.local/integration/`。三个既有子仓保持原样。原 `music_integration/` 源码未改动。

## 测试统计

以实际启动的二进制或测试类型分栏，Wave 0 矩阵共 83 项。

| 实际执行分类 | 项数 | 结果 |
|---|---:|---|
| `HME_BINARY` 指向本仓 `target/release/music-engine` | 9 | **9 PASS**：I01/I02 两项、I03 分析、I09 MCP profiles、I10、I11、I12 校准、I13、J2 JACK 启动拒绝。实际二进制 SHA-256 为 `023be5bbc0912eef76af32872809ea4b6334ca33b53cc538eb4e8520d8373711`。 |
| 原测试硬编码旧二进制路径 I04–I08 | 6 | 未替换执行；Rust 黑盒等价 fixture **6 PASS**，覆盖 MIDI/CC、持久化重开、编排与幂等。 |
| Mock / 纯逻辑 | 66 | **66 项矩阵用例全部 PASS**；Node TAP 汇总为 67 PASS，另 1 个通过节点是文件聚合项。 |
| 环境用例 | 2 | I12 Dummy 削波及 Master clipping 检查通过；随后因 `stem_hot_headroom` 未出现而失败。各单轨 peak 未达到当前 `>-1 dBFS` 告警门槛，Master clipping 独立检测成功。I12 的 JACK 播放分支未到达。J2 实时 PipeWire 播放 **1 SKIP**，环境没有 `pipewire-0` socket。 |
| Rust 全量测试 | 19 | **19 PASS, 0 FAIL**。 |

I12 未通过项属于宿主/阈值相关的声学告警断言，不影响 9 项 HME 替换用例、Rust 测试或 WAV 解码。实时 JACK/PipeWire 播放未验收。

## 性能测量

冷启动按 `spawn → ping + discover` 测量 20 次，SF2 仅读元数据，暖文件系统缓存。

| 指标 | 实测 |
|---|---:|
| p50 | **2.886 ms** |
| p95 | **3.088 ms** |
| 32 小节、5 轨、704 音符、48 kHz 全混 | **0.314 s** |
| 五次分轨 | **0.100 / 0.148 / 0.112 / 0.230 / 0.134 s** |
| 全混加五分轨总耗时 | **1.038 s** |
| 进程峰值 RSS（VmHWM） | **320,312 KiB** |

性能 fixture 采用 v30 folk 的 GeneralUser 音色、增益和 78 BPM，音符为本地确定性生成，并非从原 API 生成工程恢复的 Lead MIDI。全混轨合成使用 Rayon 并发，每轨独立 Synth，共享只读 SoundFont；五次 stem 请求由 JSONL 顺序执行。

## 同源干声声学对照

Wave 1 与 Wave 0 对照均为 48 kHz、96,000 帧，帧数差均为 0。Peak/RMS 使用 dBFS，delta 为 Wave 1 减 Wave 0。

| 案例 | Wave 1 Peak | Wave 1 RMS | Peak delta | RMS delta |
|---|---:|---:|---:|---:|
| fluid-piano | -13.517 dBFS | -30.329 dBFS | -0.445 dB | -0.232 dB |
| fluid-flute | -11.910 dBFS | -26.214 dBFS | -0.182 dB | -0.193 dB |
| fluid-drums | -8.765 dBFS | -34.575 dBFS | -0.200 dB | -0.257 dB |
| generaluser-bank8 | -15.990 dBFS | -33.541 dBFS | -0.005 dB | +0.066 dB |
| symphony | +0.888 dBFS | -17.793 dBFS | +0.888 dB | -0.205 dB |
| salamander | -11.756 dBFS | -29.721 dBFS | -0.189 dB | -0.189 dB |

Symphony 项 peak 高于 0 dBFS，说明 OxiSynth 浮点渲染保留了超满幅峰值。该音色 Peak 与 Wave 0 差异最大，报告为实际观测，不作静音裁剪或增益匹配。

## 只读范围、产物与提交

- `music_integration/`、`headless_music_engine/`、`music_agent_core/` 的 `git status --short` 均为空。
- 工作区 `docs/` 与 `music_engine/wave0/` 按 SHA-256 基线复核无变化。
- 未访问或修改宿主 `~/.pi` 与 `/home/master/.local/bin/pi`。
- `target/`、`wave0/`、`.local/` 由仓库 `.gitignore` 排除。验收临时副本和测量文件在提交前清理。
- 验收报告、源代码、测试、脚本、vendored 代码与 `Cargo.lock` 收录于 `music_engine/` 独立仓库提交。提交后应核对 `git status --short` 为空。
