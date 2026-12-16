import { ProxyConfigError, connectionFetch, proxyFor, proxySettings, resolvePolicy, type ProxySettings, type ProxyMode } from "./network";
import { availableEfforts, defaultEffortForModel, type ModelPick } from "./composer-options";
import { randomUUID, createHash } from "node:crypto";
import { mkdir, readFile, writeFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { parseEnv } from "node:util";
import { checkedProviderModels, modelIdPattern, tokenOverride, type ProviderModel } from "./provider-models";

export type ModelInfo = { source: string; modelId: string };
export type Protocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";
type Selection = { file?: string; modelId?: string; environment?: boolean };
export type ProviderInput = {
  proxy?: ProxySettings;
  id?: string;
  name?: string;
  preset?: string;
  notes?: string;
  protocol?: Protocol | "openai-chat";
  baseUrl?: string;
  modelId?: string;
  models?: string[];
  modelOptions?: ProviderModel[];
  audioInput?: boolean;
  contextWindow?: number | null;
  maxTokens?: number | null;
  apiKey?: string;
};
type Provider = {
  id: string;
  name: string;
  preset?: string;
  notes?: string;
  protocol: Protocol;
  baseUrl: string;
  modelId: string;
  models: string[];
  modelOptions?: ProviderModel[];
  audioInput?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  apiKey?: string;
  envFile?: string;
  updatedAt: string;
  environment?: boolean;
};
export type PublicProvider = Omit<
  Provider,
  "apiKey" | "updatedAt" | "environment"
> & { hasApiKey: boolean; source: string; verifiedModel?: string };
export type ProviderState = {
  configGeneration: number;
  proxyMode: ProxyMode;
  activeProviderId: string | null;
  providers: PublicProvider[];
};
type Store = { proxy?: ProxySettings; activeProviderId: string | null; providers: Provider[] };

import { modelAudioInput } from "./audio-capability";
import { PROVIDER_PRESETS, wwPreset } from "./provider-presets";
export { PROVIDER_PRESETS };
function model(value: unknown): string {
  if (typeof value !== "string" || !modelIdPattern.test(value))
    throw Error("请输入有效的模型 ID");
  return value;
}
function protocol(value: unknown): Protocol {
  switch (value) {
    case undefined:
    case "openai-chat":
    case "openai-completions":
      return "openai-completions";
    case "openai-responses":
    case "anthropic-messages":
    case "google-generative-ai":
      return value;
    default:
      throw Error("未知的模型协议");
  }
}
function endpoint(value: unknown) {
  let url: URL;
  try {
    url = new URL(String(value));
  } catch {
    throw Error("模型地址无效");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(
      url.protocol === "https:" ||
      (url.protocol === "http:" &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    )
  )
    throw Error("模型地址须为 HTTPS 或本机 HTTP 地址");
  return url.href.replace(/\/+$/, "");
}
function source(p: Provider) {
  return p.envFile
    ? path.basename(p.envFile, ".env")
    : p.environment
      ? "环境变量"
      : p.name;
}
function info(p: Provider): ModelInfo {
  return { source: source(p), modelId: p.modelId };
}
async function atomic(file: string, value: unknown) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

const writes = new Map<string, Promise<unknown>>();
function serialize<T>(file: string, update: () => Promise<T>): Promise<T> {
  const pending = (writes.get(file) ?? Promise.resolve())
    .catch(() => {})
    .then(update);
  writes.set(file, pending);
  const release = () => {
    if (writes.get(file) === pending) writes.delete(file);
  };
  pending.then(release, release);
  return pending;
}
async function jsonFile<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw Error("无法读取模型设置");
  }
}

