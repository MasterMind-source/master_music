import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request, type RequestOptions } from "node:https";
import type { Duplex, Readable } from "node:stream";
import { connect as connectTls } from "node:tls";
import ipaddr from "ipaddr.js";
import { authorizedDownloadUrl } from "@master-music/sound-registry";

export interface SoundDownloadTransport {
  resolve(host: string): Promise<readonly { address: string; family: number }[]>;
  request(url: URL, pinned: { address: string; family: number }, signal: AbortSignal): Promise<{
    status: number; location?: string; body: Readable;
  }>;
}

function requestSound(url: URL, signal: AbortSignal, connection: RequestOptions): ReturnType<SoundDownloadTransport["request"]> {
  return new Promise((resolve, reject) => {
    const req = request({
      protocol: "https:", hostname: url.hostname, port: 443, path: url.pathname + url.search,
      servername: url.hostname, rejectUnauthorized: true, signal,
      headers: { Accept: "application/octet-stream", "Accept-Encoding": "identity" },
      ...connection,
    }, (body) => {
      // The response can fail while the installer opens its output. Async iteration still reads the stream error.
      body.on("error", () => {});
      resolve({ status: body.statusCode ?? 0, location: body.headers.location, body });
    });
    req.on("error", reject);
    req.end();
  });
}

const directTransport: SoundDownloadTransport = {
  resolve: (host) => lookup(host, { all: true }),
  request: (url, pinned, signal) => requestSound(url, signal, {
    agent: false,
    lookup: (_host, opts, callback) => {
      if (opts.all) callback(null, [pinned]);
      else callback(null, pinned.address, pinned.family);
    },
  }),
};

export function soundDownloadProxy(url: URL, env: NodeJS.ProcessEnv = process.env): URL | undefined {
  const proxy = env.https_proxy || env.HTTPS_PROXY;
  if (!proxy) return;
  const hostname = url.hostname.toLowerCase();
  const port = url.port || "443";
  const bypass = (env.no_proxy || env.NO_PROXY || "").toLowerCase().split(/[\s,]+/).some((entry) => {
    const [host, matchPort] = entry.split(":");
    if (!host || (matchPort && Number(matchPort) !== Number(port))) return false;
    if (host === "*") return true;
    if (host.startsWith("*")) return hostname.endsWith(host.slice(1));
    if (host.startsWith(".")) return hostname.endsWith(host);
    return hostname === host;
  });
  if (bypass) return;
  try {
    const endpoint = new URL(proxy.includes("://") ? proxy : "http://" + proxy);
    if (!["http:", "https:"].includes(endpoint.protocol)) throw new Error();
    return endpoint;
  } catch {
    throw new Error("download_invalid_proxy");
  }
}

function connectTunnel(proxy: URL, authority: string, signal: AbortSignal): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const proxyRequest = proxy.protocol === "https:" ? request : httpRequest;
    const req = proxyRequest(proxy, {
      method: "CONNECT", path: authority, auth: undefined, agent: false, signal, rejectUnauthorized: true,
      headers: {
        Host: authority,
        ...(proxy.username || proxy.password ? {
          "Proxy-Authorization": "Basic " + Buffer.from(
            decodeURIComponent(proxy.username) + ":" + decodeURIComponent(proxy.password),
          ).toString("base64"),
        } : {}),
      },
    });
    req.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200 || signal.aborted) {
        socket.destroy();
        reject(signal.aborted ? signal.reason : new Error("download_proxy_http_" + response.statusCode));
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    req.once("error", reject);
    req.end();
  });
}

async function requestThroughProxy(url: URL, proxy: URL, signal: AbortSignal) {
  const socket = await connectTunnel(proxy, url.hostname + ":443", signal);
  try {
    signal.throwIfAborted();
    return await requestSound(url, signal, {
      createConnection: () => connectTls({ socket, servername: url.hostname, rejectUnauthorized: true }),
    });
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function publicAddress(address: string, family: number): boolean {
  try {
    const ip = ipaddr.parse(address);
    if (address.includes("%") || ip.range() !== "unicast") return false;
    if (ip.kind() === "ipv4") return family === 4;
    // Limit IPv6 to global unicast, excluding special-purpose allocation blocks.
    const v6 = ip as ipaddr.IPv6;
    return family === 6 && v6.match(ipaddr.IPv6.parse("2000::"), 3) &&
      !v6.match(ipaddr.IPv6.parse("2001::"), 23) && !v6.match(ipaddr.IPv6.parse("3fff::"), 20);
  } catch { return false; }
}

function withAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort)).catch(() => {});
    if (signal.aborted) abort();
  });
}

async function requestDirect(url: URL, transport: SoundDownloadTransport, signal: AbortSignal) {
  const addresses = await withAbort(transport.resolve(url.hostname), signal);
  if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) {
    throw new Error("download_non_public_address");
  }
  return transport.request(url, addresses[0], signal);
}

export async function downloadSound(
  source: string, hosts: readonly string[], signal: AbortSignal, testTransport?: SoundDownloadTransport,
  { maxRedirects = 4, proxyFor = soundDownloadProxy }: {
    maxRedirects?: number; proxyFor?: (target: URL) => URL | undefined;
  } = {},
): Promise<Readable> {
  if (testTransport && !process.env.NODE_TEST_CONTEXT) throw new Error("test_transport_outside_tests");
  const transport = testTransport ?? directTransport;
  let next = source;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    signal.throwIfAborted();
    const url = authorizedDownloadUrl(next, hosts);
    const proxy = testTransport ? undefined : proxyFor(url);
    const response = proxy
      ? await requestThroughProxy(url, proxy, signal)
      : await requestDirect(url, transport, signal);
    if (response.status === 200) return response.body;
    response.body.destroy();
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.location) {
      throw new Error("download_http_" + response.status);
    }
    next = new URL(response.location, url).href;
  }
  throw new Error("download_redirect_limit");
}
