# A11 实验记录：V2.1 Agent 解耦瘦身、通用高性能基础与音乐 Agent 专属优化

- **日期**：2026-12-01
- **所属阶段**：V2.1 Phase 3（`music_agent_core` 单仓演进）
- **状态**：`PASS`（`62/62` 全绿，`FULL_OFFLINE_REGRESSION=PASS`，`HOST_PI_SNAPSHOT_DIFF=0`，`REFERENCE_PI_WRITABLE_FILES=0`）

## 1. 改造目标与架构收敛

1. **剥离硬编码曲风/配器知识**：将 `packages/music-domain/src/composition.ts` 降级为 `@deprecated` 离线兜底兼容层，新增风格无关的 `fetchStyleBlueprint` + `SectionChunkPlanner`，让 Agent 通过 `music_integration` 的 `music_style` 动态拉取与消费风格蓝图。
2. **通用高性能 Agent 基础能力增强**：
   - `packages/runtime-core/src/resilience.ts`：`ModelRouter`（`planner` / `reviser` / `fallback` 角色路由与热切换）+ `withExponentialBackoff`（429/5xx/超时指数退避重试 + AbortSignal + 故障自动切换）。
   - `packages/runtime-core/src/preferences.ts`：`IsolatedPreferenceStore`，严格限定在 `<isolationRoot>/preferences.json` 原子写盘，并在 `assertIsolatedPath` 中强制拦截任何宿主机 `~/.pi` 或 `.pi` 目录段。
   - `packages/runtime-core/src/trace.ts`：`ExecutionTracer`，统计每工具耗时、batch 命中率、重试/failover 次数与 Token 消耗并脱敏落盘。
3. **音乐 Agent 专属深度适配与原生 Pi TUI 打磨**：
   - `packages/music-domain/src/music-memory.ts`：`MusicInvariantsMemory`，在 `context_with_system` 与 `session_before_compact` 中锚定调性、BPM、拍号、当前 `style_id`、曲式段落状态、声部角色、Checkpoint 与用户锁定不可修改区间（`LOCKED_DO_NOT_MODIFY`），保持 Prompt Cache 静态系统前缀稳定。
   - `packages/integration-port/src/mcp-client.ts` & `packages/pi-core/src/music-tui-runtime.ts`：接入 V2.1 10 工具精简集（`toolProfile: "v2"`，`V2_MUSIC_TOOL_NAMES` / `MCP_V2_TOOL_NAMES`），同时默认 `compat` 保持 18 工具向后兼容；原生 Pi 工作台新增 `/style`、`/checkpoint`、`/ab`、`/lock`、`/prefs`、`/trace` 快捷命令与状态栏实时展示。

## 2. 验收与回归证据

执行命令：

```bash
npm run check && bash scripts/run_all_tests.sh
```

关键结果：

| 验收项 | 实测结果 |
| :--- | :--- |
| TypeScript 7.0.2 类型检查 + 全量单测 | **`62/62 PASS`**（原有 56 用例全绿 + 新增 6 个 A11 用例全绿） |
| 通用 Agent 基础能力（`resilience` / `preferences` / `trace`） | 429 两次指数退避重试成功、耗尽自动 failover 至备选模型；偏好存储严格拒绝 `/home/master/.pi` 与任意 `.pi` 路径；轨迹文件零 `/home/` 泄露 |
| 音乐不变量记忆与大曲段落分治 | `MusicInvariantsMemory` 准确拦截锁定区间并生成确定性锚定哈希；`SectionChunkPlanner` 自动跳过锁定段并检验无缝小节衔接 |
| 原生隔离 Pi `toolProfile=v2` 挂载 | 激活恰好 **10 个 V2.1 复合工具**，7 个编程工具全部屏蔽，12 个音乐斜杠命令全部注册并完成 `InteractiveMode.init()` 渲染 |
| 跨层真实 MCP `v2` 联调 | `StdioMcpClient({ toolProfile: "v2" })` 发现恰好 10 个工具，成功调用 `music_style(list)`、`fetchStyleBlueprint(lofi_jazz, 32 bars)` 与 `music_sound(catalog)` 且零残留进程 |
| 隔离与卫生红线 | `HOST_PI_SNAPSHOT_DIFF=0`、`REFERENCE_PI_WRITABLE_FILES=0`、`NO_RESIDUAL_CHILD_PROCESSES=PASS`、`NO_RESIDUAL_LOCK_FILES=PASS`、`FULL_OFFLINE_REGRESSION=PASS` |
