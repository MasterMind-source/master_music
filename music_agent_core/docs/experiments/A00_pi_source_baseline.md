# A00 Pi 源码基线与上游选型报告

状态：`PROPOSED_EVIDENCE`，等待 AG1 人工评审  
阶段：A00｜Pi 稳定基线选型与本体控制矩阵研究  
工作区：`music_agent_core/`

## 1. 结论摘要

选定 `badlogic/pi-mono` 的固定 `v1.7.0` 作为只读参考基线：

- URL：<https://github.com/badlogic/pi-mono>
- Tag：`v1.7.0`
- Commit：`fb0fe823539f6d04850f6e34748c01f01f212e1f`
- License：MIT（源码 `LICENSE`，版权行标为 Earendil Inc.）
- Node：`>=22.19.0`（根 `package.json`）；本机实测使用 Node `v24.18.0`
- pnpm：本机 `11.17.0`
- 参考目录：`reference/pi/`，detached HEAD，所有文件去除 owner 写权限，Git 工作树干净

`earendil-works/pi` 的同一稳定 Tag 在本次核验中与 `badlogic/pi-mono` 完全同源：远端 Tag、HEAD、commit tree、文件数和发布提交均一致。因此选用 `badlogic/pi-mono` 作为可追溯的上游 URL；`@earendil-works/*` 是该提交的包命名空间，不构成另一份源码基线。

## 2. 候选对比证据

| 项目 | `badlogic/pi-mono` | `earendil-works/pi` |
|---|---|---|
| 稳定 Tag | `v1.7.0` | `v1.7.0` |
| Tag SHA | `fb0fe823539f6d04850f6e34748c01f01f212e1f` | 同左 |
| `HEAD`（核验时） | 同一 Release 提交 | 同一 Release 提交 |
| Release 提交日期 | 2026-11-27 | 2026-11-27 |
| Commit tree 文件数 | 5244 | 5244 |
| 根 License | MIT | MIT |
| Node engine | `>=22.19.0` | 同左 |
| 工作区结构 | `packages/*`、`apps/*` 及示例 | 同左 |
| Node 24 / pnpm 11 | coding-agent unbundled 构建通过 | 源码 tree 相同，结果可复现 |

核验命令（只读远端元数据与临时克隆）：

```text
git ls-remote --tags --refs https://github.com/badlogic/pi-mono.git refs/tags/v1.7.0
git ls-remote --tags --refs https://github.com/earendil-works/pi.git refs/tags/v1.7.0
git clone --depth 1 --branch v1.7.0 <candidate> /tmp/a00-candidate
git -C /tmp/a00-candidate rev-parse HEAD^{tree}
```

两候选均返回 `fb0fe823539f6d04850f6e34748c01f01f212e1f`，tree 比较为 `tree_equal=yes`。本报告不把漂移的 `main`/`master` 当作基线。

## 3. 只读参考目录核验

```text
git -C music_agent_core/reference/pi status --short --branch
## HEAD (no branch)
find music_agent_core/reference/pi -type f -perm -u=w | wc -l
## 0
git -C music_agent_core/reference/pi rev-parse HEAD
## fb0fe823539f6d04850f6e34748c01f01f212e1f
```

参考目录被 `.gitignore` 忽略，不进入 Agent Core 提交；所有探针在临时可写副本执行，未在 `reference/pi/` 安装依赖或生成构建物。

## 4. 隔离构建证据

构建副本位于 `/tmp` 临时目录，显式设置：

```text
HOME=<isolated>/home
XDG_CONFIG_HOME=<isolated>/xdg-config
XDG_DATA_HOME=<isolated>/xdg-data
XDG_STATE_HOME=<isolated>/xdg-state
PI_CODING_AGENT_DIR=<isolated>/pi-agent
PI_CODING_AGENT_SESSION_DIR=<isolated>/pi-sessions
PI_OFFLINE=1
CI=true
PATH=/home/master/.local/bin:/home/master/.npm-global/bin:/usr/bin:/bin
```

构建副本加入临时 `pnpm-workspace.yaml`，只为在上游 npm workspace 上执行 pnpm 11 依赖链接；该文件不写回参考基线。最终命令为：

```text
pnpm install --filter @earendil-works/pi-coding-agent... --offline
pnpm --filter @earendil-works/pi-coding-agent run build:unbundled
```

结果：`build_exit=0`，`tsc -p tsconfig.build.json`、资源复制和 executable 入口均完成。Node/pnpm 版本输出为 `node=v24.18.0 pnpm=11.17.0`。安装阶段仅写入临时 HOME、XDG 目录、临时 pnpm store 和构建副本。

## 5. 选型理由与 AG1 影响

1. 两个候选的 Release Tag 在核验时完全同源，无法以源码稳定性区分；选择原始公共仓库 URL 作为唯一引用，避免双重权威。
2. `v1.7.0` 是固定、可复现的 Release Tag，且 Node 24 / pnpm 11 下 coding-agent unbundled 构建通过。
3. 该基线具备 `SessionManager`、Extension boundaries、RPC、TUI、Compaction 和 Provider 注册能力；六项控制矩阵的真实边界见 [`A00_pi_control_matrix.md`](A00_pi_control_matrix.md)。
4. 当前只读基线不等于可直接承诺音乐 Agent 语义。`TaskEventLog`、离线 `TaskViewModel`、审批卡和去 coding 化安全边界仍由路线 II 的可控副本/Agent Core 层补齐。

## 6. 可追溯文件

- 源码基线：[`reference/pi/`](../../reference/pi/)
- 控制矩阵：[`A00_pi_control_matrix.md`](A00_pi_control_matrix.md)
- 内核差异台账：[`../PI_KERNEL_DIFFS.md`](../PI_KERNEL_DIFFS.md)
- 宿主快照：[`host_pi_snapshots/`](host_pi_snapshots/)
