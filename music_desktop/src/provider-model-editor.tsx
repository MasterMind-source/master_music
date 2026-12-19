import { useState } from "react";
import { availableEfforts, defaultEffortForModel, effortLabels, type Effort } from "./composer-options";
import type { ProviderInput } from "./model-connection";
import { maximumTemperature, modelIdPattern, type ProviderModel } from "./provider-models";

export function ProviderModelEditor({ draft, change, canTest, test }: {
  draft: ProviderInput; change: (patch: ProviderInput) => void; canTest: boolean; test: (id: string) => void;
}) {
  const [input, setInput] = useState("");
  const [editing, setEditing] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState("");
  const protocol = draft.protocol === "openai-chat" ? "openai-completions" : draft.protocol ?? "openai-completions";
  const models = [...new Set([draft.modelId ?? "", ...(draft.models ?? [])])].filter(id => modelIdPattern.test(id));
  const options = draft.modelOptions ?? [];
  const rows = models.filter(id => `${id} ${options.find(row => row.id === id)?.label ?? ""}`.toLowerCase().includes(filter.trim().toLowerCase()));

  function add() {
    const id = input.trim();
    if (!modelIdPattern.test(id)) { setError("请输入有效的模型 ID"); return; }
    change({ models: [...new Set([...models, id])], ...(draft.modelId ? {} : { modelId: id }) });
    setError("");
    setInput("");
    setFilter("");
    setEditing(id);
  }

  function edit(id: string, patch: Partial<ProviderModel>) {
    change({ modelOptions: [...options.filter(row => row.id !== id), { ...options.find(row => row.id === id), id, ...patch }] });
  }

  return (
    <details className="provider-model-editor">
      <summary>已配置模型 · {models.length}</summary>
      <div className="provider-model-toolbar">
        <input aria-label="添加模型 ID" placeholder="输入模型 ID" value={input} onChange={e => { setInput(e.target.value); setError(""); }}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); add(); } }} />
        <button type="button" disabled={!input.trim()} onClick={add}>添加模型</button>
      </div>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {models.length > 4 && <input aria-label="筛选已配置模型" placeholder="搜索已配置模型" value={filter} onChange={e => setFilter(e.target.value)} />}
      {!rows.length && <small>{models.length ? "没有匹配的模型" : "可手动添加模型，或从服务获取。"}</small>}
      {rows.map(id => {
        const selected = draft.modelId === id;
        const option = options.find(row => row.id === id);
        const levels = availableEfforts(protocol, id);
        return (
          <div className="provider-model-row" key={id}>
            <div className="provider-model-row-head">
              <div><strong>{option?.label || id}</strong>{option?.label && <small>{id}</small>}</div>
              {selected ? <small>默认模型</small> : <button type="button" onClick={() => change({ modelId: id })}>设为默认</button>}
              <button type="button" aria-expanded={editing === id} onClick={() => setEditing(editing === id ? "" : id)}>参数</button>
              <button type="button" disabled={!canTest} onClick={() => test(id)}>检查连接</button>
              <button type="button" disabled={selected} aria-label={`移除模型 ${id}`} title={selected ? "请先选择其他默认模型" : undefined}
                onClick={() => change({ models: models.filter(value => value !== id), modelOptions: options.filter(value => value.id !== id) })}>移除</button>
            </div>
            {editing === id && (
              <div className="provider-fields provider-model-parameters">
                <label>显示名称<input maxLength={80} value={option?.label ?? ""} placeholder={id} onChange={e => edit(id, { label: e.target.value })} /></label>
                <label>上下文窗口<input type="number" min={1024} step={1} value={option?.contextWindow ?? ""} placeholder={String(draft.contextWindow ?? "沿用供应商设置")}
                  onChange={e => edit(id, { contextWindow: e.target.value ? e.target.valueAsNumber : undefined })} /></label>
                <label>最大输出<input type="number" min={1} step={1} value={option?.maxTokens ?? ""} placeholder={String(draft.maxTokens ?? "沿用供应商设置")}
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
    </details>
  );
}
