import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import {
  availableEfforts,
  effortLabels,
  defaultEffortForModel,
  modelRoleHint,
  type ModelPick,
  type Effort,
} from "./composer-options";
import type { PublicProvider } from "./model-connection";
import { Icon } from "./ui-icon";

import { resolveNativeAudioCapability } from "./audio-capability";
import { PROVIDER_PRESETS } from "./provider-presets";

function modelBadges(p: PublicProvider, modelId: string) {
  const preset = PROVIDER_PRESETS.find(item => item.id === p.preset && item.modelId === modelId &&
    item.protocol === p.protocol && (!item.baseUrl || item.baseUrl === p.baseUrl));
  const option = p.modelOptions?.find(item => item.id === modelId);
  const providerAudio = p.modelId === modelId ? p.audioInput : undefined;
  const audioInput = providerAudio === false ? false : option?.audioInput ?? providerAudio;
  const badges = [p.verifiedModel === modelId ? "连接已验证" : "待验证"];
  if (preset) badges.push("预设");
  if (availableEfforts(p.protocol, modelId).length > 1) badges.push("可调推理");
  if (preset && "toolUse" in preset && preset.toolUse) badges.push("工具调用");
  if (resolveNativeAudioCapability({ ...p, modelId, audioInput })) badges.push("音频输入已启用");
  return badges;
}

type Props = {
  configGeneration?: number;
  providers: PublicProvider[];
  provider?: PublicProvider;
  modelId?: string;
  effort: Effort;
  useModelDefault: boolean;
  choose: (pick: ModelPick) => void;
  manage: () => void;
  discover: (
    providerId: string,
  ) => Promise<{ models: string[]; message?: string }>;
};

