import { useState } from "react";
import { availableEfforts, defaultEffortForModel, effortLabels, type Effort } from "./composer-options";
import type { ProviderInput } from "./model-connection";
import { maximumTemperature, modelIdPattern, type ProviderModel } from "./provider-models";
import { Icon } from "./ui-icon";

export function ProviderModelEditor({
  draft,
  change,
  canFetch,
  onFetch,
  fetchedModels,
  onClearFetched,
}: {
  draft: ProviderInput;
  change: (patch: ProviderInput) => void;
  canFetch: boolean;
  onFetch: () => void;
  fetchedModels: string[];
  onClearFetched: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [input, setInput] = useState("");
  const [editing, setEditing] = useState("");
  const [fetchQuery, setFetchQuery] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const protocol = draft.protocol === "openai-chat" ? "openai-completions" : draft.protocol ?? "openai-completions";
  const models = [...new Set([draft.modelId ?? "", ...(draft.models ?? [])])].filter(id => modelIdPattern.test(id));
  const options = draft.modelOptions ?? [];
  const rows = models.filter(id => `${id} ${options.find(row => row.id === id)?.label ?? ""}`.toLowerCase().includes(filter.trim().toLowerCase()));
  const filteredFetched = fetchedModels.filter(m => m.toLowerCase().includes(fetchQuery.trim().toLowerCase()));

  function add() {
    const id = input.trim();
    if (!modelIdPattern.test(id)) { setError("请输入有效的模型 ID"); return; }
    change({ models: [...new Set([...models, id])], ...(draft.modelId?.trim() ? {} : { modelId: id }) });
    setError("");
    setInput("");
    setFilter("");
    setAdding(false);
  }

  function edit(id: string, patch: Partial<ProviderModel>) {
    change({ modelOptions: [...options.filter(row => row.id !== id), { ...options.find(row => row.id === id), id, ...patch }] });
  }

  return (
    <div className="provider-model-section">
      <div className="provider-field-head">
        <span className="provider-field-title">
          模型列表
          {models.length > 0 && <small className="provider-count-pill">{models.length}</small>}
        </span>
        <div className="provider-head-actions">
          <button type="button" className="provider-pill-btn" disabled={!canFetch} onClick={onFetch}>
            <Icon name="reset" size={12} />
            获取模型列表
          </button>
          <button type="button" className="provider-pill-btn" onClick={() => { setAdding(v => !v); setError(""); }}>
            + 手动添加
          </button>
        </div>
      </div>

      {adding && (
        <div className="provider-model-toolbar">
          <input
            autoFocus
            aria-label="添加模型 ID"
            placeholder="输入模型 ID，如 gpt-5.4"
            value={input}
            onChange={e => { setInput(e.target.value); setError(""); }}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); add(); }
              if (e.key === "Escape") { e.preventDefault(); setAdding(false); setError(""); }
            }}
          />
          <button type="button" className="settings-primary" disabled={!input.trim()} onClick={add}>添加</button>
          <button type="button" onClick={() => { setAdding(false); setError(""); }}>取消</button>
        </div>
      )}
      {error && <p className="settings-error" role="alert">{error}</p>}

      {fetchedModels.length > 0 && (
        <div className="provider-fetched-box">
          <div className="provider-fetched-bar">
            <input
              aria-label="搜索获取的模型"
              placeholder={`筛选已获取的 ${fetchedModels.length} 个模型…`}
              value={fetchQuery}
              onChange={e => setFetchQuery(e.target.value)}
            />
            <button type="button" onClick={() => {
              const merged = [...new Set([...models, ...fetchedModels])];
              change({ models: merged, ...(draft.modelId?.trim() ? {} : { modelId: fetchedModels[0] }) });
              onClearFetched();
              setFetchQuery("");
            }}>全部添加</button>
            <button type="button" onClick={() => { onClearFetched(); setFetchQuery(""); }}>收起</button>
          </div>
          <div className="model-results">
            {filteredFetched.map(m => (
              <button
                key={m}
                type="button"
                onClick={() => {
                  change({ modelId: m, models: [...new Set([...models, ...fetchedModels])] });
                  onClearFetched();
                  setFetchQuery("");
                }}
              >
                {m}
              </button>
            ))}
            {!filteredFetched.length && <small className="provider-empty-hint">无匹配模型</small>}
          </div>
        </div>
      )}

      {models.length > 0 ? (
        <div className="provider-model-list">
          {models.length > 5 && (
            <input
              className="provider-model-filter"
              aria-label="筛选已配置模型"
              placeholder="搜索已添加模型…"
              value={filter}
              onChange={e => setFilter(e.target.value)}
            />
          )}
          {!rows.length && <small className="provider-empty-hint">没有匹配的模型</small>}
          {rows.map(id => {
            const selected = draft.modelId === id;
            const option = options.find(row => row.id === id);
            const levels = availableEfforts(protocol, id);
            return (
              <div className="provider-model-row" key={id}>
                <div className="provider-model-row-head">
                  <div>
                    <strong>{option?.label || id}</strong>
                    {option?.label && option.label !== id && <small>{id}</small>}
                  </div>
                  {selected
                    ? <span className="provider-default-tag">默认</span>
                    : <button type="button" className="provider-inline-btn" onClick={() => change({ modelId: id })}>设为默认</button>}
                  <button type="button" className="provider-inline-btn" aria-expanded={editing === id}
                    onClick={() => setEditing(editing === id ? "" : id)}>参数</button>
                  <button type="button" className="provider-inline-btn" disabled={selected} aria-label={`移除模型 ${id}`}
                    title={selected ? "请先切换其他默认模型" : undefined}
                    onClick={() => change({ models: models.filter(value => value !== id), modelOptions: options.filter(value => value.id !== id) })}>移除</button>
                </div>
                {editing === id && (
                  <div className="provider-fields provider-model-parameters">
                    <label>显示名称<input maxLength={80} value={option?.label ?? ""} placeholder={id} onChange={e => edit(id, { label: e.target.value })} /></label>
                    <label>上下文窗口<input type="number" min={1024} step={1024} value={option?.contextWindow ?? ""} placeholder={String(draft.contextWindow ?? "沿用供应商设置")}
                      onChange={e => edit(id, { contextWindow: e.target.value ? e.target.valueAsNumber : undefined })} /></label>
                    <label>最大输出<input type="number" min={1} step={1024} value={option?.maxTokens ?? ""} placeholder={String(draft.maxTokens ?? "沿用供应商设置")}
                      onChange={e => edit(id, { maxTokens: e.target.value ? e.target.valueAsNumber : undefined })} /></label>
                    <label>采样温度<input type="number" min={0} max={maximumTemperature(protocol)} step="0.05" placeholder="服务默认"
                      value={option?.temperature ?? ""} onChange={e => edit(id, { temperature: e.target.value ? e.target.valueAsNumber : undefined })} /></label>
                    {levels.length > 1 && <label>默认推理档位<select value={option?.defaultEffort ?? ""} onChange={e => edit(id, { defaultEffort: (e.target.value || undefined) as Effort | undefined })}>
                      <option value="">继承（{effortLabels[defaultEffortForModel(protocol, id)]}）</option>
                      {levels.map(level => <option key={level} value={level}>{effortLabels[level]}</option>)}
                    </select></label>}
                    <label>直接听音<select aria-label={`${id} 直接听音`} value={option?.audioInput === undefined ? "" : String(option.audioInput)}
                      onChange={e => edit(id, { audioInput: e.target.value === "" ? undefined : e.target.value === "true" })}>
                      <option value="">沿用模型默认设置</option>
                      <option value="true">允许（需完成音频检测）</option>
                      <option value="false">仅使用本地音频分析</option>
                    </select></label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        !adding && !fetchedModels.length && (
          <small className="provider-empty-hint">点击「获取模型列表」自动拉取，或直接填写下方默认模型。</small>
        )
      )}
    </div>
  );
}
