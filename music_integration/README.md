# Music Integration

Integration 是工作台与音频引擎之间的 TypeScript 服务。它管理可复用的风格、曲式、参考曲资产和编曲流程，通过 JSONL 适配器操作 Lite 工程。

- [MCP 服务入口](packages/mcp-server/index.ts)负责 stdio 连接和工具注册。设置 `MUSIC_MCP_TOOL_PROFILE=v2` 可使用工作台的 10 个工具，默认配置还提供兼容接口。
- [工具分发](packages/mcp-server/tools.ts)定义各工具的参数和动作。[核心实现](packages/core/)包含音频阅读、扒谱、风格学习、编曲与混音。
- 在本目录执行 `npm ci`、`npm run build`。随后可用 `node build/packages/mcp-server/index.js` 启动服务，`HME_BINARY` 可指定已构建的引擎。
- 当前工作流与回归入口见[日常使用手册](../docs/DAILY_USAGE_GUIDE.md)。跨层变更请先读[开发约定](AGENTS.md)和[共享契约](../contracts/README.md)。

### Optional specialist AMT checkpoints

The worker tries ByteDance Piano for `source_mode: "solo_piano"` and isolated piano stems, and ADTOF-pytorch for isolated drum stems. Protocol v2 reports the backend that produced each specialist track. Basic Pitch and DSP drum onsets remain the default fallbacks.

The two specialist entries in `scripts/amt-models.json` are disabled until an application release pins the SHA-256 of a reviewed export. The `torchscript_amt_v1` export takes a mono float32 waveform tensor and an integer sample rate. It performs its own preprocessing and returns clip-relative seconds. The ADTOF export returns class names in checkpoint-output order and an event tensor with columns `onset_sec`, `class_index`, and `confidence`. The Piano export returns the string `key_release`, a note tensor with columns `onset_sec`, `key_release_sec`, `midi_note`, and `velocity`, and a pedal tensor with columns `down_sec` and `up_sec`. Validate physical key-release labels before approving the export. Sustain-expanded MIDI or note offsets cannot supply that contract.

Pass `project_import` to `music_analyze` in `audio_transcribe` mode to import into the open Lite project. Supply `expected_revision` and a unique `import_id`, and optionally `insert_beat` and `use_tempo_map`. Import uses the existing timeline unless the project is empty and the request opts into a compressed map from a reliable source grid. The optional transcription MIDI artifact uses a single tempo. The import receipt includes the affected track IDs and mapped section boundaries.
