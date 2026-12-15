import { useId, useRef, useState } from "react";
import type { SkillSummary } from "./desktop-types";
import { Icon } from "./ui-icon";

const categoryLabels = {
  genre: "曲风",
  craft: "工艺",
  custom: "自定义",
} as const;

type Props = {
  skills: SkillSummary[];
  onToggleProjectPin: (skillId: string, pinned: boolean) => Promise<void>;
  onManage: () => void;
};

export function SkillPopover({ skills, onToggleProjectPin, onManage }: Props) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const projectPinnedCount = skills.filter(
    (s) => s.projectPinned && s.mode !== "off",
  ).length;
  const globalPinnedCount = skills.filter(
    (s) => s.mode === "pinned" && !s.projectPinned,
  ).length;
  const activeCount = projectPinnedCount + globalPinnedCount;

  async function toggle(skill: SkillSummary) {
    if (busyId) return;
    setBusyId(skill.id);
    setError("");
    try {
      await onToggleProjectPin(skill.id, !skill.projectPinned);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="quick-skills">
      <button
        type="button"
        className="assistant-mode skill-trigger"
        aria-haspopup="dialog"
        aria-expanded={opened}
        aria-controls={id}
        popoverTarget={id}
        data-active={activeCount > 0}
        title={
          activeCount > 0
            ? `已固定 ${projectPinnedCount} 项项目技能${globalPinnedCount ? `、${globalPinnedCount} 项全局常驻` : ""}`
            : "设置当前项目固定技能"
        }
        aria-label={
          activeCount > 0 ? `项目技能，当前已固定 ${activeCount} 项` : "项目技能"
        }
      >
        <Icon name="layers" size={14} />
        <span>技能</span>
        {activeCount > 0 && (
          <small className="skill-pin-count" aria-hidden="true">
            {activeCount}
          </small>
        )}
        <Icon name="down" size={11} />
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        className="skill-panel"
        onToggle={(e) => {
          setOpened(e.newState === "open");
          if (e.newState === "open") setError("");
        }}
      >
        <header className="skill-panel-head">
          <div>
            <strong>当前项目固定技能</strong>
            <small>勾选后本项目的每轮对话都会优先参考</small>
          </div>
          <button
            type="button"
            className="skill-panel-manage"
            onClick={() => {
              panel.current?.hidePopover();
              onManage();
            }}
          >
            管理全部
          </button>
        </header>
        {error && (
          <p className="skill-panel-error" role="alert">
            {error}
          </p>
        )}
        <div className="skill-panel-list" role="list">
          {!skills.length ? (
            <p className="skill-panel-empty">暂无可用技能</p>
          ) : (
            skills.map((skill) => {
              const isOff = skill.mode === "off";
              return (
                <label
                  key={skill.id}
                  className="skill-panel-item"
                  data-disabled={isOff}
                >
                  <input
                    type="checkbox"
                    checked={skill.projectPinned}
                    disabled={isOff || busyId === skill.id}
                    onChange={() => void toggle(skill)}
                  />
                  <span className="skill-panel-meta">
                    <span className="skill-panel-title">
                      <strong>{skill.name}</strong>
                      <code className="skill-id-tag">${skill.id}</code>
                    </span>
                    <small>{skill.description}</small>
                  </span>
                  <span className="skill-panel-badges">
                    {skill.source === "project" && (
                      <span className="skill-chip skill-chip-strong">项目</span>
                    )}
                    <span className="skill-chip">{categoryLabels[skill.category]}</span>
                    {skill.mode === "pinned" && (
                      <span className="skill-chip skill-chip-strong">全局常驻</span>
                    )}
                    {isOff && (
                      <span className="skill-chip skill-chip-muted">已关闭</span>
                    )}
                  </span>
                </label>
              );
            })
          )}
        </div>
        <footer className="skill-panel-foot">
          <small>输入 <code>$</code> 可在单轮对话中临时指定技能</small>
        </footer>
      </div>
    </div>
  );
}
