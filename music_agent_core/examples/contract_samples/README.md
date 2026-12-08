# A06 契约样例集

本目录是 AIP-001 的黑盒夹具。运行下面的命令会在内存中驱动高保真 `Eip001FaultSimulator`，只通过公开操作和 `TaskEventEnvelope` 做断言，并生成 7 类 JSONL 报文、事件投影和泄露审计报告：

```bash
cd music_agent_core
npm run contract-samples
# 或：examples/contract_samples/run_contract_samples.sh
```

脚本覆盖：

1. 成功（发现、局部写入、artifact）；
2. 能力不可用/不支持（Dummy 实时试听）；
3. 非法输入（越界音高）；
4. 并发/播放冲突（播放期间混音写入）；
5. 批量部分失败（保留已完成步骤，从失败索引恢复）；
6. 状态不确定（`RECOVERY_REQUIRED`，先只读核对）；
7. 七类保护范围局部修订（真实 `RevisionPlan` + 保护 Diff）。

`fixtures/tui_public_events.jsonl` 还覆盖 `task_progress`、不可变 `approval_request`、`artifact_ready`、`task_blocked`、`task_settled`、`abort_requested` 和 `steer_queued` 七种公开事件。脚本通过隔离 Pi `TuiBase` 离线投影检查，成功时输出 `TUI_PUBLIC_EVENT_MAPPING=PASS`。

`verify_contract_samples.ts` 是独立黑盒验证入口；它拒绝公开样例中的 `route_pbd_id`、`.headless_`、TaskEventLog 内部路径、宿主 `/home/` 或 `/usr/` 绝对路径及伪造凭据。夹具只传 opaque ID 和相对 artifact 引用，不读取任何 Agent Core 内部日志文件。
