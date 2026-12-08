# Wave 2 交付状态

日期：2026-12-04。基线 159976d；恢复标签 wave2-baseline-159976d。

已完成：Sound Pack 独立存储、canonical 双锁/两阶段恢复/路径防逃逸/候选扫描/CRUD/套用/导出；三类校准 DSP；解析 Tempo/Meter、连续 Automation、SMF1；增强 Preview；project_apply/dump、render_bundle、无状态 CLI。

验证：cargo test --locked 47 PASS；cargo build --release --locked、fmt、diff 检查通过；ldd 无非标准动态依赖；原集成 HME_BINARY 9/9 PASS；四 SF2、32 小节民谣与 24 小节华尔兹的 Bundle/CLI/SMF 真实实测通过。结果和边界详见 WAVE2_ACCEPTANCE_REPORT.md；接口详见 WAVE2_PROTOCOL.md。

只读范围：根 docs/ 与 wave0/ 的 490 文件哈希无变化；三个既有子仓干净；宿主 Pi 未接触。交付时清理本轮测量 WAV、临时工程、调试构建和隔离集成副本，保留 Release 二进制。

未覆盖：人工盲听、与 Ardour LV2 逐样本声学等效、实时播放；均不宣称已验收。OxiSynth 64-sample 内部 MIDI 粒度保留。

交付：本轮实现与报告一并提交；以 git log -1 与空 git status 核对最终提交。Wave 2 无未完成开发；不启动 Wave 3。
