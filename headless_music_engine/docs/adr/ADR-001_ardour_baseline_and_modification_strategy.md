# ADR-001｜Ardour 基线与改造方式

- 状态：`ACCEPTED`
- 决策门：G1 / E00
- 日期：2026-11-27

## 背景

E00 需要在可追溯的上游版本上研究 headless 入口、AudioEngine、Session、backend 与插件状态，而不是先复制 V1 或冻结内部协议。源码只读克隆位于 `reference/ardour/`。

## 实测依据

- `docs/experiments/E00_ardour_source_baseline.md`：官方仓库 URL、9.10 标签、完整 SHA、许可证和无子模块记录。
- `docs/experiments/E00_ardour_source_analysis.md`：`headless/load_session.cc`、`luasession/luasession.cc`、`AudioEngine::set_backend()`、LV2/Session 保存路径。
- `docs/experiments/E00_env_probe.md`：Fedora 43/GCC 15/Clang 21 依赖现状；尚未构建。

## 决策（提案）

1. **版本基线**：E01–E02 固定 Ardour `9.10` / `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`。构建与实验记录必须同时写入 tag 和完整 SHA；升级到更高标签需重新通过 G1 证据检查。
2. **改造策略**：E01–E02 不修改 `reference/ardour/` 上游源码，不建立 Fork，不把内部 API 伪装成公开合同。先以现成 `luasession` 做最小 spike，并在 `headless_music_engine` 内实现外置控制适配层（路线 3），必要时链接构建出的 `libardour`。
3. **补丁形态**：只有当 E01/E02 的真实实验证明现有 Lua 事件循环、错误终态或稳定引用无法满足垂直切片，才建立小范围、可逐个回退的 patch queue；每个补丁须附源码证据、重建命令和独立客户端回归。当前不创建 patch 或 Fork。
4. **放弃的替代方案**：
   - 不跟随 `master`：其提交漂移会破坏构建和 Session 文件基线。
   - 不直接把 `headless/load_session.cc` 当最终 Engine：它只有加载、启动、roll 和信号退出，没有结构化状态/命令面。
   - 不复制 `archive/v1/` 的实现：V1 只能提供历史风险线索，不能替代 9.10 源码证据。

## 风险与回退

- 9.10 仍把 `gtk2_ardour`、`headless`、`luasession` 一起放进根 Waf children；“运行期无 GUI”不等于“构建期 GUI 依赖可裁剪”。若 Fedora 43 构建失败，先在本版本记录精确缺口，不立即换版本。
- `libardour` 和 Lua bindings 是内部实现，升级可能改变头文件/符号；外置适配层须隔离内部对象，并在 E01/E02 每次保存重开后回读。
- 若 E01 证明某个最小上游补丁不可避免，回退点是本 ADR 的 pinned SHA；补丁集单独记录，不改只读参考目录的工作树。

## G1 人工审批记录（2026-11-27）

- [批准 1] 接受 Ardour `9.10`（commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`）作为 E01–E02 固定基线。
- [批准 2] 接受“E01 先用 `ardour-lua`/`luasession` 跑通最小垂直切片 Spike，E02 演进为外置单写者 C++ 控制适配层；当前不 Fork、不修改上游源码”的路线。
- [批准 4] 仅当 E01/E02 实测证明构建硬阻塞、无 GUI 硬依赖或缺少可判定终态钩子时，才允许提出最小上游补丁队列；不得直接修改只读 `reference/ardour/`。

审批结论：G1 对 ADR-001 的上述决策全部接受，允许启动 E01；本轮尚未达到补丁触发门槛。
