import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { redactAudioReading } from "./audio-reference.ts";
import { isWorkspaceRelativePath } from "./local-player.ts";
import { assertIsolatedPath } from "./security.ts";

export interface AudioReadingOverrides {
  readonly bpm?: number;
  readonly key_string?: string;
  readonly meter?: { readonly numerator: number; readonly denominator: number };
  readonly downbeat_seconds?: number | null;
  readonly notes?: string;
}

export type AudioSourceLocator =
  | { readonly kind: "reference"; readonly reference_path: string }
  | { readonly kind: "artifact"; readonly project_ref: string; readonly artifact: string };

export interface AudioReadingEntry {
  readonly source_locator?: AudioSourceLocator;
  readonly analyzed_range_seconds?: { readonly start: number; readonly end: number };
  readonly requested_range_seconds?: { readonly start?: number; readonly end?: number };
  readonly hints?: { readonly bpm_hint?: number; readonly meter_hint?: AudioReadingOverrides["meter"] };
  readonly reading_key: string;
  readonly sha256: string;
  readonly audio_id: string;
  readonly source_ref: string;
  readonly report: Record<string, unknown>;
  readonly user_overrides?: AudioReadingOverrides & { readonly updated_at: string };
  readonly updated_at: string;
}

const MAX_ENTRIES = 24;
const MAX_BYTES = 512 * 1024;

function isIdentity(entry: Partial<AudioReadingEntry>): boolean {
  return typeof entry.sha256 === "string" && /^[a-f0-9]{64}$/u.test(entry.sha256) &&
    entry.audio_id === entry.sha256.slice(0, 16) && typeof entry.reading_key === "string" &&
    entry.reading_key.startsWith(entry.sha256 + ":") && entry.reading_key.length <= 256 &&
    typeof entry.source_ref === "string";
}

function select(entries: AudioReadingEntry[], selector: string): AudioReadingEntry | undefined {
  if (selector === "last") return entries[0];
  const exact = entries.find((entry) => entry.reading_key === selector);
  if (exact) return exact;
  const matches = /^[a-f0-9]+$/iu.test(selector)
    ? entries.filter((entry) => entry.sha256.startsWith(selector.toLowerCase())) : [];
  const scopes = new Set(matches.map((entry) => {
    const range = entry.analyzed_range_seconds ?? entry.report.analyzed_range_seconds as AudioReadingEntry["analyzed_range_seconds"];
    return `${entry.sha256}:${range?.start}:${range?.end}`;
  }));
  if (scopes.size > 1) throw new Error("音频 ID 存在歧义，请从 /read list 选择完整 reading_key");
  return matches[0];
}

