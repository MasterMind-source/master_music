# 音源能力查询（EXPERIMENTAL）

`music_sound(action=capabilities)` 按实际绑定查询 `track_id`，也可在选音色前传 `sound_id` 和 `preset_id`。轨道查询可附零基右开 `start_bar`、`end_bar`，以及 `session_id`、`expected_revision`。可用 `probes` 提交最多 16 对 `pitch`、`velocity` 验证孤立发声。查询保留工程修订和撤回历史。

结果含标识、`mapping_type`（`pitched`、`discrete`、`unknown`）、`mapping_status`、按力度区分的半音区间或离散键位、证据来源及可用的独立验证。范围诊断统计 `unmapped`、`measured_silent` 或待核验的音符，并给出有限的定位样例。未知映射不等于未映射。实测只说明对应音高、力度和独立音源的结果，轨道控制、混音、时间和演奏上下文另行判断。

Lite 的只读 `sound_mapping` 返回已解析预设的键位、力度区间和不透明资源版本，可附有限的隔离试音证据。它不返回路径或 PCM。Integration 合并区间并缓存证据，缓存依赖实际绑定、资源版本和预设。未支持的引擎或资源返回未知。直接写谱与内置生成的候选在写入前检验，保护原音符；若有已知无声候选，回执定位并交由 Agent 或用户决定改法。

现有通用编曲器可省略离散鼓组中无映射的候选击打，保留其余原生成击打。阶段回执记录 `omitted_unmapped_accents`，不会把未映射的音重分配到另一键。若整条候选均无映射，按不兼容候选处理并保留已有轨道。
