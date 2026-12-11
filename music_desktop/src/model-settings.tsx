import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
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
}: {
  id: string;
  onChanged: (ready: boolean) => void;
  settingsRef?: Ref<{ open: () => void }>;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    [state, setState] = useState<ProviderState>(),
    [draft, edit] = useState<ProviderInput>(),
    [busy, lock] = useState(false),
    [message, report] = useState(""),
    [models, setModels] = useState<string[]>([]),
    [query, search] = useState(""),
    [visible, show] = useState(false);
  useImperativeHandle(settingsRef, () => ({ open: () => dialog.current?.showModal() }), []);
  const api = window.desktop.providers,
    active = state?.providers.find((p) => p.id === state.activeProviderId);
  function receive(s: ProviderState) {
    setState(s);
    onChanged(!!s.activeProviderId);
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
    edit(p);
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
    form({
      id: p.id,
      name: p.name,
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
      <button
        type="button"
        className="model-trigger"
        title="模型设置"
        onClick={() => dialog.current?.showModal()}
      >
        <i className={"status-dot " + (active ? "ready" : "")} />
        {active ? active.name + " · " + active.modelId : "配置模型"}
      </button>
      {createPortal(
        <dialog
          ref={dialog}
          className="model-settings"
          aria-label="模型设置"
          onClose={() => form()}
        >
          <header>
            <h2>模型设置</h2>
            <button
              aria-label="关闭模型设置"
              onClick={() => dialog.current?.close()}
            >
              ×
            </button>
          </header>
          <fieldset disabled={busy}>
            {!draft ? (
              <>
                <button
                  onClick={() =>
                    form({
                      ...PROVIDER_PRESETS[0],
                      id: undefined,
                      preset: "openai",
                    })
                  }
                >
                  添加提供商
                </button>
                {state?.providers.map((p) => (
                  <section className="provider-card" key={p.id}>
                    <strong>
                      {p.id === active?.id ? "● " : ""}
                      {p.name}
                    </strong>{" "}
                    <small>{labels[p.protocol]}</small>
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
                    <div>
                      <button
                        disabled={p.id === active?.id}
                        onClick={() =>
                          run(async () => receive(await api.activate(id, p.id)))
                        }
                      >
                        启用
                      </button>
                      <button onClick={() => test(p.id)}>测试</button>
                      <button onClick={() => open(p)}>编辑</button>
                      <button
                        onClick={() =>
                          run(async () => receive(await api.delete(id, p.id)))
                        }
                      >
                        删除
                      </button>
                    </div>
                  </section>
                ))}
              </>
            ) : (
              <>
                <div className="chips">
                  {PROVIDER_PRESETS.map((p) => (
                    <button
                      key={p.id}
                      aria-pressed={draft.preset === p.id}
                      onClick={() => form({ ...p, id: draft.id, preset: p.id })}
                    >
                      {p.id === "custom"
                        ? "自定义"
                        : p.id === "google"
                          ? "Gemini"
                          : p.name}
                    </button>
                  ))}
                </div>
                <label>
                  名称
                  <input
                    value={draft.name ?? ""}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                </label>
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
                <label>
                  API Key
                  <input
                    autoComplete="off"
                    type={visible ? "text" : "password"}
                    placeholder="同源编辑可留空保留密钥"
                    value={draft.apiKey ?? ""}
                    onChange={(e) =>
                      patch({ apiKey: e.target.value || undefined })
                    }
                  />
                </label>
                <button onClick={() => show(!visible)}>
                  {visible ? "隐藏" : "显示"}密钥
                </button>
                <label>
                  Model ID
                  <input
                    value={draft.modelId ?? ""}
                    onChange={(e) => patch({ modelId: e.target.value })}
                  />
                </label>
                <label>
                  上下文窗口（tokens）
                  <input type="number" min={1024} step={1} placeholder="自动"
                    value={draft.contextWindow ?? ""}
                    onChange={(e) => patch({ contextWindow: e.target.value ? e.target.valueAsNumber : null })}
                  />
                </label>
                <label>
                  最大输出（tokens）
                  <input type="number" min={1} step={1} placeholder="自动"
                    value={draft.maxTokens ?? ""}
                    onChange={(e) => patch({ maxTokens: e.target.value ? e.target.valueAsNumber : null })}
                  />
                </label>
                <div>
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
                  <button onClick={() => test(draft)}>测试连接</button>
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
                <div>
                  <button
                    onClick={() =>
                      run(async () => {
                        receive(await api.save(id, draft));
                        form();
                      })
                    }
                  >
                    保存
                  </button>
                  <button onClick={() => form()}>返回</button>
                </div>
              </>
            )}
            <div>
              <button onClick={() => importEnv("modelFile")}>导入 .env</button>
              <button onClick={() => importEnv("modelWW")}>导入 ww</button>
            </div>
          </fieldset>
          <output>{message}</output>
        </dialog>,
        document.body,
      )}
    </>
  );
}
