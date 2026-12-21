# Music Agent Core

Agent Core 负责创作意图路由、任务状态、音乐规划、局部修订保护以及终端交互工作台（TUI），与桌面端共享核心编排与 20 份官方创作技能（位于 `skills/`）。

## 人声精修与混音助手

桌面端从「其他功能 → 人声录制与精修」启动 AI 修音。助手沿用 MCP v2 的 10 个核心工具及 20 份内置技能，自主分页读取只读音符分析，在隔离候选中调整音高和时序。用户可在对话里的 A/B 对比卡试听，应用在用户确认采纳后验峰，通过后才写入工程并高亮改动音块。

独立 AI 混音以 `mixOnly` 约束人声与伴奏的平衡、效果和路由。人声分析、修音、降噪与混音由本机引擎以经典 DSP 执行，无需本地神经网络。完整流程见[人声录制与精修](../docs/USER_MANUAL.md#人声录制与精修)。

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

常用命令、参考曲读取与速度校准见[用户手册 · 参考曲与终端命令](../docs/USER_MANUAL.md#参考曲与终端命令)。设置 `NO_COLOR=1` 可关闭终端 Header 配色。

## 测试

离线回归需要 Node.js 24+、Bash、已安装的 Agent Core 与 Integration 依赖，以及已构建的 Lite 引擎与 Integration。默认使用仓库内的 release 引擎，可通过 `HME_BINARY` 指定已构建的二进制。

先在本目录的 `reference/pi/` 准备只读的 Pi v1.7.0 源码副本。测试脚本会在 `build/pi-v1.7.0/` 构建隔离运行时，并将 Pi 配置和会话写入 `build/isolation/`。已有完整构建时可设置 `MUSIC_SKIP_PI_BUILD=1` 复用，仍需保留只读源码供回归检查。从仓库根目录运行 `make test` 时也需要预先准备该构建。

```sh
./scripts/run_all_tests.sh
```

更多分层与协议细节见[系统架构](../docs/ARCHITECTURE.md)与[共享契约](../contracts/README.md)。
