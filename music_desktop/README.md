# Master Music 桌面开发版

桌面工作台把创作对话和多轨编曲放在同一个工程里。手动编辑、试听和导出可以离线完成。首次启动默认显示对话。顶栏右侧可展开编曲台，宽屏窗口会记住上次的展开状态。

## 从源码启动

Windows 10 / 11 x64 可以从仓库根目录直接运行：

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Start
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Package -InstallApp
```

首条命令安装工具链和解码器并启动源码版。第二条生成并静默安装 `Setup.exe`，加上 `-Start` 可立即启动安装后的应用。已有完整工具链和解码器时可加 `-SkipInstallDeps`。

macOS / Linux 安装 Rust stable 和 Node.js 24+（含 npm）后，在仓库根目录运行以下命令。首次启动会准备依赖和引擎，后续启动会复用已有构建。参考音频分析需要 FFmpeg。

```sh
npm start
```

缺少 FluidR3 GM 音色时会自动下载并校验。已有文件可用 `HME_FLUIDR3_GM_SF2` 指定，启动时可加 `-- --no-download` 跳过音色下载。用 `npm run doctor` 检查环境。同一个用户数据目录重复启动时，会切回已有的工作台窗口。

## 写一段音乐

1. 在「编曲台」点「添加第一条音轨」，或用左侧「声音浏览器」搜索和试听音色，再添加乐器轨。
2. 在空白轨道横拖画出片段，双击打开钢琴卷帘。点击写音，拖动调整音高或位置，拖右边缘改变时值。多选后可批量调整力度或量化。
3. 选择起止小节，试听全曲或指定轨。WAV 和分轨按所选范围渲染，MIDI 导出整个工程。使用「导入采样」可将 WAV 或 FLAC 加入工程，再调整音频片段的位置和长度。
4. 若要分析参考音频，点聊天输入框旁的「＋」选择文件，再发送自动填入的 `/read` 命令。`/read list` 可查看记录，`/read fix last bpm=120` 可校准速度。

Lite 默认快照会保存完整工程。恢复快照会还原片段、音轨和时间线，快照之后新增的音轨也会被移除。恢复前可另存当前版本。

编辑会自动保存。当前工程会话内可撤销或重做片段编辑，重新打开后仍保留工程内容。需要跨会话恢复某个版本时，先保存工程快照。

## 接入对话模型

桌面 Agent 默认启用程序化工具调用（PTC）。在 **设置 → 对话偏好 → 工具调用** 可随时关闭或重新开启，设置会保存在本机。正在生成和已排队的消息使用提交时的设置。关闭后仍可直接调用普通音乐工具。

启用时，所有模型协议共用本地 `music_program` 工具。模型可提交 JavaScript 函数体，用同步的 `call(name, args)` 查询工程、循环筛选并执行依赖上一步结果的编辑，用 `return` 汇总结果。简单编辑仍可直接调用工具。程序运行在独立线程的 QuickJS/WASM 环境中，不能直接读取宿主文件或 API 密钥、访问网络或调用 Shell。每次只分派一个音乐工具步骤，复用当前工程的权限、锁定范围和修订检查。批次或程序不能作为子程序递归调用。

每段程序最多 64 次调用、1 秒计算时间、120 秒总期限，返回的 JSON 最多 16 KiB。模型收到摘要和步骤回执，完整中间结果不写入模型对话。已执行的写入立即生效。失败、暂停或用户纠正会停止后续步骤，未确认的写入需要先核对工程。已产生改动的程序不能在同一回合或同请求恢复时盲目重跑。

点击输入框右侧的「配置模型」，或在模型菜单里打开「管理模型连接」。点「添加提供商」后，可按名称、网址或别名搜索预设，也可选「自定义配置」。在第二步填写连接信息，获取模型或手填模型 ID，测试后点「添加供应商」。高级设置支持修改上下文、输出上限和连接 JSON。JSON 不含密钥。支持 OpenAI Chat、Responses、Anthropic 和 Gemini 协议。远端服务使用 HTTPS，本机服务可使用 HTTP。

也可用「导入 .env」读取 `API_BASE_URL`、`API_MODEL` 和可选的 `API_KEY`、`API_PROTOCOL`。「导入 ww」使用用户主目录下的 `data/api/ww.env`。已有 `MASTER_MUSIC_BASE_URL` 和 `MASTER_MUSIC_MODEL` 环境配置时，首次启动可沿用。提供商连接在所有创作间共用，每个对话可分别选择模型和推理档位。

**发送前请核对输入框旁显示的提供商和模型。** 普通文本会连同当前对话、工程摘要和相关音乐工具结果发送给已启用的服务。手动创作无需配置模型。若要在切换服务后隔离历史，请新建创作。

导入连接文件后，应用保存文件路径，使用时重新读取密钥。直接在界面填写的密钥会保存到 Electron 用户数据目录下的 `model-providers.json`，请保护该目录及其备份。

问“如果把贝斯降 3 dB 会怎样”时，助手应只解释或检查；说“把贝斯降 3 dB”且目标明确时，助手可直接修改。桌面聊天复制段落必须指定轨道。目标轨的目标小节已有音符或要复制的控制器数据时，助手应按你的选择合并或替换，其余轨道保持原样。

聊天会在发送时记录编曲台里明确选中的轨道或片段，排队的消息也保留当时的选区。说“这条”或“这段”可以指向选区，明确点名其他轨道时以消息为准。后续追问“刚才那段”时，助手能看到那条历史消息对应的轨道或片段，即使当前选区已切换。编曲台自动高亮的第一行不会当成手动选择。每轮只读取一次起始工程快照；同一轮后续编辑以工具返回的新版本为准。

执行中的阶段显示在对应消息下方。展开「工作详情」可以按调用顺序核对工具回执，也能看到推理、重试和纠正记录。工具确认推进工程版本时会显示修订号。结果待核对的操作会在摘要里标出，展开可查看具体步骤。

### 中断后如何继续

- 运行中发送的消息默认排队。可以点待发送消息旁的编辑按钮，或在输入框按 Alt+↑ 编辑最后一条。保存后保留原排队位置、模型设置和编曲选区，Esc 放弃这次编辑。「纠正本轮」把补充指令送入当前回合，已经开始的工具会先结束，旧计划中尚未下发的工具不会执行。「暂停」会把当时在队列里的消息逐条挂起。新消息可以单独发送，旧消息要点「确认发送」或「恢复待发送队列」才会继续。
- 成功回合的「重新生成说明」只能读工程，「再次执行原请求」会启动一次新操作。同一回合 ID 的重复投递会读取已保存的结果。清除上下文后，仅保留防止旧 ID 再次执行的标记。
- 对明确指定的工具查询和可识别的轨道音量编辑，助手会核对成功回执。缺少回执会标出未完成，不自动重做。在输入框里提交有多个匹配音轨的简单音量编辑时，可以直接点选目标。
- 回复生成中刷新窗口，后台会继续当前回合。窗口会恢复当前阶段和已执行工具，并在完成后补回回复，此时发送的追问会排队。
- 工具结果过大导致上下文超限时，助手会尝试缩短发给模型的内容，保留本地工具记录。仍然超限时，可以缩小查询范围或切换上下文更长的模型。
- 请求失败后点击「重试」或「继续对话」，会重新核对发送时的选区。原轨道或片段已删除时，请重新选择目标并发送。重新打开应用后，队列里的消息会等待你点「确认发送」。
- 编辑可能已生效但聊天记录未保存时，点「补存记录」只保存本轮结果。若应用在写入途中退出，下一轮会提示助手结果尚未确认，并要求它先读取工程摘要、核对已完成的改动，再继续写入。后台进程断开后，下次读取会尝试重新打开本任务绑定的工程一次，已发出的写入不会自动重做，断开前尚未同步的手动编辑会继续交给助手。
- 模型达到输出上限时，会提示回复未完成并保留收到的文字。聊天历史损坏时，原文件会保留在任务目录的 `desktop-chat.damaged-*.json`，仍可在编曲台手动编辑。

## 导入、备份与恢复

- 「导入工程副本」接受包含 `project.mproj.json` 的 Lite 工程目录。先关闭源工程的写入进程。导入会新建任务并复制已引用的 WAV／FLAC，素材在工程目录外时会提示选择素材目录。自定义音色需单独安装。Ardour 会话暂不支持直接打开。
- 任务工程位于 Electron 用户数据目录的 `tasks/<任务 ID>`，对话草稿等界面状态还依赖 Chromium 本地存储。升级或重装前退出应用并备份整个用户数据目录。恢复时，在应用关闭的情况下还原到同一位置。
- 从传统 MIDI 音轨迁移到片段时，工程目录会保留 `project.before-clips.json`。看到写锁提示时，先关闭持有工程的进程，再重开工程。

## 测试与打包

从仓库根目录运行 `npm run package`，产物写入 `music_desktop/out/make/`。

- Debian / Ubuntu 需要 FFmpeg、`dpkg-dev` 和 `fakeroot`，生成 DEB。
- Fedora 需要 FFmpeg 和 `rpm-build`，生成 RPM。
- macOS 通过 `MUSIC_DECODER_DIR` 提供可随应用分发的 `ffmpeg`、`ffprobe` 和 `LICENSE.txt`，生成应用 ZIP。
- Windows 可通过 `scripts/setup.ps1 -Package` 准备打包所需解码器和 Inno Setup 7，生成 `music_desktop/out/make/windows/<架构>/Master-Music-<版本>-win-<架构>-Setup.exe`。已有编译器时可通过 `MUSIC_INNO_ISCC` 指定 `ISCC.exe`。

在 Windows 测试机上，可从仓库根目录生成并验收安装包。

```powershell
powershell -ExecutionPolicy Bypass -File scripts/setup.ps1 -Package
powershell -ExecutionPolicy Bypass -File scripts/smoke-windows.ps1 -VerifyUninstall
```

安装向导默认使用 `%LOCALAPPDATA%\Programs\Master Music`，首次安装可换到其他目录。重装沿用原位置。需要换位置时，可先从 Windows「应用和功能」卸载应用，再运行安装包。工程和偏好设置保存在独立位置。还在使用早期 Squirrel 预览版时，可在运行新版安装包前卸载旧版。

验收会比对安装后的资源清单，再检查随包解码器、建轨写音、工程重开、MIDI 导出和 WAV 试听。可给首次验收传入 `-InstallDirectory`，检查指定路径的安装。`-VerifyUninstall` 会重装并卸载当前 Windows 用户的 Master Music，逐次校验测试工程文件保持一致。可通过 `-EvidenceDirectory` 保留测试工程，目录需为新路径。

安装依赖并运行 `npm run build` 后，在 Linux 上执行以下命令。窗口测试使用临时用户目录，模型交互使用本地测试服务。

```sh
xvfb-run -a -s "-screen 0 1600x1000x24" make test-desktop
npm run package
```

安装包写入 `music_desktop/out/make/`。Fedora 使用 rpmbuild，其他 Linux 构建使用 Debian 打包工具。可用 `ELECTRON_ZIP_DIR` 指定已缓存的官方 Electron ZIP。Windows 构建会探测一键脚本准备的解码器缓存，也可通过 `MUSIC_DECODER_DIR` 提供同架构的 ffmpeg、ffprobe 及其 `LICENSE.txt`。macOS 通过此变量提供随包分发的解码器。

- **验证模型选工具**。设置 `MUSIC_LIVE_INTENT=1` 后运行 `node --test --test-name-pattern="live model distinguishes" music_desktop/tests/arrangement.test.cjs`。测试在临时工程中向配置的模型发送三条合成提示，检查咨询、明确编辑和目标歧义，可能产生 API 用量；默认离线测试跳过此项。
- **验证失败后的重试**。在仓库根目录运行 `MUSIC_LIVE_RETRY=1 node --test --test-name-pattern="live model finishes a retried" music_desktop/tests/context-lifecycle.test.cjs`。测试使用临时工程和虚构的大型检查结果，请模型接着完成一次只读查询。可用 `MUSIC_TEST_MODEL_PROFILE` 指定保存桌面端模型连接的配置目录。此项会产生模型请求，默认跳过。
- **简单工程操作的响应时间**。短小的混音和工程查询优先复用当前快照，只声明工程、检查和混音工具。模型可用 `music_inspect(view=discover)` 在同一轮取得全部工具。内置 `gpt-6.2-sol` 使用 Chat Completions 时会为简单请求尝试较低的推理强度，接口明确拒绝此参数时会撤掉参数重试。复杂编排、详尽教学和未确认的写入维持原有推理设置。恢复失败回合时，先按原强度核对待办，取得新的成功工具结果后才允许降档。
- **验证写入后的 HTTP 503**。运行 `node music_desktop/scripts/smoke-chat-retry.cjs`，在临时工程中用已配置的 Chat Completions 模型连续对话三轮。脚本在第二轮写入后注入一次 503，检查模型请求重发、修订只增加一次、第三轮读回正确音量。此项会产生真实模型用量。
- **单轨音量确认**。明确点名一条音轨或指向当前选区、并指定调高或调低多少 dB 时，模型照常选轨和调用混音工具。若第一步只有这一次写入，工程返回的增益和新修订都吻合，制作人和精简风格直接显示回执。其他回复风格、恢复中的请求、用户中途纠正或包含其他编辑时，仍由模型继续处理。
- **复测点名和选中轨编辑**。更新桌面后台后，在仓库根目录运行 `MUSIC_CHAT_TIMING=1 MUSIC_LIVE_INTENT=1 MUSIC_LIVE_EDIT_PAIRS=5 node --test --test-reporter=spec --test-name-pattern='^live model resolves' music_desktop/tests/arrangement.test.cjs`。每对都使用两个初始为 −6 dB 的贝斯轨和相同选区，交替变换用例先后顺序，断言只有目标轨变成 −9 dB 且工程版本只增加一次。每个子用例使用新的临时工程并产生真实模型用量。计时日志里的 `gain-confirmed-locally` 表示本轮从引擎回执生成了确认语。
- **拆分对话耗时**。先运行 `npm --prefix music_desktop run resources` 更新桌面后台。在仓库根目录运行 `MUSIC_CHAT_TIMING=1 MUSIC_LIVE_INTENT=1 MUSIC_LIVE_RETRY=1 node --test --test-name-pattern='^live model ' music_desktop/tests/{arrangement,context-lifecycle}.test.cjs` 可复测三组真实模型用例（Bash）。每行 `music-chat-timing` 给出从本轮开始经过的毫秒数。按 `turn`、`requestNumber` 和 `attempt` 区分回合、模型请求和自动重试。`http-send` 到 `http-headers` 是客户端等待响应头的时间，`first-content` 是首个文本、思考片段或工具调用，`tool-finished.durationMs` 是本地工具耗时。计时默认关闭，不输出提示词、回复、工具参数或密钥。
- **验证 Linux 安装产物**。运行 `xvfb-run -a npm --prefix music_desktop run smoke:installed -- "/绝对路径/master-music-desktop"`。Fedora 还可运行 `bash music_desktop/scripts/smoke-fedora.sh <RPM路径>`，在临时根目录验证安装、同版本重装与卸载后工程仍可读取。
- **测量渲染时间**。运行 `node music_desktop/scripts/benchmark.mjs`，脚本会在临时任务中测量 32 轨全曲导出和单轨独奏四小节的耗时。
- **签名与验证范围**。本地默认产物未签名。Windows 可配置 `MUSIC_WINDOWS_PFX` 和 `MUSIC_WINDOWS_PFX_PASSWORD`，macOS 可配置 `MUSIC_MAC_IDENTITY` 和 `MUSIC_APPLE_KEYCHAIN_PROFILE`。原生平台安装、跨版本升级与人工试听的验证记录见[桌面开发计划](../docs/DESKTOP_GUI_DEVELOPMENT_PLAN.md)。

## 项目、对话与设置

- 侧栏「新建项目」可以创建本机项目，也可以选择文件夹。在同一用户配置下，再次选中同一文件夹会返回该项目。文件夹项目的每个创作对话有独立的工程，保存在所选目录的 `.master-music/chats/<对话 ID>`。已有本机工程保持原位置。备份时同时保留项目文件夹和桌面应用用户数据。
- 点击「新建对话」或按 Ctrl/⌘+N 在当前项目开始。Enter 发送，Shift+Enter 换行。可用 ↑/↓ 浏览历史输入，按 Esc 回到浏览前的草稿。生成时用方形停止按钮中断，编辑器内没有菜单或历史预览时也可按 Esc。向上阅读旧消息时，生成中的回复会继续更新，切换会话再回来可接着阅读。点「返回最新」可恢复跟随回复。
- 点输入框右侧的模型名打开推理强度浮层。拖动滑杆或用方向键调档，右上角可恢复自动。点浮层中的模型名搜索、切换或管理连接。推理档位作用于随后发送的消息，排队消息保留提交时的模型、档位和已启用的技能。现有对话保留自己的模型选择，新对话使用设置中的默认供应商和模型。无法确认支持手动档位的模型使用「自动」，兼容网关仍可能拒绝一个显式档位。
- 左侧齿轮打开设置，窗口随屏幕尺寸适配，长内容在页内滚动。在「模型连接」搜索供应商并点「用于此对话」即可切换，卡片菜单还提供设为新对话默认、测试、编辑和删除。编辑连接时展开「已配置模型」，可手动添加模型或从服务获取。同一连接下可以给各模型单独设定显示名、上下文窗口、最大输出、采样温度和支持的默认推理档位。上下文和输出留空时沿用供应商设置，温度留空时沿用服务设置。
- 「音源库 → 本地音源」显示当前创作中的音源、用途、预设和在用音轨。可以一次添加多个 SF2，或删除自行添加、下载的副本。删除前需要给在用音轨更换音色，导入原件会保留。「精选索引」可按通用编曲、电子合成、原声鼓组、管弦乐等类别筛选，并显示来源和许可。点击「下载并配置」会校验文件、按需解包并注册到当前创作。可用的 SF2、SFZ 和 WAVKit 都可在设置页按预设试听，关闭设置或切换页面时停止播放。
- 「技能」可新建、导入、编辑、启用和删除 Markdown 指令。导入后先审阅，默认关闭。启用后，说明会随新消息发送到当前模型服务。桌面技能支持文字指令，不运行附带的脚本。

新对话页的项目选择位于输入框上沿。发送第一条消息后，输入框保持在同一底部位置。顶栏的后退、前进可返回刚浏览的对话。Ctrl/⌘+K 打开对话搜索，方向键选择，Enter 打开，Esc 关闭。输入框左侧可切换助手是否允许编辑工程。「仅提供建议」限制模型的写工具，手动编曲和显式输入的本地斜杠命令保留原有行为。
