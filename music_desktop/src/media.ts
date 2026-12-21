import type { PreviewAudio, ReferenceAudioType } from "./preview-file";
import { monoPreview } from "./mono-preview";
import { randomUUID } from "node:crypto";

const previewPrefix = "master-media://preview/";

/** Media stays in this application session. URLs are scoped to their issuing task. */
export class PreviewMedia {
  private registry = new Map<
    string,
    { data: PreviewAudio; webAudio: boolean; recording?: "backing" | "take"; expires: number; taskId?: string; referenceType?: ReferenceAudioType; stem?: boolean; timer: ReturnType<typeof setTimeout> }
  >();
  private remove(key: string) {
    const entry = this.registry.get(key);
    clearTimeout(entry?.timer);
    const data = entry?.data;
    if (data && !(data instanceof Uint8Array)) data.release();
    this.registry.delete(key);
  }
  issue(data: PreviewAudio, taskId?: string, referenceType?: ReferenceAudioType, stem = false, mix = false) {
    return this.register(data, taskId, referenceType, stem, mix);
  }
  /** Bounded recording slots keep new takes from evicting the backing track or A/B mix. */
  issueRecording(data: PreviewAudio, taskId: string, kind: "backing" | "take") {
    const url = this.register(data, taskId, undefined, false, true, kind);
    return { url, tokenId: url.slice(previewPrefix.length) };
  }
  private register(
    data: PreviewAudio, taskId: string | undefined, referenceType: ReferenceAudioType | undefined,
    stem: boolean, webAudio: boolean, recording?: "backing" | "take",
  ) {
    const key = randomUUID();
    const keys = [...this.registry].filter(
      ([, entry]) => entry.taskId === taskId && entry.recording === recording &&
        !!entry.referenceType === !!referenceType && !!entry.stem === stem,
    );
    const limit = stem ? 6 : referenceType || recording === "backing" ? 1 : 3;
    if (keys.length >= limit) this.remove(keys[0][0]);
    if (!(data instanceof Uint8Array)) data.retain();
    const lifetime = 3_600_000;
    const timer = setTimeout(() => this.remove(key), lifetime).unref();
    this.registry.set(key, { data, webAudio, recording, expires: Date.now() + lifetime, taskId, referenceType, stem, timer });
    return previewPrefix + key;
  }
  issueMix(before: PreviewAudio, after: PreviewAudio, taskId: string) {
    const before_audio = this.issue(before, taskId, undefined, false, true);
    try {
      const after_audio = this.issue(after, taskId, undefined, false, true);
      return { before_audio, after_audio, revoke: () => {
        this.revoke(before_audio, taskId);
        this.revoke(after_audio, taskId);
      } };
    } catch (error) {
      this.revoke(before_audio, taskId);
      throw error;
    }
  }
  private preview(url: string, taskId: string) {
    if (!url.startsWith(previewPrefix)) return;
    const key = url.slice(previewPrefix.length);
    const entry = this.registry.get(key);
    if (!entry || entry.taskId !== taskId || entry.referenceType || entry.recording) return;
    if (entry.expires <= Date.now()) {
      this.remove(key);
      return;
    }
    return entry.data;
  }
  status(url: string, taskId: string) {
    return this.preview(url, taskId) ? "ready" : "preview_expired";
  }
  async monoCheck(url: string, taskId: string) {
    const source = this.preview(url, taskId);
    if (!source) return { status: "preview_expired" } as const;
    const mono = await monoPreview(source);
    try {
      if (this.preview(url, taskId) !== source) return { status: "preview_expired" } as const;
      return { status: "ready", url: this.issue(mono, taskId) } as const;
    } finally {
      if (!(mono instanceof Uint8Array)) mono.release();
    }
  }
  clearPreviews(taskId: string) {
    for (const [key, entry] of this.registry)
      if (entry.taskId === taskId && !entry.referenceType) this.remove(key);
  }
  clear(taskId?: string) {
    for (const [key, entry] of this.registry)
      if (taskId === undefined || entry.taskId === taskId)
        this.remove(key);
  }
  revoke(url: string, taskId: string) {
    if (!url.startsWith(previewPrefix)) return;
    const key = url.slice(previewPrefix.length);
    if (this.registry.get(key)?.taskId === taskId) this.remove(key);
  }
  fetch(request: Request) {
    if (request.method !== "GET" && request.method !== "HEAD") return new Response(null, { status: 405 });
    const url = URL.parse(request.url);
    if (url?.protocol !== "master-media:" || url.hostname !== "preview" || url.search !== "")
      return new Response(null, { status: 404 });
    const id = url.pathname.slice(1);
    // Only a media fragment may differ from the exact URL we issued.
    if (request.url.split("#", 1)[0] !== previewPrefix + id) return new Response(null, { status: 404 });
    const entry = this.registry.get(id);
    if (!entry) return new Response(null, { status: 404 });
    if (entry.expires <= Date.now()) {
      this.remove(id);
      return new Response(null, { status: 404 });
    }
    const data = entry.data;
    const size = data instanceof Uint8Array ? data.length : data.size,
      range = request.headers.get("Range");
    let from = 0,
      to = size - 1;
    const headers: Record<string, string> = {
      "content-type": entry.referenceType ?? "audio/wav",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    };
    // loadFile only. main.ts verifies the actual initiating frame since other
    // opaque documents can also serialize their origin as "null".
    if (entry.webAudio) {
      const origin = request.headers.get("Origin");
      headers.vary = "Origin";
      if (origin !== null && origin !== "null" && origin !== "file://")
        return new Response(null, { status: 403, headers });
      if (origin !== null) {
        headers["access-control-allow-origin"] = origin;
        headers["cross-origin-resource-policy"] = "cross-origin";
      }
    }
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(range);
      if (m?.[1]) {
        from = Number(m[1]);
        if (m[2]) to = Math.min(Number(m[2]), size - 1);
      } else if (m?.[2]) {
        from = Math.max(0, size - Number(m[2]));
      }
      if (!m || (!m[1] && !m[2]) || from >= size || to < from)
        return new Response(null, {
          status: 416,
          headers: { ...headers, "content-range": "bytes */" + size },
        });
      headers["content-range"] = "bytes " + from + "-" + to + "/" + size;
    }
    headers["content-length"] = String(to - from + 1);
    // Buffer.slice can retain a larger backing slab. Expose only the requested bytes.
    return new Response(
      request.method === "HEAD" ? null : data instanceof Uint8Array
        ? new Uint8Array(data.subarray(from, to + 1)).buffer : data.stream(from, to),
      { status: range ? 206 : 200, headers },
    );
  }
}
