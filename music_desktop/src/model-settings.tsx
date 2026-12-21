import type { ProxyMode } from "./network";
import { connectionJSON, parseConnectionJSON } from "./provider-json";
import { Icon } from "./ui-icon";
import { ModelPopover } from "./model-popover";
import { ProviderModelEditor } from "./provider-model-editor";
import { defaultEffortForModel, type ModelPick } from "./composer-options";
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
import type { Protocol, ProviderInput, ProviderState, PublicProvider } from "./model-connection";
import type { RequestOutput } from "./context-manager";
import type { SyncState } from "./sync-types";

const labels: Record<Protocol, string> = {
  "openai-completions": "OpenAI Chat",
  "openai-responses": "Responses",
  "anthropic-messages": "Anthropic",
  "google-generative-ai": "Gemini",
};

const DEFAULT_CONTEXT_WINDOW = 128000;

const blankDraft = (): ProviderInput => ({
  preset: "custom",
  name: "",
  notes: "",
  baseUrl: "",
  protocol: "openai-completions",
  modelId: "",
  contextWindow: DEFAULT_CONTEXT_WINDOW,
});

function providerMonogram(name: string) {
  const clean = name.trim();
  return (clean ? [...clean][0] : "M").toUpperCase();
}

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
  const [telemetryEnabled, setTelemetryEnabled] = useState<boolean>();
  const [telemetrySaving, setTelemetrySaving] = useState(false);
  const [telemetryError, setTelemetryError] = useState("");
  const [state, setState] = useState<ProviderState>();
  const [draft, edit] = useState<ProviderInput>();
  const [busy, lock] = useState(false);
  const [message, report] = useState("");
  const [models, setModels] = useState<string[]>([]);
  const [visible, show] = useState(false);
  const [requestOutput, setRequestOutput] = useState<RequestOutput>();

  const api = window.desktop.providers;
  useEffect(() => {
    if (!settingsOpen || tab !== "general" || telemetryEnabled !== undefined) return;
    let current = true;
    setTelemetryError("");
    void window.desktop.getTelemetryEnabled().then(enabled => {
      if (current) setTelemetryEnabled(enabled);
    }).catch(() => {
      if (current) setTelemetryError("暂时无法读取匿名诊断设置。");
    });
    return () => { current = false; };
  }, [settingsOpen, tab, telemetryEnabled]);

  async function updateTelemetry(enabled: boolean) {
    setTelemetrySaving(true);
    setTelemetryError("");
    try {
      setTelemetryEnabled(await window.desktop.setTelemetryEnabled(enabled));
    } catch {
      const current = await window.desktop.getTelemetryEnabled().catch(() => undefined);
      setTelemetryEnabled(current);
      setTelemetryError("匿名诊断设置未能保存。");
    } finally {
      setTelemetrySaving(false);
    }
  }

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
  function showSettings(section: SettingsTab = "models", setup = false) {
    document.querySelector<HTMLElement>(".model-panel:popover-open")?.hidePopover();
    if (setup && provider) open(provider);
    else form(setup ? blankDraft() : undefined);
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
  const configuredMaxTokens = options?.maxTokens ?? provider?.maxTokens;
  const currentRequestOutput = requestOutput && requestOutput.providerId === provider?.id &&
    requestOutput.modelId === modelId && requestOutput.protocol === provider?.protocol &&
    requestOutput.configGeneration === state?.configGeneration ? requestOutput : undefined;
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
  useEffect(() => {
    if (!settingsOpen || tab !== "models") return;
    let live = true;
    let receivedUpdate = false;
    function update(sync: SyncState & { contextUsage?: { requestOutput?: RequestOutput } }) {
      setRequestOutput(sync.contextUsage?.requestOutput);
    }
    const unsubscribe = window.desktop.onSyncState((taskId, sync) => {
      if (taskId !== id) return;
      receivedUpdate = true;
      update(sync);
    });
    void window.desktop.syncState(id).then(sync => {
      if (live && !receivedUpdate) update(sync);
    }).catch(() => {});
    return () => { live = false; unsubscribe(); };
  }, [id, settingsOpen, tab]);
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
    editJSON(undefined);
    setJSONError("");
    edit(p);
    setBaseline(JSON.stringify(p) ?? "");
    setModels([]);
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
      notes: p.notes,
      protocol: p.protocol,
      baseUrl: p.baseUrl,
      modelId: p.modelId,
      contextWindow: p.contextWindow,
      maxTokens: p.maxTokens,
      preset: p.preset ?? "custom",
      models: p.models,
      modelOptions: p.modelOptions,
    });
  }
  const proxyMode = draft?.proxy?.mode ?? state?.proxyMode ?? "system";
  const proxyAddressRequired = proxyMode === "manual" && state?.proxyMode !== "manual" && !draft?.proxy?.url?.trim();
  const canSave = jsonText === undefined && !!draft?.name?.trim() && !!draft.modelId?.trim() &&
    !!draft.baseUrl?.trim() && !proxyAddressRequired;
  function save() {
    if (!draft?.modelId?.trim()) return;
    const isEdit = Boolean(draft.id);
    const targetId = draft.id ?? crypto.randomUUID();
    return run(async () => {
      const next = await api.save(id, { ...draft, id: targetId });
      receive(next);
      form();
      report(isEdit ? "已保存供应商配置" : "已添加供应商");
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
          onCancel={e => {
            e.preventDefault();
            if (discard) { setDiscard(null); return; }
            if (confirmDelete) { setConfirmDelete(undefined); return; }
            const menu = e.currentTarget.querySelector<HTMLDetailsElement>(".provider-actions[open]");
            if (menu) { menu.open = false; menu.querySelector("summary")?.focus(); return; }
            leave(() => dialog.current?.close());
          }}>
          <header>
            {tab === "models" && draft && <button type="button" disabled={busy} aria-label="返回供应商列表"
              onClick={() => leave(() => form())}><Icon name="back" /></button>}
            <h2>{tab === "models" && draft ? (draft.id ? "编辑供应商" : "添加供应商") : "设置"}</h2>
            <button className="settings-close" aria-label="关闭模型设置" onClick={() => leave(() => dialog.current?.close())}>×</button>
          </header>
          <nav className="settings-sections" aria-label="设置分类">
            {(Object.keys(tabLabels) as SettingsTab[]).map(key => <button key={key} aria-pressed={tab === key} onClick={() => leave(() => { form(); setTab(key); })}>{tabLabels[key]}</button>)}
          </nav>
          {tab !== "models" ? (
            settingsOpen && <ResourceSettings
              key={tab + id}
              tab={tab}
              id={id}
              telemetryEnabled={telemetryEnabled}
              telemetrySaving={telemetrySaving}
              telemetryError={telemetryError}
              updateTelemetry={updateTelemetry}
              {...prefs}
            />
          ) : (
            <fieldset disabled={busy} className="provider-pane">
              <div className="provider-body" key={draft ? draft.id ?? "new-provider" : "provider-list"}>
              {!draft ? (
                <>
                  <div className="settings-page-title">
                    <div>
                      <h3>模型供应商</h3>
                      <p>{provider && modelId ? `当前使用 · ${provider.name} · ${modelId}` : "配置模型接口，填写地址与密钥即可开始对话。"}</p>
                    </div>
                    <button className="settings-primary" onClick={() => form(blankDraft())}>添加供应商</button>
                  </div>
                  <div className="provider-tools">
                    <label className="settings-search">
                      <Icon name="search" size={15} />
                      <input aria-label="搜索模型供应商" placeholder="按名称、模型或地址搜索" value={providerQuery} onChange={event => setProviderQuery(event.target.value)} />
                    </label>
                    <button onClick={importEnv}>导入本地配置</button>
                  </div>
                  {state?.providers.length === 0 && <p className="empty-providers">点击右上角「添加供应商」，或导入本地配置文件。</p>}
                  {!!state?.providers.length && !listedProviders?.length && <p className="empty-providers">没有匹配的供应商。</p>}
                  {listedProviders?.map(p => {
                    const current = p.id === provider?.id;
                    const isDefault = p.id === active?.id;
                    const selectedDefaultModel = current && modelId === p.modelId;
                    let host = p.baseUrl;
                    try { host = new URL(p.baseUrl).host; } catch {}
                    return (
                      <section className="provider-card" data-current={current} key={p.id}>
                        <span className="provider-monogram" aria-hidden="true">{providerMonogram(p.name)}</span>
                        <div className="provider-card-info">
                          <div className="settings-card-title">
                            <strong>{p.name}</strong>
                            {selectedDefaultModel && <span>当前对话</span>}
                            {current && !selectedDefaultModel && <span>当前 · {modelId}</span>}
                            {isDefault && <span>新对话默认</span>}
                          </div>
                          <p>
                            {host} · {p.modelId} · {p.envFile ? "本地配置" : p.hasApiKey ? "已保存密钥" : "无密钥"}
                          </p>
                          {p.notes && <p className="provider-note">{p.notes}</p>}
                          {providerTests[p.id] && (
                            <small role="status" className={providerTests[p.id].ok ? "provider-test-ok" : "settings-error"}>
                              {providerTests[p.id].ok ? "连接可用" : "连接失败"} · {providerTests[p.id].text}
                            </small>
                          )}
                        </div>
                        <div className="provider-card-actions">
                          {!archived && (
                            <button className={selectedDefaultModel ? undefined : "settings-primary"} disabled={selectedDefaultModel}
                              onClick={() => { choose({ providerId: p.id, modelId: p.modelId, effort: "auto", useModelDefault: true }); report(`此对话已切换到 ${p.name} · ${p.modelId}`); }}>
                              {selectedDefaultModel ? "使用中" : current ? "使用默认模型" : "用于此对话"}
                            </button>
                          )}
                          <details className="provider-actions">
                            <summary aria-label={p.name + " 更多操作"} title="更多操作"><Icon name="more" size={16} /></summary>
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
                  {provider && modelId && (
                    <section className="model-output-card" aria-label="模型输出状态">
                      <div className="audio-capability-head">
                        <div>
                          <strong>模型输出上限</strong>
                          <small>用户配置上限 · {configuredMaxTokens === undefined ?
                            `自动${currentRequestOutput ? `（推断 ${currentRequestOutput.modelMaxTokens} tokens）` : ""}` : `${configuredMaxTokens} tokens`}</small>
                          <small role="status">本次请求实际发送上限 · {currentRequestOutput?.sent ?
                            currentRequestOutput.sent.maxTokens === undefined ? "服务默认" : `${currentRequestOutput.sent.maxTokens} tokens` : "暂无发送记录"}</small>
                        </div>
                      </div>
                    </section>
                  )}
                  {provider && modelId && (
                    <section className="audio-capability-card" aria-label="音频检测状态">
                      <div className="audio-capability-head">
                        <div>
                          <strong>音频听审能力</strong>
                          <small>
                            {!audioStatus
                              ? "正在查看当前模型音频支持…"
                              : audioStatus.mode === "native-audio"
                                ? "已就绪，可使用听感笔记和听审。"
                                : audioStatus.enabled
                                  ? "如需让模型直接听音，点击右侧完成一次检测。"
                                  : "当前模型未开启直接听音，默认使用本地音频分析。"}
                          </small>
                        </div>
                        <button type="button" disabled={busy || verifyingAudio} onClick={() => void verifyNativeAudio()}>
                          {verifyingAudio ? "检测中…" : "检测音频连接"}
                        </button>
                      </div>
                      {audioStatus?.message && (
                        <small role="status" className={audioStatus.mode === "native-audio" ? "provider-test-ok" : "settings-error"}>
                          {audioStatus.message}
                        </small>
                      )}
                    </section>
                  )}
                </>
              ) : (
                <>
                  <fieldset className="connection-inputs" disabled={jsonText !== undefined}>
                    <div className="provider-fields">
                      <label>
                        <span>名称 <em className="req-mark" aria-hidden="true">*</em></span>
                        <input
                          aria-label="供应商名称"
                          placeholder="例如：OpenAI / 中转站 / 本地 Ollama"
                          value={draft.name ?? ""}
                          onChange={e => patch({ name: e.target.value })}
                        />
                      </label>
                      <label>
                        <span>备注</span>
                        <input
                          maxLength={240}
                          placeholder="例如：主力账号（可选）"
                          value={draft.notes ?? ""}
                          onChange={e => patch({ notes: e.target.value })}
                        />
                      </label>
                    </div>

                    <div className="inline-control">
                      <label>
                        <span>API Key</span>
                        <input
                          aria-label="API Key"
                          autoComplete="off"
                          type={visible ? "text" : "password"}
                          placeholder={draft.id ? "留空保持当前密钥" : "sk-...（本地服务可留空）"}
                          value={draft.apiKey ?? ""}
                          onChange={e => patch({ apiKey: e.target.value || undefined })}
                        />
                      </label>
                      <button type="button" aria-pressed={visible} onClick={() => show(!visible)}>
                        {visible ? "隐藏" : "显示"}密钥
                      </button>
                    </div>

                    <div className="provider-endpoint-block">
                      <div className="provider-field-head">
                        <span className="provider-field-title">
                          API 请求地址 <em className="req-mark" aria-hidden="true">*</em>
                        </span>
                        <button
                          type="button"
                          className="provider-inline-action test-provider"
                          disabled={!canSave}
                          title="发送一条轻量请求验证地址与密钥是否可用"
                          onClick={() => void test(draft)}
                        >
                          <Icon name="bolt" size={13} />
                          测试连接
                        </button>
                      </div>
                      <div className="provider-fields connection-address">
                        <label>
                          <span className="sr-only">接口协议</span>
                          <select
                            aria-label="接口协议"
                            value={draft.protocol ?? "openai-completions"}
                            onChange={e => patch({ protocol: e.target.value as Protocol })}
                          >
                            {Object.entries(labels).map(([value, label]) => (
                              <option key={value} value={value}>{label}</option>
                            ))}
                          </select>
                        </label>
                        <label>
                          <span className="sr-only">Base URL</span>
                          <input
                            aria-label="Base URL"
                            type="url"
                            spellCheck={false}
                            placeholder="https://your-api-endpoint.com/v1"
                            value={draft.baseUrl ?? ""}
                            onChange={e => patch({ baseUrl: e.target.value })}
                          />
                        </label>
                      </div>
                    </div>

                    <ProviderModelEditor
                      draft={draft}
                      change={patch}
                      canFetch={Boolean(draft.baseUrl?.trim()) && !proxyAddressRequired}
                      onFetch={() =>
                        void run(async () => {
                          const r = await api.fetchModels(id, draft);
                          setModels(r.models);
                          report(r.message ?? (r.models.length ? `已获取 ${r.models.length} 个模型` : "服务未返回模型列表"));
                        })
                      }
                      fetchedModels={models}
                      onClearFetched={() => setModels([])}
                    />

                    <label>
                      <span>默认模型 <em className="req-mark" aria-hidden="true">*</em></span>
                      <input
                        aria-label="Model ID"
                        spellCheck={false}
                        placeholder="例如：gpt-5.4 / claude-sonnet-4-5 / deepseek-chat"
                        value={draft.modelId ?? ""}
                        onChange={e => patch({ modelId: e.target.value })}
                      />
                    </label>

                    <div className="provider-fields">
                      <label>
                        <span>上下文窗口（tokens）</span>
                        <input
                          type="number"
                          min={1024}
                          step={1024}
                          placeholder="自动（按模型能力）"
                          value={draft.contextWindow ?? ""}
                          onChange={e =>
                            patch({
                              contextWindow: e.target.value
                                ? e.target.valueAsNumber
                                : null,
                            })
                          }
                        />
                      </label>
                      <label>
                        <span>用户配置上限（tokens）</span>
                        <input
                          type="number"
                          min={1}
                          placeholder="自动（未知模型默认 8192）"
                          value={draft.maxTokens ?? ""}
                          onChange={e =>
                            patch({
                              maxTokens: e.target.value
                                ? e.target.valueAsNumber
                                : null,
                            })
                          }
                        />
                      </label>
                    </div>
                    <small className="provider-empty-hint">留空时按模型能力推断。发送上限会随请求的上下文余量收紧，可在模型输出状态中查看。</small>
                  </fieldset>

                  <details className="provider-advanced">
                    <summary>高级设置（代理 / JSON）</summary>
                    <fieldset className="connection-inputs" disabled={jsonText !== undefined}>
                      <div className="provider-fields">
                        <label>
                          <span>全局代理</span>
                          <select aria-label="全局代理" value={proxyMode}
                            onChange={e => patch({ proxy: { mode: e.target.value as ProxyMode } })}>
                            <option value="system">跟随环境变量</option>
                            <option value="direct">直连</option>
                            <option value="manual">手动设置</option>
                          </select>
                        </label>
                        {proxyMode === "manual" && (
                          <label>
                            <span>代理地址</span>
                            <input type="password" autoComplete="off" value={draft.proxy?.url ?? ""}
                              placeholder={state?.proxyMode === "manual" ? "留空保留已保存的代理" : "http://主机:端口"}
                              onChange={e => patch({ proxy: { mode: "manual", url: e.target.value } })} />
                          </label>
                        )}
                      </div>
                      <small className="provider-empty-hint">全局代理保存后适用于所有模型连接与音源下载。</small>
                    </fieldset>
                    <div className="config-json">
                      {jsonText === undefined ? (
                        <button type="button" onClick={() => { editJSON(connectionJSON(draft)); setJSONError(""); }}>编辑连接 JSON</button>
                      ) : (
                        <>
                          <label>连接配置 JSON<textarea aria-label="连接配置 JSON" spellCheck={false} rows={8} value={jsonText} onChange={e => { editJSON(e.target.value); setJSONError(""); }} /></label>
                          <small>只编辑连接参数，密钥单独保存在 API Key 栏。</small>
                          {jsonError && <p role="alert">{jsonError}</p>}
                          <div>
                            <button type="button" onClick={() => {
                              try {
                                const next = parseConnectionJSON(jsonText);
                                const sameOrigin = new URL(next.baseUrl!).origin === new URL(draft.baseUrl || next.baseUrl!).origin;
                                patch({ ...next, ...(!sameOrigin ? { apiKey: undefined } : {}) });
                                editJSON(undefined);
                                setModels([]);
                              } catch (e) {
                                setJSONError(e instanceof SyntaxError ? "JSON 格式无效" : String((e as Error).message));
                              }
                            }}>应用配置</button>
                            <button type="button" onClick={() => { editJSON(undefined); setJSONError(""); }}>取消编辑 JSON</button>
                          </div>
                        </>
                      )}
                    </div>
                  </details>
                </>
              )}
              </div>
              {draft && (
                <footer className="provider-footer">
                  {proxyAddressRequired && <small className="provider-footer-hint" role="status">请在高级设置中填写代理地址。</small>}
                  <button type="button" onClick={() => leave(() => form())}>取消</button>
                  <button type="button" className="settings-primary" disabled={!canSave} onClick={() => void save()}>
                    {draft.id ? "保存" : "添加"}
                  </button>
                </footer>
              )}
            </fieldset>
          )}
          <output role="status">{message}</output>
          {(discard || confirmDelete) && <GuardDialog title={discard ? "有未保存的修改" : "删除供应商？"} detail={discard ? "离开后，本次填写的连接信息会被丢弃。" : "删除「" + confirmDelete!.name + "」后，使用它的对话需要重新选择模型。"}
            cancelLabel={discard ? "继续编辑" : "取消"} actionLabel={discard ? "放弃修改并离开" : "确认删除"} cancel={() => { setDiscard(null); setConfirmDelete(undefined); }}
            accept={() => { if (discard) { const go = discard.go; setDiscard(null); go(); } else if (confirmDelete) { const p = confirmDelete; setConfirmDelete(undefined); void run(async () => receive(await api.delete(id, p.id))); } }} />}
        </dialog>,
        document.body,
      )}
    </>
  );
}

function GuardDialog({ title, detail, cancelLabel, actionLabel, cancel, accept }: { title: string; detail: string; cancelLabel: string; actionLabel: string; cancel: () => void; accept: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} className="settings-guard" aria-label={title} onCancel={e => { e.preventDefault(); e.stopPropagation(); cancel(); }}><h3>{title}</h3><p>{detail}</p><footer><button autoFocus onClick={cancel}>{cancelLabel}</button><button onClick={accept}>{actionLabel}</button></footer></dialog>;
}
