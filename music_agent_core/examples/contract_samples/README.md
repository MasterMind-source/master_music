# 契约样例集

本目录保存 AIP-001 的契约样例。在仓库根目录执行以下命令即可离线校验：

```bash
cd music_agent_core
npm run contract-samples
# 或：examples/contract_samples/run_contract_samples.sh
```

脚本逐行解析七个编号 JSONL 文件，检查请求与响应的操作、关联 ID、状态和错误分类，以及场景中的关键字段：

1. 成功（发现、局部写入、artifact）；
2. 能力不可用/不支持（Dummy 实时试听）；
3. 非法输入（越界音高）；
4. 并发/播放冲突（播放期间混音写入）；
5. 批量部分失败（保留已完成步骤，从失败索引恢复）；
6. 状态不确定（`RECOVERY_REQUIRED` 和任务阻塞事件）；
7. 局部修订（七类保护范围、制品就绪和交付事件）。

脚本也检查 v2 工具清单、历史音乐记忆快照、恢复期间的写入门控和脱敏，并在系统临时目录验证任务事件日志的写入和重读。退出前清理该临时目录，全部断言通过后输出 `CONTRACT_SAMPLES_V2=PASS`。

`fixtures/tui_public_events.jsonl` 随目录保留，可用于查看 TUI 的公开事件示例。
