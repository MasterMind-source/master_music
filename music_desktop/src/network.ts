import { Agent, ProxyAgent } from "undici";

export type ProxyMode = "system" | "direct" | "manual";
export type ProxySettings = { mode: ProxyMode; url?: string };
export type ProxyPolicy = { http?: string; https?: string; bypass?: string };

export class ProxyConfigError extends Error {}

function proxyAddress(value: string) {
  try {
    const url = new URL(value.includes("://") ? value : "http://" + value);
    if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" || url.search || url.hash)
      throw Error();
    decodeURIComponent(url.username + ":" + url.password);
    return url.href;
  } catch {
    throw new ProxyConfigError("代理地址无效，请填写 HTTP 或 HTTPS 代理地址和端口。");
  }
}

export function proxySettings(input: unknown, saved?: ProxySettings): ProxySettings {
  if (input === undefined) return saved ?? { mode: "system" };
  const { mode, url } = (input ?? {}) as ProxySettings;
  if (mode === "direct" || mode === "system") return { mode };
  if (mode !== "manual") throw new ProxyConfigError("请选择代理方式");
  const address = url || (saved?.mode === "manual" && saved.url);
  if (!address || typeof address !== "string") throw new ProxyConfigError("请填写代理地址");
  return { mode, url: proxyAddress(address) };
}

export function resolvePolicy(settings: ProxySettings | undefined, env: NodeJS.ProcessEnv): ProxyPolicy {
  if (settings?.mode === "direct") return {};
  if (settings?.mode === "manual") return { http: settings.url, https: settings.url };
  const all = env.all_proxy || env.ALL_PROXY;
  return {
    http: env.http_proxy || env.HTTP_PROXY || all,
    https: env.https_proxy || env.HTTPS_PROXY || all,
    bypass: env.no_proxy || env.NO_PROXY,
  };
}

// Evaluated by Main for each target, including each authorized download redirect.
export function proxyFor(target: URL, policy: ProxyPolicy) {
  const secure = target.protocol === "https:";
  const proxy = secure ? policy.https : policy.http;
  if (!proxy) return;
  const host = target.hostname.toLowerCase();
  const port = target.port || (secure ? "443" : "80");
  const bypass = policy.bypass?.toLowerCase().split(/[\s,]+/).some(entry => {
    const [, name, matchPort] = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry) ?? [];
    if (!name || (matchPort && matchPort !== port)) return false;
    if (name === "*") return true;
    if (name.startsWith("*")) return host.endsWith(name.slice(1));
    return name.startsWith(".") ? host.endsWith(name) : host === name;
  });
  if (!bypass) return new URL(proxyAddress(proxy));
}

const direct = new Agent();
export async function connectionFetch(url: string, init: RequestInit, proxyUrl?: string) {
  // Never change the Main process dispatcher while a draft and a saved connection coexist.
  const proxy = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;
  try {
    const options = { ...init, dispatcher: proxy ?? direct };
    return await fetch(url, options);
  } finally {
    // Graceful close lets the caller finish reading the bounded response.
    if (proxy) void proxy.close().catch(() => {});
  }
}
