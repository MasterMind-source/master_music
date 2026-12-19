# Engine ↔ Integration 边界

本目录记录 Rust 音频引擎（`music_engine`）向 Integration（`music_integration`）及桌面宿主提供的公开协议规范。引擎的内部工程结构与渲染实现细节对消费方保持不透明，双方通过 JSONL 协议、能力位声明和版本化工程 Schema 协作。

## 规范列表

- [EIP-001 核心公开能力](EIP-001_headless_engine_core_capabilities.md)：工程生命周期、MIDI/CC 编辑、音频渲染与基础协议语义。
- [工程 Schema 2.0](PROJECT_2.md)：Schema 1.0/2.0 兼容性、音源绑定快照与总线路由结构。
- [用户音源与版本化绑定](SOUND_V2.md)：托管音源库、内容摘要校验、搜索分页与缺失依赖处理。
- [候选事务与原子复合混音](CANDIDATE_MIX.md)：隔离候选事务、`mix_composite`、效果器扩展参数、离线 GR 统计与真峰值校验。
- [混音扩展 0.2.5](MIX_V025.md) 规定分组、分轨、效果槽、自动化、候选试听和安全衰减。
- [`eq-response.json`](eq-response.json)：EQ 频响曲线跨层一致性测试基准。