function validLocator(locator: AudioSourceLocator): boolean {
  if (!locator || typeof locator !== "object") return false;
  if (locator.kind === "reference") return typeof locator.reference_path === "string" &&
    /^ref:\/\/[^/]+\/.+/u.test(locator.reference_path) &&
    isWorkspaceRelativePath(locator.reference_path.replace(/^ref:\/\/[^/]+\//u, ""));
  return locator.kind === "artifact" && typeof locator.project_ref === "string" && typeof locator.artifact === "string" &&
    isWorkspaceRelativePath(locator.project_ref) && isWorkspaceRelativePath(locator.artifact);
}

export class AudioReadingStore {
  readonly filePath: string;
  private readonly root: string;
  private readonly taskId: string;
  private writes = Promise.resolve();

  constructor(isolationRoot: string, taskId: string) {
    if (!isAbsolute(isolationRoot) || !taskId.trim() || taskId === "." || taskId === ".." ||
      /[/\\\p{Cc}]/u.test(taskId) || redactAudioReading(taskId) !== taskId) throw new Error("音频记录的隔离根目录或任务 ID 无效");
    this.root = resolve(isolationRoot);
    this.taskId = taskId;
    this.filePath = join(this.root, "audio_readings.json");
    assertIsolatedPath(this.root, this.filePath, "audio_readings.json");
  }

  async list(): Promise<AudioReadingEntry[]> {
    assertIsolatedPath(this.root, this.filePath, "audio_readings.json");
    const file = await open(this.filePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    if (!file) return [];
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_BYTES) throw new Error("音频记录文件大小或类型无效");
      const data = Buffer.alloc(stat.size + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await file.read(data, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size) throw new Error("音频记录文件读取期间发生变化");
      const parsed = JSON.parse(data.toString("utf8", 0, length));
      if (![1, 2].includes(parsed?.schema_version) || parsed.task_id !== this.taskId || !Array.isArray(parsed.readings) ||
        !parsed.readings.every((entry: AudioReadingEntry) => entry && isIdentity(entry) &&
          entry.report?.report_kind === "audio_reading" && typeof entry.updated_at === "string" &&
          (entry.source_locator === undefined || validLocator(entry.source_locator)))) {
        throw new Error("音频记录结构或任务 ID 不匹配");
      }
      return redactAudioReading(parsed.readings.slice(0, MAX_ENTRIES)) as AudioReadingEntry[];
    } finally {
      await file.close();
    }
  }

  saveReport(report: Record<string, unknown>, compactReport: Record<string, unknown>,
    metadata: Pick<AudioReadingEntry, "source_locator" | "hints" | "requested_range_seconds"> = {}): Promise<AudioReadingEntry> {
    if (metadata.source_locator !== undefined && !validLocator(metadata.source_locator)) throw new Error("音频来源定位无效");
    const { reading_key, sha256, audio_id, source_ref } = report as Partial<AudioReadingEntry>;
    if (report.report_kind !== "audio_reading" || compactReport.report_kind !== "audio_reading" ||
      compactReport.status === "failed" || !isIdentity({ reading_key, sha256, audio_id, source_ref })) {
      throw new Error("音频阅读报告无效");
    }
    return this.write((entries) => {
      const existing = entries.find((entry) => entry.reading_key === reading_key);
      return {
        reading_key: reading_key!, sha256: sha256!, audio_id: audio_id!, source_ref: source_ref!,
        source_locator: metadata.source_locator ?? existing?.source_locator,
        analyzed_range_seconds: (report.analyzed_range_seconds ?? report.range) as AudioReadingEntry["analyzed_range_seconds"],
        requested_range_seconds: metadata.requested_range_seconds ?? existing?.requested_range_seconds,
        hints: metadata.hints ?? existing?.hints,
        report: compactReport, user_overrides: existing?.user_overrides, updated_at: new Date().toISOString(),
      };
    });
  }

  async find(selector: string): Promise<AudioReadingEntry | undefined> {
    return select(await this.list(), selector);
  }

  async requireSource(selector: string): Promise<AudioReadingEntry & { source_locator: AudioSourceLocator }> {
    const entry = await this.find(selector);
    if (!entry) throw new Error("未找到对应音频阅读记录，请重新 /read 或直接传路径");
    if (!entry.source_locator) throw new Error("旧音频记录缺少 source_locator，请重新 /read 或直接传路径");
    return entry as AudioReadingEntry & { source_locator: AudioSourceLocator };
  }

  saveOverrides(selector: string, overrides: AudioReadingOverrides): Promise<AudioReadingEntry> {
    return this.write((entries) => {
      const entry = select(entries, selector);
      if (!entry) throw new Error("未找到对应音频阅读记录");
      const updated_at = new Date().toISOString();
      return { ...entry, user_overrides: { ...entry.user_overrides, ...overrides, updated_at } };
    }, false);
  }

  private write(update: (entries: AudioReadingEntry[]) => AudioReadingEntry, promote = true): Promise<AudioReadingEntry> {
    const next = this.writes.then(async () => {
      const entries = await this.list();
      const entry = redactAudioReading(update(entries)) as AudioReadingEntry;
      const readings = promote
        ? [entry, ...entries.filter((item) => item.reading_key !== entry.reading_key)].slice(0, MAX_ENTRIES)
        : entries.map((item) => item.reading_key === entry.reading_key ? entry : item);
      const body = JSON.stringify({ schema_version: 2, task_id: this.taskId, readings }) + "\n";
      if (Buffer.byteLength(body) > MAX_BYTES) throw new Error("audio_readings_size_limit_exceeded");
      assertIsolatedPath(this.root, this.filePath, "audio_readings.json");
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const temp = join(this.root, ".audio_readings." + randomUUID() + ".tmp");
      const file = await open(temp, "wx", 0o600);
      try {
        try { await file.writeFile(body, "utf8"); } finally { await file.close(); }
        await rename(temp, this.filePath);
      } finally {
        await rm(temp, { force: true });
      }
      return entry;
    });
    this.writes = next.then(() => {}, () => {});
    return next;
  }
}
