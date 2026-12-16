# v5 批 3 冻结 · 候选事务与原子复合混音

discover().desktop_edit.version 固定为 1。批 3 声明 sound_catalog_v2，批 4 才声明 mix_buses_v1，批 5A 才声明 undoable_transaction_group。能力缺失即禁用对应调用，尤其禁用候选听音优化。沿用十个顶层 MCP 工具。以下是后续批次的接口约定。

共享请求信封含 task_id、session_generation、operation_id、expected_revision（Engine 的 engine_revision）、project_revision（Integration 校验）。幂等签名覆盖信封、动作、可信宿主 txn_id、candidate_revision 及规范化完整载荷的 SHA-256。同操作同签名重放结果，异签名拒绝。主视图事务字段为空。

- txn_begin 返回 txn_id、candidate_revision、catalog_revision，冻结资源摘要和预设身份。候选读写、内部回读、batch、PTC、缓存与记忆独立路由，失效 ID 拒绝。只允许递归可回滚白名单，禁改共享库、save、checkpoint 写入与恢复、undo/redo、生命周期及外部副作用。候选成功仅 staged 且只递增候选修订。失败或取消中止 ACTIVE。
- desktop_edit 的 action 为 mix_composite，载荷示例如下。
```json
{"tracks":[{"track_id":"t1","mix":{"gain_db":-3},"effects":[]}],"sends":[{"track_id":"t1","bus_id":"room","gain_db":-12}],"returns":[{"bus_id":"room","effects":[]}],"sidechains":[],"master":{"effects":[]},"dsp":{}}
```
  省略项保持原值，列表为对应范围完整替换。风格混音使用同一原语。一次克隆，校验 [2.0](PROJECT_2.md) 全图、预算和全部受影响轨道锁，失败零修改，整体一次提交。
- txn_commit 在同一写队列原子复验代际、双修订、候选修订、锁和[音源](SOUND_V2.md)目录修订、摘要及预设，漂移拒绝。ACTIVE → COMMITTING → COMMITTED 或 UNCERTAIN。持久化操作身份和摘要，只有成功提交返回保存回执。txn_abort 仅从 ACTIVE 到 ABORTED，手写先中止 ACTIVE。提交中断连不得推断回滚，冻结并 reopen 核盘，提交后 abort 不回滚。
- 单个 group_id 覆盖完整业务状态与记忆，含无轨道、轨序、绑定、总线、FX、自动化及时间线。比对排除 revision、dirty 和 ID 高水位，恢复只增不减，无变化空操作。写前限制双侧各 8 MiB、累计 32 MiB、64 条、pretty JSON 16 MiB，拒绝不动两栈。工程与记忆部分成功冻结对账。
