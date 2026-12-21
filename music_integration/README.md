# Music Integration

Integration 是工作台与音频引擎之间的 TypeScript 服务。它管理可复用的风格、曲式、参考曲资产和编曲流程，通过 JSONL 适配器操作 Lite 工程。

- [MCP 服务入口](packages/mcp-server/index.ts)负责 stdio 连接和工具注册。设置 `MUSIC_MCP_TOOL_PROFILE=v2` 可使用工作台的 10 个工具，默认配置还提供兼容接口。
- [工具分发](packages/mcp-server/tools.ts)定义各工具的参数和动作。[核心实现](packages/core/)包含音频阅读、扒谱、风格学习、编曲与混音。
- 在本目录执行 `npm ci`、`npm run build`。随后可用 `node build/packages/mcp-server/index.js` 启动服务，`HME_BINARY` 可指定已构建的引擎。
- 终端工作流见[手册的参考曲与终端命令](../docs/USER_MANUAL.md#参考曲与终端命令)。跨层接口规范见[共享契约](../contracts/README.md)。

## 人声修音与混音

人声制作沿用 MCP v2 的 10 个核心工具和工作台的 20 份内置技能。`music_analyze(mode="vocal_notes")` 提供只读分页音符分析，`music_inspect(view="vocal_edits")` 查看已有修音设置。修音改动通过 `music_revise(action="vocal_patch")` 写入隔离候选，`music_audition_render(action="preview_vocal")` 提供本地 A/B 试听。候选须由用户确认，采纳前检查全曲及完整自然尾音，真峰值须严格低于 −0.3 dBTP。

人声与伴奏的 AI 混音使用 `mixOnly`，可调整电平、效果、路由等混音参数，音高和时序由修音候选处理。人声分析、修音、降噪、去齿音、混音和渲染由 [Rust 音频引擎](../music_engine/README.md#vocal-production)用经典 DSP 在本机执行，无需本地神经网络。操作见[人声录制与精修](../docs/USER_MANUAL.md#人声录制与精修)。

### Optional specialist AMT checkpoints

The worker runs `Beat This!` (`beat_this/final0.ckpt`) for beat/downbeat tracking (supporting `2/4`, `3/4`, `4/4`, `6/8` and outlier-aware fermata segmentation so stable pulses can still populate empty-project `tempo_map` and `timing_basis`), tries ByteDance Piano for `source_mode: "solo_piano"` and isolated piano stems (with restrained isolated high-register overtone micro-spike filtering), and ADTOF-pytorch for isolated drum stems. Protocol v2 reports the backend that produced each specialist track. Basic Pitch (with bounded monophonic pitch bend) and DSP drum onsets remain the default fallbacks.

ByteDance Piano is pinned in `scripts/amt-models.json` and activates when the verified read-only archive is present at `bytedance_piano/key_release.pt` in the model store. ADTOF requires a pinned export. A `torchscript_amt_v1` archive takes mono float32 PCM and an integer sample rate, performs its own preprocessing, and returns clip-relative seconds. The ADTOF format returns class names in checkpoint order and event rows `[onset_sec, class_index, confidence]`.

The ByteDance Piano archive returns `("acoustic_sustain", notes, pedals)`. Note rows are `[onset_sec, offset_sec, midi_note, velocity]`, and pedal rows are `[down_sec, up_sec]`. The checkpoint was trained on sustain-extended offsets. Playback uses those note lengths and sends only CC64=0 at clip end so the pedal detections do not extend the notes again. The pedal tensor remains available for analysis. Exports tagged `key_release` represent physical key releases and the worker emits the detected CC64 intervals plus a clip-end release for that mode.

Export offline with `python scripts/export_bytedance_piano_torchscript.py CHECKPOINT.pth key_release.pt` in the AMT runtime. The exporter verifies the official checkpoint SHA-256 and converts its note and pedal networks to TorchScript with bounded overlapping inference and regression decoding. The architecture and decoder adapt [ByteDance's Apache-2.0 implementation](https://github.com/bytedance/piano_transcription/blob/1ade7dcd4348add669a67c6e6282456c8c6633bd/README.md#license). The converted weights are from *High-resolution Piano Transcription with Pedals by Regressing Onsets and Offsets Times* by Qiuqiang Kong, Bochen Li, Xuchen Song, Yuan Wan and Yuxuan Wang. [Zenodo record and checkpoint](https://zenodo.org/records/4034264), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).

Pass `project_import` to `music_analyze` in `audio_transcribe` mode to import into the open Lite project. Supply `expected_revision` and a unique `import_id`, and optionally `insert_beat` and `use_tempo_map`. Import uses the existing timeline unless the project is empty and the request opts into a compressed map from a reliable source grid. The optional transcription MIDI artifact uses a single tempo. The import receipt includes the affected track IDs and mapped section boundaries.

For reference learning, `music_style(learn_reference_bundle / export_reference_fact_draft)` produces an objective `fact_profile` (including 11-class extended chords, harmonic-minor/modal candidates, and full-mix `stems.mix` acoustics for stemless `solo_piano` / `solo_monophonic` inputs). For cleanup inspection, `music_inspect(view: "midi_events")` accepts up to `limit: 128` events per page and preserves terminal pedal-release `CC64=0` events located on `end_beat`.
