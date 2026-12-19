# Music Agent Core

Agent Core 负责创作意图路由、任务状态、音乐规划、局部修订保护以及终端交互工作台（TUI），与桌面端共享核心编排与 20 份官方创作技能（位于 `skills/`）。

## 终端工作台（TUI）

在完成根目录环境准备后，可直接启动独立终端工作台（无需启动 Electron）：

```sh
make tui
```

也可在本目录指定任务启动或列出历史任务：

```sh
./scripts/music_tui.sh --task my-song
./scripts/music_tui.sh --list-tasks
```

常用命令、参考曲读取与速度校准见[用户手册 · 终端与参考曲](../docs/USER_MANUAL.md#终端与参考曲)。设置 `NO_COLOR=1` 可关闭终端 Header 配色。

## 测试

```sh
./scripts/run_all_tests.sh
```

更多分层与协议细节见[系统架构](../docs/ARCHITECTURE.md)与[共享契约](../contracts/README.md)。