export function ModelPopover({
  configGeneration,
  providers,
  provider,
  modelId,
  effort,
  useModelDefault,
  choose,
  manage,
  discover,
}: Props) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [opened, setOpened] = useState(false);
  const [view, setView] = useState<"effort" | "models">("effort");
  const [catalog, setCatalog] = useState<Record<string, string[]>>({});
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState("");
  const levels =
    provider && modelId
      ? availableEfforts(provider.protocol, modelId)
      : ["auto" as const];
  const options = provider?.modelOptions?.find(option => option.id === modelId);
  const displayModel = options?.label ?? modelId;
  const defaultEffort = provider && modelId
    ? defaultEffortForModel(provider.protocol, modelId, options?.defaultEffort) : "auto";
  const effectiveEffort = useModelDefault ? defaultEffort : effort;
  const resetLabel = `恢复模型默认推理档位（${effortLabels[defaultEffort]}）`;
  const index = Math.max(0, levels.indexOf(effectiveEffort));
  const adjustable = levels.length > 1;
  const label = effortLabels[levels[index]];
  const ready = !!(provider && modelId);
  const groups = providers.map((p) => ({
    provider: p,
    models: [
      ...new Set([
        p.modelId,
        ...p.models,
        ...(catalog[p.id] ?? []),
        ...(p.id === provider?.id && modelId ? [modelId] : []),
      ]),
    ].filter(m => [m, p.name, p.modelOptions?.find(option => option.id === m)?.label]
      .some(value => value?.toLowerCase().includes(query.trim().toLowerCase()))),
  }));

  // Keep the focused trigger and open panel mounted across model switches.
  useLayoutEffect(() => {
    setCatalog({});
    setNotice("");
  }, [configGeneration]);
  useLayoutEffect(() => {
    if (!opened) return;
    panel.current
      ?.querySelector<HTMLElement>(
        view === "models"
          ? ".model-filter input"
          : adjustable
            ? "input[type=range]"
            : ".choose-model",
      )
      ?.focus({ preventScroll: true });
  }, [opened, view]);
  function close(focus = true) {
    panel.current?.hidePopover();
    if (focus) trigger.current?.focus({ preventScroll: true });
  }
  function setEffort(value: Effort, restoreDefault = false) {
    if (provider && modelId)
      choose({ providerId: provider.id, modelId, effort: value, useModelDefault: restoreDefault });
  }
  function select(p: PublicProvider, m: string) {
    const same = p.id === provider?.id && m === modelId;
    choose({
      providerId: p.id,
      modelId: m,
      effort: same && availableEfforts(p.protocol, m).includes(effort) ? effort : "auto",
      useModelDefault: !same || useModelDefault,
    });
    close();
  }
  async function fetchModels(p: PublicProvider) {
    setLoading(true);
    setNotice("");
    try {
      const result = await discover(p.id);
      setCatalog((all) => ({ ...all, [p.id]: result.models }));
      setNotice(
        result.message || (result.models.length ? "" : "服务未返回模型"),
      );
    } catch (e) {
      setNotice(String(e));
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="quick-model" data-configured={ready}>
      <button
        ref={trigger}
        className="model-trigger"
        type="button"
        aria-haspopup="dialog"
        aria-expanded={opened}
        aria-controls={id}
        popoverTarget={id}
        title={ready ? modelId + " · " + label : "配置模型"}
        aria-label={
          ready ? "选择推理强度，" + modelId + "，" + label : "配置模型"
        }
        onClick={(e) => {
          if (!providers.length) {
            e.preventDefault();
            manage();
            return;
          }
          if (panel.current?.matches(":popover-open")) return;
          setView(ready ? "effort" : "models");
          setQuery("");
          setNotice("");
        }}
      >
        <span>
          {ready
            ? opened
              ? "选择推理强度"
              : displayModel + " · " + label
            : providers.length
              ? "选择模型"
              : "配置模型"}
        </span>
        <Icon name="down" size={12} />
      </button>
      <div
        id={id}
        ref={panel}
        popover="auto"
        role="dialog"
        className="model-panel"
        data-view={view}
        aria-label={view === "effort" ? "调整推理强度" : "选择模型"}
        onToggle={(e) => setOpened(e.newState === "open")}
        onBlur={(e) => {
          if (
            e.relatedTarget instanceof Node &&
            !e.currentTarget.contains(e.relatedTarget) &&
            e.relatedTarget !== trigger.current
          )
            close(false);
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (view === "models" && ready) setView("effort");
            else close();
          } else if (
            view === "models" &&
            ["ArrowDown", "ArrowUp"].includes(e.key)
          ) {
            const options = Array.from(
              e.currentTarget.querySelectorAll<HTMLButtonElement>(
                ".model-choice",
              ),
            );
            if (!options.length) return;
            e.preventDefault();
            const at = options.indexOf(
              document.activeElement as HTMLButtonElement,
            );
            options[
              at < 0
                ? e.key === "ArrowDown"
                  ? 0
                  : options.length - 1
                : (at + options.length + (e.key === "ArrowDown" ? 1 : -1)) %
                  options.length
            ].focus();
          }
        }}
      >
        {view === "effort" && ready ? (
          <div className="effort-card">
            <div className="effort-heading">
              <Icon name="bolt" size={15} />
              <strong aria-live="polite">{label}</strong>
              <button
                type="button"
                className="reset-effort"
                disabled={useModelDefault}
                aria-label={resetLabel}
                title={resetLabel}
                onClick={() => setEffort(defaultEffort, true)}
              >
                <Icon name="reset" size={15} />
              </button>
            </div>
            <button
              type="button"
              className="choose-model"
              aria-label="切换模型"
              title={modelId}
              onClick={() => setView("models")}
            >
              <span>{displayModel}</span>
              <Icon name="next" size={11} />
            </button>
            {adjustable ? (
              <div
                className="effort-scale"
                style={
                  { "--fraction": index / (levels.length - 1) } as CSSProperties
                }
              >
                <div className="effort-rail" aria-hidden="true">
                  <i />
                  {levels.map((level, n) => (
                    <b key={level} data-filled={n <= index} />
                  ))}
                </div>
                <input
                  aria-label="推理档位"
                  aria-valuetext={label}
                  title={"推理强度 · " + label}
                  type="range"
                  min={0}
                  max={levels.length - 1}
                  step={1}
                  value={index}
                  onChange={(e) => setEffort(levels[Number(e.target.value)])}
                />
              </div>
            ) : (
              <small className="fixed-effort">此模型使用服务默认档位</small>
            )}
          </div>
        ) : (
          <>
            <div className="model-list-head">
              {ready && (
                <button
                  type="button"
                  title="返回推理强度"
                  aria-label="返回推理强度"
                  onClick={() => setView("effort")}
                >
                  <Icon name="back" size={15} />
                </button>
              )}
              <strong>切换模型</strong>
            </div>
            <label className="model-filter">
              <Icon name="search" size={15} />
              <input
                aria-label="筛选可用模型"
                placeholder="搜索模型或提供商"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    panel.current
                      ?.querySelector<HTMLButtonElement>(".model-choice")
                      ?.click();
                  }
                }}
              />
            </label>
            <div className="model-results-scroll">
              {!groups.some((g) => g.models.length) && (
                <small>没有匹配的模型</small>
              )}
              {groups
                .filter((g) => g.models.length || !query)
                .map(({ provider: p, models }) => (
                  <section key={p.id}>
                    <small>{p.name}</small>
                    {models.map((m) => {
                      const hint = modelRoleHint(m);
                      return (
                        <button
                          key={m}
                          className="model-choice"
                          type="button"
                          aria-pressed={p.id === provider?.id && m === modelId}
                          data-role-badge={hint?.badge}
                          data-role-recommended={hint?.recommended ? "true" : undefined}
                          title={hint ? `${m} · ${hint.badge}：${hint.detail}` : m}
                          onClick={() => select(p, m)}
                        >
                          <span className="model-description">
                            <span>{p.modelOptions?.find(option => option.id === m)?.label ?? m}</span>
                            <span className="model-capabilities">{modelBadges(p, m).map(label => <em key={label}>{label}</em>)}</span>
                          </span>
                          {p.id === provider?.id && m === modelId && (
                            <Icon name="check" size={14} />
                          )}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="model-fetch"
                      disabled={loading}
                      onClick={() => void fetchModels(p)}
                    >
                      <Icon name="reset" size={12} />
                      获取 {p.name} 可用模型
                    </button>
                  </section>
                ))}
              {notice && <small role="status">{notice}</small>}
            </div>
            <small className="model-tier-tip">
              深度完整编曲推荐 <code>gpt-6.3-astra</code>；日常局部修改可选 <code>sol</code>
            </small>
            <button
              type="button"
              className="model-manage"
              onClick={() => {
                close(false);
                manage();
              }}
            >
              <Icon name="settings" size={14} />
              管理模型连接…
            </button>
          </>
        )}
      </div>
    </div>
  );
}
