---
id: clean-mixing-spatial
name: 清透混音与立体声空间工艺
description: 通用混音与空间定位方法：结合 stem_audit 客观指标（K-weighted LUFS、6 段频谱、立体声宽度）做减法 EQ、声像分层与克制混响。
category: craft
allow_implicit_invocation: true
---

# 清透混音与立体声空间工艺

好混音的第一原则是**先靠编曲避让和音量平衡解决 80% 的问题，再用克制的减法 EQ、声像和空间把每一轨放到合适的位置**。永远以 `music_analyze(stem_audit)` 的客观读数和试听听感为依据，不要凭习惯乱挂一整串重效果器。

## 1. 先听、先测，再动手
- 在调整混音前，先跑 `music_analyze(mode="stem_audit")` 获取每条轨的 `k_weighted_lufs`、`spectral_centroid_hz`、`stereo_width`、6 段频谱占比（`sub`、`low`、`low_mid: 250–800 Hz`、`mid`、`presence: 2–6 kHz`、`air`）以及 `band_overlap`（客观列出 `low_mid` 与 `presence` 频段重叠最高的 Top 轨对）；配合 `form_audit` 的 `section_profile` 查看各段落 `k_weighted_lufs` 与 `spectral_centroid_hz` 走势。
- 优先靠 `music_mix(update)` 的分轨 `volume_db` 建立清晰的前后主次（主角响度领先、低音稳固托底、和声铺底退居其后），而不是音量没摆平就疯狂加 EQ 增益。
- **动态自动化（`automation`）**：需要副歌整体微推 1–2 dB、过渡段渐入渐出或声像缓慢移动时，在 Lite 工程中通过 `music_mix(update)` 按独立通道写入 `gain_db` / `pan` / `cc` 自动化（与效果器分次更新）。注意：**一旦某轨写入了 `gain_db` 或 `pan` 自动化，从首个控制点起自动化将覆盖静态推子/声像值**，后续微调应更新对应自动化通道或传 `points: []` 显式清空。

## 2. 减法 EQ 与高频/低频清理
- **高通滤波 (`hp_freq`) 是清透感的起点**：除了底鼓、低音贝斯、大提琴低音部和需要厚重低频的独奏钢琴外，吉他、弦乐高声部、吹管、弹拨、打击小件和主奏乐器都应按乐器基频施加合适的 `eq(hp_freq)`，把无用的低频能量彻底清出，底鼓和贝斯会立刻变得清晰有力。
- **治理 `low_mid`（250–800 Hz）浑浊区**：当多轨伴奏在 `low_mid` 同时堆积时，整体听感会发闷像蒙了一层布。优先轻削次要铺底轨的 `low_mid`（1–3 dB 减法），或先检查编曲中是否可用 `music_revise(demud)` 将过低的密集和声上移八度。
- **治理 `presence`（2–6 kHz）刺耳感与“禁止层层推高频”**：很多听感发脏、刺耳都源于在亮音色（钢弦吉他、亮钢琴、沙锤/镲片、带打品噪的电贝斯、锯齿合成器）上又叠加了正向 `band4_gain` / `high_gain` 或母线 `high_gain`。**宁减勿加**：先收轻乐器力度和音量，对带金属瞬态或杂音的轨果断用 `eq(lp_freq)` 温和收边（如电贝斯 `1.8–3.5 kHz`、钢弦吉他 `6.5–9.5 kHz`、沙锤/镲片退居背景），禁止分轨与母线重复叠加高频搁架增益。

## 3. 声像舞台与纵深（近干远湿）
- **声像布局**：低频基石（底鼓、贝斯）与主旋律/人声稳居中置（`pan: 0`）；成对或互补的中高频伴奏（如钢琴与吉他、左右拨弦、双合成器、踩镲与沙锤）左右对称错开，让中央声道干净不拥挤。
- **克制使用空间与调制效果（`reverb` / `delay` / `chorus`）**：
  - 牢记“**近干远湿**”：靠前的主奏、底鼓、贝斯尽量干或仅给极低 `blend`；需要铺展氛围的弦乐、垫音、背景点缀给到略多湿声。
  - 善用 `reverb` 的 `pre_delay_ms`（15–40 ms）分离直达声起音与尾音、用中等偏高的 `damping` 让高频自然柔和衰减；当 `reverb` 容易把混音洗糊时，优先改用 Lite 毫秒级 `delay`（按乐曲 BPM 折算 `time_ms`，搭配 `hp_freq` / `lp_freq` 清理回声高低频、按需开启 `ping_pong` 拉宽左右呼吸）。
  - 需要为电钢、干净吉他或合成铺底增加柔和宽度时，可给辅轨挂轻度立体声 `chorus`（`rate_hz`、`depth_ms`、`width`、`blend`，内置湿声 120 Hz 高通保护低频居中），但主旋律与低音轨避免过度合唱导致聚焦发散。
  - **禁止习惯性在总线 `master` 上挂重混响或长延迟**，否则低频与瞬态会立刻变糊。

## 4. 动态与总线底线
- 仅在某轨动态忽大忽小影响可听度时，用温和的 `compressor` 轻柔托住（适中 `ratio`、保留起音的 `attack`），避免把原声乐器的强弱呼吸全压死。
- `master` 总线只需保持干净余量，必要时加轻量 `limiter` 防止削波失真，切忌用高 `drive_db` 硬推响度牺牲听感弹性。
