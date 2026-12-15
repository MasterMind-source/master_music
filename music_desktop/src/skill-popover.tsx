import { useId, useRef, useState } from "react";
import type { SkillSummary } from "./desktop-types";
import {
  filterSkills,
  skillCategoryFilters,
  skillCategoryLabels,
  skillScopeFilters,
  type SkillCategoryFilter,
  type SkillScopeFilter,
} from "./skill-filter";
import { Icon } from "./ui-icon";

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
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<SkillCategoryFilter>("all");
  const [scope, setScope] = useState<SkillScopeFilter>("all");

  const projectPinnedCount = skills.filter(
    (s) => s.projectPinned && s.mode !== "off",
  ).length;
  const globalPinnedCount = skills.filter(
    (s) => s.mode === "pinned" && !s.projectPinned,
  ).length;
  const activeCount = projectPinnedCount + globalPinnedCount;
  const filtered = filterSkills(skills, query, category, scope);
  const hasFilter = !!query.trim() || category !== "all" || scope !== "all";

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
        <div className="skill-panel-filters">
          <label className="skill-panel-search" aria-label="搜索技能">
            <Icon name="search" size={13} />
            <input
              type="search"
              placeholder="搜索技能名称、$id 或说明…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <div className="skill-filter-row" role="group" aria-label="按分类筛选技能">
            {skillCategoryFilters.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="skill-filter-chip"
                aria-pressed={category === opt.value}
                onClick={() => setCategory(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="skill-filter-row" role="group" aria-label="按来源和状态筛选技能">
            {skillScopeFilters.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className="skill-filter-chip"
                aria-pressed={scope === opt.value}
                onClick={() => setScope(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
        {error && (
          <p className="skill-panel-error" role="alert">
            {error}
          </p>
        )}
        <div className="skill-panel-list" role="list">
          {!skills.length ? (
            <p className="skill-panel-empty">暂无可用技能</p>
          ) : !filtered.length ? (
            <div className="skill-panel-empty">
              <p>没有匹配的技能</p>
              {hasFilter && (
                <button
                  type="button"
                  className="skill-filter-reset"
                  onClick={() => {
                    setQuery("");
                    setCategory("all");
                    setScope("all");
                  }}
                >
                  清空筛选
                </button>
              )}
            </div>
          ) : (
            filtered.map((skill) => {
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
                    <span className="skill-chip">{skillCategoryLabels[skill.category]}</span>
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
