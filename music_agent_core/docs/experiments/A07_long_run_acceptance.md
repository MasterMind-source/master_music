# A07 长程离线验收报告

状态：PASS → HUMAN_REVIEW

- 长程全生命周期：VERIFIED
- 6 轨多音源与三轮局部修订：PASS
- 故障恢复：ENGINE_BUSY、edit_while_playing、batch partial_failure、save_verify_uncertain、crash、compaction 均有证据
- 7 类 Protection Diff：三轮均 PASS
- 设计记录：脱敏 Markdown，技术 artifact 与人工试听状态分离
- TUI 快照摘要：澄清、审批、候选/保护、恢复/交付
- Pi compaction：PASS
- 状态摘要 SHA-256：a373129da91afe57a177f50d180c5aede77cce7c4f6e7f387fc0be045561a60d

## 人工 TUI 交互验收清单

- [ ] 面板显示澄清问题、能力快照和当前任务状态。
- [ ] MusicPlan 审批卡显示副作用、revision、7 类保护范围，并拒绝过期审批。
- [ ] 分阶段进度可展开到 4–6 轨，artifact_ready 显示相对路径、哈希和 'technical_rendered'。
- [ ] A/B 候选比较显示分支、理由、plan_version，并能采纳一个候选。
- [ ] 保护 Diff 面板逐项显示 notes、expression、sound、mix、timeline、artifact、project_meta。
- [ ] 试听反馈区分实时不可用降级与人工试听；分析不可用时给出清晰替代路径。
- [ ] 'abort'、边界 'steer'、断线重连和崩溃恢复均可观察，恢复前不重复写入。
- [ ] 最终交付显示 'VERIFIED'、设计记录引用和待人工试听留白。

TUI_INTERACTIVE_AUTOMATED=PASS
TUI_MANUAL_CHECKLIST_COMPLETED=NO
