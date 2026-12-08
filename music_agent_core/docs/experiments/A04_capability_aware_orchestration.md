# A04 能力感知编排与故障恢复实验记录

状态：`PASS（模拟器全矩阵与离线 TUI 证据）`，停止点：`HUMAN_REVIEW`

## 交付范围

- `packages/integration-port/src/capability.ts` 固化内部能力快照与 Artifact 台账类型；`Eip001FaultSimulator` 现在维护 session、revision、history、四轨、BPM/拍号、音源/效果器、播放态和导出哈希。
- `packages/music-domain/src/orchestrator.ts` 实现 `discover → create_empty_project → create_tracks → bind_sounds → set_tempo_signature → write_tracks → mix_effects → save → readback → offline_export → design_record` 分阶段编排。
- 每个高风险写阶段前复核 `provider_version / captured_at / ttl / engine_session_id / backend_mode / capability_fingerprint`。能力指纹改变时追加 `capability_changed` 事件并进入 `WAITING_USER` 审批门；可选 `replanOnCapabilityChange` 才允许继续。
- SFZ/SF3 等 `unsupported` 音源透明降级到 `sf2.fluidr3_gm` 或 `lv2.reasonablesynth`，原因写入脱敏 Markdown；无音源、Vamp 缺失不会伪造 `VERIFIED`。
- Artifact 台账记录 `artifact_id / relative_path / engine_session_id / engine_revision / sha256 / created_by / availability`，`technical_rendered` 与 `human_listened` 分开；TUI 明示“待人工试听”。
- `executeBatchWithRecovery` 先只读核对 `session_summary`，从失败步恢复，绝不重放已完成步；`save_verify_uncertain` 强制进入 `RECOVERY_REQUIRED` 后再核对并继续。

## 自动化证据

`tests/a04.test.ts` 覆盖：全能力四轨创作、SFZ 降级、无音源阻断、Vamp 缺失 `PARTIAL`、能力变化审批、`ENGINE_BUSY`、`edit_while_playing`、batch partial failure、save verify uncertain、模拟器 revision/history/artifact 一致性和真实 Pi `TuiBase` 离线投影。测试输出：

```text
TUI_CAPABILITY_AND_ARTIFACT_PROJECTION=PASS
```

一键命令：

```bash
cd music_agent_core
./scripts/check_env.sh
./scripts/build.sh
npm run check
```

证据边界：以上为 `Eip001FaultSimulator` 的独立模拟器证据，未完成真实 `music_integration` 联调，不标记 `integration-verified`；离线渲染技术证据仍需人工试听才能形成 `human_listened`。

## 故障恢复摘要

| 故障 | 行为 | 终态 |
|---|---|---|
| `rejected / ENGINE_BUSY` | 有限退避后重启单写者并重试；超过预算则阻断 | `VERIFIED` 或 `BLOCKED` |
| `rejected / edit_while_playing` | 先 `stop`，再用新 operation id 安全继续 | `VERIFIED` |
| `batch partial_failure` | 先 `session_summary`，保留已完成步，从失败索引恢复 | `VERIFIED` / `BLOCKED` |
| `save_verify_uncertain` | 追加 `RECOVERY_REQUIRED`，只读核对真实状态后再保存 | `VERIFIED`（含恢复证据） |
| 能力指纹变化 | 发出 `capability_changed`，默认等待人工重规划 | `WAITING_USER` |
| Vamp 不可用/无音源 | 诚实输出缺口，不伪造渲染成功 | `PARTIAL` / `BLOCKED` |
