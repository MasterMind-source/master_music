# Master Music 桌面开发版

桌面工作台把创作对话和多轨编曲放在同一个工程里。手动编辑、试听和导出可以离线完成。宽屏窗口默认同时显示对话和编曲台，小窗口可用左侧的「编曲时间线」按钮展开编辑器。

## 从源码启动

Windows 10 / 11 x64 可以从仓库根目录直接运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Package -InstallApp
```

首条命令安装工具链和解码器并启动源码版。第二条生成并静默安装 `Setup.exe`，加上 `-Start` 可立即启动安装后的应用。已有完整工具链和解码器时可加 `-SkipInstallDeps`。

macOS / Linux 安装 Rust stable、Node.js 24+（含 npm）和 FFmpeg 后，在仓库根目录运行：

```sh
npm run setup
npm run desktop
```

缺少 FluidR3 GM 音色时自动下载并校验。已有文件可用 `HME_FLUIDR3_GM_SF2` 指定，离线准备可用 `npm run setup -- --no-download`。用 `npm run doctor` 检查环境。

## 写一段音乐

1. 在「编曲台」点「添加第一条音轨」，或用左侧「声音浏览器」搜索和试听音色，再添加乐器轨。
2. 在空白轨道横拖画出片段，双击打开钢琴卷帘。点击写音，拖动调整音高或位置，拖右边缘改变时值。多选后可批量调整力度或量化。
3. 选择起止小节，试听全曲或指定轨。WAV 和分轨按所选范围渲染，MIDI 导出整个工程。使用「导入采样」可将 WAV 或 FLAC 加入工程，再调整音频片段的位置和长度。
4. 若要分析参考音频，点聊天输入框旁的「＋」选择文件，再发送自动填入的 `/read` 命令。`/read list` 可查看记录，`/read fix last bpm=120` 可校准速度。

编辑会自动保存。当前工程会话内可撤销或重做片段编辑，重新打开后仍保留工程内容。需要跨会话恢复某个版本时，先保存工程快照。

## 接入对话模型

打开输入框旁的「配置模型」或已有连接名称。在「添加提供商」中选择协议、填写服务地址和模型 ID，再保存。支持 OpenAI Chat、Responses、Anthropic 和 Gemini 协议。远端服务使用 HTTPS，本机服务可使用 HTTP。

也可用「导入 .env」读取 `API_BASE_URL`、`API_MODEL` 和可选的 `API_KEY`、`API_PROTOCOL`。「导入 ww」使用用户主目录下的 `data/api/ww.env`。已有 `MASTER_MUSIC_BASE_URL` 和 `MASTER_MUSIC_MODEL` 环境配置时，首次启动可沿用。模型设置对所有创作生效。

**发送前请核对输入框旁显示的提供商和模型。** 普通文本会连同当前对话、工程摘要和相关音乐工具结果发送给已启用的服务。手动创作无需配置模型。若要在切换服务后隔离历史，请新建创作。

导入连接文件后，应用保存文件路径，使用时重新读取密钥。直接在界面填写的密钥会保存到 Electron 用户数据目录下的 `model-providers.json`，请保护该目录及其备份。

## 导入、备份与恢复

- 「导入工程副本」接受包含 `project.mproj.json` 的 Lite 工程目录。先关闭源工程的写入进程。导入会新建任务并复制已引用的 WAV／FLAC，素材在工程目录外时会提示选择素材目录。自定义音色需单独安装。Ardour 会话暂不支持直接打开。
- 任务工程位于 Electron 用户数据目录的 `tasks/<任务 ID>`，对话草稿等界面状态还依赖 Chromium 本地存储。升级或重装前退出应用并备份整个用户数据目录。恢复时，在应用关闭的情况下还原到同一位置。
- 从传统 MIDI 音轨迁移到片段时，工程目录会保留 `project.before-clips.json`。看到写锁提示时，先关闭持有工程的进程，再重开工程。

## 测试与打包

安装依赖并运行 `npm run build` 后，在 Linux 上执行以下命令。窗口测试使用临时用户目录，模型交互使用本地测试服务。

```sh
xvfb-run -a -s "-screen 0 1600x1000x24" make test-desktop
npm run package
```

安装包写入 `music_desktop/out/make/`。Fedora 使用 rpmbuild，其他 Linux 构建使用 Debian 打包工具。可用 `ELECTRON_ZIP_DIR` 指定已缓存的官方 Electron ZIP。Windows 构建会探测一键脚本准备的解码器缓存，也可通过 `MUSIC_DECODER_DIR` 提供同架构的 ffmpeg、ffprobe 及其 `LICENSE.txt`。macOS 通过此变量提供随包分发的解码器。

- **验证安装产物**。运行 `xvfb-run -a npm --prefix music_desktop run smoke:installed -- "/绝对路径/master-music-desktop"`。它启动应用两次，检查建轨、写音、重开、MIDI 导出及 WAV 解码。Fedora 还可运行 `bash music_desktop/scripts/smoke-fedora.sh <RPM路径>`，在临时根目录验证安装、同版本重装与卸载后工程仍可读取。
- **测量渲染时间**。运行 `node music_desktop/scripts/benchmark.mjs`，脚本会在临时任务中测量 32 轨全曲导出和单轨独奏四小节的耗时。
- **签名与验证范围**。本地默认产物未签名。Windows 可配置 `MUSIC_WINDOWS_PFX` 和 `MUSIC_WINDOWS_PFX_PASSWORD`，macOS 可配置 `MUSIC_MAC_IDENTITY` 和 `MUSIC_APPLE_KEYCHAIN_PROFILE`。原生平台安装、跨版本升级与人工试听的验证记录见[桌面开发计划](../docs/DESKTOP_GUI_DEVELOPMENT_PLAN.md)。
