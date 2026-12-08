# A08｜隔离增强 Pi TUI 交互工作台实验报告

- 状态：`PASS`（离线与子进程恢复全部验证通过，停在 `HUMAN_REVIEW`）
- 交付日期：2026-11-30
- 启动入口：[`scripts/music_tui.sh`](../../scripts/music_tui.sh) / [`scripts/start_isolated_tui.ts`](../../scripts/start_isolated_tui.ts)
- 核心源码：[`packages/runtime-core/src/tui.ts`](../../packages/runtime-core/src/tui.ts)、[`packages/runtime-core/src/pi-tui.ts`](../../packages/runtime-core/src/pi-tui.ts)
- 测试文件：[`tests/a08_tui.test.ts`](../../tests/a08_tui.test.ts)

## 1. 日常启动方式

```bash
# 离线演示 / 交互验证（零外部网络、零宿主 Pi 接触）
./scripts/music_tui.sh --task my-song --mode offline --width 100

# 直连 music_integration MCP + 真实 Ardour 9.10（J2 联调用）
./scripts/music_tui.sh --task my-song --mode mcp --backend dummy --ww-env /home/master/data/api/ww.env --width 100

# 启用 PipeWire/JACK 实时试听（需启动前 JACK/PipeWire 可用）
./scripts/music_tui.sh --task my-song --mode mcp --backend jack --ww-env /home/master/data/api/ww.env --width 100
```

## 2. 交互命令速查

| 输入 | 行为 |
|---|---|
| 普通自然语言文本 | 发起创作/修订请求（离线模式生成 `MusicPlan` 审批卡；MCP+模型模式驱动隔离 Pi 会话） |
| `/approve [approval_id]` | 批准当前待审批 `MusicPlan` |
| `/reject [reason]` | 拒绝当前计划并记录 `BLOCKED` |
| `/revise <instruction>` | 提出修订指令 |
| `/adopt <candidate_id>` | 采纳 A/B 候选分支 |
| `/audition [play\|pause\|stop\|loop\|offline] [artifact_id]` | 触发试听控制（MCP 下转发至 `music_audition`，Dummy 降级离线 WAV） |
| `/feedback <artifact_id> <text>` | 锚定 `artifact_id` 提交人工听感反馈；若引用旧 artifact 则触发 `WAITING_USER` 版本偏移确认 |
| `/steer <instruction>` | 中途纠偏 |
| `/abort [reason]` | 安全中止当前任务 |
| `/recover` | 标记 `RECOVERY_REQUIRED` 并展示先只读核对 `session_summary` 恢复指引 |
| `/summary` / `/help` / `/quit` | 刷新摘要（MCP 下执行只读 `session_summary`）/ 查看命令 / 优雅落盘并退出 |
| JSONL 动作对象 | 保持向后兼容原有 `{"type":"steer",...}` 管道协议 |

## 3. 自动化验证与人工清单边界

- `npm run check`（`tsc --noEmit` + 全部 46 项单元测试 + 7 项契约样例）通过；
- 窄宽（`width=60`）与标准宽度（`width=100`）真实 Pi `TuiBase` 渲染通过，敏感凭据与宿主路径完全脱敏；
- 子进程持久化与同一 `--task` 断点恢复通过，退出后无残余锁或子进程；
- `TUI_MANUAL_CHECKLIST_COMPLETED=NO`（留待 `J2` 三层实机试听联调时由人工实操勾选）；
- `HOST_PI_SNAPSHOT_DIFF=0`、`REFERENCE_PI_WRITABLE_FILES=0`。
