# Master Music 桌面端开发与打包指南

Master Music 桌面应用基于 Electron、React、TypeScript 与 Vite 构建，将自然语言对话、多轨编曲台、钢琴卷帘、调音台与离线 Rust 音频引擎整合在同一份本地工程上。同一作品的命名对话共享工程修订，各自保存历史、草稿和待发送队列。完整使用说明见[图文用户手册](../docs/USER_MANUAL.md)，系统分层见[系统架构](../docs/ARCHITECTURE.md)。

## 从源码启动

### Windows 10 / 11 x64

在仓库根目录执行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Package -InstallApp
```

第一条命令准备工具链、解码器并启动源码版；第二条打包并静默安装 `Setup.exe`（加 `-Start` 可安装后立即启动）。已有完整依赖时可附加 `-SkipInstallDeps`。

### macOS / Linux

准备 **Rust stable** 与 **Node.js 24+（含 npm）** 后，在仓库根目录运行：

```sh
make setup
make doctor
make desktop
```

无 Make 时可用 `npm run setup`、`npm run doctor` 与 `npm start`。环境准备会下载并校验 FluidR3 GM 音色。已有匹配文件时可通过 `HME_FLUIDR3_GM_SF2` 指定，并用 `npm run setup -- --no-download` 要求使用本地音色。多格式导出与参考音频分析需要 FFmpeg / FFprobe。

## 桌面混音

[调音台](../docs/USER_MANUAL.md#调音台与母带读数)默认显示精简通道条，选中通道后展开效果和计量。工程有分组时才显示可折叠的分组总线。「副歌加大空间」写入混响发送自动化，「尾声淡出」写入 Master 增益自动化。

[混音扩展](../contracts/engine-integration/MIX_V025.md)沿用 Schema 2.0。启用前检查 `mix_v025_bus_auto_v1`。同一效果链可插入多个 EQ，侧链可用 `target_slot` 指定压缩器槽位。桌面「侧链源」按通道设置，修改时会替换该通道已有的槽位绑定。

独立 AI 混音在应用前提供[等响 A/B 试听](../docs/USER_MANUAL.md#ai-混音预览与撤销)。应用后可接着对话或手调推子，刷新 B 时保留最初的 A。安全导出仅对本次主混音副本衰减并复测，不写回工程。

## 模型连接与沙箱要点

- **协议与配置**　支持 OpenAI Chat Completions、OpenAI Responses、Anthropic 与 Gemini。可在单页表单填写、测试并添加供应商，也可点「导入本地配置」读取 `.env` 中的 `API_BASE_URL`、`API_MODEL` 与可选的 `API_KEY`、`API_PROTOCOL`。远端服务须使用 HTTPS，环回地址可使用 HTTP。界面填写的密钥和手动代理凭据保存在 Electron 用户数据目录的 `model-providers.json`。见[连接模型](../docs/USER_MANUAL.md#连接模型)。
- **程序化工具调用（PTC）**：桌面 Agent 默认启用本地 `music_program`（可在「设置 → 对话偏好 → 工具调用」开关），运行在独立 Worker 的 QuickJS/WASM 沙箱中，无文件、网络与 Shell 权限，单程序限制 64 次调用、1 秒纯计算与 120 秒总时长，受同一工程锁与修订校验约束。
- **AI 音频听审**：常规对话与独立 AI 混音仅发送文本、工程摘要与计量，不上传音频；「试听与优化」会在音频连接检测通过并获得用户授权后按受控范围发送音频。

## 导入、备份与恢复

- **导入工程**：点击侧栏「打开工程」选择包含 `project.mproj.json` 的目录，应用会创建独立作品及首条对话，并复制已引用的 WAV/FLAC 素材（若素材位于目录外会提示授权读取）。自定义第三方音源需在「设置 → 音源库」单独安装。
- **数据位置与备份**：本机作品保存在 Electron 用户数据目录的 `tasks/<作品 ID>` 下。通过文件夹分组创建的作品保存在该文件夹的 `.master-music/chats/<作品 ID>` 下。每个作品的 `threads/manifest.json` 记录对话清单，线程各自持久化对话数据。升级或重装前请退出应用，同时备份用户数据目录和关联的作品文件夹。
- **恢复与安全迁移**：恢复时请在应用完全关闭的状态下还原至原位置。从旧版散装 MIDI 轨迁移到片段轨时，工程目录会自动保留 `project.before-clips.json`；若聊天历史文件损坏，应用会保留原文件，编曲台仍可手动编辑。对话在保护边界中断时，可在原对话核对磁盘，并在新对话继续未完成的部分。外置作品暂不可用时，重新连接原目录后从侧栏重试。

## 测试与打包

### 离线回归测试

先完成根目录的环境准备，安装锁定的桌面 Pi 依赖（`@earendil-works/pi-agent-core` 与 `@earendil-works/pi-ai`，均为 1.7.0），并准备 Lite release 引擎及 FluidR3 GM。桌面回归使用随运行资源构建的 Pi Worker、临时用户目录和本地模拟模型服务，无需真实 API 密钥。

以下命令在仓库根目录执行。`make test` 也会运行 Agent Core 回归，需先准备其[隔离 Pi 构建与只读源码](../music_agent_core/README.md#测试)。最后一行用于 Linux 的无头窗口测试。

```sh
make typecheck
npm run build
make test
xvfb-run -a -s "-screen 0 1600x1000x24" make test-desktop
```

### 平台打包

在仓库根目录执行 `npm run package`，安装包输出至 `music_desktop/out/make/`：

- **Debian / Ubuntu**：需要 FFmpeg、`dpkg-dev` 与 `fakeroot`，输出 `.deb`。
- **Fedora**：需要 FFmpeg 与 `rpm-build`，输出 `.rpm`。
- **macOS**：通过 `MUSIC_DECODER_DIR` 提供可随包分发的 `ffmpeg`、`ffprobe` 与 `LICENSE.txt`，输出应用 `.zip`。
- **Windows**：通过 `scripts/setup.ps1 -Package` 准备解码器与 Inno Setup 7（可用 `MUSIC_INNO_ISCC` 指定 `ISCC.exe`），输出 `Setup.exe`。

可用 `ELECTRON_ZIP_DIR` 复用已缓存的官方 Electron ZIP。默认本地构建产物未签名；如需签名，Windows 可配置 `MUSIC_WINDOWS_PFX` 与 `MUSIC_WINDOWS_PFX_PASSWORD`，macOS 可配置 `MUSIC_MAC_IDENTITY` 与 `MUSIC_APPLE_KEYCHAIN_PROFILE`。

### 装机态冒烟验证

- **Linux / Fedora**：将 `APP_BINARY` 设为安装后的可执行文件路径，运行 `xvfb-run -a npm --prefix music_desktop run smoke:installed -- "$APP_BINARY"`；Fedora 也可运行 `bash music_desktop/scripts/smoke-fedora.sh <RPM路径>` 在临时根目录验证安装、原位重装与卸载后工程完整性。
- **Windows**：可用 `scripts/test-windows.ps1` 与 `scripts/smoke-windows.ps1` 验证离线打包、安装、重装、卸载及工程迁移一致性。
- **渲染基准**：运行 `node music_desktop/scripts/benchmark.mjs` 可测量 32 轨全曲渲染与单轨独奏渲染耗时。
