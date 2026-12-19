import type { PreviewAudio, ReferenceAudioType } from "./preview-file";
import { monoPreview } from "./mono-preview";
import { randomUUID } from "node:crypto";

/** Media stays in this application session. URLs are scoped to their issuing task. */
export class PreviewMedia {
  private registry = new Map<
    string,
    { data: PreviewAudio; mix?: boolean; expires: number; taskId?: string; referenceType?: ReferenceAudioType; stem?: boolean; timer: ReturnType<typeof setTimeout> }
  >();
  private remove(key: string) {
    const entry = this.registry.get(key);
    clearTimeout(entry?.timer);
    const data = entry?.data;
    if (data && !(data instanceof Uint8Array)) data.release();
    this.registry.delete(key);
  }
  issue(data: PreviewAudio, taskId?: string, referenceType?: ReferenceAudioType, stem = false, mix = false) {
    const key = randomUUID();
    const keys = [...this.registry].filter(
      ([, entry]) => entry.taskId === taskId && !!entry.referenceType === !!referenceType && !!entry.stem === stem,
    );
    if (keys.length >= (stem ? 6 : referenceType ? 1 : 3)) this.remove(keys[0][0]);
    if (!(data instanceof Uint8Array)) data.retain();
    const lifetime = 3_600_000;
    const timer = setTimeout(() => this.remove(key), lifetime).unref();
    this.registry.set(key, { data, mix, expires: Date.now() + lifetime, taskId, referenceType, stem, timer });
    return "master-media://preview/" + key;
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
    const prefix = "master-media://preview/";
    if (!url.startsWith(prefix)) return;
    const key = url.slice(prefix.length);
    const entry = this.registry.get(key);
    if (!entry || entry.taskId !== taskId || entry.referenceType) return;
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
    const key = new URL(url).pathname.slice(1);
    if (this.registry.get(key)?.taskId === taskId) this.remove(key);
  }
  fetch(request: Request) {
    const url = new URL(request.url),
      id = url.pathname.slice(1),
      entry = this.registry.get(id);
    if (url.host !== "preview" || !entry) return new Response(null, { status: 404 });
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
    // Web Audio silences cross-origin media without a CORS response. Only
    // signed A/B URLs are readable by the local file renderer.
    const origin = request.headers.get("Origin");
    if (entry.mix && (origin === "null" || origin === "file://"))
      headers["access-control-allow-origin"] = origin;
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
          headers: { "content-range": "bytes */" + size },
        });
      headers["content-range"] = "bytes " + from + "-" + to + "/" + size;
    }
    headers["content-length"] = String(to - from + 1);
    return new Response(
      request.method === "HEAD" ? null : data instanceof Uint8Array ? data.slice(from, to + 1).buffer : data.stream(from, to),
      { status: range ? 206 : 200, headers },
    );
  }
}