export function modelConnection(
  home: string,
  profile: string,
  env = process.env,
  invalidate: (generation: number) => void = () => {},
) {
  const defaultFile = path.resolve(home, "data", "api", "ww.env");
  const preferences = path.resolve(profile, "model-selection.json");
  const storeFile = path.resolve(profile, "model-providers.json");
  async function values(file: string) {
    try {
      return parseEnv(await readFile(file, "utf8"));
    } catch {
      throw Error("无法读取模型连接文件，请在模型设置中选择 .env 文件");
    }
  }
  async function imported(s: Selection): Promise<Provider> {
    const file = s.environment
      ? undefined
      : path.resolve(s.file ?? defaultFile);
    const ww = file === defaultFile;
    const v = file
      ? await values(file)
      : {
          API_BASE_URL: env.MASTER_MUSIC_BASE_URL,
          API_MODEL: env.MASTER_MUSIC_MODEL,
          API_PROTOCOL: env.MASTER_MUSIC_PROTOCOL,
        };
    const modelId = model(s.modelId ?? v.API_MODEL ?? (ww ? wwPreset.modelId : undefined));
    return {
      id: file
        ? ww
          ? "ww"
          : "file-" + createHash("sha256").update(file).digest("hex")
        : "environment",
      name: file ? path.basename(file, ".env") : "环境变量",
      ...(ww ? { preset: "ww" } : {}),
      protocol: protocol(v.API_PROTOCOL),
      baseUrl: endpoint(v.API_BASE_URL),
      modelId,
      models: ww ? [...new Set([modelId, wwPreset.recommendedAudioModel])] : [modelId],
      ...(file ? { envFile: file } : { environment: true }),
      updatedAt: new Date().toISOString(),
    };
  }
  async function store(): Promise<Store> {
    const saved = await jsonFile<Store>(storeFile);
    if (saved) return saved;
    const s =
      (await jsonFile<Selection>(preferences)) ??
      (env.MASTER_MUSIC_BASE_URL && env.MASTER_MUSIC_MODEL
        ? { environment: true }
        : {});
    const active = await imported(s).catch(() => undefined);
    const providers = active ? [active] : [];
    if (s.file || s.environment) {
      const ww = await imported({}).catch(() => undefined);
      if (ww && active?.id !== ww.id) providers.push(ww);
    }
    return { providers, activeProviderId: active?.id ?? null };
  }
  async function key(p: Provider) {
    if (!p.envFile && !p.environment) return p.apiKey;
    const v = p.envFile
      ? await values(p.envFile)
      : {
          API_BASE_URL: env.MASTER_MUSIC_BASE_URL,
          API_KEY: env.MASTER_MUSIC_API_KEY,
        };
    if (new URL(endpoint(v.API_BASE_URL)).origin !== new URL(p.baseUrl).origin)
      throw Error("模型连接文件的服务地址已更改，请重新选择");
    return v.API_KEY;
  }
  // Main owns one session generation. Never persist fingerprints or expose credentials over IPC.
  let configGeneration = 0;
  let fingerprint = "";
  let selected: [string, string] | undefined;
  const verified = new Map<string, string>();
  let lastProbe = 0;
  async function observe(s: Store, pick?: ModelPick | null) {
    const credentials = new Map(await Promise.all(s.providers.map(async p => {
      try { return [p.id, await key(p)] as const; }
      catch { return [p.id, null] as const; }
    })));
    const policy = resolvePolicy(s.proxy, env);
    if (pick !== undefined) selected = pick ? [pick.providerId, model(pick.modelId)] : undefined;
    const active = s.providers.find(p => p.id === s.activeProviderId);
    if (selected && !credentials.has(selected[0])) selected = undefined;
    const next = createHash("sha256").update(JSON.stringify([
      s.activeProviderId, selected ?? [active?.id, active?.modelId], s.proxy?.mode ?? "system", policy,
      s.providers.map(p => [p.id, p.protocol, p.baseUrl, p.modelId, p.models, p.modelOptions,
        p.audioInput, p.contextWindow, p.maxTokens, p.envFile, p.environment,
        credentials.get(p.id) === null ? null : [credentials.get(p.id)]]),
    ])).digest("hex");
    if (next !== fingerprint) {
      fingerprint = next;
      configGeneration++;
      verified.clear();
      invalidate(configGeneration);
    }
    return { policy, credentials };
  }
  function credential(keys: Map<string, string | null | undefined>, id: string) {
    const value = keys.get(id);
    if (value === null) throw Error("无法使用连接文件，请检查服务地址并重新导入。");
    return value;
  }
  async function publicState(s: Store, pick?: ModelPick | null): Promise<ProviderState> {
    const { credentials } = await observe(s, pick);
    return {
      configGeneration,
      proxyMode: s.proxy?.mode ?? "system",
      activeProviderId: s.activeProviderId,
      providers: s.providers.map((p) => ({
          id: p.id,
          name: p.name,
          preset: p.preset,
          ...(p.notes ? {notes:p.notes}:{}),
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          modelId: p.modelId,
          ...(p.contextWindow === undefined ? {} : { contextWindow: p.contextWindow }),
          ...(p.maxTokens === undefined ? {} : { maxTokens: p.maxTokens }),
          models: p.models,
          ...(p.audioInput === undefined ? {} : { audioInput: p.audioInput }),
          ...(p.modelOptions?.length ? { modelOptions: p.modelOptions } : {}),
          source: source(p),
          ...(p.envFile ? { envFile: p.envFile } : {}),
          hasApiKey: Boolean(credentials.get(p.id)),
          verifiedModel: verified.get(p.id),
        })),
    };
  }
  function byId(s: Store, id: unknown) {
    const p = s.providers.find((p) => p.id === id);
    if (!p) throw Error("请在模型设置中选择提供方或 .env 文件");
    return p;
  }
  function draft(s: Store, value: unknown, forModels = false): Provider {
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw Error("提供方设置格式无效");
    const input = value as ProviderInput;
    if (
      input.id !== undefined &&
      (typeof input.id !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/.test(input.id))
    )
      throw Error("提供方 ID 无效");
    if (
      input.preset !== undefined &&
      !PROVIDER_PRESETS.some((p) => p.id === input.preset)
    )
      throw Error("未知的提供方模板");
    const old = input.id
      ? s.providers.find((p) => p.id === input.id)
      : undefined;
    const preset = input.preset ?? old?.preset;
    const template = PROVIDER_PRESETS.find((t) => t.id === preset);
    const baseUrl = endpoint(
      input.baseUrl ?? old?.baseUrl ?? template?.baseUrl,
    );
    const name =
      input.name ?? old?.name ?? template?.name ?? new URL(baseUrl).hostname;
    if (typeof name !== "string" || !name.trim())
      throw Error("请输入提供方名称");
    const notes=input.notes ?? old?.notes;
    if(notes!==undefined && (typeof notes!=="string" || notes.length>240))throw Error("备注最多 240 个字符");
    const selected = input.modelId ?? old?.modelId ?? template?.modelId;
    const modelId = forModels && !selected ? "" : model(selected);
    const sameOrigin =
      old && new URL(baseUrl).origin === new URL(old.baseUrl).origin;
    const inherit = sameOrigin && input.apiKey === undefined;
    if (input.apiKey !== undefined && typeof input.apiKey !== "string")
      throw Error("密钥格式无效");
    const models = input.models ?? old?.models ?? (preset === "ww" ? [wwPreset.recommendedAudioModel] : []);
    if (!Array.isArray(models)) throw Error("模型列表格式无效");
    const contextWindow = tokenOverride(input.contextWindow === undefined ? old?.contextWindow : input.contextWindow, 1024, "上下文窗口");
    const maxTokens = tokenOverride(input.maxTokens === undefined ? old?.maxTokens : input.maxTokens, 1, "最大输出");
    if (contextWindow !== undefined && maxTokens !== undefined && maxTokens >= contextWindow)
      throw Error("最大输出必须小于上下文窗口");
    const api = protocol(input.protocol ?? old?.protocol ?? template?.protocol);
    const sameEndpoint = old?.baseUrl === baseUrl && old.protocol === api;
    if (input.audioInput !== undefined && typeof input.audioInput !== "boolean")
      throw Error("音频输入设置须为布尔值");
    const audioInput = input.audioInput ?? (sameEndpoint && old.modelId === modelId ? old.audioInput : undefined);
    const modelOptions = checkedProviderModels(input.modelOptions ?? old?.modelOptions ?? [], api, { contextWindow, maxTokens })
      .map(option => {
        if (sameEndpoint || option.audioInput !== true ||
            !old?.modelOptions?.some(previous => previous.id === option.id && previous.audioInput === true)) return option;
        // Editors can resubmit previously loaded opt-ins when changing endpoints.
        const { audioInput: _audioInput, ...rest } = option;
        return rest;
      });
    return {
      id: input.id ?? randomUUID(),
      name: name.trim(),
      ...(notes?.trim()?{notes:notes.trim()}:{}),
      preset,
      baseUrl,
      modelId,
      contextWindow,
      maxTokens,
      models: [...new Set([...models.map(model), ...modelOptions.map(option => option.id), modelId])].filter(Boolean),
      modelOptions,
      audioInput,
      protocol: api,
      apiKey: inherit ? old.apiKey : input.apiKey || undefined,
      envFile: inherit ? old.envFile : undefined,
      environment: inherit ? old.environment : undefined,
      updatedAt: new Date().toISOString(),
    };
  }
  function put(s: Store, p: Provider) {
    const idx = s.providers.findIndex((x) => x.id === p.id);
    if (idx < 0) s.providers.push(p);
    else s.providers[idx] = p;
  }
  function selection(p: Provider): Selection | undefined {
    if (p.envFile)
      return {
        ...(p.envFile === defaultFile ? {} : { file: p.envFile }),
        modelId: p.modelId,
      };
    if (p.environment) return { environment: true, modelId: p.modelId };
  }
  function select(s: Selection) {
    return serialize(storeFile, async () => {
      const p = await imported(s);
      const state = await store();
      put(state, p);
      state.activeProviderId = p.id;
      await atomic(storeFile, state);
      await observe(state, null);
      await atomic(preferences, s);
      return info(p);
    });
  }
  function connection(input: unknown, forModels = false) {
    return serialize(storeFile, async () => {
      const s = await store();
      const { credentials } = await observe(s);
      const p = typeof input === "string" ? byId(s, input) : draft(s, input, forModels);
      const settings = proxySettings((input as ProviderInput)?.proxy, s.proxy);
      const policy = resolvePolicy(settings, env);
      const apiKey = p.envFile || p.environment ? credential(credentials, p.id) : p.apiKey;
      const saved = s.providers.find(item => item.id === p.id);
      const matches = saved && saved.baseUrl === p.baseUrl && saved.protocol === p.protocol &&
        credentials.get(p.id) === apiKey && settings.mode === (s.proxy?.mode ?? "system") &&
        settings.url === s.proxy?.url;
      return { ...p, apiKey, proxyUrl: proxyFor(new URL(p.baseUrl), policy)?.href,
        configGeneration, matches, probe: forModels ? 0 : ++lastProbe };
    });
  }
  return {
    listState: (pick?: ModelPick | null) => serialize(storeFile, async () => publicState(await store(), pick)),
    // Re-read credentials and proxy policy without changing Main's selected model.
    currentGeneration: () => serialize(storeFile, async () => {
      await observe(await store());
      return configGeneration;
    }),
    downloadRoute: () => serialize(storeFile, async () => {
      const { policy } = await observe(await store());
      return (url: URL) => proxyFor(url, policy);
    }),
    current: (pick?: ModelPick, passive = false) => serialize(storeFile, async () => {
      const s = await store();
      const { policy, credentials } = await observe(s, passive ? undefined : pick ?? null);
      const p = byId(s, pick === undefined ? s.activeProviderId : pick.providerId);
      const modelId = pick ? model(pick.modelId) : p.modelId;
      const levels = availableEfforts(p.protocol, modelId);
      const inherited = !pick || pick.useModelDefault === true;
      const options = p.modelOptions?.find(option => option.id === modelId);
      const audioInput = modelAudioInput(p, modelId);
      if (!inherited && !levels.includes(pick.effort)) throw Error("此模型不支持选定的推理档位");
      const configured = options?.defaultEffort;
      const validDefault = configured && levels.includes(configured) ? configured : undefined;
      const effort = inherited ? defaultEffortForModel(p.protocol, modelId, validDefault) : pick.effort;
      const contextWindow = options?.contextWindow ?? p.contextWindow;
      const maxTokens = options?.maxTokens ?? p.maxTokens;
      return {
        info: { ...info(p), modelId },
        config: {
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          modelId,
          ...(audioInput === undefined ? {} : { audioInput }),
          ...(effort !== "auto" ? { effort } : {}),
          effortDefault: inherited && validDefault === undefined,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
          apiKey: credential(credentials, p.id),
          configGeneration,
          proxyUrl: proxyFor(new URL(p.baseUrl), policy)?.href,
        },
      };
    }),
    saveProvider: (input: unknown) =>
      serialize(storeFile, async () => {
        const s = await store();
        const p = draft(s, input);
        s.proxy = proxySettings((input as ProviderInput).proxy, s.proxy);
        put(s, p);
        s.activeProviderId ??= p.id;
        await atomic(storeFile, s);
        return publicState(s);
      }),
    deleteProvider: (id: unknown) =>
      serialize(storeFile, async () => {
        const s = await store();
        byId(s, id);
        s.providers = s.providers.filter((p) => p.id !== id);
        if (s.activeProviderId === id)
          s.activeProviderId = s.providers[0]?.id ?? null;
        await atomic(storeFile, s);
        return publicState(s);
      }),
    activateProvider: (id: unknown) =>
      serialize(storeFile, async () => {
        const s = await store();
        s.activeProviderId = byId(s, id).id;
        await atomic(storeFile, s);
        return publicState(s);
      }),
    selectFile: (file: string) => select({ file }),
    selectWW: () => select({}),
    setModel: (id: unknown) =>
      serialize(storeFile, async () => {
        const s = await store();
        const p = byId(s, s.activeProviderId);
        const modelId = model(id);
        if (modelId !== p.modelId) delete p.audioInput;
        p.modelId = modelId;
        if (!p.models.includes(p.modelId)) p.models.push(p.modelId);
        p.updatedAt = new Date().toISOString();
        await atomic(storeFile, s);
        await observe(s, null);
        const legacy = selection(p);
        if (legacy) await atomic(preferences, legacy);
        return info(p);
      }),
    async testProvider(input: unknown) {
      const start = Date.now();
      let p;
      try { p = await connection(input); }
      catch (error) { return { ...setupError(error), latencyMs: Date.now() - start }; }
      const result = await request(p, true).then(({ status }) => ({
        ok: true, status, message: "连接成功",
      }), requestError);
      return serialize(storeFile, async () => {
        await observe(await store());
        const latencyMs = Date.now() - start;
        if (p.configGeneration !== configGeneration || p.probe !== lastProbe)
          return { ok: false, latencyMs, message: "连接配置或测试已更新，请重新测试。" };
        if (p.matches) {
          if (result.ok) verified.set(p.id, p.modelId);
          else if (verified.get(p.id) === p.modelId) verified.delete(p.id);
        }
        return { ...result, latencyMs };
      });
    },
    async fetchModels(input: unknown) {
      let p;
      try { p = await connection(input, true); }
      catch (error) { return { models: [], ...setupError(error) }; }
      try {
        const { body } = await request(p, false);
        const latest = await serialize(storeFile, async () => {
          await observe(await store());
          return configGeneration;
        });
        if (p.configGeneration !== latest) return { models: [], message: "连接已更改，请重新获取模型。" };
        const google = p.protocol === "google-generative-ai";
        const entries = google ? body?.models : body?.data;
        if (!Array.isArray(entries))
          return { models: [], ...diagnostic("protocol") };
        const ids = entries.map((x) =>
          google && typeof x?.name === "string"
            ? x.name.replace(/^models\//, "")
            : google
              ? undefined
              : x?.id,
        );
        return {
          models: [
            ...new Set<string>(
              ids.filter(
                (id) =>
                  typeof id === "string" &&
                  modelIdPattern.test(id) &&
                  !containsSecret(id, p),
              ),
            ),
          ].sort((a, b) => Number(b === wwPreset.recommendedAudioModel) - Number(a === wwPreset.recommendedAudioModel)),
        };
      } catch (e) {
        return { models: [], ...requestError(e) };
      }
    },
  };
}

const guidance = {
  network: "网络或代理连接失败。请检查网络、服务端口、代理地址和代理账号，再重试。",
  auth: "身份验证或授权失败。请检查 API Key 是否有效，并确认账号有访问权限。",
  protocol: "接口协议或地址不匹配。请核对协议和 Base URL 的版本路径，勿填写网页或完整请求路径。",
  model: "找不到模型或模型不可用。请获取模型列表，核对模型 ID 和账号权限。",
  rate_limit: "请求过于频繁或额度不足。请稍后重试，并检查账号余额与限额。",
};
type Failure = keyof typeof guidance;
function diagnostic(category: Failure, status?: number, message = guidance[category]) {
  return { ok: false, category, status, message };
}
class ProbeError extends Error {
  constructor(readonly category: Failure, readonly status?: number, message?: string) {
    super(message ?? guidance[category]);
  }
}
function setupError(error: unknown) {
  return error instanceof ProxyConfigError ? diagnostic("network", undefined, error.message) : diagnostic("protocol");
}
function requestError(e: unknown) {
  return e instanceof ProbeError ? diagnostic(e.category, e.status, e.message) : diagnostic("network");
}
type RequestTarget = Provider & { proxyUrl?: string };
function containsSecret(value: string, p: RequestTarget) {
  const proxy = p.proxyUrl && new URL(p.proxyUrl);
  const user = proxy && decodeURIComponent(proxy.username);
  const password = proxy && decodeURIComponent(proxy.password);
  return [p.apiKey, user, password, ...(proxy && (user || password) ? [
    proxy.username, proxy.password, Buffer.from(user + ":" + password).toString("base64"),
  ] : [])]
    .some(secret => secret && value.includes(secret));
}

async function request(p: RequestTarget, probe: boolean) {
  const headers: Record<string, string> = {};
  let base = p.baseUrl;
  let route = "/models";
  let payload: object | undefined;
  const messages = [{ role: "user", content: "Hi" }];
  switch (p.protocol) {
    case "anthropic-messages":
      if (!base.endsWith("/v1")) base += "/v1";
      headers["anthropic-version"] = "2023-06-01";
      if (p.apiKey) headers["x-api-key"] = p.apiKey;
      if (probe) {
        route = "/messages";
        payload = { model: p.modelId, messages, max_tokens: 1 };
      }
      break;
    case "google-generative-ai":
      if (p.apiKey) headers["x-goog-api-key"] = p.apiKey;
      if (probe) {
        route =
          "/models/" +
          encodeURIComponent(p.modelId.replace(/^models\//, "")) +
          ":generateContent";
        payload = {
          contents: [{ parts: [{ text: "Hi" }] }],
          generationConfig: { maxOutputTokens: 1 },
        };
      }
      break;
    default:
      if (p.apiKey) headers.authorization = "Bearer " + p.apiKey;
      if (probe && p.protocol === "openai-responses") {
        route = "/responses";
        payload = { model: p.modelId, input: "Hi", max_output_tokens: 16 };
      } else if (probe) {
        route = "/chat/completions";
        payload = { model: p.modelId, messages, max_tokens: 1 };
      }
  }
  if (payload) headers["content-type"] = "application/json";
  const response = await connectionFetch(base + route, {
    method: probe ? "POST" : "GET",
    headers,
    body: payload && JSON.stringify(payload),
    redirect: "manual",
    signal: AbortSignal.timeout(12_000),
  }, p.proxyUrl);
  const status = response.status;
  const failure = status === 407 || status === 408 || status >= 500 ? "network"
    : status === 401 || status === 403 ? "auth" : status === 429 ? "rate_limit" : undefined;
  if (failure) {
    await response.body?.cancel();
    throw new ProbeError(failure, status);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 512 * 1024) {
          await reader.cancel();
          throw new ProbeError("protocol", status, "模型响应超出大小限制，请检查接口地址。");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const text = Buffer.concat(chunks).toString("utf8");
  let body;
  try { body = JSON.parse(text); } catch {
    throw new ProbeError(status === 404 && probe && !text.trim() ? "model" : "protocol", status);
  }
  const code = body?.error?.code ?? body?.error?.type ?? body?.code;
  if (code === "model_not_found" || (probe && status === 404 &&
      !["route_not_found", "endpoint_not_found", "invalid_url", "path_not_found"].includes(code)))
    throw new ProbeError("model", status);
  if (!response.ok || body?.error) throw new ProbeError("protocol", status);
  if (probe) {
    const items = p.protocol === "openai-responses" ? body?.output
      : p.protocol === "anthropic-messages" ? body?.content
      : p.protocol === "google-generative-ai" ? body?.candidates : body?.choices;
    if (!Array.isArray(items)) throw new ProbeError("protocol", status);
  }
  return { status, body };
}
