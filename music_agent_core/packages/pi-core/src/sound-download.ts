import { lookup } from "node:dns/promises";
import { request } from "node:https";
import type { Readable } from "node:stream";
import ipaddr from "ipaddr.js";
import { authorizedDownloadUrl } from "@master-music/sound-registry";

export interface SoundDownloadTransport {
  resolve(host: string): Promise<readonly { address: string; family: number }[]>;
  request(url: URL, pinned: { address: string; family: number }, signal: AbortSignal): Promise<{
    status: number; location?: string; body: Readable;
  }>;
}

const directTransport: SoundDownloadTransport = {
  resolve: (host) => lookup(host, { all: true }),
  request: (url, pinned, signal) => new Promise((resolve, reject) => {
    const req = request({
      protocol: "https:", hostname: url.hostname, port: 443, path: url.pathname + url.search,
      servername: url.hostname, rejectUnauthorized: true, agent: false, signal,
      lookup: (_host, opts, callback) => {
        if (opts.all) callback(null, [pinned]);
        else callback(null, pinned.address, pinned.family);
      },
      headers: { Accept: "application/octet-stream", "Accept-Encoding": "identity" },
    }, (body) => {
      // The response can fail while the installer opens its output. Async iteration still reads the stream error.
      body.on("error", () => {});
      resolve({ status: body.statusCode ?? 0, location: body.headers.location, body });
    });
    req.on("error", reject);
    req.end();
  }),
};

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

export async function downloadSound(
  source: string, hosts: readonly string[], signal: AbortSignal, testTransport?: SoundDownloadTransport,
): Promise<Readable> {
  if (testTransport && !process.env.NODE_TEST_CONTEXT) throw new Error("test_transport_outside_tests");
  const transport = testTransport ?? directTransport;
  let next = source;
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted();
    const url = authorizedDownloadUrl(next, hosts);
    const addresses = await withAbort(transport.resolve(url.hostname), signal);
    if (!addresses.length || addresses.some(({ address, family }) => !publicAddress(address, family))) {
      throw new Error("download_non_public_address");
    }
    const response = await transport.request(url, addresses[0], signal);
    if (response.status === 200) return response.body;
    response.body.destroy();
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.location) {
      throw new Error("download_http_" + response.status);
    }
    next = new URL(response.location, url).href;
  }
  throw new Error("download_redirect_limit");
}
