# A02 Runtime Hardening 实验记录

状态：`PASS（代码与离线证据）`，停止点：`HUMAN_REVIEW`

本轮新增：持久化 `TaskEventLog`、owner lease/checksum/fsync/rename、三层一致性核对、只读 `WorkingMemory`、五态 Runtime、Proof Gate/Loop Guard、外部写恢复协议、Provider Profile/2 配置完整离线 catalog、EIP-001 高保真故障模拟器，以及真实隔离 Pi bridge/TUI projection。

一键验证：

```bash
cd music_agent_core
./scripts/check_env.sh
./scripts/build.sh
npm run check
```

安全证据：测试与构建只使用 `build/pi-v1.7.0`，不调用 `/home/master/.local/bin/pi`，不读写 `reference/pi/` 或宿主 `~/.pi`；`HOST_PI_SNAPSHOT_DIFF=0`。

证据边界：Pi bridge 只有在隔离构建存在时启动；TUI 快照通过真实 `TuiBase` 子类和无终端 Terminal double 生成。真实 Engine 仍由 EIP-001 simulator 代替，未宣称跨项目联调完成。
