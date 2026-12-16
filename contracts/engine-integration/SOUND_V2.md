# v5 批 3 冻结 · 用户音源与版本化绑定

Engine 管理用户库与任务本地资源。用户库在任务外持久化，sound_id 永不随名称、路径改变。display_name 可改，aliases 为去重的历史显示名数组。content_sha256 对入口文件原始字节取摘要，sample_dependencies 保存相对路径和各文件 sha256。无采样依赖时 resource_digest 等于 content_sha256，否则对入口摘要和按路径排序的依赖清单作 SHA-256。托管路径仅限宿主。资源变更须新建身份，同内容重连必须校验完整摘要及预设。catalog_revision 在持锁写入时单调递增，known_version 仅为资源探测缓存令牌。改名与重连使预览和各入口列表失效。

[2.0 绑定](PROJECT_2.md)按 ID、摘要和 preset_id 固定，同一身份改名不重写快照。旧 ID 和 SF2 bank/program 映射继续有效。新选择依次精确匹配 sound_id、display_name、aliases，冲突返回 candidates 供显式选择，内容 SHA-256 只提示重连。搜索使用 offset、limit，返回总量、下一页及 fallback，不静默选首项或钢琴。已有绑定只按身份加载。缺失、摘要或预设不符标为 missing_dependency，允许打开、检查、显式重绑。播放、导出、听审默认拒绝，静音或子集排除后才允许渲染其他轨。

托管导入只接受 SF2、受限 SFZ 和 WAV/FLAC 生成的 kit.json。检查授权文件句柄、路径、链接、包总量、解码预算、256 采样与 4096 区域。SFZ 回执列出忽略的 Opcode 及次数。fork 在同卷暂存工程、媒体、引用资源元数据及所需副本，逐项核验摘要后原子发布，失败清理暂存。

## 跨层读写约定

- 桌面把用户库放在用户数据目录的 `.sound-library`。宿主用 `HME_USER_SOUND_REGISTRY` 传入共享目录清单，`HME_SOUND_REGISTRY` 仍指向任务注册表。经用户选定的外部路径仅由宿主走 `library-import`。模型的注册操作继续使用工作区授权路径。移除共享登记保留托管文件。
- 共享清单的 `catalog_revision` 表示该库的写入序号。共享资源绑定记录这个序号。任务查询另返回当前可见目录的修订号，取本地和共享修订号之和，供该任务的缓存比对。跨任务验证同一内容用 ID 和摘要。
- `sample_dependencies` 是相对路径到小写 SHA-256 的映射，包含 SFZ 引用的子文件和采样。路径用正斜杠，按 UTF-8 字节排序。有依赖时散列紧凑 UTF-8 JSON 数组 `[content_sha256,sample_dependencies]`。WAV 和 FLAC 每个文件生成一个 MIDI 36 单区套件。托管单包至多 512 MiB，采样源按原始帧与 48 kHz 重采样帧较大者累计，按立体声浮点计至多 512 MiB，渲染时还受实际采样率与引擎预算限制。
- `music_sound.search` 的资源页默认 50 条，每资源预设页默认 24 条，分别用 `offset/limit` 与 `preset_offset/preset_limit`，每页最多 200 条。用 `next_offset`、`next_preset_offset` 续读，末页为 null。精确结果的 `resolution` 取 sound_id、display_name、alias 或 relink。歧义带 `ambiguous` 和 `candidates`，禁止按顺序挑选。搜索的 `fallback` 为 false。绑定和试听省略预设时沿用默认预设并报告 `fallback: true`，实际切换备用资源另报 `fallback_used`。
- `music_sound.update` 按精确 ID 修改 `display_name`。`bind` 和 `preview` 可传 `resource_digest` 防止结果过期。重连需要原资源摘要、格式及预设完全一致。确认替换使用精确 ID 重新绑定。普通试听在隔离引擎执行，分叉副本由持有工程的引擎读取。副本的 `sound-closure.json` 路径相对工程目录，缺失或失配时禁止按名称寻找其他来源。
