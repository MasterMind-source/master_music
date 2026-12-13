import { appendFileSync } from "node:fs";

type Field = string | number | boolean | undefined | null;

export function lifecycle(component: string, event: string, fields: Record<string, Field> = {}) {
  const filename = process.env.MUSIC_LIFECYCLE_LOG;
  if (!filename) return;
  try {
    appendFileSync(filename, JSON.stringify({
      at: new Date().toISOString(), component, event, pid: process.pid, ppid: process.ppid, ...fields,
    }) + "\n", { mode: 0o600 });
  } catch { /* Diagnostics must not interrupt a session. */ }
}
