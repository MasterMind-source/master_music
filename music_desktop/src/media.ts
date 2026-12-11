import { randomUUID } from "node:crypto";

/** Media stays in this application session. URLs are scoped to their issuing task. */
export class PreviewMedia {
  private registry = new Map<
    string,
    { data: Uint8Array; expires: number; taskId?: string }
  >();
  issue(data: Uint8Array, taskId?: string) {
    const key = randomUUID();
    const keys = [...this.registry].filter(
      ([, entry]) => entry.taskId === taskId,
    );
    if (keys.length >= 3) this.registry.delete(keys[0][0]);
    this.registry.set(key, { data, expires: Date.now() + 3600000, taskId });
    return "master-media://preview/" + key;
  }
  clear(taskId?: string) {
    for (const [key, entry] of this.registry)
      if (taskId === undefined || entry.taskId === taskId)
        this.registry.delete(key);
  }
  fetch(request: Request) {
    const url = new URL(request.url),
      id = url.pathname.slice(1),
      entry = this.registry.get(id);
    if (url.host !== "preview" || !entry || entry.expires < Date.now()) {
      this.registry.delete(id);
      return new Response(null, { status: 404 });
    }
    const size = entry.data.length,
      range = request.headers.get("Range");
    let from = 0,
      to = size - 1;
    const headers: Record<string, string> = {
      "content-type": "audio/wav",
      "accept-ranges": "bytes",
      "cache-control": "no-store",
    };
    if (range) {
      const m = /^bytes=(\d+)-(\d*)$/.exec(range);
      if (
        !m ||
        (from = Number(m[1])) >= size ||
        (to = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1) < from
      )
        return new Response(null, {
          status: 416,
          headers: { "content-range": "bytes */" + size },
        });
      headers["content-range"] = "bytes " + from + "-" + to + "/" + size;
    }
    headers["content-length"] = String(to - from + 1);
    return new Response(
      request.method === "HEAD" ? null : entry.data.slice(from, to + 1).buffer,
      { status: range ? 206 : 200, headers },
    );
  }
}
