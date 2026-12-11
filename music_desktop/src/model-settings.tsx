import {connectionJSON,parseConnectionJSON} from "./provider-json";
import { PresetPicker, PresetMark, presetName, type Preset } from "./preset-picker";
import { Icon } from "./ui-icon";
import { ModelPopover } from "./model-popover";
import type { ModelPick } from "./composer-options";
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
  onChanged: (ready: boolean) => void;
  settingsRef?: Ref<{ open: (tab?: SettingsTab) => void }>;
}) {
  const [jsonText,editJSON] = useState<string>();
  const [jsonError,setJSONError] = useState("");
  const [step,setStep] = useState<"list"|"pick"|"form">("list");
  const [baseline,setBaseline] = useState("");
  const [discard,setDiscard] = useState<null|{go:()=>void}>(null);
  const [confirmDelete,setConfirmDelete] = useState<PublicProvider>();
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
  function showSettings(section: SettingsTab = "models") {
    document.querySelector<HTMLElement>(".model-panel:popover-open")?.hidePopover();
    form();setStep("list");setDiscard(null);setConfirmDelete(undefined);
    setTab(section);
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
  useImperativeHandle(settingsRef, () => ({ open: showSettings }), []);
  const api = window.desktop.providers,
    active = state?.providers.find((p) => p.id === state.activeProviderId);
  const provider = pick
    ? state?.providers.find((p) => p.id === pick.providerId)
    : active;
  const modelId = pick?.modelId ?? provider?.modelId;
  const effort = pick?.effort ?? "auto";
  useEffect(() => {
    const selected =
      provider && modelId
        ? { providerId: provider.id, modelId, effort }
        : undefined;
    effective(selected);
    onChanged(!!selected);
  }, [provider, modelId, effort, id]);
  function receive(s: ProviderState) {
    setState(s);
  }
  useEffect(() => {
    let live = true;
    api
      .list(id)
      .then((s) => {
        if (live) receive(s);
      })
      .catch((e) => {
        if (live) report(String(e));
      });
    return () => {
      live = false;
    };
  }, [id]);
  function form(p?: ProviderInput) {
    editJSON(undefined);setJSONError("");edit(p);setBaseline(JSON.stringify(p)??"");
    setModels([]);
    search("");
    show(false);
    report("");
  }
  function patch(p: ProviderInput) {
    edit({ ...draft, ...p });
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
      report(
        [r.status, r.message, r.latencyMs + " ms"]
          .filter((x) => x !== undefined)
          .join(" · "),
      );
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
  function open(p: PublicProvider) {
    setStep("form");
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
    });
  }
  return (
    <>
      {!archived && <ModelPopover providers={state?.providers ?? []} provider={provider} modelId={modelId} effort={effort}
        choose={choose} manage={() => showSettings()} discover={providerId => api.fetchModels(id, providerId)}/>}
      {createPortal(
        <dialog ref={dialog} className={"model-settings"+(tab==="models"&&step!=="list"?" provider-page":"")} aria-label="设置"
          onCancel={e=>{e.preventDefault();if(discard){setDiscard(null);return}if(confirmDelete){setConfirmDelete(undefined);return}leave(()=>dialog.current?.close())}}>
          <header>
            {tab==="models" && step!=="list" && <button type="button" aria-label={step==="form"&&!draft?.id?"返回选择预设":"返回供应商列表"} onClick={()=>leave(()=>{const next=step==="form"&&!draft?.id?"pick":"list";form();setStep(next)})}><Icon name="back"/></button>}
            <h2>{tab==="models"&&step!=="list"?(draft?.id?"编辑供应商":"添加新供应商"):"设置"}</h2>
            <button className="settings-close" aria-label="关闭模型设置" onClick={()=>leave(()=>dialog.current?.close())}>×</button>
          </header>
          {!(tab==="models" && step!=="list") && <div className="settings-sections" aria-label="设置分类">
            {(Object.keys(tabLabels) as SettingsTab[]).map(key=> <button key={key} aria-pressed={tab===key} onClick={()=>{form();setStep("list");setTab(key)}}>{tabLabels[key]}</button>)}
          </div>}
          {tab !== "models" ? (
            <ResourceSettings
              key={tab + id}
              tab={tab}
              id={id}
              {...prefs}
              browse={() => {
                dialog.current?.close();
                prefs.browse();
              }}
            />
          ) : (
            <fieldset disabled={busy} className="provider-body">
              {step==="pick" ? <><div className="wizard-heading"><small>步骤 1 / 2</small><h3>选择供应商预设</h3></div><PresetPicker choose={selectTemplate}/></> : !draft ? (
                <>
                  <div className="provider-list-heading"><div><h3>模型供应商</h3><small>管理连接和默认模型</small></div><button className="cc-primary" onClick={()=>{form();setStep("pick")}}>添加提供商</button></div>
                  {!state?.providers.length && <p className="empty-providers">还没有连接。添加供应商，或从本地配置导入。</p>}
                  {state?.providers.map((p) => (
                    <section className="provider-card" key={p.id}><PresetMark id={p.preset}/>
                      <strong>
                        {p.name}
                      </strong>{" "}
                      <small>{labels[p.protocol]}{p.id===active?.id ? " · 默认连接" : ""}</small>
                      <p>
                        {new URL(p.baseUrl).host} · {p.modelId}
                      </p>
                      <small>
                        {p.envFile
                          ? ".env 凭据"
                          : p.hasApiKey
                            ? "已保存密钥"
                            : "未配置密钥"}
                      </small>
                      {p.notes && <p className="provider-note">{p.notes}</p>}<div>
                        <button
                          disabled={p.id === active?.id}
                          onClick={() =>
                            run(async () =>
                              receive(await api.activate(id, p.id)),
                            )
                          }
                        >
                          启用
                        </button>
                        <button onClick={() => test(p.id)}>测试</button>
                        <button onClick={() => open(p)}>编辑</button>
                        <button
                          onClick={()=>setConfirmDelete(p)}
                        >
                          删除
                        </button>
                      </div>
                    </section>
                  ))}
                </>
              ) : (
                <>
                  <div className="wizard-heading"><small>{draft.id?"供应商设置":"步骤 2 / 2"}</small><h3>配置连接</h3></div>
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
                                patch({ modelId: m, models });
                                setModels([]);
                              }}
                            >
                              {m}
                            </button>
                          ))}
                      </div>
                    </>
                  )}
                  </fieldset><details className="provider-advanced"><summary>高级设置</summary><fieldset disabled={jsonText!==undefined} className="provider-fields">                  <label>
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
                  <div className="provider-footer"><button className="test-provider" disabled={jsonText!==undefined} onClick={()=>test(draft)}>测试连接</button>
                    <button onClick={()=>{form();setStep("list")}}>取消</button>
                    <button className="cc-primary" disabled={jsonText!==undefined || !draft.name?.trim() || !draft.modelId?.trim() || !draft.baseUrl?.trim()}
                      onClick={() =>
                        run(async () => {
                          receive(await api.save(id, draft));setStep("list");
                          form();
                        })
                      }
                    >
                      {draft.id?"保存修改":"添加供应商"}
                    </button>
                  </div>
                </>
              )}
              {step==="list" && <div className="provider-import">
                <button onClick={() => importEnv("modelFile")}>
                  导入 .env
                </button>
                <button onClick={() => importEnv("modelWW")}>导入 ww</button>
              </div>}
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
