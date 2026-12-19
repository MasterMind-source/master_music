import type { ProxyMode } from "./network";
import { connectionJSON, parseConnectionJSON } from "./provider-json";
import { PresetMark, presetName, type Preset } from "./preset-picker";
import { Icon } from "./ui-icon";
import { ModelPopover } from "./model-popover";
import { ProviderModelEditor } from "./provider-model-editor";
import { defaultEffortForModel, modelRoleHint, type ModelPick } from "./composer-options";
import {
  ResourceSettings,
  tabLabels,
  type PreferencesProps,
  type SettingsTab,
} from "./resource-settings";
import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { createPortal } from "react-dom";
import { PROVIDER_PRESETS } from "./provider-presets";
import type { Protocol, ProviderInput, ProviderState, PublicProvider } from "./model-connection";

const labels: Record<Protocol, string> = {
  "openai-completions": "OpenAI Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
  "google-generative-ai": "Gemini",
};
const customPreset = PROVIDER_PRESETS.find(preset => preset.id === "custom")!;
const presetDraft = (preset: Preset): ProviderInput => ({
  preset: preset.id,
  name: presetName(preset),
  baseUrl: preset.baseUrl,
  protocol: preset.protocol,
  modelId: preset.modelId,
});

export function ModelSettings({
  id,
  onChanged,
  settingsRef,
  pick,
  choose,
  effective,
  prefs,
  archived,
}: {
  id: string;
  pick?: ModelPick;
  choose: (p: ModelPick) => void;
  effective: (p?: ModelPick) => void;
  prefs: PreferencesProps;
  archived: boolean;
  onChanged: (ready: boolean, verified: boolean) => void;
  settingsRef?: Ref<{ open: (tab?: SettingsTab) => void; setup: () => void }>;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [jsonText, editJSON] = useState<string>();
  const [jsonError, setJSONError] = useState("");
  const [baseline, setBaseline] = useState("");
  const [discard, setDiscard] = useState<null | { go: () => void }>(null);
  const [confirmDelete, setConfirmDelete] = useState<PublicProvider>();
  const [providerQuery, setProviderQuery] = useState("");
  const [providerTests, setProviderTests] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [audioStatus, setAudioStatus] = useState<{ enabled: boolean; verified: boolean; mode: "native-audio" | "fact-only"; message?: string }>();
  const [verifyingAudio, setVerifyingAudio] = useState(false);
  const [tab, setTab] = useState<SettingsTab>("models");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [state, setState] = useState<ProviderState>();
  const [draft, edit] = useState<ProviderInput>();
  const [busy, lock] = useState(false);
  const [message, report] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [query, search] = useState("");
  const [visible, show] = useState(false);

  const api = window.desktop.providers;
  const active = state?.providers.find(p => p.id === state.activeProviderId);
  const provider = pick ? state?.providers.find(p => p.id === pick.providerId) : active;
  const modelId = pick?.modelId ?? provider?.modelId;
  function leave(go: () => void) {
    if (busy) return;
    if (draft && (JSON.stringify(draft) !== baseline || jsonText !== undefined && jsonText !== connectionJSON(draft))) {
      setDiscard({ go });
      return;
    }
    go();
  }
  function selectTemplate(preset: Preset) {
    if (!draft || draft.preset === preset.id) return;
    const baseUrl = draft.baseUrl ?? "";
    const sameOrigin = URL.canParse(baseUrl) && URL.canParse(preset.baseUrl) &&
      new URL(baseUrl).origin === new URL(preset.baseUrl).origin;
    patch({ ...presetDraft(preset), apiKey: sameOrigin ? draft.apiKey : undefined });
    search("");
  }
  function showSettings(section: SettingsTab = "models", setup = false) {
    document.querySelector<HTMLElement>(".model-panel:popover-open")?.hidePopover();
    if (setup && provider) open(provider);
    else form(setup ? presetDraft(customPreset) : undefined);
    setDiscard(null);
    setConfirmDelete(undefined);
    setProviderQuery("");
    setTab(section);
    setSettingsOpen(true);
    dialog.current?.showModal();
  }
  useImperativeHandle(settingsRef, () => ({ open: showSettings, setup: () => showSettings("models", true) }));
  const useModelDefault = pick?.useModelDefault ?? !pick;
  const options = provider?.modelOptions?.find(option => option.id === modelId);
  const effort = useModelDefault && provider && modelId
    ? defaultEffortForModel(provider.protocol, modelId, options?.defaultEffort) : pick?.effort ?? "auto";
  const providerWords = providerQuery.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const listedProviders = state?.providers.filter(p => {
    const fields = [p.name, p.baseUrl, p.modelId, p.notes, labels[p.protocol], ...(p.models ?? []),
      ...(p.modelOptions?.map(option => option.label) ?? [])].join(" ").toLowerCase();
    return providerWords.every(word => fields.includes(word));
  }).sort((a, b) => Number(b.id === provider?.id) - Number(a.id === provider?.id) ||
    Number(b.id === active?.id) - Number(a.id === active?.id));
  useEffect(() => {
    const selected =
      provider && modelId
        ? { providerId: provider.id, modelId, effort, useModelDefault }
        : undefined;
    effective(selected);
    onChanged(!!selected, !!selected && provider?.verifiedModel === modelId);
  }, [provider, modelId, effort, useModelDefault, id]);
  useEffect(() => {
    if (!settingsOpen || tab !== "models" || !provider || !modelId) return;
    let live = true;
    const currentPick: ModelPick = { providerId: provider.id, modelId, effort, useModelDefault };
    void window.desktop.audioCapabilityStatus(id, currentPick).then(result => {
      if (!live) return;
      if ("ok" in result) {
        setAudioStatus({ enabled: false, verified: false, mode: "fact-only", message: result.message });
      } else {
        setAudioStatus({ enabled: result.enabled, verified: result.verified, mode: result.mode });
      }
    }).catch(() => {
      if (live) setAudioStatus({ enabled: false, verified: false, mode: "fact-only" });
    });
    return () => { live = false; };
  }, [settingsOpen, tab, provider?.id, modelId, effort, useModelDefault, id, state]);
  async function verifyNativeAudio() {
    if (!provider || !modelId || verifyingAudio) return;
    setVerifyingAudio(true);
    try {
      const currentPick: ModelPick = { providerId: provider.id, modelId, effort, useModelDefault };
      const result = await window.desktop.verifyAudioEndpoint(id, currentPick);
      if ("status" in result) {
        setAudioStatus({
          enabled: result.status.enabled,
          verified: result.status.verified,
          mode: result.status.mode,
          message: result.ok ? "音频检测通过，可以使用听感笔记和听审。" : result.message,
        });
      } else {
        setAudioStatus({ enabled: false, verified: false, mode: "fact-only", message: result.message });
      }
    } catch {
      setAudioStatus({ enabled: false, verified: false, mode: "fact-only", message: "音频检测未完成，请检查模型连接后重试。" });
    } finally {
      setVerifyingAudio(false);
    }
  }
  function receive(s: ProviderState) {
    setState(previous => previous && previous.configGeneration > s.configGeneration ? previous : s);
  }
  useEffect(() => {
    setProviderTests({});
    setAudioStatus(undefined);
  }, [state?.configGeneration]);
  useEffect(() => api.onGeneration(generation => {
    setState(previous => !previous || previous.configGeneration >= generation ? previous : {
      ...previous, configGeneration: generation,
      providers: previous.providers.map(p => ({ ...p, verifiedModel: undefined })),
    });
    report("");
  }), [id]);
  function refresh() {
    return api.list(id, pick ?? null).then(receive);
  }
  // Mounting a different task is navigation. Only an explicit change to
  // the mounted task's selection should invalidate other tasks' grants.
  const mounted = useRef(false);
  useEffect(() => {
    let live = true;
    const selection = mounted.current ? pick ?? null : undefined;
    mounted.current = true;
    api
      .list(id, selection)
      .then((s) => {
        if (live) receive(s);
      })
      .catch((e) => {
        if (live) report(String(e));
      });
    return () => {
      live = false;
    };
  }, [id, pick?.providerId, pick?.modelId]);
  function form(p?: ProviderInput) {
    editJSON(undefined);setJSONError("");edit(p);setBaseline(JSON.stringify(p)??"");
    setModels([]);
    search("");
    show(false);
    report("");
  }
  function patch(p: ProviderInput) {
    if ("baseUrl" in p || "protocol" in p || "apiKey" in p || "proxy" in p) setModels([]);
    report("");
    edit(previous => ({ ...previous, ...p }));
  }
  async function run(fn: () => Promise<void>) {
    lock(true);
    report("");
    try {
      await fn();
    } catch (e) {
      report(String(e));
    } finally {
      lock(false);
    }
  }
  function test(p: string | ProviderInput) {
    return run(async () => {
      const r = await api.test(id, p);
      await refresh();
      const text = r.message || (r.ok ? "连接成功" : "请检查连接设置后重试。");
      if (typeof p === "string") setProviderTests(tests => ({ ...tests, [p]: { ok: r.ok, text } }));
      else report(text);
    });
  }
  function importEnv() {
    return run(async () => {
      if (await window.desktop.modelSettings(id, "modelFile")) {
        form();
        receive(await api.list(id));
      }
    });
  }
  function open(p: PublicProvider) {
    form({
      id: p.id,
      name: p.name,
      notes:p.notes,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      modelId: p.modelId,
      contextWindow: p.contextWindow,
      maxTokens: p.maxTokens,
      preset: p.preset,
      models: p.models,
      modelOptions: p.modelOptions,
    });
  }
  const proxyMode = draft?.proxy?.mode ?? state?.proxyMode ?? "system";
  const proxyAddressRequired = proxyMode === "manual" && state?.proxyMode !== "manual" && !draft?.proxy?.url?.trim();
  const canSave = jsonText === undefined && draft?.name?.trim() && draft.modelId?.trim() &&
    draft.baseUrl?.trim() && !proxyAddressRequired;
  function save(andTest: boolean) {
    if (!draft?.modelId) return;
    const target = { providerId: draft.id ?? crypto.randomUUID(), modelId: draft.modelId, effort: "auto", useModelDefault: true } as const;
    return run(async () => {
      receive(await api.save(id, { ...draft, id: target.providerId }));
      form();
      if (andTest) {
        if (!archived) choose(target);
        receive(await api.list(id, archived ? pick ?? null : target));
        report("已保存，正在检查连接…");
        const result = await api.test(id, target.providerId);
        receive(await api.list(id));
        report(result.message || (result.ok ? "连接成功" : "请检查连接设置后重试。"));
      }
    });
  }
  function setDefault(target: PublicProvider) {
    return run(async () => {
      const next = await api.activate(id, target.id);
      if (!pick && provider && modelId && !archived)
        choose({ providerId: provider.id, modelId, effort, useModelDefault });
      receive(next);
      report(`新对话默认使用 ${target.name} · ${target.modelId}`);
    });
  }
  return (
    <>
      {!archived && <ModelPopover configGeneration={state?.configGeneration} providers={state?.providers ?? []} provider={provider} modelId={modelId} effort={effort} useModelDefault={useModelDefault}
        choose={choose} manage={() => showSettings("models", !state?.providers.length)} discover={providerId => api.fetchModels(id, providerId)}/>}
      {createPortal(
        <dialog ref={dialog} className={tab === "models" && draft ? "model-settings provider-page" : "model-settings"} aria-label="设置" onClose={event => { if (!event.currentTarget.open) setSettingsOpen(false); }}
          onPointerDown={e => {
            for (const menu of e.currentTarget.querySelectorAll<HTMLDetailsElement>(".provider-actions[open]")) {
              if (e.target instanceof Node && !menu.contains(e.target)) menu.open = false;
            }
          }}
          onCancel={e=>{
            e.preventDefault();
            if(discard){setDiscard(null);return}
            if(confirmDelete){setConfirmDelete(undefined);return}
            const menu = e.currentTarget.querySelector<HTMLDetailsElement>(".provider-actions[open]");
            if (menu) { menu.open = false; menu.querySelector("summary")?.focus(); return; }
            leave(()=>dialog.current?.close());
          }}>
          <header>
            {tab === "models" && draft && <button type="button" disabled={busy} aria-label="返回供应商列表"
              onClick={() => leave(() => form())}><Icon name="back"/></button>}
            <h2>{tab === "models" && draft ? (draft.id ? "编辑供应商" : "添加供应商") : "设置"}</h2>
            <button className="settings-close" aria-label="关闭模型设置" onClick={()=>leave(()=>dialog.current?.close())}>×</button>
          </header>
          <nav className="settings-sections" aria-label="设置分类">
            {(Object.keys(tabLabels) as SettingsTab[]).map(key=> <button key={key} aria-pressed={tab===key} onClick={()=>leave(()=>{form();setTab(key)})}>{tabLabels[key]}</button>)}
          </nav>
          {tab !== "models" ? (
            settingsOpen && <ResourceSettings
              key={tab + id}
              tab={tab}
              id={id}
              {...prefs}
            />
          ) : (
            <fieldset disabled={busy} className="provider-pane">
              <div className="provider-body" key={draft ? draft.id ?? "new-provider" : "provider-list"}>
              {!draft ? (
                <>
                  <div className="settings-page-title">
                    <div><h3>模型供应商</h3><p>{provider && modelId ? `当前对话模型 · ${provider.name} · ${modelId}` : "为当前对话选择模型，或设置新对话的默认连接。"}</p></div>
                    <button className="settings-primary" onClick={() => form(presetDraft(customPreset))}>添加供应商</button>
                  </div>
                  {provider && modelId && (
                    <section className="audio-capability-card" aria-label="音频检测状态">
                      <div className="audio-capability-head">
                        <div>
                          <strong>音频检测</strong>
                          <small>
                            {!audioStatus
                              ? "正在查看当前模型的音频支持…"
                              : audioStatus.mode === "native-audio"
                              ? "已就绪。授权后可分析参考曲片段或试听你的作品。"
                              : audioStatus.enabled
                                ? "检测仅发送一小段合成音。"
                                : "当前连接的直接听音功能尚未开启，可继续使用本地音频分析。"}
                          </small>
                        </div>
                        <button type="button" disabled={busy || verifyingAudio} onClick={() => void verifyNativeAudio()}>
                          {verifyingAudio ? "正在检测…" : "检测音频连接"}
                        </button>
                      </div>
                      {audioStatus?.message && (
                        <small role="status" className={audioStatus.mode === "native-audio" ? "provider-test-ok" : "settings-error"}>
                          {audioStatus.message}
                        </small>
                      )}
                    </section>
                  )}
                  <div className="provider-tools">
                    <label className="settings-search">
                      <Icon name="search" size={15} />
                      <input aria-label="搜索模型供应商" placeholder="按名称、模型或地址搜索" value={providerQuery} onChange={event => setProviderQuery(event.target.value)} />
                    </label>
                    <button onClick={importEnv}>导入本地配置</button>
                  </div>
                  {state?.providers.length === 0 && <p className="empty-providers">添加供应商，或从本地配置导入。</p>}
                  {!!state?.providers.length && !listedProviders?.length && <p className="empty-providers">没有匹配的供应商。</p>}
                  {listedProviders?.map(p => {
                    const current = p.id === provider?.id;
                    const isDefault = p.id === active?.id;
                    const selectedDefaultModel = current && modelId === p.modelId;
                    return (
                      <section className="provider-card" data-current={current} key={p.id}>
                        <PresetMark id={p.preset}/>
                        <div className="provider-card-info">
                          <div className="settings-card-title">
                            <strong>{p.name}</strong>
                            {selectedDefaultModel && <span>当前对话模型</span>}
                            {current && !selectedDefaultModel && <span>当前对话 · {modelId}</span>}
                            {isDefault && <span>新对话默认模型</span>}
                          </div>
                          <small>{p.verifiedModel === p.modelId && "已验证 · "}{p.envFile ? "使用本地配置" : p.hasApiKey ? "已保存密钥" : "未配置密钥"}</small>
                          <p>
                            {new URL(p.baseUrl).host} · {p.modelId}
                            {(() => {
                              const hint = modelRoleHint(p.modelId);
                              return hint ? (
                                <em
                                  className={hint.recommended ? "model-role-badge model-role-recommended" : "model-role-badge"}
                                  title={hint.detail}
                                >
                                  {hint.badge}
                                </em>
                              ) : null;
                            })()}
                          </p>
                          {p.notes && <p className="provider-note">{p.notes}</p>}
                          {providerTests[p.id] && (
                            <small role="status" className={providerTests[p.id].ok ? "provider-test-ok" : "settings-error"}>
                              {providerTests[p.id].ok ? "连接可用" : "连接未通过检查"} · {providerTests[p.id].text}
                            </small>
                          )}
                        </div>
                        <div className="provider-card-actions">
                          {!archived && (
                            <button className={selectedDefaultModel ? undefined : "settings-primary"} disabled={selectedDefaultModel}
                              onClick={() => { choose({ providerId: p.id, modelId: p.modelId, effort: "auto", useModelDefault: true }); report(`此对话已切换到 ${p.name} · ${p.modelId}`); }}>
                              {selectedDefaultModel ? "使用中" : current ? "使用此供应商默认模型" : "用于此对话"}
                            </button>
                          )}
                          <details className="provider-actions">
                            <summary aria-label={p.name + " 更多操作"} title="更多操作"><Icon name="more" size={16}/></summary>
                            <div onClick={event => { event.currentTarget.closest("details")!.open = false; }}>
                              <button disabled={isDefault} onClick={() => void setDefault(p)}>设为新对话默认</button>
                              <button onClick={() => void test(p.id)}>检查连接</button>
                              <button onClick={() => open(p)}>编辑供应商</button>
                              <button className="settings-danger" onClick={() => setConfirmDelete(p)}>删除供应商</button>
                            </div>
                          </details>
                        </div>
                      </section>
                    );
                  })}
                </>
              ) : (
                <>
                  <div>
                    <small>供应商预设</small>
                    <div className="skill-filter-row" role="group" aria-label="供应商预设">
                      {PROVIDER_PRESETS.map(preset => (
                        <button key={preset.id} type="button" className="skill-filter-chip"
                          aria-pressed={draft.preset === preset.id} disabled={jsonText !== undefined}
                          onClick={() => selectTemplate(preset)}>
                          {presetName(preset)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <fieldset className="connection-inputs" disabled={jsonText !== undefined}>
                    <label>供应商名称
                      <input value={draft.name ?? ""} onChange={e => patch({ name: e.target.value })} />
                    </label>
                    <div className="inline-control"><label>
                      API Key
                      <input
                        autoComplete="off"
                        type={visible ? "text" : "password"}
                        placeholder={draft.id ? "同一服务可留空" : "本地服务可留空"}
                        value={draft.apiKey ?? ""}
                        onChange={(e) =>
                          patch({ apiKey: e.target.value || undefined })
                        }
                      />
                    </label>
                    <button aria-pressed={visible} onClick={() => show(!visible)}>
                      {visible ? "隐藏" : "显示"}密钥
                    </button></div>
                    <label>Base URL
                      <input type="url" spellCheck={false} value={draft.baseUrl ?? ""}
                        onChange={e => patch({ baseUrl: e.target.value })} />
                    </label>
                    <div className="inline-control">
                      <label>Model ID
                        <input spellCheck={false} value={draft.modelId ?? ""}
                          onChange={e => patch({ modelId: e.target.value })} />
                      </label>
                      <button
                        disabled={!draft.baseUrl?.trim() || proxyAddressRequired}
                        onClick={() =>
                          run(async () => {
                            const r = await api.fetchModels(id, draft);
                            setModels(r.models);
                            search("");
                            report(r.message ?? "");
                          })
                        }
                      >
                        获取模型
                      </button>
                    </div>
                    {!!models.length && (
                      <>
                        <input
                          aria-label="搜索模型"
                          value={query}
                          onChange={(e) => search(e.target.value)}
                        />
                        <div className="model-results">
                          {models
                            .filter((m) =>
                              m.toLowerCase().includes(query.toLowerCase()),
                            )
                            .map((m) => (
                              <button
                                key={m}
                                onClick={() => {
                                  patch({ modelId: m, models: [...new Set([...(draft.models ?? []), ...models])] });
                                  setModels([]);
                                }}
                              >
                                {m}
                              </button>
                            ))}
                        </div>
                        <button type="button" onClick={() => {
                          patch({ models: [...new Set([...(draft.models ?? []), ...models])] });
                          setModels([]);
                        }}>添加全部发现的模型</button>
                      </>
                    )}
                  </fieldset>
                  <details className="provider-advanced">
                    <summary>高级设置</summary>
                    <fieldset className="connection-inputs" disabled={jsonText !== undefined}>
                      <div className="provider-fields">
                        <label>接口协议
                          <select value={draft.protocol} onChange={e => patch({ protocol: e.target.value as Protocol })}>
                            {Object.entries(labels).map(([value, label]) => (
                              <option key={value} value={value}>{label}</option>
                            ))}
                          </select>
                        </label>
                        <label>备注
                          <input maxLength={240} value={draft.notes ?? ""} onChange={e => patch({ notes: e.target.value })} />
                        </label>
                      </div>
                      <div className="provider-fields">
                        <label>全局代理
                          <select aria-label="全局代理" value={proxyMode}
                            onChange={e => patch({ proxy: { mode: e.target.value as ProxyMode } })}>
                            <option value="system">跟随环境变量</option>
                            <option value="direct">直连</option>
                            <option value="manual">手动设置</option>
                          </select>
                        </label>
                        {proxyMode === "manual" && <label>代理地址
                          <input type="password" autoComplete="off" value={draft.proxy?.url ?? ""}
                            placeholder={state?.proxyMode === "manual" ? "留空保留已保存的代理" : "http://主机:端口"}
                            onChange={e => patch({ proxy: { mode: "manual", url: e.target.value } })} />
                        </label>}
                      </div>
                      <small>全局代理保存后适用于所有模型连接和音源下载。</small>
                      <div className="provider-fields">
                      <label>
                        上下文窗口（tokens）
                        <input
                          type="number"
                          min={1024}
                          step={1}
                          placeholder="自动"
                          value={draft.contextWindow ?? ""}
                          onChange={(e) =>
                            patch({
                              contextWindow: e.target.value
                                ? e.target.valueAsNumber
                                : null,
                            })
                          }
                        />
                      </label>
                      <label>
                        最大输出（tokens）
                        <input
                          type="number"
                          min={1}
                          step={1}
                          placeholder="自动"
                          value={draft.maxTokens ?? ""}
                          onChange={(e) =>
                            patch({
                              maxTokens: e.target.value
                                ? e.target.valueAsNumber
                                : null,
                            })
                          }
                        />
                      </label>
                      </div>
                      <ProviderModelEditor draft={draft} change={patch} canTest={!!canSave} test={modelId => void test({ ...draft, modelId })} />
                  </fieldset>
                  <div className="config-json">
                    {jsonText===undefined?<button type="button" onClick={()=>{editJSON(connectionJSON(draft));setJSONError("")}}>编辑连接 JSON</button>:<>
                      <label>连接配置 JSON<textarea aria-label="连接配置 JSON" spellCheck={false} rows={8} value={jsonText} onChange={e=>{editJSON(e.target.value);setJSONError("")}}/></label>
                      <small>只编辑连接参数，密钥单独保存在 API Key 栏。</small>
                      {jsonError&&<p role="alert">{jsonError}</p>}
                      <div><button onClick={()=>{try{const next=parseConnectionJSON(jsonText);
                        const sameOrigin=new URL(next.baseUrl!).origin===new URL(draft.baseUrl||next.baseUrl!).origin;
                        patch({...next,...(!sameOrigin?{apiKey:undefined}:{})});editJSON(undefined);setModels([])
                      }catch(e){setJSONError(e instanceof SyntaxError?"JSON 格式无效":String((e as Error).message))}}}>应用配置</button>
                      <button onClick={()=>{editJSON(undefined);setJSONError("")}}>取消编辑 JSON</button></div>
                    </>}
                  </div></details>
                </>
              )}
              </div>
              {draft && <footer className="provider-footer">
                {proxyAddressRequired && <small role="status">请在高级设置中填写代理地址。</small>}
                <button onClick={() => leave(() => form())}>取消</button>
                <button className="test-provider" disabled={!canSave}
                  title="会发送一条简短请求，可能消耗额度" onClick={() => test(draft)}>检查连接</button>
                <button disabled={!canSave} onClick={() => save(false)}>仅保存</button>
                <button className="settings-primary" disabled={!canSave}
                  title={archived ? undefined : "保存后用于当前对话"} onClick={() => save(true)}>保存并检查</button>
              </footer>}
            </fieldset>
          )}
          <output role="status">{message}</output>
          {(discard || confirmDelete) && <GuardDialog title={discard?"有未保存的修改":"删除供应商？"} detail={discard?"离开后，本次填写的连接信息会被丢弃。":"删除「"+confirmDelete!.name+"」后，使用它的对话需要重新选择模型。"}
            cancelLabel={discard?"继续编辑":"取消"} actionLabel={discard?"放弃修改并离开":"确认删除"} cancel={()=>{setDiscard(null);setConfirmDelete(undefined)}}
            accept={()=>{if(discard){const go=discard.go;setDiscard(null);go()}else if(confirmDelete){const p=confirmDelete;setConfirmDelete(undefined);void run(async()=>receive(await api.delete(id,p.id)))}}}/>}
        </dialog>,
        document.body,
      )}
    </>
  );
}

function GuardDialog({title,detail,cancelLabel,actionLabel,cancel,accept}:{title:string;detail:string;cancelLabel:string;actionLabel:string;cancel:()=>void;accept:()=>void}){
 const ref=useRef<HTMLDialogElement>(null); useEffect(()=>{ref.current?.showModal()},[]);
 return <dialog ref={ref} className="settings-guard" aria-label={title} onCancel={e=>{e.preventDefault();e.stopPropagation();cancel()}}><h3>{title}</h3><p>{detail}</p><footer><button autoFocus onClick={cancel}>{cancelLabel}</button><button onClick={accept}>{actionLabel}</button></footer></dialog>
}
