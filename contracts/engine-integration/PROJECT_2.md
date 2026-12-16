# v5 批 3 冻结 · 工程 2.0

磁盘工程、checkpoint、copy、dump、Integration 快照与 Desktop fork 保留来源的字符串 schema_version。只接受 "1.0" 和 "2.0"，其他版本拒绝。新建默认 "2.0"。声明式片段未传版本时继承目标。旧工程不自动升级，原混音、Freeverb、限幅、尾音与序列化保持 1.0 语义，180 秒基准不变。显式以 2.0 replace 旧工程时按原 ID 与预设补齐快照，无法核实则拒绝升级。跨版本 merge 不改变目标版本。

2.0 的 tracks[].sound_binding 沿用 sound_id、preset_id、midi_channel、availability，增加 resource_digest（小写 64 位十六进制 SHA-256）、catalog_revision（非负安全整数）、display_name（绑定时快照）。详见 [资源身份](SOUND_V2.md)。不保存用户库路径、撤销栈或事务。缺失状态为运行时判断。

根字段 mix_buses 仅 2.0 可用，可省略。空值形状为
```json
{"sends":[],"returns":[],"sidechains":[],"master":{},"dsp":{}}
```
批 3 仅接受空槽，拒绝未实现的非空路由。批 4 以稳定 track_id / bus_id 连接 Send、Return 和侧链，master 为既有 master 的扩展，dsp 保存算法与参数版本。统一无环图，稳定求和，全路径 PDC，未选侧链仅供检测，返回尾音计入截断报告，状态总预算 128 MiB。

## 迁移边界

1. 读取磁盘工程或原生 checkpoint 时，先验证版本和字段。未知版本返回 `unsupported_schema_version`，不改变当前工程。Integration 仅为旧提供方保留无版本快照的读取能力。
2. 显式升级使用 `project_dump` 的结果，将根版本改为 `"2.0"` 后用 `project_apply` 的 `replace` 模式提交。绑定快照只能在可验证时补齐。保存前如需恢复原版本，可先用 `project_checkpoint_save` 留下原生快照，再用 `project_checkpoint_restore` 恢复。
3. 缺失资源的运行时标记为 `tracks[].missing_dependency = true` 和 `sound_binding.availability = "missing_dependency"`。保存不抹去绑定的原始身份。主混音按可听轨判断，显式请求的单轨或分轨按实际导出范围判断。
