# E03｜音乐工程编辑与局部修改保护实测

- 实验日期：2026-11-27
- 宿主：Fedora 原生环境，`env -u DISPLAY -u WAYLAND_DISPLAY`，GCC C++20，48 kHz Dummy backend
- Ardour：9.10，commit `820eaaa7f53daab5c4e48831018dc4bbd6ff625c`
- 前置：G2 已接受 [`ADR-003`](../adr/ADR-003_runtime_control_state_and_identity.md)

## 一键命令

```sh
cd <workspace>/headless_music_engine
./scripts/build_engine.sh
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e01_client.py --binary build/e01_slice
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e02_client.py --binary build/headless_engine
env -u DISPLAY -u WAYLAND_DISPLAY python3 tests/e03_client.py --binary build/headless_engine
```

最后一条独立客户端会动态生成 48 kHz 单声道正弦 WAV，不依赖仓库外的大型测试素材；Engine 的 `import_files` 将副本放入工程 `interchange/.../audiofiles/`。

## 时间单位与边界规则

- **Musical Time**：MIDI Note 的 `start`/`length` 使用四分音符 Beat，内部是 `Temporal::Beats`，PPQN=1920。4/4 下每小节 4 Beat；第 5–8 小节对应 `[16,32)` Beat。
- **Audio Time**：音频 Region 的位置、裁剪长度和导出范围使用采样点；默认采样率 48,000 Hz。秒与样本换算为 `samples = round(seconds * 48000)`。
- **BPM 修改**：`set_tempo`/`set_tempo_meter` 修改 TempoMap 起点常数 BPM/拍号。MIDI 保持 BeatTime 起始和时值不变；相同 Musical Time 导出到 AudioTime 的样本位置/时长随 BPM 重新换算。当前不承诺变速曲线或多 TempoPoint 编辑。
- **Range Replace**：只删除完全满足 `start >= range_start && end <= range_end` 的音符，再新增区间内音符。跨任一边界的长音符（`start < range_start` 或 `end > range_end`）原样保留，不截断、不复制、不自动生成 tie；新增音符超出范围会拒绝且不提交任何修改。这个规则保证范围外内容可逐项比较并具备幂等结果。

## 实测结果

`tests/e03_client.py` 在真实 Ardour 工程上构造 3 条 MIDI 轨（伴奏、旋律、低音）和 1 条音频轨：

- 12 小节工程仅替换伴奏 `[16,32)` Beat；第 1–4、9–12 小节以及旋律、低音轨逐音符比较 100% 一致。
- 保存、关闭进程、重新打开后再次比较，轨道列表、稳定 `track_id` 和 MIDI 内容一致。
- 连续 5 轮范围编辑与 BPM=90/100/110/120/130 调整，导出 WAV 帧数和非静音峰值如下：

```text
bpm=90  frames=1536000 peak=4203
bpm=100 frames=1382400 peak=4202
bpm=110 frames=1256727 peak=4200
bpm=120 frames=1152000 peak=4201
bpm=130 frames=1063385 peak=4199
```

- 动态生成 WAV 导入后，保存/重开仍可读；查询、移动、裁剪到 10,000 samples、删除均成功。
- 负例稳定拒绝：不存在的 `track_id` (`track_missing`)、`end <= start` (`invalid_range`)、音高 128 (`invalid_pitch`)、力度 128 (`invalid_velocity`)、损坏 WAV (`audio_import_failed`)；负例后工程仍可 inspect/save。
- E01、E02 独立客户端均通过；E02 十轮 lifecycle、幂等、并发锁与 SIGKILL 恢复证据保持通过。
- E03 客户端 stderr 全程扫描，未出现 `SessionHandleRef` 告警。

## 稳定身份修订

`.headless_identity.json` 现在持久化 `route_pbd_id ↔ track_id` 映射。`track_id` 由 `session_id + Route::id().to_s()` 生成，不包含轨道名称；轨道重命名不会漂移。E02 旧身份文件没有映射时，首次打开按当前 Route PBD ID 建立映射并继续通过回归。

## 实测发现的 Ardour 限制

1. `Session::new_audio_track` 可能按 Ardour 唯一名规则把请求名 `Audio` 改成 `Audio 1`；客户端必须使用返回的 `track_id`/实际名称，不应假设名称原样保留。
2. `Session::import_files` 完成拷贝后，AudioFileSource 的长度在后台头文件观察前可能暂时为零；Engine 用 libsndfile 读取导入文件帧数并显式设置 AudioRegion 长度，保证立即查询和重开一致。
3. SimpleExport 的预设依赖安装目录中的 Vamp 路径；测试客户端设置 `VAMP_PATH=$prefix/lib/ardour9/vamp`。缺少该路径时 Ardour 9.10 的 loudness reader 会触发断言，这是宿主运行前置而非静默降级能力。
4. TempoMap 更新使用全局 RCU map；当前只对起点常数 BPM/拍号做最小安全封装，复杂 tempo/meter 点和实时播放中编辑留待 E04/E05 评估。
5. `PBD::ID` 是 Ardour 内部稳定对象身份，Engine 只在本地 identity 文件中保存映射，不把 Ardour 指针或绝对路径暴露到控制协议。

## E04 建议

进入 E04 前保留 stdio JSONL 与单写者边界，优先建设逻辑音源/插件资源目录、缺失资源诊断和插件保存竞态测试；同时把 Vamp/导出前置检查转成明确的启动能力状态，避免底层断言。继续用 Route PBD ID 做稳定引用，并为 TempoMap 多点编辑设计独立事务和回滚语义。
