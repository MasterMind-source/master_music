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
> & { hasApiKey: boolean; source: string };
export type ProviderState = {
  activeProviderId: string | null;
  providers: PublicProvider[];
};
type Store = { activeProviderId: string | null; providers: Provider[] };

import { PROVIDER_PRESETS } from "./provider-presets";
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
    const modelId = model(s.modelId ?? (ww ? "gpt-6.2-sol" : v.API_MODEL));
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
      models: [modelId],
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
  async function publicState(s: Store): Promise<ProviderState> {
    return {
      activeProviderId: s.activeProviderId,
      providers: await Promise.all(
        s.providers.map(async (p) => ({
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
          hasApiKey: Boolean(await key(p).catch(() => undefined)),
        })),
      ),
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
    const models = input.models ?? old?.models ?? [];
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
      await atomic(preferences, s);
      return info(p);
    });
  }
  async function connection(input: unknown, forModels = false) {
    const s = await store();
    const p =
      typeof input === "string" ? byId(s, input) : draft(s, input, forModels);
    return { ...p, apiKey: await key(p) };
  }
  return {
    listState: async () => publicState(await store()),
    current: async (pick?: ModelPick) => {
      const s = await store();
      const p = byId(s, pick === undefined ? s.activeProviderId : pick.providerId);
      const modelId = pick ? model(pick.modelId) : p.modelId;
      const levels = availableEfforts(p.protocol, modelId);
      const inherited = !pick || pick.useModelDefault === true;
      const options = p.modelOptions?.find(option => option.id === modelId);
      const providerAudio = modelId === p.modelId ? p.audioInput : undefined;
      const audioInput = providerAudio === false || options?.audioInput === false
        ? false : options?.audioInput ?? providerAudio;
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
          apiKey: await key(p),
        },
      };
    },
    saveProvider: (input: unknown) =>
      serialize(storeFile, async () => {
        const s = await store();
        const p = draft(s, input);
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
        const legacy = selection(p);
        if (legacy) await atomic(preferences, legacy);
        return info(p);
      }),
    async testProvider(input: unknown) {
      const start = Date.now();
      try {
        const p = await connection(input);
        const { status, body } = await request(p, true);
        const ok = status >= 200 && status < 300 && !body?.error;
        return {
          ok,
          latencyMs: Date.now() - start,
          status,
          message: ok ? "连接成功" : "模型请求失败（HTTP " + status + "）",
        };
      } catch (e) {
        return {
          ok: false,
          latencyMs: Date.now() - start,
          message: requestError(e),
        };
      }
    },
    async fetchModels(
      input: unknown,
    ): Promise<{ models: string[]; message?: string }> {
      try {
        const p = await connection(input, true);
        const { status, body } = await request(p, false);
        if (status < 200 || status >= 300)
          return {
            models: [],
            message: "模型列表请求失败（HTTP " + status + "）",
          };
        const google = p.protocol === "google-generative-ai";
        const entries = google ? body?.models : body?.data;
        if (!Array.isArray(entries))
          return { models: [], message: "模型列表格式无效" };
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
                  !(p.apiKey && id.includes(p.apiKey)),
              ),
            ),
          ],
        };
      } catch (e) {
        return { models: [], message: requestError(e) };
      }
    },
  };
}

class ProbeError extends Error {}
function requestError(e: unknown) {
  if (e instanceof ProbeError) return e.message;
  if (e instanceof Error && ["TimeoutError", "AbortError"].includes(e.name))
    return "模型请求超时";
  return "模型请求未完成，请检查连接配置";
}

async function request(p: Provider, probe: boolean) {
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
  const response = await fetch(base + route, {
    method: probe ? "POST" : "GET",
    headers,
    body: payload && JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    return { status: response.status, body: undefined };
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
          throw new ProbeError("模型响应超出大小限制");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  return { status: response.status, body };
}
