import type { ProxyMode } from "./network";
import {connectionJSON,parseConnectionJSON} from "./provider-json";
import { PresetPicker, PresetMark, presetName, type Preset } from "./preset-picker";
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
import type {
  Protocol,
  ProviderInput,
  ProviderState,
  PublicProvider,
} from "./model-connection";
const labels: Record<Protocol, string> = {
  "openai-completions": "OpenAI Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
  "google-generative-ai": "Gemini",
};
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
  const [jsonText,editJSON] = useState<string>();
  const [jsonError,setJSONError] = useState("");
  const [step,setStep] = useState<"list"|"pick"|"form"|"verify">("list");
  const [baseline,setBaseline] = useState("");
  const [discard,setDiscard] = useState<null|{go:()=>void}>(null);
  const [confirmDelete,setConfirmDelete] = useState<PublicProvider>();
  const [providerQuery, setProviderQuery] = useState("");
  const [providerTests, setProviderTests] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [audioStatus, setAudioStatus] = useState<{ enabled: boolean; verified: boolean; mode: "native-audio" | "fact-only"; message?: string }>();
  const [verifyingAudio, setVerifyingAudio] = useState(false);
  function leave(go:()=>void) {
    if(busy)return;
    if(draft && (JSON.stringify(draft)!==baseline || jsonText!==undefined && jsonText!==connectionJSON(draft))){setDiscard({go});return}
    go();
  }
  function selectTemplate(p:Preset) {
    const next={...p,id:draft?.id,preset:p.id};
    form(next);setStep("form");
  }
  const [tab, setTab] = useState<SettingsTab>("models");
  const [settingsOpen, setSettingsOpen] = useState(false);
  function showSettings(section: SettingsTab = "models") {
    document.querySelector<HTMLElement>(".model-panel:popover-open")?.hidePopover();
    form();setStep("list");setDiscard(null);setConfirmDelete(undefined);
    setProviderQuery("");
    setTab(section);
    setSettingsOpen(true);
    dialog.current?.showModal();
  }
  const dialog = useRef<HTMLDialogElement>(null),
    [state, setState] = useState<ProviderState>(),
    [draft, edit] = useState<ProviderInput>(),
    [busy, lock] = useState(false),
    [message, report] = useState(""),
    [models, setModels] = useState<string[]>([]),
    [query, search] = useState(""),
    [visible, show] = useState(false);

  const api = window.desktop.providers,
    active = state?.providers.find((p) => p.id === state.activeProviderId);
  const provider = pick
    ? state?.providers.find((p) => p.id === pick.providerId)
    : active;
  const modelId = pick?.modelId ?? provider?.modelId;
  useImperativeHandle(settingsRef, () => ({ open: showSettings, setup() {
    showSettings();
    if (provider) open(provider, modelId);
    else setStep("pick");
  }}));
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
          message: result.ok ? "真实音频听辨验证通过，可按需开启独立听感笔记。" : result.message,
        });
      } else {
        setAudioStatus({ enabled: false, verified: false, mode: "fact-only", message: result.message });
      }
    } catch {
      setAudioStatus({ enabled: false, verified: false, mode: "fact-only", message: "音频听辨验证失败，已保持纯事实模式。" });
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
      const text = [r.status, r.message, r.latencyMs + " ms"].filter(x => x !== undefined).join(" · ");
      if (typeof p === "string") setProviderTests(tests => ({ ...tests, [p]: { ok: r.ok, text } }));
      else report(text);
    });
  }
  function importEnv(action: "modelFile" | "modelWW") {
    return run(async () => {
      if (await window.desktop.modelSettings(id, action)) {
        form();
        receive(await api.list(id));
      }
    });
  }
  function open(p: PublicProvider, selectedModel = p.modelId) {
    setStep("form");
    form({
      id: p.id,
      name: p.name,
      notes:p.notes,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      modelId: selectedModel,
      contextWindow: p.contextWindow,
      maxTokens: p.maxTokens,
      preset: p.preset,
      models: p.models,
      modelOptions: p.modelOptions,
    });
  }
  const proxyMode = draft?.proxy?.mode ?? state?.proxyMode ?? "system";
  const canSave = jsonText === undefined && draft?.name?.trim() && draft.modelId?.trim() && draft.baseUrl?.trim();
  function save(andTest: boolean) {
    if (!draft?.modelId) return;
    const target = { providerId: draft.id ?? crypto.randomUUID(), modelId: draft.modelId, effort: "auto", useModelDefault: true } as const;
    return run(async () => {
      receive(await api.save(id, { ...draft, id: target.providerId }));
      form();
      setStep("list");
      if (andTest) {
        if (!archived) choose(target);
        receive(await api.list(id, archived ? pick ?? null : target));
        report("已保存，正在测试连接…");
        const result = await api.test(id, target.providerId);
        receive(await api.list(id));
        report([result.status, result.message, result.latencyMs + " ms"].filter(x => x !== undefined).join(" · "));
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
        choose={choose} manage={() => showSettings()} discover={providerId => api.fetchModels(id, providerId)}/>}
      {createPortal(
        <dialog ref={dialog} className={"model-settings"+(tab==="models"&&step!=="list"?" provider-page":"")} aria-label="设置" onClose={event => { if (!event.currentTarget.open) setSettingsOpen(false); }}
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
            {tab==="models" && step!=="list" && <button type="button"
              disabled={busy || jsonText !== undefined}
              aria-label={step==="verify" ? "返回配置连接" : step==="form" && !draft?.id ? "返回选择预设" : "返回供应商列表"}
              onClick={() => {
                if (step === "verify") { report(""); setStep("form"); return; }
                leave(() => { form(); setStep(step==="form" && !draft?.id ? "pick" : "list"); });
              }}><Icon name="back"/></button>}
            <h2>{tab==="models"&&step!=="list"?(draft?.id?"编辑供应商":"添加新供应商"):"设置"}</h2>
            <button className="settings-close" aria-label="关闭模型设置" onClick={()=>leave(()=>dialog.current?.close())}>×</button>
          </header>
          <nav className="settings-sections" aria-label="设置分类">
            {(Object.keys(tabLabels) as SettingsTab[]).map(key=> <button key={key} aria-pressed={tab===key} onClick={()=>leave(()=>{form();setStep("list");setTab(key)})}>{tabLabels[key]}</button>)}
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
              <div className="provider-body" key={step}>
              {step==="pick" ? <><div className="wizard-heading"><small>步骤 1 / 3</small><h3>选择供应商预设</h3></div><PresetPicker choose={selectTemplate}/></> : !draft ? (
                <>
                  <div className="settings-page-title">
                    <div><h3>模型供应商</h3><p>{provider && modelId ? `此对话使用 ${provider.name} · ${modelId}` : "为当前对话选择模型，或设置新对话的默认连接。"}</p></div>
                    <button className="settings-primary" onClick={()=>{form();setStep("pick")}}>添加提供商</button>
                  </div>
                  <p className="model-guidance-banner">
                    <strong>模型选型建议：</strong>深度完整编曲与复杂多轨创作优先推荐 <code>gpt-6.3-astra</code>（乐句连贯与织体设计更强）；日常局部改轨、混音微调可选 <code>sol</code> 系列以获得更快响应。
                  </p>
                  {provider && modelId && (
                    <section className="audio-capability-card" aria-label="原生音频能力状态">
                      <div className="audio-capability-head">
                        <div>
                          <strong>原生音频直听（独立无工具）</strong>
                          <small>
                            {audioStatus?.mode === "native-audio"
                              ? "已通过真实听辨验证 · 可用于参考曲短片段与成品听审（单次授权、MP3 / 紧凑 WAV）"
                              : audioStatus?.enabled
                                ? "尚未通过听辨验证 · 测试只发送合成音，MP3 遇 413/415 可重试紧凑 WAV，最多 2 次、累计 ≤2 MiB"
                                : "当前端点未开启原生音频 · 自动使用本地 AMT 纯事实模式"}
                          </small>
                        </div>
                        <button type="button" disabled={busy || verifyingAudio} onClick={() => void verifyNativeAudio()}>
                          {verifyingAudio ? "正在听辨验证…" : "测试音频听辨"}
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
                    <button onClick={() => importEnv("modelFile")}>导入 .env</button>
                    <button onClick={() => importEnv("modelWW")}>导入 ww</button>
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
                            {current && <span>此对话</span>}
                            {isDefault && <span>新对话默认</span>}
                          </div>
                          <small>{p.verifiedModel === p.modelId && "已验证 · "}{labels[p.protocol]} · {p.envFile ? ".env 凭据" : p.hasApiKey ? "已保存密钥" : "未配置密钥"}</small>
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
                              {providerTests[p.id].ok ? "连接可用" : "测试失败"} · {providerTests[p.id].text}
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
                              <button onClick={() => void test(p.id)}>测试连接</button>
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
                  <div className="wizard-heading"><small>步骤 {step==="form" ? 2 : 3} / 3</small>
                    <h3>{step==="form" ? "配置连接" : "选择模型并测试连接"}</h3>
                  </div>
                  {step==="form" ? <>
                  <div className="chosen-preset"><PresetMark id={draft.preset}/><div><small>供应商预设</small><strong>{presetName(PROVIDER_PRESETS.find(p=>p.id===draft.preset)??PROVIDER_PRESETS[PROVIDER_PRESETS.length-1])}</strong></div>
                    {!draft.id && <button onClick={()=>leave(()=>{form();setStep("pick")})}>更换预设</button>}</div>
                  <fieldset className="connection-inputs" disabled={jsonText!==undefined}><div className="provider-fields">
                  <label>
                    名称
                    <input
                      value={draft.name ?? ""}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </label>
                  <label>备注<input maxLength={240} placeholder="例如：工作账号" value={draft.notes??""} onChange={e=>patch({notes:e.target.value})}/></label></div>
                  <div className="provider-fields connection-address">
                  <label>
                    协议
                    <select
                      value={draft.protocol}
                      onChange={(e) =>
                        patch({ protocol: e.target.value as Protocol })
                      }
                    >
                      {Object.entries(labels).map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Base URL
                    <input
                      value={draft.baseUrl ?? ""}
                      onChange={(e) => patch({ baseUrl: e.target.value })}
                    />
                  </label>
                  </div>
                  <div className="inline-control"><label>
                    API Key
                    <input
                      autoComplete="off"
                      type={visible ? "text" : "password"}
                      placeholder={draft.id?"留空以保留同源凭据":"输入密钥（本地服务可留空）"}
                      value={draft.apiKey ?? ""}
                      onChange={(e) =>
                        patch({ apiKey: e.target.value || undefined })
                      }
                    />
                  </label>
                  <button aria-pressed={visible} onClick={() => show(!visible)}>
                    {visible ? "隐藏" : "显示"}密钥
                  </button></div>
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
                  <small>保存后，所有模型的聊天、音频听辨和音源下载都使用此设置。跟随环境变量时遵循 NO_PROXY。</small>
                  </fieldset>
                  </> : <>
                  <p>从服务获取模型或手动填写 ID。测试会发送一条简短请求，可能消耗额度。</p>
                  <fieldset className="connection-inputs" disabled={jsonText!==undefined}>
                  <div className="inline-control"><label>
                    Model ID
                    <input
                      value={draft.modelId ?? ""}
                      onChange={(e) => patch({ modelId: e.target.value })}
                    />
                  </label>
                    <button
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
                  {jsonText === undefined && <ProviderModelEditor draft={draft} change={patch} test={modelId => void test({ ...draft, modelId })} />}
                  <details className="provider-advanced"><summary>高级设置</summary><fieldset disabled={jsonText!==undefined} className="provider-fields">                  <label>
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
                  </>}
                </>
              )}
              </div>
              {draft && <footer className="provider-footer">
                {step === "form" ? <>
                  <button onClick={()=>leave(()=>{form();setStep("list")})}>取消</button>
                  <button className="settings-primary" disabled={!draft.name?.trim() || !draft.baseUrl?.trim() ||
                    (proxyMode === "manual" && state?.proxyMode !== "manual" && !draft.proxy?.url?.trim())}
                    onClick={() => { report(""); setStep("verify"); }}>下一步</button>
                </> : <>
                  <button disabled={jsonText !== undefined} onClick={() => { report(""); setStep("form"); }}>上一步</button>
                  <button className="test-provider" disabled={!canSave} onClick={()=>test(draft)}>测试连接</button>
                  <button disabled={!canSave} onClick={() => save(false)}>仅保存</button>
                  <button className="settings-primary" disabled={!canSave} onClick={() => save(true)}>保存并测试</button>
                </>}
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
