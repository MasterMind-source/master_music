---
id: reference-style-authoring
name: 参考曲目风格提炼与创作技能编写
description: 区分参考曲事实与听感，提炼适合当前作品的线索，编写项目级声明式技能。
category: craft
allow_implicit_invocation: true
---

# 参考曲目风格提炼与创作技能编写

## 选择值得借鉴的细节

结合用户喜欢的片段阅读 `music_style(get_reference_bundle)` 或 `learn_reference_bundle` 的事实画像。把测到的音域、起音、力度和声场与原音听感笔记分开记录。没有听过原音时说明证据来源。和声不确定时保留候选或标明未知，听感和测量冲突时记录分歧。

## 把观察写成音乐选择

例如，参考曲在旋律停下时露出拨弦尾音。若作者喜欢这种距离感，新作可以让和声声部提前收手，也可以只留下自然衰减。用当前工程的音色试想效果，必要时用 `music_sound(search / capabilities)` 确认能实现的奏法。

只提炼与当前创作有关的特征。参考中的段落长度、留白比例、轨数、响度差与重复次数都属于原曲的记录，创作时可自由取舍。借鉴声部关系和表现手法，避免逐音复制主旋律。

## 保存可审阅的项目技能

使用 YAML frontmatter，包含 `id`、`name`、`description`、`category: custom` 和 `allow_implicit_invocation`。整份 `SKILL.md` 控制在 8 KiB UTF-8 以内。正文仅写声明式音乐指导，不包含脚本、Shell 命令、下载链接或越界路径。

草稿默认关闭，交由用户审阅后手动启用或固定。后续根据用户试听反馈修订，允许保留偏离参考却符合新作品意图的处理。
